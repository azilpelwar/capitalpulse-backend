/**
 * Is a bank alert email safe to count?
 *
 * Two checks, both from what Gmail itself recorded, never from the body:
 *
 * - Spam: Gmail put it in Spam (label SPAM). The sync still reads it, so a real
 *   alert Gmail misfiled isn't lost, but it is held in review until the user
 *   confirms it.
 * - Sender authenticity: anyone can write "From: alerts@yourbank.com". Gmail
 *   checks SPF, DKIM and DMARC on arrival and prepends its verdict as the
 *   top-most `Authentication-Results: mx.google.com; ...` header. A sender can
 *   add fake Authentication-Results lines lower down, so only the first one is
 *   read, and only when Gmail wrote it. The email counts as verified when DMARC
 *   passed, or DKIM or SPF passed for the From domain (same domain, or one is a
 *   subdomain of the other). Anything else (no header, fail, softfail, neutral,
 *   none, a signature for some other domain) is held in review.
 */
import type { GmailMessage } from './mime.js';

export type Trust = 'ok' | 'spam' | 'unverified';

function headers(message: GmailMessage): Array<{ name: string; value: string }> {
  return (message.payload?.headers ?? [])
    .map((h) => ({ name: String(h.name ?? ''), value: String(h.value ?? '') }))
    .filter((h) => h.name);
}

/** Domain of an address, lower case, or null. */
export function addressDomain(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at < 0) return null;
  const d = address.slice(at + 1).trim().toLowerCase().replace(/[>\s].*$/, '');
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) ? d : null;
}

/** Relaxed alignment: same domain, or one is a subdomain of the other (rbc.com ~ alerts.rbc.com). */
export function aligned(a: string, b: string): boolean {
  const x = a.toLowerCase().replace(/^@/, '');
  const y = b.toLowerCase().replace(/^@/, '');
  if (!x || !y) return false;
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

/**
 * Read Gmail's own Authentication-Results for the From domain.
 * `fromDomain` is the domain of the From address the sync matched on.
 */
export function senderVerified(message: GmailMessage, fromDomain: string | null): boolean {
  if (!fromDomain) return false;
  const first = headers(message).find((h) => h.name.toLowerCase() === 'authentication-results');
  if (!first) return false;
  const value = first.value.replace(/\s+/g, ' ').trim();
  // Gmail writes "mx.google.com; ..." Anything else was not written by Gmail.
  if (!/^mx\.google\.com\s*;/i.test(value)) return false;
  const results = value.split(';').slice(1).map((s) => s.trim().toLowerCase());
  for (const r of results) {
    const method = /^(dmarc|dkim|spf)=(\w+)/.exec(r);
    if (!method || method[2] !== 'pass') continue;
    if (method[1] === 'dmarc') {
      const from = /header\.from=([a-z0-9.-]+)/.exec(r)?.[1];
      if (from && aligned(from, fromDomain)) return true;
    } else if (method[1] === 'dkim') {
      const d = /header\.(?:i|d)=@?([a-z0-9.-]+)/.exec(r)?.[1];
      if (d && aligned(d.replace(/^.*@/, ''), fromDomain)) return true;
    } else {
      const mailFrom = /smtp\.mailfrom=([^\s;]+)/.exec(r)?.[1];
      const d = mailFrom ? (mailFrom.includes('@') ? addressDomain(mailFrom) : mailFrom) : null;
      if (d && aligned(d, fromDomain)) return true;
    }
  }
  return false;
}

/** Spam first (Gmail's own label), then sender authenticity. */
export function messageTrust(message: GmailMessage, senderAddress: string): Trust {
  if ((message.labelIds ?? []).includes('SPAM')) return 'spam';
  return senderVerified(message, addressDomain(senderAddress)) ? 'ok' : 'unverified';
}

/** Review parser tag for an email held back, by reason. */
export const HELD_PARSER: Record<Exclude<Trust, 'ok'>, string> = {
  spam: 'held_spam',
  unverified: 'held_unverified',
};

export function heldReason(parser: string | null | undefined): Exclude<Trust, 'ok'> | null {
  if (parser === HELD_PARSER.spam) return 'spam';
  if (parser === HELD_PARSER.unverified) return 'unverified';
  return null;
}
