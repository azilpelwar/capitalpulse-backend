/**
 * One change for many transactions, and taking it back
 * (PUT /spending/transactions with `ids`, or with `undo`).
 *
 * `applyTo: 'one'` changes only the rows picked. `'all'` saves the answer for
 * their names too, so it covers everything from them, past and future; a row
 * whose text names nobody is always changed on its own.
 *
 * What was there before comes back with the answer, and `undo` puts exactly
 * that back. Every statement is scoped by user, so an undo can only touch the
 * caller's own rows.
 */
import { z } from 'zod';
import { isCategoryKey, isSpendingCategory, normalizeMerchantKey } from './categories.js';
import { merchantGroup } from './merchantGroup.js';
import { withTransaction, type SpendingDb, type SpendingPool } from './db.js';
import { isGenericPayee } from './payeeName.js';
import { TREAT_AS, type TreatAs } from './payees.js';
import { isPersonTransfer, personTransferName } from './personTransfer.js';
import { recategorizeUserRows } from './recategorize.js';
import { applyPayeeRulesForUser } from './reconcile.js';

export const MAX_BULK = 10_000;
/** Rows an answer about names can reach. */
const MAX_UNDO = 50_000;

const id = z.string().min(1).max(255);
const category = z.string().refine(isCategoryKey);

export const BulkSchema = z
  .object({
    ids: z.array(id).min(1).max(MAX_BULK),
    category: category.optional(),
    treatAs: z.enum(TREAT_AS).optional(),
    applyTo: z.enum(['one', 'all']),
  })
  .strict()
  .refine((b) => b.category !== undefined || b.treatAs !== undefined);

const UndoState = z
  .object({
    rows: z
      .array(
        z
          .object({
            id,
            kind: z.enum(['purchase', 'refund', 'payment', 'transfer', 'income', 'other']),
            category: z.string().max(60).nullable(),
            source: z.enum(['plaid', 'rule', 'user', 'learned']).nullable(),
            treatAs: z.enum(TREAT_AS).nullable(),
          })
          .strict(),
      )
      .max(MAX_UNDO),
    /** null: there was no answer for that name. */
    payees: z.array(z.object({ key: z.string().min(1).max(200), direction: z.enum(['debit', 'credit']), treatAs: z.enum(TREAT_AS).nullable() }).strict()).max(MAX_BULK),
    merchants: z.array(z.object({ key: z.string().min(1).max(200), category: z.string().max(60).nullable() }).strict()).max(MAX_BULK),
  })
  .strict();
export const UndoSchema = z.object({ undo: UndoState }).strict();

export type BulkRequest = z.infer<typeof BulkSchema>;
export type Undo = z.infer<typeof UndoState>;
export type BulkResult = {
  /** Picked rows the change applies to. */
  changed: number;
  /** Other rows changed because they carry the same names. */
  alsoChanged: number;
  /** Picked rows left alone: settled by a match, or with no category because they aren't spending. */
  skipped: number;
  undo: Undo;
};

type State = Undo['rows'][number];

async function readState(db: SpendingDb, userId: string): Promise<Map<string, State>> {
  const r = await db.query(
    `SELECT id, spend_kind AS kind, category, category_source AS source, user_treat_as AS "treatAs"
       FROM bank_transactions WHERE user_id = $1 AND spend_kind IS NOT NULL`,
    [userId],
  );
  return new Map((r.rows as State[]).map((row) => [String(row.id), { ...row, id: String(row.id) }]));
}

const same = (a: State, b: State) => a.kind === b.kind && a.category === b.category && a.source === b.source && a.treatAs === b.treatAs;

type Picked = { id: string; merchant: string; description: string; direction: 'debit' | 'credit' };

async function readPicked(db: SpendingDb, userId: string, ids: readonly string[], where: string): Promise<Picked[]> {
  const r = await db.query(
    `SELECT id, COALESCE(merchant_name, description, '') AS merchant, COALESCE(description, '') AS description,
            CASE WHEN transaction_type = 'credit' THEN 'credit' ELSE 'debit' END AS direction
       FROM bank_transactions
      WHERE user_id = $1 AND id = ANY($2::text[]) AND is_duplicate IS NOT TRUE
        AND source IN ('plaid', 'gmail', 'statement', 'shortcut') AND ${where}`,
    [userId, ids],
  );
  return (r.rows as Picked[]).map((row) => ({ ...row, id: String(row.id) }));
}

/** The name an answer about this row is saved under, or null when the row names nobody. */
function payeeKey(row: Picked): string | null {
  const payee = isPersonTransfer(row.description) ? personTransferName(row.description) : row.merchant;
  return isGenericPayee(payee) ? null : normalizeMerchantKey(payee) || null;
}

async function applyTreatAs(db: SpendingDb, userId: string, rows: readonly Picked[], treatAs: TreatAs, all: boolean, undo: Undo): Promise<void> {
  const rules = new Map<string, { key: string; direction: 'debit' | 'credit' }>();
  const alone: string[] = [];
  const named: string[] = [];
  for (const row of rows) {
    const key = all ? payeeKey(row) : null;
    if (key === null) alone.push(row.id);
    else {
      named.push(row.id);
      rules.set(`${row.direction}|${key}`, { key, direction: row.direction });
    }
  }
  const list = [...rules.values()];
  if (list.length > 0) {
    const args = [userId, list.map((x) => x.key), list.map((x) => x.direction)];
    const before = await db.query(
      `SELECT p.key, p.direction, r.treat_as AS "treatAs"
         FROM unnest($2::text[], $3::text[]) AS p(key, direction)
         LEFT JOIN payee_rules r ON r.user_id = $1 AND r.payee_key = p.key AND r.direction = p.direction`,
      args,
    );
    undo.payees.push(...(before.rows as Undo['payees']));
    await db.query(
      `INSERT INTO payee_rules (user_id, payee_key, direction, treat_as)
       SELECT $1, p.key, p.direction, $4 FROM unnest($2::text[], $3::text[]) AS p(key, direction)
       ON CONFLICT (user_id, payee_key, direction) DO UPDATE SET treat_as = EXCLUDED.treat_as, updated_at = CURRENT_TIMESTAMP`,
      [...args, treatAs],
    );
    // These rows follow their name from now on.
    await db.query(`UPDATE bank_transactions SET user_treat_as = NULL WHERE user_id = $1 AND id = ANY($2::text[])`, [userId, named]);
  }
  if (alone.length > 0) {
    await db.query(
      `UPDATE bank_transactions SET user_treat_as = $3, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = ANY($2::text[])`,
      [userId, alone, treatAs],
    );
  }
  await applyPayeeRulesForUser(db, userId);
}

/** Keys of every way these merchants are written: the page shows them as one, so a change covers them all. */
export async function spellings(db: SpendingDb, userId: string, merchants: readonly string[]): Promise<Set<string>> {
  const keys = new Set(merchants.map((m) => normalizeMerchantKey(m)).filter(Boolean));
  if (keys.size === 0) return keys;
  const groups = new Set(merchants.map((m) => merchantGroup(m).key));
  const all = await db.query(
    `SELECT DISTINCT COALESCE(merchant_name, description, '') AS merchant FROM bank_transactions
      WHERE user_id = $1 AND source IN ('plaid', 'gmail', 'statement', 'shortcut') AND spend_kind IN ('purchase', 'refund')`,
    [userId],
  );
  for (const { merchant } of all.rows as Array<{ merchant: string }>) {
    const key = normalizeMerchantKey(merchant);
    if (key && groups.has(merchantGroup(merchant).key)) keys.add(key);
  }
  return keys;
}

async function applyCategory(db: SpendingDb, userId: string, rows: readonly Picked[], to: string, all: boolean, undo: Undo): Promise<void> {
  const ids = new Set(rows.map((r) => r.id));
  if (all) {
    const keys = await spellings(db, userId, rows.filter((r) => !isGenericPayee(r.merchant)).map((r) => r.merchant));
    if (keys.size > 0) {
      const before = await db.query(
        `SELECT p.key, m.category FROM unnest($2::text[]) AS p(key)
           LEFT JOIN merchant_categories m ON m.user_id = $1 AND m.merchant_key = p.key`,
        [userId, [...keys]],
      );
      undo.merchants.push(...(before.rows as Undo['merchants']));
      await db.query(
        `INSERT INTO merchant_categories (user_id, merchant_key, category, updated_at)
         SELECT $1, p.key, $3, now() FROM unnest($2::text[]) AS p(key)
         ON CONFLICT (user_id, merchant_key) DO UPDATE SET category = EXCLUDED.category, updated_at = now()`,
        [userId, [...keys], to],
      );
      const others = await db.query(
        `SELECT id, COALESCE(merchant_name, description, '') AS merchant FROM bank_transactions
          WHERE user_id = $1 AND source IN ('plaid', 'gmail', 'statement', 'shortcut') AND spend_kind IN ('purchase', 'refund')`,
        [userId],
      );
      for (const o of others.rows as Array<{ id: string; merchant: string }>) {
        if (keys.has(normalizeMerchantKey(o.merchant))) ids.add(String(o.id));
      }
    }
  }
  await db.query(
    `UPDATE bank_transactions SET category = $3, category_source = 'user', updated_at = CURRENT_TIMESTAMP
      WHERE user_id = $1 AND id = ANY($2::text[])`,
    [userId, [...ids], to],
  );
  // Longer names that start with one of these pick the choice up too.
  if (all) await recategorizeUserRows(db, userId);
}

/** 'unknown_category' when a custom key is not one of the user's. */
export async function changeMany(pool: SpendingPool, userId: string, request: BulkRequest): Promise<BulkResult | 'unknown_category'> {
  return withTransaction(pool, async (db) => {
    const { category: to, treatAs } = request;
    if (to !== undefined && !isSpendingCategory(to)) {
      const own = await db.query(`SELECT 1 FROM user_categories WHERE user_id = $1 AND key = $2`, [userId, to]);
      if (own.rows.length === 0) return 'unknown_category' as const;
    }
    const picked = [...new Set(request.ids)];
    const all = request.applyTo === 'all';
    const before = await readState(db, userId);
    const undo: Undo = { rows: [], payees: [], merchants: [] };
    const reached = new Set<string>();
    if (treatAs !== undefined) {
      // A refund is money that came in.
      const rows = (await readPicked(db, userId, picked, 'paired_with IS NULL')).filter((r) => treatAs !== 'refund' || r.direction === 'credit');
      if (rows.length > 0) await applyTreatAs(db, userId, rows, treatAs, all, undo);
      for (const r of rows) reached.add(r.id);
    }
    if (to !== undefined) {
      const rows = await readPicked(db, userId, picked, `spend_kind IN ('purchase', 'refund')`);
      if (rows.length > 0) await applyCategory(db, userId, rows, to, all, undo);
      for (const r of rows) reached.add(r.id);
    }
    const after = await readState(db, userId);
    let alsoChanged = 0;
    for (const [rowId, was] of before) {
      const now = after.get(rowId);
      if (!now || same(was, now)) continue;
      undo.rows.push(was);
      if (!reached.has(rowId)) alsoChanged += 1;
    }
    return { changed: reached.size, alsoChanged, skipped: picked.length - reached.size, undo };
  });
}

/** Put back what `changeMany` returned. Returns how many rows went back. */
export async function undoMany(pool: SpendingPool, userId: string, undo: Undo): Promise<number> {
  return withTransaction(pool, async (db) => {
    for (const [table, key, value, list] of [
      ['payee_rules', 'payee_key', 'treat_as', undo.payees.map((p) => [p.key, p.direction, p.treatAs])],
      ['merchant_categories', 'merchant_key', 'category', undo.merchants.map((m) => [m.key, null, m.category])],
    ] as const) {
      if (list.length === 0) continue;
      const args = [userId, list.map((x) => x[0]), list.map((x) => x[1]), list.map((x) => x[2])];
      const match = `t.user_id = $1 AND t.${key} = p.key${table === 'payee_rules' ? ' AND t.direction = p.direction' : ''}`;
      await db.query(
        `DELETE FROM ${table} t USING unnest($2::text[], $3::text[], $4::text[]) AS p(key, direction, value) WHERE ${match} AND p.value IS NULL`,
        args,
      );
      await db.query(
        `UPDATE ${table} t SET ${value} = p.value, updated_at = now()
           FROM unnest($2::text[], $3::text[], $4::text[]) AS p(key, direction, value) WHERE ${match} AND p.value IS NOT NULL`,
        args,
      );
    }
    const custom = await db.query(`SELECT key FROM user_categories WHERE user_id = $1`, [userId]);
    const known = new Set((custom.rows as Array<{ key: string }>).map((c) => c.key));
    // A category deleted since then can't come back.
    const rows = undo.rows.map((r) => (r.category === null || isSpendingCategory(r.category) || known.has(r.category) ? r : { ...r, category: 'other', source: null }));
    if (rows.length === 0) return 0;
    const done = await db.query(
      `UPDATE bank_transactions bt
          SET spend_kind = u.kind, category = u.category, category_source = u.source, user_treat_as = u.treat_as, updated_at = CURRENT_TIMESTAMP
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(id, kind, category, source, treat_as)
        WHERE bt.user_id = $1 AND bt.id = u.id AND bt.paired_with IS NULL
        RETURNING bt.id`,
      [userId, rows.map((r) => r.id), rows.map((r) => r.kind), rows.map((r) => r.category), rows.map((r) => r.source), rows.map((r) => r.treatAs)],
    );
    return done.rows.length;
  });
}
