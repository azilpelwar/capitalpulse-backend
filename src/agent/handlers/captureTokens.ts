/**
 * iPhone capture setup for the signed-in user (Clerk):
 *   POST   /spending/capture-tokens {label}       -> {id, token, label, createdAt}
 *   GET    /spending/capture-tokens               -> {tokens:[{id,label,createdAt,lastUsedAt}], shortcutUrl}
 *   DELETE /spending/capture-tokens/{id}          -> {revoked:true}
 *   GET    /spending/capture/review               -> {items:[{id,kind,text,receivedAt}]}
 *   POST   /spending/capture/review/{id}/dismiss  -> {dismissed:true}
 * The plain token is returned once; only its SHA-256 is stored. Another
 * user's id is 404. The review list holds text alerts the rules couldn't read.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { getAgentPool } from '../db.js';
import { toIsoOrNull, type SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import {
  generateWidgetToken,
  hashWidgetToken,
  MAX_ACTIVE_WIDGET_TOKENS,
} from '../spending/widgetTokens.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,DELETE,OPTIONS');
const CreateSchema = z.object({ label: z.string().trim().min(1).max(60) }).strict();
const isUuid = (v: string) => z.string().uuid().safeParse(v).success;

/**
 * iCloud link of the shared "CapitalPulse" Shortcut (CAPTURE_SHORTCUT_URL),
 * or null. Only https://www.icloud.com/shortcuts/ links are passed on.
 */
export function shortcutUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = (env.CAPTURE_SHORTCUT_URL ?? '').trim();
  return /^https:\/\/www\.icloud\.com\/shortcuts\/[A-Za-z0-9]+\/?$/.test(v) ? v : null;
}

export async function handleCaptureTokens(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; env?: NodeJS.ProcessEnv } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const path = event.resource ?? event.path ?? '';
  const isReview = path.includes('/capture/review');

  try {
    const db = deps.db ?? getAgentPool();

    if (isReview && event.httpMethod === 'GET') {
      const result = await db.query(
        `SELECT id::text AS id, kind, text, received_at
           FROM capture_events
          WHERE user_id = $1 AND status = 'unmatched'
          ORDER BY received_at DESC
          LIMIT 50`,
        [userId],
      );
      return json(CORS, 200, {
        items: (result.rows as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          kind: String(r.kind),
          text: r.text == null ? '' : String(r.text),
          receivedAt: toIsoOrNull(r.received_at),
        })),
      });
    }

    if (isReview && event.httpMethod === 'POST') {
      const id = event.pathParameters?.id ?? '';
      if (!isUuid(id)) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid item id'));
      const result = await db.query(
        `UPDATE capture_events SET status = 'dismissed', text = NULL
          WHERE id = $1::uuid AND user_id = $2 AND status = 'unmatched'
          RETURNING id`,
        [id, userId],
      );
      if (result.rows.length === 0) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Item not found'));
      return json(CORS, 200, { dismissed: true });
    }

    if (event.httpMethod === 'POST') {
      const parsed = CreateSchema.safeParse(parseJsonBody(event));
      if (!parsed.success) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {label} (1-60 characters)'));
      }
      const active = await db.query(
        `SELECT COUNT(*)::int AS n FROM capture_tokens WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );
      if (Number((active.rows[0] as { n: number } | undefined)?.n ?? 0) >= MAX_ACTIVE_WIDGET_TOKENS) {
        return json(CORS, 409, errorBody(event, 'TOO_MANY_TOKENS', 'Revoke an existing phone token first'));
      }
      const token = generateWidgetToken();
      const created = await db.query(
        `INSERT INTO capture_tokens (user_id, label, token_hash)
         VALUES ($1, $2, $3)
         RETURNING id::text AS id, label, created_at`,
        [userId, parsed.data.label, hashWidgetToken(token)],
      );
      const row = created.rows[0] as { id: string; label: string; created_at: unknown };
      return json(CORS, 201, { id: row.id, token, label: row.label, createdAt: toIsoOrNull(row.created_at) });
    }

    if (event.httpMethod === 'GET') {
      const result = await db.query(
        `SELECT id::text AS id, label, created_at, last_used_at
           FROM capture_tokens
          WHERE user_id = $1 AND revoked_at IS NULL
          ORDER BY created_at DESC`,
        [userId],
      );
      return json(CORS, 200, {
        tokens: (result.rows as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          label: String(r.label),
          createdAt: toIsoOrNull(r.created_at),
          lastUsedAt: toIsoOrNull(r.last_used_at),
        })),
        shortcutUrl: shortcutUrl(deps.env ?? process.env),
      });
    }

    if (event.httpMethod === 'DELETE') {
      const id = event.pathParameters?.id ?? '';
      if (!isUuid(id)) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid token id'));
      const result = await db.query(
        `UPDATE capture_tokens SET revoked_at = COALESCE(revoked_at, now())
          WHERE id = $1::uuid AND user_id = $2
          RETURNING id`,
        [id, userId],
      );
      if (result.rows.length === 0) return json(CORS, 404, errorBody(event, 'TOKEN_NOT_FOUND', 'Phone token not found'));
      return json(CORS, 200, { revoked: true });
    }

    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  } catch (error) {
    console.error('capture tokens failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleCaptureTokens(event);
