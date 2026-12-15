/**
 * Deterministic parsers for credit-card alert emails (RBC, MBNA).
 *
 * Email text is untrusted input. It is never sent to a model; it is matched
 * against fixed patterns, and anything that does not fit returns null. The
 * parsers never throw: hostile or malformed input yields null.
 *
 * Sender allow-list: only addresses at rbc.com / mbna.ca (or a subdomain of
 * either) are parsed. A From header can be forged, so this is a filter, not
 * authentication. Parsed rows are display-only spend data; nothing is ever
 * paid, sent or changed because of an email.
 */

export type EmailMessage = {
  id: string;
  from: string;
  subject: string;
  date?: string;
  body: string;
};

export type CardAlertKind = 'purchase' | 'refund' | 'payment' | 'other';

export type ParsedCardAlert = {
  cardLast4: string;
  /** Positive = spend, negative = refund or payment. */
  amount: number;
  currency: string;
  postedDate: string;
  merchant: string;
  kind: CardAlertKind;
  institution: 'RBC' | 'MBNA';
};

/** Max characters of body / subject / from we look at. */
export const MAX_BODY_CHARS = 20_000;
const MAX_HEADER_CHARS = 500;
const MAX_MERCHANT_CHARS = 120;
const MAX_AMOUNT = 1_000_000;

export const ALLOWED_SENDER_DOMAINS = ['rbc.com', 'mbna.ca'] as const;

type SenderInstitution = 'RBC' | 'MBNA';

function safeString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** Domain of the sender address, lower-cased, or null. */
export function senderDomain(from: unknown): string | null {
  const raw = safeString(from, MAX_HEADER_CHARS);
  if (!raw) return null;
  const lt = raw.lastIndexOf('<');
  const gt = raw.lastIndexOf('>');
  const addr = (lt >= 0 && gt > lt ? raw.slice(lt + 1, gt) : raw).trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return null;
  const domain = addr.slice(at + 1);
  if (!/^[a-z0-9.-]+$/.test(domain)) return null;
  return domain;
}

function domainMatches(domain: string, allowed: string): boolean {
  return domain === allowed || domain.endsWith(`.${allowed}`);
}

/** Which allow-listed institution sent this, if any. */
export function allowedSenderInstitution(from: unknown): SenderInstitution | null {
  const domain = senderDomain(from);
  if (!domain) return null;
  if (domainMatches(domain, 'rbc.com')) return 'RBC';
  if (domainMatches(domain, 'mbna.ca')) return 'MBNA';
  return null;
}

const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  '#36': '$',
  '#x24': '$',
  '#160': ' ',
  '#xa0': ' ',
};

/** Strip HTML to text with line breaks where block elements were. */
export function htmlToText(input: string): string {
  let s = input.slice(0, MAX_BODY_CHARS);
  s = s.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|tbody)\s*>/gi, '\n');
  s = s.replace(/<\/(td|th|span|strong|b|font)\s*>/gi, ' ');
  s = s.replace(/<[^>]{0,2000}>/g, ' ');
  s = s.replace(/&(#x?[0-9a-f]{1,6}|[a-z]{2,6});/gi, (m, name: string) => {
    const key = name.toLowerCase();
    return ENTITIES[key] ?? (key === 'nbsp' ? ' ' : m);
  });
  return s;
}

/** Normalize body text: HTML stripped if present, whitespace tidied per line. */
export function normalizeBody(body: unknown): string {
  const raw = safeString(body, MAX_BODY_CHARS);
  const text = /<[a-z!/][^>]*>/i.test(raw) ? htmlToText(raw) : raw;
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[\t  ]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

const KNOWN_LABELS = [
  'Account',
  'Account Number',
  'Card',
  'Card Number',
  'Purchase Amount',
  'Credit Amount',
  'Refund Amount',
  'Payment Amount',
  'Amount',
  'Transaction Date',
  'Date',
  'Transaction Description',
  'Description',
  'Merchant',
];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Cut a value where the next known "Label:" starts (fields on one line). */
function cutAtNextLabel(value: string): string {
  let cut = value.length;
  for (const other of KNOWN_LABELS) {
    const o = new RegExp(`\\s${escapeRe(other)}\\s*:`, 'i').exec(value);
    if (o && o.index < cut) cut = o.index;
  }
  return value.slice(0, cut).trim();
}

/**
 * Value after `Label:`. Tries "Label: value" at the start of a line first,
 * then anywhere (all fields on one line). Either way the value stops at the
 * next known label.
 */
function labelValue(text: string, labels: readonly string[]): string | null {
  for (const label of labels) {
    const lineRe = new RegExp(`^${escapeRe(label)}\\s*:\\s*(.+)$`, 'im');
    const m = lineRe.exec(text);
    if (m && m[1]) {
      const v = cutAtNextLabel(m[1].slice(0, 300));
      if (v) return v;
    }
  }
  const flat = text.replace(/\n/g, ' ');
  for (const label of labels) {
    const re = new RegExp(`(?:^|[^A-Za-z])${escapeRe(label)}\\s*:\\s*`, 'i');
    const m = re.exec(flat);
    if (!m) continue;
    const start = m.index + m[0].length;
    const v = cutAtNextLabel(flat.slice(start, start + 200));
    if (v) return v;
  }
  return null;
}

type Money = { amount: number; currency: string };

/** "$1,234.56", "US$12.00", "CAD 5" -> number + currency. */
export function parseMoney(value: string | null | undefined): Money | null {
  if (!value) return null;
  const m = /(US\s?\$|USD|CAD|C\s?\$|CA\s?\$|\$)?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\b/i.exec(
    value.slice(0, 100),
  );
  if (!m || !m[2]) return null;
  const num = Number(`${m[2].replace(/,/g, '')}${m[3] ?? ''}`);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_AMOUNT) return null;
  const sym = (m[1] ?? '').replace(/\s/g, '').toUpperCase();
  const currency = sym === 'US$' || sym === 'USD' ? 'USD' : 'CAD';
  return { amount: Math.round(num * 100) / 100, currency };
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

function isoDate(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || y < 2000 || y > 2100) return null;
  if (!Number.isInteger(m) || m < 1 || m > 12) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "December 14, 2026", "Dec 14 2026", "2026-12-14" -> "2026-12-14". */
export function parseDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.slice(0, 100);
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(v);
  if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const named = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/.exec(v);
  if (named && named[1]) {
    const word = named[1].toLowerCase();
    const short = word.slice(0, 3);
    const month = MONTHS[short];
    const full = month ? MONTH_NAMES[month - 1] : undefined;
    // Accept "Dec", "Sept" or the full name; reject look-alikes like "Junk".
    if (month && full && (word === short || word === 'sept' || word === full)) {
      return isoDate(Number(named[3]), month, Number(named[2]));
    }
  }
  return null;
}

/** Last four digits from a masked card value like "************1111". */
function last4From(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /(\d{4})(?!.*\d)/.exec(value.slice(0, 60));
  return m && m[1] ? m[1] : null;
}

function cleanMerchant(value: string | null | undefined): string | null {
  if (!value) return null;
  const s = value
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MERCHANT_CHARS);
  return s.length > 0 ? s : null;
}

function parseRbc(subject: string, text: string): ParsedCardAlert | null {
  let kind: CardAlertKind;
  if (/you made a purchase/i.test(subject)) kind = 'purchase';
  else if (/you received a credit/i.test(subject)) kind = 'refund';
  else if (/payment made/i.test(subject)) kind = 'payment';
  else return null;

  const cardLast4 = last4From(labelValue(text, ['Account', 'Account Number', 'Card', 'Card Number']));
  const amountLabels =
    kind === 'purchase'
      ? ['Purchase Amount', 'Amount']
      : kind === 'refund'
        ? ['Credit Amount', 'Refund Amount', 'Amount']
        : ['Payment Amount', 'Amount'];
  const money = parseMoney(labelValue(text, amountLabels));
  const postedDate = parseDate(labelValue(text, ['Transaction Date', 'Date']));
  const merchant =
    cleanMerchant(labelValue(text, ['Transaction Description', 'Description', 'Merchant'])) ??
    (kind === 'payment' ? 'PAYMENT' : null);

  if (!cardLast4 || !money || !postedDate || !merchant) return null;
  return {
    cardLast4,
    amount: kind === 'purchase' ? money.amount : -money.amount,
    currency: money.currency,
    postedDate,
    merchant,
    kind,
    institution: 'RBC',
  };
}

function parseMbna(subject: string, text: string): ParsedCardAlert | null {
  if (!/MBNA\s*-\s*Transaction Alert/i.test(subject)) return null;
  const flat = text.replace(/\n/g, ' ');
  const m =
    /\bA\s+(purchase|refund|credit|return|payment)\s+of\s+((?:US\s?\$|USD|CAD|C\s?\$|\$)?\s*[\d,]+(?:\.\d{1,2})?)\s+(?:from|at|to)\s+(.{1,120}?)\s+was\s+(?:made|processed|posted|applied)\b/i.exec(
      flat,
    );
  if (!m || !m[1]) return null;
  const word = m[1].toLowerCase();
  const kind: CardAlertKind =
    word === 'purchase' ? 'purchase' : word === 'payment' ? 'payment' : 'refund';
  const money = parseMoney(m[2]);
  const merchant = cleanMerchant(m[3]);
  const after = flat.slice(m.index, m.index + 600);
  // The alert labels the time "UTC" but it is local (Eastern) time; we only
  // take the calendar date as written.
  const dateMatch = /\bon\s+(\d{4}-\d{2}-\d{2})\b/i.exec(after);
  const postedDate = dateMatch ? parseDate(dateMatch[1]) : null;
  const cardMatch = /\bending\s+in\s+(\d{4})\b/i.exec(after);
  const cardLast4 = cardMatch && cardMatch[1] ? cardMatch[1] : null;
  if (!money || !merchant || !postedDate || !cardLast4) return null;
  return {
    cardLast4,
    amount: kind === 'purchase' ? money.amount : -money.amount,
    currency: money.currency,
    postedDate,
    merchant,
    kind,
    institution: 'MBNA',
  };
}

/**
 * Parse one alert email. Returns null for anything that isn't a recognised
 * alert from an allow-listed sender, or that is missing a required field.
 */
export function parseCardAlertEmail(message: unknown): ParsedCardAlert | null {
  try {
    if (!message || typeof message !== 'object') return null;
    const msg = message as Partial<EmailMessage>;
    const institution = allowedSenderInstitution(msg.from);
    if (!institution) return null;
    const subject = safeString(msg.subject, MAX_HEADER_CHARS);
    const text = normalizeBody(msg.body);
    if (!text) return null;
    return institution === 'RBC' ? parseRbc(subject, text) : parseMbna(subject, text);
  } catch {
    return null;
  }
}
