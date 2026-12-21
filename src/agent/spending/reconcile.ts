/**
 * Cross-source dedupe for spending rows.
 *
 * The same purchase can arrive four ways: a Plaid transaction, a line on an
 * imported statement, a Gmail alert, and an iPhone capture (Apple Pay tap or
 * bank text alert). The most authoritative source wins:
 * plaid > statement > gmail > shortcut. The other row stays (an early Gmail alert
 * is still useful) but is flagged is_duplicate = true with duplicate_of set,
 * so spend totals count it once.
 *
 * A pair matches when: same user, same direction (debit/credit), same
 * currency, same amount to the cent, dates at most 3 days apart, and the
 * card/account last 4 agree when both rows have one. An iPhone tap may
 * also match a row up to 20% (at most $25) higher or lower when the merchant
 * names share a word: a tap is the authorised amount, and the posted
 * amount can differ (tip added later, currency rounding). Among several
 * candidates the closest date wins, then the closest merchant name. A row
 * absorbs at most one row from each lower source.
 *
 * Superseded rows: once Plaid (posted rows) or an imported statement covers a
 * card for a date range, that source is the truth for the range. An alert or
 * tap for the same card (same last 4 and currency) inside the range that
 * matched nothing there is flagged is_duplicate with duplicate_of NULL. This
 * drops pre-authorisations that were reversed or posted at a different
 * amount (hotel, fuel, restaurant holds). The last MAX_DAY_GAP days of each
 * range are left alone, since those charges may still post. Rows with no
 * last 4 are never superseded: we can't tell which card they were on.
 */
import { normalizeMerchantKey } from './categories.js';
import type { SpendingDb } from './db.js';

export type SpendSource = 'plaid' | 'statement' | 'gmail' | 'shortcut';

export const SOURCE_PRIORITY: Record<SpendSource, number> = { plaid: 4, statement: 3, gmail: 2, shortcut: 1 };

/** Sources reconcile reads (all of them). */
export const RECONCILE_SOURCES: readonly SpendSource[] = ['plaid', 'statement', 'gmail', 'shortcut'];

export type ReconcileRow = {
  id: string;
  source: SpendSource;
  date: string;
  amountCents: number;
  direction: 'debit' | 'credit';
  currency: string;
  last4: string | null;
  merchant: string;
  isDuplicate: boolean;
  /** Plaid pending rows don't count as coverage. */
  pending?: boolean;
};

export const MAX_DAY_GAP = 3;

function dayNumber(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000);
}

function merchantScore(a: string, b: string): number {
  const ta = new Set(normalizeMerchantKey(a).split(' ').filter(Boolean));
  const tb = new Set(normalizeMerchantKey(b).split(' ').filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / Math.max(ta.size, tb.size);
}

function amountsMatch(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.amountCents === high.amountCents) return true;
  if (low.source !== 'shortcut') return false;
  const diff = Math.abs(low.amountCents - high.amountCents);
  const limit = Math.min(Math.round(high.amountCents * 0.2), 2500);
  return diff <= limit && merchantScore(low.merchant, high.merchant) > 0;
}

export function rowsMatch(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.direction !== high.direction) return false;
  if (!amountsMatch(low, high)) return false;
  if (low.currency !== high.currency) return false;
  if (low.last4 && high.last4 && low.last4 !== high.last4) return false;
  return Math.abs(dayNumber(low.date) - dayNumber(high.date)) <= MAX_DAY_GAP;
}

/** Pure: which lower-priority rows duplicate which higher-priority rows. */
export function findDuplicates(rows: readonly ReconcileRow[]): Array<{ id: string; duplicateOf: string }> {
  const live = rows.filter((r) => !r.isDuplicate);
  const result: Array<{ id: string; duplicateOf: string }> = [];
  // key: `${highId}|${lowSource}` -> taken
  const taken = new Set<string>();
  const matchedLow = new Set<string>();

  // Statement rows first, so a statement row already matched to Plaid can't
  // then absorb a Gmail row (the Gmail row should point at Plaid).
  const lows = [...live]
    .filter((r) => r.source !== 'plaid')
    .sort((a, b) => SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source]);
  for (const low of lows) {
    const candidates = live
      .filter(
        (high) =>
          SOURCE_PRIORITY[high.source] > SOURCE_PRIORITY[low.source] &&
          !matchedLow.has(high.id) &&
          !taken.has(`${high.id}|${low.source}`) &&
          rowsMatch(low, high),
      )
      .map((high) => ({
        high,
        gap: Math.abs(dayNumber(low.date) - dayNumber(high.date)),
        score: merchantScore(low.merchant, high.merchant),
      }))
      .sort(
        (a, b) =>
          SOURCE_PRIORITY[b.high.source] - SOURCE_PRIORITY[a.high.source] ||
          Number(b.high.amountCents === low.amountCents) - Number(a.high.amountCents === low.amountCents) ||
          a.gap - b.gap ||
          b.score - a.score ||
          (a.high.id < b.high.id ? -1 : 1),
      );
    const best = candidates[0];
    if (!best) continue;
    taken.add(`${best.high.id}|${low.source}`);
    matchedLow.add(low.id);
    result.push({ id: low.id, duplicateOf: best.high.id });
  }
  return result;
}

/**
 * Pure: alert/tap rows inside a Plaid or statement date range for the same
 * card that matched nothing there (see the header). `alreadyMatched` holds
 * ids findDuplicates just flagged.
 */
export function findSuperseded(rows: readonly ReconcileRow[], alreadyMatched: ReadonlySet<string> = new Set()): string[] {
  const ranges = new Map<string, { min: number; max: number }>();
  for (const r of rows) {
    if ((r.source !== 'plaid' && r.source !== 'statement') || r.pending || !r.last4) continue;
    const key = `${r.last4}|${r.currency}`;
    const d = dayNumber(r.date);
    const cur = ranges.get(key);
    if (!cur) ranges.set(key, { min: d, max: d });
    else {
      cur.min = Math.min(cur.min, d);
      cur.max = Math.max(cur.max, d);
    }
  }
  const out: string[] = [];
  for (const r of rows) {
    if (r.isDuplicate || alreadyMatched.has(r.id)) continue;
    if (r.source !== 'gmail' && r.source !== 'shortcut') continue;
    if (!r.last4) continue;
    const range = ranges.get(`${r.last4}|${r.currency}`);
    if (!range) continue;
    const d = dayNumber(r.date);
    if (d >= range.min && d <= range.max - MAX_DAY_GAP) out.push(r.id);
  }
  return out;
}

/**
 * Load one user's rows from `fromDate` and flag duplicates. Returns how many
 * rows were newly flagged. Every statement is scoped by user.
 */
export async function reconcileUser(db: SpendingDb, userId: string, fromDate: string): Promise<number> {
  const result = await db.query(
    `SELECT bt.id, bt.source, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            ba.currency, ba.account_number_last4, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.is_duplicate, bt.pending
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'statement', 'gmail', 'shortcut')
        AND bt.transaction_date >= ($2::date - ${MAX_DAY_GAP})`,
    [userId, fromDate],
  );
  const rows: ReconcileRow[] = (result.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    source: String(r.source) as SpendSource,
    date: String(r.date),
    amountCents: Math.round(Number(r.amount) * 100),
    direction: r.transaction_type === 'credit' ? 'credit' : 'debit',
    currency: String(r.currency ?? '').toUpperCase(),
    last4: r.account_number_last4 == null ? null : String(r.account_number_last4),
    merchant: String(r.merchant ?? ''),
    isDuplicate: r.is_duplicate === true,
    pending: r.pending === true,
  }));
  const dups = findDuplicates(rows);
  for (const d of dups) {
    await db.query(
      `UPDATE bank_transactions
          SET is_duplicate = true, duplicate_of = $3, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2`,
      [userId, d.id, d.duplicateOf],
    );
  }
  const superseded = findSuperseded(rows, new Set(dups.map((d) => d.id)));
  if (superseded.length > 0) {
    await db.query(
      `UPDATE bank_transactions
          SET is_duplicate = true, duplicate_of = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = ANY($2::text[]) AND source IN ('gmail', 'shortcut')`,
      [userId, superseded],
    );
  }
  return dups.length + superseded.length;
}
