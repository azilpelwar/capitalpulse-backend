/**
 * Plaid /transactions/sync for spend on credit cards and chequing/savings accounts.
 *
 * - Pages with the stored cursor until has_more is false. If a page fails
 *   mid-way with TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION, the whole loop
 *   restarts from the original cursor (Plaid's documented recovery).
 * - All pages are applied in one DB transaction, then the new cursor is
 *   stored, so a failure never skips changes.
 * - Credit and depository (chequing, savings) accounts become bank_accounts
 *   rows (last4 = Plaid mask only). Investment and loan accounts are ignored here.
 * - Sign: Plaid amount > 0 is money out of the card (spend); < 0 is money in
 *   (refund, or a payment to the card). Stored amounts stay positive with
 *   transaction_type debit/credit, as elsewhere in bank_transactions.
 *   Transfers and card payments get spend_kind 'payment' / 'other' and are
 *   left out of spend totals.
 * - Bank accounts: transfers and credit card payments are left out (the card's
 *   purchases are counted on the card, so counting the payment would double
 *   count). Money in is 'other' (income, deposits) unless Plaid categorises it
 *   as a spend category, in which case it is a refund.
 *
 * The Plaid client and the DB are injected so this is unit-testable.
 */
import { reconcileUser } from './reconcile.js';
import { decryptToken } from '../tokenCrypto.js';
import {
  isPlaidBankNonSpend,
  isPlaidIncome,
  isPlaidTransferLike,
  resolveCategory,
  type CategorySource,
  type PlaidPersonalFinanceCategory,
} from './categories.js';
import {
  loadMerchantOverrides,
  newAccountId,
  newTransactionId,
  withTransaction,
  type SpendingDb,
  type SpendingPool,
} from './db.js';

export type PlaidTransaction = {
  transaction_id: string;
  account_id: string;
  amount: number;
  iso_currency_code?: string | null;
  unofficial_currency_code?: string | null;
  date: string;
  authorized_date?: string | null;
  name?: string | null;
  merchant_name?: string | null;
  pending?: boolean | null;
  personal_finance_category?: PlaidPersonalFinanceCategory;
};

export type PlaidRemovedTransaction = { transaction_id: string; account_id?: string };

export type PlaidAccount = {
  account_id: string;
  name?: string | null;
  official_name?: string | null;
  mask?: string | null;
  type: string;
  subtype?: string | null;
  balances?: {
    current?: number | null;
    iso_currency_code?: string | null;
    unofficial_currency_code?: string | null;
  } | null;
};

export type PlaidSyncPage = {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: PlaidRemovedTransaction[];
  next_cursor: string;
  has_more: boolean;
  accounts?: PlaidAccount[];
};

/** The one Plaid call we need; the real PlaidApi satisfies it via a wrapper. */
export type PlaidSyncClient = {
  transactionsSync: (request: {
    access_token: string;
    cursor?: string;
    count?: number;
  }) => Promise<{ data: PlaidSyncPage }>;
};

export type PlaidItemRow = {
  id: number;
  user_id: string;
  access_token: string;
  institution_name: string;
  transactions_cursor: string | null;
};

export type SyncCounts = { added: number; modified: number; removed: number };

const PAGE_SIZE = 500;
const MAX_PAGES = 200;
const MAX_RESTARTS = 3;

export function plaidErrorCode(error: unknown): string | null {
  const data = (error as { response?: { data?: { error_code?: unknown } } })?.response?.data;
  return typeof data?.error_code === 'string' ? data.error_code : null;
}

/** Fetch every page since `cursor`. Restarts on mutation-during-pagination. */
export async function fetchAllChanges(
  client: PlaidSyncClient,
  accessToken: string,
  cursor: string | null,
): Promise<{
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: PlaidRemovedTransaction[];
  accounts: PlaidAccount[];
  nextCursor: string;
}> {
  for (let attempt = 0; ; attempt += 1) {
    const added: PlaidTransaction[] = [];
    const modified: PlaidTransaction[] = [];
    const removed: PlaidRemovedTransaction[] = [];
    const accounts = new Map<string, PlaidAccount>();
    let next = cursor ?? '';
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const request: { access_token: string; cursor?: string; count: number } = {
          access_token: accessToken,
          count: PAGE_SIZE,
        };
        if (next) request.cursor = next;
        const { data } = await client.transactionsSync(request);
        added.push(...(data.added ?? []));
        modified.push(...(data.modified ?? []));
        removed.push(...(data.removed ?? []));
        for (const acc of data.accounts ?? []) accounts.set(acc.account_id, acc);
        next = data.next_cursor;
        if (!data.has_more) {
          return { added, modified, removed, accounts: [...accounts.values()], nextCursor: next };
        }
      }
      throw new Error('Plaid transactions sync exceeded page limit');
    } catch (error) {
      if (
        plaidErrorCode(error) === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' &&
        attempt < MAX_RESTARTS
      ) {
        continue;
      }
      throw error;
    }
  }
}

/**
 * How a row counts. purchase (+) and refund (−) are spend. payment = a credit
 * card payment (card side); transfer = money moved between your own accounts
 * (or the bank side of a card payment); income = money in that is not a
 * transfer (shown as "Money in", never offsets spend); other = shown, not counted.
 */
export type SpendKind = 'purchase' | 'refund' | 'payment' | 'other' | 'transfer' | 'income';

export type MappedPlaidRow = {
  externalId: string;
  plaidAccountId: string;
  date: string;
  amount: number;
  transactionType: 'debit' | 'credit';
  spendKind: SpendKind;
  pending: boolean;
  merchant: string;
  description: string;
  category: string;
  categorySource: CategorySource | null;
};

/** Our bank_accounts.account_type for the Plaid accounts we track. */
export type TrackedAccountType = 'credit_card' | 'checking' | 'savings';

/** Credit cards and chequing/savings accounts; null for anything else. */
export function trackedAccountType(acc: Pick<PlaidAccount, 'type' | 'subtype'>): TrackedAccountType | null {
  if (acc.type === 'credit') return 'credit_card';
  if (acc.type === 'depository') return acc.subtype === 'savings' ? 'savings' : 'checking';
  return null;
}

/** Pure: Plaid transaction -> our row (sign, kind, category). */
export function mapPlaidTransaction(
  txn: PlaidTransaction,
  overrides: ReadonlyMap<string, string> = new Map(),
  accountType: TrackedAccountType = 'credit_card',
): MappedPlaidRow {
  const raw = Number(txn.amount);
  const amount = Math.round(Math.abs(raw) * 100) / 100;
  const outflow = raw > 0;
  const pfc = txn.personal_finance_category;
  let spendKind: SpendKind;
  if (accountType === 'credit_card') {
    if (isPlaidTransferLike(pfc)) spendKind = outflow ? 'other' : 'payment';
    else spendKind = outflow ? 'purchase' : 'refund';
  } else if (isPlaidBankNonSpend(pfc)) {
    spendKind = 'other';
  } else if (outflow) {
    spendKind = 'purchase';
  } else {
    // Money into a bank account is a refund only when Plaid ties it to a spend category.
    if (isPlaidIncome(pfc)) spendKind = 'income';
    else spendKind = typeof pfc?.primary === 'string' && pfc.primary ? 'refund' : 'other';
  }
  if (raw === 0) spendKind = 'other';

  const merchant = String(txn.merchant_name || txn.name || 'Unknown').slice(0, 200);
  const description = String(txn.name || txn.merchant_name || merchant).slice(0, 500);
  let category: string;
  let categorySource: MappedPlaidRow['categorySource'];
  if (spendKind !== 'purchase' && spendKind !== 'refund') {
    category = 'other';
    categorySource = null;
  } else {
    const decision = resolveCategory({
      merchant,
      description,
      plaid: txn.personal_finance_category,
      overrides,
    });
    category = decision.category;
    categorySource = decision.source;
  }
  return {
    externalId: txn.transaction_id,
    plaidAccountId: txn.account_id,
    // Purchase date is closer to when the card was used than the posted date.
    date: (txn.authorized_date || txn.date).slice(0, 10),
    amount,
    transactionType: outflow ? 'debit' : 'credit',
    spendKind,
    pending: txn.pending === true,
    merchant,
    description,
    category,
    categorySource,
  };
}

function accountCurrency(acc: PlaidAccount): string {
  const code = acc.balances?.iso_currency_code || acc.balances?.unofficial_currency_code || 'CAD';
  return String(code).toUpperCase().slice(0, 3);
}

function last4(mask: string | null | undefined): string | null {
  if (typeof mask !== 'string') return null;
  const digits = mask.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : digits.length > 0 ? digits : null;
}

type TrackedAccount = { id: string; type: TrackedAccountType };

function defaultAccountName(type: TrackedAccountType): string {
  if (type === 'credit_card') return 'Credit card';
  return type === 'savings' ? 'Savings account' : 'Chequing account';
}

/** Upsert bank_accounts for the item's card and bank accounts. Returns plaid id -> our account. */
async function upsertAccounts(
  db: SpendingDb,
  item: PlaidItemRow,
  accounts: readonly PlaidAccount[],
): Promise<Map<string, TrackedAccount>> {
  const map = new Map<string, TrackedAccount>();
  for (const acc of accounts) {
    const type = trackedAccountType(acc);
    if (!type) continue;
    const result = await db.query(
      `INSERT INTO bank_accounts
         (id, user_id, bank_name, account_type, account_number_last4, currency,
          current_balance, source, source_metadata, plaid_account_id, is_active, last_synced)
       VALUES ($1, $2, $3, $9, $4, $5, $6, 'plaid', $7::jsonb, $8, true, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, plaid_account_id) WHERE plaid_account_id IS NOT NULL
       DO UPDATE SET
         bank_name = EXCLUDED.bank_name,
         account_type = EXCLUDED.account_type,
         account_number_last4 = EXCLUDED.account_number_last4,
         current_balance = EXCLUDED.current_balance,
         source_metadata = EXCLUDED.source_metadata,
         is_active = true,
         last_synced = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
       RETURNING id`,
      [
        newAccountId(),
        item.user_id,
        item.institution_name.slice(0, 255),
        last4(acc.mask),
        accountCurrency(acc),
        typeof acc.balances?.current === 'number' ? acc.balances.current : null,
        JSON.stringify({
          feature: 'spending',
          plaidItemId: item.id,
          accountName: String(acc.name ?? acc.official_name ?? defaultAccountName(type)).slice(0, 100),
        }),
        acc.account_id,
        type,
      ],
    );
    const row = result.rows[0] as { id: string } | undefined;
    if (row) map.set(acc.account_id, { id: String(row.id), type });
  }
  // Accounts Plaid didn't return in this page set but we already know.
  const known = await db.query(
    `SELECT id, plaid_account_id, account_type FROM bank_accounts
      WHERE user_id = $1 AND plaid_account_id IS NOT NULL`,
    [item.user_id],
  );
  for (const r of known.rows as Array<{ id: string; plaid_account_id: string; account_type?: string }>) {
    if (map.has(r.plaid_account_id)) continue;
    const type: TrackedAccountType =
      r.account_type === 'checking' || r.account_type === 'savings' ? r.account_type : 'credit_card';
    map.set(r.plaid_account_id, { id: String(r.id), type });
  }
  return map;
}

async function upsertTransaction(
  db: SpendingDb,
  userId: string,
  accountId: string,
  row: MappedPlaidRow,
): Promise<void> {
  await db.query(
    `INSERT INTO bank_transactions
       (id, bank_account_id, user_id, transaction_date, description, amount,
        transaction_type, category, source, external_id, pending, merchant_name,
        category_source, spend_kind, is_duplicate)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, 'plaid', $9, $10, $11, $12, $13, false)
     ON CONFLICT (user_id, source, external_id) WHERE external_id IS NOT NULL
     DO UPDATE SET
       bank_account_id = EXCLUDED.bank_account_id,
       transaction_date = EXCLUDED.transaction_date,
       description = EXCLUDED.description,
       amount = EXCLUDED.amount,
       transaction_type = EXCLUDED.transaction_type,
       pending = EXCLUDED.pending,
       merchant_name = EXCLUDED.merchant_name,
       spend_kind = EXCLUDED.spend_kind,
       category = CASE WHEN bank_transactions.category_source = 'user'
                       THEN bank_transactions.category ELSE EXCLUDED.category END,
       category_source = CASE WHEN bank_transactions.category_source = 'user'
                       THEN 'user' ELSE EXCLUDED.category_source END,
       updated_at = CURRENT_TIMESTAMP`,
    [
      newTransactionId(),
      accountId,
      userId,
      row.date,
      row.description,
      row.amount,
      row.transactionType,
      row.category,
      row.externalId,
      row.pending,
      row.merchant,
      row.categorySource,
      row.spendKind,
    ],
  );
}

/**
 * Sync one Plaid item. Throws on Plaid or DB failure (the caller records the
 * item status). On success the item's cursor, last_sync and status are set.
 */
export async function syncPlaidItem(
  pool: SpendingPool,
  client: PlaidSyncClient,
  item: PlaidItemRow,
): Promise<SyncCounts> {
  const changes = await fetchAllChanges(client, item.access_token, item.transactions_cursor);

  const counts = await withTransaction(pool, async (db) => {
    const accountIds = await upsertAccounts(db, item, changes.accounts);
    const overrides = await loadMerchantOverrides(db, item.user_id);
    let added = 0;
    let modified = 0;
    for (const [list, kind] of [
      [changes.added, 'added'],
      [changes.modified, 'modified'],
    ] as const) {
      for (const txn of list) {
        const account = accountIds.get(txn.account_id);
        if (!account) continue; // not a card or bank account we track
        await upsertTransaction(
          db,
          item.user_id,
          account.id,
          mapPlaidTransaction(txn, overrides, account.type),
        );
        if (kind === 'added') added += 1;
        else modified += 1;
      }
    }
    let removed = 0;
    const removedIds = changes.removed.map((r) => r.transaction_id).filter(Boolean);
    if (removedIds.length > 0) {
      const del = await db.query(
        `DELETE FROM bank_transactions
          WHERE user_id = $1 AND source = 'plaid' AND external_id = ANY($2::text[])
          RETURNING id`,
        [item.user_id, removedIds],
      );
      removed = del.rows.length;
    }
    await db.query(
      `UPDATE plaid_items
          SET transactions_cursor = $2,
              last_sync = CURRENT_TIMESTAMP,
              status = 'active',
              error_code = NULL,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [item.id, changes.nextCursor],
    );
    return { added, modified, removed };
  });
  return counts;
}

/** Record a failed sync on the item. Never stores the error text. */
export async function recordPlaidItemError(
  db: SpendingDb,
  itemId: number,
  error: unknown,
): Promise<void> {
  const code = plaidErrorCode(error);
  const status = code === 'ITEM_LOGIN_REQUIRED' || code === 'PENDING_EXPIRATION'
    ? 'login_required'
    : 'error';
  await db.query(
    `UPDATE plaid_items SET status = $2, error_code = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [itemId, status, (code ?? 'SYNC_FAILED').slice(0, 100)],
  );
}

/** Items that have the transactions product. Optional user filter. */
export async function loadTransactionItems(
  db: SpendingDb,
  userId?: string,
): Promise<PlaidItemRow[]> {
  const result = await db.query(
    `SELECT id, user_id, access_token, institution_name, transactions_cursor
       FROM plaid_items
      WHERE products @> ARRAY['transactions']::text[]
        AND ($1::text IS NULL OR user_id = $1)
      ORDER BY id`,
    [userId ?? null],
  );
  // access_token is encrypted at rest; decrypt it here, in memory only.
  return Promise.all(
    (result.rows as PlaidItemRow[]).map(async (r) => ({
      id: Number(r.id),
      user_id: String(r.user_id),
      access_token: await decryptToken(String(r.access_token)),
      institution_name: String(r.institution_name),
      transactions_cursor: r.transactions_cursor == null ? null : String(r.transactions_cursor),
    })),
  );
}

/** How far back a Plaid sync re-checks other sources for duplicates. */
export const RECONCILE_WINDOW_DAYS = 45;

/**
 * Sync every transactions item (optionally one user's). One item failing
 * does not stop the others; failures are recorded on the item and logged
 * without secrets.
 */
export async function syncAllTransactionItems(
  pool: SpendingPool,
  client: PlaidSyncClient,
  userId?: string,
): Promise<SyncCounts & { failedItems: number }> {
  const items = await loadTransactionItems(pool, userId);
  const total = { added: 0, modified: 0, removed: 0, failedItems: 0 };
  for (const item of items) {
    try {
      const c = await syncPlaidItem(pool, client, item);
      // Flag Gmail alerts / iPhone taps this sync now covers (reconcile.ts).
      if (c.added + c.modified > 0) {
        const from = new Date(Date.now() - RECONCILE_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
        await reconcileUser(pool, item.user_id, from);
      }
      total.added += c.added;
      total.modified += c.modified;
      total.removed += c.removed;
    } catch (error) {
      total.failedItems += 1;
      console.error('spending plaid sync failed', {
        itemId: item.id,
        errorCode: plaidErrorCode(error) ?? 'UNKNOWN',
      });
      try {
        await recordPlaidItemError(pool, item.id, error);
      } catch {
        console.error('spending plaid sync: could not record item error', { itemId: item.id });
      }
    }
  }
  return total;
}
