/**
 * Scheduled card-spending sync (EventBridge, rate(2 hours); the schedule is
 * disabled by default in serverless.yml).
 *
 * - Plaid: every plaid_items row whose products include 'transactions'.
 *   Per-item failures are logged (no secrets, no upstream messages) and saved
 *   in plaid_items.status / error_code; one failure doesn't stop the rest.
 * - Email: only when SPENDING_EMAIL_SYNC_ENABLED === 'true', for users with an
 *   active Gmail connection.
 */
import { getAgentPool } from '../db.js';
import type { SpendingPool } from '../spending/db.js';
import { syncCardAlertEmails } from '../spending/emailSync.js';
import {
  fetchCardAlertEmails,
  getGmailClientForUser,
  isSpendingEmailSyncEnabled,
  type GmailLike,
} from '../spending/gmailAdapter.js';
import { getPlaidSyncClient } from '../spending/plaidClient.js';
import { syncAllTransactionItems, type PlaidSyncClient } from '../spending/plaidSync.js';

export type SpendingSyncDeps = {
  pool?: SpendingPool;
  plaid?: PlaidSyncClient;
  env?: NodeJS.ProcessEnv;
  gmailFor?: (userId: string) => Promise<GmailLike>;
};

export type SpendingSyncResult = {
  plaid: { added: number; modified: number; removed: number; failedItems: number };
  email: { enabled: boolean; users: number; inserted: number; failedUsers: number };
};

const EMAIL_DAYS_BACK = 7;

export async function runSpendingSync(deps: SpendingSyncDeps = {}): Promise<SpendingSyncResult> {
  const pool = deps.pool ?? getAgentPool();
  const env = deps.env ?? process.env;

  const plaid = await syncAllTransactionItems(pool, deps.plaid ?? getPlaidSyncClient());

  const email = { enabled: isSpendingEmailSyncEnabled(env), users: 0, inserted: 0, failedUsers: 0 };
  if (email.enabled) {
    const users = await pool.query(
      `SELECT user_id FROM gmail_connections WHERE is_active = true ORDER BY user_id`,
    );
    const gmailFor = deps.gmailFor ?? getGmailClientForUser;
    for (const row of users.rows as Array<{ user_id: string }>) {
      const userId = String(row.user_id);
      email.users += 1;
      try {
        const messages = await fetchCardAlertEmails(await gmailFor(userId), EMAIL_DAYS_BACK);
        const result = await syncCardAlertEmails(pool, userId, messages);
        email.inserted += result.inserted;
      } catch (error) {
        email.failedUsers += 1;
        console.error('spending email sync failed', { name: (error as Error)?.name ?? 'Error' });
      }
    }
  }

  console.log('spending sync done', { plaid, email });
  return { plaid, email };
}

export const handler = async (): Promise<SpendingSyncResult> => runSpendingSync();
