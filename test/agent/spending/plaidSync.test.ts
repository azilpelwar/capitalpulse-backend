/**
 * Plaid transactions sync with a mocked Plaid client. Pure parts always run;
 * the DB-backed part runs against the disposable CI Postgres.
 */
import {
  fetchAllChanges,
  mapPlaidTransaction,
  trackedAccountType,
  syncAllTransactionItems,
  syncPlaidItem,
  loadTransactionItems,
  type PlaidAccount,
  type PlaidSyncClient,
  type PlaidSyncPage,
  type PlaidTransaction,
} from '../../../src/agent/spending/plaidSync';
import {
  asDb,
  closeSpendingDb,
  daysAgo,
  insertPlaidItem,
  openSpendingDb,
  shouldRunSpendingDb,
  SPEND_USER,
} from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('plaidSync.test: CI=true but DB gate is off');
}

const CARD: PlaidAccount = {
  account_id: 'acc_card_1',
  name: 'Example Visa',
  mask: '1111',
  type: 'credit',
  subtype: 'credit card',
  balances: { current: 120.5, iso_currency_code: 'CAD' },
};
const CHEQUING: PlaidAccount = { account_id: 'acc_chq', mask: '9999', type: 'depository', subtype: 'checking', balances: { iso_currency_code: 'CAD' } };
const BROKERAGE: PlaidAccount = { account_id: 'acc_inv', mask: '7777', type: 'investment', subtype: 'tfsa', balances: { iso_currency_code: 'CAD' } };

function txn(id: string, amount: number, extra: Partial<PlaidTransaction> = {}): PlaidTransaction {
  return {
    transaction_id: id,
    account_id: CARD.account_id,
    amount,
    iso_currency_code: 'CAD',
    date: daysAgo(1),
    name: 'EXAMPLE GROCER #12',
    merchant_name: 'Example Grocer',
    pending: false,
    personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' },
    ...extra,
  };
}

function page(p: Partial<PlaidSyncPage>): PlaidSyncPage {
  return { added: [], modified: [], removed: [], next_cursor: 'c', has_more: false, accounts: [CARD], ...p };
}

/** Mock client that serves pages keyed by the incoming cursor. */
function mockClient(pages: Record<string, PlaidSyncPage | Error>): PlaidSyncClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    transactionsSync: async (req) => {
      const key = req.cursor ?? '';
      calls.push(key);
      const p = pages[key];
      if (!p) throw new Error(`no page for cursor ${key}`);
      if (p instanceof Error) throw p;
      return { data: p };
    },
  };
}

function plaidError(code: string): Error {
  return Object.assign(new Error('plaid'), { response: { data: { error_code: code } } });
}

describe('fetchAllChanges', () => {
  it('follows has_more and returns the final cursor', async () => {
    const client = mockClient({
      '': page({ added: [txn('t1', 5)], next_cursor: 'c1', has_more: true }),
      c1: page({ added: [txn('t2', 6)], modified: [txn('t1', 5.5)], next_cursor: 'c2', has_more: true }),
      c2: page({ removed: [{ transaction_id: 't0' }], next_cursor: 'c3', has_more: false }),
    });
    const out = await fetchAllChanges(client, 'tok', null);
    expect(client.calls).toEqual(['', 'c1', 'c2']);
    expect(out.added.map((t) => t.transaction_id)).toEqual(['t1', 't2']);
    expect(out.modified).toHaveLength(1);
    expect(out.removed).toEqual([{ transaction_id: 't0' }]);
    expect(out.nextCursor).toBe('c3');
    expect(out.accounts).toEqual([CARD]);
  });

  it('restarts from the original cursor on mutation during pagination', async () => {
    let failed = false;
    const calls: string[] = [];
    const client: PlaidSyncClient = {
      transactionsSync: async (req) => {
        calls.push(req.cursor ?? '');
        if (req.cursor === 'start') return { data: page({ added: [txn('t1', 1)], next_cursor: 'mid', has_more: true }) };
        if (req.cursor === 'mid' && !failed) {
          failed = true;
          throw plaidError('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION');
        }
        return { data: page({ added: [txn('t2', 2)], next_cursor: 'end' }) };
      },
    };
    const out = await fetchAllChanges(client, 'tok', 'start');
    expect(calls).toEqual(['start', 'mid', 'start', 'mid']);
    // No duplicates from the abandoned first pass.
    expect(out.added.map((t) => t.transaction_id)).toEqual(['t1', 't2']);
    expect(out.nextCursor).toBe('end');
  });

  it('rethrows other errors', async () => {
    const client = mockClient({ '': plaidError('ITEM_LOGIN_REQUIRED') });
    await expect(fetchAllChanges(client, 'tok', null)).rejects.toThrow('plaid');
  });
});

describe('mapPlaidTransaction', () => {
  it('positive amount is a purchase (debit)', () => {
    const r = mapPlaidTransaction(txn('t', 12.345));
    expect(r).toMatchObject({ amount: 12.35, transactionType: 'debit', spendKind: 'purchase', category: 'groceries', categorySource: 'plaid', merchant: 'Example Grocer' });
  });

  it('negative amount is a refund (credit)', () => {
    expect(mapPlaidTransaction(txn('t', -8))).toMatchObject({ amount: 8, transactionType: 'credit', spendKind: 'refund' });
  });

  it('a payment to the card is not spend', () => {
    const r = mapPlaidTransaction(
      txn('t', -500, { name: 'PAYMENT - THANK YOU', merchant_name: null, personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }),
    );
    expect(r).toMatchObject({ spendKind: 'payment', transactionType: 'credit', category: 'other' });
    const out = mapPlaidTransaction(txn('t', 50, { personal_finance_category: { primary: 'TRANSFER_OUT' } }));
    expect(out.spendKind).toBe('other');
  });

  describe('chequing and savings accounts', () => {
    const pfc = (primary: string, detailed: string | null = null) => ({ personal_finance_category: { primary, detailed } });

    it('a debit purchase counts as spend', () => {
      expect(mapPlaidTransaction(txn('t', 20), new Map(), 'checking')).toMatchObject({ spendKind: 'purchase', category: 'groceries' });
    });

    it('a credit card payment from chequing is not spend (no double count)', () => {
      const r = mapPlaidTransaction(txn('t', 500, pfc('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT')), new Map(), 'checking');
      expect(r).toMatchObject({ spendKind: 'other', category: 'other' });
      // No detail from Plaid: stay on the safe side.
      expect(mapPlaidTransaction(txn('t', 500, pfc('LOAN_PAYMENTS')), new Map(), 'checking').spendKind).toBe('other');
    });

    it('transfers in and out are not spend', () => {
      expect(mapPlaidTransaction(txn('t', 300, pfc('TRANSFER_OUT', 'TRANSFER_OUT_SAVINGS')), new Map(), 'checking').spendKind).toBe('other');
      expect(mapPlaidTransaction(txn('t', -300, pfc('TRANSFER_IN', 'TRANSFER_IN_SAVINGS')), new Map(), 'savings').spendKind).toBe('other');
    });

    it('a mortgage payment counts as spend under housing', () => {
      const r = mapPlaidTransaction(
        txn('t', 1800, { name: 'MORTGAGE PMT', merchant_name: null, ...pfc('LOAN_PAYMENTS', 'LOAN_PAYMENTS_MORTGAGE_PAYMENT') }),
        new Map(),
        'checking',
      );
      expect(r).toMatchObject({ spendKind: 'purchase', category: 'housing' });
    });

    it('pay and interest are not refunds; a categorised refund is', () => {
      expect(mapPlaidTransaction(txn('t', -2500, pfc('INCOME', 'INCOME_WAGES')), new Map(), 'checking').spendKind).toBe('income');
      expect(mapPlaidTransaction(txn('t', -10, { personal_finance_category: null }), new Map(), 'checking').spendKind).toBe('other');
      expect(mapPlaidTransaction(txn('t', -10), new Map(), 'checking').spendKind).toBe('refund');
    });
  });

  it('maps Plaid account types to ours', () => {
    expect(trackedAccountType({ type: 'credit', subtype: 'credit card' })).toBe('credit_card');
    expect(trackedAccountType({ type: 'depository', subtype: 'checking' })).toBe('checking');
    expect(trackedAccountType({ type: 'depository', subtype: 'savings' })).toBe('savings');
    expect(trackedAccountType({ type: 'investment', subtype: 'tfsa' })).toBeNull();
    expect(trackedAccountType({ type: 'loan', subtype: 'mortgage' })).toBeNull();
  });

  it('uses authorized_date when present and applies overrides', () => {
    const r = mapPlaidTransaction(txn('t', 3, { authorized_date: '2026-12-01', date: '2026-12-03' }), new Map([['EXAMPLE GROCER', 'home']]));
    expect(r.date).toBe('2026-12-01');
    expect(r).toMatchObject({ category: 'home', categorySource: 'user' });
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('syncPlaidItem (DB)', () => {
  let c: Awaited<ReturnType<typeof openSpendingDb>>;

  beforeEach(async () => {
    c = await openSpendingDb();
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('upserts added/modified, deletes removed, stores the cursor', async () => {
    const itemId = await insertPlaidItem(c, SPEND_USER.A, 'item-spend-a');
    const db = asDb(c);
    const [item] = await loadTransactionItems(db, SPEND_USER.A);
    const first = mockClient({
      '': page({
        added: [
          txn('t1', 10),
          txn('t2', -4),
          txn('t3', 7, { pending: true }),
          // Paying the card from chequing: stored, but never counted as spend.
          txn('tp', 99, {
            account_id: CHEQUING.account_id,
            personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' },
          }),
          txn('tx', 50, { account_id: BROKERAGE.account_id }),
        ],
        accounts: [CARD, CHEQUING, BROKERAGE],
        next_cursor: 'cur1',
      }),
    });
    expect(await syncPlaidItem(db, first, item!)).toEqual({ added: 4, modified: 0, removed: 0 });

    const accounts = await c.query(
      `SELECT account_number_last4, currency, account_type, plaid_account_id FROM bank_accounts WHERE user_id = $1 ORDER BY plaid_account_id`,
      [SPEND_USER.A],
    );
    expect(accounts.rows).toEqual([
      { account_number_last4: '1111', currency: 'CAD', account_type: 'credit_card', plaid_account_id: 'acc_card_1' },
      { account_number_last4: '9999', currency: 'CAD', account_type: 'checking', plaid_account_id: 'acc_chq' },
    ]);

    const [item2] = await loadTransactionItems(db, SPEND_USER.A);
    expect(item2!.transactions_cursor).toBe('cur1');

    const second = mockClient({
      cur1: page({
        modified: [txn('t1', 11)],
        removed: [{ transaction_id: 't3' }],
        added: [txn('t4', 2)],
        next_cursor: 'cur2',
      }),
    });
    expect(await syncPlaidItem(db, second, item2!)).toEqual({ added: 1, modified: 1, removed: 1 });

    const rows = await c.query(
      `SELECT external_id, amount::float8 AS amount, transaction_type, spend_kind, pending, source, category
         FROM bank_transactions WHERE user_id = $1 ORDER BY external_id`,
      [SPEND_USER.A],
    );
    expect(rows.rows).toEqual([
      { external_id: 't1', amount: 11, transaction_type: 'debit', spend_kind: 'purchase', pending: false, source: 'plaid', category: 'groceries' },
      { external_id: 't2', amount: 4, transaction_type: 'credit', spend_kind: 'refund', pending: false, source: 'plaid', category: 'groceries' },
      { external_id: 't4', amount: 2, transaction_type: 'debit', spend_kind: 'purchase', pending: false, source: 'plaid', category: 'groceries' },
      { external_id: 'tp', amount: 99, transaction_type: 'debit', spend_kind: 'other', pending: false, source: 'plaid', category: 'other' },
    ]);
    const status = await c.query(`SELECT status, error_code, last_sync IS NOT NULL AS synced FROM plaid_items WHERE id = $1`, [itemId]);
    expect(status.rows[0]).toEqual({ status: 'active', error_code: null, synced: true });
  });

  it('keeps a user-chosen category when Plaid modifies the row', async () => {
    await insertPlaidItem(c, SPEND_USER.A, 'item-spend-a2');
    const db = asDb(c);
    const [item] = await loadTransactionItems(db, SPEND_USER.A);
    await syncPlaidItem(db, mockClient({ '': page({ added: [txn('u1', 10)], next_cursor: 'k1' }) }), item!);
    await c.query(`UPDATE bank_transactions SET category = 'home', category_source = 'user' WHERE external_id = 'u1'`);
    const [again] = await loadTransactionItems(db, SPEND_USER.A);
    await syncPlaidItem(db, mockClient({ k1: page({ modified: [txn('u1', 12)], next_cursor: 'k2' }) }), again!);
    const r = await c.query(`SELECT category, category_source, amount::float8 AS amount FROM bank_transactions WHERE external_id = 'u1'`);
    expect(r.rows[0]).toEqual({ category: 'home', category_source: 'user', amount: 12 });
  });

  it('one failing item does not stop the others and records the error', async () => {
    const good = await insertPlaidItem(c, SPEND_USER.A, 'item-good');
    const bad = await insertPlaidItem(c, SPEND_USER.B, 'item-bad');
    const legacy = await insertPlaidItem(c, SPEND_USER.B, 'item-legacy', null);
    const db = asDb(c);
    const calls: string[] = [];
    const client: PlaidSyncClient = {
      transactionsSync: async (req) => {
        calls.push(req.access_token);
        if (calls.length === 2) throw plaidError('ITEM_LOGIN_REQUIRED');
        return { data: page({ added: [txn(`g${calls.length}`, 1)], next_cursor: 'n' }) };
      },
    };
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await syncAllTransactionItems(db, client);
    errorSpy.mockRestore();
    // Other suites' items may exist; at least our two transactions items ran.
    expect(result.failedItems).toBeGreaterThanOrEqual(1);
    const rows = await c.query(
      `SELECT id, status, error_code FROM plaid_items WHERE id = ANY($1::int[]) ORDER BY id`,
      [[good, bad, legacy]],
    );
    const byId = Object.fromEntries(rows.rows.map((r) => [Number(r.id), r]));
    expect(byId[good]).toMatchObject({ status: 'active' });
    expect(byId[bad]).toMatchObject({ status: 'login_required', error_code: 'ITEM_LOGIN_REQUIRED' });
    // Legacy investments item (products NULL) is never touched.
    expect(byId[legacy]).toMatchObject({ status: 'active', error_code: null });
  });
});
