/**
 * iPhone capture: an Apple Shortcut posts each Apple Pay tap (Wallet
 * "Transaction" automation) or bank text alert (Messages automation) to
 * POST /spending/capture with a write-only capture token.
 *
 * Taps arrive within seconds, before Plaid, Gmail or a statement has the same
 * purchase. They are stored with source 'shortcut', the lowest priority in
 * reconcile.ts, so once a better source has the purchase the tap is flagged
 * as its duplicate and counted once.
 *
 * Text alerts are read with simple rules (amount, merchant, last 4). Ones we
 * can't read go to a review list with their text (500 chars max); no AI reads
 * them. Nothing here logs amounts, merchants or message text.
 */
import { createHash } from 'node:crypto';
import { resolveCategory } from './categories.js';
import { loadCategoryContext, newAccountId, newTransactionId, type SpendingDb } from './db.js';
import { currencyOf, homeCurrency } from './money.js';
import type { SpendKind } from './plaidSync.js';
import { reconcileUser } from './reconcile.js';

export type CaptureKind = 'wallet' | 'sms';

export type CaptureInput =
  | { kind: 'wallet'; amount: string | number; merchant?: string; card?: string; currency?: string; date?: string }
  | { kind: 'sms'; text: string; sender?: string; date?: string };

export type CapturedTxn = {
  date: string;
  amount: number;
  currency: string;
  direction: 'debit' | 'credit';
  merchant: string | null;
  card: string | null;
  last4: string | null;
};

/** The currency an amount is written in, wherever the sign or code stands; null when it doesn't say. */
function writtenCurrency(text: string): string | null {
  for (const m of text.toUpperCase().matchAll(/[A-Z]{1,2}\$|₹|€|£|RS(?![A-Z])|[A-Z]{3}(?![A-Z])/g)) {
    const code = currencyOf(m[0]);
    if (code) return code;
  }
  return null;
}

/** "$12.34", "CA$1,234.50", "₹ 1,00,000", 12.3 → {amount, currency|null}. Null when no number. */
export function parseMoney(value: string | number): { amount: number; currency: string | null } | null {
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0 ? { amount: Math.abs(value), currency: null } : null;
  const v = String(value).trim();
  if (!v) return null;
  const currency = writtenCurrency(v);
  // Decimal comma ("12,34 $") when there's no dot and exactly two trailing digits.
  const numeric = /^[^\d]*\d{1,3}(\.\d{3})*,\d{2}[^\d]*$/.test(v) ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  const m = /(\d+(?:\.\d+)?)/.exec(numeric);
  if (!m?.[1]) return null;
  const amount = Math.round(Number(m[1]) * 100) / 100;
  return amount > 0 ? { amount, currency } : null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today in `tz` as YYYY-MM-DD. */
export function todayIn(tz: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function pickDate(raw: string | undefined, tz: string, now: Date): string {
  const d = raw?.trim().slice(0, 10);
  if (d && DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`))) return d;
  return todayIn(tz, now);
}

function last4From(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = /(?:\*{2,}|•{2,}|x{2,}|ending(?: in)?|ends? (?:in|with)|card|a\/c|acct?)\D{0,6}(\d{4})\b/i.exec(text) ?? /\b(\d{4})$/.exec(text.trim());
  return m?.[1] ?? null;
}

function cleanMerchant(s: string | null | undefined): string | null {
  const m = (s ?? '').replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '');
  return m ? m.slice(0, 120) : null;
}

/** A Wallet tap. Taps are purchases. */
export function parseWallet(
  input: Extract<CaptureInput, { kind: 'wallet' }>,
  defaultCurrency: string,
  tz: string,
  now = new Date(),
): CapturedTxn | null {
  const money = parseMoney(input.amount);
  if (!money) return null;
  const explicit = input.currency && /^[A-Za-z]{3}$/.test(input.currency) ? input.currency.toUpperCase() : null;
  const card = cleanMerchant(input.card);
  return {
    date: pickDate(input.date, tz, now),
    amount: money.amount,
    currency: explicit ?? money.currency ?? defaultCurrency,
    direction: 'debit',
    merchant: cleanMerchant(input.merchant),
    card,
    last4: last4From(card),
  };
}

const CREDIT_WORDS = /\b(refund|credited|credit of|deposit|received|reversal|returned)\b/i;
const SKIP_WORDS = /\b(OTP|one[- ]time (pass)?code|verification code|password|do not share)\b/i;
const AMOUNT_RE =
  /(?:\b[A-Z]{1,2}\$|\$|₹|INR|Rs\.?|CAD|USD|€|£)\s?([\d,]+(?:\.\d{1,2})?)|([\d,]+\.\d{2})\s?(?:CAD|USD|INR|\$)/i;
/** Any other currency code, in capitals: "AED 25.00", "25.00 AUD". */
const OTHER_CODE_RE = /\b([A-Z]{3})\s?([\d,]*\d(?:\.\d{1,2})?)|([\d,]*\d\.\d{2})\s?([A-Z]{3})\b/g;

function findAmount(text: string): { text: string; index: number } | null {
  const found = [...text.matchAll(OTHER_CODE_RE)].filter((m) => currencyOf(m[1] ?? m[4] ?? ''));
  const usual = AMOUNT_RE.exec(text);
  const first = [...(usual ? [usual] : []), ...found].sort((a, b) => a.index - b.index)[0];
  return first ? { text: first[0], index: first.index } : null;
}
const MERCHANT_STOP = String.raw`(?=\s+(?:on|using|with|for|was|has|from|ref|avl|available|info)\b|[.\n]|$)`;
/** Keywords in order of trust: "towards X" beats "from A/c …". */
const MERCHANT_RES = ['towards', 'at', '@', 'to', 'from'].map(
  (k) => new RegExp(String.raw`(?:^|\s)${k === '@' ? '@' : k + String.raw`\b`}\s*([A-Z0-9][^.\n]{1,60}?)${MERCHANT_STOP}`, 'i'),
);
const NOT_MERCHANT = /^(?:your\b|a\/?c\b|acct?\b|account\b|card\b)/i;

function findMerchant(text: string): string | null {
  for (const re of MERCHANT_RES) {
    const m = re.exec(text)?.[1];
    if (m && !NOT_MERCHANT.test(m.trim())) return m;
  }
  return null;
}

/**
 * A bank text alert, read by simple rules. Null when no amount is found or it
 * looks like a code/OTP message (those go to review or are ignored).
 */
export function parseSms(
  input: Extract<CaptureInput, { kind: 'sms' }>,
  defaultCurrency: string,
  tz: string,
  now = new Date(),
): CapturedTxn | null {
  const text = input.text.replace(/\s+/g, ' ').trim();
  if (!text || SKIP_WORDS.test(text)) return null;
  const am = findAmount(text);
  const money = am && parseMoney(am.text);
  if (!am || !money) return null;
  const merchant = cleanMerchant(findMerchant(text.slice(am.index)) ?? findMerchant(text));
  return {
    date: pickDate(input.date, tz, now),
    amount: money.amount,
    currency: money.currency ?? defaultCurrency,
    direction: CREDIT_WORDS.test(text) ? 'credit' : 'debit',
    merchant,
    card: null,
    last4: last4From(text),
  };
}

export function captureFingerprint(input: CaptureInput): string {
  const key =
    input.kind === 'wallet'
      ? ['wallet', String(input.amount), input.merchant ?? '', input.card ?? '', input.date ?? ''].join('|')
      : ['sms', input.text.trim()].join('|');
  return createHash('sha256').update(key.toLowerCase()).digest('hex');
}

/** The same tap posted twice (a Shortcut retry) within this window is ignored. */
export const REPEAT_WINDOW_MINUTES = 10;

async function captureAccountId(db: SpendingDb, userId: string, txn: CapturedTxn, kind: CaptureKind): Promise<string> {
  const name = txn.card ?? (kind === 'sms' ? 'Bank text alerts' : 'Apple Pay');
  const key = `${name.toLowerCase()}:${txn.last4 ?? 'none'}:${txn.currency}`;
  const existing = await db.query(
    `SELECT id FROM bank_accounts
      WHERE user_id = $1 AND source = 'shortcut' AND source_metadata->>'captureKey' = $2 LIMIT 1`,
    [userId, key],
  );
  const row = existing.rows[0] as { id: string } | undefined;
  if (row) return String(row.id);
  const id = newAccountId();
  await db.query(
    `INSERT INTO bank_accounts
       (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, is_active, last_synced)
     VALUES ($1, $2, $3, 'credit_card', $4, $5, 'shortcut', $6::jsonb, true, CURRENT_TIMESTAMP)`,
    [id, userId, name.slice(0, 255), txn.last4, txn.currency, JSON.stringify({ feature: 'spending', captureKey: key, accountName: name.slice(0, 100) })],
  );
  return id;
}

export type CaptureResult = { status: 'added' | 'repeat' | 'unmatched' | 'ignored'; duplicate: boolean };

/** Sign-in codes and similar texts: never stored, not even for review. */
export function isIgnorableSms(text: string): boolean {
  return SKIP_WORDS.test(text);
}

/** Store one tap or text alert. The caller has already resolved the token to `userId`. */
export async function ingestCapture(
  db: SpendingDb,
  userId: string,
  input: CaptureInput,
  opts: { defaultCurrency?: string; tz?: string; now?: Date } = {},
): Promise<CaptureResult> {
  const now = opts.now ?? new Date();
  const tz = opts.tz ?? 'America/Toronto';
  const currency = opts.defaultCurrency ?? (await homeCurrency(db, userId));
  if (input.kind === 'sms' && isIgnorableSms(input.text)) return { status: 'ignored', duplicate: false };
  const fingerprint = captureFingerprint(input);

  const repeat = await db.query(
    `SELECT 1 FROM capture_events
      WHERE user_id = $1 AND fingerprint = $2 AND received_at > now() - ($3 || ' minutes')::interval LIMIT 1`,
    [userId, fingerprint, String(REPEAT_WINDOW_MINUTES)],
  );
  if (repeat.rows.length > 0) return { status: 'repeat', duplicate: false };

  const txn = input.kind === 'wallet' ? parseWallet(input, currency, tz, now) : parseSms(input, currency, tz, now);
  if (!txn) {
    const text = input.kind === 'sms' ? input.text.slice(0, 500) : `Apple Pay: ${String(input.amount).slice(0, 40)} ${input.merchant ?? ''}`.trim();
    await db.query(
      `INSERT INTO capture_events (user_id, kind, status, fingerprint, text) VALUES ($1, $2, 'unmatched', $3, $4)`,
      [userId, input.kind, fingerprint, text],
    );
    return { status: 'unmatched', duplicate: false };
  }

  const accountId = await captureAccountId(db, userId, txn, input.kind);
  const kind: SpendKind = txn.direction === 'debit' ? 'purchase' : 'other';
  const categories = await loadCategoryContext(db, userId);
  const decision = kind === 'purchase' ? resolveCategory({ merchant: txn.merchant, ...categories }) : { category: 'other', source: null };
  const txnId = newTransactionId();
  await db.query(
    `INSERT INTO bank_transactions
       (id, bank_account_id, user_id, transaction_date, description, amount, transaction_type, category,
        source, external_id, pending, merchant_name, category_source, spend_kind, is_duplicate)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, 'shortcut', $9, false, $10, $11, $12, false)`,
    [
      txnId,
      accountId,
      userId,
      txn.date,
      (txn.merchant ?? (input.kind === 'wallet' ? 'Apple Pay purchase' : 'Bank text alert')).slice(0, 500),
      txn.amount,
      txn.direction,
      decision.category,
      `cap_${fingerprint.slice(0, 40)}`,
      txn.merchant,
      decision.source,
      kind,
    ],
  );
  await db.query(
    `INSERT INTO capture_events (user_id, kind, status, fingerprint, transaction_id) VALUES ($1, $2, 'parsed', $3, $4)`,
    [userId, input.kind, fingerprint, txnId],
  );

  const from = new Date(Date.parse(`${txn.date}T00:00:00Z`) - 5 * 86_400_000).toISOString().slice(0, 10);
  await reconcileUser(db, userId, from);
  const flagged = await db.query(`SELECT is_duplicate FROM bank_transactions WHERE id = $1`, [txnId]);
  const duplicate = (flagged.rows[0] as { is_duplicate: boolean } | undefined)?.is_duplicate === true;
  return { status: 'added', duplicate };
}
