/**
 * GET /chart — same SQL/builder as render_chart; no Bedrock / usage cost.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  ChartQuerySchema,
  type ApiError,
  type ChartQuery,
} from '../contract.js';
import { buildChart } from '../charts/buildChart.js';
import { getAgentReadPool } from '../db.js';
import type { DisplayCurrency } from '../contract.js';
import { isValidTimeZone } from '../spending/summary.js';
import { getAuthorizerUserId } from './auth.js';

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
};

function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyResult {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(body),
  };
}

/** OPTIONS preflight: 204 with an empty body (not JSON `""`). */
function optionsResponse(): APIGatewayProxyResult {
  return {
    statusCode: 204,
    headers: CORS_HEADERS,
    body: '',
  };
}

function requestIdFrom(event: APIGatewayProxyEvent): string {
  return event.requestContext?.requestId ?? 'unknown';
}

function errorBody(
  requestId: string,
  code: string,
  message: string,
): ApiError {
  return {
    error: { code, message },
    requestId,
  };
}

function parseQuery(event: APIGatewayProxyEvent): unknown {
  const q = event.queryStringParameters ?? {};
  const raw: Record<string, unknown> = {};
  if (q.kind != null) raw.kind = q.kind;
  if (q.range != null) raw.range = q.range;
  if (q.symbol != null) raw.symbol = q.symbol;
  if (q.groupBy != null) raw.groupBy = q.groupBy;
  for (const key of ['period', 'from', 'to', 'months', 'category', 'merchant'] as const) {
    if (q[key] != null) raw[key] = q[key];
  }
  return raw;
}

/**
 * Map builder error codes to HTTP for GET /chart.
 * AMBIGUOUS_SYMBOL → 400 INVALID_INPUT (page 3 lists no AMBIGUOUS for this route).
 */
function httpErrorFromBuild(
  requestId: string,
  err: { code: string; message: string },
  status: 400 | 404,
): APIGatewayProxyResult {
  if (err.code === 'AMBIGUOUS_SYMBOL') {
    return jsonResponse(
      400,
      errorBody(requestId, 'INVALID_INPUT', err.message),
    );
  }
  if (err.code === 'UNKNOWN_SYMBOL') {
    return jsonResponse(404, errorBody(requestId, 'UNKNOWN_SYMBOL', err.message));
  }
  return jsonResponse(
    status,
    errorBody(requestId, err.code, err.message),
  );
}

export async function handleGetChart(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  const requestId = requestIdFrom(event);

  if (event.httpMethod === 'OPTIONS') {
    return optionsResponse();
  }

  const userId = getAuthorizerUserId(event);
  if (!userId) {
    return jsonResponse(
      401,
      errorBody(requestId, 'UNAUTHORIZED', 'Missing authenticated user'),
    );
  }

  const parsed = ChartQuerySchema.safeParse(parseQuery(event));
  if (!parsed.success) {
    return jsonResponse(
      400,
      errorBody(requestId, 'INVALID_INPUT', 'Invalid chart query'),
    );
  }

  const query = parsed.data as ChartQuery;
  const tz = event.queryStringParameters?.tz;
  // GET /chart has no displayCurrency query param (page 3) — default CAD.
  const currency: DisplayCurrency = 'CAD';

  try {
    const result = await buildChart(query, {
      userId,
      displayCurrency: currency,
      db: getAgentReadPool(),
      // Spending charts: "today" in the caller's time zone (same `tz` as /spending/*).
      ...(isValidTimeZone(tz) ? { timezone: tz } : {}),
    });

    if (!result.ok) {
      return httpErrorFromBuild(requestId, result.error, result.status);
    }

    return jsonResponse(200, { chart: result.chart });
  } catch (err) {
    // N27: CloudWatch-friendly log — no userId or SQL.
    const errName = err instanceof Error ? err.name : 'Error';
    console.error(
      JSON.stringify({ requestId, code: 'INTERNAL', err: { name: errName } }),
    );
    return jsonResponse(
      500,
      errorBody(requestId, 'INTERNAL', 'Data is temporarily unavailable.'),
    );
  }
}

export const handler = handleGetChart;
