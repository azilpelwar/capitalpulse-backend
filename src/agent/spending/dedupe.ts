/**
 * Email alerts and Plaid report the same card purchase twice. Plaid is the
 * source of truth: an email row that matches a Plaid row (same card last4,
 * same direction, same amount, dates within ±3 days) is marked
 * is_duplicate = true and left out of spend totals.
 *
 * Matching is one-to-one, so two identical coffees on one day only hide two
 * email rows once Plaid has both.
 */
import type { SpendingDb } from './db.js';

export const DEDUPE_WINDOW_DAYS = 3;
/** How far back a reconcile pass looks. */
export const RECONCILE_LOOKBACK_DAYS = 120;

export type DedupeRow = {
  id: string;
  last4: string | null;
  transactionType: string;
  /** Unsigned amount as stored (bank_transactions.amount is positive). */
  amount: number;
  date: string;
};

function dayNumber(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000);
}

function cents(amount: number): number {
  return Math.round(amount * 100);
}

/** Pure: ids of email rows that duplicate a Plaid row. */
export function matchEmailDuplicates(
  emailRows: readonly DedupeRow[],
  plaidRows: readonly DedupeRow[],
  windowDays = DEDUPE_WINDOW_DAYS,
): Set<string> {
  const used = new Set<string>();
  const dups = new Set<string>();
  const emails = [...emailRows].sort((a, b) =>
    a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date),
  );
  for (const email of emails) {
    if (!email.last4) continue;
    const eDay = dayNumber(email.date);
    let best: DedupeRow | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const p of plaidRows) {
      if (used.has(p.id)) continue;
      if (p.last4 !== email.last4) continue;
      if (p.transactionType !== email.transactionType) continue;
      if (cents(p.amount) !== cents(email.amount)) continue;
      const gap = Math.abs(dayNumber(p.date) - eDay);
      if (gap > windowDays) continue;
      if (gap < bestGap || (gap === bestGap && best && p.id < best.id)) {
        best = p;
        bestGap = gap;
      }
    }
    if (best) {
      used.add(best.id);
      dups.add(email.id);
    }
  }
  return dups;
}

type Row = {
  id: string;
  source: string;
  last4: string | null;
  transaction_type: string;
  amount: string | number;
  date: string;
};

/**
 * Recompute is_duplicate for one user's recent email rows. Safe to run after
 * every Plaid or email sync; it only touches source='email' rows.
 * Returns how many email rows are now marked duplicate.
 */
export async function reconcileEmailDuplicates(
  db: SpendingDb,
  userId: string,
): Promise<number> {
  const result = await db.query(
    `SELECT bt.id, bt.source, ba.account_number_last4 AS last4,
            bt.transaction_type, bt.amount, bt.transaction_date::text AS date
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'email')
        AND bt.spend_kind IS NOT NULL
        AND bt.transaction_date >= CURRENT_DATE - $2::int`,
    [userId, RECONCILE_LOOKBACK_DAYS],
  );
  const rows = result.rows as Row[];
  const toDedupe = (r: Row): DedupeRow => ({
    id: String(r.id),
    last4: r.last4 == null ? null : String(r.last4),
    transactionType: String(r.transaction_type),
    amount: Number(r.amount),
    date: String(r.date),
  });
  const emails = rows.filter((r) => r.source === 'email').map(toDedupe);
  if (emails.length === 0) return 0;
  const plaid = rows.filter((r) => r.source === 'plaid').map(toDedupe);
  const dups = matchEmailDuplicates(emails, plaid);
  await db.query(
    `UPDATE bank_transactions
        SET is_duplicate = (id = ANY($3::text[])),
            updated_at = CURRENT_TIMESTAMP
      WHERE user_id = $1
        AND source = 'email'
        AND id = ANY($2::text[])
        AND is_duplicate IS DISTINCT FROM (id = ANY($3::text[]))`,
    [userId, emails.map((e) => e.id), [...dups]],
  );
  return dups.size;
}
