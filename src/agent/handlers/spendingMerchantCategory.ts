/**
 * PUT /spending/merchant-category {merchant, category} -> {updated}
 *
 * PUT /spending/merchant-category {merchant, direction, treatAs} -> {updated}
 *
 * The second form says whether money to (debit) or from (credit) a payee
 * counts: 'count', 'leave_out' or 'refund'; merchant '*' sets the default
 * for payments to people (payee_rules, see spending/payees.ts).
 *
 * `category` is a built-in category or one of the caller's custom keys.
 * Saves a per-user override (merchant_categories) and re-labels that user's
 * card rows for the same normalized merchant (category_source = 'user').
 * Every statement is scoped by the authorizer userId.
 */
import { isGenericPayee } from '../spending/payeeName.js';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { getAgentPool } from '../db.js';
import { isCategoryKey, isSpendingCategory, normalizeMerchantKey } from '../spending/categories.js';
import { withTransaction, type SpendingDb, type SpendingPool } from '../spending/db.js';
import { setPayeeRule, TREAT_AS } from '../spending/payees.js';
import { applyPayeeRulesForUser } from '../spending/reconcile.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { spellings } from '../spending/bulk.js';
import { recategorizeUserRows } from '../spending/recategorize.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('PUT,OPTIONS');

const BodySchema = z
  .object({
    merchant: z.string().trim().min(1).max(200),
    category: z.string().refine(isCategoryKey),
  })
  .strict();

const PayeeSchema = z
  .object({
    merchant: z.string().trim().min(1).max(200),
    direction: z.enum(['debit', 'credit']),
    treatAs: z.enum(TREAT_AS),
  })
  .strict();

/**
 * Apply an override for one user. Returns how many rows changed, null when the
 * merchant names nobody ("WIRE TRANSFER 000112": a category for that name would
 * cover unrelated payments; PUT /spending/transactions sets it for one), or 'unknown_category' when a custom key is not one
 * of the user's categories.
 */
export async function setMerchantCategory(
  pool: SpendingPool,
  userId: string,
  merchant: string,
  category: string,
): Promise<number | null | 'unknown_category'> {
  const key = normalizeMerchantKey(merchant);
  if (!key || isGenericPayee(merchant)) return null;
  return withTransaction(pool, async (db: SpendingDb) => {
    if (!isSpendingCategory(category)) {
      const own = await db.query(`SELECT 1 FROM user_categories WHERE user_id = $1 AND key = $2`, [userId, category]);
      if (own.rows.length === 0) return 'unknown_category' as const;
    }
    const keys = await spellings(db, userId, [merchant]);
    await db.query(
      `INSERT INTO merchant_categories (user_id, merchant_key, category, updated_at)
       SELECT $1, k, $3, now() FROM unnest($2::text[]) AS k
       ON CONFLICT (user_id, merchant_key)
       DO UPDATE SET category = EXCLUDED.category, updated_at = now()`,
      [userId, [...keys], category],
    );
    const candidates = await db.query(
      `SELECT id, COALESCE(merchant_name, description, '') AS merchant
         FROM bank_transactions
        WHERE user_id = $1
          AND source IN ('plaid', 'gmail', 'statement', 'shortcut')
          AND spend_kind IN ('purchase', 'refund')`,
      [userId],
    );
    const ids = (candidates.rows as Array<{ id: string; merchant: string }>)
      .filter((r) => keys.has(normalizeMerchantKey(r.merchant)))
      .map((r) => String(r.id));
    const updated =
      ids.length === 0
        ? { rows: [] }
        : await db.query(
            `UPDATE bank_transactions
                SET category = $3, category_source = 'user', updated_at = CURRENT_TIMESTAMP
              WHERE user_id = $1 AND id = ANY($2::text[])
              RETURNING id`,
            [userId, ids, category],
          );
    // Longer merchant names that start with this one ("UNCLE JACKS TORONTO")
    // and still carry an automatic category pick the override up too.
    const widened = await recategorizeUserRows(db, userId, { merchantKeyPrefix: key });
    return updated.rows.length + widened;
  });
}

export async function handleMerchantCategory(
  event: APIGatewayProxyEvent,
  deps: { pool?: SpendingPool } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  if (event.httpMethod !== 'PUT') {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  }
  const body = parseJsonBody(event);
  const payee = PayeeSchema.safeParse(body);
  const parsed = BodySchema.safeParse(body);
  if (!payee.success && !parsed.success) {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {merchant, category} or {merchant, direction, treatAs}'));
  }
  try {
    const pool = deps.pool ?? getAgentPool();
    const updated = payee.success
      ? await setPayeeRule(pool, userId, payee.data.merchant, payee.data.direction, payee.data.treatAs, (db) =>
          applyPayeeRulesForUser(db, userId),
        )
      : await setMerchantCategory(pool, userId, parsed.data!.merchant, parsed.data!.category);
    if (updated === 'unknown_category') {
      return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unknown category'));
    }
    if (updated === null) {
      return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'This name does not say who was paid'));
    }
    return json(CORS, 200, { updated });
  } catch (error) {
    console.error('merchant category update failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleMerchantCategory(event);
