/**
 * How one transaction counts, in the user's words, and why. Derived when read:
 * `spend_kind` stays what the totals are built from (periods.ts), and this
 * splits its catch-all kinds into the ones a person would name.
 *
 *   spending / refund / income   in the totals
 *   transfer / investment        known, and rightly not in the totals
 *   unsure                       not in the totals because nothing says what it
 *                                is; the user's answer would change a figure
 */
import { isOwedAccount, loadAccountKinds, treatmentOf, type AccountKind } from './accountKinds.js';
import type { SpendingDb } from './db.js';
import { loadOwnMoneyHints, type OwnMoneyHints } from './ownMoney.js';
import { choiceFor, loadPayeeRules, type PayeeRules, type TreatAs } from './payees.js';
import { isPersonTransfer } from './personTransfer.js';
import { loadUserName, namesUser } from './reconcile.js';
import type { SpendRow } from './rows.js';
import { isTransferIn, movesOwnMoney } from './statementKind.js';

export const COUNTS_AS = ['spending', 'refund', 'income', 'transfer', 'investment', 'unsure'] as const;
export type CountsAs = (typeof COUNTS_AS)[number];

export type CountReason =
  /** The user said so, for this row or this payee. */
  | 'you'
  /** The other half is on another of the user's accounts. */
  | 'matched'
  /** The line names a card payment; the purchases are on the card. */
  | 'card_payment'
  /** The line names the user. */
  | 'own_name'
  /** The line names a fund, a broker or a plan. */
  | 'investing'
  /** Money in that its own text calls a transfer. */
  | 'transfer_in'
  /** The user turned off counting payments to people. */
  | 'people_off'
  /** A move on a card, a credit line or a loan: nothing was bought. */
  | 'account_kind'
  /** What the line says is enough. */
  | 'default'
  /** A transfer with no other half and no name to go by. */
  | 'unknown_transfer'
  /** Pays a card that is not among the user's accounts, so its purchases are nowhere. */
  | 'unknown_card';

export type CountContext = {
  kinds: readonly AccountKind[];
  hints: OwnMoneyHints;
  rules: PayeeRules;
  namesUser: (text: string) => boolean;
  /** Currencies in which the user has a card or a credit line. */
  cardCurrencies: ReadonlySet<string>;
  accountTypes: ReadonlyMap<string, string>;
};

export async function loadCountContext(
  db: SpendingDb,
  userId: string,
  accounts: ReadonlyArray<{ id: string; currency: string; accountType?: string }>,
): Promise<CountContext> {
  const kinds = await loadAccountKinds(db);
  const { firstName, lastName } = await loadUserName(db, userId);
  return {
    kinds,
    hints: await loadOwnMoneyHints(db, kinds, userId),
    rules: await loadPayeeRules(db, userId),
    namesUser: (text) => namesUser(text, firstName, lastName),
    cardCurrencies: new Set(accounts.filter((a) => isOwedAccount(a.accountType, kinds)).map((a) => a.currency.toUpperCase())),
    accountTypes: new Map(accounts.map((a) => [a.id, a.accountType ?? ''])),
  };
}

const CHOSEN: Record<Exclude<TreatAs, 'count'>, CountsAs> = { leave_out: 'transfer', refund: 'refund', investment: 'investment' };

/** Pure. */
export function countsAs(row: SpendRow, ctx: CountContext): { countsAs: CountsAs; reason: CountReason } {
  const debit = row.amount > 0;
  const text = row.description ?? row.merchant;
  const own = row.original?.currency ?? row.currency ?? '';
  if (row.pairedWith) return { countsAs: 'transfer', reason: 'matched' };

  const chosen = row.choice ?? choiceFor(ctx.rules, debit ? 'debit' : 'credit', [row.merchant, text]);
  const reason: CountReason = chosen ? 'you' : 'default';
  if (row.kind === 'purchase') return { countsAs: 'spending', reason };
  if (row.kind === 'refund') return { countsAs: 'refund', reason };
  if (row.kind === 'income') return { countsAs: 'income', reason };
  if (chosen && chosen !== 'count') return { countsAs: CHOSEN[chosen], reason: 'you' };
  if (row.kind === 'payment') return { countsAs: 'transfer', reason: 'card_payment' };

  const type = ctx.accountTypes.get(row.accountId);
  if (treatmentOf(type, ctx.kinds) !== 'bank') return { countsAs: 'transfer', reason: 'account_kind' };
  if (movesOwnMoney(`${text} ${text.includes(row.merchant) ? '' : row.merchant}`, debit ? 'debit' : 'credit', ctx.hints)) {
    return { countsAs: 'investment', reason: 'investing' };
  }
  if (ctx.namesUser(text)) return { countsAs: 'transfer', reason: 'own_name' };
  if (row.kind === 'transfer') {
    return ctx.cardCurrencies.has(own.toUpperCase())
      ? { countsAs: 'transfer', reason: 'card_payment' }
      : { countsAs: 'unsure', reason: 'unknown_card' };
  }
  if (!debit && isTransferIn(text)) return { countsAs: 'transfer', reason: 'transfer_in' };
  if (debit && isPersonTransfer(text)) return { countsAs: 'transfer', reason: 'people_off' };
  return { countsAs: 'unsure', reason: 'unknown_transfer' };
}
