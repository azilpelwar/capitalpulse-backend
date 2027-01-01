/**
 * Payments that repeat and that nothing says the purpose of: rent sent to a
 * person, a lease that prints only a company's code. The bank's text can't
 * tell, so the page asks once. The answer is a category for the payee
 * (PUT /spending/transactions, applyTo 'all'), so it covers past and later
 * payments, and the payee is not asked about again. No payee is known here.
 */
import { isGenericPayee } from './payeeName.js';
import { detectRecurring, type Cadence } from './recurring.js';
import { toCategoryKey, type SpendData } from './rows.js';

/** Categories that say how it was paid, or nothing, rather than what for. */
const SAYS_NOTHING = new Set(['other', 'people']);
/** One that stopped this long ago is not worth a question. */
const ASK_DAYS = 400;

export type UnnamedPayment = {
  /** The newest payment: what an answer is sent for. */
  transactionId: string;
  merchantKey: string;
  merchant: string;
  cadence: Cadence;
  typicalAmount: number;
  currency: string;
  /** All payments of the series, and what they came to. */
  count: number;
  total: number;
  firstDate: string;
  lastDate: string;
  cardLabel: string;
  /** The category it is in until then. */
  category: string;
};

/** Pure. Largest first. */
export function unnamedPayments(data: SpendData, today: string): UnnamedPayment[] {
  const customKeys = new Set(data.customCategories.map((c) => c.key));
  const rows = data.rows.filter(
    (r) => r.kind === 'purchase' && !r.isDuplicate && r.categorySource !== 'user' && SAYS_NOTHING.has(toCategoryKey(r.category, customKeys)) && !isGenericPayee(r.merchant),
  );
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - ASK_DAYS * 86_400_000).toISOString().slice(0, 10);
  return detectRecurring({ rows, accounts: data.accounts, customCategories: data.customCategories }, today)
    .filter((s) => s.lastCharge.date >= since)
    .map((s) => ({
      transactionId: s.lastCharge.id,
      merchantKey: s.merchantKey,
      merchant: s.merchant,
      cadence: s.cadence,
      typicalAmount: s.typicalAmount,
      currency: s.currency,
      count: s.chargeCount,
      total: Math.round(s.charges.reduce((sum, c) => sum + c.amount, 0) * 100) / 100,
      firstDate: s.firstChargeDate,
      lastDate: s.lastCharge.date,
      cardLabel: s.cardLabel,
      category: s.category,
    }))
    .sort((a, b) => b.total - a.total || a.merchantKey.localeCompare(b.merchantKey));
}
