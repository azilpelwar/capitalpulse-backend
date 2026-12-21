/**
 * Cross-source dedupe for spending rows.
 *
 * The same purchase can arrive three ways: a Plaid transaction, a Gmail
 * alert, and a line on an imported statement. The most authoritative source
 * wins: plaid > statement > gmail. The other row stays (an early Gmail alert
 * is still useful) but is flagged is_duplicate = true with duplicate_of set,
 * so spend totals count it once.
 *
 * A pair matches when: same user, same direction (debit/credit), same
 * currency, same amount to the cent, dates at most 3 days apart, and the
 * card/account last 4 agree when both rows have one. Among several
 * candidates the closest date wins, then the closest merchant name. A row
 * absorbs at most one row from each lower source.
 */
import { normalizeMerchantKey } from './categories.js';
import type { SpendingDb } from './db.js';

export type SpendSource = 'plaid' | 'statement' | 'gmail';

export const SOURCE_PRIORITY: Record<SpendSource, number> = { plaid: 3, statement: 2, gmail: 1 };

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

export function rowsMatch(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.direction !== high.direction) return false;
  if (low.amountCents !== high.amountCents) return false;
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
 * Load one user's rows from `fromDate` and flag duplicates. Returns how many
 * rows were newly flagged. Every statement is scoped by user.
 */
export async function reconcileUser(db: SpendingDb, userId: string, fromDate: string): Promise<number> {
  const result = await db.query(
    `SELECT bt.id, bt.source, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            ba.currency, ba.account_number_last4, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.is_duplicate
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'statement', 'gmail')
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
  return dups.length;
}
