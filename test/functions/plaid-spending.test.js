/**
 * POST /plaid with purpose 'spending' and the sync_transactions action.
 * Plaid SDK, DB pool and the compiled TS spending module are mocked; no
 * network or database. Existing behaviour without `purpose` must not change.
 */

const mockPlaid = {
  linkTokenCreate: jest.fn(),
  itemPublicTokenExchange: jest.fn(),
  itemGet: jest.fn(),
  institutionsGetById: jest.fn(),
  transactionsSync: jest.fn(),
  accountsGet: jest.fn(),
  itemRemove: jest.fn(),
};

jest.mock('plaid', () => ({
  Configuration: jest.fn(),
  PlaidEnvironments: { sandbox: 'https://sandbox.example.test' },
  PlaidApi: jest.fn(() => mockPlaid),
}));

const mockPool = { query: jest.fn(), connect: jest.fn() };
jest.mock('../../src/database/connection', () => ({
  getPool: () => mockPool,
  queryOne: jest.fn(),
  query: jest.fn(),
}));

const mockSpending = {
  initialSyncForItem: jest.fn(),
  syncTransactionsForUser: jest.fn(),
};
jest.mock(
  require('path').join(__dirname, '..', '..', 'dist', 'spending', 'plaidRouter.js'),
  () => mockSpending,
  { virtual: true },
);

const { handler } = require('../../src/functions/plaid-integration/index');

function event(body, userId = 'user_spend_a') {
  return {
    httpMethod: 'POST',
    headers: {},
    body: JSON.stringify(body),
    requestContext: { authorizer: { userId } },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('create_link_token', () => {
  it('purpose spending asks for transactions on cards and chequing/savings, CA+US, 90 days', async () => {
    mockPlaid.linkTokenCreate.mockResolvedValue({ data: { link_token: 'link-sandbox-x', expiration: '2026-12-15T04:00:00Z' } });
    const res = await handler(event({ action: 'create_link_token', purpose: 'spending' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ link_token: 'link-sandbox-x', expiration: '2026-12-15T04:00:00Z' });
    const req = mockPlaid.linkTokenCreate.mock.calls[0][0];
    expect(req.products).toEqual(['transactions']);
    expect(req.account_filters).toEqual({
      credit: { account_subtypes: ['credit card'] },
      depository: { account_subtypes: ['checking', 'savings'] },
    });
    expect(req.country_codes).toEqual(['CA', 'US']);
    expect(req.transactions).toEqual({ days_requested: 90 });
    expect(req.user).toEqual({ client_user_id: 'user_spend_a' });
  });

  it('without purpose keeps the investments link token', async () => {
    mockPlaid.linkTokenCreate.mockResolvedValue({ data: { link_token: 'link-inv', expiration: 'e' } });
    await handler(event({ action: 'create_link_token' }));
    const req = mockPlaid.linkTokenCreate.mock.calls[0][0];
    expect(req.products).toEqual(['investments']);
    expect(req.account_filters).toBeUndefined();
    expect(req.transactions).toBeUndefined();
  });
});

describe('create_link_token redirect_uri (OAuth banks on phones)', () => {
  const original = process.env.PLAID_REDIRECT_URI;
  afterEach(() => {
    if (original === undefined) delete process.env.PLAID_REDIRECT_URI;
    else process.env.PLAID_REDIRECT_URI = original;
  });

  it.each([['spending'], [undefined]])('sends PLAID_REDIRECT_URI when set (purpose %s)', async (purpose) => {
    process.env.PLAID_REDIRECT_URI = 'https://capitalpulse.app/connections';
    mockPlaid.linkTokenCreate.mockResolvedValue({ data: { link_token: 'l', expiration: 'e' } });
    await handler(event({ action: 'create_link_token', purpose }));
    expect(mockPlaid.linkTokenCreate.mock.calls[0][0].redirect_uri).toBe('https://capitalpulse.app/connections');
  });

  it.each([[''], ['   '], [undefined]])('omits redirect_uri when the env var is %p', async (value) => {
    if (value === undefined) delete process.env.PLAID_REDIRECT_URI;
    else process.env.PLAID_REDIRECT_URI = value;
    mockPlaid.linkTokenCreate.mockResolvedValue({ data: { link_token: 'l', expiration: 'e' } });
    await handler(event({ action: 'create_link_token', purpose: 'spending' }));
    await handler(event({ action: 'create_link_token' }));
    for (const [req] of mockPlaid.linkTokenCreate.mock.calls) {
      expect(req).not.toHaveProperty('redirect_uri');
    }
  });
});

describe('exchange_token purpose spending', () => {
  beforeEach(() => {
    mockPlaid.itemPublicTokenExchange.mockResolvedValue({ data: { access_token: 'access-sandbox-x', item_id: 'item-x' } });
    mockPlaid.itemGet.mockResolvedValue({ data: { item: { institution_id: 'ins_1' } } });
    mockPlaid.institutionsGetById.mockResolvedValue({ data: { institution: { name: 'Example Bank' } } });
    mockPlaid.accountsGet.mockResolvedValue({ data: { accounts: [
      { account_id: 'acc-card', name: 'Visa', type: 'credit', subtype: 'credit card', mask: '1234' },
    ] } });
    mockPool.query.mockImplementation(async (sql) =>
      (String(sql).includes('INSERT INTO plaid_items') ? { rows: [{ id: 42 }] } : { rows: [] }));
  });

  it('stores a transactions item and runs the initial sync, no holdings sync', async () => {
    mockSpending.initialSyncForItem.mockResolvedValue({ added: 3, modified: 0, removed: 0 });
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-sandbox-x', purpose: 'spending' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ success: true, message: 'Connected to Example Bank' });
    const [sql, params] = mockPool.query.mock.calls.find(([q]) => String(q).includes('INSERT INTO plaid_items'));
    expect(sql).toContain("ARRAY['transactions']");
    expect(params[0]).toBe('user_spend_a');
    // The access token is stored encrypted (AES-256-GCM), never in plaintext.
    expect(params[4]).toMatch(/^enc:v1:/);
    expect(JSON.stringify(params)).not.toContain('access-sandbox-x');
    const { decryptToken } = require('../../src/shared/token-crypto');
    await expect(decryptToken(params[4])).resolves.toBe('access-sandbox-x');
    expect(mockSpending.initialSyncForItem).toHaveBeenCalledWith(mockPool, 'user_spend_a', 42, expect.any(Object));
    expect(mockPool.connect).not.toHaveBeenCalled();
  });

  it('a failing initial sync does not fail the exchange', async () => {
    mockSpending.initialSyncForItem.mockRejectedValue(Object.assign(new Error('x'), { response: { data: { error_code: 'PRODUCT_NOT_READY' } } }));
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-sandbox-x', purpose: 'spending' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).success).toBe(true);
  });

  it('a Plaid failure returns a fixed message, not the upstream error', async () => {
    mockPlaid.itemPublicTokenExchange.mockRejectedValue(
      Object.assign(new Error('boom'), { response: { status: 400, data: { error_code: 'INVALID_PUBLIC_TOKEN', error_message: 'upstream detail' } } }),
    );
    const res = await handler(event({ action: 'exchange_token', public_token: 'bad', purpose: 'spending' }));
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('upstream detail');
    expect(JSON.parse(res.body).success).toBe(false);
  });

  it('refuses a card that is already connected and removes the new Plaid item', async () => {
    mockPool.query.mockImplementation(async (sql) => {
      const q = String(sql);
      if (q.includes('FROM plaid_items WHERE user_id = $1 AND institution_id')) {
        return { rows: [{ id: 7, products: ['transactions'], institution_name: 'Example Bank' }] };
      }
      if (q.includes('FROM bank_accounts')) {
        return { rows: [{ account_name: 'Visa', account_type: 'credit_card', account_number_last4: '1234' }] };
      }
      return { rows: [{ id: 42 }] };
    });
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-sandbox-x', purpose: 'spending' }));
    expect(res.statusCode).toBe(409);
    expect(mockPlaid.itemRemove).toHaveBeenCalledWith({ access_token: 'access-sandbox-x' });
    expect(mockPool.query.mock.calls.some(([q]) => String(q).includes('INSERT INTO plaid_items'))).toBe(false);
    expect(mockSpending.initialSyncForItem).not.toHaveBeenCalled();
  });

  it('requires public_token', async () => {
    const res = await handler(event({ action: 'exchange_token', purpose: 'spending' }));
    expect(res.statusCode).toBe(400);
  });
});

describe('sync_transactions', () => {
  it('syncs only the caller and returns the counts', async () => {
    mockSpending.syncTransactionsForUser.mockResolvedValue({ added: 2, modified: 1, removed: 0, failedItems: 0 });
    const res = await handler(event({ action: 'sync_transactions' }, 'user_spend_b'));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ added: 2, modified: 1, removed: 0 });
    expect(mockSpending.syncTransactionsForUser).toHaveBeenCalledWith(mockPool, 'user_spend_b', expect.any(Object));
  });

  it('wraps the SDK client for plaidSync', async () => {
    mockSpending.syncTransactionsForUser.mockImplementation(async (_pool, _user, client) => {
      mockPlaid.transactionsSync.mockResolvedValue({ data: { added: [], next_cursor: 'c', has_more: false } });
      const out = await client.transactionsSync({ access_token: 't' });
      expect(out).toEqual({ data: { added: [], next_cursor: 'c', has_more: false } });
      return { added: 0, modified: 0, removed: 0, failedItems: 0 };
    });
    const res = await handler(event({ action: 'sync_transactions' }));
    expect(res.statusCode).toBe(200);
  });

  it('500 with a fixed message on failure', async () => {
    mockSpending.syncTransactionsForUser.mockRejectedValue(new Error('db password wrong'));
    const res = await handler(event({ action: 'sync_transactions' }));
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('password');
  });
});

describe('get_institutions purpose', () => {
  it('labels investment and spending items and lists a spending item\'s cards', async () => {
    const client = {
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        if (sql.includes('FROM plaid_items')) {
          return {
            rows: [
              { id: 1, institution_name: 'Broker A', institution_id: 'ins_a', products: null, status: 'active' },
              { id: 2, institution_name: 'Bank B', institution_id: 'ins_b', products: ['transactions'], status: 'active' },
            ],
          };
        }
        if (sql.includes('FROM disconnected_connections')) {
          expect(params[0]).toBe('user_spend_a');
          return {
            rows: [
              { ref: 'spending:ins_old', name: 'Old Card', purpose: 'spending', connected_at: null, disconnected_at: '2026-12-01T00:00:00Z' },
              // Linked again since: not listed as disconnected.
              { ref: 'investments:ins_a', name: 'Broker A', purpose: 'investments', connected_at: null, disconnected_at: '2026-11-01T00:00:00Z' },
            ],
          };
        }
        if (sql.includes('FROM plaid_accounts')) {
          return params[0] === 1
            ? { rows: [{ id: 10, account_name: 'TFSA', account_type: 'tfsa', mask: '1111', currency: 'CAD' }] }
            : { rows: [] };
        }
        if (sql.includes('FROM bank_accounts')) {
          expect(params[0]).toBe('user_spend_a');
          // Investments item 1: its chequing (cash). Spending item 2: its card.
          return params[1] === '1'
            ? { rows: [{ id: 'ba_c', account_type: 'checking', account_number_last4: '2222', currency: 'USD', account_name: 'USD Chequing' }] }
            : { rows: [{ id: 'ba_1', account_type: 'credit_card', account_number_last4: '4242', currency: 'CAD', account_name: 'Visa' }] };
        }
        return { rows: [] };
      }),
    };
    mockPool.connect.mockResolvedValue(client);

    const res = await handler(event({ action: 'get_institutions' }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.institutions.map((i) => [i.institution_name, i.purpose])).toEqual([
      ['Broker A', 'investments'],
      ['Bank B', 'spending'],
    ]);
    expect(body.institutions[0].accounts[0]).toMatchObject({ account_name: 'TFSA', mask: '1111' });
    expect(body.institutions[0].accounts[1]).toEqual(
      { account_id: 'ba_c', account_name: 'USD Chequing', account_type: 'checking', mask: '2222', currency: 'USD' },
    );
    expect(body.institutions[1].accounts).toEqual([
      { account_id: 'ba_1', account_name: 'Visa', account_type: 'credit_card', mask: '4242', currency: 'CAD' },
    ]);
    expect(body.disconnected).toEqual([
      {
        ref: 'spending:ins_old',
        institution_name: 'Old Card',
        purpose: 'spending',
        connected_at: null,
        disconnected_at: '2026-12-01T00:00:00Z',
      },
    ]);
    expect(client.release).toHaveBeenCalled();
  });

  it('still answers when the disconnected table is missing (migration 017 not applied)', async () => {
    const client = {
      release: jest.fn(),
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM disconnected_connections')) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        return { rows: [] };
      }),
    };
    mockPool.connect.mockResolvedValue(client);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await handler(event({ action: 'get_institutions' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ institutions: [], disconnected: [] });
  });
});

describe('disconnect keeps a Disconnected marker', () => {
  it('records name and purpose (no token) before deleting the item', async () => {
    const calls = [];
    const client = {
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        calls.push([sql, params]);
        if (sql.includes('FROM plaid_items') || sql.includes('plaid_items WHERE id')) {
          return {
            rows: [{ id: 7, user_id: 'user_spend_a', institution_name: 'MBNA', institution_id: 'ins_mbna',
              products: ['transactions'], access_token: 'enc', created_at: '2026-12-10T00:00:00Z' }],
          };
        }
        return { rows: [] };
      }),
    };
    mockPool.connect.mockResolvedValue(client);
    mockPlaid.itemRemove.mockResolvedValue({});
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await handler(event({ action: 'disconnect', item_id: 7 }));
    expect(res.statusCode).toBe(200);
    const insertAt = calls.findIndex(([sql]) => sql.includes('INSERT INTO disconnected_connections'));
    const deleteAt = calls.findIndex(([sql]) => sql.includes('DELETE FROM plaid_items'));
    expect(insertAt).toBeGreaterThan(-1);
    expect(insertAt).toBeLessThan(deleteAt);
    expect(calls[insertAt][1]).toEqual(['user_spend_a', 'spending:ins_mbna', 'MBNA', 'spending', '2026-12-10T00:00:00Z']);
    expect(JSON.stringify(calls[insertAt][1])).not.toContain('enc');
  });
});
