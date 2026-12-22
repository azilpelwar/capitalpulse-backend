/**
 * Institutions: the banks, cards and brokers behind "Add connection", read
 * from the `institutions` table (migration 012). Adding a bank, alias,
 * statement how-to or Gmail sender is a row change, not a deploy.
 *
 * Cached per Lambda container for CACHE_MS so a hot path (Gmail sync, every
 * status call) doesn't query the table each time; an edit shows up within
 * that window, or on the next cold start.
 */
import type { SpendingDb } from '../spending/db.js';
import { hasParser } from '../spending/gmail/parsers.js';

export type ConnectMethod = 'plaid-investments' | 'plaid-spending' | 'alerts' | 'kite';
export type InstitutionGroup = 'ca-banks' | 'in-banks' | 'brokers';

export type Institution = {
  id: string;
  name: string;
  group: InstitutionGroup;
  method: ConnectMethod;
  country: string;
  currency: string;
  aliases: string[];
  hint: string | null;
  fallback: 'questrade' | null;
  statementProfile: string | null;
  statementSteps: string[];
  statementNote: string | null;
  gmailSenders: string[];
  /** Parser key in gmail/parsers.ts, or null (emails go to the review list). */
  gmailParser: string | null;
  /** Subject phrases that mark non-transaction mail for this bank. */
  gmailIgnoreSubjects: string[];
  /** Public https logo (migration 016), or null. */
  logoUrl: string | null;
  /** Website domain (migration 016), or null. Used to find alert senders in Gmail. */
  domain: string | null;
};

const CACHE_MS = 5 * 60_000;
let cache: { at: number; rows: Institution[] } | null = null;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

export function mapInstitutionRow(r: Record<string, unknown>): Institution {
  return {
    id: String(r.id),
    name: String(r.name),
    group: String(r.group_key) as InstitutionGroup,
    method: String(r.connect_method) as ConnectMethod,
    country: String(r.country ?? 'CA').trim(),
    currency: String(r.currency ?? 'CAD').trim(),
    aliases: strings(r.aliases),
    hint: textOrNull(r.hint),
    fallback: r.investment_fallback === 'questrade' ? 'questrade' : null,
    statementProfile: textOrNull(r.statement_profile),
    statementSteps: strings(r.statement_steps),
    statementNote: textOrNull(r.statement_note),
    gmailSenders: strings(r.gmail_senders).map((s) => s.trim().toLowerCase()).filter(Boolean),
    gmailParser: textOrNull(r.gmail_parser),
    gmailIgnoreSubjects: strings(r.gmail_ignore_subjects).map((s) => s.trim()).filter(Boolean),
    logoUrl: typeof r.logo_url === 'string' && r.logo_url.startsWith('https://') ? r.logo_url : null,
    domain: typeof r.domain === 'string' && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(r.domain.trim()) ? r.domain.trim().toLowerCase() : null,
  };
}

/** Enabled institutions in display order. */
export async function loadInstitutions(db: SpendingDb, now: number = Date.now()): Promise<Institution[]> {
  if (cache && now - cache.at < CACHE_MS) return cache.rows;
  const result = await db.query(
    `SELECT id, name, group_key, connect_method, country, currency, aliases, hint, investment_fallback,
            statement_profile, statement_steps, statement_note, gmail_senders, gmail_parser,
            gmail_ignore_subjects, logo_url, domain
       FROM institutions
      WHERE enabled = true
      ORDER BY sort_order, name`,
  );
  const rows = (result.rows as Record<string, unknown>[]).map(mapInstitutionRow);
  cache = { at: now, rows };
  return rows;
}

/** Tests: forget the cached list. */
export function clearInstitutionCache(): void {
  cache = null;
}

/** What the web app gets. Gmail sender addresses stay server-side. */
export function publicCatalog(rows: readonly Institution[]) {
  return rows.map((i) => ({
    id: i.id,
    name: i.name,
    group: i.group,
    method: i.method,
    country: i.country,
    aliases: i.aliases,
    hint: i.hint,
    fallback: i.fallback,
    statementProfile: i.statementProfile,
    statementSteps: i.statementSteps,
    statementNote: i.statementNote,
    // Every bank and card can be picked for Gmail alerts; a sender is found in the user's mailbox if none is known.
    gmail: i.gmailSenders.length > 0 || i.group !== 'brokers',
    gmailKnownSenders: i.gmailSenders.length > 0,
    gmailParser: hasParser(i.gmailParser),
    logoUrl: i.logoUrl,
  }));
}
