/**
 * Store parsed card-alert emails as spend rows (source 'email').
 *
 * - Messages are parsed deterministically (emailParsers.ts); nothing from an
 *   email is ever given to a model.
 * - The card account is found or created by user + institution + last4, so
 *   two cards from one bank stay separate (the legacy /bank/sync path merges
 *   them; that path is unchanged).
 * - Idempotent: external_id is the Gmail message id and the unique index on
 *   (user_id, source, external_id) makes re-runs no-ops.
 * - Plaid wins: after inserting, email rows that match a Plaid row are marked
 *   is_duplicate (see dedupe.ts).
 */
import { resolveCategory } from './categories.js';
import {
  loadMerchantOverrides,
  newAccountId,
  newTransactionId,
  withTransaction,
  type SpendingDb,
  type SpendingPool,
} from './db.js';
import { reconcileEmailDuplicates } from './dedupe.js';
import { parseCardAlertEmail, type EmailMessage, type ParsedCardAlert } from './emailParsers.js';

export type EmailSyncResult = {
  received: number;
  parsed: number;
  inserted: number;
  duplicates: number;
};

const MAX_MESSAGES = 500;

async function findOrCreateEmailCard(
  db: SpendingDb,
  userId: string,
  alert: ParsedCardAlert,
): Promise<string> {
  const existing = await db.query(
    `SELECT id FROM bank_accounts
      WHERE user_id = $1
        AND source = 'email'
        AND bank_name = $2
        AND account_number_last4 = $3
        AND source_metadata->>'feature' = 'spending'
      ORDER BY created_at
      LIMIT 1`,
    [userId, alert.institution, alert.cardLast4],
  );
  const found = existing.rows[0] as { id: string } | undefined;
  if (found) return String(found.id);
  const created = await db.query(
    `INSERT INTO bank_accounts
       (id, user_id, bank_name, account_type, account_number_last4, currency,
        source, source_metadata, is_active, last_synced)
     VALUES ($1, $2, $3, 'credit_card', $4, $5, 'email', $6::jsonb, true, CURRENT_TIMESTAMP)
     RETURNING id`,
    [
      newAccountId(),
      userId,
      alert.institution,
      alert.cardLast4,
      alert.currency,
      JSON.stringify({ feature: 'spending', parser: alert.institution.toLowerCase() }),
    ],
  );
  return String((created.rows[0] as { id: string }).id);
}

/**
 * Parse and store already-fetched messages for one user.
 * Unparseable or non-allow-listed messages are skipped silently.
 */
export async function syncCardAlertEmails(
  pool: SpendingPool,
  userId: string,
  messages: readonly EmailMessage[],
): Promise<EmailSyncResult> {
  const capped = messages.slice(0, MAX_MESSAGES);
  const parsed: Array<{ id: string; alert: ParsedCardAlert }> = [];
  for (const msg of capped) {
    const id = typeof msg?.id === 'string' ? msg.id.trim().slice(0, 255) : '';
    if (!id) continue;
    const alert = parseCardAlertEmail(msg);
    if (alert) parsed.push({ id, alert });
  }
  if (parsed.length === 0) {
    return { received: messages.length, parsed: 0, inserted: 0, duplicates: 0 };
  }

  return withTransaction(pool, async (db) => {
    const overrides = await loadMerchantOverrides(db, userId);
    const touched = new Set<string>();
    let inserted = 0;
    for (const { id, alert } of parsed) {
      const accountId = await findOrCreateEmailCard(db, userId, alert);
      touched.add(accountId);
      const spending = alert.kind === 'purchase' || alert.kind === 'refund';
      const decision = spending
        ? resolveCategory({ merchant: alert.merchant, overrides })
        : { category: 'other', source: null };
      const result = await db.query(
        `INSERT INTO bank_transactions
           (id, bank_account_id, user_id, transaction_date, description, amount,
            transaction_type, category, source_email_id, confidence_score,
            source, external_id, pending, merchant_name, category_source, spend_kind,
            is_duplicate)
         VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, 1.00,
                 'email', $12, false, $5, $10, $11, false)
         ON CONFLICT (user_id, source, external_id) WHERE external_id IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [
          newTransactionId(),
          accountId,
          userId,
          alert.postedDate,
          alert.merchant,
          Math.abs(alert.amount),
          alert.amount > 0 ? 'debit' : 'credit',
          decision.category,
          id,
          decision.source,
          alert.kind,
          id,
        ],
      );
      inserted += result.rows.length;
    }
    if (touched.size > 0) {
      await db.query(
        `UPDATE bank_accounts SET last_synced = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE user_id = $1 AND id = ANY($2::text[])`,
        [userId, [...touched]],
      );
    }
    const duplicates = await reconcileEmailDuplicates(db, userId);
    return { received: messages.length, parsed: parsed.length, inserted, duplicates };
  });
}
