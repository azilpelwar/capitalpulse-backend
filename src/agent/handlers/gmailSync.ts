/**
 * Scheduled Gmail bank-alert sync (EventBridge, rate(10 minutes); disabled
 * by default in serverless.yml until migration 011 is applied and Gmail is
 * connected). docs/GMAIL.md.
 *
 * Lambda timeout is 300 s; the run stops starting backfill pages after 240 s
 * so the last page and the reconcile step finish in time.
 */
import { getAgentPool } from '../db.js';
import type { SpendingDb } from '../spending/db.js';
import { syncAllGmail, type GmailSyncDeps } from '../spending/gmail/sync.js';

export async function runGmailSync(deps: GmailSyncDeps & { db?: SpendingDb } = {}) {
  const db = deps.db ?? getAgentPool();
  const result = await syncAllGmail(db, { deadline: Date.now() + 240_000, ...deps });
  console.log('gmail sync done', result);
  return result;
}

export const handler = async () => runGmailSync();
