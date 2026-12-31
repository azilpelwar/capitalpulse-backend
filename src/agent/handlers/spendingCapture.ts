/**
 * POST /spending/capture — iPhone Shortcut ingest (Apple Pay taps and bank
 * text alerts).
 *
 * INTENTIONAL, FLAGGED EXCEPTION to the "every route uses clerkAuthorizer"
 * rule (AGENTS.md), same pattern as the home-screen widget. A Shortcut can't
 * hold a Clerk session, so this route has no authorizer and authenticates
 * with a long-lived, revocable `X-Capture-Token` (only its SHA-256 is
 * stored). The token can only ADD capture rows for its own user: it can't
 * read anything back. Answers 404 to everything unless
 * SPENDING_CAPTURE_ENABLED === 'true' (default 'false' in serverless.yml).
 * Body text is untrusted input and is never logged.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { getAgentPool } from '../db.js';
import { ingestCapture, type CaptureInput } from '../spending/capture.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, getHeader, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { DEFAULT_TIMEZONE, isValidTimeZone } from '../spending/summary.js';
import { hashWidgetToken, isWellFormedWidgetToken } from '../spending/widgetTokens.js';

export const CAPTURE_TOKEN_HEADER = 'X-Capture-Token';
const CORS = corsHeaders('POST,OPTIONS', [CAPTURE_TOKEN_HEADER]);

export function isCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SPENDING_CAPTURE_ENABLED === 'true';
}

const DateSchema = z.string().trim().max(40).optional();
const Common = {
  tz: z.string().trim().max(64).optional(),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/).optional(),
};
const WalletSchema = z.object({
  kind: z.literal('wallet'),
  amount: z.union([z.string().trim().min(1).max(40), z.number()]),
  merchant: z.string().trim().max(200).optional(),
  card: z.string().trim().max(100).optional(),
  date: DateSchema,
  ...Common,
});
const SmsSchema = z.object({
  kind: z.literal('sms'),
  text: z.string().trim().min(1).max(2000),
  sender: z.string().trim().max(100).optional(),
  date: DateSchema,
  ...Common,
});
export const CaptureBodySchema = z.discriminatedUnion('kind', [WalletSchema, SmsSchema]);

const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * The shared "CapitalPulse" Shortcut sends one shape for every trigger:
 * `{kind:"auto", amount?, merchant?, card?, text?}` (kind may be missing).
 * Wallet taps fill amount; Messages fill text; a manual run fills neither
 * and is a setup test. Empty fields from Shortcuts arrive as "".
 * Returns the body to validate, or 'ping' for a setup test.
 */
export function normalizeCaptureBody(raw: Record<string, unknown> | null): Record<string, unknown> | 'ping' | null {
  if (!raw) return null;
  if (raw.kind !== undefined && raw.kind !== 'auto') return raw;
  const { kind: _kind, text, sender, amount, merchant, card, ...rest } = raw;
  const keep = (o: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => !blank(v)));
  if (!blank(amount)) return keep({ ...rest, kind: 'wallet', amount, merchant, card });
  if (!blank(text)) return keep({ ...rest, kind: 'sms', text, sender });
  return 'ping';
}

export async function handleSpendingCapture(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb; now?: () => Date; env?: NodeJS.ProcessEnv } = {},
): Promise<APIGatewayProxyResult> {
  if (!isCaptureEnabled(deps.env ?? process.env)) {
    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  }
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));

  const unauthorized = () => json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const token = getHeader(event, CAPTURE_TOKEN_HEADER);
  if (!isWellFormedWidgetToken(token)) return unauthorized();

  const normalized = normalizeCaptureBody(parseJsonBody(event));
  const parsed = normalized === 'ping' ? null : CaptureBodySchema.safeParse(normalized);
  if (parsed && !parsed.success) {
    return json(
      CORS,
      400,
      errorBody(event, 'INVALID_INPUT', 'Expected {kind:"wallet", amount, merchant?, card?}, {kind:"sms", text} or {kind:"auto", amount?, text?}'),
    );
  }

  try {
    const db = deps.db ?? getAgentPool();
    const found = await db.query(
      `UPDATE capture_tokens
          SET last_used_at = now()
        WHERE token_hash = $1 AND revoked_at IS NULL
        RETURNING user_id`,
      [hashWidgetToken(token)],
    );
    const row = found.rows[0] as { user_id: string } | undefined;
    if (!row) return unauthorized();
    // Setup test (shortcut run by hand): the token works; last_used_at shows it in the app.
    if (!parsed) return json(CORS, 200, { status: 'connected' });
    const { tz: rawTz, currency, ...rest } = parsed.data;
    const tz = rawTz && isValidTimeZone(rawTz) ? rawTz : DEFAULT_TIMEZONE;
    const result = await ingestCapture(db, String(row.user_id), rest as CaptureInput, {
      tz,
      ...(currency ? { defaultCurrency: currency.toUpperCase() } : {}),
      now: (deps.now ?? (() => new Date()))(),
    });
    return json(CORS, result.status === 'added' ? 201 : 200, result);
  } catch (error) {
    console.error('spending capture failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleSpendingCapture(event);
