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
 * absorbs at most one row from each lower source.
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
 * numbers and account names rather than on one bank's text.
 */
import { normalizeMerchantKey } from './categories.js';
import type { SpendingDb } from './db.js';
import { applyPayeeRules } from './payees.js';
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
  bankName?: string | null;
  kind?: string | null;
  description?: string;
  pairedWith?: string | null;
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

const isCard = (r: ReconcileRow) => r.accountType === 'credit_card';

export function rowsMatch(low: ReconcileRow, high: ReconcileRow): boolean {
  if (low.direction !== high.direction) return false;
  if (!amountsMatch(low, high)) return false;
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
export function findDuplicates(rows: readonly ReconcileRow[]): Array<{ id: string; duplicateOf: string }> {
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
          rowsMatch(low, high),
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
  return result;
}

/**
 * Pure: alert/tap rows inside a Plaid or statement date range for the same
 * card that matched nothing there (see the header). `alreadyMatched` holds
 * ids findDuplicates just flagged.
 */
export function findSuperseded(rows: readonly ReconcileRow[], alreadyMatched: ReadonlySet<string> = new Set()): string[] {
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
    if (r.isDuplicate || alreadyMatched.has(r.id)) continue;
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
const MOVEMENT_KINDS = new Set(['other', 'transfer']);

const PAYMENT_TEXT = /\b(PAYMENTS?|PYMT|PMT|PAIEMENT|PAD|AUTO-?PAY|BILL PAY|PRE-?AUTH\w*|CREDIT CARD|MASTERCARD|AMEX|VISA)\b/i;
const TRANSFER_TEXT = /\b(TRANSFER|TFR|TRF|XFER|VIREMENT)\b/i;
const PURCHASE_TEXT = /\bPURCHASE\b/i;
/** Words in bank names that don't tell one bank from another. */
const COMMON_NAME_WORDS = new Set(['BANK', 'BANQUE', 'CARD', 'CREDIT', 'DEBIT', 'VISA', 'MASTERCARD', 'FINANCIAL', 'THE', 'OF', 'CANADA', 'CHEQUING', 'CHECKING', 'SAVINGS', 'ACCOUNT', 'REWARDS']);

/** The text contains a distinctive word of the bank's name. */
function namesBank(text: string, bankName: string | null | undefined): boolean {
  const words = new Set(normalizeMerchantKey(text).split(' '));
  return normalizeMerchantKey(bankName)
    .split(' ')
    .some((w) => w.length >= 3 && !COMMON_NAME_WORDS.has(w) && words.has(w));
}

/** Both texts carry the same reference number (3+ digits). */
function sharesReference(a: string, b: string): boolean {
  const refs = new Set(a.match(/\d{3,}/g) ?? []);
  return (b.match(/\d{3,}/g) ?? []).some((n) => refs.has(n));
}

export type PairUpdate = { id: string; kind: 'transfer' | 'payment'; pairedWith: string | null };

/** True when a reference string names the user (a token that starts with their first name). */
export function namesUser(description: string, firstName: string | null): boolean {
  const name = (firstName ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (name.length < 3) return false;
  return description
    .toUpperCase()
    .split(/[^A-Z]+/)
    .some((token) => token.startsWith(name));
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

/**
 * How sure we are that a bank debit pays this card (0 = it doesn't look like it).
 * A card credit we took for a refund only counts as a payment when the bank
 * line names the card's bank and the card has no purchase from that merchant.
 */
function cardPaymentRank(debit: ReconcileRow, credit: ReconcileRow, rows: readonly ReconcileRow[]): number {
  const text = debit.description ?? '';
  const named = !PURCHASE_TEXT.test(text) && namesBank(text, credit.bankName);
  if (credit.kind === 'refund') {
    if (!named || !(PAYMENT_TEXT.test(text) || TRANSFER_TEXT.test(text))) return 0;
    const bought = rows.some(
      (r) => r.accountId === credit.accountId && r.direction === 'debit' && wordOverlap(r.merchant, credit.merchant).share >= 0.5,
    );
    return bought ? 0 : 1;
  }
  if (credit.kind !== 'payment') return 0;
  if (named) return 3;
  if (MOVEMENT_KINDS.has(debit.kind ?? '') || isPersonTransfer(text)) return 2;
  return debit.kind === 'purchase' && PAYMENT_TEXT.test(text) && !PURCHASE_TEXT.test(text) ? 1 : 0;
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
  if (moves && credit.kind === 'income') return 1;
  // Sweeps worded without "transfer": both sides name the same thing, same day.
  const words = wordOverlap(a, b);
  return gap === 0 && words.shared >= 2 && words.share >= 0.5 ? 1 : 0;
}

/** Pure: card payments and own-account transfers among non-duplicate rows. */
export function findPairs(rows: readonly ReconcileRow[], firstName: string | null = null): PairUpdate[] {
  const live = rows.filter((r) => !r.isDuplicate && !r.pending && !r.pairedWith);
  const used = new Set<string>();
  const out: PairUpdate[] = [];

  const byAmount = new Map<string, ReconcileRow[]>();
  for (const r of live) {
    if (r.direction !== 'debit' || !BANK_TYPES.has(r.accountType ?? '') || r.amountCents === 0) continue;
    if (!MOVEMENT_KINDS.has(r.kind ?? '') && r.kind !== 'purchase') continue;
    const key = `${r.amountCents}|${r.currency}`;
    byAmount.set(key, [...(byAmount.get(key) ?? []), r]);
  }
  const candidates = (credits: ReconcileRow[], rank: (d: ReconcileRow, c: ReconcileRow, gap: number) => number): Candidate[] =>
    credits.flatMap((credit) =>
      (byAmount.get(`${credit.amountCents}|${credit.currency}`) ?? []).flatMap((debit) => {
        const gap = Math.abs(dayNumber(debit.date) - dayNumber(credit.date));
        if (gap > PAYMENT_DAY_GAP || used.has(debit.id)) return [];
        const r = rank(debit, credit, gap);
        return r > 0 ? [{ debit, credit, rank: r, gap }] : [];
      }),
    );

  // Card payments first: a debit that pays a card should not pair with a deposit.
  const cardCredits = live.filter((r) => r.direction === 'credit' && isCard(r) && (r.kind === 'payment' || r.kind === 'refund'));
  for (const { debit, credit } of pickPairs(candidates(cardCredits, (d, c) => cardPaymentRank(d, c, rows)), used)) {
    out.push({ id: debit.id, kind: 'transfer', pairedWith: credit.id });
    out.push({ id: credit.id, kind: 'payment', pairedWith: debit.id });
  }

  const bankCredits = live.filter(
    (r) => r.direction === 'credit' && BANK_TYPES.has(r.accountType ?? '') && (r.kind === 'income' || MOVEMENT_KINDS.has(r.kind ?? '')),
  );
  const otherAccount = (d: ReconcileRow, c: ReconcileRow) =>
    d.accountId !== c.accountId && !(d.last4 && c.last4 && d.last4 === c.last4);
  const transfers = candidates(bankCredits, (d, c, gap) => (otherAccount(d, c) ? transferRank(d, c, gap) : 0));
  for (const { debit, credit } of pickPairs(transfers, used)) {
    out.push({ id: debit.id, kind: 'transfer', pairedWith: credit.id });
    out.push({ id: credit.id, kind: 'transfer', pairedWith: debit.id });
  }
  for (const credit of bankCredits) {
    if (used.has(credit.id) || credit.kind !== 'income' || !namesUser(credit.description ?? '', firstName)) continue;
    out.push({ id: credit.id, kind: 'transfer', pairedWith: null });
  }
  return out;
}

async function loadFirstName(db: SpendingDb, userId: string): Promise<string | null> {
  const r = await db.query(`SELECT first_name FROM users WHERE user_id = $1`, [userId]);
  return (r.rows[0] as { first_name?: string | null } | undefined)?.first_name ?? null;
}

/** Apply the user's payee choices outside a full reconcile. */
export async function applyPayeeRulesForUser(db: SpendingDb, userId: string): Promise<number> {
  const firstName = await loadFirstName(db, userId);
  return applyPayeeRules(db, userId, (text) => namesUser(text, firstName));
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
  for (const r of stale.rows as Array<Record<string, unknown>>) {
    const kind =
      r.source === 'statement'
        ? statementSpendKind(String(r.account_type) as StatementAccountType, {
            description: String(r.description),
            amount: Number(r.amount),
            direction: r.transaction_type === 'credit' ? 'credit' : 'debit',
          })
        : null;
    await db.query(
      `UPDATE bank_transactions
          SET paired_with = NULL, spend_kind = COALESCE($3, spend_kind), updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2`,
      [userId, r.id, kind],
    );
  }
}

/**
 * Load one user's rows from `fromDate` and flag duplicates. Returns how many
 * rows were newly flagged. Every statement is scoped by user.
 */
export async function reconcileUser(db: SpendingDb, userId: string, fromDate: string): Promise<number> {
  await clearStaleLinks(db, userId);
  const result = await db.query(
    `SELECT bt.id, bt.source, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            ba.currency, ba.account_number_last4, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.is_duplicate, bt.pending, bt.bank_account_id, ba.account_type, ba.bank_name, bt.spend_kind,
            COALESCE(bt.description, '') AS description, bt.paired_with
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'statement', 'gmail', 'shortcut')
        AND bt.transaction_date >= ($2::date - ${Math.max(MAX_DAY_GAP, PAYMENT_DAY_GAP)})`,
    [userId, fromDate],
  );
  const rows: ReconcileRow[] = (result.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    source: String(r.source) as SpendSource,
    date: String(r.date),
    amountCents: Math.round(Number(r.amount) * 100),
    direction: r.transaction_type === 'credit' ? 'credit' : 'debit',
    currency: String(r.currency ?? '').toUpperCase(),
    last4: r.account_number_last4 == null ? null : String(r.account_number_last4),
    merchant: String(r.merchant ?? ''),
    isDuplicate: r.is_duplicate === true,
    pending: r.pending === true,
    accountId: String(r.bank_account_id),
    accountType: r.account_type == null ? null : String(r.account_type),
    bankName: r.bank_name == null ? null : String(r.bank_name),
    kind: r.spend_kind == null ? null : String(r.spend_kind),
    description: String(r.description ?? ''),
    pairedWith: r.paired_with == null ? null : String(r.paired_with),
  }));
  const dups = findDuplicates(rows);
  for (const d of dups) {
    await db.query(
      `UPDATE bank_transactions
          SET is_duplicate = true, duplicate_of = $3, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2`,
      [userId, d.id, d.duplicateOf],
    );
  }
  const superseded = findSuperseded(rows, new Set(dups.map((d) => d.id)));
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
  const firstName = await loadFirstName(db, userId);
  const pairs = findPairs(
    rows.filter((r) => !flagged.has(r.id)),
    firstName,
  );
  for (const p of pairs) {
    await db.query(
      `UPDATE bank_transactions
          SET spend_kind = $3, paired_with = $4, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2 AND paired_with IS NULL`,
      [userId, p.id, p.kind, p.pairedWith],
    );
  }
  await applyPayeeRules(db, userId, (text) => namesUser(text, firstName));
  return dups.length + superseded.length;
}
