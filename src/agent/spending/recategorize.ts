/**
 * Re-run automatic categories over a user's existing spending rows, so better
 * keyword rules and newly learned Plaid merchants also fix older rows.
 *
 * Only rows whose category came from a rule, from learning, or from nothing
 * (category_source NULL / 'rule' / 'learned') are touched. Rows the user set
 * ('user') and rows Plaid categorized ('plaid') are never changed here.
 */
import { normalizeMerchantKey, resolveCategory } from './categories.js';
import { loadCategoryContext, withTransaction, type SpendingDb, type SpendingPool } from './db.js';

const BATCH = 500;

/**
 * `merchantKeyPrefix` limits the run to rows whose normalized merchant key is
 * that key or starts with it as whole words (used after a manual pick).
 */
export async function recategorizeUserRows(
  db: SpendingDb,
  userId: string,
  opts: { merchantKeyPrefix?: string } = {},
): Promise<number> {
  const prefix = opts.merchantKeyPrefix;
  const categories = await loadCategoryContext(db, userId);
  const result = await db.query(
    `SELECT id, COALESCE(merchant_name, description, '') AS merchant, COALESCE(description, '') AS description, category, category_source
       FROM bank_transactions
      WHERE user_id = $1
        AND source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND spend_kind IN ('purchase', 'refund')
        AND (category_source IS NULL OR category_source IN ('rule', 'learned'))`,
    [userId],
  );
  const changes: Array<{ id: string; category: string; source: string | null }> = [];
  for (const row of result.rows as Array<{ id: string; merchant: string; description: string; category: string | null; category_source: string | null }>) {
    if (prefix !== undefined) {
      const key = normalizeMerchantKey(row.merchant);
      if (key !== prefix && !key.startsWith(`${prefix} `)) continue;
    }
    const decision = resolveCategory({ merchant: row.merchant, description: row.description || row.merchant, ...categories });
    if (decision.category !== row.category || decision.source !== row.category_source) {
      changes.push({ id: String(row.id), category: decision.category, source: decision.source });
    }
  }
  for (let i = 0; i < changes.length; i += BATCH) {
    const batch = changes.slice(i, i + BATCH);
    await db.query(
      `UPDATE bank_transactions bt
          SET category = c.category, category_source = c.source, updated_at = CURRENT_TIMESTAMP
         FROM unnest($2::text[], $3::text[], $4::text[]) AS c(id, category, source)
        WHERE bt.user_id = $1 AND bt.id = c.id`,
      [userId, batch.map((c) => c.id), batch.map((c) => c.category), batch.map((c) => c.source)],
    );
  }
  return changes.length;
}

/** Same, in its own transaction. Returns how many rows changed. */
export async function recategorizeUser(pool: SpendingPool, userId: string): Promise<number> {
  return withTransaction(pool, (db) => recategorizeUserRows(db, userId));
}
