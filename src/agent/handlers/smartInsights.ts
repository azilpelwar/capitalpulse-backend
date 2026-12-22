/**
 * POST /insights/smart  { page, topic, currency, items, savedOnly? } -> SmartResponse
 *
 * The web app sends the facts a page already worked out; the answer is the
 * AI-written insights for them (see insights/smart.ts for the checks and
 * insights/smartService.ts for when a model is called and how it is paid
 * for). `status: "none"` is a normal answer: the page keeps its rule-based
 * insights. userId comes only from the clerkAuthorizer context.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import { parseFactPack } from '../insights/smart.js';
import { smartInsights } from '../insights/smartService.js';
import { getBedrockClient } from '../loop/bedrock.js';
import type { BedrockClient } from '../loop/types.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json } from '../spending/http.js';
import type { ToolDb } from '../tools/registry.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('POST,OPTIONS');
/** A full pack (80 items) is well under this. */
export const MAX_BODY_CHARS = 60_000;

function parseBody(event: APIGatewayProxyEvent): Record<string, unknown> | null {
  if (!event.body || event.body.length > MAX_BODY_CHARS * 1.4) return null;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    if (raw.length > MAX_BODY_CHARS) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function handleSmartInsights(
  event: APIGatewayProxyEvent,
  deps: { db?: ToolDb; bedrock?: () => BedrockClient; now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const invalid = (message: string) => json(CORS, 400, errorBody(event, 'INVALID_INPUT', message));
  if (event.httpMethod !== 'POST') return invalid('Unsupported request');

  const body = parseBody(event);
  if (!body) return invalid('Invalid JSON body');
  const pack = parseFactPack(body);
  if (typeof pack === 'string') return invalid(pack);

  try {
    const result = await smartInsights(
      {
        db: deps.db ?? (getAgentPool() as unknown as ToolDb),
        bedrock: deps.bedrock ?? getBedrockClient,
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.env ? { env: deps.env } : {}),
      },
      userId,
      pack,
      { savedOnly: body.savedOnly === true },
    );
    return json(CORS, 200, result);
  } catch (error) {
    console.error('smart insights failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSmartInsights(event);
