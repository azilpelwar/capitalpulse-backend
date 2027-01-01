/**
 * SpendingSummary for GET /spending/summary and GET /spending/widget.
 *
 * `buildSpendingSummary` is pure. Rules:
 * - Only spend rows count: not flagged is_duplicate, spend_kind purchase (+) or refund
 *   (−). Card payments, transfers and other movements are left out.
 * - Primary currency = the most common currency among the user's card
 *   accounts (CAD when none / on a tie that includes CAD). Rows in another
 *   currency are converted at their own day's rate before they get here
 *   (fxRows.ts). A row with no usable rate stays in its own currency and is
 *   reported per currency in otherCurrencies, never added to the totals.
 * - Day / week / month boundaries use the caller's IANA time zone. Rows carry
 *   a calendar date (DATE column), compared against "today" in that zone.
 */
import { toCategoryKey } from './categories.js';
import { loadCustomCategories, loadPinnedCurrency, toIsoOrNull, type CustomCategory, type SpendingDb } from './db.js';
import { convertRows, type Convertible } from './fxRows.js';
import type { SpendKind } from './plaidSync.js';

export type SpendingSourceStatus = 'ok' | 'error' | 'login_required';

/** Where a spending row came from (migration 011 added gmail and statement). */
export type SpendingRowSource = 'plaid' | 'gmail' | 'statement' | 'shortcut';

const ROW_SOURCES: readonly SpendingRowSource[] = ['plaid', 'gmail', 'statement', 'shortcut'];

function toRowSource(value: unknown): SpendingRowSource {
  return ROW_SOURCES.includes(value as SpendingRowSource) ? (value as SpendingRowSource) : 'plaid';
}

export interface SpendingSummary {
  currency: string;
  generatedAt: string;
  timezone: string;
  lastTransactionAt: string | null;
  sources: {
    source: SpendingRowSource | 'gmail';
    institution: string;
    lastSyncAt: string | null;
    status: SpendingSourceStatus;
  }[];
  today: { total: number; count: number };
  week: { total: number; count: number };
  month: { total: number; count: number; label: string; previousMonthToDateTotal: number | null };
  /** `category` is a built-in key or one of `customCategories[].key`. */
  byCategory: { category: string; total: number; count: number }[];
  byCard: {
    cardId: string;
    label: string;
    institution: string;
    last4: string | null;
    total: number;
    count: number;
  }[];
  daily: { date: string; total: number }[];
  recent: {
    id: string;
    date: string;
    merchant: string;
    amount: number;
    category: string;
    cardLabel: string;
    pending: boolean;
    source: SpendingRowSource;
  }[];
  otherCurrencies: { currency: string; monthTotal: number }[];
  /** The user's own categories, so clients can label custom keys. */
  customCategories: CustomCategory[];
  /**
   * Money in this month: spend_kind 'income' (deposits, salary, money from
   * others). Own-account transfers are paired off and never appear here.
   * Never subtracted from spend.
   */
  moneyIn: {
    month: { total: number; count: number };
    recent: {
      id: string;
      date: string;
      description: string;
      amount: number;
      currency: string;
      accountLabel: string;
      source: SpendingRowSource;
    }[];
    otherCurrencies: { currency: string; monthTotal: number }[];
  };
}

export type SummaryRow = Convertible & {
  id: string;
  /** Calendar date 'YYYY-MM-DD'. */
  date: string;
  /** Signed: > 0 spend, < 0 refund / payment. */
  amount: number;
  kind: SpendKind | null;
  category: string | null;
  merchant: string;
  accountId: string;
  pending: boolean;
  source: SpendingRowSource;
  isDuplicate: boolean;
  createdAt?: string | null;
};

export type SummaryAccount = {
  id: string;
  institution: string;
  last4: string | null;
  currency: string;
  /** Plaid accounts always show; Gmail / statement accounts only with spend this month. */
  source?: SpendingRowSource;
  /** A kind from account_kinds. */
  accountType?: string;
};

export type SummarySource = SpendingSummary['sources'][number];

export const DEFAULT_TIMEZONE = 'America/Toronto';
const RECENT_LIMIT = 20;
const DAILY_DAYS = 30;

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 'YYYY-MM-DD' for `now` as seen in `tz`. */
export function localDate(now: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function parseYmd(date: string): { y: number; m: number; d: number } {
  const [y, m, d] = date.split('-').map(Number);
  return { y: y ?? 1970, m: m ?? 1, d: d ?? 1 };
}

function ymd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(date: string, days: number): string {
  const { y, m, d } = parseYmd(date);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Window boundaries (inclusive dates) for `today`. */
export function summaryWindows(today: string) {
  const { y, m, d } = parseYmd(today);
  const monthStart = ymd(y, m, 1);
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevMonthStart = ymd(prevY, prevM, 1);
  const prevMonthToDateEnd = ymd(prevY, prevM, Math.min(d, daysInMonth(prevY, prevM)));
  const monthName = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(y, m - 1, 1)),
  );
  return {
    today,
    weekStart: addDays(today, -6),
    dailyStart: addDays(today, -(DAILY_DAYS - 1)),
    monthStart,
    prevMonthStart,
    prevMonthToDateEnd,
    monthLabel: `${monthName} ${y} so far`,
  };
}

function toCents(amount: number): number {
  return Math.round(amount * 100);
}

function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * The currency totals are in: the one settled for this user (users.spending_currency)
 * while an account still has it, else the one most accounts are in. Settled,
 * because linking two more accounts abroad must not turn every figure over.
 */
export function primaryCurrency(accounts: readonly SummaryAccount[], pinned?: string | null): string {
  if (pinned && accounts.some((a) => a.currency.toUpperCase() === pinned)) return pinned;
  const counts = new Map<string, number>();
  for (const a of accounts) {
    const c = (a.currency || 'CAD').toUpperCase();
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  if (counts.size === 0) return 'CAD';
  const max = Math.max(...counts.values());
  const top = [...counts.entries()].filter(([, n]) => n === max).map(([c]) => c).sort();
  return top.includes('CAD') ? 'CAD' : (top[0] ?? 'CAD');
}

export function cardLabel(account: SummaryAccount | undefined): string {
  if (!account) return 'Card';
  return account.last4 ? `${account.institution} ••${account.last4}` : account.institution;
}

function isSpend(row: SummaryRow): boolean {
  return !row.isDuplicate && (row.kind === 'purchase' || row.kind === 'refund');
}

/** Pure summary builder. `now` and `tz` decide today / week / month. */
export function buildSpendingSummary(
  rows: readonly SummaryRow[],
  accounts: readonly SummaryAccount[],
  sources: readonly SummarySource[],
  now: Date,
  tz: string,
  customCategories: readonly CustomCategory[] = [],
  pinnedCurrency: string | null = null,
): SpendingSummary {
  const customKeys = new Set(customCategories.map((c) => c.key));
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const w = summaryWindows(localDate(now, timezone));
  const currency = primaryCurrency(accounts, pinnedCurrency);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const currencyOf = (row: SummaryRow) =>
    (row.currency ?? accountById.get(row.accountId)?.currency ?? '').toUpperCase();

  const known = rows.filter((r) => accountById.has(r.accountId) && r.date <= w.today);
  const spend = known.filter(isSpend);
  const primary = spend.filter((r) => currencyOf(r) === currency);

  const sumWindow = (from: string, to: string) => {
    let cents = 0;
    let count = 0;
    for (const r of primary) {
      if (r.date >= from && r.date <= to) {
        cents += toCents(r.amount);
        count += 1;
      }
    }
    return { cents, count };
  };

  const today = sumWindow(w.today, w.today);
  const week = sumWindow(w.weekStart, w.today);
  const month = sumWindow(w.monthStart, w.today);
  const hasHistory = known.some((r) => r.date < w.monthStart);
  const prevMtd = hasHistory ? sumWindow(w.prevMonthStart, w.prevMonthToDateEnd) : null;

  const monthRows = primary.filter((r) => r.date >= w.monthStart);

  const byCategoryMap = new Map<string, { cents: number; count: number }>();
  for (const r of monthRows) {
    const c = toCategoryKey(r.category, customKeys);
    const agg = byCategoryMap.get(c) ?? { cents: 0, count: 0 };
    agg.cents += toCents(r.amount);
    agg.count += 1;
    byCategoryMap.set(c, agg);
  }
  const byCategory = [...byCategoryMap.entries()]
    .map(([category, a]) => ({ category, total: fromCents(a.cents), count: a.count }))
    .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));

  const byCardMap = new Map<string, { cents: number; count: number }>();
  for (const a of accounts) {
    if ((a.currency || '').toUpperCase() === currency || monthRows.some((r) => r.accountId === a.id)) byCardMap.set(a.id, { cents: 0, count: 0 });
  }
  for (const r of monthRows) {
    const agg = byCardMap.get(r.accountId);
    if (!agg) continue;
    agg.cents += toCents(r.amount);
    agg.count += 1;
  }
  const byCard = [...byCardMap.entries()]
    .filter(([id, a]) => {
      const source = accountById.get(id)?.source ?? 'plaid';
      return source === 'plaid' || a.count > 0;
    })
    .map(([id, a]) => {
      const acc = accountById.get(id);
      return {
        cardId: id,
        label: cardLabel(acc),
        institution: acc?.institution ?? '',
        last4: acc?.last4 ?? null,
        total: fromCents(a.cents),
        count: a.count,
      };
    })
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

  const dailyCents = new Map<string, number>();
  for (const r of primary) {
    if (r.date >= w.dailyStart) dailyCents.set(r.date, (dailyCents.get(r.date) ?? 0) + toCents(r.amount));
  }
  const daily: SpendingSummary['daily'] = [];
  for (let i = 0; i < DAILY_DAYS; i += 1) {
    const date = addDays(w.dailyStart, i);
    daily.push({ date, total: fromCents(dailyCents.get(date) ?? 0) });
  }

  const recent = [...primary]
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      const ca = a.createdAt ?? '';
      const cb = b.createdAt ?? '';
      if (ca !== cb) return ca < cb ? 1 : -1;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    })
    .slice(0, RECENT_LIMIT)
    .map((r) => ({
      id: r.id,
      date: r.date,
      merchant: r.merchant,
      amount: fromCents(toCents(r.amount)),
      category: toCategoryKey(r.category, customKeys),
      cardLabel: cardLabel(accountById.get(r.accountId)),
      pending: r.pending,
      source: r.source,
    }));

  const otherMap = new Map<string, number>();
  for (const r of spend) {
    const c = currencyOf(r);
    if (c === currency || r.date < w.monthStart) continue;
    otherMap.set(c, (otherMap.get(c) ?? 0) + toCents(r.amount));
  }
  const otherCurrencies = [...otherMap.entries()]
    .map(([c, cents]) => ({ currency: c, monthTotal: fromCents(cents) }))
    .sort((a, b) => a.currency.localeCompare(b.currency));

  const income = known.filter((r) => !r.isDuplicate && r.kind === 'income' && r.date >= w.monthStart);
  const incomePrimary = income.filter((r) => currencyOf(r) === currency);
  const incomeCents = incomePrimary.reduce((sum, r) => sum + Math.abs(toCents(r.amount)), 0);
  const incomeOther = new Map<string, number>();
  for (const r of income) {
    const c = currencyOf(r);
    if (c === currency) continue;
    incomeOther.set(c, (incomeOther.get(c) ?? 0) + Math.abs(toCents(r.amount)));
  }
  const moneyIn: SpendingSummary['moneyIn'] = {
    month: { total: fromCents(incomeCents), count: incomePrimary.length },
    recent: [...income]
      .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.id < b.id ? 1 : -1))
      .slice(0, 10)
      .map((r) => ({
        id: r.id,
        date: r.date,
        description: r.merchant,
        amount: fromCents(Math.abs(toCents(r.amount))),
        currency: currencyOf(r),
        accountLabel: cardLabel(accountById.get(r.accountId)),
        source: r.source,
      })),
    otherCurrencies: [...incomeOther.entries()]
      .map(([c, cents]) => ({ currency: c, monthTotal: fromCents(cents) }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
  };

  const lastTransactionAt = spend.reduce<string | null>(
    (max, r) => (max === null || r.date > max ? r.date : max),
    null,
  );

  return {
    currency,
    generatedAt: now.toISOString(),
    timezone,
    lastTransactionAt,
    sources: [...sources],
    today: { total: fromCents(today.cents), count: today.count },
    week: { total: fromCents(week.cents), count: week.count },
    month: {
      total: fromCents(month.cents),
      count: month.count,
      label: w.monthLabel,
      previousMonthToDateTotal: prevMtd ? fromCents(prevMtd.cents) : null,
    },
    byCategory,
    byCard,
    daily,
    recent,
    otherCurrencies,
    customCategories: [...customCategories],
    moneyIn,
  };
}

function mapItemStatus(status: unknown): SpendingSourceStatus {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  if (s === 'active' || s === 'ok') return 'ok';
  if (s === 'login_required') return 'login_required';
  return 'error';
}

/** Load one user's data and build the summary. Every query is user-scoped. */
export async function loadSpendingSummary(
  db: SpendingDb,
  userId: string,
  now: Date,
  tz: string,
): Promise<SpendingSummary> {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const w = summaryWindows(localDate(now, timezone));
  const from = w.prevMonthStart < w.dailyStart ? w.prevMonthStart : w.dailyStart;

  const accountsResult = await db.query(
    `SELECT id, bank_name, account_number_last4, currency, source
       FROM bank_accounts
      WHERE user_id = $1
        AND is_active = true
        AND source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND source_metadata->>'feature' = 'spending'
      ORDER BY created_at, id`,
    [userId],
  );
  const accountRows = accountsResult.rows as Array<{
    id: string;
    bank_name: string;
    account_number_last4: string | null;
    currency: string;
    source: string;
  }>;
  const accounts: SummaryAccount[] = accountRows.map((a) => ({
    id: String(a.id),
    institution: String(a.bank_name),
    last4: a.account_number_last4 == null ? null : String(a.account_number_last4),
    currency: String(a.currency).toUpperCase(),
    source: toRowSource(a.source),
  }));

  const rowsResult = await db.query(
    `SELECT bt.id, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            bt.spend_kind, bt.category, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.bank_account_id, bt.pending, bt.is_duplicate, bt.created_at, bt.source
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND bt.spend_kind IS NOT NULL
        AND bt.transaction_date >= $2::date
      ORDER BY bt.transaction_date DESC, bt.created_at DESC`,
    [userId, from],
  );
  const loaded: SummaryRow[] = (rowsResult.rows as Array<Record<string, unknown>>).map((r) => {
    const amount = Number(r.amount);
    return {
      id: String(r.id),
      date: String(r.date),
      amount: r.transaction_type === 'credit' ? -amount : amount,
      kind: (r.spend_kind as SpendKind | null) ?? null,
      category: r.category == null ? null : String(r.category),
      merchant: String(r.merchant ?? '').slice(0, 200),
      accountId: String(r.bank_account_id),
      pending: r.pending === true,
      source: toRowSource(r.source),
      isDuplicate: r.is_duplicate === true,
      createdAt: toIsoOrNull(r.created_at),
    };
  });
  const currencyById = new Map(accounts.map((a) => [a.id, a.currency]));
  const pinnedCurrency = await loadPinnedCurrency(db, userId);
  const rows = await convertRows(db, loaded, (r) => currencyById.get(r.accountId) ?? '', primaryCurrency(accounts, pinnedCurrency));

  const itemsResult = await db.query(
    `SELECT institution_name, status, last_sync
       FROM plaid_items
      WHERE user_id = $1 AND products @> ARRAY['transactions']::text[]
      ORDER BY id`,
    [userId],
  );
  const sources: SummarySource[] = (itemsResult.rows as Array<Record<string, unknown>>).map((i) => ({
    source: 'plaid' as const,
    institution: String(i.institution_name),
    lastSyncAt: toIsoOrNull(i.last_sync),
    status: mapItemStatus(i.status),
  }));

  const gmailResult = await db.query(
    `SELECT email_address, sync_status, last_success_at
       FROM gmail_connections
      WHERE user_id = $1 AND is_active = true`,
    [userId],
  );
  for (const g of gmailResult.rows as Array<Record<string, unknown>>) {
    const s = String(g.sync_status ?? 'active');
    sources.push({
      source: 'gmail',
      institution: 'Gmail bank alerts',
      lastSyncAt: toIsoOrNull(g.last_success_at),
      status: s === 'reconnect' ? 'login_required' : s === 'error' ? 'error' : 'ok',
    });
  }

  const customCategories = await loadCustomCategories(db, userId);
  return buildSpendingSummary(rows, accounts, sources, now, timezone, customCategories, pinnedCurrency);
}
