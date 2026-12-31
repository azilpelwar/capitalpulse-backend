/**
 * Spending in another currency, converted at the rate of its own day.
 *
 * Totals are in one currency (summary.ts, primaryCurrency). A row in another
 * currency is converted with `fx_rates` and the rules every other figure in
 * the app uses (tools/shared/fx.ts): the newest rate at most 5 days before the
 * row's date. With no such rate the row is left as it is, and the builders
 * report it apart (`otherCurrencies`). It is never added at a guessed rate.
 */
import { fxRateSql } from '../tools/shared/fx.js';
import type { SpendingDb } from './db.js';

export type Convertible = {
  date: string;
  /** Signed, in `currency` after conversion. */
  amount: number;
  /** Currency of `amount`; absent when it is the account's own. */
  currency?: string;
  /** What the bank recorded, when `amount` was converted. */
  original?: { amount: number; currency: string };
};

export async function convertRows<T extends Convertible>(
  db: SpendingDb,
  rows: readonly T[],
  currencyOf: (row: T) => string,
  target: string,
): Promise<T[]> {
  const pairs = new Map<string, { currency: string; date: string }>();
  for (const r of rows) {
    const currency = currencyOf(r).toUpperCase();
    if (/^[A-Z]{3}$/.test(currency) && currency !== target) pairs.set(`${currency}|${r.date}`, { currency, date: r.date });
  }
  if (pairs.size === 0) return [...rows];
  const list = [...pairs.values()];
  const result = await db.query(
    `SELECT p.currency, p.date, ${fxRateSql('p.currency', '$3::text', 'p.date')}::float8 AS rate
       FROM unnest($1::text[], $2::text[]) AS p(currency, date)`,
    [list.map((p) => p.currency), list.map((p) => p.date), target],
  );
  const rates = new Map<string, number>();
  for (const r of result.rows as Array<{ currency: string; date: string; rate: number | null }>) {
    if (r.rate !== null && Number(r.rate) > 0) rates.set(`${r.currency}|${r.date}`, Number(r.rate));
  }
  return rows.map((r) => {
    const currency = currencyOf(r).toUpperCase();
    const rate = rates.get(`${currency}|${r.date}`);
    if (rate === undefined) return r;
    // Rounded per row, so a list of rows always adds up to its total.
    return { ...r, amount: Math.round(r.amount * rate * 100) / 100, currency: target, original: { amount: r.amount, currency } };
  });
}
