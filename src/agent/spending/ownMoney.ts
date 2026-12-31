/**
 * Money moved to or from the user's own investments is not spending or
 * income: a contribution to a brokerage, a registered plan or a fund, and a
 * withdrawal from one. A bank statement names these in two ways: with a word
 * for investing ("INVESTMENT", "TFSA", "MUTUAL FUND") or with the name of a
 * broker, often cut short ("EXAMPLE BROKE" for Example Brokers).
 *
 * Both lists are data. The words are the keywords of the investment kinds in
 * `account_kinds`; the names are the brokers in `institutions`. A new word or
 * broker is a new row, not a code change. The user can still count a payee
 * as spending (payees.ts).
 */
import { BUILT_IN_KINDS, type AccountKind } from './accountKinds.js';
import type { SpendingDb } from './db.js';

export type OwnMoneyHints = {
  /** Lower-case words or phrases that name investing. */
  investingWords: readonly string[];
  /** Broker names and aliases as written in the institutions list. */
  brokerNames: readonly string[];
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

/** True when a statement line names investing or a broker. */
export function namesOwnInvesting(text: string, hints: OwnMoneyHints = BUILT_IN_HINTS): boolean {
  const hay = spaced(text);
  if (hay.trim() === '') return false;
  if (hints.investingWords.some((w) => spaced(w).trim() !== '' && hay.includes(spaced(w)))) return true;
  const words = hay.trim().split(' ');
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

/** Hints from the tables; the built-in words when a table can't be read. */
export async function loadOwnMoneyHints(db: SpendingDb, kinds: readonly AccountKind[]): Promise<OwnMoneyHints> {
  let brokerNames: string[] = [];
  try {
    const r = await db.query(`SELECT name, aliases FROM institutions WHERE enabled = true AND group_key = 'brokers'`);
    brokerNames = (r.rows as Array<{ name?: unknown; aliases?: unknown }>).flatMap((row) => [
      ...(typeof row.name === 'string' ? [row.name] : []),
      ...(Array.isArray(row.aliases) ? row.aliases.filter((a): a is string => typeof a === 'string') : []),
    ]);
  } catch {
    brokerNames = [];
  }
  return { investingWords: investingWordsOf(kinds), brokerNames };
}
