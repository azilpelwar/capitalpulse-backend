/**
 * Widget tokens for the signed-in user:
 *   POST   /spending/widget-tokens {label}  -> {id, token, label, createdAt}
 *   GET    /spending/widget-tokens          -> {enabled, tokens:[{id,label,createdAt,lastUsedAt}]}
 *   DELETE /spending/widget-tokens/{id}     -> {revoked:true}
 * `enabled` says whether GET /spending/widget is switched on, so Settings can
 * warn that links won't open yet.
 * The plain token is returned once; only its SHA-256 is stored. Another
 * user's id is 404.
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
import { isFeatureOn } from '../features.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,DELETE,OPTIONS');

const CreateSchema = z.object({ label: z.string().trim().min(1).max(60) }).strict();

export async function handleWidgetTokens(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; env?: NodeJS.ProcessEnv } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));

  try {
    const db = deps.db ?? getAgentPool();

    if (event.httpMethod === 'POST') {
      const parsed = CreateSchema.safeParse(parseJsonBody(event));
      if (!parsed.success) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {label} (1-60 characters)'));
      }
      const active = await db.query(
        `SELECT COUNT(*)::int AS n FROM widget_tokens WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );
      if (Number((active.rows[0] as { n: number } | undefined)?.n ?? 0) >= MAX_ACTIVE_WIDGET_TOKENS) {
        return json(CORS, 409, errorBody(event, 'TOO_MANY_TOKENS', 'Revoke an existing widget token first'));
      }
      const token = generateWidgetToken();
      const created = await db.query(
        `INSERT INTO widget_tokens (user_id, label, token_hash)
         VALUES ($1, $2, $3)
         RETURNING id::text AS id, label, created_at`,
        [userId, parsed.data.label, hashWidgetToken(token)],
      );
      const row = created.rows[0] as { id: string; label: string; created_at: unknown };
      return json(CORS, 201, {
        id: row.id,
        token,
        label: row.label,
        createdAt: toIsoOrNull(row.created_at),
      });
    }

    if (event.httpMethod === 'GET') {
      const result = await db.query(
        `SELECT id::text AS id, label, created_at, last_used_at
           FROM widget_tokens
          WHERE user_id = $1 AND revoked_at IS NULL
          ORDER BY created_at DESC`,
        [userId],
      );
      return json(CORS, 200, {
        enabled: isFeatureOn('display_links', deps.env ?? process.env),
        tokens: (result.rows as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          label: String(r.label),
          createdAt: toIsoOrNull(r.created_at),
          lastUsedAt: toIsoOrNull(r.last_used_at),
        })),
      });
    }

    if (event.httpMethod === 'DELETE') {
      const id = event.pathParameters?.id ?? '';
      if (!z.string().uuid().safeParse(id).success) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid token id'));
      }
      const result = await db.query(
        `UPDATE widget_tokens
            SET revoked_at = COALESCE(revoked_at, now())
          WHERE id = $1::uuid AND user_id = $2
          RETURNING id`,
        [id, userId],
      );
      if (result.rows.length === 0) {
        return json(CORS, 404, errorBody(event, 'TOKEN_NOT_FOUND', 'Widget token not found'));
      }
      return json(CORS, 200, { revoked: true });
    }

    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  } catch (error) {
    console.error('widget tokens failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleWidgetTokens(event);
