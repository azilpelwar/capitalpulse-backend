/**
 * Money moved to or from the user's own investments is not spending or
 * income: a contribution to a brokerage, a registered plan or a fund, and a
 * withdrawal from one. A bank statement names these in two ways: with a word
 * for investing ("INVESTMENT", "TFSA", "MUTUAL FUND") or with the name of a
 * broker, often cut short ("EXAMPLE BROKE" for Example Brokers).
 *
 * Both lists are data. The words are the keywords of the investment kinds in
 * `account_kinds`. The names are every broker in `institutions` (the list Add
 * connection shows, so a supported broker is always a known one) plus the
 * brokers this user holds investments with, whatever they are: a broker linked
 * through Plaid is known from then on without being on any list. The user can
 * still count a payee as spending (payees.ts).
 */
import { BUILT_IN_KINDS, type AccountKind } from './accountKinds.js';
import type { SpendingDb } from './db.js';
import { withoutRailWords } from './payeeName.js';

export type OwnMoneyHints = {
  /** Lower-case words or phrases that name investing. */
  investingWords: readonly string[];
  /** Broker names and aliases as written in the institutions list. */
  brokerNames: readonly string[];
  /** Abbreviations of broker names, matched as a whole word only. */
  brokerCodes?: readonly string[];
  /** Every other institution, as written in the list. */
  bankNames?: readonly string[];
};

const compact = (text: string) => text.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
const spaced = (text: string) => ` ${text.toUpperCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/** A name must be this long to be told apart from an ordinary word. */
const MIN_NAME = 5;
/** A bank may cut a name short; this much of it must be there. */
const MIN_SHARE = 0.6;

export function investingWordsOf(kinds: readonly AccountKind[]): string[] {
  const words = kinds.filter((k) => k.treatment === 'investment').flatMap((k) => k.keywords);
  // "investment" is in the list; its plural is how statements often print it.
  return [...new Set(words.flatMap((w) => (/s$/i.test(w) ? [w] : [w, `${w}s`])))];
}

export const BUILT_IN_HINTS: OwnMoneyHints = { investingWords: investingWordsOf(BUILT_IN_KINDS), brokerNames: [] };

/** Three letters or fewer is also somebody's name ("ISA", "IRA"), so the rest of the line must be about moving money. */
const SHORT_WORD = 3;
const MOVES_MONEY = new Set([
  'ACCOUNT', 'ACCT', 'AUTOMATIC', 'BUY', 'CASH', 'CONTR', 'CONTRIB', 'CONTRIBUTION', 'CREDIT', 'DEBIT', 'DEPOSIT', 'FROM', 'FUNDS', 'INTO',
  'MATURED', 'MATURITY', 'MISC', 'MY', 'NON', 'ONLINE', 'PAYMENT', 'PLAN', 'PMT', 'PRE', 'AUTHORIZED', 'PURCHASE', 'REDEEMABLE', 'REDEMPTION',
  'RENEWAL', 'ROLLOVER', 'ROTH', 'SHARES', 'STOCKS', 'TERM', 'TFR', 'THE', 'TO', 'TRADITIONAL', 'TRANSFER', 'TRF', 'WITHDRAWAL', 'XFER', 'YEAR',
]);

function namesInvestingWord(hay: string, word: string): boolean {
  const w = spaced(word);
  if (w.trim() === '' || !hay.includes(w)) return false;
  if (w.trim().length > SHORT_WORD) return true;
  return hay
    .replace(w, ' ')
    .split(' ')
    .every((x) => x === '' || !/^\p{L}{2,}$/u.test(x) || MOVES_MONEY.has(x));
}

/**
 * An alias that abbreviates its broker's name: 4 letters or more, all taken
 * from the name in order from its first letter ("NWBR" for Northwind
 * Brokers). A search word that is not an abbreviation is left out: it may be
 * an ordinary word.
 */
function isShortForm(alias: string, name: string): boolean {
  const [a, n] = [compact(alias), compact(name)];
  if (a.length < 4 || a[0] !== n[0]) return false;
  let i = 0;
  for (const ch of n) if (ch === a[i]) i += 1;
  return i === a.length;
}

/** True when a payee is a bank, so a transfer to it doesn't say who got the money. */
export function isBankName(payee: string, hints: OwnMoneyHints = BUILT_IN_HINTS): boolean {
  if (/\bBANK\b/i.test(payee)) return true;
  const name = withoutRailWords(payee);
  return name !== '' && (hints.bankNames ?? []).some((b) => compact(b) === compact(name));
}

/** True when a statement line names investing or a broker. */
export function namesOwnInvesting(text: string, hints: OwnMoneyHints = BUILT_IN_HINTS): boolean {
  const hay = spaced(text);
  if (hay.trim() === '') return false;
  if (hints.investingWords.some((w) => namesInvestingWord(hay, w))) return true;
  const words = hay.trim().split(' ');
  if (hints.brokerCodes?.some((code) => words.includes(compact(code)))) return true;
  // The text from each word on, without spaces: a name may start at any word.
  const tails = words.map((_, i) => words.slice(i).join(''));
  return hints.brokerNames.some((name) => {
    const n = compact(name);
    if (n.length < MIN_NAME) return false;
    const need = Math.max(MIN_NAME, Math.ceil(n.length * MIN_SHARE));
    return tails.some((tail, i) => {
      let same = 0;
      while (same < n.length && same < tail.length && tail[same] === n[same]) same += 1;
      if (same < need) return false;
      // The whole name, or a cut that ends where a word of the text ends.
      if (same === n.length) return true;
      let end = 0;
      for (const w of words.slice(i)) {
        end += w.length;
        if (end === same) return true;
        if (end > same) return false;
      }
      return false;
    });
  });
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * Names of the brokers this user holds investments with, without the ones
 * that are also their bank: a line naming a bank can be a mortgage or a fee.
 */
async function ownBrokers(db: SpendingDb, userId: string, banks: readonly string[]): Promise<string[]> {
  const r = await db.query(
    `SELECT DISTINCT name FROM (
       SELECT institution_name AS name FROM holdings WHERE user_id = $1 AND shares > 0
       UNION SELECT institution_name FROM plaid_items WHERE user_id = $1 AND 'investments' = ANY(products)
       UNION SELECT broker_name FROM india_demat_accounts WHERE user_id = $1
     ) n
     WHERE name IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM bank_accounts ba
                        WHERE ba.user_id = $1 AND ba.account_type <> 'brokerage_cash' AND lower(ba.bank_name) = lower(n.name))`,
    [userId],
  );
  const bankKeys = banks.map(compact).filter(Boolean);
  return (r.rows as Array<{ name?: unknown }>)
    .flatMap((row) => (typeof row.name === 'string' ? [row.name] : []))
    // "Example Invest - Workplace plans" is named "Example Invest" on a bank line.
    .map((name) => name.split(/\s[-–|]\s|\s\(/)[0]!.trim())
    .filter((name) => {
      const n = compact(name);
      return n !== '' && !bankKeys.some((b) => b === n || (n.length >= MIN_NAME && b.startsWith(n)));
    });
}

/**
 * Hints from the tables; the built-in words when a table can't be read. With
 * a user, their own brokers are known too.
 */
export async function loadOwnMoneyHints(db: SpendingDb, kinds: readonly AccountKind[], userId?: string): Promise<OwnMoneyHints> {
  const brokerNames: string[] = [];
  const brokerCodes: string[] = [];
  const banks: string[] = [];
  try {
    const r = await db.query(`SELECT name, aliases, group_key FROM institutions WHERE enabled = true`);
    for (const row of r.rows as Array<{ name?: unknown; aliases?: unknown; group_key?: unknown }>) {
      const name = typeof row.name === 'string' ? row.name : '';
      const names = [...(name ? [name] : []), ...strings(row.aliases)];
      if (row.group_key !== 'brokers') {
        banks.push(...names);
        continue;
      }
      brokerNames.push(...names);
      brokerCodes.push(...strings(row.aliases).filter((a) => compact(a).length < MIN_NAME && isShortForm(a, name)));
    }
    if (userId) brokerNames.push(...(await ownBrokers(db, userId, banks)));
  } catch (error) {
    // Older database: the words still work, and what was read so far is kept.
    console.error('own money hints incomplete', { name: (error as Error)?.name });
  }
  return { investingWords: investingWordsOf(kinds), brokerNames: [...new Set(brokerNames)], brokerCodes: [...new Set(brokerCodes)], bankNames: [...new Set(banks)] };
}
