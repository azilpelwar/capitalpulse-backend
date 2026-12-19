/**
 * Entry points the legacy JS /plaid handler calls for purpose 'spending'
 * (src/functions/plaid-integration/index.js requires the compiled
 * dist/spending/plaidRouter.js). Kept in TypeScript so the sync logic lives
 * in one tested place.
 */
import type { SpendingPool } from './db.js';
import { getPlaidSyncClient } from './plaidClient.js';
import {
  loadTransactionItems,
  recordPlaidItemError,
  syncAllTransactionItems,
  syncPlaidItem,
  type PlaidSyncClient,
  type SyncCounts,
} from './plaidSync.js';

/** POST /plaid {action:'sync_transactions'}: the caller's items only. */
export async function syncTransactionsForUser(
  pool: SpendingPool,
  userId: string,
  client?: PlaidSyncClient,
): Promise<SyncCounts & { failedItems: number }> {
  return syncAllTransactionItems(pool, client ?? (await getPlaidSyncClient()), userId);
}

/** Initial sync right after exchange_token; one item, one user. */
export async function initialSyncForItem(
  pool: SpendingPool,
  userId: string,
  itemId: number,
  clientArg?: PlaidSyncClient,
): Promise<SyncCounts | null> {
  const client = clientArg ?? (await getPlaidSyncClient());
  const items = await loadTransactionItems(pool, userId);
  const item = items.find((i) => i.id === itemId);
  if (!item) return null;
  try {
    return await syncPlaidItem(pool, client, item);
  } catch (error) {
    await recordPlaidItemError(pool, item.id, error);
    throw error;
  }
}
