/**
 * Read-time merchant grouping for the Spending aggregates.
 *
 * A bank writes the same merchant in several ways: a web charge ("EXAMPLE.CA"),
 * a shop with its number ("EXAMPLE STORE #1234"), a branch code
 * ("EXAMPLE CA0009") or a trailing province. `GET /spending/period`
 * (`byMerchant`, `transactions[].merchantKey`) and the recurring detector
 * group on the key built here so those read as one merchant.
 *
 * This is only a grouping key. Stored data is not touched: category picks and
 * keyword rules stay keyed on `normalizeMerchantKey` (categories.ts), which is
 * unchanged, and recurring series ids stay derived from that older key (see
 * recurring.ts).
 *
 * Rules are about the shape of the text. No merchant is named.
 */
import { normalizeMerchantKey, PROCESSOR_PREFIX } from './categories.js';

/** Web address endings stripped from "NAME.CA", "NAME.COM/BILL", "NAME.CO.UK". */
const TLD = '(?:COM|CA|NET|ORG|CO|IO|IN|US|UK|AU|EU|DE|FR|AI|APP|ME|TV|SHOP|STORE|INFO|BIZ)';
const DOMAIN = new RegExp(`\\b([A-Z][A-Z0-9-]+)(?:\\.${TLD})+\\b(?:/\\S*)?`, 'giu');

/** Words that only label the number after them: "STORE #1234", "UNIT 12". */
const NUMBER_LABELS = new Set([
  'STORE', 'STR', 'SHOP', 'BRANCH', 'LOCATION', 'LOC', 'UNIT', 'NO', 'OUTLET', 'SUPERCENTRE', 'SUPERCENTER',
]);

/** Canadian provinces and territories, US states, and trailing country codes. */
const REGION_CODES = new Set(
  (
    'AB BC MB NB NL NS NT NU ON PE QC SK YT ' +
    'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR ' +
    'PA RI SC SD TN TX UT VT VA WA WV WI WY US USA CAN'
  ).split(' '),
);

const hasDigit = (t: string) => /\d/.test(t);
const isStoreNumber = (t: string) => /^#?\d+[A-Z]?$/iu.test(t) || /^#\w*\d/u.test(t);

export type MerchantGroup = {
  /** Grouping key: upper case letters and single spaces. */
  key: string;
  /** The description without store numbers, web endings and such, in its own case. */
  display: string;
};

/** Key before grouping was widened; category picks and series ids are built on it. */
export function legacyMerchantKey(merchant: string): string {
  return normalizeMerchantKey(merchant) || merchant.trim().toUpperCase().slice(0, 100) || 'UNKNOWN';
}

export function merchantGroup(merchant: string | null | undefined): MerchantGroup {
  const raw = typeof merchant === 'string' ? merchant.slice(0, 300) : '';
  let s = raw.replace(PROCESSOR_PREFIX, '');
  s = s.replace(/\bhttps?:\/\//giu, '').replace(/\bwww\./giu, '');
  s = s.replace(DOMAIN, '$1');

  // "NAME   CITY   ON": columns separated by runs of spaces, ending in a
  // region code, are a location. Without the columns only the code goes.
  const columns = s.split(/\s{2,}|\t+/u).map((c) => c.trim()).filter(Boolean);
  if (columns.length >= 2 && REGION_CODES.has(columns[columns.length - 1] as string)) {
    columns.pop();
    if (columns.length >= 2) columns.pop();
    s = columns.join(' ');
  }

  const tokens = s.split(/[\s*,;:|/\\]+/u).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i] as string;
    const next = tokens[i + 1];
    if (kept.length > 0 && NUMBER_LABELS.has(t.toUpperCase()) && next !== undefined && isStoreNumber(next)) {
      i += 1;
      continue;
    }
    // Store, branch and reference codes. A first word with a digit is part of the name.
    if (kept.length > 0 && (hasDigit(t) || t.startsWith('#'))) continue;
    kept.push(t);
  }
  // Trailing province, state or country code (as the bank writes it, in capitals).
  for (let n = 0; n < 2 && kept.length >= 3 && REGION_CODES.has(kept[kept.length - 1] as string); n += 1) kept.pop();

  const display = kept.join(' ').replace(/^[\s#.,-]+|[\s#.,-]+$/gu, '');
  const letters = display.toUpperCase().replace(/[^A-Z]+/g, ' ').split(' ').filter(Boolean);
  const longer = letters.filter((t) => t.length > 1);
  const key = (longer.length > 0 ? longer : letters).join(' ').slice(0, 100).trim();
  if (!key) return { key: legacyMerchantKey(raw), display: raw.trim() };
  return { key, display: display || raw.trim() };
}
