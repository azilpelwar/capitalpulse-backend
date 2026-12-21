/**
 * GET /connections/catalog -> {institutions: [...]}
 *
 * The banks, cards and brokers "Add connection" offers, from the institutions
 * table (migration 012). Clerk authorizer like every other route; the list is
 * the same for every user. Gmail sender addresses are not included.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import { loadInstitutions, publicCatalog } from '../institutions/catalog.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json } from '../spending/http.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,OPTIONS');

export async function handleInstitutions(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (!getAuthorizerUserId(event)) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  if (`${event.httpMethod} ${event.resource ?? ''}` !== 'GET /connections/catalog') {
    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Unknown route'));
  }
  try {
    const rows = await loadInstitutions(deps.db ?? getAgentPool());
    return json(CORS, 200, { institutions: publicCatalog(rows) });
  } catch (error) {
    console.error('institutions handler failed', {
      requestId: event.requestContext?.requestId,
      name: (error as Error)?.name,
    });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleInstitutions(event);
