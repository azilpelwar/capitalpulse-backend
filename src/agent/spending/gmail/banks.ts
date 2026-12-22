/**
 * Banks whose alert emails CapitalPulse can search for.
 *
 * The list lives in the `institutions` table (migration 012): every bank and
 * card row (not brokers) is a Gmail bank, plus any row with gmail_senders.
 * gmail_senders lists the addresses its alert emails are known to come from.
 * A bank with none is still offered: the user finds its sender in their own
 * mailbox (discover.ts) and the addresses they confirm are kept per user
 * (gmail_connections.bank_senders, migration 027). The Gmail search only ever
 * asks for these senders (plus any the user adds), so the sync reads bank mail
 * and nothing else.
 *
 * `gmail_parser` names a rule-based parser in parsers.ts. A bank without one is
 * still searchable: its emails land in the review list instead of being
 * guessed at. No email text is ever sent to an LLM (see docs/GMAIL.md,
 * "Google AI Tools Addendum").
 *
 * Indian banks moved their mail to `.bank.in` domains under an RBI mandate
 * (2025). Senders seen in a real inbox: RBC, MBNA, SBI; the rest come from
 * the banks' public pages and may need adjusting (a row update, no deploy).
 */

import { loadInstitutions, type Institution } from '../../institutions/catalog.js';
import type { SpendingDb } from '../db.js';
import { hasParser } from './parsers.js';

/** An institutions.id that has Gmail senders. */
export type BankId = string;

export type BankCatalogEntry = {
  id: BankId;
  name: string;
  country: string;
  currency: string;
  senders: readonly string[];
  /** Parser key in parsers.ts, or null. */
  parserKey: string | null;
  /** A rule-based parser exists for this bank's transaction alerts. */
  parser: boolean;
  /** Subject phrases ignored instead of sent to review (institutions.gmail_ignore_subjects). */
  ignoreSubjects?: readonly string[];
  /** Website domain, used to search the user's mailbox for its sender. */
  domain?: string | null;
  aliases?: readonly string[];
};

/** The banks Gmail can search, built from the institutions table. */
export class BankCatalog {
  readonly list: readonly BankCatalogEntry[];
  private readonly byId: Map<string, BankCatalogEntry>;

  constructor(entries: readonly BankCatalogEntry[]) {
    this.list = entries;
    this.byId = new Map(entries.map((b) => [b.id, b]));
  }

  static fromInstitutions(rows: readonly Institution[]): BankCatalog {
    return new BankCatalog(
      rows
        .filter((i) => i.gmailSenders.length > 0 || i.group !== 'brokers')
        .map((i) => ({
          id: i.id,
          name: i.name,
          country: i.country,
          currency: i.currency,
          senders: i.gmailSenders,
          parserKey: i.gmailParser,
          parser: hasParser(i.gmailParser),
          ignoreSubjects: i.gmailIgnoreSubjects,
          domain: i.domain,
          aliases: i.aliases,
        })),
    );
  }

  isBankId(value: unknown): value is BankId {
    return typeof value === 'string' && this.byId.has(value);
  }

  get(id: BankId): BankCatalogEntry | null {
    return this.byId.get(id) ?? null;
  }

  /** A selected bank's senders: known ones plus the ones this user confirmed. */
  sendersFor(id: BankId, sel: SenderSelection): string[] {
    const bank = this.get(id);
    if (!bank) return [];
    const own = (sel.bankSenders?.[id] ?? []).map(normalizeSender).filter((s): s is string => !!s);
    return [...new Set([...bank.senders, ...own])];
  }

  /** Every sender address to search, deduplicated. Unknown bank ids are skipped. */
  selectedSenders(sel: SenderSelection): string[] {
    const out = new Set<string>();
    for (const id of sel.banks) for (const s of this.sendersFor(id, sel)) out.add(s);
    for (const s of sel.extraSenders) {
      const n = normalizeSender(s);
      if (n) out.add(n);
    }
    return [...out];
  }

  /** The bank a sender belongs to, or null for a user-added sender. */
  bankForSender(address: string, sel: SenderSelection): BankCatalogEntry | null {
    for (const id of sel.banks) {
      const bank = this.get(id);
      if (bank && this.sendersFor(id, sel).includes(address)) return bank;
    }
    return null;
  }

  /**
   * Gmail search query for the selected senders received after `afterEpochSec`.
   * Gmail accepts a Unix timestamp for `after:`.
   */
  buildSearchQuery(sel: SenderSelection, afterEpochSec: number): string | null {
    const senders = this.selectedSenders(sel);
    if (senders.length === 0) return null;
    return `from:(${senders.join(' OR ')}) after:${Math.max(0, Math.floor(afterEpochSec))}`;
  }
}

export async function loadBankCatalog(db: SpendingDb): Promise<BankCatalog> {
  return BankCatalog.fromInstitutions(await loadInstitutions(db));
}

const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

/** Lower-cased, trimmed address, or null when it isn't a plain email address. */
export function normalizeSender(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  return s.length <= 254 && EMAIL.test(s) ? s : null;
}

/** Pull the address out of a From header ("Name <a@b.c>" or "a@b.c"). */
export function senderAddress(fromHeader: string): string | null {
  const angle = /<([^>]+)>/.exec(fromHeader);
  return normalizeSender(angle ? angle[1] : fromHeader);
}

export type SenderSelection = {
  banks: readonly BankId[];
  extraSenders: readonly string[];
  /** Senders this user confirmed for a bank (gmail_connections.bank_senders). */
  bankSenders?: Readonly<Record<string, readonly string[]>>;
};

/** Read gmail_connections.bank_senders safely: {bankId: [address]}. */
export function parseBankSenders(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, list] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const clean = [...new Set(list.map(normalizeSender).filter((s): s is string => !!s))];
    if (clean.length) out[id] = clean;
  }
  return out;
}
