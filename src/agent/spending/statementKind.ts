/**
 * What a statement line is: spending, a refund, a card payment, income, or
 * money movement. Rules use general banking words only, never one bank's or
 * one card's wording. reconcile.ts later links both halves of card payments
 * and own-account transfers by amount and date, which corrects lines these
 * words can't settle (other languages, other banks), and the user can correct
 * the rest once per payee (payees.ts).
 */
import { normalizeMerchantKey } from './categories.js';
import { TREATMENTS, treatmentOf, type Treatment } from './accountKinds.js';
import { BUILT_IN_HINTS, namesOwnInvesting, type OwnMoneyHints } from './ownMoney.js';
import { isGenericPayee } from './payeeName.js';
import { isPersonTransfer } from './personTransfer.js';
import type { SpendKind } from './plaidSync.js';

/** A kind from account_kinds ('checking', 'line_of_credit', ...). */
export type StatementAccountType = string;

export type KindInput = { description: string; amount: number; direction: 'debit' | 'credit' };

const TRANSFER_LIKE =
  /\b(TRANSFER|E-?TRANSFER|INTERAC|PAYMENT\s*-?\s*THANK|THANK YOU|PAIEMENT|CREDIT CARD|CC PAYMENT|NEFT|IMPS|RTGS|SELF|OWN A\/?C)\b/i;
/** A debit card purchase is spending even when the line says INTERAC. */
const DEBIT_PURCHASE = /\bPURCHASES?\b|\bACHAT\b/i;

const CARD_PAYMENT = /PAYMENT|PAIEMENT|THANK YOU|\b(PYMT|PMT|AUTO-?PAY)\b/i;
/** Words that say "payment" without naming a merchant. */
const PAYMENT_WORDS = new Set([
  'PAYMENT', 'PAYMENTS', 'PAIEMENT', 'PYMT', 'PMT', 'THANK', 'THANKS', 'YOU', 'MERCI', 'RECEIVED', 'RECU', 'AUTOMATIC', 'AUTOPAY',
  'ONLINE', 'WEB', 'MOBILE', 'INTERNET', 'BANKING', 'PRE', 'PREAUTHORIZED', 'AUTHORIZED', 'CREDIT', 'CARD', 'BALANCE', 'FROM', 'BY', 'FOR', 'YOUR',
]);

/**
 * Money back into a bank account: a reversed or refunded debit, a fee given
 * back, a paid insurance claim, an expense paid back, or a bank's correction.
 */
const MONEY_BACK =
  /\b(REVERSAL|REVERSED|REFUND(ED)?|REBATE|CHARGEBACK|REMBOURSEMENT|RETURN(ED)?|CLAIMS?|REIMBURSE\w*|CASH ?BACK|ADJUSTMENT|AUTH\w*\b.*\bEXPIRED)\b/i;
/** Card lines that move a debt or undo a payment: nothing was bought. */
const CARD_NOT_BOUGHT = /\bBALANCE TRANSFER\b(?!.*\bFEE\b)|\b(RETURNED|REVERSED|DISHONOU?RED|NSF)\b.*\bPAYMENT\b(?!.*\bFEE\b)|\bPAYMENT\b.*\b(RETURNED|REVERSED|REVERSAL|DISHONOU?RED)\b(?!.*\bFEE\b)/i;
/** Money from a government is income, also when it is called a refund or a rebate: nothing was returned. */
const GOVERNMENT =
  /\b(TAX|TAXES|GST|HST|QST|PST|IMPOTS?|GOVERNMENT|GOVT|GOUV\w*|FEDERAL|PROVINCIAL|PROVINCE|TREASURY|CRA|IRS|STIMULUS)\b|(CARBON|CLIMATE)[\s-]*(ACTION[\s-]*)?(TAX[\s-]*)?(REBATE|INCENTIVE|PAYMENT)/i;
/** Money put in by hand: nothing says where it came from. */
const HAND_DEPOSIT =
  /\b(CASH|CHEQUES?|CHECKS?|CHQS?|ATM|ABM|CDM|COUNTER|BRANCH|TELLER|MOBILE)\b.*\bDEP(OSITS?)?\b|\bDEP(OSITS?)?\b.*\b(CASH|CHEQUES?|CHECKS?|CHQS?|ATM|ABM|CDM|COUNTER|BRANCH|TELLER)\b/i;
/** The user's own savings coming back or going in: a sweep, a term deposit, a fund sold. */
const OWN_SAVINGS =
  /\b(AUTO|REVERSE|REV)[\s-]*SWEEP|\bSWEEP[\s-]*(IN|OUT|TRF|TFR|TRANSFER|CREDIT|CR|DEBIT|DR|DEPOSIT|FROM|TO|FD)\b|\b(FIXED|TERM|RECURRING|FLEXI) DEP(OSITS?)?\b|\bFD[\s-]*(NO|A\/?C|CLOS\w*|MAT\w*|PROC\w*|PREM\w*|CR|DR|BOOK\w*|\d)|\b(MF|FUNDS?|UNITS?)\b.*\bREDE\w*|\bREDE(MPTIONS?|EMED)\b(?!.*\b(POINTS?|REWARDS?|COUPONS?|CASH ?BACK)\b)/i;
const SAVED_REWARDS = /\b(POINTS?|REWARDS?|COUPONS?|CASH ?BACK)\b/i;
/** Rails and words of a transfer, whoever it is from. */
const TRANSFER_RAIL = /\b(TRANSFERS?|TFR|TRF|XFER|WIRE|NEFT|IMPS|RTGS|UPI|REMITTANCES?)\b/i;
/** The sender is a business, so the money may be pay or a sale. */
const BUSINESS =
  /\b(LTD|LIMITED|PVT|INC|LLC|LLP|CORP|CORPORATION|COMPANY|CO|GMBH|PLC|SOLUTIONS|SERVICES|TECHNOLOG\w*|SYSTEMS|SOFTWARE|CONSULT\w*|GROUP|ENTERPRISES?|INDUSTRIES|FOUNDATION|UNIVERSITY|INSURANCE|EMPLOYER)\b/i;

/**
 * `boughtFrom`: normalized names of merchants with purchases on this account.
 * A card credit such as "EXAMPLE TELECOM BILL PAYMENT" is a refund, not a
 * card payment, when the card was charged by that same name.
 */
/** Money in that is earned, even when the line also names a plan or a fund. */
const PAID_OUT = /\b(PENSION|ANNUITY|BENEFITS?|PAYROLL|PAYCHE(QUE|CK)|SALARY|SALAIRE|WAGES|SAL[\s-]+(CREDIT|CR|FOR)|DIVIDENDS?)\b/i;
/** Money taken from a credit line into another account, not paid to anyone. */
const DRAWN = /\b(TRANSFER|TFR|TRF|XFER|VIREMENT|ADVANCE|WITHDRAWAL|RETRAIT)\b/i;
const FEE = /\b(FEES?|FRAIS)\b/i;
const INTEREST = /\b(INTEREST|INTERET|INT[\s.]*(PD|PAID|CR|CREDIT))\b/i;
const CHARGED = /\b(INTEREST|INTERET|FEE|FRAIS|CHARGE)\b/i;

/** A deposit that gives back money already spent, so it lowers spending instead of adding income. */
export function isMoneyBack(text: string): boolean {
  if (GOVERNMENT.test(text) || PAID_OUT.test(text)) return false;
  // A fee on a credit line is a fee given back.
  return MONEY_BACK.test(text) || DEBIT_PURCHASE.test(text) || (FEE.test(text) && !TRANSFER_RAIL.test(text));
}

/** Money in that its own text calls a transfer, from a person or from nobody named. A business may be paying the user. */
export function isTransferIn(text: string): boolean {
  return TRANSFER_RAIL.test(text) || isPersonTransfer(text) ? !BUSINESS.test(text) && !isEarned(text) : false;
}

/** The text itself says it was earned: pay, a benefit, interest, a government payment. */
function isEarned(text: string): boolean {
  return !isPersonTransfer(text) && (PAID_OUT.test(text) || GOVERNMENT.test(text) || INTEREST.test(text));
}

/**
 * What an unpaired credit on a bank account is, from the bank's text alone.
 * 'other' is not counted: a transfer, or a deposit that doesn't say what it is
 * (countsAs.ts tells the two apart, and asks about the second).
 */
export function creditKind(text: string): 'income' | 'refund' | 'other' {
  if (isEarned(text)) return 'income';
  if (isPersonTransfer(text)) return 'other';
  if (isMoneyBack(text)) return 'refund';
  return TRANSFER_RAIL.test(text) || HAND_DEPOSIT.test(text) || isGenericPayee(text) ? 'other' : 'income';
}

/** A bank line that puts money into, or takes it out of, the user's own investments (ownMoney.ts). */
export function movesOwnMoney(text: string, direction: 'debit' | 'credit', hints: OwnMoneyHints): boolean {
  if (DEBIT_PURCHASE.test(text)) return false;
  if (CHARGED.test(text) || (direction === 'credit' && (PAID_OUT.test(text) || INTEREST.test(text)))) return false;
  if (OWN_SAVINGS.test(text) && !SAVED_REWARDS.test(text)) return true;
  return namesOwnInvesting(text, hints);
}

/** Money out over a bank rail: neither a person paid by e-transfer nor a bill, a card purchase or a fee. */
export function movesBetweenAccounts(text: string): boolean {
  return /^\W*(NEFT|RTGS|IMPS|WIRE|OWN A\/?C)\b|\b(NEFT|RTGS|WIRE)[\s-]*(DR|DEBIT|TRANSFER|TFR|TRF)\b/i.test(text) && !isPersonTransfer(text) && !DEBIT_PURCHASE.test(text) && !FEE.test(text) && !/CHARGE|CHGS?|CHRG/i.test(text);
}

/**
 * `account` is a kind or a treatment (accountKinds.ts); pass the treatment
 * when the kinds were loaded from the table.
 * `ownMoney`: the words and broker names that mark money moved to or from
 * the user's own investments on a bank account (ownMoney.ts).
 */
export function statementSpendKind(
  account: StatementAccountType | Treatment,
  row: KindInput,
  boughtFrom: ReadonlySet<string> = new Set(),
  ownMoney: OwnMoneyHints = BUILT_IN_HINTS,
): SpendKind {
  if (row.amount === 0) return 'other';
  const text = row.description;
  const treatment: Treatment = TREATMENTS.includes(account as Treatment) ? (account as Treatment) : treatmentOf(account);
  // A loan's own statement, an investment account, or something that is not a
  // statement: nothing on it is spending or income.
  if (treatment === 'loan' || treatment === 'investment' || treatment === 'none') return 'other';
  if (treatment === 'credit_line') {
    if (row.direction === 'credit') return MONEY_BACK.test(text) && !/PAYMENT|PAIEMENT/i.test(text) ? 'refund' : 'payment';
    if (CHARGED.test(text)) return 'purchase';
    return DRAWN.test(text) ? 'other' : 'purchase';
  }
  if (treatment === 'card') {
    if (row.direction === 'debit') return CARD_NOT_BOUGHT.test(text) ? 'other' : 'purchase';
    if (!CARD_PAYMENT.test(text)) return 'refund';
    const key = normalizeMerchantKey(text);
    const namesMerchant = key.split(' ').some((w) => !PAYMENT_WORDS.has(w));
    return namesMerchant && boughtFrom.has(key) ? 'refund' : 'payment';
  }
  const transfer = TRANSFER_LIKE.test(text) && !(DEBIT_PURCHASE.test(text) && !/TRANSFER/i.test(text));
  // The fee a bank takes for a transfer or a wire is spending; the money moved is not.
  if (transfer && !(row.direction === 'debit' && FEE.test(text)) && !(row.direction === 'credit' && isEarned(text))) return 'other';
  if (movesOwnMoney(text, row.direction, ownMoney)) return 'other';
  if (row.direction === 'debit') return 'purchase';
  return creditKind(text);
}
