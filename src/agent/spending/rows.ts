/**
 * Shared loader for the period and recurring endpoints: one user's spending
 * accounts and rows, with the same rules as summary.ts (spending accounts
 * only, credit rows negative, duplicates flagged).
 *
 * Custom categories arrive with a later migration (`user_categories`). The
 * table is looked up at runtime, so this works before and after it exists.
 */
import { isSpendingCategory } from './categories.js';
import { toIsoOrNull, type SpendingDb } from './db.js';
import type { SpendKind } from './plaidSync.js';
import type { SpendingRowSource, SummaryAccount } from './summary.js';

const ROW_SOURCES: readonly SpendingRowSource[] = ['plaid', 'gmail', 'statement', 'shortcut'];

export type CustomCategoryRef = { key: string; label: string };

export type SpendRow = {
  id: string;
  /** Calendar date 'YYYY-MM-DD'. */
  date: string;
  /** Signed: > 0 money out, < 0 money in. */
  amount: number;
  kind: SpendKind | null;
  category: string | null;
  merchant: string;
  accountId: string;
  pending: boolean;
  source: SpendingRowSource;
  isDuplicate: boolean;
  createdAt: string | null;
};

export type SpendData = {
  accounts: SummaryAccount[];
  rows: SpendRow[];
  customCategories: CustomCategoryRef[];
  /** Earliest spending row the user has at all ('YYYY-MM-DD'), or null. */
  earliestDate: string | null;
};

function toRowSource(value: unknown): SpendingRowSource {
  return ROW_SOURCES.includes(value as SpendingRowSource) ? (value as SpendingRowSource) : 'plaid';
}

/** Built-in key, or one of the user's own keys; anything else is 'other'. */
export function toCategoryKey(value: string | null, custom: ReadonlySet<string>): string {
  if (isSpendingCategory(value)) return value;
  return value !== null && custom.has(value) ? value : 'other';
}

export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

export async function loadCustomCategoryRefs(db: SpendingDb, userId: string): Promise<CustomCategoryRef[]> {
  const exists = await db.query(`SELECT to_regclass('public.user_categories') IS NOT NULL AS present`);
  if ((exists.rows[0] as { present?: boolean } | undefined)?.present !== true) return [];
  const result = await db.query(
    `SELECT key, label FROM user_categories WHERE user_id = $1 ORDER BY label, key`,
    [userId],
  );
  return (result.rows as Array<{ key: string; label: string }>).map((r) => ({
    key: String(r.key),
    label: String(r.label),
  }));
}

/** Rows dated `from`..`to` (inclusive). Every query is scoped to `userId`. */
export async function loadSpendData(
  db: SpendingDb,
  userId: string,
  from: string,
  to: string,
): Promise<SpendData> {
  const accountsResult = await db.query(
    `SELECT id, bank_name, account_number_last4, currency, source
       FROM bank_accounts
      WHERE user_id = $1
        AND is_active = true
        AND source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND source_metadata->>'feature' = 'spending'
      ORDER BY created_at, id`,
    [userId],
  );
  const accounts: SummaryAccount[] = (accountsResult.rows as Array<Record<string, unknown>>).map((a) => ({
    id: String(a.id),
    institution: String(a.bank_name),
    last4: a.account_number_last4 == null ? null : String(a.account_number_last4),
    currency: String(a.currency).toUpperCase(),
    source: toRowSource(a.source),
  }));

  const rowsResult = await db.query(
    `SELECT bt.id, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            bt.spend_kind, bt.category, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.bank_account_id, bt.pending, bt.is_duplicate, bt.created_at, bt.source
       FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id AND ba.user_id = bt.user_id
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND bt.spend_kind IS NOT NULL
        AND bt.transaction_date >= $2::date
        AND bt.transaction_date <= $3::date
      ORDER BY bt.transaction_date DESC, bt.created_at DESC, bt.id DESC`,
    [userId, from, to],
  );
  const rows: SpendRow[] = (rowsResult.rows as Array<Record<string, unknown>>).map((r) => {
    const amount = Number(r.amount);
    return {
      id: String(r.id),
      date: String(r.date),
      amount: r.transaction_type === 'credit' ? -amount : amount,
      kind: (r.spend_kind as SpendKind | null) ?? null,
      category: r.category == null ? null : String(r.category),
      merchant: String(r.merchant ?? '').slice(0, 200),
      accountId: String(r.bank_account_id),
      pending: r.pending === true,
      source: toRowSource(r.source),
      isDuplicate: r.is_duplicate === true,
      createdAt: toIsoOrNull(r.created_at),
    };
  });

  const earliest = await db.query(
    `SELECT MIN(bt.transaction_date)::text AS d
       FROM bank_transactions bt
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND bt.spend_kind IS NOT NULL`,
    [userId],
  );
  const earliestDate = (earliest.rows[0] as { d: string | null } | undefined)?.d ?? null;

  return { accounts, rows, customCategories: await loadCustomCategoryRefs(db, userId), earliestDate };
}
