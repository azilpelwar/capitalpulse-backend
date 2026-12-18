/**
 * Widget tokens: 32 random bytes, base64url (43 chars). Only the SHA-256 hex
 * of a token is stored; the token itself is shown to the user once.
 */
import { createHash, randomBytes } from 'node:crypto';

export const MAX_ACTIVE_WIDGET_TOKENS = 10;

export function generateWidgetToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashWidgetToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Cheap shape check before touching the DB. */
export function isWellFormedWidgetToken(token: unknown): token is string {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}
