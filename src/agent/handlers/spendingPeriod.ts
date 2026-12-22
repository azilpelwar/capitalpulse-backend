/**
 * GET /spending/period?preset=…&from=…&to=…&compare=…&tz=…
 * Spending for any date range plus the previous comparable period
 * (docs/UI_REDESIGN_API.md). GET /spending/summary is unchanged.
 *
 * GET /spending/monthly?months=…&tz=…
 * Month-by-month spending per category with the monthly average.
 * userId comes only from the clerkAuthorizer context.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json } from '../spending/http.js';
import { loadSpendingMonthly } from '../spending/monthly.js';
import { loadSpendingPeriod } from '../spending/periods.js';
import { DEFAULT_TIMEZONE, isValidTimeZone } from '../spending/summary.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,OPTIONS');

export async function handleSpendingPeriod(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; now?: () => Date } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  if (event.httpMethod !== 'GET') {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  }
  const query = event.queryStringParameters ?? {};
  const tz = query.tz ?? DEFAULT_TIMEZONE;
  if (!isValidTimeZone(tz)) {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid time zone'));
  }
  try {
    const db = deps.db ?? getAgentPool();
    const clock = deps.now ?? (() => new Date());
    const path = event.resource || event.path || '';
    if (path.endsWith('/spending/monthly')) {
      const monthly = await loadSpendingMonthly(db, userId, { months: query.months }, clock(), tz);
      if (!monthly.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', monthly.message));
      return json(CORS, 200, monthly.value);
    }
    const result = await loadSpendingPeriod(
      db,
      userId,
      { preset: query.preset, from: query.from, to: query.to, compare: query.compare },
      clock(),
      tz,
    );
    if (!result.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', result.message));
    return json(CORS, 200, result.value);
  } catch (error) {
    console.error('spending period failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingPeriod(event);
