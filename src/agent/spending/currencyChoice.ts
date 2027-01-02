/**
 * The currency of a user's spending totals, stored on the user so it stays
 * when accounts come and go (primaryCurrency in summary.ts).
 */
import type { SpendingDb } from './db.js';

const SPENDING_ACCOUNT = `is_active AND source IN ('plaid', 'gmail', 'statement', 'shortcut') AND source_metadata->>'feature' = 'spending'`;

/** Settle it once, on the currency most accounts are in. A user who has one keeps it. */
export async function settleCurrency(db: SpendingDb, userId: string): Promise<void> {
  await db.query(
    `UPDATE users SET spending_currency = (
        SELECT upper(currency) FROM bank_accounts
         WHERE user_id = $1 AND ${SPENDING_ACCOUNT} AND currency ~ '^[A-Za-z]{3}$'
         GROUP BY 1 ORDER BY count(*) DESC, (upper(currency) = 'CAD') DESC, 1 LIMIT 1)
      WHERE user_id = $1 AND spending_currency IS NULL`,
    [userId],
  );
}

/** The user's own pick. False when none of their accounts is in it. */
export async function chooseCurrency(db: SpendingDb, userId: string, currency: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE users SET spending_currency = $2
      WHERE user_id = $1
        AND EXISTS (SELECT 1 FROM bank_accounts WHERE user_id = $1 AND ${SPENDING_ACCOUNT} AND upper(currency) = $2)
      RETURNING user_id`,
    [userId, currency],
  );
  return r.rows.length > 0;
}
