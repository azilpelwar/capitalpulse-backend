/**
 * Currencies as banks write them in alerts, and the currency to assume when
 * an alert only says "$".
 *
 * Codes come from the runtime's ISO 4217 list, so any currency is read. A bare
 * "$" is used by many countries: it takes the bank's own currency, else the
 * one most of the user's accounts are in.
 */
import type { SpendingDb } from './db.js';

const SYMBOLS: Record<string, string> = {
  '₹': 'INR', '€': 'EUR', '£': 'GBP', RS: 'INR',
  US$: 'USD', C$: 'CAD', CA$: 'CAD', A$: 'AUD', AU$: 'AUD', NZ$: 'NZD', S$: 'SGD', SG$: 'SGD', HK$: 'HKD',
};
/** Codes that are also English words in capitals ("TRY 5 NEW FLAVOURS"). */
const ALSO_WORDS = new Set(['ALL', 'TOP', 'TRY', 'CUP', 'PEN', 'GEL', 'MOP', 'SOS']);
const CODES = new Set(Intl.supportedValuesOf('currency').filter((c) => !ALSO_WORDS.has(c)));

/** Regex source for a currency written before an amount. Check it with currencyOf. */
export const CURRENCY_TOKEN = String.raw`(?<![A-Za-z])[A-Z]{1,2}\$|\$|₹|€|£|Rs\.?|INR|CAD|USD|(?<![A-Za-z])[A-Z]{3}`;

/** The ISO code of a token; null for a bare "$"; undefined when it is not a currency. */
export function currencyOf(token: string): string | null | undefined {
  const t = token.trim().toUpperCase().replace(/\.$/, '');
  if (t === '$') return null;
  return SYMBOLS[t] ?? (CODES.has(t) ? t : undefined);
}

/** Used only when nothing else says: no accounts, no holdings. */
export const LAST_RESORT_CURRENCY = 'CAD';

/** The currency most of the user's accounts are in, else most of their holdings. */
export async function homeCurrency(db: SpendingDb, userId: string): Promise<string> {
  for (const sql of [
    // Phone captures are left out: theirs may itself be an assumption.
    `SELECT upper(currency) AS currency FROM bank_accounts
      WHERE user_id = $1 AND is_active AND source <> 'shortcut' AND currency IS NOT NULL
      GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`,
    `SELECT upper(currency) AS currency FROM holdings
      WHERE user_id = $1 AND shares > 0 AND currency IS NOT NULL
      GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`,
  ]) {
    const found = ((await db.query(sql, [userId])).rows[0] as { currency?: unknown } | undefined)?.currency;
    if (typeof found === 'string' && /^[A-Z]{3}$/.test(found)) return found;
  }
  return LAST_RESORT_CURRENCY;
}
