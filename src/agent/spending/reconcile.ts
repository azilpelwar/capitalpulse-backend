/**
 * Cross-source dedupe for spending rows.
 *
 * The same purchase can arrive four ways: a Plaid transaction, a line on an
 * imported statement, a Gmail alert, and an iPhone capture (Apple Pay tap or
 * bank text alert). The most authoritative source wins:
 * plaid > statement > gmail > shortcut. The other row stays (an early Gmail alert
 * is still useful) but is flagged is_duplicate = true with duplicate_of set,
 * so spend totals count it once.
 *
 * A pair matches when: same user, same direction (debit/credit), same
 * currency, same amount to the cent, dates at most 3 days apart, and the
 * card/account last 4 agree when both rows have one. An iPhone tap may
 * also match a row up to 20% (at most $25) higher or lower when the merchant
 * names share a word: a tap is the authorised amount, and the posted
 * amount can differ (tip added later, currency rounding). Among several
 * candidates the closest date wins, then the closest merchant name. A row
 * absorbs at most one row from each lower source. An email alert for a card
 * whose purchase posted at a slightly different amount, or as two charges, is
 * matched after that by nearAlerts, or asked about.
 *
 * Superseded rows: once Plaid (posted rows) or an imported statement covers a
 * card for a date range, that source is the truth for the range. An alert or
 * tap for the same card (same last 4 and currency) inside the range that
 * matched nothing there is flagged is_duplicate with duplicate_of NULL. This
 * drops pre-authorisations that were reversed or posted at a different
 * amount (hotel, fuel, restaurant holds). The last MAX_DAY_GAP days of each
 * range are left alone, since those charges may still post. Rows with no
 * last 4 are never superseded: we can't tell which card they were on.
 *
 * Pairs: a card payment shows on both the bank account and the card, and a
 * move between own accounts shows on both accounts. Neither is spending or
 * income. Both halves are linked with paired_with. Banks word these lines in
 * any way they like, so matching rests on the amount, the dates, reference
 * numbers and account names rather than on one bank's text. When only the
 * amount and dates agree, an amount that is unlikely to repeat by chance is
 * linked, and anything less certain becomes a suggestion for the user. Every
 * match can be undone, and an answer teaches later ones (matches.ts).
 */
import { isOwedAccount, loadAccountKinds, treatmentOf, type Treatment } from './accountKinds.js';
import { letterWords, normalizeMerchantKey } from './categories.js';
import type { SpendingDb } from './db.js';
import { loadOwnMoneyHints } from './ownMoney.js';
import { applyPayeeRules } from './payees.js';
import { isGenericPayee } from './payeeName.js';
import { isPersonTransfer } from './personTransfer.js';
import { statementSpendKind, type StatementAccountType } from './statementKind.js';

export type SpendSource = 'plaid' | 'statement' | 'gmail' | 'shortcut';

export const SOURCE_PRIORITY: Record<SpendSource, number> = { plaid: 4, statement: 3, gmail: 2, shortcut: 1 };

/** Sources reconcile reads (all of them). */
export const RECONCILE_SOURCES: readonly SpendSource[] = ['plaid', 'statement', 'gmail', 'shortcut'];

export type ReconcileRow = {
  id: string;
  source: SpendSource;
  date: string;
  amountCents: number;
  direction: 'debit' | 'credit';
  currency: string;
  last4: string | null;
  merchant: string;
  isDuplicate: boolean;
  /** Plaid pending rows don't count as coverage. */
  pending?: boolean;
  /** For pairing (below). */
  accountId?: string;
  accountType?: string | null;
  /** How the account counts (accountKinds.ts); absent in rows built without the kinds table. */
  treatment?: Treatment;
  bankName?: string | null;
  kind?: string | null;
  description?: string;
  pairedWith?: string | null;
  /** The row that replaced this one. */
  duplicateOf?: string | null;
};

export const MAX_DAY_GAP = 3;

export function dayNumber(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000);
}

/** Words two texts share, as a share of the shorter one (0..1). */
export function wordOverlap(a: string, b: string): { shared: number; share: number } {
  const ta = new Set(normalizeMerchantKey(a).split(' ').filter(Boolean));
  const tb = new Set(normalizeMerchantKey(b).split(' ').filter(Boolean));
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  const shorter = Math.min(ta.size, tb.size);
  return { shared, share: shorter === 0 ? 0 : shared / shorter };
}

function merchantScore(a: string, b: string): number {
  const ta = new Set(normalizeMerchantKey(a).split(' ').filter(Boolean));
  const tb = new Set(normalizeMerchantKey(b).split(' ').filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / Math.max(ta.size, tb.size);
}

function amountsMatch(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.amountCents === high.amountCents) return true;
  if (low.source !== 'shortcut') return false;
  const diff = Math.abs(low.amountCents - high.amountCents);
  const limit = Math.min(Math.round(high.amountCents * 0.2), 2500);
  return diff <= limit && merchantScore(low.merchant, high.merchant) > 0;
}

/** A card or a credit line: money owed, paid from a bank account. */
const isCard = (r: ReconcileRow) =>
  r.treatment ? r.treatment === 'card' || r.treatment === 'credit_line' : r.accountType === 'credit_card';

export function rowsMatch(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.direction !== high.direction) return false;
  return amountsMatch(low, high) && sameCard(low, high);
}

/** Could be one transaction by the account and the dates. */
function sameCard(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.currency !== high.currency) return false;
  if (low.last4 && high.last4 && low.last4 !== high.last4) return false;
  // Two full account histories: a card row is never a bank account row, and
  // without both last 4s the names must agree (it may be another card).
  if (low.source === 'statement' && high.source === 'plaid') {
    if (low.accountType && high.accountType && isCard(low) !== isCard(high)) return false;
    const sameAccount = low.accountId !== undefined && low.accountId === high.accountId;
    if (!sameAccount && !(low.last4 && high.last4) && merchantScore(low.merchant, high.merchant) === 0) return false;
  }
  return Math.abs(dayNumber(low.date) - dayNumber(high.date)) <= MAX_DAY_GAP;
}

/** Pure: which lower-priority rows duplicate which higher-priority rows. */
/** Key of two rows in match_decisions: ids in order, '' when there is no second row. */
export function decisionKey(a: string, b: string | null): string {
  if (!b) return `${a}|`;
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function findDuplicates(
  rows: readonly ReconcileRow[],
  separate: ReadonlySet<string> = new Set(),
): Array<{ id: string; duplicateOf: string }> {
  const live = rows.filter((r) => !r.isDuplicate);
  const result: Array<{ id: string; duplicateOf: string }> = [];
  // key: `${highId}|${lowSource}` -> taken
  const taken = new Set<string>();
  const matchedLow = new Set<string>();

  // Statement rows first, so a statement row already matched to Plaid can't
  // then absorb a Gmail row (the Gmail row should point at Plaid).
  const lows = [...live]
    .filter((r) => r.source !== 'plaid')
    .sort((a, b) => SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source]);
  for (const low of lows) {
    const candidates = live
      .filter(
        (high) =>
          SOURCE_PRIORITY[high.source] > SOURCE_PRIORITY[low.source] &&
          !matchedLow.has(high.id) &&
          !taken.has(`${high.id}|${low.source}`) &&
          rowsMatch(low, high) &&
          !separate.has(decisionKey(low.id, high.id)),
      )
      .map((high) => ({
        high,
        gap: Math.abs(dayNumber(low.date) - dayNumber(high.date)),
        score: merchantScore(low.merchant, high.merchant),
      }))
      .sort(
        (a, b) =>
          SOURCE_PRIORITY[b.high.source] - SOURCE_PRIORITY[a.high.source] ||
          Number(b.high.amountCents === low.amountCents) - Number(a.high.amountCents === low.amountCents) ||
          a.gap - b.gap ||
          b.score - a.score ||
          (a.high.id < b.high.id ? -1 : 1),
      );
    const best = candidates[0];
    if (!best) continue;
    taken.add(`${best.high.id}|${low.source}`);
    matchedLow.add(low.id);
    result.push({ id: low.id, duplicateOf: best.high.id });
  }

  const near = nearAlerts(rows, new Set([...matchedLow, ...result.map((d) => d.duplicateOf)]), separate);
  return [...result, ...near.sure];
}

/** A charge in another currency posts up to this share higher than its alert (rate and card fee). */
const FX_SHARE = 0.04;

export type NearAlerts = { sure: Array<{ id: string; duplicateOf: string }>; ask: Array<{ id: string; other: string }> };

/**
 * Pure: alerts whose purchase posted at another amount. The alert is sent when
 * the card is used; the bank settles later, with a tip, at another exchange
 * rate, or split in two. `settled`: rows that already found their other half
 * at the same amount, which always goes first. A charge dated before its alert
 * is another purchase; the day before is asked about, because of time zones.
 *
 * The names agree and the posted amount is a little higher, or two charges of
 * that shop add up to the alert: one purchase. The amounts are close and the
 * names don't agree: asked.
 */
export function nearAlerts(rows: readonly ReconcileRow[], settled: ReadonlySet<string>, separate: ReadonlySet<string> = new Set()): NearAlerts {
  const out: NearAlerts = { sure: [], ask: [] };
  const taken = new Set(settled);
  // A charge that already has its alert can't have a second one.
  for (const r of rows) if (r.isDuplicate && r.source === 'gmail' && r.duplicateOf) taken.add(r.duplicateOf);
  const alerts = rows.filter((r) => r.source === 'gmail' && r.direction === 'debit' && isCard(r) && !r.isDuplicate && !taken.has(r.id) && !r.pairedWith);
  const posted = rows.filter((r) => (r.source === 'plaid' || r.source === 'statement') && r.direction === 'debit' && !r.isDuplicate && !r.pairedWith);
  const agree = (a: ReconcileRow, b: ReconcileRow) => wordOverlap(a.merchant, b.merchant).share >= 0.5;
  const gapOf = (a: ReconcileRow, b: ReconcileRow) => Math.abs(dayNumber(a.date) - dayNumber(b.date));
  const early = (alert: ReconcileRow, p: ReconcileRow) => dayNumber(p.date) < dayNumber(alert.date);
  const open = (alert: ReconcileRow) => posted.filter((p) => !taken.has(p.id) && isCard(p) && sameCard(alert, p) && dayNumber(p.date) >= dayNumber(alert.date) - 1 && !separate.has(decisionKey(alert.id, p.id)));

  const pairs = alerts.flatMap((alert) =>
    open(alert)
      .map((p) => ({ alert, p, more: p.amountCents - alert.amountCents, named: agree(alert, p), sure: agree(alert, p) && !early(alert, p) }))
      .filter(({ p, more, named }) => {
        if (more === 0) return false;
        const fx = Math.abs(more) <= Math.round(p.amountCents * FX_SHARE);
        return named ? fx || (more > 0 && more <= Math.min(Math.round(p.amountCents * 0.2), 2500)) : fx && more > 0;
      }),
  );
  pairs.sort((a, b) => Number(b.sure) - Number(a.sure) || Number(b.named) - Number(a.named) || Math.abs(a.more) - Math.abs(b.more) || gapOf(a.alert, a.p) - gapOf(b.alert, b.p) || (a.p.id < b.p.id ? -1 : 1));
  const done = new Set<string>();
  for (const { alert, p, sure } of pairs) {
    if (done.has(alert.id) || taken.has(p.id)) continue;
    done.add(alert.id);
    taken.add(p.id);
    if (sure) out.sure.push({ id: alert.id, duplicateOf: p.id });
    else out.ask.push({ id: alert.id, other: p.id });
  }
  for (const alert of alerts) {
    if (done.has(alert.id)) continue;
    const parts = open(alert).filter((p) => agree(alert, p) && !early(alert, p) && p.amountCents < alert.amountCents);
    for (const [i, a] of parts.entries()) {
      const b = parts.slice(i + 1).find((x) => x.accountId === a.accountId && a.amountCents + x.amountCents === alert.amountCents);
      if (!b) continue;
      out.sure.push({ id: alert.id, duplicateOf: a.id });
      out.ask = out.ask.filter((x) => x.id !== alert.id);
      taken.add(a.id);
      taken.add(b.id);
      break;
    }
  }
  return out;
}

/**
 * Pure: alert/tap rows inside a Plaid or statement date range for the same
 * card that matched nothing there (see the header). `alreadyMatched` holds
 * ids findDuplicates just flagged.
 */
export function findSuperseded(
  rows: readonly ReconcileRow[],
  alreadyMatched: ReadonlySet<string> = new Set(),
  separate: ReadonlySet<string> = new Set(),
): string[] {
  const ranges = new Map<string, { min: number; max: number }>();
  for (const r of rows) {
    if ((r.source !== 'plaid' && r.source !== 'statement') || r.pending || !r.last4) continue;
    const key = `${r.last4}|${r.currency}`;
    const d = dayNumber(r.date);
    const cur = ranges.get(key);
    if (!cur) ranges.set(key, { min: d, max: d });
    else {
      cur.min = Math.min(cur.min, d);
      cur.max = Math.max(cur.max, d);
    }
  }
  const out: string[] = [];
  for (const r of rows) {
    if (r.isDuplicate || alreadyMatched.has(r.id) || separate.has(decisionKey(r.id, null))) continue;
    if (r.source !== 'gmail' && r.source !== 'shortcut') continue;
    if (!r.last4) continue;
    const range = ranges.get(`${r.last4}|${r.currency}`);
    if (!range) continue;
    const d = dayNumber(r.date);
    if (d >= range.min && d <= range.max - MAX_DAY_GAP) out.push(r.id);
  }
  return out;
}

/** Own-account transfers usually post the same or next day. */
export const PAIR_DAY_GAP = 1;
/**
 * A card can show a payment days before or after the bank account does
 * (weekends, holidays). Transfers with a shared reference get the same room.
 */
export const PAYMENT_DAY_GAP = 5;

const BANK_TYPES = new Set(['checking', 'savings']);
const isBank = (r: ReconcileRow) => (r.treatment ? r.treatment === 'bank' : BANK_TYPES.has(r.accountType ?? ''));
const MOVEMENT_KINDS = new Set(['other', 'transfer']);

const PAYMENT_TEXT = /\b(PAYMENTS?|PYMT|PMT|PAIEMENT|PAD|AUTO-?PAY|BILL PAY|PRE-?AUTH\w*|CREDIT CARD|MASTERCARD|AMEX|VISA)\b/i;
/** Words for paying a bill or a balance, without card brand names (a debit card purchase carries those too). */
const PAYS_TEXT = /\b(PAYMENTS?|PYMT|PMT|PAIEMENT|PAD|AUTO-?PAY|BILL PAY|PRE-?AUTH\w*)\b/i;
const TRANSFER_TEXT = /\b(TRANSFER|TFR|TRF|XFER|VIREMENT)\b/i;
const PURCHASE_TEXT = /\bPURCHASE\b/i;
/** Words in bank names that don't tell one bank from another. */
const COMMON_NAME_WORDS = new Set(['BANK', 'BANQUE', 'CARD', 'CREDIT', 'DEBIT', 'VISA', 'MASTERCARD', 'FINANCIAL', 'THE', 'OF', 'CANADA', 'CHEQUING', 'CHECKING', 'SAVINGS', 'ACCOUNT', 'REWARDS']);

/** The text contains a distinctive word of the bank's name. */
function namesBank(text: string, bankName: string | null | undefined): boolean {
  const textKey = normalizeMerchantKey(text);
  const nameKey = normalizeMerchantKey(bankName);
  if (nameKey.includes(' ') && ` ${textKey} `.includes(` ${nameKey} `)) return true;
  const words = new Set(textKey.split(' '));
  if (nameKey.split(' ').some((w) => w.length >= 3 && !COMMON_NAME_WORDS.has(w) && words.has(w))) return true;
  return nameInitials(nameKey).some((short) => words.has(short));
}

/** Words on a payment line that say how or what is paid, not who. */
const PAYMENT_NOISE = new Set([
  ...COMMON_NAME_WORDS,
  'PAYMENT', 'PAYMENTS', 'PYMT', 'PMT', 'PAIEMENT', 'PAD', 'AUTOPAY', 'AUTO', 'PAY', 'BILL', 'PRE', 'AUTH', 'AUTHORIZED', 'PREAUTHORIZED', 'AUTOMATIC',
  'MISC', 'ONLINE', 'WEB', 'MOBILE', 'INTERNET', 'BANKING', 'EPAY', 'EPAYMENT', 'ACH', 'DEBIT', 'WITHDRAWAL', 'TO', 'FROM', 'THANK', 'YOU', 'AMEX', 'MC',
  'CRD', 'CCRD', 'CC', 'CARDS', 'BALANCE', 'STATEMENT', 'ID', 'WD', 'WWW', 'COM', 'INC', 'LTD', 'NA',
]);

/**
 * The line names this card and nobody else. Stricter than namesBank, for when
 * no matching card row backs it up: many bank names hold an ordinary word, and
 * "AMERICAN WATER PAYMENT" is not a payment to an American Express card.
 */
export function clearlyNamesBank(text: string, bankName: string | null | undefined): boolean {
  if (!namesBank(text, bankName)) return false;
  const words = normalizeMerchantKey(text).split(' ');
  const key = normalizeMerchantKey(bankName);
  const own = new Set([...key.split(' '), ...nameInitials(key)]);
  const named = new Set(words.filter((w) => own.has(w) && w.length >= 3 && !COMMON_NAME_WORDS.has(w)));
  if (named.size >= 2) return true;
  return words.every((w) => own.has(w) || PAYMENT_NOISE.has(w));
}

/**
 * Short forms a bank line may use for a name of several words: the first
 * letters of its first two or more words, where a word of up to three letters
 * may also stand whole ("AB Example Card" is ABE, AE, ABEC, AEC). Forms under
 * three letters are left out: too many words look like them.
 */
export function nameInitials(nameKey: string): string[] {
  const parts = nameKey.split(' ').filter(Boolean);
  const forms = new Set<string>();
  let stems = [''];
  for (const [i, w] of parts.slice(0, 5).entries()) {
    stems = stems.flatMap((s) => (w.length <= 3 && w.length > 1 ? [s + w[0], s + w] : [s + w[0]]));
    if (i >= 1) for (const s of stems) if (s.length >= 3) forms.add(s);
  }
  return [...forms];
}

/** Both texts carry the same reference number (3+ digits). */
function sharesReference(a: string, b: string): boolean {
  const refs = new Set(a.match(/\d{3,}/g) ?? []);
  return (b.match(/\d{3,}/g) ?? []).some((n) => refs.has(n));
}

export type PairUpdate = { id: string; kind: 'transfer' | 'payment'; pairedWith: string | null };

/** Titles and transfer words around a name; they don't make it someone else's. */
const NAME_NOISE = new Set([
  'MR', 'MRS', 'MS', 'DR', 'SHRI', 'SMT', 'FROM', 'TO', 'BY', 'SELF', 'SENT', 'RECEIVED', 'TRANSFER', 'ETRANSFER', 'INTERAC', 'ZELLE', 'VENMO', 'UPI', 'IMPS',
  'NEFT', 'RTGS', 'WIRE', 'PAYMENT', 'CREDIT', 'DEPOSIT', 'AUTODEPOSIT', 'ONLINE', 'REF', 'E',
]);
const BETWEEN_PEOPLE = /\b(UPI|IMPS|NEFT|RTGS|WIRE|SELF)\b/i;
const nameKey = (s: string | null) => letterWords(s ?? '').join('');

/**
 * True when a line names the account holder, so the money is their own.
 *
 * Banks print a name in full ("EXAMPLE SURNAME"), run together or cut short
 * ("EXAMPLESUR"), or as a first name alone. A longer word that only begins
 * with the first name is not enough: "SAL" is not "SALARY", "DAN" is not
 * "DANIEL", and another person can share the first name. So the last name has
 * to fit too, or the first name has to stand alone in a transfer between people.
 */
export function namesUser(description: string, firstName: string | null, lastName: string | null = null): boolean {
  const first = nameKey(firstName);
  const last = nameKey(lastName);
  if (first.length < 3) return false;
  return description.split(/[/|\\:,;*]/).some((part) => {
    // A word with a digit in it is a reference code, not a name.
    const words = part.split(/[\s\-_.@]+/).filter((w) => !/\d/.test(w)).flatMap(letterWords);
    return words.some((word, i) => {
      if (word !== first) {
        const rest = word.startsWith(first) ? word.slice(first.length) : '';
        return rest !== '' && last !== '' && (last.startsWith(rest) || rest.startsWith(last));
      }
      const others = words.filter((w, j) => j !== i && !NAME_NOISE.has(w));
      if (others.length === 0) return isPersonTransfer(description) || BETWEEN_PEOPLE.test(description);
      return last !== '' && others.some((w) => last.startsWith(w) || w.startsWith(last));
    });
  });
}

type Candidate = { debit: ReconcileRow; credit: ReconcileRow; rank: number; gap: number };

/** Best candidates first; each row is used once. */
function pickPairs(candidates: Candidate[], used: Set<string>): Candidate[] {
  const order = (r: ReconcileRow) => `${r.date}|${r.id}`;
  const picked: Candidate[] = [];
  const sorted = [...candidates].sort(
    (a, b) =>
      b.rank - a.rank ||
      a.gap - b.gap ||
      order(a.credit).localeCompare(order(b.credit)) ||
      order(a.debit).localeCompare(order(b.debit)),
  );
  for (const c of sorted) {
    if (used.has(c.debit.id) || used.has(c.credit.id)) continue;
    used.add(c.debit.id);
    used.add(c.credit.id);
    picked.push(c);
  }
  return picked;
}

/** Only the amount and the dates agree: not enough on its own. */
const WEAK = 0.5;

/**
 * An amount unlikely to turn up twice by chance: five or more digits that
 * matter and not a price ending in 99. Works for any currency.
 */
export function isDistinctive(cents: number): boolean {
  return String(cents).replace(/0+$/, '').length >= 5 && cents % 100 !== 99;
}

export type PairContext = {
  firstName?: string | null;
  lastName?: string | null;
  /** decisionKey of rows the user said are not one transaction. */
  separate?: ReadonlySet<string>;
  /** learnedKey of links the user confirmed before. */
  learned?: ReadonlySet<string>;
  /** Merchants with purchases, per card account (all time). */
  bought?: ReadonlyMap<string, readonly string[]>;
};

/** "This wording on a bank line belongs with that account." */
export function learnedKey(debitText: string, creditAccountId: string | undefined): string {
  return `${normalizeMerchantKey(debitText)}|${creditAccountId ?? ''}`;
}

/**
 * How sure we are that a bank debit pays this card (0 = no). A credit that
 * matches a merchant the card bought from is a refund, never a payment.
 */
function cardPaymentRank(debit: ReconcileRow, credit: ReconcileRow, bought: ReadonlyMap<string, readonly string[]>): number {
  const text = debit.description ?? '';
  if (PURCHASE_TEXT.test(text)) return 0;
  const named = namesBank(text, credit.bankName);
  if (credit.kind === 'refund') {
    if ((bought.get(credit.accountId ?? '') ?? []).some((m) => wordOverlap(m, credit.merchant).share >= 0.5)) return 0;
    return named && (PAYMENT_TEXT.test(text) || TRANSFER_TEXT.test(text)) ? 1 : WEAK;
  }
  if (named) return 3;
  return MOVEMENT_KINDS.has(debit.kind ?? '') || isPersonTransfer(text) ? 2 : WEAK;
}

/** How sure we are that a debit and a credit are one move between own accounts. */
function transferRank(debit: ReconcileRow, credit: ReconcileRow, gap: number): number {
  const a = debit.description ?? '';
  const b = credit.description ?? '';
  const moves = MOVEMENT_KINDS.has(debit.kind ?? '') || isPersonTransfer(a);
  const bothTransfers = TRANSFER_TEXT.test(a) && TRANSFER_TEXT.test(b);
  if (sharesReference(a, b) && (moves || bothTransfers)) return 3;
  if (gap > PAIR_DAY_GAP) return 0;
  if (bothTransfers) return 2;
  if (moves && (credit.kind === 'income' || isGenericPayee(b))) return 1;
  // Sweeps worded without "transfer": both sides name the same thing, same day.
  const words = wordOverlap(a, b);
  if (gap === 0 && words.shared >= 2 && words.share >= 0.5) return 1;
  return PURCHASE_TEXT.test(a) ? 0 : WEAK;
}

export type Suggestion = { debitId: string; creditId: string; type: 'card_payment' | 'transfer' | 'duplicate' };

/** Pure: card payments and own-account transfers among non-duplicate rows. */
export function analyzePairs(
  rows: readonly ReconcileRow[],
  ctx: PairContext = {},
): { updates: PairUpdate[]; suggestions: Suggestion[] } {
  const live = rows.filter((r) => !r.isDuplicate && !r.pending && !r.pairedWith);
  const used = new Set<string>();
  const updates: PairUpdate[] = [];
  const suggestions: Suggestion[] = [];
  const bought = ctx.bought ?? boughtFromRows(rows);

  const byAmount = new Map<string, ReconcileRow[]>();
  for (const r of live) {
    if (r.direction !== 'debit' || r.amountCents === 0) continue;
    // Money drawn from a credit line lands in a bank account: the other half of a transfer.
    const drawn = r.treatment === 'credit_line' && MOVEMENT_KINDS.has(r.kind ?? '');
    if (!isBank(r) && !drawn) continue;
    if (!MOVEMENT_KINDS.has(r.kind ?? '') && r.kind !== 'purchase') continue;
    const key = `${r.amountCents}|${r.currency}`;
    byAmount.set(key, [...(byAmount.get(key) ?? []), r]);
  }
  const candidates = (credits: ReconcileRow[], rank: (d: ReconcileRow, c: ReconcileRow, gap: number) => number): Candidate[] =>
    credits.flatMap((credit) =>
      (byAmount.get(`${credit.amountCents}|${credit.currency}`) ?? []).flatMap((debit) => {
        const gap = Math.abs(dayNumber(debit.date) - dayNumber(credit.date));
        if (gap > PAYMENT_DAY_GAP || ctx.separate?.has(decisionKey(debit.id, credit.id))) return [];
        const base = rank(debit, credit, gap);
        const r = base > 0 && ctx.learned?.has(learnedKey(debit.description ?? '', credit.accountId)) ? 4 : base;
        return r > 0 ? [{ debit, credit, rank: r, gap }] : [];
      }),
    );

  const link = ({ debit, credit }: Candidate, creditKind: 'payment' | 'transfer') => {
    updates.push({ id: debit.id, kind: 'transfer', pairedWith: credit.id });
    updates.push({ id: credit.id, kind: creditKind, pairedWith: debit.id });
  };

  // Card payments first: a debit that pays a card should not pair with a deposit.
  const cardCredits = live.filter((r) => r.direction === 'credit' && isCard(r) && (r.kind === 'payment' || r.kind === 'refund'));
  const payments = candidates(cardCredits, (d, c) => cardPaymentRank(d, c, bought));
  for (const c of pickPairs(payments.filter((c) => c.rank > WEAK), used)) link(c, 'payment');

  const bankCredits = live.filter(
    (r) => r.direction === 'credit' && isBank(r) && (r.kind === 'income' || MOVEMENT_KINDS.has(r.kind ?? '')),
  );
  const otherAccount = (d: ReconcileRow, c: ReconcileRow) =>
    d.accountId !== c.accountId && !(d.last4 && c.last4 && d.last4 === c.last4);
  const transfers = candidates(bankCredits, (d, c, gap) => (otherAccount(d, c) ? transferRank(d, c, gap) : 0));
  for (const c of pickPairs(transfers.filter((c) => c.rank > WEAK), used)) link(c, 'transfer');

  // Amount and dates only, in whatever words or language: link when the amount
  // is distinctive and there is one way to match it; otherwise ask.
  const weak = [
    ...payments.filter((c) => c.rank === WEAK).map((c) => ({ ...c, type: 'card_payment' as const })),
    ...transfers.filter((c) => c.rank === WEAK).map((c) => ({ ...c, type: 'transfer' as const })),
  ].filter((c) => !used.has(c.debit.id) && !used.has(c.credit.id));
  const seen = new Map<string, number>();
  for (const c of weak) for (const id of [c.debit.id, c.credit.id]) seen.set(id, (seen.get(id) ?? 0) + 1);
  const one = (c: Candidate) => seen.get(c.debit.id) === 1 && seen.get(c.credit.id) === 1;
  // Wording already linked to a card, before or just now, says where the
  // money goes: the next line worded the same way pays the same card.
  const paysCard = knownCardPayees(rows, updates);
  const unsure: typeof weak = [];
  for (const c of weak) {
    if (isDistinctive(c.credit.amountCents) && one(c)) {
      used.add(c.debit.id);
      used.add(c.credit.id);
      link(c, c.type === 'card_payment' ? 'payment' : 'transfer');
      if (c.type === 'card_payment' && c.credit.accountId) {
        const key = normalizeMerchantKey(c.debit.description ?? '');
        if (key) paysCard.set(key, new Set([...(paysCard.get(key) ?? []), c.credit.accountId]));
      }
    } else {
      unsure.push(c);
    }
  }
  for (const c of unsure) {
    const taught =
      c.type === 'card_payment' && c.credit.kind === 'payment' && one(c) &&
      paysCard.get(normalizeMerchantKey(c.debit.description ?? ''))?.has(c.credit.accountId ?? '') === true;
    if (taught) {
      used.add(c.debit.id);
      used.add(c.credit.id);
      link(c, 'payment');
    } else {
      suggestions.push({ debitId: c.debit.id, creditId: c.credit.id, type: c.type });
    }
  }

  // A payment to a card whose statement for that month is not in yet. The
  // card's purchases before it are already counted, so counting the payment
  // too would count them twice. It waits, unpaired, for the other half.
  const cards = cardAccounts(rows);
  for (const debit of live) {
    if (used.has(debit.id) || debit.direction !== 'debit' || !isBank(debit) || debit.kind !== 'purchase') continue;
    const text = debit.description ?? '';
    if (PURCHASE_TEXT.test(text) || isPersonTransfer(text)) continue;
    const day = dayNumber(debit.date);
    const paid = [...cards.values()].some(
      (card) =>
        card.currency === debit.currency &&
        card.days.some((d) => d < day && day - d <= COVERED_DAYS) &&
        (paysCard.get(normalizeMerchantKey(text))?.has(card.id) === true || (PAYS_TEXT.test(text) && clearlyNamesBank(text, card.bankName))),
    );
    if (paid) updates.push({ id: debit.id, kind: 'transfer', pairedWith: null });
  }

  for (const credit of bankCredits) {
    if (used.has(credit.id) || credit.kind !== 'income' || !namesUser(credit.description ?? '', ctx.firstName ?? null, ctx.lastName ?? null)) continue;
    updates.push({ id: credit.id, kind: 'transfer', pairedWith: null });
  }
  return { updates, suggestions };
}

/**
 * A card payment pays for what was bought in the statement period before it,
 * up to about two months back (a month's statement plus the time to pay).
 */
const COVERED_DAYS = 62;

/** Bank line wording -> the card accounts it has been linked to as a payment. */
function knownCardPayees(rows: readonly ReconcileRow[], updates: readonly PairUpdate[]): Map<string, Set<string>> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const linked = new Map<string, string>();
  for (const r of rows) if (r.pairedWith) linked.set(r.id, r.pairedWith);
  for (const u of updates) if (u.pairedWith) linked.set(u.id, u.pairedWith);
  const out = new Map<string, Set<string>>();
  for (const [id, other] of linked) {
    const debit = byId.get(id);
    const credit = byId.get(other);
    if (!debit || !credit || debit.direction !== 'debit' || !isBank(debit) || credit.direction !== 'credit' || !isCard(credit) || !credit.accountId) continue;
    const key = normalizeMerchantKey(debit.description ?? '');
    if (key) out.set(key, new Set([...(out.get(key) ?? []), credit.accountId]));
  }
  return out;
}

/** Card accounts with the days they have purchases on. */
function cardAccounts(rows: readonly ReconcileRow[]): Map<string, { id: string; bankName: string | null; currency: string; days: number[] }> {
  const out = new Map<string, { id: string; bankName: string | null; currency: string; days: number[] }>();
  for (const r of rows) {
    if (!isCard(r) || !r.accountId || r.isDuplicate || r.direction !== 'debit' || (r.source !== 'statement' && r.source !== 'plaid')) continue;
    const card = out.get(r.accountId) ?? { id: r.accountId, bankName: r.bankName ?? null, currency: r.currency, days: [] };
    card.days.push(dayNumber(r.date));
    out.set(r.accountId, card);
  }
  return out;
}

function boughtFromRows(rows: readonly ReconcileRow[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if (r.direction !== 'debit' || !isCard(r) || !r.accountId) continue;
    out.set(r.accountId, [...(out.get(r.accountId) ?? []), r.merchant]);
  }
  return out;
}

export function findPairs(rows: readonly ReconcileRow[], ctx: PairContext = {}): PairUpdate[] {
  return analyzePairs(rows, ctx).updates;
}

/** The user's past answers about matches. */
async function loadDecisions(db: SpendingDb, userId: string): Promise<{ separate: Set<string>; learned: Set<string> }> {
  const separate = await db.query(`SELECT row_a, row_b FROM match_decisions WHERE user_id = $1 AND decision = 'separate'`, [userId]);
  const same = await db.query(
    `SELECT COALESCE(d.description, '') AS text, c.bank_account_id AS account
       FROM match_decisions m
       JOIN bank_transactions d ON d.user_id = m.user_id AND d.id IN (m.row_a, m.row_b) AND d.transaction_type = 'debit'
       JOIN bank_transactions c ON c.user_id = m.user_id AND c.id IN (m.row_a, m.row_b) AND c.transaction_type = 'credit'
      WHERE m.user_id = $1 AND m.decision = 'same'`,
    [userId],
  );
  return {
    separate: new Set((separate.rows as Array<{ row_a: string; row_b: string }>).map((r) => `${r.row_a}|${r.row_b}`)),
    learned: new Set((same.rows as Array<{ text: string; account: string }>).map((r) => learnedKey(r.text, r.account))),
  };
}

async function loadPairContext(db: SpendingDb, userId: string): Promise<Required<PairContext>> {
  const decisions = await loadDecisions(db, userId);
  const merchants = await db.query(
    `SELECT DISTINCT bt.bank_account_id AS account, ba.account_type, COALESCE(bt.merchant_name, bt.description, '') AS merchant
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1 AND bt.transaction_type = 'debit'`,
    [userId],
  );
  const bought = new Map<string, string[]>();
  const kinds = await loadAccountKinds(db);
  for (const r of merchants.rows as Array<{ account: string; account_type: string; merchant: string }>) {
    if (!isOwedAccount(r.account_type, kinds)) continue;
    const list = bought.get(r.account) ?? [];
    list.push(r.merchant);
    bought.set(r.account, list);
  }
  return { ...decisions, bought, ...(await loadUserName(db, userId)) };
}

/** Possible matches the user should decide, over all dates. */
export async function suggestMatches(db: SpendingDb, userId: string): Promise<Suggestion[]> {
  const rows = await loadRows(db, userId, null);
  const ctx = await loadPairContext(db, userId);
  const near = nearAlerts(rows, new Set(), ctx.separate);
  return [...near.ask.map((x): Suggestion => ({ debitId: x.id, creditId: x.other, type: 'duplicate' })), ...analyzePairs(rows, ctx).suggestions];
}

export async function loadUserName(db: SpendingDb, userId: string): Promise<{ firstName: string | null; lastName: string | null }> {
  const r = await db.query(`SELECT first_name, last_name FROM users WHERE user_id = $1`, [userId]);
  const row = r.rows[0] as { first_name?: string | null; last_name?: string | null } | undefined;
  return { firstName: row?.first_name ?? null, lastName: row?.last_name ?? null };
}

/** Apply the user's payee choices outside a full reconcile. */
export async function applyPayeeRulesForUser(db: SpendingDb, userId: string): Promise<number> {
  const { firstName, lastName } = await loadUserName(db, userId);
  return applyPayeeRules(db, userId, (text) => namesUser(text, firstName, lastName));
}

/**
 * Undo links to rows that no longer exist (an account was removed, or Plaid
 * dropped a pending row), so a statement row is not left hidden or left out
 * of spending. Alerts and taps stay flagged: a dropped hold must not come back.
 */
async function clearStaleLinks(db: SpendingDb, userId: string): Promise<void> {
  await db.query(
    `UPDATE bank_transactions bt
        SET is_duplicate = false, duplicate_of = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE bt.user_id = $1 AND bt.source = 'statement' AND bt.duplicate_of IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM bank_transactions o WHERE o.user_id = $1 AND o.id = bt.duplicate_of)`,
    [userId],
  );
  const stale = await db.query(
    `SELECT bt.id, bt.source, bt.amount, bt.transaction_type, COALESCE(bt.description, '') AS description, ba.account_type
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1 AND bt.paired_with IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM bank_transactions o WHERE o.user_id = $1 AND o.id = bt.paired_with)`,
    [userId],
  );
  const kinds = stale.rows.length > 0 ? await loadAccountKinds(db) : [];
  const ownMoney = stale.rows.length > 0 ? await loadOwnMoneyHints(db, kinds, userId) : undefined;
  for (const r of stale.rows as Array<Record<string, unknown>>) {
    const kind =
      r.source === 'statement'
        ? statementSpendKind(
            treatmentOf(String(r.account_type), kinds),
            { description: String(r.description), amount: Number(r.amount), direction: r.transaction_type === 'credit' ? 'credit' : 'debit' },
            undefined,
            ownMoney,
          )
        : null;
    await db.query(
      `UPDATE bank_transactions
          SET paired_with = NULL, spend_kind = COALESCE($3, spend_kind), updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2`,
      [userId, r.id, kind],
    );
  }
}

async function loadRows(db: SpendingDb, userId: string, fromDate: string | null): Promise<ReconcileRow[]> {
  const result = await db.query(
    `SELECT bt.id, bt.source, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            ba.currency, ba.account_number_last4, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.is_duplicate, bt.duplicate_of, bt.pending, bt.bank_account_id, ba.account_type, ba.bank_name, bt.spend_kind,
            COALESCE(bt.description, '') AS description, bt.paired_with
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'statement', 'gmail', 'shortcut')
        AND ($2::date IS NULL OR bt.transaction_date >= ($2::date - ${Math.max(MAX_DAY_GAP, PAYMENT_DAY_GAP)}))`,
    [userId, fromDate],
  );
  const kinds = await loadAccountKinds(db);
  return (result.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    treatment: treatmentOf(r.account_type == null ? null : String(r.account_type), kinds),
    source: String(r.source) as SpendSource,
    date: String(r.date),
    amountCents: Math.round(Number(r.amount) * 100),
    direction: r.transaction_type === 'credit' ? 'credit' : 'debit',
    currency: String(r.currency ?? '').toUpperCase(),
    last4: r.account_number_last4 == null ? null : String(r.account_number_last4),
    merchant: String(r.merchant ?? ''),
    isDuplicate: r.is_duplicate === true,
    duplicateOf: r.duplicate_of == null ? null : String(r.duplicate_of),
    pending: r.pending === true,
    accountId: String(r.bank_account_id),
    accountType: r.account_type == null ? null : String(r.account_type),
    bankName: r.bank_name == null ? null : String(r.bank_name),
    kind: r.spend_kind == null ? null : String(r.spend_kind),
    description: String(r.description ?? ''),
    pairedWith: r.paired_with == null ? null : String(r.paired_with),
  }));
}

/**
 * Load one user's rows from `fromDate` and flag duplicates. Returns how many
 * rows were newly flagged. Every statement is scoped by user.
 */
export async function reconcileUser(db: SpendingDb, userId: string, fromDate: string): Promise<number> {
  await clearStaleLinks(db, userId);
  const rows = await loadRows(db, userId, fromDate);
  const ctx = await loadPairContext(db, userId);
  const dups = findDuplicates(rows, ctx.separate);
  for (const d of dups) {
    await db.query(
      `UPDATE bank_transactions
          SET is_duplicate = true, duplicate_of = $3, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2`,
      [userId, d.id, d.duplicateOf],
    );
  }
  const superseded = findSuperseded(rows, new Set(dups.map((d) => d.id)), ctx.separate);
  if (superseded.length > 0) {
    await db.query(
      `UPDATE bank_transactions
          SET is_duplicate = true, duplicate_of = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = ANY($2::text[]) AND source IN ('gmail', 'shortcut')`,
      [userId, superseded],
    );
  }

  // Pairs, over rows that are still live after the duplicate pass.
  const flagged = new Set([...dups.map((d) => d.id), ...superseded]);
  const pairs = findPairs(
    rows.filter((r) => !flagged.has(r.id)),
    ctx,
  );
  for (const p of pairs) {
    await db.query(
      `UPDATE bank_transactions
          SET spend_kind = $3, paired_with = $4, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2 AND paired_with IS NULL`,
      [userId, p.id, p.kind, p.pairedWith],
    );
  }
  // An answer about one row moves to the row that replaces it.
  await db.query(
    `UPDATE bank_transactions kept
        SET user_treat_as = gone.user_treat_as, updated_at = CURRENT_TIMESTAMP
       FROM bank_transactions gone
      WHERE kept.user_id = $1 AND gone.user_id = $1 AND gone.duplicate_of = kept.id AND gone.is_duplicate = true
        AND gone.user_treat_as IS NOT NULL AND kept.user_treat_as IS NULL`,
    [userId],
  );
  // So does a category the user picked.
  await db.query(
    `UPDATE bank_transactions kept
        SET category = gone.category, category_source = 'user', updated_at = CURRENT_TIMESTAMP
       FROM bank_transactions gone
      WHERE kept.user_id = $1 AND gone.user_id = $1 AND gone.duplicate_of = kept.id AND gone.is_duplicate = true
        AND gone.category_source = 'user' AND kept.category_source IS DISTINCT FROM 'user'`,
    [userId],
  );
  await applyPayeeRules(db, userId, (text) => namesUser(text, ctx.firstName, ctx.lastName));
  return dups.length + superseded.length;
}
