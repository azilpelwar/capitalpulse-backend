/**
 * GET /spending/summary?tz=America/Toronto
 * userId comes only from the clerkAuthorizer context.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json } from '../spending/http.js';
import type { SpendingDb } from '../spending/db.js';
import { DEFAULT_TIMEZONE, isValidTimeZone, loadSpendingSummary } from '../spending/summary.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,OPTIONS');

export async function handleSpendingSummary(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; now?: () => Date } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  if (event.httpMethod !== 'GET') {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  }
  const tz = event.queryStringParameters?.tz ?? DEFAULT_TIMEZONE;
  if (!isValidTimeZone(tz)) {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid time zone'));
  }
  try {
    const db = deps.db ?? getAgentPool();
    const summary = await loadSpendingSummary(db, userId, (deps.now ?? (() => new Date()))(), tz);
    return json(CORS, 200, summary);
  } catch (error) {
    console.error('spending summary failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingSummary(event);
