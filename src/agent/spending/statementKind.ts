/**
 * What a statement line is: spending, a refund, a card payment, income, or
 * money movement. Rules use general banking words only, never one bank's or
 * one card's wording. reconcile.ts later links both halves of card payments
 * and own-account transfers, which corrects lines these words can't settle.
 */
import { normalizeMerchantKey } from './categories.js';
import type { SpendKind } from './plaidSync.js';

export type StatementAccountType = 'credit_card' | 'checking' | 'savings';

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

/** Money back into a bank account: a reversed or refunded debit, or a fee given back. */
const MONEY_BACK =
  /\b(REVERSAL|REVERSED|REFUND(ED)?|REBATE|CHARGEBACK|REMBOURSEMENT|RETURNED (ITEM|PAYMENT|PURCHASE)|AUTH\w*\b.*\bEXPIRED)\b/i;
/** A government refund is money in, not a returned purchase. */
const TAX = /\b(TAX|GST|HST|IMPOT)\b/i;

/**
 * `boughtFrom`: normalized names of merchants with purchases on this account.
 * A card credit such as "EXAMPLE TELECOM BILL PAYMENT" is a refund, not a
 * card payment, when the card was charged by that same name.
 */
export function statementSpendKind(
  accountType: StatementAccountType,
  row: KindInput,
  boughtFrom: ReadonlySet<string> = new Set(),
): SpendKind {
  if (row.amount === 0) return 'other';
  const text = row.description;
  if (accountType === 'credit_card') {
    if (row.direction === 'debit') return 'purchase';
    if (!CARD_PAYMENT.test(text)) return 'refund';
    const key = normalizeMerchantKey(text);
    const namesMerchant = key.split(' ').some((w) => !PAYMENT_WORDS.has(w));
    return namesMerchant && boughtFrom.has(key) ? 'refund' : 'payment';
  }
  const transfer = TRANSFER_LIKE.test(text) && !(DEBIT_PURCHASE.test(text) && !/TRANSFER/i.test(text));
  if (transfer) return 'other';
  if (row.direction === 'debit') return 'purchase';
  return (MONEY_BACK.test(text) && !TAX.test(text)) || DEBIT_PURCHASE.test(text) ? 'refund' : 'income';
}
