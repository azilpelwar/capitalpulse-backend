/**
 * Shared loader for the period and recurring endpoints: one user's spending
 * accounts and rows, with the same rules as summary.ts (spending accounts
 * only, credit rows negative, duplicates flagged).
 *
 * Custom categories (`user_categories`) come from the same loader the summary
 * uses, so every spending endpoint lists and accepts the same keys.
 */
export { toCategoryKey } from './categories.js';
import { loadCustomCategories, loadPinnedCurrency, toIsoOrNull, type CustomCategory, type SpendingDb } from './db.js';
import { convertRows, type Convertible } from './fxRows.js';
import type { TreatAs } from './payees.js';
import type { SpendKind } from './plaidSync.js';
import { primaryCurrency, type SpendingRowSource, type SummaryAccount } from './summary.js';

const ROW_SOURCES: readonly SpendingRowSource[] = ['plaid', 'gmail', 'statement', 'shortcut'];

export type CustomCategoryRef = CustomCategory;

export type SpendRow = Convertible & {
  id: string;
  /** Calendar date 'YYYY-MM-DD'. */
  date: string;
  /** Signed: > 0 money out, < 0 money in. In the primary currency when `original` is set. */
  amount: number;
  kind: SpendKind | null;
  category: string | null;
  /** 'user' when the user picked it. */
  categorySource?: string | null;
  merchant: string;
  accountId: string;
  pending: boolean;
  source: SpendingRowSource;
  isDuplicate: boolean;
  createdAt: string | null;
  /** The bank's own text. */
  description?: string;
  /** The other half of a matched card payment or own-account move. */
  pairedWith?: string | null;
  /** The account that other half is on, when its row was loaded. */
  pairedAccountId?: string | null;
  /** The user's answer for this row alone. */
  choice?: TreatAs | null;
};

export type SpendData = {
  accounts: SummaryAccount[];
  rows: SpendRow[];
  customCategories: CustomCategoryRef[];
  /** See primaryCurrency. */
  pinnedCurrency?: string | null;
  /** Earliest spending row the user has at all ('YYYY-MM-DD'), or null. */
  earliestDate: string | null;
};

/** Accounts the user left out of the page. */
export type AccountFilter = ReadonlySet<string>;
export const MAX_EXCLUDED = 200;

/** `exclude=id,id` as a set. Ids that are not the user's match nothing. */
export function parseExclude(value: string | null | undefined): AccountFilter {
  return new Set((value ?? '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, MAX_EXCLUDED));
}

/**
 * Pure. Leaves out the rows of these accounts and nothing else: how a row
 * counts was settled over every account when it was stored, so a transfer to a
 * left-out account stays a transfer. The accounts stay in the list, which keeps
 * the primary currency and gives the page its checklist.
 */
export function withoutAccounts(data: SpendData, exclude: AccountFilter | undefined): SpendData {
  const accountOf = new Map(data.rows.map((r) => [r.id, r.accountId]));
  const rows = data.rows
    .filter((r) => !exclude?.has(r.accountId))
    .map((r) => (r.pairedWith ? { ...r, pairedAccountId: accountOf.get(r.pairedWith) ?? null } : r));
  return { ...data, rows };
}

function toRowSource(value: unknown): SpendingRowSource {
  return ROW_SOURCES.includes(value as SpendingRowSource) ? (value as SpendingRowSource) : 'plaid';
}

export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Rows dated `from`..`to` (inclusive). Every query is scoped to `userId`.
 * Amounts in other currencies are converted to the primary one at their own
 * day's rate (fxRows.ts); `convert: false` keeps them as the bank recorded
 * them, for the recurring detector, which compares charges with each other.
 * Rows of the accounts in `exclude` are left out (withoutAccounts).
 */
export async function loadSpendData(
  db: SpendingDb,
  userId: string,
  from: string,
  to: string,
  options: { convert?: boolean; exclude?: AccountFilter | undefined } = {},
): Promise<SpendData> {
  const accountsResult = await db.query(
    `SELECT id, bank_name, account_number_last4, currency, source, account_type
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
    accountType: String(a.account_type ?? ''),
  }));

  const rowsResult = await db.query(
    `SELECT bt.id, bt.transaction_date::text AS date, bt.amount, bt.transaction_type,
            bt.spend_kind, bt.category, bt.category_source, COALESCE(bt.merchant_name, bt.description, '') AS merchant,
            bt.bank_account_id, bt.pending, bt.is_duplicate, bt.created_at, bt.source,
            COALESCE(bt.description, '') AS description, bt.paired_with, bt.user_treat_as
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
  const loaded: SpendRow[] = (rowsResult.rows as Array<Record<string, unknown>>).map((r) => {
    const amount = Number(r.amount);
    return {
      id: String(r.id),
      date: String(r.date),
      amount: r.transaction_type === 'credit' ? -amount : amount,
      kind: (r.spend_kind as SpendKind | null) ?? null,
      category: r.category == null ? null : String(r.category),
      categorySource: r.category_source == null ? null : String(r.category_source),
      merchant: String(r.merchant ?? '').slice(0, 200),
      accountId: String(r.bank_account_id),
      pending: r.pending === true,
      source: toRowSource(r.source),
      isDuplicate: r.is_duplicate === true,
      createdAt: toIsoOrNull(r.created_at),
      description: String(r.description ?? ''),
      pairedWith: r.paired_with == null ? null : String(r.paired_with),
      choice: (r.user_treat_as as TreatAs | null) ?? null,
    };
  });
  const pinnedCurrency = await loadPinnedCurrency(db, userId);
  const currencyById = new Map(accounts.map((a) => [a.id, a.currency]));
  const rows =
    options.convert === false
      ? loaded
      : await convertRows(db, loaded, (r) => currencyById.get(r.accountId) ?? '', primaryCurrency(accounts, pinnedCurrency));

  const earliest = await db.query(
    `SELECT MIN(bt.transaction_date)::text AS d
       FROM bank_transactions bt
      WHERE bt.user_id = $1
        AND bt.source IN ('plaid', 'gmail', 'statement', 'shortcut')
        AND bt.spend_kind IS NOT NULL`,
    [userId],
  );
  const earliestDate = (earliest.rows[0] as { d: string | null } | undefined)?.d ?? null;

  return withoutAccounts(
    { accounts, rows, pinnedCurrency, customCategories: await loadCustomCategories(db, userId), earliestDate },
    options.exclude,
  );
}
