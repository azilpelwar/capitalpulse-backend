/**
 * Find a bank's alert sender in the user's own mailbox.
 *
 * Used when a bank has no known sender in the institutions table. Gmail is
 * searched by the bank's website domain, name and aliases (or the user's own
 * search words), only the From, Subject and Date headers of at most
 * DISCOVER_MAX_MESSAGES recent emails are read, and the result is grouped by
 * sender address. Nothing is stored: the user confirms the addresses, and only
 * those are saved (gmail_connections.bank_senders). No email body is fetched.
 */
import type { GmailApi } from './api.js';
import { senderAddress } from './banks.js';

export const DISCOVER_MAX_MESSAGES = 60;
export const DISCOVER_MAX_SENDERS = 15;
const CONCURRENCY = 6;

export type SenderSuggestion = {
  address: string;
  count: number;
  latestSubject: string;
  latestAt: string | null;
  /** Most subjects read like transaction alerts. */
  looksLikeAlerts: boolean;
};

const ALERT_WORDS =
  /\b(alert|transaction|txn|purchase|spent|debited|credited|debit|credit|payment|withdrawal|deposit|charged|transfer|e-?transfer)\b/i;

/** Plain words only, so user text can't add Gmail operators. */
export function cleanSearchText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const s = text.replace(/[^A-Za-z0-9 .@&'-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s.length >= 2 ? s : null;
}

const term = (s: string) => (/\s/.test(s) ? `"${s.replace(/"/g, '')}"` : s);

/** Gmail query for one bank: its domain, name and aliases, or the user's own words. */
export function discoveryQuery(
  bank: { domain: string | null; name: string; aliases: readonly string[] },
  userText: string | null,
): string {
  const terms = userText
    ? [userText]
    : [bank.domain, bank.name.replace(/\s*\([^)]*\)/g, ''), ...bank.aliases.filter((a) => a.length >= 3)]
        .map((t) => cleanSearchText(t))
        .filter((t): t is string => !!t);
  const unique = [...new Set(terms.map((t) => t.toLowerCase()))];
  return `from:(${unique.map(term).join(' OR ')}) newer_than:1y`;
}

function header(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
  const h = (headers ?? []).find((x) => (x.name ?? '').toLowerCase() === name);
  return typeof h?.value === 'string' ? h.value : '';
}

/** Group recent emails matching `query` by sender address, busiest first. */
export async function discoverSenders(
  api: GmailApi,
  query: string,
  opts: { maxMessages?: number; deadline?: number; now?: () => number } = {},
): Promise<SenderSuggestion[]> {
  const now = opts.now ?? Date.now;
  const max = opts.maxMessages ?? DISCOVER_MAX_MESSAGES;
  const page = await api.listMessages({ q: query, maxResults: max });
  const ids = page.ids.slice(0, max);
  const bySender = new Map<string, { count: number; alerts: number; latestSubject: string; latestMs: number }>();

  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      if (opts.deadline && now() > opts.deadline) return;
      const id = ids[next++]!;
      let meta;
      try {
        meta = await api.getMetadata(id);
      } catch {
        continue;
      }
      const headers = meta.payload?.headers;
      const address = senderAddress(header(headers, 'from'));
      if (!address) continue;
      const subject = header(headers, 'subject').slice(0, 200);
      const ms = Number(meta.internalDate ?? 0) || 0;
      const g = bySender.get(address) ?? { count: 0, alerts: 0, latestSubject: '', latestMs: -1 };
      g.count += 1;
      if (ALERT_WORDS.test(subject)) g.alerts += 1;
      if (ms > g.latestMs) {
        g.latestMs = ms;
        g.latestSubject = subject;
      }
      bySender.set(address, g);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));

  return [...bySender.entries()]
    .map(([address, g]) => ({
      address,
      count: g.count,
      latestSubject: g.latestSubject,
      latestAt: g.latestMs > 0 ? new Date(g.latestMs).toISOString() : null,
      looksLikeAlerts: g.alerts * 2 >= g.count,
    }))
    .sort((a, b) => Number(b.looksLikeAlerts) - Number(a.looksLikeAlerts) || b.count - a.count || a.address.localeCompare(b.address))
    .slice(0, DISCOVER_MAX_SENDERS);
}
