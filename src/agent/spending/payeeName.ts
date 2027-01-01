/**
 * A readable name for a bank line that is written as a payment reference:
 * "ACH-DR-BD-EXAMPLE POWER LTD" -> "EXAMPLE POWER LTD",
 * "NEFT Cr-ABCD0000001-EXAMPLE BROKING LTD-..." -> "EXAMPLE BROKING LTD".
 *
 * Rules are about the shape of the text (a payment rail, then parts split by
 * "/" or "-"), never about one bank or payee. The full text stays in
 * `description`. Also says when a name identifies nobody ("NEFT transfer"),
 * because an answer about such a line can only be about that one line.
 */
import { letterWords } from './categories.js';

/** Rails and the short codes banks put around them. */
const RAIL = /^(NEFT|IMPS|RTGS|ACH|NACH|ECS|UPI|NBSM|CMS)\b/i;
/** Words about how money moves, not about who got it: a line of only these names nobody. */
const RAIL_WORDS = new Set(
  'NEFT IMPS RTGS ACH NACH ECS UPI NBSM CMS CR DR BD MB IB INB OUT IN TO BY FROM TRF TFR XFR XFER AC GL TRANSFER RECEIVED SENT DEBIT CREDIT DEBITED CREDITED DEPOSIT WITHDRAWAL PAYMENT PMT ONLINE BANKING MOBILE BANK ACCOUNT ACCT FUNDS NO NAME OF THE CASH ATM SELF REF UNKNOWN WIRE WIRED EFT PAD PAP ABM POS TXN TRANSACTION TRANS REFERENCE CHQ CHEQUE CHECK DRAFT ORDER MONEY REMITTANCE REMIT INTERNATIONAL INTL DOMESTIC INTERNAL EXTERNAL OUTGOING INCOMING OUTWARD INWARD PREAUTHORIZED PREAUTHORISED PRE AUTHORIZED AUTHORISED AUTOMATIC AUTO STANDING INSTRUCTION SCHEDULED RECURRING ELECTRONIC DIRECT INTERNET WEB BRANCH TELLER SAVINGS CHEQUING CHECKING BILL PAY PAID PYMT PMNT AND ON VIA ID NUMBER NUM CONFIRMATION MISC MISCELLANEOUS OTHER MEMO'.split(
    ' ',
  ),
);
/** What a bank's email adds after the reference. */
const BALANCE_TAIL = /[\s,.;-]*\b(?:available|avl|avbl|closing|current)\.? bal(?:ance)?\b.*$/i;

/** Bank text without the balance sentence that some alerts run into it. */
export function withoutBalance(text: string): string {
  const cut = text.replace(BALANCE_TAIL, '').trim();
  return cut || text.trim();
}

/** Automatic debit set up by a biller or a fund: money paid to somebody, not a transfer the user typed in. */
export function isAutomaticDebit(text: string): boolean {
  return /^(ACH|NACH|ECS)\b/i.test(text.trim()) && !/\b(TRANSFER|SELF|OWN A\/?C)\b/i.test(text) && railPayee(text, 'debit').named;
}

/** The payee inside a payment reference. `named` is false when it holds none. */
export function railPayee(text: string, direction: 'debit' | 'credit'): { name: string; named: boolean } {
  const clean = withoutBalance(text);
  const rail = RAIL.exec(clean)?.[1]?.toUpperCase();
  if (!rail || !/[-/:|]/.test(clean)) return { name: clean, named: !isGenericPayee(clean) };
  for (const part of clean.split(/\s*[/:|]\s*|\s*-\s*/)) {
    const words = part.split(/\s+/).filter((w) => /^\p{L}[\p{L}.&'()]*$/u.test(w));
    if (!isGenericPayee(words.join(' ')) && words.some((w) => w.length >= 3 && !RAIL_WORDS.has(w.toUpperCase()))) {
      return { name: words.join(' ').slice(0, 200), named: true };
    }
  }
  return { name: `${rail} ${direction === 'debit' ? 'transfer' : 'received'}`, named: false };
}

/** Ordinary words too: on their own they can be a shop's name ("The Order", "Direct Auto"). */
const ORDINARY = new Set(
  'THE OF AND ON IN TO BY FROM VIA NO ORDER DIRECT AUTO WEB BRANCH OTHER BILL PAY PAID STANDING INTERNAL EXTERNAL DOMESTIC INTERNATIONAL INSTRUCTION SCHEDULED ELECTRONIC PRE MEMO OUT'.split(' '),
);

/** The words of a name that are not about moving money. */
export function withoutRailWords(name: string): string {
  return letterWords(name).filter((w) => !RAIL_WORDS.has(w)).join(' ');
}

/** True when every word is about moving money, so the name could be anybody. */
export function isGenericPayee(name: string): boolean {
  const words = letterWords(name).filter((w) => w.length >= 2);
  return words.every((w) => RAIL_WORDS.has(w)) && (words.length === 0 || words.some((w) => !ORDINARY.has(w)));
}
