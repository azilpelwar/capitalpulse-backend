/**
 * GET /spending/period?preset=…&from=…&to=…&compare=…&tz=…
 * Spending for any date range plus the previous comparable period
 * (docs/UI_REDESIGN_API.md). GET /spending/summary is unchanged.
 *
 * GET /spending/monthly?months=…&tz=…
 * Month-by-month spending per category with the monthly average.
 *
 * GET /spending/transactions?from=…&to=…&q=…&type=…&category=…&account=…&page=…&pageSize=…
 * Every transaction with how it counts; `view=attention` lists what needs the user's answer.
 * PUT /spending/transactions {transactionId, treatAs, applyTo} -> {appliedTo}
 * userId comes only from the clerkAuthorizer context.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { getAgentPool } from '../db.js';
import type { SpendingDb, SpendingPool } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { loadSpendingMonthly } from '../spending/monthly.js';
import { TREAT_AS } from '../spending/payees.js';
import { loadSpendingPeriod } from '../spending/periods.js';
import { DEFAULT_TIMEZONE, isValidTimeZone } from '../spending/summary.js';
import { loadAttention, loadTransactions, parseTransactionQuery, setCountsAs } from '../spending/transactions.js';
import { parseExclude } from '../spending/rows.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,PUT,OPTIONS');

const ChoiceSchema = z
  .object({
    transactionId: z.string().min(1).max(255),
    treatAs: z.enum(TREAT_AS),
    applyTo: z.enum(['one', 'all']),
  })
  .strict();

async function putTransaction(event: APIGatewayProxyEvent, userId: string, pool?: SpendingPool): Promise<APIGatewayProxyResult> {
  const body = ChoiceSchema.safeParse(parseJsonBody(event));
  if (!body.success) {
    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {transactionId, treatAs, applyTo}'));
  }
  try {
    const { transactionId, treatAs, applyTo } = body.data;
    const saved = await setCountsAs(pool ?? getAgentPool(), userId, transactionId, treatAs, applyTo);
    if (!saved) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Transaction not found, or matched with another one'));
    return json(CORS, 200, saved);
  } catch (error) {
    console.error('transaction choice failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export async function handleSpendingPeriod(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; pool?: SpendingPool; now?: () => Date } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const path = event.resource || event.path || '';
  const onTransactions = path.endsWith('/spending/transactions');
  if (onTransactions && event.httpMethod === 'PUT') return putTransaction(event, userId, deps.pool);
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
    if (onTransactions) {
      if (query.view === 'attention') return json(CORS, 200, await loadAttention(db, userId, parseExclude(query.exclude)));
      const parsed = parseTransactionQuery(query);
      if (!parsed.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', parsed.message));
      return json(CORS, 200, await loadTransactions(db, userId, parsed.value));
    }
    const clock = deps.now ?? (() => new Date());
    if (path.endsWith('/spending/monthly')) {
      const monthly = await loadSpendingMonthly(db, userId, { months: query.months }, clock(), tz, parseExclude(query.exclude));
      if (!monthly.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', monthly.message));
      return json(CORS, 200, monthly.value);
    }
    const result = await loadSpendingPeriod(
      db,
      userId,
      { preset: query.preset, from: query.from, to: query.to, compare: query.compare },
      clock(),
      tz,
      parseExclude(query.exclude),
    );
    if (!result.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', result.message));
    return json(CORS, 200, result.value);
  } catch (error) {
    console.error('spending period failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingPeriod(event);
