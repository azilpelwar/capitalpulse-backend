/**
 * GET /spending/widget?tz=… — home-screen widget feed.
 *
 * INTENTIONAL, FLAGGED EXCEPTION to the "every route uses clerkAuthorizer"
 * rule (AGENTS.md). A home-screen widget cannot hold a Clerk session, so this
 * route has no authorizer and authenticates with a long-lived, revocable
 * `X-Widget-Token` instead (only its SHA-256 is stored). It is read-only and
 * returns one user's SpendingSummary. It answers 404 to everything unless
 * SPENDING_WIDGET_ENABLED === 'true' (default 'false' in serverless.yml), and
 * turning it on needs the owner's approval. See docs/SPENDING.md.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, getHeader, INTERNAL_MESSAGE, json } from '../spending/http.js';
import { DEFAULT_TIMEZONE, isValidTimeZone, loadSpendingSummary } from '../spending/summary.js';
import { hashWidgetToken, isWellFormedWidgetToken } from '../spending/widgetTokens.js';

export const WIDGET_TOKEN_HEADER = 'X-Widget-Token';
const CORS = corsHeaders('GET,OPTIONS', [WIDGET_TOKEN_HEADER]);

export function isWidgetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SPENDING_WIDGET_ENABLED === 'true';
}

export async function handleSpendingWidget(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; now?: () => Date; env?: NodeJS.ProcessEnv } = {},
): Promise<APIGatewayProxyResult> {
  if (!isWidgetEnabled(deps.env ?? process.env)) {
    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  }
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'GET') {
    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  }
  const unauthorized = () => json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const token = getHeader(event, WIDGET_TOKEN_HEADER);
  if (!isWellFormedWidgetToken(token)) return unauthorized();

  const tz = event.queryStringParameters?.tz ?? DEFAULT_TIMEZONE;
  if (!isValidTimeZone(tz)) {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid time zone'));
  }

  try {
    const db = deps.db ?? getAgentPool();
    const found = await db.query(
      `UPDATE widget_tokens
          SET last_used_at = now()
        WHERE token_hash = $1 AND revoked_at IS NULL
        RETURNING user_id`,
      [hashWidgetToken(token)],
    );
    const row = found.rows[0] as { user_id: string } | undefined;
    if (!row) return unauthorized();
    const summary = await loadSpendingSummary(
      db,
      String(row.user_id),
      (deps.now ?? (() => new Date()))(),
      tz,
    );
    // Anyone with the link can read this. Income and card details (bank, last
    // four digits) stay in the signed-in app; the display doesn't use them.
    return json(CORS, 200, {
      ...summary,
      moneyIn: undefined,
      byCard: [],
      recent: summary.recent.map((t) => ({ ...t, cardLabel: '' })),
    });
  } catch (error) {
    console.error('spending widget failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingWidget(event);
