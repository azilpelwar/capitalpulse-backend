/**
 * Google OAuth + Gmail REST calls with plain fetch (no googleapis bundle).
 *
 * Scope: gmail.readonly only. The account's address comes from
 * users.getProfile, which that scope covers, so no userinfo scope is asked for.
 *
 * Rate limits: Gmail allows 6,000 quota units per user per minute
 * (messages.list = 5, messages.get full = 60). 403 rateLimitExceeded / 429 /
 * 5xx are retried with exponential backoff; the sync also paces itself
 * (sync.ts). Errors never carry Google's response text to clients.
 */
import type { GmailMessage } from './mime.js';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

export type OAuthClientConfig = {
  key: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export type TokenSet = {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms. */
  expiresAt: number;
  scope: string;
};

/** A Google failure we can act on without exposing its text. */
export class GoogleApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`google api error ${code} (${status})`);
    this.name = 'GoogleApiError';
  }
}

export function isInvalidGrant(error: unknown): boolean {
  return error instanceof GoogleApiError && (error.code === 'invalid_grant' || error.status === 401);
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export function buildAuthUrl(args: {
  client: OAuthClientConfig;
  state: string;
  codeChallenge: string;
  loginHint?: string;
}): string {
  const params = new URLSearchParams({
    client_id: args.client.clientId,
    redirect_uri: args.client.redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    access_type: 'offline',
    // Always show consent so Google returns a refresh token.
    prompt: 'consent',
    include_granted_scopes: 'false',
    state: args.state,
    code_challenge: args.codeChallenge,
    code_challenge_method: 'S256',
  });
  if (args.loginHint) params.set('login_hint', args.loginHint);
  return `${AUTH_URL}?${params.toString()}`;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function errorCode(body: Record<string, unknown>, fallback: string): string {
  if (typeof body.error === 'string') return body.error.slice(0, 50);
  const err = body.error as { status?: unknown; errors?: Array<{ reason?: unknown }> } | undefined;
  const reason = err?.errors?.[0]?.reason;
  if (typeof reason === 'string') return reason.slice(0, 50);
  if (typeof err?.status === 'string') return err.status.slice(0, 50);
  return fallback;
}

function toTokenSet(body: Record<string, unknown>, now: number): TokenSet {
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  if (!accessToken) throw new GoogleApiError('no_access_token', 500);
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
  return {
    accessToken,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
    expiresAt: now + Math.max(60, expiresIn - 60) * 1000,
    scope: typeof body.scope === 'string' ? body.scope : '',
  };
}

async function tokenRequest(fetchFn: FetchLike, params: URLSearchParams, now: number): Promise<TokenSet> {
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const body = await readJson(res);
  if (!res.ok) throw new GoogleApiError(errorCode(body, 'token_error'), res.status);
  return toTokenSet(body, now);
}

export function exchangeCode(
  fetchFn: FetchLike,
  client: OAuthClientConfig,
  code: string,
  codeVerifier: string,
  now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(
    fetchFn,
    new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: client.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
    now,
  );
}

export function refreshAccessToken(
  fetchFn: FetchLike,
  client: OAuthClientConfig,
  refreshToken: string,
  now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(
    fetchFn,
    new URLSearchParams({
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      grant_type: 'refresh_token',
    }),
    now,
  );
}

/** Best effort: revoking an already-revoked token is not an error for us. */
export async function revokeToken(fetchFn: FetchLike, token: string): Promise<boolean> {
  try {
    const res = await fetchFn(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export type ListPage = { ids: string[]; nextPageToken: string | null };

/** The Gmail calls the sync needs; the fetch implementation is below. */
export type GmailApi = {
  getProfile(): Promise<{ emailAddress: string }>;
  listMessages(args: { q: string; pageToken?: string | null; maxResults?: number }): Promise<ListPage>;
  getMessage(id: string): Promise<GmailMessage>;
  /** Labels and the From, Subject, Date and Authentication-Results headers (format=metadata); no body. */
  getMetadata(id: string): Promise<GmailMessage>;
  /** Attachment body as base64url (messages.attachments.get, 5 quota units). */
  getAttachment(messageId: string, attachmentId: string): Promise<{ data: string }>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryable(status: number, code: string): boolean {
  if (status === 429 || status >= 500) return true;
  return status === 403 && /rateLimitExceeded|userRateLimitExceeded|backendError/i.test(code);
}

export function createGmailApi(
  fetchFn: FetchLike,
  accessToken: string,
  opts: { maxRetries?: number; baseDelayMs?: number } = {},
): GmailApi {
  const maxRetries = opts.maxRetries ?? 4;
  const baseDelay = opts.baseDelayMs ?? 500;

  async function get(path: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt += 1) {
      const res = await fetchFn(`${GMAIL_BASE}${path}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const body = await readJson(res);
      if (res.ok) return body;
      const code = errorCode(body, `http_${res.status}`);
      if (attempt < maxRetries && retryable(res.status, code)) {
        await sleep(baseDelay * 2 ** attempt + Math.floor(Math.random() * 100));
        continue;
      }
      throw new GoogleApiError(code, res.status);
    }
  }

  return {
    async getProfile() {
      const body = await get('/profile');
      return { emailAddress: typeof body.emailAddress === 'string' ? body.emailAddress : '' };
    },
    async listMessages({ q, pageToken, maxResults }) {
      const params = new URLSearchParams({
        q,
        maxResults: String(maxResults ?? 100),
        // Bank alerts are often deleted after reading; Trash keeps them for 30 days.
        includeSpamTrash: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const body = await get(`/messages?${params.toString()}`);
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ id?: unknown }>) : [];
      return {
        ids: messages.map((m) => (typeof m.id === 'string' ? m.id : '')).filter(Boolean),
        nextPageToken: typeof body.nextPageToken === 'string' ? body.nextPageToken : null,
      };
    },
    async getMessage(id) {
      if (!/^[A-Za-z0-9]+$/.test(id)) throw new GoogleApiError('bad_message_id', 400);
      return (await get(`/messages/${id}?format=full`)) as unknown as GmailMessage;
    },
    async getMetadata(id) {
      if (!/^[A-Za-z0-9]+$/.test(id)) throw new GoogleApiError('bad_message_id', 400);
      const params = new URLSearchParams({ format: 'metadata' });
      for (const h of ['From', 'Subject', 'Date', 'Authentication-Results']) params.append('metadataHeaders', h);
      return (await get(`/messages/${id}?${params.toString()}`)) as unknown as GmailMessage;
    },
    async getAttachment(messageId, attachmentId) {
      if (!/^[A-Za-z0-9]+$/.test(messageId)) throw new GoogleApiError('bad_message_id', 400);
      if (!/^[A-Za-z0-9_-]+$/.test(attachmentId)) throw new GoogleApiError('bad_attachment_id', 400);
      const body = await get(`/messages/${messageId}/attachments/${attachmentId}`);
      return { data: typeof body.data === 'string' ? body.data : '' };
    },
  };
}
