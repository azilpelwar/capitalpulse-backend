/**
 * Spending for any date range, with the previous comparable period
 * (GET /spending/period). `buildSpendingPeriod` is pure.
 *
 * Same counting rules as summary.ts:
 * - only spend rows count: not is_duplicate, spend_kind purchase (+) or
 *   refund (-). Card payments, transfers and other movements are left out.
 * - money in = spend_kind 'income'. Never subtracted from spend.
 * - totals, series and breakdowns are in the primary currency; a row in
 *   another one arrives converted at its own day's rate (fxRows.ts). With no
 *   usable rate it is reported per currency and never added in.
 * - dates are calendar dates; "today" comes from the caller's IANA time zone.
 */
import { merchantGroup } from './merchantGroup.js';
import type { SpendingDb } from './db.js';
import {
  fromCents,
  loadSpendData,
  type AccountFilter,
  toCategoryKey,
  toCents,
  type CustomCategoryRef,
  type SpendData,
  type SpendRow,
} from './rows.js';
import {
  addDays,
  cardLabel,
  DEFAULT_TIMEZONE,
  isValidTimeZone,
  localDate,
  primaryCurrency,
  type SpendingRowSource,
} from './summary.js';

export const PERIOD_PRESETS = [
  'this_month',
  'last_month',
  'last_30_days',
  'last_90_days',
  'year_to_date',
  'custom',
] as const;

export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

/** Longest range one request may cover (inclusive days). */
export const MAX_PERIOD_DAYS = 731;
/** Most transactions returned in one response; totals always cover every row. */
export const MAX_PERIOD_TRANSACTIONS = 2000;
const MAX_MERCHANTS = 200;

export type DateRange = { from: string; to: string; days: number };

export type ResolvedPeriod = {
  preset: PeriodPreset;
  period: DateRange;
  /** Null when the caller asked for no comparison. */
  previous: DateRange | null;
};

export type PeriodTotals = {
  /** Purchases minus refunds. */
  spend: number;
  /** Purchases and refunds counted. */
  count: number;
  /** Refunds inside `spend`, as a positive number. */
  refunds: number;
  moneyIn: number;
  moneyInCount: number;
};

export interface SpendingPeriod {
  currency: string;
  generatedAt: string;
  timezone: string;
  preset: PeriodPreset;
  period: DateRange;
  /**
   * The comparison range. `coverage` says how much of it the user's history
   * reaches: 'none' means every previous* value is null.
   */
  previous: (DateRange & { coverage: 'full' | 'partial' | 'none' }) | null;
  totals: PeriodTotals;
  previousTotals: PeriodTotals | null;
  /** One entry per day of `period`, zeros included. */
  daily: { date: string; total: number }[];
  /** One entry per day of `previous`; compare by index with `daily`. */
  previousDaily: { date: string; total: number }[] | null;
  byCategory: { category: string; total: number; count: number; previousTotal: number | null }[];
  byMerchant: {
    merchantKey: string;
    merchant: string;
    category: string;
    total: number;
    count: number;
    previousTotal: number | null;
  }[];
  transactions: {
    id: string;
    date: string;
    merchant: string;
    merchantKey: string;
    /** > 0 is spend, < 0 is a refund. */
    amount: number;
    category: string;
    cardId: string;
    cardLabel: string;
    pending: boolean;
    source: SpendingRowSource;
    /** What the bank recorded, when `amount` was converted. */
    original?: { amount: number; currency: string };
  }[];
  /** True when `transactions` was cut at MAX_PERIOD_TRANSACTIONS (newest kept). */
  transactionsTruncated: boolean;
  /** What each category is made of, from every row of the period. Largest first. */
  insideCategory: { category: string; merchantKey: string; merchant: string; total: number; count: number }[];
  moneyIn: {
    id: string;
    date: string;
    description: string;
    amount: number;
    accountLabel: string;
    source: SpendingRowSource;
  }[];
  otherCurrencies: { currency: string; spend: number; previousSpend: number | null; moneyIn: number; previousMoneyIn: number | null }[];
  /** What `totals` includes that was converted, in its own currency and in the primary one. */
  converted: { currency: string; spend: number; spendConverted: number; moneyIn: number; moneyInConverted: number }[];
  customCategories: CustomCategoryRef[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parts(date: string): { y: number; m: number; d: number } {
  const [y, m, d] = date.split('-').map(Number);
  return { y: y ?? 1970, m: m ?? 1, d: d ?? 1 };
}

function ymd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** True for a real calendar date in 'YYYY-MM-DD'. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const { y, m, d } = parts(value);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

/** Inclusive day count between two dates. */
export function daysBetween(from: string, to: string): number {
  const a = parts(from);
  const b = parts(to);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000) + 1;
}

function range(from: string, to: string): DateRange {
  return { from, to, days: daysBetween(from, to) };
}

/** `date` moved by whole months, clamped to the last day of the target month. */
export function addMonths(date: string, months: number): string {
  const { y, m, d } = parts(date);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const ty = t.getUTCFullYear();
  const tm = t.getUTCMonth() + 1;
  return ymd(ty, tm, Math.min(d, daysInMonth(ty, tm)));
}

export type PeriodRequest = {
  preset?: string | null | undefined;
  from?: string | null | undefined;
  to?: string | null | undefined;
  compare?: string | null | undefined;
};

/**
 * Turn a request into concrete ranges. Previous period:
 * - this_month: the same days of last month (month to date vs month to date)
 * - last_month: the full month before it
 * - year_to_date: 1 January to the same day last year
 * - custom, whole calendar months: the same number of whole months just before
 * - last_30_days / last_90_days / other custom: the same number of days just before
 */
export function resolvePeriod(
  request: PeriodRequest,
  today: string,
): { ok: true; value: ResolvedPeriod } | { ok: false; message: string } {
  const compare = request.compare == null || request.compare === '' ? 'previous' : request.compare;
  if (compare !== 'previous' && compare !== 'none') {
    return { ok: false, message: 'compare must be previous or none' };
  }
  const hasRange = Boolean(request.from) || Boolean(request.to);
  const presetRaw = request.preset == null || request.preset === '' ? (hasRange ? 'custom' : 'this_month') : request.preset;
  if (!(PERIOD_PRESETS as readonly string[]).includes(presetRaw)) {
    return { ok: false, message: `preset must be one of ${PERIOD_PRESETS.join(', ')}` };
  }
  const preset = presetRaw as PeriodPreset;
  if (preset !== 'custom' && hasRange) {
    return { ok: false, message: 'from and to are only allowed with preset=custom' };
  }

  const { y, m, d } = parts(today);
  let period: DateRange;
  let previous: DateRange;
  switch (preset) {
    case 'this_month': {
      period = range(ymd(y, m, 1), today);
      const prevStart = addMonths(ymd(y, m, 1), -1);
      const p = parts(prevStart);
      previous = range(prevStart, ymd(p.y, p.m, Math.min(d, daysInMonth(p.y, p.m))));
      break;
    }
    case 'last_month': {
      const start = addMonths(ymd(y, m, 1), -1);
      const s = parts(start);
      period = range(start, ymd(s.y, s.m, daysInMonth(s.y, s.m)));
      const prevStart = addMonths(start, -1);
      const p = parts(prevStart);
      previous = range(prevStart, ymd(p.y, p.m, daysInMonth(p.y, p.m)));
      break;
    }
    case 'last_30_days':
    case 'last_90_days': {
      const n = preset === 'last_30_days' ? 30 : 90;
      period = range(addDays(today, -(n - 1)), today);
      previous = range(addDays(period.from, -n), addDays(period.from, -1));
      break;
    }
    case 'year_to_date': {
      period = range(ymd(y, 1, 1), today);
      previous = range(ymd(y - 1, 1, 1), ymd(y - 1, m, Math.min(d, daysInMonth(y - 1, m))));
      break;
    }
    case 'custom': {
      if (!isIsoDate(request.from) || !isIsoDate(request.to)) {
        return { ok: false, message: 'from and to must be dates (YYYY-MM-DD)' };
      }
      if (request.from > request.to) return { ok: false, message: 'from must not be after to' };
      period = range(request.from, request.to);
      if (period.days > MAX_PERIOD_DAYS) {
        return { ok: false, message: `The range can cover at most ${MAX_PERIOD_DAYS} days` };
      }
      const [a, b] = [parts(period.from), parts(period.to)];
      const wholeMonths = a.d === 1 && b.d === daysInMonth(b.y, b.m);
      const months = (b.y - a.y) * 12 + (b.m - a.m) + 1;
      previous = range(wholeMonths ? addMonths(period.from, -months) : addDays(period.from, -period.days), addDays(period.from, -1));
      break;
    }
  }
  return { ok: true, value: { preset, period, previous: compare === 'none' ? null : previous } };
}

function isSpend(row: SpendRow): boolean {
  return !row.isDuplicate && (row.kind === 'purchase' || row.kind === 'refund');
}

function isIncome(row: SpendRow): boolean {
  return !row.isDuplicate && row.kind === 'income';
}

function inRange(row: SpendRow, r: DateRange): boolean {
  return row.date >= r.from && row.date <= r.to;
}

function totalsOf(rows: readonly SpendRow[]): PeriodTotals {
  let spend = 0;
  let count = 0;
  let refunds = 0;
  let moneyIn = 0;
  let moneyInCount = 0;
  for (const r of rows) {
    if (isSpend(r)) {
      const cents = toCents(r.amount);
      spend += cents;
      count += 1;
      if (cents < 0) refunds += -cents;
    } else if (isIncome(r)) {
      moneyIn += Math.abs(toCents(r.amount));
      moneyInCount += 1;
    }
  }
  return {
    spend: fromCents(spend),
    count,
    refunds: fromCents(refunds),
    moneyIn: fromCents(moneyIn),
    moneyInCount,
  };
}

function dailySeries(rows: readonly SpendRow[], r: DateRange): { date: string; total: number }[] {
  const cents = new Map<string, number>();
  for (const row of rows) {
    if (isSpend(row)) cents.set(row.date, (cents.get(row.date) ?? 0) + toCents(row.amount));
  }
  const out: { date: string; total: number }[] = [];
  for (let i = 0; i < r.days; i += 1) {
    const date = addDays(r.from, i);
    out.push({ date, total: fromCents(cents.get(date) ?? 0) });
  }
  return out;
}

/**
 * Merchant key for grouping at read time: the same merchant written with a
 * store number, a web ending or a province is one key (merchantGroup.ts).
 * Stored category picks keep their own key (normalizeMerchantKey).
 */
export function merchantGroupKey(merchant: string): string {
  return merchantGroup(merchant).key;
}

function mostCommon(values: readonly string[]): string {
  const counts = new Map<string, number>();
  let best = values[0] ?? '';
  let bestCount = 0;
  for (const v of values) {
    const n = (counts.get(v) ?? 0) + 1;
    counts.set(v, n);
    if (n > bestCount) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}

/** Pure builder. `data.rows` must cover `previous.from`..`period.to`. */
export function buildSpendingPeriod(
  data: SpendData,
  resolved: ResolvedPeriod,
  now: Date,
  tz: string,
): SpendingPeriod {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const { period, previous } = resolved;
  const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
  const accountById = new Map(data.accounts.map((a) => [a.id, a]));
  const currencyOf = (row: SpendRow) => (row.currency ?? accountById.get(row.accountId)?.currency ?? '').toUpperCase();
  const customKeys = new Set(data.customCategories.map((c) => c.key));

  const known = data.rows.filter((r) => accountById.has(r.accountId));
  const primary = known.filter((r) => currencyOf(r) === currency);
  const current = primary.filter((r) => inRange(r, period));

  let coverage: 'full' | 'partial' | 'none' = 'none';
  if (previous && data.earliestDate !== null) {
    if (data.earliestDate <= previous.from) coverage = 'full';
    else if (data.earliestDate <= previous.to) coverage = 'partial';
  }
  const comparable = previous !== null && coverage !== 'none';
  const before = comparable ? primary.filter((r) => inRange(r, previous)) : [];

  const currentSpend = current.filter(isSpend);
  const beforeSpend = before.filter(isSpend);

  const prevByCategory = new Map<string, number>();
  for (const r of beforeSpend) {
    const c = toCategoryKey(r.category, customKeys);
    prevByCategory.set(c, (prevByCategory.get(c) ?? 0) + toCents(r.amount));
  }
  const categoryAgg = new Map<string, { cents: number; count: number }>();
  for (const r of currentSpend) {
    const c = toCategoryKey(r.category, customKeys);
    const agg = categoryAgg.get(c) ?? { cents: 0, count: 0 };
    agg.cents += toCents(r.amount);
    agg.count += 1;
    categoryAgg.set(c, agg);
  }
  // A category with spend only in the previous period still gets a row.
  for (const c of prevByCategory.keys()) {
    if (!categoryAgg.has(c)) categoryAgg.set(c, { cents: 0, count: 0 });
  }
  const byCategory = [...categoryAgg.entries()]
    .map(([category, a]) => ({
      category,
      total: fromCents(a.cents),
      count: a.count,
      previousTotal: comparable ? fromCents(prevByCategory.get(category) ?? 0) : null,
    }))
    .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));

  const prevByMerchant = new Map<string, number>();
  for (const r of beforeSpend) {
    const k = merchantGroupKey(r.merchant);
    prevByMerchant.set(k, (prevByMerchant.get(k) ?? 0) + toCents(r.amount));
  }
  const merchantAgg = new Map<string, { cents: number; count: number; names: string[]; categories: string[] }>();
  for (const r of currentSpend) {
    const group = merchantGroup(r.merchant);
    const k = group.key;
    const agg = merchantAgg.get(k) ?? { cents: 0, count: 0, names: [], categories: [] };
    agg.cents += toCents(r.amount);
    agg.count += 1;
    agg.names.push(group.display);
    agg.categories.push(toCategoryKey(r.category, customKeys));
    merchantAgg.set(k, agg);
  }
  const byMerchant = [...merchantAgg.entries()]
    .map(([merchantKey, a]) => ({
      merchantKey,
      merchant: mostCommon(a.names) || merchantKey,
      category: mostCommon(a.categories),
      total: fromCents(a.cents),
      count: a.count,
      previousTotal: comparable ? fromCents(prevByMerchant.get(merchantKey) ?? 0) : null,
    }))
    .sort((a, b) => b.total - a.total || a.merchantKey.localeCompare(b.merchantKey))
    .slice(0, MAX_MERCHANTS);

  const inside = new Map<string, { category: string; merchantKey: string; cents: number; names: string[] }>();
  for (const r of currentSpend) {
    const group = merchantGroup(r.merchant);
    const category = toCategoryKey(r.category, customKeys);
    const key = `${category}|${group.key}`;
    const agg = inside.get(key) ?? { category, merchantKey: group.key, cents: 0, names: [] };
    agg.cents += toCents(r.amount);
    agg.names.push(group.display);
    inside.set(key, agg);
  }
  const insideCategory = [...inside.values()]
    .map(({ category, merchantKey, cents, names }) => ({ category, merchantKey, merchant: mostCommon(names) || merchantKey, total: fromCents(cents), count: names.length }))
    .sort((a, b) => b.total - a.total || a.merchantKey.localeCompare(b.merchantKey));

  const newestFirst = (a: SpendRow, b: SpendRow) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    const ca = a.createdAt ?? '';
    const cb = b.createdAt ?? '';
    if (ca !== cb) return ca < cb ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  };
  currentSpend.sort(newestFirst);

  const transactions = currentSpend.slice(0, MAX_PERIOD_TRANSACTIONS).map((r) => ({
    id: r.id,
    date: r.date,
    merchant: r.merchant,
    merchantKey: merchantGroupKey(r.merchant),
    amount: fromCents(toCents(r.amount)),
    category: toCategoryKey(r.category, customKeys),
    cardId: r.accountId,
    cardLabel: cardLabel(accountById.get(r.accountId)),
    pending: r.pending,
    source: r.source,
    ...(r.original ? { original: r.original } : {}),
  }));

  const moneyIn = current
    .filter(isIncome)
    .sort(newestFirst)
    .slice(0, MAX_PERIOD_TRANSACTIONS)
    .map((r) => ({
      id: r.id,
      date: r.date,
      description: r.merchant,
      amount: fromCents(Math.abs(toCents(r.amount))),
      accountLabel: cardLabel(accountById.get(r.accountId)),
      source: r.source,
    }));

  const other = new Map<string, { spend: number; previous: number; moneyIn: number; previousMoneyIn: number }>();
  for (const r of known) {
    const c = currencyOf(r);
    if (c === currency) continue;
    const isCurrent = inRange(r, period);
    const isBefore = comparable && previous !== null && inRange(r, previous);
    if (!isCurrent && !isBefore) continue;
    const agg = other.get(c) ?? { spend: 0, previous: 0, moneyIn: 0, previousMoneyIn: 0 };
    if (isSpend(r)) {
      if (isCurrent) agg.spend += toCents(r.amount);
      else agg.previous += toCents(r.amount);
    } else if (isIncome(r)) {
      if (isCurrent) agg.moneyIn += Math.abs(toCents(r.amount));
      else agg.previousMoneyIn += Math.abs(toCents(r.amount));
    }
    other.set(c, agg);
  }
  const otherCurrencies = [...other.entries()]
    .map(([c, a]) => ({
      currency: c,
      spend: fromCents(a.spend),
      previousSpend: comparable ? fromCents(a.previous) : null,
      moneyIn: fromCents(a.moneyIn),
      previousMoneyIn: comparable ? fromCents(a.previousMoneyIn) : null,
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency));

  const fx = new Map<string, { spend: number; spendConverted: number; moneyIn: number; moneyInConverted: number }>();
  for (const r of current) {
    if (!r.original || !(isSpend(r) || isIncome(r))) continue;
    const agg = fx.get(r.original.currency) ?? { spend: 0, spendConverted: 0, moneyIn: 0, moneyInConverted: 0 };
    if (isSpend(r)) {
      agg.spend += toCents(r.original.amount);
      agg.spendConverted += toCents(r.amount);
    } else {
      agg.moneyIn += Math.abs(toCents(r.original.amount));
      agg.moneyInConverted += Math.abs(toCents(r.amount));
    }
    fx.set(r.original.currency, agg);
  }
  const converted = [...fx.entries()]
    .map(([c, a]) => ({
      currency: c,
      spend: fromCents(a.spend),
      spendConverted: fromCents(a.spendConverted),
      moneyIn: fromCents(a.moneyIn),
      moneyInConverted: fromCents(a.moneyInConverted),
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency));

  return {
    currency,
    generatedAt: now.toISOString(),
    timezone,
    preset: resolved.preset,
    period,
    previous: previous ? { ...previous, coverage } : null,
    totals: totalsOf(current),
    previousTotals: comparable ? totalsOf(before) : null,
    daily: dailySeries(current, period),
    previousDaily: comparable && previous ? dailySeries(before, previous) : null,
    byCategory,
    byMerchant,
    transactions,
    insideCategory,
    transactionsTruncated: currentSpend.length > MAX_PERIOD_TRANSACTIONS,
    moneyIn,
    otherCurrencies,
    converted,
    customCategories: [...data.customCategories],
  };
}

export type LoadPeriodResult = { ok: true; value: SpendingPeriod } | { ok: false; message: string };

/** Resolve the request against "today" in `tz`, load the rows, build the answer. */
export async function loadSpendingPeriod(
  db: SpendingDb,
  userId: string,
  request: PeriodRequest,
  now: Date,
  tz: string,
  exclude?: AccountFilter,
): Promise<LoadPeriodResult> {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const resolved = resolvePeriod(request, localDate(now, timezone));
  if (!resolved.ok) return resolved;
  const { period, previous } = resolved.value;
  const data = await loadSpendData(db, userId, previous ? previous.from : period.from, period.to, { exclude });
  return { ok: true, value: buildSpendingPeriod(data, resolved.value, now, timezone) };
}
