/**
 * GET  /spending/recurring?tz=…&include=all
 *        recurring series, charges expected in the next 14 days, insight
 *        flags and a savings summary (docs/UI_REDESIGN_API.md)
 * POST /spending/recurring/cancel-plan  { seriesId, planned: boolean }
 *        mark / unmark a series as "planned to cancel"
 *
 * Rule-based only: no model is called. userId comes only from the
 * clerkAuthorizer context.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { loadRecurring, setCancelPlan } from '../spending/recurring.js';
import { DEFAULT_TIMEZONE, isValidTimeZone } from '../spending/summary.js';
import { parseExclude } from '../spending/rows.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,OPTIONS');
const SERIES_ID_RE = /^rec_[a-f0-9]{16}$/;

export async function handleSpendingRecurring(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; now?: () => Date } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const invalid = (message: string) => json(CORS, 400, errorBody(event, 'INVALID_INPUT', message));

  const query = event.queryStringParameters ?? {};
  const tz = query.tz ?? DEFAULT_TIMEZONE;
  if (!isValidTimeZone(tz)) return invalid('Invalid time zone');
  const now = (deps.now ?? (() => new Date()))();

  try {
    const db = deps.db ?? getAgentPool();
    if (event.httpMethod === 'GET') {
      if (query.include != null && query.include !== 'all') return invalid('include must be all');
      return json(CORS, 200, await loadRecurring(db, userId, now, tz, query.include === 'all', parseExclude(query.exclude)));
    }
    if (event.httpMethod !== 'POST') return invalid('Unsupported request');

    const body = parseJsonBody(event);
    if (!body) return invalid('Invalid JSON body');
    if (typeof body.seriesId !== 'string' || !SERIES_ID_RE.test(body.seriesId)) return invalid('seriesId is not valid');
    if (typeof body.planned !== 'boolean') return invalid('planned must be true or false');

    const result = await setCancelPlan(db, userId, body.seriesId, body.planned, now, tz);
    if (!result.ok) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Recurring series not found'));
    return json(CORS, 200, { seriesId: result.seriesId, plannedCancel: result.plannedCancel });
  } catch (error) {
    console.error('spending recurring failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingRecurring(event);
