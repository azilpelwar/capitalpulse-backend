/**
 * Custom spending categories and re-running automatic categories.
 *
 *   GET    /spending/categories             -> {builtIn: string[], custom: [{key, label}], leftOut, countPeople}
 *                                              leftOut: payees whose money counts nowhere (spending/payees.ts)
 *   POST   /spending/categories {label}     -> 201 {key, label}
 *   DELETE /spending/categories/{key}       -> {deleted: true, moved}
 *   POST   /spending/recategorize           -> {updated}
 *
 * Deleting a custom category removes its merchant overrides and sends its
 * rows back through the automatic rules. Every statement is scoped by the
 * authorizer userId.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import {
  cleanCategoryLabel,
  customCategoryKey,
  isCustomCategoryKey,
  SPENDING_CATEGORIES,
} from '../spending/categories.js';
import { loadCustomCategories, withTransaction, type SpendingDb, type SpendingPool } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { listLeftOut, loadPayeeRules, PEOPLE_DEFAULT } from '../spending/payees.js';
import { recategorizeUser, recategorizeUserRows } from '../spending/recategorize.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,DELETE,OPTIONS');

/** Upper bound on custom categories per user. */
export const MAX_CUSTOM_CATEGORIES = 50;

export type CreateResult =
  | { ok: true; key: string; label: string }
  | { ok: false; reason: 'invalid' | 'exists' | 'limit' };

export async function createCustomCategory(
  pool: SpendingPool,
  userId: string,
  rawLabel: unknown,
): Promise<CreateResult> {
  const label = cleanCategoryLabel(rawLabel);
  const key = label ? customCategoryKey(label) : null;
  if (!label || !key) return { ok: false, reason: 'invalid' };
  // A label that matches a built-in one ("Dining") would only duplicate it.
  if ((SPENDING_CATEGORIES as readonly string[]).includes(key.slice(2))) return { ok: false, reason: 'exists' };
  return withTransaction(pool, async (db: SpendingDb) => {
    const count = await db.query(`SELECT count(*)::int AS n FROM user_categories WHERE user_id = $1`, [userId]);
    if (Number((count.rows[0] as { n: number } | undefined)?.n ?? 0) >= MAX_CUSTOM_CATEGORIES) {
      return { ok: false, reason: 'limit' } as const;
    }
    const inserted = await db.query(
      `INSERT INTO user_categories (user_id, key, label) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO NOTHING
       RETURNING key, label`,
      [userId, key, label],
    );
    if (inserted.rows.length === 0) return { ok: false, reason: 'exists' } as const;
    return { ok: true, key, label } as const;
  });
}

/** Returns null when the key is not one of the user's categories. */
export async function deleteCustomCategory(
  pool: SpendingPool,
  userId: string,
  key: string,
): Promise<{ moved: number } | null> {
  if (!isCustomCategoryKey(key)) return null;
  return withTransaction(pool, async (db: SpendingDb) => {
    const deleted = await db.query(
      `DELETE FROM user_categories WHERE user_id = $1 AND key = $2 RETURNING key`,
      [userId, key],
    );
    if (deleted.rows.length === 0) return null;
    await db.query(`DELETE FROM merchant_categories WHERE user_id = $1 AND category = $2`, [userId, key]);
    const moved = await db.query(
      `UPDATE bank_transactions
          SET category = 'other', category_source = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND category = $2
        RETURNING id`,
      [userId, key],
    );
    await recategorizeUserRows(db, userId);
    return { moved: moved.rows.length };
  });
}

function isRecategorize(event: APIGatewayProxyEvent): boolean {
  const path = event.resource || event.path || '';
  return path.endsWith('/recategorize');
}

export async function handleSpendingCategories(
  event: APIGatewayProxyEvent,
  deps: { pool?: SpendingPool } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const pool = () => deps.pool ?? getAgentPool();
  const method = event.httpMethod;
  try {
    if (isRecategorize(event)) {
      if (method !== 'POST') return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
      const updated = await recategorizeUser(pool(), userId);
      return json(CORS, 200, { updated });
    }
    if (method === 'GET') {
      const custom = await loadCustomCategories(pool(), userId);
      const countPeople = (await loadPayeeRules(pool(), userId)).get(`debit|${PEOPLE_DEFAULT}`) !== 'leave_out';
      return json(CORS, 200, { builtIn: [...SPENDING_CATEGORIES], custom, leftOut: await listLeftOut(pool(), userId), countPeople });
    }
    if (method === 'POST') {
      const body = parseJsonBody(event);
      if (!body || Object.keys(body).some((k) => k !== 'label')) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {label}'));
      }
      const result = await createCustomCategory(pool(), userId, body.label);
      if (!result.ok) {
        if (result.reason === 'invalid') {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Name must be 1 to 40 characters with a letter or digit'));
        }
        if (result.reason === 'limit') {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', `You can have up to ${MAX_CUSTOM_CATEGORIES} categories`));
        }
        return json(CORS, 409, errorBody(event, 'CONFLICT', 'A category with that name already exists'));
      }
      return json(CORS, 201, { key: result.key, label: result.label });
    }
    if (method === 'DELETE') {
      const key = event.pathParameters?.key ?? '';
      const result = await deleteCustomCategory(pool(), userId, key);
      if (!result) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Category not found'));
      return json(CORS, 200, { deleted: true, moved: result.moved });
    }
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  } catch (error) {
    console.error('spending categories failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingCategories(event);
