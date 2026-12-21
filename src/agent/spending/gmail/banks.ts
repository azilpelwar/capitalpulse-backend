/**
 * Banks whose alert emails CapitalPulse can search for.
 *
 * Each bank lists the sender addresses its alert and statement emails come
 * from. The Gmail search only ever asks for these senders (plus any the user
 * adds), so the sync reads bank mail and nothing else.
 *
 * `parser` names a rule-based parser in parsers.ts. A bank without one is
 * still searchable: its emails land in the review list instead of being
 * guessed at. No email text is ever sent to an LLM (see docs/GMAIL.md,
 * "Google AI Tools Addendum").
 *
 * Indian banks moved their mail to `.bank.in` domains under an RBI mandate
 * (2025). Senders seen in a real inbox are marked "seen"; the rest come from
 * the banks' public pages and may need adjusting.
 */

export type BankId = 'rbc' | 'sbi' | 'hdfc' | 'axis' | 'icici';

export type BankCatalogEntry = {
  id: BankId;
  name: string;
  country: 'CA' | 'IN';
  currency: 'CAD' | 'INR';
  senders: readonly string[];
  /** Rule-based parser available for this bank's transaction alerts. */
  parser: boolean;
};

export const BANKS: readonly BankCatalogEntry[] = [
  {
    id: 'rbc',
    name: 'RBC Royal Bank',
    country: 'CA',
    currency: 'CAD',
    senders: ['rbcroyalbankalerts@alerts.rbc.com'], // seen
    parser: true,
  },
  {
    id: 'sbi',
    name: 'State Bank of India',
    country: 'IN',
    currency: 'INR',
    senders: [
      'cbsalerts.sbi@alerts.sbi.bank.in', // seen
      'neftinfo.itps@alerts.sbi.bank.in', // seen
    ],
    parser: true,
  },
  {
    id: 'hdfc',
    name: 'HDFC Bank',
    country: 'IN',
    currency: 'INR',
    senders: ['alerts@hdfcbank.bank.in', 'alerts@hdfcbank.net'],
    parser: false,
  },
  {
    id: 'axis',
    name: 'Axis Bank',
    country: 'IN',
    currency: 'INR',
    senders: ['alerts@axis.bank.in', 'alerts@axisbank.com'],
    parser: false,
  },
  {
    id: 'icici',
    name: 'ICICI Bank',
    country: 'IN',
    currency: 'INR',
    senders: ['alerts@icici.bank.in', 'alerts@icicibank.com'],
    parser: false,
  },
];

const BY_ID = new Map(BANKS.map((b) => [b.id, b]));

export function isBankId(value: unknown): value is BankId {
  return typeof value === 'string' && BY_ID.has(value as BankId);
}

export function getBank(id: BankId): BankCatalogEntry {
  const bank = BY_ID.get(id);
  if (!bank) throw new Error(`unknown bank ${id}`);
  return bank;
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
};

/** Every sender address to search, deduplicated. */
export function selectedSenders(sel: SenderSelection): string[] {
  const out = new Set<string>();
  for (const id of sel.banks) for (const s of getBank(id).senders) out.add(s);
  for (const s of sel.extraSenders) {
    const n = normalizeSender(s);
    if (n) out.add(n);
  }
  return [...out];
}

/** The bank a sender belongs to, or null for a user-added sender. */
export function bankForSender(address: string, sel: SenderSelection): BankId | null {
  for (const id of sel.banks) {
    if (getBank(id).senders.includes(address)) return id;
  }
  return null;
}

/**
 * Gmail search query for the selected senders received after `afterEpochSec`.
 * Gmail accepts a Unix timestamp for `after:`.
 */
export function buildSearchQuery(sel: SenderSelection, afterEpochSec: number): string | null {
  const senders = selectedSenders(sel);
  if (senders.length === 0) return null;
  return `from:(${senders.join(' OR ')}) after:${Math.max(0, Math.floor(afterEpochSec))}`;
}
