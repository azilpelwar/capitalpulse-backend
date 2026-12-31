/**
 * Rule-based parsers for bank alert emails. Deterministic: regular
 * expressions over the email text, no LLM. Each parser returns:
 *
 * - `{ status: 'parsed', alert }` for a transaction alert,
 * - `{ status: 'ignored' }` for bank mail that is not a transaction
 *   (low-balance warnings, statements, tax notices, duplicate confirmations),
 * - `{ status: 'unmatched' }` for anything it does not recognise. Unmatched
 *   emails go to the review list; they are never guessed at.
 *
 * Spend rules (same idea as Plaid bank accounts in plaidSync.ts):
 * - Card purchase -> purchase. Card credit -> refund, or payment when it is a
 *   payment to the card.
 * - Bank-account withdrawals with no merchant (RBC "Withdrawal Warning") and
 *   transfers (NEFT / IMPS / RTGS / own-account) -> other: shown, not counted,
 *   so a card payment or a move between your own accounts is not counted twice.
 * - Money in to a bank account -> income ("Money in", never offsets spend).
 *   Reconcile turns it into a transfer when it pairs with a withdrawal from
 *   another of your accounts, or names you as the sender.
 * - A card payment alert (RBC "Payment Made") -> payment on the card.
 */
import { withoutBalance } from '../payeeName.js';
import type { SpendKind } from '../plaidSync.js';

export type AlertAccountType = 'credit_card' | 'checking' | 'savings';

export type ParsedAlert = {
  accountType: AlertAccountType;
  /** Last 4 digits of the card or account, when the email shows them. */
  last4: string | null;
  /** Positive amount. */
  amount: number;
  currency: string;
  direction: 'debit' | 'credit';
  kind: SpendKind;
  /** Calendar date 'YYYY-MM-DD'. */
  date: string;
  merchant: string | null;
  description: string;
};

export type ParseResult =
  | { status: 'parsed'; parser: string; alert: ParsedAlert }
  | { status: 'ignored'; parser: string }
  | { status: 'unmatched' };

export type ParseInput = {
  subject: string;
  text: string;
  /** Used when the email shows no transaction date. Epoch ms. */
  receivedAt: number | null;
};

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function ymd(y: number, m: number, d: number): string | null {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "December 16, 2026" -> 2026-12-16. */
export function parseLongDate(s: string): string | null {
  const m = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(s);
  if (!m) return null;
  const month = MONTHS[m[1]!.toLowerCase()];
  return month ? ymd(Number(m[3]), month, Number(m[2])) : null;
}

/** "19/12/26" or "15/10/2026" (day first, as Indian banks write it). */
export function parseDayFirstDate(s: string): string | null {
  const m = /(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})\b/.exec(s);
  if (!m) return null;
  const year = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return ymd(year, Number(m[2]), Number(m[1]));
}

const NEAR_MS = 10 * 86_400_000;

/**
 * A numeric date in an alert from any bank. Banks write the day or the month
 * first; an alert is sent within days of the transaction, so when both
 * readings are real dates the one near the day it arrived is right. When
 * neither is near, day first stands.
 */
export function parseNumericDate(s: string, receivedAt: number | null): string | null {
  const dayFirst = parseDayFirstDate(s);
  const monthFirst = parseDayFirstDate(s.replace(/(\d{1,2})([/-])(\d{1,2})/, '$3$2$1'));
  if (!dayFirst || !monthFirst || receivedAt == null) return dayFirst ?? monthFirst;
  const off = (d: string) => Math.abs(Date.parse(`${d}T12:00:00Z`) - receivedAt);
  return off(monthFirst) < off(dayFirst) && off(monthFirst) <= NEAR_MS ? monthFirst : dayFirst;
}

/** "05-SEP-2026" / "05 Sep 26" -> 2026-09-05. */
export function parseDayMonthNameDate(s: string): string | null {
  const m = /(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s,]+(\d{2}|\d{4})\b/.exec(s);
  if (!m) return null;
  const month = MONTHS[m[2]!.toLowerCase()];
  const year = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return month ? ymd(year, month, Number(m[1])) : null;
}

/** "1,01579.40" / "26,966.75" / "201.44" -> number. Indian grouping included. */
export function parseAmount(s: string): number | null {
  const cleaned = s.replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = Math.round(Number(cleaned) * 100) / 100;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function last4Of(masked: string | undefined | null): string | null {
  if (!masked) return null;
  const digits = masked.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

function receivedDate(receivedAt: number | null): string | null {
  if (receivedAt == null) return null;
  return new Date(receivedAt).toISOString().slice(0, 10);
}

/** Value on the line after a "Label:" line (how RBC lays out its detail table). */
export function labelValue(text: string, label: string): string | null {
  const lines = text.split('\n');
  const want = label.toLowerCase();
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (lines[i]!.trim().toLowerCase() === want) {
      const value = lines[i + 1]!.trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function cleanMerchant(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return t.length > 0 ? t.slice(0, 200) : null;
}

const CARD_PAYMENT = /\b(PAYMENT|PAIEMENT|THANK YOU|MERCI)\b/i;

// ---------------------------------------------------------------------------
// RBC Royal Bank (rbcroyalbankalerts@alerts.rbc.com)
// ---------------------------------------------------------------------------

const RBC_IGNORED_SUBJECTS = /low balance|balance alert|statement|e-?transfer (sent|received)|password|sign[- ]in|profile/i;

export function parseRbc(input: ParseInput): ParseResult {
  const text = input.text;
  const parser = 'rbc_v1';

  const purchase =
    /purchase of \$([\d,]+\.\d{2}) was made on your RBC Royal Bank credit card account ([*\dX]+)\s+on ([A-Za-z]+ \d{1,2}, \d{4})(?: towards (.+?)\.\s)?/i.exec(
      text + ' ',
    );
  if (purchase) {
    const amount = parseAmount(purchase[1]!);
    const date =
      parseLongDate(labelValue(text, 'Transaction Date:') ?? '') ?? parseLongDate(purchase[3]!);
    const merchant = cleanMerchant(labelValue(text, 'Transaction Description:') ?? purchase[4]);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'credit_card',
          last4: last4Of(labelValue(text, 'Account:') ?? purchase[2]),
          amount,
          currency: 'CAD',
          direction: 'debit',
          kind: 'purchase',
          date,
          merchant,
          description: merchant ?? 'Card purchase',
        },
      };
    }
  }

  // Older layout (2025): "a purchase of was made on your RBC Royal Bank credit card
  // account on September 02, 2025 towards SHOP." Amount only in the table, no card number.
  const purchaseNoAmount =
    !purchase &&
    /purchase of\s+was made on your RBC Royal Bank credit card account\s+on ([A-Za-z]+ \d{1,2}, \d{4})(?: towards (.+?)\.\s)?/i.exec(
      text.replace(/[ \t]+/g, ' ') + ' ',
    );
  if (purchaseNoAmount) {
    const amount = parseAmount((labelValue(text, 'Purchase Amount:') ?? '').replace(/^\$/, ''));
    const date =
      parseLongDate(labelValue(text, 'Transaction Date:') ?? '') ?? parseLongDate(purchaseNoAmount[1]!);
    const merchant = cleanMerchant(labelValue(text, 'Transaction Description:') ?? purchaseNoAmount[2]);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'credit_card',
          last4: last4Of(labelValue(text, 'Account:')),
          amount,
          currency: 'CAD',
          direction: 'debit',
          kind: 'purchase',
          date,
          merchant,
          description: merchant ?? 'Card purchase',
        },
      };
    }
  }

  const credit =
    /credit card account ([*\dX]+)\s+was credited for \$([\d,]+\.\d{2}) on ([A-Za-z]+ \d{1,2}, \d{4})(?: from (.+?)\.\s)?/i.exec(
      text + ' ',
    );
  if (credit) {
    const amount = parseAmount(credit[2]!);
    const date = parseLongDate(labelValue(text, 'Transaction Date:') ?? '') ?? parseLongDate(credit[3]!);
    const merchant = cleanMerchant(labelValue(text, 'Transaction Description:') ?? credit[4]);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'credit_card',
          last4: last4Of(labelValue(text, 'Account:') ?? credit[1]),
          amount,
          currency: 'CAD',
          direction: 'credit',
          kind: merchant && CARD_PAYMENT.test(merchant) ? 'payment' : 'refund',
          date,
          merchant,
          description: merchant ?? 'Card credit',
        },
      };
    }
  }

  // "Payment Made": a payment for $X has been made to your credit card ****1234.
  const payment = /payment for \$([\d,]+\.\d{2}) has been made to your credit card ([*\dX]+)/i.exec(text);
  if (payment) {
    const amount = parseAmount(payment[1]!);
    const date =
      parseLongDate(labelValue(text, 'Transaction Date:') ?? '') ?? receivedDate(input.receivedAt);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'credit_card',
          last4: last4Of(payment[2]),
          amount,
          currency: 'CAD',
          direction: 'credit',
          kind: 'payment',
          date,
          merchant: null,
          description: 'Card payment',
        },
      };
    }
  }

  // "Deposit Notice": a deposit of $X was made to your bank account ****1234 on <date>.
  const deposit =
    /deposit of \$([\d,]+\.\d{2}) was made to your bank account ([*\dX]+)(?: on ([A-Za-z]+ \d{1,2}, \d{4}))?/i.exec(text);
  if (deposit) {
    const amount = parseAmount(deposit[1]!);
    const date =
      parseLongDate(labelValue(text, 'Transaction Date:') ?? '') ??
      parseLongDate(deposit[3] ?? '') ??
      receivedDate(input.receivedAt);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'checking',
          last4: last4Of(deposit[2]),
          amount,
          currency: 'CAD',
          direction: 'credit',
          // Money in until reconcile pairs it with a withdrawal (own transfer).
          kind: 'income',
          date,
          merchant: null,
          description: 'Deposit',
        },
      };
    }
  }

  const withdrawal = /withdrawal of \$([\d,]+\.\d{2}) was debited from your bank account ([*\dX]+)/i.exec(text);
  if (withdrawal) {
    const amount = parseAmount(withdrawal[1]!);
    const date =
      parseLongDate(labelValue(text, 'Transaction Date:') ?? '') ?? receivedDate(input.receivedAt);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'checking',
          last4: last4Of(withdrawal[2]),
          amount,
          currency: 'CAD',
          direction: 'debit',
          // No merchant: could be a bill, a transfer or a card payment. Shown, not counted.
          kind: 'other',
          date,
          merchant: null,
          description: 'Withdrawal',
        },
      };
    }
  }

  if (RBC_IGNORED_SUBJECTS.test(input.subject)) return { status: 'ignored', parser };
  return { status: 'unmatched' };
}

// ---------------------------------------------------------------------------
// MBNA (noreply@mbna.ca), subject "MBNA - Transaction Alert"
// ---------------------------------------------------------------------------

// The time is labelled "UTC" but is the cardholder's local time (an alert for
// "7:35 PM UTC on 2026-12-20" arrives at 00:35 UTC on Dec 21). So the date is
// taken as written, never shifted.
const MBNA_PURCHASE =
  /A purchase of \$([\d,]+\.\d{2}) from (.+?) was made at \d{1,2}:\d{2}\s*[AP]M(?: [A-Z]{2,4})? on (\d{4})-(\d{2})-(\d{2}) through your MBNA credit card ending in (\d{4})/i;

const MBNA_IGNORED_SUBJECTS =
  /statement|credit limit|profile|opt in|application|password|sign[- ]in|payment (received|confirmation)/i;

export function parseMbna(input: ParseInput): ParseResult {
  const parser = 'mbna_v1';
  const text = input.text.replace(/\s+/g, ' ');
  const m = MBNA_PURCHASE.exec(text);
  if (m) {
    const amount = parseAmount(m[1]!);
    const date = ymd(Number(m[3]), Number(m[4]), Number(m[5]));
    const merchant = cleanMerchant(m[2]);
    if (amount && date) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'credit_card',
          last4: m[6]!,
          amount,
          currency: 'CAD',
          direction: 'debit',
          kind: 'purchase',
          date,
          merchant,
          description: merchant ?? 'Card purchase',
        },
      };
    }
  }
  if (MBNA_IGNORED_SUBJECTS.test(input.subject)) return { status: 'ignored', parser };
  return { status: 'unmatched' };
}

// ---------------------------------------------------------------------------
// State Bank of India (cbsalerts.sbi@alerts.sbi.bank.in, neftinfo.itps@...)
// ---------------------------------------------------------------------------

const SBI_TRANSFER = /\b(NEFT|IMPS|RTGS|TRANSFER|TRF|SELF|OWN A\/?C|SBICAP|DEPOSIT BY TRANSFER)\b/i;

export function parseSbi(input: ParseInput): ParseResult {
  const parser = 'sbi_v1';
  // English part only: SBI repeats the alert in Hindi after it.
  const text = input.text.replace(/\s+/g, ' ');

  if (/TDS of INR|statement|e-?statement|OTP|one time password|rewardz|KYC|nominee|mobile number|email (id|address)/i.test(text + ' ' + input.subject)) {
    return { status: 'ignored', parser };
  }
  // NEFT confirmation that the beneficiary was credited: same money as the debit alert.
  if (/has been credited to Beneficiary/i.test(text)) return { status: 'ignored', parser };

  // "Your A/C XXXXX808537 has credit for <desc> of Rs 78.75 on 19/12/26."
  const hasCredit =
    /A\/C\s*([X\d]+)\s+has (credit|debit) (?:for|by) (.+?) of (?:Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?) on (\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec(
      text,
    );
  // "Your A/C XXXXX808537 Credited INR 5627.89 on 04/07/26 -Deposit by transfer from X."
  const verb =
    /A\/C\s*([X\d]+)\s+(credited|debited)(?: by| with)? (?:Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?) on (\d{1,2}\/\d{1,2}\/\d{2,4})\s*-?\s*([^.]*)/i.exec(
      text,
    );
  // NEFT emails: "A/c Debited: XX8537 Date: 15/10/2026 ... Amount Remitted: INR 25,000.00"
  const neftDebit = /A\/c Debited:\s*([X\d]+).*?Date:\s*(\d{1,2}\/\d{1,2}\/\d{4}).*?Amount Remitted:\s*INR\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text);
  const neftCredit = /Credited to Your A\/c:\s*([X\d]+)\s*Amount:\s*INR\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text);

  let last4: string | null = null;
  let amount: number | null = null;
  let date: string | null = null;
  let direction: 'debit' | 'credit' | null = null;
  let description = '';

  if (hasCredit) {
    last4 = last4Of(hasCredit[1]);
    direction = hasCredit[2]!.toLowerCase() === 'debit' ? 'debit' : 'credit';
    description = hasCredit[3]!;
    amount = parseAmount(hasCredit[4]!);
    date = parseDayFirstDate(hasCredit[5]!);
  } else if (verb) {
    last4 = last4Of(verb[1]);
    direction = verb[2]!.toLowerCase().startsWith('debit') ? 'debit' : 'credit';
    amount = parseAmount(verb[3]!);
    date = parseDayFirstDate(verb[4]!);
    description = verb[5]!.trim();
  } else if (neftDebit) {
    last4 = last4Of(neftDebit[1]);
    direction = 'debit';
    date = parseDayFirstDate(neftDebit[2]!);
    amount = parseAmount(neftDebit[3]!);
    description = 'NEFT transfer';
  } else if (neftCredit) {
    last4 = last4Of(neftCredit[1]);
    direction = 'credit';
    amount = parseAmount(neftCredit[2]!);
    date = parseDayFirstDate(/Date:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text)?.[1] ?? '') ?? receivedDate(input.receivedAt);
    description = 'NEFT received';
  }

  if (!direction || !amount || !date) return { status: 'unmatched' };

  const desc = description.replace(/\s+/g, ' ').trim().slice(0, 200) || (direction === 'debit' ? 'Debit' : 'Credit');
  let kind: SpendKind;
  if (direction === 'credit') kind = 'income';
  else kind = SBI_TRANSFER.test(desc) ? 'other' : 'purchase';

  return {
    status: 'parsed',
    parser,
    alert: {
      accountType: 'savings',
      last4,
      amount,
      currency: 'INR',
      direction,
      kind,
      date,
      merchant: kind === 'purchase' ? cleanMerchant(desc) : null,
      description: desc,
    },
  };
}

// ---------------------------------------------------------------------------
// Shared: Indian bank reference strings (UPI / IMPS / NEFT / NACH ...)
// ---------------------------------------------------------------------------

/**
 * What a reference like "UPI/P2M/536118797160/TRAVEL FOOD SERVICE" means.
 * - UPI P2M (person to merchant), POS, ECOM: a purchase at the named merchant.
 * - A debit that pays a credit card (BillDesk / NBSM / "CREDIT CARD" / a bank
 *   name as payee): transfer, the card side is the payment.
 * - UPI P2A, IMPS, NEFT, RTGS, ATM: other (shown, not counted). A debit to a
 *   person can be rent or a transfer; we don't guess.
 * - Every credit: income, until reconcile pairs it with your own withdrawal or
 *   sees your name as the sender (then transfer).
 */
export function classifyIndianReference(
  info: string,
  direction: 'debit' | 'credit',
): { kind: SpendKind; merchant: string | null } {
  const ref = info.replace(/\s+/g, ' ').trim();
  if (direction === 'credit') return { kind: 'income', merchant: null };
  const parts = ref.split('/').map((p) => p.trim()).filter(Boolean);
  const head = (parts[0] ?? '').toUpperCase();
  const sub = (parts[1] ?? '').toUpperCase();
  const last = parts.length > 1 ? parts[parts.length - 1]! : '';
  if (/CREDIT ?CARD|\bCC\b|BILLDESK|CARD PAYMENT|\bBANK\b/i.test(ref) && head !== 'UPI') {
    return { kind: 'transfer', merchant: null };
  }
  if (head === 'UPI' && sub === 'P2M') return { kind: 'purchase', merchant: cleanMerchant(last) };
  if (head === 'POS' || head === 'ECOM') return { kind: 'purchase', merchant: cleanMerchant(last) };
  return { kind: 'other', merchant: null };
}

// ---------------------------------------------------------------------------
// Axis Bank (alerts@axis.bank.in)
// ---------------------------------------------------------------------------

export function parseAxis(input: ParseInput): ParseResult {
  const parser = 'axis_v1';
  const text = input.text.replace(/\s+/g, ' ');

  let direction: 'debit' | 'credit' | null = null;
  let amountText: string | null = null;
  let account: string | null = null;
  let dateText: string | null = null;
  let info = '';

  // "INR 25000.00 has been credited to A/c no. XX1234 on 18-12-26 at 07:14:30 IST. Reference no. - IMPS/P2A/..."
  const a = /INR\s*([\d,]+(?:\.\d{1,2})?) has been (credited|debited) (?:to|from) A\/c no\.?\s*([X\d]+) on (\d{1,2}-\d{1,2}-\d{2,4})(?:.*?Reference no\.?\s*-?\s*([^\s]+))?/i.exec(text);
  // "your A/c no. XX1234 has been credited with INR 7382.39 on 25-11-2026 at 07:33:27 IST by NEFT/..."
  const b = /A\/c no\.?\s*([X\d]+) has been (credited|debited) with INR\s*([\d,]+(?:\.\d{1,2})?) on (\d{1,2}-\d{1,2}-\d{2,4})(?:.*? by (.+?)(?:\s\.|\.\s|$))?/i.exec(text);
  // Label layout: "Amount Debited: INR 152.15 Account Number: XX1234 Date & Time: 11-01-26, 20:42:00 IST Transaction Info: UPI/P2M/..."
  const c = /Amount (Debited|Credited):\s*INR\s*([\d,]+(?:\.\d{1,2})?)\s*Account Number:\s*([X\d]+)\s*Date (?:&|&amp;|and) Time:\s*(\d{1,2}-\d{1,2}-\d{2,4})[^A-Za-z]*(?:IST)?\s*(?:Transaction Info:\s*(.+?)(?:\s(?:If|Please|Always|Never|Regards|Reach|To|For)\b|$))?/i.exec(text);

  if (a) {
    direction = a[2]!.toLowerCase() === 'debited' ? 'debit' : 'credit';
    amountText = a[1]!;
    account = a[3]!;
    dateText = a[4]!;
    info = a[5] ?? '';
  } else if (b) {
    direction = b[2]!.toLowerCase() === 'debited' ? 'debit' : 'credit';
    account = b[1]!;
    amountText = b[3]!;
    dateText = b[4]!;
    info = (b[5] ?? '').trim();
  } else if (c) {
    direction = c[1]!.toLowerCase() === 'debited' ? 'debit' : 'credit';
    amountText = c[2]!;
    account = c[3]!;
    dateText = c[4]!;
    info = (c[5] ?? '').trim();
  }

  // Credit card. Sentence: "Thank you for using your credit card no. XX1234 for INR 149
  // at SHOP on 21-04-2025 23:17:24 IST." Labels: "Transaction Amount: INR 25345.28
  // Merchant Name: SHOP Axis Bank Credit Card No. XX1234 Date & Time: 31-12-2025, 12:58:58 IST"
  if (!direction) {
    const card =
      /credit card no\.?\s*([X\d]+) for INR\s*([\d,]+(?:\.\d{1,2})?) at (.+?) on (\d{1,2}-\d{1,2}-\d{2,4})/i.exec(text) ??
      null;
    const labels =
      /Transaction Amount:\s*INR\s*([\d,]+(?:\.\d{1,2})?)\s*Merchant Name:\s*(.+?)\s*Axis Bank Credit Card No\.?\s*([X\d]+)\s*Date (?:&|&amp;|and) Time:\s*(\d{1,2}-\d{1,2}-\d{2,4})/i.exec(
        text,
      );
    const cardLast4 = card ? card[1]! : labels?.[3];
    const cardAmount = parseAmount((card ? card[2] : labels?.[1]) ?? '');
    const cardMerchant = cleanMerchant(card ? card[3] : labels?.[2]);
    const cardDate = parseDayFirstDate((card ? card[4] : labels?.[4]) ?? '');
    if (cardAmount && cardDate && (card || labels)) {
      return {
        status: 'parsed',
        parser,
        alert: {
          accountType: 'credit_card',
          last4: last4Of(cardLast4),
          amount: cardAmount,
          currency: 'INR',
          direction: 'debit',
          kind: 'purchase',
          date: cardDate,
          merchant: cardMerchant,
          description: cardMerchant ?? 'Card purchase',
        },
      };
    }
  }

  const amount = amountText ? parseAmount(amountText) : null;
  const date = dateText ? parseDayFirstDate(dateText) : null;
  if (!direction || !amount || !date) return { status: 'unmatched' };

  const { kind, merchant } = classifyIndianReference(info, direction);
  const description = withoutBalance(info || (direction === 'debit' ? 'Debit' : 'Credit')).slice(0, 200);
  return {
    status: 'parsed',
    parser,
    alert: {
      accountType: 'savings',
      last4: last4Of(account),
      amount,
      currency: 'INR',
      direction,
      kind,
      date,
      merchant,
      description,
    },
  };
}

// ---------------------------------------------------------------------------
// HDFC Bank (alerts@hdfcbank.bank.in, alerts@hdfcbank.net)
// ---------------------------------------------------------------------------

export function parseHdfc(input: ParseInput): ParseResult {
  const parser = 'hdfc_v1';
  const text = input.text.replace(/\s+/g, ' ');

  // New layout: "Amount received: INR 50783.30 Account: XX1234 Date: 05-SEP-2026 Reference Details: NEFT Cr-..."
  const fresh = /Amount received:\s*INR\s*([\d,]+(?:\.\d{1,2})?)\s*Account:\s*([X\d]+)\s*Date:\s*(\d{1,2}-[A-Za-z]{3}-\d{2,4})(?:\s*Reference Details:\s*(.+?)(?:\s(?:If|Please|Regards|Warm|Thank)\b|$))?/i.exec(text);
  // Old layout: "The amount credited/received is INR 28938.00 in your account XX1234 on 07-APR-2025 on account of NEFT Cr-..."
  const old = /amount credited\/received is INR\s*([\d,]+(?:\.\d{1,2})?) in your account ([X\d]+) on (\d{1,2}-[A-Za-z]{3}-\d{2,4})(?: on account of (.+?)(?:\.\s|$))?/i.exec(text);
  const m = fresh ?? old;
  if (!m) return { status: 'unmatched' };
  const amount = parseAmount(m[1]!);
  const date = parseDayMonthNameDate(m[3]!);
  if (!amount || !date) return { status: 'unmatched' };
  const info = (m[4] ?? '').trim();
  return {
    status: 'parsed',
    parser,
    alert: {
      accountType: 'savings',
      last4: last4Of(m[2]),
      amount,
      currency: 'INR',
      direction: 'credit',
      kind: 'income',
      date,
      merchant: null,
      description: withoutBalance(info || 'Deposit').slice(0, 200),
    },
  };
}

/** Parser keys, as stored in institutions.gmail_parser. Bump the version for a new email format. */
const PARSERS: Record<string, (input: ParseInput) => ParseResult> = {
  rbc_v1: parseRbc,
  mbna_v1: parseMbna,
  sbi_v1: parseSbi,
  axis_v1: parseAxis,
  hdfc_v1: parseHdfc,
};

export const PARSER_KEYS: readonly string[] = Object.keys(PARSERS);

export function hasParser(key: string | null | undefined): boolean {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(PARSERS, key);
}

/** Generic: statements and OTP mail are never transactions, for any bank. */
const GENERIC_IGNORED = /\b(statement|e-?statement|otp|one time password|newsletter|offer)\b/i;

/**
 * Bump when a parser learns a new layout. Emails left in the review list by an
 * older revision are fetched and parsed again on the next sync.
 */
export const PARSE_REVISION = 3;

/** Case-insensitive substring match of a subject against ignore phrases. */
export function subjectMatches(subject: string, phrases: readonly string[]): boolean {
  const s = subject.toLowerCase();
  return phrases.some((p) => {
    const t = p.trim().toLowerCase();
    return t.length > 0 && s.includes(t);
  });
}

/**
 * Parse with the bank's parser (by key). Anything still unmatched is checked
 * against the bank's ignore phrases (institutions.gmail_ignore_subjects) and
 * the generic list (statements, OTP) before it goes to the review list.
 */
export function parseAlert(
  parserKey: string | null,
  input: ParseInput,
  ignoreSubjects: readonly string[] = [],
): ParseResult {
  const parse = hasParser(parserKey) ? PARSERS[parserKey!] : undefined;
  if (parse) {
    const result = parse(input);
    if (result.status !== 'unmatched') return result;
  }
  if (subjectMatches(input.subject, ignoreSubjects)) return { status: 'ignored', parser: 'bank_rule' };
  if (GENERIC_IGNORED.test(input.subject)) return { status: 'ignored', parser: 'generic' };
  return { status: 'unmatched' };
}

/**
 * Review-list grouping key: the subject with numbers, amounts and masked
 * account numbers replaced by '#', so "INR 152.15 was debited from A/c XX1234"
 * and "INR 90.00 was debited from A/c XX1234" fall in one group.
 */
export function subjectKey(subject: string): string {
  return subject
    .toLowerCase()
    .replace(/[x*]*\d[\d,.:/-]*/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** Words that mark bank mail that is not a transaction (review-list suggestion only). */
const NON_TRANSACTION_HINT =
  /\b(otp|kyc|ckyc|maintenance|charges|fee|dispatched|delivered|pin|login|password|registered|status|whatsapp|apple pay|google pay|update|validate|verify|statement|offer|reward|welcome|limit|activated|blocked)\b/i;

export function suggestReviewAction(subject: string): 'ignore' | 'check' {
  return NON_TRANSACTION_HINT.test(subject) ? 'ignore' : 'check';
}
