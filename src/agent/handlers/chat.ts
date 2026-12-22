/**
 * POST /chat — ConverseStream agent loop behind the Clerk authorizer.
 * Pre-stream failures are JSON. Success is application/x-ndjson.
 */
import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import type { Writable } from 'node:stream';
import {
  ChatRequestSchema,
  type ApiError,
  type DisplayCurrency,
} from '../contract.js';
import { getAgentPool, getAgentReadPool } from '../db.js';
import { getBedrockClient } from '../loop/bedrock.js';
import { getMetricsClient } from '../loop/metrics.js';
import { resolveTiming, runChatTurn } from '../loop/turn.js';
import '../tools/index.js';
import { isValidTimeZone } from '../spending/summary.js';
import { getAuthorizerUserId } from './auth.js';

export { getAuthorizerUserId } from './auth.js';

const DEFAULT_CURRENCY: DisplayCurrency = 'CAD';

function parseJsonBody(body: string | null): unknown {
  if (body == null || body === '') {
    return {};
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

function requestIdFrom(event: APIGatewayProxyEvent, context: Context): string {
  return event.requestContext?.requestId ?? context.awsRequestId ?? 'unknown';
}

function writeJsonError(
  stream: Writable,
  statusCode: number,
  error: ApiError,
): void {
  const httpStream = awslambda.HttpResponseStream.from(stream, {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
  httpStream.write(JSON.stringify(error));
  httpStream.end();
}

/**
 * Streaming chat turn. Exported for unit tests (call with a fake Writable).
 */
export async function handleChatStream(
  event: APIGatewayProxyEvent,
  responseStream: Writable,
  context: Context,
): Promise<void> {
  // The pg pool keeps sockets open for idleTimeoutMillis (30 s). Without this,
  // a streaming invocation stays billed until they close, long after `done`.
  context.callbackWaitsForEmptyEventLoop = false;
  const requestId = requestIdFrom(event, context);

  const userId = getAuthorizerUserId(event);
  if (!userId) {
    writeJsonError(responseStream, 401, {
      error: { code: 'UNAUTHORIZED', message: 'Missing authenticated user' },
      requestId,
    });
    return;
  }

  const rawBody = parseJsonBody(event.body);
  if (rawBody === null) {
    writeJsonError(responseStream, 400, {
      error: { code: 'INVALID_INPUT', message: 'Request body must be JSON' },
      requestId,
    });
    return;
  }

  const parsed = ChatRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    writeJsonError(responseStream, 400, {
      error: {
        code: 'INVALID_INPUT',
        message: 'Invalid chat request body',
      },
      requestId,
    });
    return;
  }

  await runChatTurn({
    responseStream,
    requestId,
    userId,
    message: parsed.data.message,
    ...(parsed.data.conversationId
      ? { conversationId: parsed.data.conversationId }
      : {}),
    displayCurrency: parsed.data.displayCurrency ?? DEFAULT_CURRENCY,
    ...(parsed.data.context ? { pageContext: parsed.data.context } : {}),
    ...(isValidTimeZone(parsed.data.timezone) ? { timezone: parsed.data.timezone } : {}),
    deps: {
      db: getAgentPool(),
      toolDb: getAgentReadPool(),
      bedrock: getBedrockClient(),
      metrics: getMetricsClient(),
      ...resolveTiming(),
    },
    openStream: (stream) =>
      awslambda.HttpResponseStream.from(stream, {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/x-ndjson',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        },
      }),
    writeJsonError: (status, body) => {
      writeJsonError(responseStream, status, body);
    },
  });
}

export const handler = awslambda.streamifyResponse(handleChatStream);
