/**
 * Questrade (personal API token). Clerk authorizer on every HTTP route;
 * every query scoped by userId. Off (404) unless QUESTRADE_ENABLED === 'true'.
 *
 *   POST   /questrade/connect {refreshToken} -> {connected:true, holdings, accounts}
 *   POST   /questrade/sync                   -> {holdings, accounts}
 *   GET    /questrade/status                 -> {connected, needsReconnect, lastSyncAt, holdings}
 *   DELETE /questrade/connection             -> {disconnected:true}
 *
 * A scheduled event (no httpMethod) syncs every connected user once, which
 * also rotates each refresh token before it can expire.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import {
  connectedQuestradeUsers,
  disconnectQuestrade,
  isPlausibleRefreshToken,
  questradeHttp,
  QuestradeError,
  questradeStatus,
  syncQuestrade,
  type QuestradeApi,
} from '../brokers/questrade.js';
import type { SpendingPool } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,DELETE,OPTIONS');

export function questradeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.QUESTRADE_ENABLED === 'true';
}

export type QuestradeDeps = { db?: SpendingPool; api?: QuestradeApi; env?: NodeJS.ProcessEnv };

function questradeFailure(event: APIGatewayProxyEvent, error: unknown): APIGatewayProxyResult {
  if (error instanceof QuestradeError && error.code === 'TOKEN_INVALID') {
    return json(
      CORS,
      400,
      errorBody(event, 'QUESTRADE_TOKEN_INVALID', 'Questrade did not accept this token. Generate a new one in Questrade API Centre and paste it here.'),
    );
  }
  if (error instanceof QuestradeError) {
    return json(CORS, 502, errorBody(event, 'QUESTRADE_UNAVAILABLE', 'Questrade could not be reached. Try again in a few minutes.'));
  }
  throw error;
}

export async function handleQuestrade(event: APIGatewayProxyEvent, deps: QuestradeDeps = {}): Promise<APIGatewayProxyResult> {
  if (!questradeEnabled(deps.env ?? process.env)) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const route = `${event.httpMethod} ${event.resource ?? ''}`;

  try {
    const db = deps.db ?? getAgentPool();
    const api = deps.api ?? questradeHttp();

    if (route === 'POST /questrade/connect') {
      const token = parseJsonBody(event)?.refreshToken;
      if (!isPlausibleRefreshToken(token)) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Paste the token from Questrade API Centre'));
      }
      try {
        const result = await syncQuestrade(db, api, userId, token.trim());
        return json(CORS, 200, { connected: true, ...result });
      } catch (error) {
        return questradeFailure(event, error);
      }
    }
    if (route === 'POST /questrade/sync') {
      try {
        return json(CORS, 200, await syncQuestrade(db, api, userId));
      } catch (error) {
        return questradeFailure(event, error);
      }
    }
    if (route === 'GET /questrade/status') return json(CORS, 200, await questradeStatus(db, userId));
    if (route === 'DELETE /questrade/connection') {
      await disconnectQuestrade(db, userId);
      return json(CORS, 200, { disconnected: true });
    }
    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  } catch (error) {
    console.error('questrade failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

/** Daily keep-alive: sync each connected user; one failure doesn't stop the rest. */
export async function runQuestradeSchedule(deps: QuestradeDeps = {}): Promise<{ synced: number; failed: number }> {
  if (!questradeEnabled(deps.env ?? process.env)) return { synced: 0, failed: 0 };
  const db = deps.db ?? getAgentPool();
  const api = deps.api ?? questradeHttp();
  let synced = 0;
  let failed = 0;
  for (const userId of await connectedQuestradeUsers(db)) {
    try {
      await syncQuestrade(db, api, userId);
      synced += 1;
    } catch (error) {
      failed += 1;
      console.error('questrade scheduled sync failed', { code: error instanceof QuestradeError ? error.code : 'UNKNOWN' });
    }
  }
  return { synced, failed };
}

export const handler = (event: APIGatewayProxyEvent | Record<string, unknown>) =>
  'httpMethod' in event && event.httpMethod ? handleQuestrade(event as APIGatewayProxyEvent) : runQuestradeSchedule();
