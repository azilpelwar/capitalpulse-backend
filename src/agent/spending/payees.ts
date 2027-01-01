/**
 * Whether money to or from a payee counts.
 *
 * E-transfers to other people count as spending unless the user turns that
 * off (payee '*'). Any payee can be marked: 'leave_out' (own account, own
 * money, a card payment), 'count', 'refund' (a deposit that gives back
 * spending) or 'investment'. One row can be marked by itself
 * (`user_treat_as`), which wins over its payee's rule. This is also how wording our rules can't read gets corrected. Runs at
 * the end of every reconcile, so it covers Plaid, statements and alerts alike.
 * Rows paired with their other half are settled and never touched.
 */
import { isOwedAccount, loadAccountKinds, treatmentOf } from './accountKinds.js';
import { normalizeMerchantKey, resolveCategory } from './categories.js';
import { loadCategoryContext, withTransaction, type SpendingDb, type SpendingPool } from './db.js';
import { isBankName, loadOwnMoneyHints } from './ownMoney.js';
import { isAutomaticDebit, isGenericPayee, railPayee } from './payeeName.js';
import { isPersonTransfer, isReturnedTransfer, stablePeople } from './personTransfer.js';
import type { SpendKind } from './plaidSync.js';
import { creditKind, movesBetweenAccounts, movesOwnMoney, statementSpendKind } from './statementKind.js';

export type Direction = 'debit' | 'credit';
export const TREAT_AS = ['count', 'leave_out', 'refund', 'investment'] as const;
export type TreatAs = (typeof TREAT_AS)[number];
/** payee_key of the user's default for payments to people. */
export const PEOPLE_DEFAULT = '*';
/** `${direction}|${payee key}` -> choice */
export type PayeeRules = ReadonlyMap<string, TreatAs>;

export async function loadPayeeRules(db: SpendingDb, userId: string): Promise<PayeeRules> {
  const r = await db.query(`SELECT payee_key, direction, treat_as FROM payee_rules WHERE user_id = $1`, [userId]);
  return new Map(
    (r.rows as Array<{ payee_key: string; direction: string; treat_as: TreatAs }>).map((x) => [`${x.direction}|${x.payee_key}`, x.treat_as]),
  );
}

/** The exact payee, else the longest rule of 2+ words the name starts with. */
export function payeeRule(rules: PayeeRules, direction: Direction, key: string): TreatAs | undefined {
  const words = key.split(' ');
  for (let n = words.length; n >= 1; n -= 1) {
    if (n === 1 && words.length > 1) break;
    const name = words.slice(0, n).join(' ');
    // An answer kept under a name that names nobody ("WIRE TRANSFER") says nothing about this payment.
    if (isGenericPayee(name)) continue;
    const hit = rules.get(`${direction}|${name}`);
    if (hit) return hit;
  }
  return undefined;
}

/** The rule for the first of these names that has one: the clean name, then the bank's text (older rules are keyed by it). */
export function choiceFor(rules: PayeeRules, direction: Direction, names: readonly string[]): TreatAs | undefined {
  for (const name of names) {
    const hit = payeeRule(rules, direction, normalizeMerchantKey(name));
    if (hit) return hit;
  }
  return undefined;
}

export type PayeeRow = {
  direction: Direction;
  kind: SpendKind;
  description: string;
  payee: string;
  /** The line names the account holder, so it is their own account. */
  toSelf: boolean;
  isCard: boolean;
  /** A bank line that names the user's own investments. */
  ownInvesting?: boolean;
  /** The payee is a bank: the line doesn't say who got the money. */
  toBank?: boolean;
  /** The user's answer for this row alone. */
  choice?: TreatAs | null;
  /** The kind was read from the bank's text (alerts, statements), so the text may correct it. */
  fromText?: boolean;
};

/** Pure: the kind an unpaired row should have. */
export function payeeKind(row: PayeeRow, rules: PayeeRules): SpendKind {
  const rule = row.choice ?? choiceFor(rules, row.direction, [row.payee, row.description]);
  if (rule === 'investment') return 'other';
  if (row.direction === 'debit') {
    if (rule) return rule === 'leave_out' ? 'transfer' : 'purchase';
    if (row.ownInvesting && row.kind === 'purchase' && !isPersonTransfer(row.description)) return 'other';
    // A bill or loan paid by automatic debit is spending; a fund paid that way is not.
    if (row.fromText && row.kind === 'other' && !row.ownInvesting && !row.toSelf && isAutomaticDebit(row.description)) return 'purchase';
    // Money sent to a person who is the account holder went to their own account elsewhere: nothing was spent.
    if (row.toSelf && isPersonTransfer(row.description) && row.kind === 'purchase') return 'transfer';
    // Sent over a bank rail: to somebody named is spending, like an e-transfer to a person. A line that names nobody is asked about.
    if (row.fromText && (row.kind === 'purchase' || row.kind === 'other') && movesBetweenAccounts(row.description)) {
      if (row.toSelf) return 'transfer';
      return row.ownInvesting || row.toBank || isGenericPayee(row.payee) || rules.get(`debit|${PEOPLE_DEFAULT}`) === 'leave_out' ? 'other' : 'purchase';
    }
    if (!isPersonTransfer(row.description) || row.toSelf || (row.kind !== 'other' && row.kind !== 'purchase')) return row.kind;
    return rules.get(`debit|${PEOPLE_DEFAULT}`) === 'leave_out' ? 'other' : 'purchase';
  }
  if (row.isCard) return rule ? (rule === 'leave_out' ? 'payment' : 'refund') : row.kind;
  if (rule) return rule === 'count' ? 'income' : rule === 'refund' ? 'refund' : 'transfer';
  if (row.ownInvesting && row.kind === 'income') return 'other';
  if (row.fromText && row.kind !== 'payment' && !row.toSelf) {
    const read = creditKind(row.description);
    // Money the text calls a transfer, or a deposit that doesn't say what it is, isn't earned.
    if (row.kind === 'income' || (row.kind === 'refund' && read === 'income') || (row.kind === 'other' && read === 'income' && !row.ownInvesting)) return read;
  }
  return row.kind === 'other' && isReturnedTransfer(row.description) ? 'refund' : row.kind;
}

/**
 * Answers saved under a name that names nobody, from before each such line was
 * asked about by itself. One answer covered every wire. An answer that fits a
 * single row stays, as that row's own; the others go, and their rows are read
 * from the bank's text again. Rows with an answer of their own keep it.
 */
async function retireNamelessRules(db: SpendingDb, userId: string): Promise<void> {
  const stale = [...(await loadPayeeRules(db, userId))].filter(([id]) => {
    const key = id.slice(id.indexOf('|') + 1);
    return key !== PEOPLE_DEFAULT && isGenericPayee(key);
  });
  if (stale.length === 0) return;
  const kinds = await loadAccountKinds(db);
  const ownMoney = await loadOwnMoneyHints(db, kinds, userId);
  const r = await db.query(
    `SELECT bt.id, bt.transaction_type, bt.amount, COALESCE(bt.description, '') AS description, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.source, ba.account_type
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1 AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut') AND bt.paired_with IS NULL
        AND bt.is_duplicate IS NOT TRUE AND bt.user_treat_as IS NULL`,
    [userId],
  );
  const rows = (r.rows as Array<Record<string, unknown>>).map((x) => ({ ...x, id: String(x.id), direction: x.transaction_type === 'credit' ? 'credit' as const : 'debit' as const }) as {
    id: string; direction: Direction; amount: unknown; description: string; merchant: string; source: string; account_type: string;
  });
  for (const [id, treatAs] of stale) {
    const [direction, key] = [id.slice(0, id.indexOf('|')), id.slice(id.indexOf('|') + 1)];
    const under = (name: string) => {
      const k = normalizeMerchantKey(name);
      return isGenericPayee(k) && (k === key || (key.includes(' ') && k.startsWith(`${key} `)));
    };
    const covered = rows.filter((x) => x.direction === direction && (under(x.merchant) || under(x.description)));
    if (covered.length === 1) {
      await db.query(`UPDATE bank_transactions SET user_treat_as = $3 WHERE user_id = $1 AND id = $2`, [userId, covered[0]!.id, treatAs]);
    } else {
      for (const x of covered) {
        const kind = statementSpendKind(
          treatmentOf(x.account_type, kinds),
          { description: x.description || x.merchant, amount: Number(x.amount), direction: x.direction },
          undefined,
          ownMoney,
        );
        await db.query(`UPDATE bank_transactions SET spend_kind = $3, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = $2`, [userId, x.id, kind]);
      }
    }
    await db.query(`DELETE FROM payee_rules WHERE user_id = $1 AND direction = $2 AND payee_key = $3`, [userId, direction, key]);
  }
}

/** Bring one user's unpaired rows in line with the rules. Returns rows changed. */
export async function applyPayeeRules(
  db: SpendingDb,
  userId: string,
  namesUser: (description: string) => boolean,
): Promise<number> {
  await retireNamelessRules(db, userId);
  const rules = await loadPayeeRules(db, userId);
  const result = await db.query(
    `SELECT bt.id, bt.transaction_type, bt.spend_kind, bt.merchant_name, COALESCE(bt.description, '') AS description,
            bt.source, bt.user_treat_as, ba.account_type, bt.category, bt.category_source
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1 AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND bt.paired_with IS NULL AND bt.amount <> 0
        AND bt.spend_kind IN ('purchase', 'refund', 'income', 'transfer', 'other', 'payment')`,
    [userId],
  );
  const kinds = await loadAccountKinds(db);
  const ownMoney = await loadOwnMoneyHints(db, kinds, userId);
  const people = stablePeople((result.rows as Array<{ description: string }>).map((r) => String(r.description)));
  const changes: Array<{ id: string; kind: SpendKind; payee: string; description: string; kept: { category: string; source: string } | null }> = [];
  for (const r of result.rows as Array<Record<string, unknown>>) {
    const description = String(r.description);
    const current = r.spend_kind as SpendKind;
    const direction: Direction = r.transaction_type === 'credit' ? 'credit' : 'debit';
    const person = isPersonTransfer(description);
    // Plaid sends a clean name. An alert or a statement line can be a payment reference with the name inside.
    const rail = !person && r.source !== 'plaid' && (r.merchant_name == null || r.merchant_name === description);
    const payee = person
      ? people(description)
      : rail
        ? railPayee(description, direction).name
        : String(r.merchant_name ?? description);
    const renamed = r.merchant_name !== payee && (person || (rail && payee !== description));
    const kind = payeeKind(
      {
        direction,
        kind: current,
        description,
        payee,
        toSelf: namesUser(description),
        isCard: isOwedAccount(String(r.account_type), kinds),
        choice: (r.user_treat_as as TreatAs | null) ?? null,
        fromText: r.source !== 'plaid',
        // Plaid says itself what a line is. Alerts and statements only have the text, and a
        // broker linked after they were stored is known from now on.
        toBank: isBankName(payee, ownMoney),
        ownInvesting:
          r.source !== 'plaid' &&
          treatmentOf(String(r.account_type), kinds) === 'bank' &&
          movesOwnMoney(`${description} ${description.includes(payee) ? '' : payee}`, direction, ownMoney),
      },
      rules,
    );
    if (kind !== current || renamed) {
      changes.push({ id: String(r.id), kind, payee, description, kept: r.category_source === 'user' || r.category_source === 'plaid' ? { category: String(r.category), source: String(r.category_source) } : null });
    }
  }
  if (changes.length === 0) return 0;
  const categories = await loadCategoryContext(db, userId);
  const decided = changes.map((c) => {
    // The user's category and the bank's own stay with the row, also while it isn't
    // counted: nothing could bring them back when it counts again.
    if (c.kept) return { ...c, ...c.kept };
    const spend = c.kind === 'purchase' || c.kind === 'refund';
    return { ...c, ...(spend ? resolveCategory({ merchant: c.payee, description: c.description || c.payee, ...categories }) : { category: 'other', source: null }) };
  });
  for (let i = 0; i < decided.length; i += 500) {
    const batch = decided.slice(i, i + 500);
    await db.query(
      `UPDATE bank_transactions bt
          SET spend_kind = c.kind, merchant_name = c.payee, category = c.category, category_source = c.source,
              updated_at = CURRENT_TIMESTAMP
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS c(id, kind, payee, category, source)
        WHERE bt.user_id = $1 AND bt.id = c.id AND bt.paired_with IS NULL`,
      [userId, batch.map((c) => c.id), batch.map((c) => c.kind), batch.map((c) => c.payee.slice(0, 200)), batch.map((c) => c.category), batch.map((c) => c.source)],
    );
  }
  return decided.length;
}

/** Save the user's choice for a payee and apply it. Null when the name has no letters. */
export async function setPayeeRule(
  pool: SpendingPool,
  userId: string,
  payee: string,
  direction: Direction,
  treatAs: TreatAs,
  apply: (db: SpendingDb) => Promise<number>,
): Promise<number | null> {
  const key = payee === PEOPLE_DEFAULT ? PEOPLE_DEFAULT : normalizeMerchantKey(payee);
  if (!key) return null;
  return withTransaction(pool, async (db) => {
    await db.query(
      `INSERT INTO payee_rules (user_id, payee_key, direction, treat_as) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, payee_key, direction)
       DO UPDATE SET treat_as = EXCLUDED.treat_as, updated_at = CURRENT_TIMESTAMP`,
      [userId, key, direction, treatAs],
    );
    return apply(db);
  });
}

/**
 * Save the user's answer for one row and apply it. False when the row is not
 * theirs or is settled by a match (undo the match first, matches.ts).
 */
export async function setRowChoice(
  pool: SpendingPool,
  userId: string,
  transactionId: string,
  treatAs: TreatAs,
  apply: (db: SpendingDb) => Promise<number>,
): Promise<boolean> {
  return withTransaction(pool, async (db) => {
    const r = await db.query(
      `UPDATE bank_transactions SET user_treat_as = $3, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND id = $2 AND paired_with IS NULL AND is_duplicate IS NOT TRUE
          AND source IN ('plaid', 'gmail', 'statement', 'shortcut')
        RETURNING id`,
      [userId, transactionId, treatAs],
    );
    if (r.rows.length === 0) return false;
    await apply(db);
    return true;
  });
}

export type LeftOutPayee = {
  payee: string;
  direction: Direction;
  /** What counting it makes it. */
  countAs: 'spending' | 'income' | 'refund';
  currency: string;
  count: number;
  total: number;
  lastDate: string;
};

export const LEFT_OUT_LIMIT = 100;

/**
 * Unpaired money movement that counts nowhere, grouped by payee, largest
 * first. Card payments with no bank side are here too: a refund whose wording
 * was read as a payment can be corrected.
 */
export async function listLeftOut(db: SpendingDb, userId: string): Promise<LeftOutPayee[]> {
  const result = await db.query(
    `SELECT COALESCE(bt.merchant_name, bt.description, '') AS payee, bt.transaction_type, ba.currency, ba.account_type, bt.amount,
            bt.transaction_date::text AS date
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1 AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND bt.is_duplicate IS NOT TRUE AND bt.paired_with IS NULL AND bt.amount <> 0
        AND (bt.spend_kind IN ('other', 'transfer') OR (bt.spend_kind = 'payment' AND bt.transaction_type = 'credit'))
      ORDER BY bt.transaction_date DESC, bt.id`,
    [userId],
  );
  const kinds = await loadAccountKinds(db);
  const groups = new Map<string, LeftOutPayee & { cents: number }>();
  for (const r of result.rows as Array<Record<string, unknown>>) {
    const payee = String(r.payee).slice(0, 200);
    const key = normalizeMerchantKey(payee);
    if (!key) continue;
    const direction: Direction = r.transaction_type === 'credit' ? 'credit' : 'debit';
    const currency = String(r.currency).toUpperCase();
    const countAs = direction === 'debit' ? 'spending' : isOwedAccount(String(r.account_type), kinds) ? 'refund' : 'income';
    const id = `${countAs}|${currency}|${key}`;
    const g = groups.get(id) ?? { payee, direction, countAs, currency, count: 0, total: 0, lastDate: String(r.date), cents: 0 };
    g.count += 1;
    g.cents += Math.round(Number(r.amount) * 100);
    groups.set(id, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.cents - a.cents || a.payee.localeCompare(b.payee))
    .slice(0, LEFT_OUT_LIMIT)
    .map(({ cents, ...g }) => ({ ...g, total: cents / 100 }));
}
