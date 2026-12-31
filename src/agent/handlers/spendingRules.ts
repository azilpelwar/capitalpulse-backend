/**
 * Brings every user's stored transactions in line with the current counting
 * and category rules. How a row counts is saved when it arrives, so without this a release
 * that improves the rules would leave older rows as they were until something
 * else touched them. `yarn deploy:dev` invokes it after deploying; the daily run is a
 * safety net. Rows that already agree are not written, users' own answers win,
 * and one user's failure doesn't stop the rest.
 */
import { getAgentPool } from '../db.js';
import { withTransaction, type SpendingPool } from '../spending/db.js';
import { settleCurrency } from '../spending/currencyChoice.js';
import { recategorizeUserRows } from '../spending/recategorize.js';
import { applyPayeeRulesForUser, reconcileUser } from '../spending/reconcile.js';

export type SpendingRulesResult = { users: number; changed: number; failed: number };

export async function runSpendingRules(deps: { pool?: SpendingPool } = {}): Promise<SpendingRulesResult> {
  const pool = deps.pool ?? getAgentPool();
  const users = await pool.query(`SELECT DISTINCT user_id FROM bank_transactions ORDER BY user_id`);
  const out: SpendingRulesResult = { users: users.rows.length, changed: 0, failed: 0 };
  for (const { user_id: userId } of users.rows as Array<{ user_id: string }>) {
    try {
      out.changed += await withTransaction(
        pool,
        async (db) => {
          await settleCurrency(db, userId);
          const counted = await applyPayeeRulesForUser(db, userId);
          // Matching rules get better too: look at every stored row again.
          return counted + (await reconcileUser(db, userId, '1970-01-01')) + (await recategorizeUserRows(db, userId));
        },
      );
    } catch (error) {
      out.failed += 1;
      console.error('spending rules failed for one user', { error: error instanceof Error ? error.name : 'unknown' });
    }
  }
  console.log('spending rules done', out);
  return out;
}

export const handler = async (): Promise<SpendingRulesResult> => runSpendingRules();
