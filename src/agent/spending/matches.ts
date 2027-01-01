/**
 * What the app matched on its own, what it wasn't sure about, and the user's
 * answers (match_decisions). No matching rule fits every bank and every
 * person, so nothing is hidden for good: each match can be undone, stays
 * undone, and a confirmed one teaches the next (reconcile.ts, learnedKey).
 */
import { isOwedAccount, loadAccountKinds, treatmentOf, type AccountKind } from './accountKinds.js';
import { withTransaction, type SpendingDb, type SpendingPool } from './db.js';
import { loadOwnMoneyHints, type OwnMoneyHints } from './ownMoney.js';
import { reconcileUser, suggestMatches } from './reconcile.js';
import { statementSpendKind } from './statementKind.js';

export type MatchSide = { id: string; date: string; description: string; account: string; source: string };

export type Match = {
  /** duplicate: one transaction seen twice; dropped: an alert that never posted. */
  type: 'duplicate' | 'dropped' | 'card_payment' | 'transfer';
  amount: number;
  currency: string;
  /** The row left out (duplicate, dropped) or the money-out side. */
  a: MatchSide;
  b: MatchSide | null;
};

/** Newest first; enough to check a year of statements without a huge response. */
export const MATCH_LIMIT = 500;

const SIDE_SQL = `
  SELECT bt.id, bt.transaction_date::text AS date, COALESCE(bt.description, bt.merchant_name, '') AS description,
         bt.source, bt.amount, bt.transaction_type, bt.is_duplicate, bt.duplicate_of, bt.paired_with,
         ba.currency, ba.account_type, ba.bank_name, ba.account_number_last4 AS last4
    FROM bank_transactions bt
    JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id`;

type Row = Record<string, unknown>;

function side(r: Row): MatchSide {
  return {
    id: String(r.id),
    date: String(r.date),
    description: String(r.description).slice(0, 200),
    account: r.last4 ? `${String(r.bank_name)} ••${String(r.last4)}` : String(r.bank_name),
    source: String(r.source),
  };
}

async function loadSides(db: SpendingDb, userId: string, ids: string[]): Promise<Map<string, Row>> {
  if (ids.length === 0) return new Map();
  const r = await db.query(`${SIDE_SQL} WHERE bt.user_id = $1 AND bt.id = ANY($2::text[])`, [userId, ids]);
  return new Map((r.rows as Row[]).map((x) => [String(x.id), x]));
}

export async function listMatches(db: SpendingDb, userId: string): Promise<{ suggested: Match[]; matched: Match[] }> {
  const suggestions = (await suggestMatches(db, userId)).slice(0, MATCH_LIMIT);
  const linked = await db.query(
    `${SIDE_SQL}
      WHERE bt.user_id = $1 AND bt.source IN ('plaid', 'statement', 'gmail', 'shortcut')
        AND (bt.is_duplicate OR (bt.paired_with IS NOT NULL AND bt.transaction_type = 'debit'))
      ORDER BY bt.transaction_date DESC, bt.id
      LIMIT ${MATCH_LIMIT}`,
    [userId],
  );
  const rows = linked.rows as Row[];
  const otherId = (r: Row) => (r.is_duplicate ? r.duplicate_of : r.paired_with) as string | null;
  const sides = await loadSides(db, userId, [
    ...suggestions.flatMap((s) => [s.debitId, s.creditId]),
    ...rows.flatMap((r) => (otherId(r) ? [otherId(r)!] : [])),
  ]);
  const money = (r: Row) => ({ amount: Number(r.amount), currency: String(r.currency).toUpperCase() });
  const suggested = suggestions.flatMap((s): Match[] => {
    const [d, c] = [sides.get(s.debitId), sides.get(s.creditId)];
    return d && c ? [{ type: s.type, ...money(d), a: side(d), b: side(c) }] : [];
  });
  const kinds = await loadAccountKinds(db);
  const matched = rows.map((r): Match => {
    const other = otherId(r) ? sides.get(otherId(r)!) : undefined;
    const type = r.is_duplicate ? (other ? 'duplicate' : 'dropped') : other && isOwedAccount(String(other.account_type), kinds) ? 'card_payment' : 'transfer';
    return { type, ...money(r), a: side(r), b: other ? side(other) : null };
  });
  return { suggested, matched };
}

/** The kind a row has with no pair. */
function unpairedKind(r: Row, ownMoney: OwnMoneyHints, kinds: readonly AccountKind[]): string {
  const credit = r.transaction_type === 'credit';
  const type = String(r.account_type);
  if (r.source === 'statement') {
    return statementSpendKind(
      treatmentOf(type, kinds),
      { description: String(r.description), amount: Number(r.amount), direction: credit ? 'credit' : 'debit' },
      undefined,
      ownMoney,
    );
  }
  return !credit ? 'other' : isOwedAccount(type, kinds) ? 'payment' : 'income';
}

/**
 * Save the user's answer and apply it. `b` null undoes a dropped alert.
 * Returns false when the rows are not theirs or can't be one transaction.
 */
export async function decideMatch(
  pool: SpendingPool,
  userId: string,
  a: string,
  b: string | null,
  decision: 'same' | 'separate',
): Promise<boolean> {
  return withTransaction(pool, async (db) => {
    const rows = await loadSides(db, userId, b ? [a, b] : [a]);
    const first = rows.get(a);
    const second = b ? rows.get(b) : undefined;
    if (!first || (b && !second)) return false;
    const [debit, credit] = [first, second].sort((x) => (x?.transaction_type === 'debit' ? -1 : 1));
    // An alert and the charge it was for: the alert steps aside.
    const seenTwice = first && second && first.transaction_type === second.transaction_type;
    if (decision === 'same' && seenTwice) {
      const [alert, kept] = first.source === 'gmail' ? [first, second] : [second, first];
      const fits =
        alert.source === 'gmail' && (kept.source === 'plaid' || kept.source === 'statement') && alert.currency === kept.currency &&
        !alert.is_duplicate && !kept.is_duplicate && !alert.paired_with && !kept.paired_with;
      if (!fits) return false;
    } else if (decision === 'same') {
      const fits =
        debit && credit && debit.transaction_type === 'debit' && credit.transaction_type === 'credit' &&
        Number(debit.amount) === Number(credit.amount) && debit.currency === credit.currency &&
        !debit.paired_with && !credit.paired_with && !debit.is_duplicate && !credit.is_duplicate;
      if (!fits) return false;
    }
    const [rowA, rowB] = b === null ? [a, ''] : a < b ? [a, b] : [b, a];
    await db.query(
      `INSERT INTO match_decisions (user_id, row_a, row_b, decision) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, row_a, row_b) DO UPDATE SET decision = EXCLUDED.decision, updated_at = CURRENT_TIMESTAMP`,
      [userId, rowA, rowB, decision],
    );
    const kinds = await loadAccountKinds(db);
    const setPair = (r: Row, kind: string, pairedWith: string | null) =>
      db.query(
        `UPDATE bank_transactions SET spend_kind = $3, paired_with = $4, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = $2`,
        [userId, r.id, kind, pairedWith],
      );
    if (decision === 'same' && seenTwice) {
      const [alert, kept] = first.source === 'gmail' ? [first, second] : [second, first];
      await db.query(
        `UPDATE bank_transactions SET is_duplicate = true, duplicate_of = $3, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = $2`,
        [userId, alert.id, kept.id],
      );
    } else if (decision === 'same') {
      await setPair(debit!, 'transfer', String(credit!.id));
      await setPair(credit!, isOwedAccount(String(credit!.account_type), kinds) ? 'payment' : 'transfer', String(debit!.id));
    } else {
      const ownMoney = await loadOwnMoneyHints(db, kinds, userId);
      for (const [r, other] of [[first, second], [second, first]] as const) {
        if (!r) continue;
        if (r.is_duplicate && (r.duplicate_of ?? null) === (other?.id ?? null)) {
          await db.query(
            `UPDATE bank_transactions SET is_duplicate = false, duplicate_of = NULL, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = $2`,
            [userId, r.id],
          );
        }
        if (other && r.paired_with === other.id) await setPair(r, unpairedKind(r, ownMoney, kinds), null);
      }
    }
    // Same rules as an import, so what this frees or teaches takes effect now.
    await reconcileUser(db, userId, '1970-01-01');
    return true;
  });
}
