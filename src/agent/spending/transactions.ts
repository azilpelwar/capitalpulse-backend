/**
 * Every transaction, with how it counts and why (GET /spending/transactions),
 * and the ones only the user can settle (`view=attention`). The builders are
 * pure. Duplicates are left out: the row that replaced them is in the list.
 *
 * Totals here use the counting rules of periods.ts, so a list filtered to a
 * month adds up to that month on the page.
 */
import { unnamedPayments, type UnnamedPayment } from './unnamedPayments.js';
import { normalizeMerchantKey } from './categories.js';
import { categoryOptions } from './categoryLookup.js';
import { countsAs, loadCountContext, type CountContext, type CountReason, type CountsAs } from './countsAs.js';
import type { SpendingDb, SpendingPool } from './db.js';
import { isGenericPayee } from './payeeName.js';
import { setPayeeRule, setRowChoice, type TreatAs } from './payees.js';
import { isIsoDate, merchantGroupKey } from './periods.js';
import { payeeOf } from './personTransfer.js';
import { applyPayeeRulesForUser } from './reconcile.js';
import { fromCents, loadSpendData, parseExclude, toCategoryKey, toCents, type AccountFilter, type SpendData, type SpendRow } from './rows.js';
import { cardLabel, primaryCurrency, type SpendingRowSource } from './summary.js';

export const DEFAULT_PAGE_SIZE = 50;
/** Large enough to export a filtered list in one request. */
export const MAX_PAGE_SIZE = 5000;
export const ATTENTION_LIMIT = 1000;
export const MAX_IDS = 100;

/** Filter values: 'spending' also shows refunds, since they are part of the same total. */
export const TYPE_FILTERS = ['all', 'spending', 'income', 'transfer', 'investment', 'unsure'] as const;
export type TypeFilter = (typeof TYPE_FILTERS)[number];

export const SORTS = ['date', 'amount', 'name', 'category', 'account'] as const;
export type Sort = (typeof SORTS)[number];
export type SortDirection = 'asc' | 'desc';
const FIRST_DIRECTION: Record<Sort, SortDirection> = { date: 'desc', amount: 'desc', name: 'asc', category: 'asc', account: 'asc' };

export type TransactionItem = {
  id: string;
  date: string;
  merchant: string;
  /** The bank's own text. */
  description: string;
  /** Always positive; `direction` says which way it went. */
  amount: number;
  /** Currency of `amount`. */
  currency: string;
  original?: { amount: number; currency: string };
  direction: 'out' | 'in';
  countsAs: CountsAs;
  reason: CountReason;
  category: string;
  cardId: string;
  cardLabel: string;
  pending: boolean;
  source: SpendingRowSource;
  /** The other half of a match: the row and its account. */
  pairedWith: { id: string; cardLabel: string | null } | null;
  /** False when the name could be anybody, so an answer covers this one only. */
  namesPayee: boolean;
};

export type TransactionList = {
  currency: string;
  page: number;
  pageSize: number;
  total: number;
  /** Per filter, with every other filter applied. */
  counts: Record<TypeFilter, number>;
  /** Over all matching rows. Rows with no exchange rate are not in it (`unconverted`). */
  totals: { spending: number; income: number };
  unconverted: number;
  accounts: { id: string; label: string }[];
  /** Currencies the user's accounts are in: what totals can be shown in. */
  currencies: string[];
  /** Categories in this list, whatever category it is narrowed to. */
  categories: string[];
  transactions: TransactionItem[];
};

export type TransactionFilter = {
  q: string;
  type: TypeFilter;
  category: string | null;
  account: string | null;
  /** Merchant key, as `GET /spending/period` and `/spending/recurring` return it. */
  merchant?: string | null;
  /** Only these transactions. */
  ids?: readonly string[] | null;
  sort?: Sort;
  direction?: SortDirection;
  page: number;
  pageSize: number;
};

export function itemsOf(data: SpendData, ctx: CountContext): TransactionItem[] {
  const accounts = new Map(data.accounts.map((a) => [a.id, a]));
  const customKeys = new Set(data.customCategories.map((c) => c.key));
  return data.rows
    .filter((r: SpendRow) => !r.isDuplicate && r.amount !== 0 && accounts.has(r.accountId))
    .map((r) => {
      const c = countsAs({ ...r, currency: r.currency ?? accounts.get(r.accountId)!.currency }, ctx);
      const otherAccount = r.pairedAccountId ? accounts.get(r.pairedAccountId) : undefined;
      return {
        id: r.id,
        date: r.date,
        merchant: r.merchant,
        description: r.description ?? r.merchant,
        amount: Math.abs(r.amount),
        currency: r.currency ?? accounts.get(r.accountId)!.currency,
        ...(r.original ? { original: { amount: Math.abs(r.original.amount), currency: r.original.currency } } : {}),
        direction: r.amount > 0 ? ('out' as const) : ('in' as const),
        ...c,
        category: toCategoryKey(r.category, customKeys),
        cardId: r.accountId,
        cardLabel: cardLabel(accounts.get(r.accountId)),
        pending: r.pending,
        source: r.source,
        pairedWith: r.pairedWith ? { id: r.pairedWith, cardLabel: otherAccount ? cardLabel(otherAccount) : null } : null,
        namesPayee: !isGenericPayee(r.merchant),
      };
    });
}

const inType = (t: TransactionItem, type: TypeFilter) =>
  type === 'all' || t.countsAs === type || (type === 'spending' && t.countsAs === 'refund');

/** Words must all appear; a number also finds amounts ("1,240" or "86.4"). */
function matcher(q: string, data: SpendData): (t: TransactionItem) => boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
  if (words.length === 0) return () => true;
  const labels = new Map(categoryOptions(data.customCategories).map((o) => [o.key, o.label]));
  return (t) => {
    const spending = t.countsAs === 'spending' || t.countsAs === 'refund';
    const day = new Date(`${t.date}T00:00:00Z`);
    const written = day.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).replace(',', '');
    const hay = `${t.merchant} ${t.description} ${t.cardLabel} ${spending ? (labels.get(t.category) ?? '') : ''} ${t.countsAs === 'unsure' ? 'not sure' : t.countsAs} ${t.date} ${written}`.toLowerCase();
    return words.every((w) => {
      if (hay.includes(w)) return true;
      const n = w.replace(/^[a-z]{0,3}[$₹€£]/, '').replace(/,/g, '');
      return /^\d+(\.\d{0,2})?$/.test(n) && [t.amount, t.original?.amount].some((a) => a !== undefined && a.toFixed(2).startsWith(n));
    });
  };
}

/** Same order every time: ties keep the list's own order, newest first. */
function sorted(items: TransactionItem[], data: SpendData, sort: Sort, direction: SortDirection): TransactionItem[] {
  const sign = direction === 'asc' ? 1 : -1;
  if (sort === 'date') {
    return direction === 'desc' ? items : [...items].sort((a, b) => a.date.localeCompare(b.date));
  }
  if (sort === 'amount') {
    const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
    // An amount with no exchange rate can't be ranked against the rest: last either way.
    return [...items].sort((a, b) => Number(b.currency === currency) - Number(a.currency === currency) || sign * (a.amount - b.amount));
  }
  const labels = new Map(categoryOptions(data.customCategories).map((o) => [o.key, o.label]));
  const spending = (t: TransactionItem) => t.countsAs === 'spending' || t.countsAs === 'refund';
  const text = (t: TransactionItem) =>
    sort === 'name' ? t.merchant : sort === 'account' ? t.cardLabel : spending(t) ? (labels.get(t.category) ?? '') : t.countsAs;
  // Only spending has a category; the rest follows it, by what it counts as.
  const group = (t: TransactionItem) => (sort === 'category' && !spending(t) ? 1 : 0);
  const compare = new Intl.Collator('en', { sensitivity: 'base', numeric: true }).compare;
  return [...items].sort((a, b) => group(a) - group(b) || sign * compare(text(a), text(b)));
}

/** Pure. `data` must already cover the wanted dates. */
export function buildTransactionList(data: SpendData, ctx: CountContext, filter: TransactionFilter): TransactionList {
  const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
  const matches = matcher(filter.q, data);
  const ids = filter.ids ? new Set(filter.ids) : null;
  const everyCategory = itemsOf(data, ctx).filter(
    (t) =>
      (!ids || ids.has(t.id)) &&
      (!filter.merchant || merchantGroupKey(t.merchant) === filter.merchant) &&
      (!filter.account || t.cardId === filter.account) &&
      matches(t),
  );
  const isSpending = (t: TransactionItem) => t.countsAs === 'spending' || t.countsAs === 'refund';
  const categories = [...new Set(everyCategory.filter(isSpending).map((t) => t.category))].sort();
  const base = filter.category ? everyCategory.filter((t) => t.category === filter.category && isSpending(t)) : everyCategory;
  const counts = Object.fromEntries(TYPE_FILTERS.map((type) => [type, base.filter((t) => inType(t, type)).length])) as Record<TypeFilter, number>;
  const sort = filter.sort ?? 'date';
  const shown = sorted(base.filter((t) => inType(t, filter.type)), data, sort, filter.direction ?? FIRST_DIRECTION[sort]);
  let spending = 0;
  let income = 0;
  let unconverted = 0;
  for (const t of shown) {
    if (t.currency !== currency) {
      unconverted += 1;
      continue;
    }
    const cents = toCents(t.amount);
    if (t.countsAs === 'spending') spending += cents;
    else if (t.countsAs === 'refund') spending -= cents;
    else if (t.countsAs === 'income') income += cents;
  }
  const start = (filter.page - 1) * filter.pageSize;
  return {
    currency,
    page: filter.page,
    pageSize: filter.pageSize,
    total: shown.length,
    counts,
    totals: { spending: fromCents(spending), income: fromCents(income) },
    unconverted,
    accounts: data.accounts.map((a) => ({ id: a.id, label: cardLabel(a) })),
    currencies: [...new Set(data.accounts.map((a) => a.currency))].sort(),
    categories,
    transactions: shown.slice(start, start + filter.pageSize),
  };
}

export type AttentionItem = {
  /** Newest transaction of the group: what an answer is sent about. */
  transactionId: string;
  merchant: string;
  description: string;
  direction: 'out' | 'in';
  reason: CountReason;
  count: number;
  /** Sum over the group, positive, in `currency`. */
  amount: number;
  currency: string;
  original?: { amount: number; currency: string };
  firstDate: string;
  lastDate: string;
  cardLabel: string;
  namesPayee: boolean;
};

export type Attention = {
  currency: string;
  total: number;
  items: AttentionItem[];
  /** Payments that repeat and have no category that says what they are for. */
  repeating?: UnnamedPayment[];
};

/** Pure. Rows whose answer would change a total, one item per payee, largest first. */
export function buildAttention(data: SpendData, ctx: CountContext): Attention {
  const groups = new Map<string, { first: TransactionItem; rows: TransactionItem[] }>();
  for (const t of itemsOf(data, ctx)) {
    if (t.countsAs !== 'unsure') continue;
    // A line that names nobody is its own question.
    const key = t.namesPayee
      ? `${t.direction}|${t.currency}|${t.original?.currency ?? ''}|${t.reason}|${normalizeMerchantKey(t.merchant)}`
      : t.id;
    const g = groups.get(key);
    if (g) g.rows.push(t);
    else groups.set(key, { first: t, rows: [t] });
  }
  const sum = (values: readonly number[]) => fromCents(values.reduce((a, v) => a + toCents(v), 0));
  const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
  const items = [...groups.values()].map(({ first, rows }): AttentionItem => {
    const dates = rows.map((r) => r.date).sort();
    return {
      transactionId: first.id,
      merchant: first.merchant,
      description: first.description,
      direction: first.direction,
      reason: first.reason,
      count: rows.length,
      amount: sum(rows.map((r) => r.amount)),
      currency: first.currency,
      ...(first.original ? { original: { amount: sum(rows.map((r) => r.original?.amount ?? 0)), currency: first.original.currency } } : {}),
      firstDate: dates[0]!,
      lastDate: dates[dates.length - 1]!,
      cardLabel: first.cardLabel,
      namesPayee: first.namesPayee,
    };
  });
  // Amounts with no rate can't be ranked against the rest: they come last.
  items.sort(
    (a, b) =>
      Number(b.currency === currency) - Number(a.currency === currency) ||
      b.amount - a.amount ||
      a.transactionId.localeCompare(b.transactionId),
  );
  return { currency, total: items.length, items: items.slice(0, ATTENTION_LIMIT) };
}

export type TransactionQuery = Record<string, string | undefined>;
type Parsed = { from: string; to: string; exclude: AccountFilter; filter: TransactionFilter };

export function parseTransactionQuery(q: TransactionQuery): { ok: true; value: Parsed } | { ok: false; message: string } {
  for (const key of ['from', 'to'] as const) {
    if (q[key] && !isIsoDate(q[key])) return { ok: false, message: 'from and to must be dates (YYYY-MM-DD)' };
  }
  const from = q.from || '1900-01-01';
  const to = q.to || '9999-12-31';
  if (from > to) return { ok: false, message: 'from must not be after to' };
  const type = (q.type || 'all') as TypeFilter;
  if (!TYPE_FILTERS.includes(type)) return { ok: false, message: `type must be one of ${TYPE_FILTERS.join(', ')}` };
  const sort = (q.sort || 'date') as Sort;
  if (!SORTS.includes(sort)) return { ok: false, message: `sort must be one of ${SORTS.join(', ')}` };
  const direction = (q.direction || FIRST_DIRECTION[sort]) as SortDirection;
  if (direction !== 'asc' && direction !== 'desc') return { ok: false, message: 'direction must be asc or desc' };
  const page = Number(q.page || 1);
  const pageSize = Number(q.pageSize || DEFAULT_PAGE_SIZE);
  if (!Number.isInteger(page) || page < 1) return { ok: false, message: 'page must be a whole number from 1' };
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    return { ok: false, message: `pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}` };
  }
  const ids = q.ids ? q.ids.split(',').filter(Boolean) : null;
  if (ids && ids.length > MAX_IDS) return { ok: false, message: `ids can hold at most ${MAX_IDS} transactions` };
  const filter: TransactionFilter = {
    q: (q.q ?? '').slice(0, 200),
    type,
    category: q.category || null,
    account: q.account || null,
    merchant: q.merchant || null,
    ids,
    sort,
    direction,
    page,
    pageSize,
  };
  return { ok: true, value: { from, to, exclude: parseExclude(q.exclude), filter } };
}

export async function loadTransactions(db: SpendingDb, userId: string, query: Parsed): Promise<TransactionList> {
  const data = await loadSpendData(db, userId, query.from, query.to, { exclude: query.exclude });
  return buildTransactionList(data, await loadCountContext(db, userId, data.accounts), query.filter);
}

export async function loadAttention(db: SpendingDb, userId: string, exclude?: AccountFilter, now: Date = new Date()): Promise<Attention> {
  const data = await loadSpendData(db, userId, '1900-01-01', '9999-12-31', { exclude });
  return {
    ...buildAttention(data, await loadCountContext(db, userId, data.accounts)),
    repeating: unnamedPayments(data, now.toISOString().slice(0, 10)),
  };
}

/**
 * Save how a transaction counts. `all` covers everything from the same payee,
 * past and future; a line that names nobody is always answered on its own.
 * Null when the row is not theirs, or a match settles it.
 */
export async function setCountsAs(
  pool: SpendingPool,
  userId: string,
  transactionId: string,
  treatAs: TreatAs,
  applyTo: 'one' | 'all',
): Promise<{ appliedTo: 'one' | 'all' } | null> {
  const found = await pool.query(
    `SELECT COALESCE(merchant_name, description, '') AS merchant, COALESCE(description, '') AS description, transaction_type
       FROM bank_transactions
      WHERE user_id = $1 AND id = $2 AND paired_with IS NULL AND is_duplicate IS NOT TRUE`,
    [userId, transactionId],
  );
  const row = found.rows[0] as { merchant: string; description: string; transaction_type: string } | undefined;
  if (!row) return null;
  const apply = (db: SpendingDb) => applyPayeeRulesForUser(db, userId);
  const payee = payeeOf(row);
  if (applyTo === 'all' && !isGenericPayee(payee)) {
    const updated = await setPayeeRule(pool, userId, payee, row.transaction_type === 'credit' ? 'credit' : 'debit', treatAs, async (db) => {
      // This row follows its payee from now on.
      await db.query(`UPDATE bank_transactions SET user_treat_as = NULL WHERE user_id = $1 AND id = $2`, [userId, transactionId]);
      return apply(db);
    });
    if (updated !== null) return { appliedTo: 'all' };
  }
  return (await setRowChoice(pool, userId, transactionId, treatAs, apply)) ? { appliedTo: 'one' } : null;
}

