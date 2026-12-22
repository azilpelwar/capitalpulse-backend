/**
 * GET  /insights/preferences -> { dismissed: string[], muted: string[] }
 * POST /insights/preferences    { action: 'dismiss'|'mute'|'unmute'|'restore', key } -> same shape
 *
 * dismiss / restore add or remove a stable insight id; mute / unmute add or
 * remove a rule kind. userId comes only from the clerkAuthorizer context.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import {
  applyPreferenceAction,
  isPreferenceAction,
  loadInsightPreferences,
  preferenceKeyError,
} from '../insights/preferences.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,OPTIONS');

export async function handleInsightPreferences(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const invalid = (message: string) => json(CORS, 400, errorBody(event, 'INVALID_INPUT', message));

  try {
    if (event.httpMethod === 'GET') {
      return json(CORS, 200, await loadInsightPreferences(deps.db ?? getAgentPool(), userId));
    }
    if (event.httpMethod !== 'POST') return invalid('Unsupported request');

    const body = parseJsonBody(event);
    if (!body) return invalid('Invalid JSON body');
    if (!isPreferenceAction(body.action)) return invalid('action must be dismiss, mute, unmute or restore');
    const keyError = preferenceKeyError(body.action, body.key);
    if (keyError) return invalid(keyError);

    const prefs = await applyPreferenceAction(deps.db ?? getAgentPool(), userId, body.action, String(body.key));
    return json(CORS, 200, prefs);
  } catch (error) {
    console.error('insight preferences failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleInsightPreferences(event);
