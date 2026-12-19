/**
 * Scheduled card-spending sync (EventBridge, rate(2 hours); the schedule is
 * disabled by default in serverless.yml).
 *
 * Plaid Transactions is the only spending source: every plaid_items row whose
 * products include 'transactions'. Per-item failures are logged (no secrets,
 * no upstream messages) and saved in plaid_items.status / error_code; one
 * failure doesn't stop the rest.
 */
import { getAgentPool } from '../db.js';
import type { SpendingPool } from '../spending/db.js';
import { getPlaidSyncClient } from '../spending/plaidClient.js';
import { syncAllTransactionItems, type PlaidSyncClient } from '../spending/plaidSync.js';

export type SpendingSyncDeps = {
  pool?: SpendingPool;
  plaid?: PlaidSyncClient;
};

export type SpendingSyncResult = {
  plaid: { added: number; modified: number; removed: number; failedItems: number };
};

export async function runSpendingSync(deps: SpendingSyncDeps = {}): Promise<SpendingSyncResult> {
  const pool = deps.pool ?? getAgentPool();
  const plaid = await syncAllTransactionItems(pool, deps.plaid ?? (await getPlaidSyncClient()));
  console.log('spending sync done', { plaid });
  return { plaid };
}

export const handler = async (): Promise<SpendingSyncResult> => runSpendingSync();
