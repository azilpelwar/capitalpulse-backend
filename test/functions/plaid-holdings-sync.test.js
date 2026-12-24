/**
 * Investments holdings sync (POST /plaid exchange_token, sync_holdings, sync_all).
 * Plaid SDK and DB pool are mocked; no network or database.
 *
 * Regression: on 2026-12-20 a Wealthsimple link returned 43 holdings and
 * all 43 were skipped ("no matching account"), because exchange_token passed
 * the sync account objects without plaid_account_id.
 */

const mockPlaid = {
  linkTokenCreate: jest.fn(),
  itemPublicTokenExchange: jest.fn(),
  itemGet: jest.fn(),
  institutionsGetById: jest.fn(),
  accountsGet: jest.fn(),
  investmentsHoldingsGet: jest.fn(),
  investmentsTransactionsGet: jest.fn(async () => ({
    data: { investment_transactions: [], securities: [], total_investment_transactions: 0 },
  })),
  itemRemove: jest.fn(),
};

jest.mock('plaid', () => ({
  Configuration: jest.fn(),
  PlaidEnvironments: { sandbox: 'https://sandbox.example.test' },
  PlaidApi: jest.fn(() => mockPlaid),
}));

const mockClient = { query: jest.fn(), release: jest.fn() };
const mockPool = { query: jest.fn(), connect: jest.fn(async () => mockClient) };
jest.mock('../../src/database/connection', () => ({
  getPool: () => mockPool,
  queryOne: jest.fn(),
  query: jest.fn(),
}));

jest.mock('../../src/database/models/portfolios', () => ({
  getOrCreateDefaultPortfolio: jest.fn(async () => ({ id: 77 })),
}));

jest.mock('../../src/shared/token-crypto', () => ({
  encryptToken: jest.fn(async (t) => `enc:${t}`),
  decryptToken: jest.fn(async (t) => String(t).replace(/^enc:/, '')),
}));

const { handler } = require('../../src/functions/plaid-integration/index');

const USER = 'user_ws';

function event(body) {
  return {
    httpMethod: 'POST',
    headers: {},
    body: JSON.stringify(body),
    requestContext: { authorizer: { userId: USER } },
  };
}

/**
 * Tiny in-memory stand-in for the tables the holdings path touches.
 * Routes on SQL text; anything else returns no rows.
 */
function fakeDb({ items = [], accounts = [], holdings = [] } = {}) {
  const db = { items, accounts, holdings, cash: [], nextAccountId: 5, nextItemId: 3 };
  mockClient.query.mockImplementation(async (text, params = []) => {
    const sql = String(text).replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
    if (sql.startsWith('INSERT INTO plaid_items')) {
      const row = {
        id: db.nextItemId++, user_id: params[0], plaid_item_id: params[1],
        institution_name: params[2], institution_id: params[3], access_token: params[4],
        status: params[5], products: null,
      };
      db.items.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('SELECT * FROM plaid_items WHERE id')) {
      return { rows: db.items.filter((i) => String(i.id) === String(params[0])) };
    }
    if (sql.startsWith('SELECT id, products, institution_name FROM plaid_items WHERE user_id = $1 AND institution_id = $2')) {
      return { rows: db.items.filter((i) => i.user_id === params[0] && i.institution_id === params[1]) };
    }
    if (sql.startsWith('SELECT account_name, account_type, mask FROM plaid_accounts WHERE plaid_item_id')) {
      return { rows: db.accounts.filter((a) => String(a.plaid_item_id) === String(params[0])) };
    }
    if (sql.startsWith('UPDATE plaid_accounts SET account_type')) {
      const acc = db.accounts.find((a) => a.id === params[0]);
      if (acc) acc.account_type = params[1];
      return { rows: [], rowCount: acc ? 1 : 0 };
    }
    if (sql.startsWith('SELECT * FROM plaid_items WHERE user_id')) {
      return { rows: db.items.filter((i) => i.user_id === params[0]) };
    }
    if (sql.startsWith('INSERT INTO plaid_accounts')) {
      const row = {
        id: db.nextAccountId++, plaid_item_id: params[0], plaid_account_id: params[1],
        account_name: params[2], account_type: params[3], mask: params[4], currency: params[5],
      };
      db.accounts.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('SELECT * FROM plaid_accounts WHERE plaid_item_id')) {
      return { rows: db.accounts.filter((a) => String(a.plaid_item_id) === String(params[0])) };
    }
    if (sql.startsWith('INSERT INTO holdings')) {
      const [user_id, , symbol, , shares, , , currency, , plaid_account_id, account_name] = params;
      const existing = db.holdings.find(
        (h) => h.user_id === user_id && h.symbol === symbol && h.plaid_account_id === plaid_account_id,
      );
      if (existing) {
        Object.assign(existing, { shares, currency, account_name, current_price: params[6], current_value: params[13] });
        return { rows: [{ id: existing.id, inserted: false }] };
      }
      const row = { id: db.holdings.length + 1, user_id, symbol, shares, currency, plaid_account_id, account_name, broker_source: 'plaid', current_price: params[6], current_value: params[13], isin: params[15] };
      db.holdings.push(row);
      return { rows: [{ id: row.id, inserted: true }] };
    }
    if (sql.startsWith('DELETE FROM holdings WHERE plaid_account_id = $1 AND user_id = $2 AND broker_source')) {
      const [accId, userId, keep] = params;
      const before = db.holdings.length;
      db.holdings = db.holdings.filter(
        (h) => !(h.plaid_account_id === accId && h.user_id === userId && !keep.includes(h.symbol)),
      );
      return { rows: [], rowCount: before - db.holdings.length };
    }
    if (sql.startsWith('INSERT INTO bank_accounts')) {
      const [, user_id, bank_name, account_type, last4, currency, balance, meta, plaid_account_id] = params;
      const existing = db.cash.find((c) => c.user_id === user_id && c.plaid_account_id === plaid_account_id);
      const row = { user_id, bank_name, account_type, last4, currency, balance, meta: JSON.parse(meta), plaid_account_id, is_active: true };
      if (existing) Object.assign(existing, row);
      else db.cash.push(row);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT * FROM plaid_items WHERE COALESCE(status')) {
      return { rows: db.items.filter((i) => ['active', 'error'].includes(i.status || 'active')) };
    }
    if (sql.startsWith('UPDATE plaid_items SET status = $2, error_code = $3')) {
      const item = db.items.find((i) => i.id === params[0]);
      if (item) Object.assign(item, { status: params[1], error_code: params[2] });
      return { rows: [], rowCount: item ? 1 : 0 };
    }
    if (sql.startsWith('UPDATE plaid_items SET last_sync = CURRENT_TIMESTAMP')) {
      const item = db.items.find((i) => i.id === params[0]);
      if (item) Object.assign(item, { status: ['error', 'login_required'].includes(item.status) ? 'active' : item.status, error_code: null, synced: true });
      return { rows: [], rowCount: item ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO account_reported_totals')) {
      db.reported = (db.reported || []).concat([{ ref: params[1], label: params[2], currency: params[3], value: params[4] }]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE bank_accounts SET is_active = false')) {
      db.cashDeactivations = (db.cashDeactivations || []).concat([params]);
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  });
  return db;
}

// Wealthsimple-shaped link: 2 investment accounts + 1 cash account Plaid also returns.
const PLAID_ACCOUNTS = [
  { account_id: 'fhsaACCT', name: 'Self-directed FHSA', type: 'investment', subtype: 'brokerage', mask: '4444', balances: { iso_currency_code: 'CAD' } },
  { account_id: 'pgqj9XEN', name: 'TFSA', type: 'investment', subtype: 'tfsa', mask: '1111', balances: { iso_currency_code: 'CAD' } },
  { account_id: 'nomVgqOK', name: 'RRSP', type: 'investment', subtype: 'rrsp', mask: '2222', balances: { iso_currency_code: 'CAD' } },
  { account_id: 'cashACCT', name: 'Cash', type: 'depository', subtype: 'checking', mask: '3333', balances: { iso_currency_code: 'CAD' } },
];
const SECURITIES = [
  { security_id: 's-xeqt', ticker_symbol: 'XEQT', name: 'iShares Core Equity', iso_currency_code: 'CAD' },
  { security_id: 's-vfv', ticker_symbol: 'VFV', name: 'Vanguard S&P 500', iso_currency_code: 'CAD' },
];
const HOLDINGS = [
  { account_id: 'pgqj9XEN', security_id: 's-xeqt', quantity: 10, institution_price: 30, cost_basis: 250, iso_currency_code: 'CAD' },
  { account_id: 'nomVgqOK', security_id: 's-vfv', quantity: 5, institution_price: 140, cost_basis: 600, iso_currency_code: null },
];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockPlaid.itemPublicTokenExchange.mockResolvedValue({ data: { access_token: 'access-prod-ws', item_id: 'J8Yx' } });
  mockPlaid.itemGet.mockResolvedValue({ data: { item: { institution_id: 'ins_ws' } } });
  mockPlaid.institutionsGetById.mockResolvedValue({ data: { institution: { name: 'Wealthsimple' } } });
  mockPlaid.accountsGet.mockResolvedValue({ data: { accounts: PLAID_ACCOUNTS } });
  mockPlaid.investmentsHoldingsGet.mockResolvedValue({ data: { holdings: HOLDINGS, securities: SECURITIES } });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('exchange_token initial holdings sync', () => {
  it('matches holdings to the new accounts instead of skipping all of them', async () => {
    const db = fakeDb();
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    const body = JSON.parse(res.body);

    expect(res.statusCode).toBe(200);
    expect(db.accounts.map((a) => a.plaid_account_id)).toEqual(['fhsaACCT', 'pgqj9XEN', 'nomVgqOK']); // cash account filtered
    expect(body.initialSync).toMatchObject({ success: true, synced: 2 });
    expect(db.holdings.map((h) => h.symbol).sort()).toEqual(['VFV', 'XEQT']);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('no matching account'));
    // Response shape for the web app is unchanged.
    expect(body.accounts[1]).toEqual({ id: 6, name: 'TFSA', type: 'tfsa', mask: '1111' });
  });

  it('uses the security or account currency when the holding has none (not USD)', async () => {
    const db = fakeDb();
    await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    expect(db.holdings.find((h) => h.symbol === 'VFV').currency).toBe('CAD');
  });
});

describe('sync_holdings (Sync button)', () => {
  function linkedDb(extraHoldings = []) {
    return fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null }],
      accounts: [
        { id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' },
        { id: 6, plaid_item_id: 3, plaid_account_id: 'nomVgqOK', account_name: 'RRSP', currency: 'CAD' },
      ],
      holdings: extraHoldings,
    });
  }

  it('re-runs the holdings sync for an already linked item', async () => {
    const db = linkedDb();
    const res = await handler(event({ action: 'sync_holdings', item_id: '3' }));
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body).toMatchObject({ success: true, accounts_synced: 2, holdingsSynced: 2 });
    expect(mockPlaid.investmentsHoldingsGet).toHaveBeenCalledWith({ access_token: 'access-prod-ws' });
    expect(db.holdings).toHaveLength(2);
  });

  it('removes a position Plaid no longer returns (sold)', async () => {
    const db = linkedDb([
      { id: 99, user_id: USER, symbol: 'SHOP', shares: 3, plaid_account_id: 5, broker_source: 'plaid' },
    ]);
    const res = await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(JSON.parse(res.body).sync.holdingsRemoved).toBe(1);
    expect(db.holdings.map((h) => h.symbol).sort()).toEqual(['VFV', 'XEQT']);
  });

  it('refuses a spending (transactions-only) item instead of calling Plaid investments', async () => {
    fakeDb({ items: [{ id: 4, user_id: USER, institution_name: 'RBC', access_token: 'enc:a', products: ['transactions'] }] });
    const res = await handler(event({ action: 'sync_holdings', item_id: '4' }));
    expect(res.statusCode).toBe(400);
    expect(mockPlaid.investmentsHoldingsGet).not.toHaveBeenCalled();
  });

  it("does not sync another user's item", async () => {
    fakeDb({ items: [{ id: 3, user_id: 'someone_else', institution_name: 'W', access_token: 'enc:a', products: null }] });
    const res = await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(res.statusCode).toBe(500);
    expect(mockPlaid.investmentsHoldingsGet).not.toHaveBeenCalled();
  });
});

describe('sync_all', () => {
  it('keeps syncing other institutions when one fails', async () => {
    const db = fakeDb({
      items: [
        { id: 2, user_id: USER, institution_name: 'Broken', access_token: 'enc:bad', products: ['investments'] },
        { id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null },
      ],
      accounts: [{ id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' }],
    });
    mockPlaid.investmentsHoldingsGet.mockImplementation(async ({ access_token }) => {
      if (access_token === 'bad') throw Object.assign(new Error('login'), { response: { data: { error_code: 'ITEM_LOGIN_REQUIRED' } } });
      return { data: { holdings: HOLDINGS, securities: SECURITIES } };
    });
    const res = await handler(event({ action: 'sync_all' }));
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body.items_synced).toBe(1);
    expect(db.holdings.map((h) => h.symbol)).toEqual(['XEQT']);
  });
});

describe('cash balances (chequing/savings on the same login)', () => {
  it('stores the depository account from exchange_token without a second accounts call', async () => {
    const db = fakeDb();
    await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    expect(db.cash).toEqual([
      expect.objectContaining({
        plaid_account_id: 'cashACCT', account_type: 'checking', currency: 'CAD', bank_name: 'Wealthsimple',
        meta: expect.objectContaining({ feature: 'cash', accountName: 'Cash' }),
      }),
    ]);
    expect(mockPlaid.accountsGet).toHaveBeenCalledTimes(1);
  });

  it('an existing investments link picks up cash on Sync (no re-link), with currency and balance', async () => {
    mockPlaid.accountsGet.mockResolvedValue({ data: { accounts: [
      ...PLAID_ACCOUNTS.slice(1, 3),
      { account_id: 'usdCHQ', name: 'USD Chequing', type: 'depository', subtype: 'checking', mask: '7777', balances: { current: 120.5, iso_currency_code: 'USD' } },
      { account_id: 'savACCT', name: 'Savings', type: 'depository', subtype: 'savings', mask: '8888', balances: { current: 8016, iso_currency_code: 'CAD' } },
      { account_id: 'visa', name: 'Visa', type: 'credit', subtype: 'credit card', mask: '9999', balances: { current: 900, iso_currency_code: 'CAD' } },
    ] } });
    const db = fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null }],
      accounts: [{ id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' }],
    });
    const res = await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).sync.cashAccountsSynced).toBe(2);
    expect(db.cash.map((c) => [c.plaid_account_id, c.account_type, c.currency, c.balance])).toEqual([
      ['usdCHQ', 'checking', 'USD', 120.5],
      ['savACCT', 'savings', 'CAD', 8016],
    ]); // the credit card is a liability, never cash
  });

  it('a failing accounts call does not fail the holdings sync', async () => {
    mockPlaid.accountsGet.mockRejectedValue(Object.assign(new Error('x'), { response: { data: { error_code: 'INTERNAL_SERVER_ERROR' } } }));
    const db = fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null }],
      accounts: [{ id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' }],
    });
    const res = await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).holdingsSynced).toBe(1);
    expect(db.cash).toEqual([]);
  });

  it('disconnect stops counting cash from an investments link', async () => {
    const db = fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:a', products: null }],
    });
    const res = await handler(event({ action: 'disconnect', item_id: '3' }));
    expect(res.statusCode).toBe(200);
    expect(db.cashDeactivations).toEqual([[USER, '3']]);
  });
});

describe('account type', () => {
  it('stores FHSA from the account name when Plaid says only "brokerage"', async () => {
    const db = fakeDb();
    await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    expect(db.accounts.find((a) => a.plaid_account_id === 'fhsaACCT').account_type).toBe('fhsa');
  });

  it('fixes an FHSA already stored as brokerage on the next sync', async () => {
    const db = fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:a', products: null }],
      accounts: [{ id: 7, plaid_item_id: 3, plaid_account_id: 'fhsaACCT', account_name: 'Self-directed FHSA', account_type: 'brokerage', currency: 'CAD' }],
    });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.accounts[0].account_type).toBe('fhsa');
  });
});

describe('US stocks in a CAD account (Wealthsimple values were 20-30% low)', () => {
  it('stores US listings in USD and keeps a same-ticker CAD CDR separate', async () => {
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: {
        securities: [
          { security_id: 's-amzn', ticker_symbol: 'AMZN', iso_currency_code: 'USD', market_identifier_code: 'XNAS' },
          { security_id: 's-amzn-cdr', ticker_symbol: 'AMZN', iso_currency_code: 'CAD', market_identifier_code: null },
          { security_id: 's-zmmk', ticker_symbol: 'ZMMK', iso_currency_code: 'CAD', market_identifier_code: 'XTSE' },
        ],
        holdings: [
          { account_id: 'nomVgqOK', security_id: 's-amzn', quantity: 2.4193, institution_price: 266.18, iso_currency_code: 'CAD' },
          { account_id: 'nomVgqOK', security_id: 's-amzn-cdr', quantity: 5, institution_price: 30, iso_currency_code: 'CAD' },
          { account_id: 'nomVgqOK', security_id: 's-zmmk', quantity: 201, institution_price: 49.89, iso_currency_code: 'CAD' },
        ],
      },
    });
    const db = fakeDb();
    await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    const bySymbol = Object.fromEntries(db.holdings.map((h) => [h.symbol, h.currency]));
    expect(bySymbol).toEqual({ AMZN: 'USD', 'AMZN.NE': 'CAD', 'ZMMK.TO': 'CAD' });
  });
});

describe('duplicate links', () => {
  function existingWealthsimple() {
    return fakeDb({
      items: [{ id: 3, user_id: USER, institution_id: 'ins_ws', institution_name: 'Wealthsimple', access_token: 'enc:a', products: null }],
      accounts: [{ id: 5, plaid_item_id: 3, plaid_account_id: 'old-tfsa', account_name: 'TFSA', account_type: 'tfsa', mask: '1111', currency: 'CAD' }],
    });
  }

  it('refuses accounts that are already connected, and removes the new Plaid item', async () => {
    const db = existingWealthsimple();
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).message).toMatch(/disconnect the existing connection/i);
    expect(mockPlaid.itemRemove).toHaveBeenCalledWith({ access_token: 'access-prod-ws' });
    expect(db.items).toHaveLength(1);
    expect(mockPlaid.investmentsHoldingsGet).not.toHaveBeenCalled();
  });

  it("lets a second person's login at the same institution through", async () => {
    const db = existingWealthsimple();
    mockPlaid.accountsGet.mockResolvedValue({ data: { accounts: [
      { account_id: 'wife-tfsa', name: 'TFSA', type: 'investment', subtype: 'tfsa', mask: '9999', balances: { iso_currency_code: 'CAD' } },
    ] } });
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    expect(res.statusCode).toBe(200);
    expect(db.items).toHaveLength(2);
    expect(mockPlaid.itemRemove).not.toHaveBeenCalled();
  });

  it("does not compare against another user's connections", async () => {
    const db = existingWealthsimple();
    db.items[0].user_id = 'someone_else';
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-x' }));
    expect(res.statusCode).toBe(200);
  });
});

describe('holdings are never dropped or deleted without evidence', () => {
  function linkedDb(holdings = []) {
    return fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null, status: 'active' }],
      accounts: [
        { id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' },
        { id: 6, plaid_item_id: 3, plaid_account_id: 'nomVgqOK', account_name: 'RRSP', currency: 'CAD' },
      ],
      holdings,
    });
  }
  const held = (symbol, account) => ({ id: 90 + account, user_id: USER, symbol, shares: 3, plaid_account_id: account, broker_source: 'plaid' });

  it('keeps a position that has no ticker, under a code from its ISIN, with its value', async () => {
    const db = linkedDb();
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: {
        holdings: [{ account_id: 'pgqj9XEN', security_id: 's-gic', quantity: 1, institution_price: 5000, institution_value: 5000, cost_basis: 5000, iso_currency_code: 'CAD' }],
        securities: [{ security_id: 's-gic', ticker_symbol: null, name: 'One-year GIC', isin: 'CA0000000001', iso_currency_code: 'CAD' }],
      },
    });
    const res = await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(JSON.parse(res.body).holdingsSynced).toBe(1);
    expect(db.holdings).toEqual([expect.objectContaining({ symbol: 'SEC:CA0000000001', current_value: 5000, isin: 'CA0000000001' })]);
  });

  it('keeps a position whose security details are missing from the answer', async () => {
    const db = linkedDb();
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: { holdings: [{ account_id: 'pgqj9XEN', security_id: 's-unknown', quantity: 2, institution_price: 10, iso_currency_code: 'CAD' }], securities: [] },
    });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.holdings.map((h) => h.symbol)).toEqual(['SEC:s-unknown']);
  });

  it('an answer that leaves an account out never deletes that account\'s holdings', async () => {
    const db = linkedDb([held('SHOP', 5), held('BNS', 6)]);
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: {
        accounts: [{ account_id: 'pgqj9XEN', balances: { current: 300, iso_currency_code: 'CAD' } }],
        holdings: [HOLDINGS[0]],
        securities: SECURITIES,
      },
    });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    // TFSA was answered: SHOP is gone, XEQT is in. RRSP was not: BNS stays.
    expect(db.holdings.map((h) => h.symbol).sort()).toEqual(['BNS', 'XEQT']);
  });

  it('an account Plaid answers for with no positions is emptied (everything was sold)', async () => {
    const db = linkedDb([held('SHOP', 5)]);
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: { accounts: [{ account_id: 'pgqj9XEN', balances: { current: 0, iso_currency_code: 'CAD' } }], holdings: [], securities: [] },
    });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.holdings).toEqual([]);
  });

  it('an empty answer that names no account deletes nothing', async () => {
    const db = linkedDb([held('SHOP', 5)]);
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({ data: { holdings: [], securities: [] } });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.holdings.map((h) => h.symbol)).toEqual(['SHOP']);
  });

  it("stores what the institution says each account is worth, for the accuracy check", async () => {
    const db = linkedDb();
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: {
        accounts: [
          { account_id: 'pgqj9XEN', balances: { current: 300.5, iso_currency_code: 'CAD' } },
          { account_id: 'nomVgqOK', balances: { current: 700, iso_currency_code: 'CAD' } },
        ],
        holdings: HOLDINGS,
        securities: SECURITIES,
      },
    });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.reported).toEqual([
      { ref: '5', label: 'Wealthsimple TFSA', currency: 'CAD', value: 300.5 },
      { ref: '6', label: 'Wealthsimple RRSP', currency: 'CAD', value: 700 },
    ]);
  });

  it("uses the institution's value when it disagrees with units x price (bonds quoted per 100)", async () => {
    const db = linkedDb();
    mockPlaid.investmentsHoldingsGet.mockResolvedValue({
      data: {
        holdings: [{ account_id: 'pgqj9XEN', security_id: 's-bond', quantity: 1000, institution_price: 98.5, institution_value: 985, iso_currency_code: 'CAD' }],
        securities: [{ security_id: 's-bond', ticker_symbol: 'BONDX', name: 'A bond', iso_currency_code: 'CAD' }],
      },
    });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.holdings[0]).toMatchObject({ current_value: 985, current_price: 0.985 });
  });
});

describe('a sync that updated nothing is not reported as a success', () => {
  const loginRequired = () => { throw Object.assign(new Error('login'), { response: { data: { error_code: 'ITEM_LOGIN_REQUIRED' } } }); };

  it('sync_all says so, names the institution and marks the connection', async () => {
    const db = fakeDb({ items: [{ id: 2, user_id: USER, institution_name: 'Broken', access_token: 'enc:bad', products: ['investments'], status: 'active' }] });
    mockPlaid.investmentsHoldingsGet.mockImplementation(loginRequired);
    const body = JSON.parse((await handler(event({ action: 'sync_all' }))).body);
    expect(body).toMatchObject({ success: false, items_synced: 0, items_failed: 1, failed: [{ institution: 'Broken', needsLogin: true }] });
    expect(body.message).toContain('Not updated: Broken');
    expect(db.items[0]).toMatchObject({ status: 'login_required', error_code: 'ITEM_LOGIN_REQUIRED' });
  });

  it('a failed single sync marks the connection, and the next good sync clears it', async () => {
    const db = fakeDb({
      items: [{ id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null, status: 'active' }],
      accounts: [{ id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' }],
    });
    mockPlaid.investmentsHoldingsGet.mockRejectedValueOnce(new Error('network'));
    expect((await handler(event({ action: 'sync_holdings', item_id: '3' }))).statusCode).toBe(500);
    expect(db.items[0]).toMatchObject({ status: 'error', error_code: 'SYNC_FAILED' });

    expect((await handler(event({ action: 'sync_holdings', item_id: '3' }))).statusCode).toBe(200);
    expect(db.items[0]).toMatchObject({ status: 'active', error_code: null });
  });

  it("never marks another user's connection", async () => {
    const db = fakeDb({ items: [{ id: 3, user_id: 'someone_else', institution_name: 'W', access_token: 'enc:a', products: null, status: 'active' }] });
    await handler(event({ action: 'sync_holdings', item_id: '3' }));
    expect(db.items[0].status).toBe('active');
  });
});

describe('daily refresh (schedule)', () => {
  const context = { getRemainingTimeInMillis: () => 200000 };

  it('refreshes every investments connection and keeps going when one fails', async () => {
    const db = fakeDb({
      items: [
        { id: 2, user_id: 'user_a', institution_name: 'Broken', access_token: 'enc:bad', products: ['investments'], status: 'active' },
        { id: 3, user_id: USER, institution_name: 'Wealthsimple', access_token: 'enc:access-prod-ws', products: null, status: 'active' },
        { id: 4, user_id: USER, institution_name: 'Card', access_token: 'enc:card', products: ['transactions'], status: 'active' },
        { id: 5, user_id: USER, institution_name: 'Locked', access_token: 'enc:locked', products: null, status: 'login_required' },
      ],
      accounts: [{ id: 5, plaid_item_id: 3, plaid_account_id: 'pgqj9XEN', account_name: 'TFSA', currency: 'CAD' }],
    });
    mockPlaid.investmentsHoldingsGet.mockImplementation(async ({ access_token }) => {
      if (access_token === 'bad') throw new Error('down');
      return { data: { holdings: HOLDINGS, securities: SECURITIES } };
    });
    const result = await handler({ plaidJob: 'refresh' }, context);
    expect(result).toEqual({ items: 2, synced: 1, failed: 1, leftForNextRun: 0 });
    expect(mockPlaid.investmentsHoldingsGet).toHaveBeenCalledTimes(2);
    expect(db.items.find((i) => i.id === 2).status).toBe('error');
    expect(db.holdings.map((h) => h.symbol)).toEqual(['XEQT']);
  });

  it('stops before the time runs out and leaves the rest for the next run', async () => {
    fakeDb({ items: [{ id: 3, user_id: USER, institution_name: 'W', access_token: 'enc:a', products: null, status: 'active' }] });
    const result = await handler({ plaidJob: 'refresh' }, { getRemainingTimeInMillis: () => 1000 });
    expect(result).toMatchObject({ items: 1, synced: 0, leftForNextRun: 1 });
    expect(mockPlaid.investmentsHoldingsGet).not.toHaveBeenCalled();
  });

  it('cannot be started through the API', async () => {
    fakeDb();
    const res = await handler({ ...event({ action: 'nothing' }), plaidJob: 'refresh' });
    expect(res.statusCode).not.toBe(200);
    expect(mockPlaid.investmentsHoldingsGet).not.toHaveBeenCalled();
  });
});
