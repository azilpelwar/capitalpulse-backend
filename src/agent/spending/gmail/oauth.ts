/**
 * OAuth clients and the connect flow's `state`.
 *
 * Clients: each Gmail connection records which Google OAuth client it used
 * (`oauth_client_key`). 'default' reads GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET;
 * any other key K reads GMAIL_CLIENT_ID_K / GMAIL_CLIENT_SECRET_K (SSM on
 * Lambda). GMAIL_CLIENT_ASSIGNMENTS (optional JSON, {"<clerk user id>": "K"})
 * sends a user to a client other than 'default'. That is how a second
 * person's own Personal-mode Google project, a Testing-mode project or a
 * verified app is added later: configuration, no code change.
 *
 * State: a random value, single use, 15 minutes, bound to the signed-in user
 * that asked for it. Only its SHA-256 is stored. The PKCE code verifier is
 * stored encrypted beside it. The callback is handled by the web app, which
 * posts code + state to POST /gmail/connect with the user's Clerk token, so
 * the state is checked against the same signed-in user.
 */
import { createHash, randomBytes } from 'node:crypto';
import { getSecrets } from '../../secrets.js';
import { decryptToken, encryptToken } from '../../tokenCrypto.js';
import type { SpendingDb } from '../db.js';
import type { OAuthClientConfig } from './api.js';
import type { BankId } from './banks.js';

export const STATE_TTL_MINUTES = 15;
const KEY_PATTERN = /^[A-Z0-9_]{1,30}$/;

export function clientKeyIsValid(key: string): boolean {
  return key === 'default' || KEY_PATTERN.test(key);
}

function secretNames(key: string): { id: string; secret: string } {
  if (key === 'default') return { id: 'GMAIL_CLIENT_ID', secret: 'GMAIL_CLIENT_SECRET' };
  return { id: `GMAIL_CLIENT_ID_${key}`, secret: `GMAIL_CLIENT_SECRET_${key}` };
}

/** Which client a user connects with. */
export async function clientKeyForUser(userId: string): Promise<string> {
  const secrets = await getSecrets([], { optional: ['GMAIL_CLIENT_ASSIGNMENTS'] });
  const raw = secrets.GMAIL_CLIENT_ASSIGNMENTS;
  if (!raw) return 'default';
  try {
    const map: unknown = JSON.parse(raw);
    const key = map && typeof map === 'object' ? (map as Record<string, unknown>)[userId] : undefined;
    return typeof key === 'string' && clientKeyIsValid(key) ? key : 'default';
  } catch {
    console.error('gmail: GMAIL_CLIENT_ASSIGNMENTS is not valid JSON');
    return 'default';
  }
}

export async function loadClientConfig(key: string): Promise<OAuthClientConfig> {
  if (!clientKeyIsValid(key)) throw new Error('invalid OAuth client key');
  const names = secretNames(key);
  const secrets = await getSecrets([names.id, names.secret]);
  const redirectUri = process.env.GMAIL_REDIRECT_URI?.trim();
  if (!redirectUri) throw new Error('GMAIL_REDIRECT_URI is not set');
  return {
    key,
    clientId: String(secrets[names.id]),
    clientSecret: String(secrets[names.secret]),
    redirectUri,
  };
}

export function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function pkceChallenge(verifier: string): string {
  return base64Url(createHash('sha256').update(verifier).digest());
}

export type PendingConnect = {
  clientKey: string;
  codeVerifier: string;
  banks: BankId[];
  extraSenders: string[];
};

/** Create and store a state for this user. Returns the raw state and PKCE challenge. */
export async function createOAuthState(
  db: SpendingDb,
  userId: string,
  pending: Omit<PendingConnect, 'codeVerifier'>,
): Promise<{ state: string; codeChallenge: string }> {
  const state = base64Url(randomBytes(32));
  const verifier = base64Url(randomBytes(48));
  // Old, unused states for this user are dropped; only the newest link works.
  await db.query(`DELETE FROM gmail_oauth_states WHERE user_id = $1 OR expires_at < now()`, [userId]);
  await db.query(
    `INSERT INTO gmail_oauth_states
       (state_hash, user_id, client_key, code_verifier, banks, extra_senders, expires_at)
     VALUES ($1, $2, $3, $4, $5::text[], $6::text[], now() + ($7 || ' minutes')::interval)`,
    [
      sha256Hex(state),
      userId,
      pending.clientKey,
      await encryptToken(verifier),
      pending.banks,
      pending.extraSenders,
      String(STATE_TTL_MINUTES),
    ],
  );
  return { state, codeChallenge: pkceChallenge(verifier) };
}

/**
 * Consume a state: valid only for the user who created it, once, before it
 * expires. Returns null otherwise (the caller answers 400).
 */
export async function consumeOAuthState(
  db: SpendingDb,
  userId: string,
  state: string,
): Promise<PendingConnect | null> {
  if (typeof state !== 'string' || state.length < 20 || state.length > 200) return null;
  const result = await db.query(
    `DELETE FROM gmail_oauth_states
      WHERE state_hash = $1 AND user_id = $2 AND expires_at > now()
      RETURNING client_key, code_verifier, banks, extra_senders`,
    [sha256Hex(state), userId],
  );
  const row = result.rows[0] as
    | { client_key: string; code_verifier: string; banks: string[] | null; extra_senders: string[] | null }
    | undefined;
  if (!row) return null;
  return {
    clientKey: String(row.client_key),
    codeVerifier: await decryptToken(String(row.code_verifier)),
    banks: (row.banks ?? []) as BankId[],
    extraSenders: row.extra_senders ?? [],
  };
}
