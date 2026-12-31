/**
 * Bank-agnostic field extraction for alert emails. Rules only: no LLM reads
 * email text (docs/GMAIL.md, "Why no AI reads the emails").
 *
 * Three uses:
 * 1. `extractCandidates`: every amount, date, card/account number and
 *    merchant-looking value in an email, each with the words just before it
 *    (its "context", digits folded to '#'). The review screen shows these so
 *    the user can say which is which.
 * 2. `applyTemplate`: a saved mapping (per user + sender + subject pattern)
 *    picks fields by context, so the next email in that layout is read with
 *    no code change. Only contexts and choices are stored, never values.
 * 3. `parseGeneric`: a strict automatic read for any bank, used only when an
 *    email is clearly one transaction: one direction word, one transaction
 *    amount (balances and limits excluded) and one masked card/account number.
 *    Anything less certain goes to review.
 */
import { CURRENCY_TOKEN, currencyOf } from '../money.js';
import type { SpendKind } from '../plaidSync.js';
import {
  parseAmount,
  parseNumericDate,
  parseDayMonthNameDate,
  parseLongDate,
  type AlertAccountType,
  type ParseInput,
  type ParseResult,
  type ParsedAlert,
} from './parsers.js';

export type CandidateKind = 'amount' | 'date' | 'card' | 'merchant';

export type Candidate = {
  /** `${kind}-${index}`, stable for one email. */
  id: string;
  kind: CandidateKind;
  /** Position among candidates of this kind (0-based). */
  index: number;
  /** As written in the email, trimmed. */
  raw: string;
  /** Up to 3 words before the value, lower-case, digits folded to '#'. */
  context: string;
  /** Occurrence of this context among candidates of the same kind (0-based). */
  nth: number;
  /** amount: number; date: 'YYYY-MM-DD'; card: last 4; merchant: text. */
  value: number | string;
  /** amount only. */
  currency?: string;
  /** amount only: up to 8 words before, used to tell balances and limits apart. */
  near?: string;
};

export type Candidates = {
  amounts: Candidate[];
  dates: Candidate[];
  cards: Candidate[];
  merchants: Candidate[];
  /** Direction words found: 'debit', 'credit', both or neither. */
  direction: 'debit' | 'credit' | 'both' | null;
};

const MAX_TEXT = 20_000;

function contextBefore(text: string, at: number, words = 3): string {
  const before = text.slice(Math.max(0, at - 120), at).toLowerCase().replace(/\d+/g, '#');
  const tokens = before.match(/[a-z#]+/g) ?? [];
  return tokens.slice(-words).join(' ');
}

function withNth(list: Omit<Candidate, 'id' | 'index' | 'nth'>[], kind: CandidateKind): Candidate[] {
  const seen = new Map<string, number>();
  return list.map((c, index) => {
    const nth = seen.get(c.context) ?? 0;
    seen.set(c.context, nth + 1);
    return { ...c, id: `${kind}-${index}`, index, nth };
  });
}

const CURRENCY_BEFORE = new RegExp(String.raw`(${CURRENCY_TOKEN})\s?(\d[\d,]*(?:\.\d{1,2})?)`, 'g');
const CURRENCY_AFTER = /(\d[\d,]*\.\d{2})\s?([A-Z]{3})\b/g;


const DATE_PATTERNS: Array<{ re: RegExp; parse: (s: string, receivedAt: number | null) => string | null }> = [
  { re: /\b[A-Za-z]{3,9}\.? \d{1,2},? \d{4}\b/g, parse: parseLongDate },
  { re: /\b\d{1,2}-[A-Za-z]{3}-\d{2,4}\b/g, parse: parseDayMonthNameDate },
  {
    re: /\b(\d{4})-(\d{2})-(\d{2})\b/g,
    parse: (s) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
      if (!m) return null;
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return d.getUTCMonth() === Number(m[2]) - 1 ? s : null;
    },
  },
  { re: /\b\d{1,2}[/-]\d{1,2}[/-](?:\d{4}|\d{2})\b/g, parse: parseNumericDate },
];

const CARD = /(?:[Xx*•]{2,}[\s-]?(\d{3,6})\b|\b(?:ending(?: in| with)?|ends in)\s+(\d{4})\b)/g;

const MERCHANT =
  /(?:\b(?:at|towards)\s+|(?:Merchant Name|Merchant|Transaction Description|Description|Transaction Info|Info):\s*)([A-Za-z0-9][^\n.]{1,58}?)(?=\s+on\s|\s+at\s\d|\.\s|\.$|\n|$)/g;

const DEBIT_WORDS = /\b(debited|spent|purchase|withdrawal|withdrawn|charged|paid|debit|for using your)\b/i;
const CREDIT_WORDS = /\b(credited|received|deposit|deposited|refund|refunded|credit of)\b/i;
const NOT_TRANSACTION_AMOUNT = /\b(balance|limit|available|due|minimum|outstanding|total)\b/;

/**
 * All candidate fields in an email body. `defaultCurrency` is used for a bare
 * '$'; `receivedAt` settles which number is the day in a date like 03/04/2026.
 */
export function extractCandidates(textIn: string, defaultCurrency: string, receivedAt: number | null = null): Candidates {
  const text = textIn.slice(0, MAX_TEXT);

  const amountsRaw: Array<Omit<Candidate, 'id' | 'index' | 'nth'> & { at: number }> = [];
  for (const m of text.matchAll(CURRENCY_BEFORE)) {
    const value = parseAmount(m[2]!);
    const code = currencyOf(m[1]!);
    if (value == null || code === undefined) continue;
    amountsRaw.push({ kind: 'amount', raw: m[0].trim(), context: contextBefore(text, m.index!), near: contextBefore(text, m.index!, 8), value, currency: code ?? defaultCurrency, at: m.index! });
  }
  for (const m of text.matchAll(CURRENCY_AFTER)) {
    if (amountsRaw.some((a) => Math.abs(a.at - m.index!) < 6)) continue;
    const value = parseAmount(m[1]!);
    const code = currencyOf(m[2]!);
    if (value == null || code === undefined) continue;
    amountsRaw.push({ kind: 'amount', raw: m[0].trim(), context: contextBefore(text, m.index!), near: contextBefore(text, m.index!, 8), value, currency: code ?? defaultCurrency, at: m.index! });
  }
  amountsRaw.sort((a, b) => a.at - b.at);

  const datesRaw: Array<Omit<Candidate, 'id' | 'index' | 'nth'> & { at: number }> = [];
  const taken: Array<[number, number]> = [];
  for (const { re, parse } of DATE_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (taken.some(([s, e]) => start < e && end > s)) continue;
      const value = parse(m[0], receivedAt);
      if (!value) continue;
      taken.push([start, end]);
      datesRaw.push({ kind: 'date', raw: m[0], context: contextBefore(text, start), value, at: start });
    }
  }
  datesRaw.sort((a, b) => a.at - b.at);

  const cardsRaw: Array<Omit<Candidate, 'id' | 'index' | 'nth'>> = [];
  for (const m of text.matchAll(CARD)) {
    const digits = m[1] ?? m[2]!;
    cardsRaw.push({ kind: 'card', raw: m[0].trim(), context: contextBefore(text, m.index!), value: digits.slice(-4) });
  }

  const merchantsRaw: Array<Omit<Candidate, 'id' | 'index' | 'nth'>> = [];
  for (const m of text.matchAll(MERCHANT)) {
    const value = m[1]!.replace(/\s+/g, ' ').trim();
    if (!/[A-Za-z]{2}/.test(value) || /^(your|the|a|an)\b/i.test(value)) continue;
    // Context is the keyword itself ("at", "merchant name"), so it is the same every email.
    const keyword = m[0].slice(0, m[0].length - m[1]!.length);
    merchantsRaw.push({ kind: 'merchant', raw: value, context: contextBefore(keyword + ' ', keyword.length), value: value.slice(0, 200) });
  }

  const debit = DEBIT_WORDS.test(text);
  const credit = CREDIT_WORDS.test(text);
  const strip = <T extends { at?: number }>(c: T) => {
    const { at: _at, ...rest } = c;
    void _at;
    return rest;
  };
  return {
    amounts: withNth(amountsRaw.map(strip), 'amount'),
    dates: withNth(datesRaw.map(strip), 'date'),
    cards: withNth(cardsRaw, 'card'),
    merchants: withNth(merchantsRaw, 'merchant'),
    direction: debit && credit ? 'both' : debit ? 'debit' : credit ? 'credit' : null,
  };
}

// ---------------------------------------------------------------------------
// Saved mappings
// ---------------------------------------------------------------------------

export type FieldPick = { context: string; nth: number; index: number };

export type ParseTemplate = {
  amount: FieldPick;
  date: FieldPick | null;
  card: FieldPick | null;
  merchant: FieldPick | null;
  direction: 'debit' | 'credit';
  accountType: AlertAccountType;
  kind: SpendKind;
};

export const TEMPLATE_KINDS: Record<'debit' | 'credit', readonly SpendKind[]> = {
  debit: ['purchase', 'transfer', 'other'],
  credit: ['refund', 'income', 'payment', 'transfer', 'other'],
};

function pick(list: Candidate[], p: FieldPick | null): Candidate | null {
  if (!p) return null;
  return (
    list.find((c) => c.context === p.context && c.nth === p.nth) ??
    list.find((c) => c.context === p.context) ??
    list.find((c) => c.index === p.index) ??
    null
  );
}

export function pickFor(c: Candidate): FieldPick {
  return { context: c.context, nth: c.nth, index: c.index };
}

/** Read an email with a saved mapping. Null when the amount can't be found. */
export function applyTemplate(
  template: ParseTemplate,
  input: ParseInput,
  defaultCurrency: string,
): ParsedAlert | null {
  const c = extractCandidates(input.text, defaultCurrency, input.receivedAt);
  const amount = pick(c.amounts, template.amount);
  if (!amount || typeof amount.value !== 'number') return null;
  const dateC = pick(c.dates, template.date);
  const date =
    (typeof dateC?.value === 'string' ? dateC.value : null) ??
    (input.receivedAt != null ? new Date(input.receivedAt).toISOString().slice(0, 10) : null);
  if (!date) return null;
  const card = pick(c.cards, template.card);
  const merchantC = pick(c.merchants, template.merchant);
  const merchant = typeof merchantC?.value === 'string' ? merchantC.value : null;
  return {
    accountType: template.accountType,
    last4: typeof card?.value === 'string' ? card.value : null,
    amount: amount.value,
    currency: amount.currency ?? defaultCurrency,
    direction: template.direction,
    kind: template.kind,
    date,
    merchant: template.kind === 'purchase' || template.kind === 'refund' ? merchant : null,
    description: (merchant ?? (template.direction === 'debit' ? 'Debit' : 'Credit')).slice(0, 200),
  };
}

// ---------------------------------------------------------------------------
// Strict automatic read (any bank)
// ---------------------------------------------------------------------------

export function parseGeneric(input: ParseInput, defaultCurrency: string): ParseResult {
  const c = extractCandidates(input.text, defaultCurrency, input.receivedAt);
  if (c.direction !== 'debit' && c.direction !== 'credit') return { status: 'unmatched' };
  // A limit or balance sentence names itself within a few words ("the available limit is now INR x").
  const txAmounts = c.amounts.filter((a) => !NOT_TRANSACTION_AMOUNT.test(a.near ?? a.context));
  const values = new Set(txAmounts.map((a) => `${a.value}|${a.currency}`));
  if (values.size !== 1) return { status: 'unmatched' };
  const cards = new Set(c.cards.map((x) => x.value));
  if (cards.size !== 1) return { status: 'unmatched' };
  const amount = txAmounts[0]!;
  const date =
    (c.dates[0]?.value as string | undefined) ??
    (input.receivedAt != null ? new Date(input.receivedAt).toISOString().slice(0, 10) : null);
  if (!date) return { status: 'unmatched' };

  const isCard = /credit card|card no|card ending|card account/i.test(input.text);
  const accountType: AlertAccountType = isCard ? 'credit_card' : amount.currency === 'INR' ? 'savings' : 'checking';
  const merchant = c.merchants.length === 1 ? String(c.merchants[0]!.value) : null;
  let kind: SpendKind;
  if (c.direction === 'debit') kind = isCard || merchant ? 'purchase' : 'other';
  else kind = isCard ? 'refund' : 'income';

  return {
    status: 'parsed',
    parser: 'generic_v1',
    alert: {
      accountType,
      last4: String([...cards][0]),
      amount: amount.value as number,
      currency: amount.currency ?? defaultCurrency,
      direction: c.direction,
      kind,
      date,
      merchant: kind === 'purchase' || kind === 'refund' ? merchant : null,
      description: (merchant ?? (c.direction === 'debit' ? 'Debit' : 'Credit')).slice(0, 200),
    },
  };
}
