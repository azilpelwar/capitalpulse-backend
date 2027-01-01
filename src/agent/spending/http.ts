/**
 * Shared HTTP helpers for the /spending handlers (same shape as memories.ts:
 * `{ error: { code, message }, requestId }`, fixed text on 5xx).
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

const BASE_HEADERS =
  'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token';

export function corsHeaders(methods: string, extraHeaders: string[] = []): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': [BASE_HEADERS, ...extraHeaders].join(','),
    'Access-Control-Allow-Methods': methods,
  };
}

export function requestId(event: APIGatewayProxyEvent): string {
  return event.requestContext?.requestId ?? 'unknown';
}

export function json(
  cors: Record<string, string>,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): APIGatewayProxyResult {
  return {
    statusCode: status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
    body: JSON.stringify(body),
  };
}

export function errorBody(event: APIGatewayProxyEvent, code: string, message: string) {
  return { error: { code, message }, requestId: requestId(event) };
}

export const INTERNAL_MESSAGE = 'Something went wrong. Please try again.';

/** Parse a JSON body; null when missing or not an object. */
export function parseJsonBody(event: APIGatewayProxyEvent, maxLength = 10_000): Record<string, unknown> | null {
  if (!event.body) return null;
  if (event.body.length > maxLength) return null;
  try {
    const raw = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Case-insensitive header lookup (API Gateway keeps the client's casing). */
export function getHeader(event: APIGatewayProxyEvent, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === target && typeof value === 'string') return value;
  }
  return undefined;
}
