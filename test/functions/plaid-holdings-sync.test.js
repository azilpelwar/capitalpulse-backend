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
  const db = { items, accounts, holdings, nextAccountId: 5, nextItemId: 3 };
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
        Object.assign(existing, { shares, currency, account_name });
        return { rows: [{ id: existing.id, inserted: false }] };
      }
      const row = { id: db.holdings.length + 1, user_id, symbol, shares, currency, plaid_account_id, account_name, broker_source: 'plaid' };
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
    return { rows: [], rowCount: 0 };
  });
  return db;
}

// Wealthsimple-shaped link: 2 investment accounts + 1 cash account Plaid also returns.
const PLAID_ACCOUNTS = [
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
    expect(db.accounts.map((a) => a.plaid_account_id)).toEqual(['pgqj9XEN', 'nomVgqOK']); // cash account filtered
    expect(body.initialSync).toMatchObject({ success: true, synced: 2 });
    expect(db.holdings.map((h) => h.symbol).sort()).toEqual(['VFV', 'XEQT']);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('no matching account'));
    // Response shape for the web app is unchanged.
    expect(body.accounts[0]).toEqual({ id: 5, name: 'TFSA', type: 'tfsa', mask: '1111' });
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
