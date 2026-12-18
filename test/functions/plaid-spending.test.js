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
  it('purpose spending asks for transactions on credit cards, CA+US, 90 days', async () => {
    mockPlaid.linkTokenCreate.mockResolvedValue({ data: { link_token: 'link-sandbox-x', expiration: '2026-12-15T04:00:00Z' } });
    const res = await handler(event({ action: 'create_link_token', purpose: 'spending' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ link_token: 'link-sandbox-x', expiration: '2026-12-15T04:00:00Z' });
    const req = mockPlaid.linkTokenCreate.mock.calls[0][0];
    expect(req.products).toEqual(['transactions']);
    expect(req.account_filters).toEqual({ credit: { account_subtypes: ['credit card'] } });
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

describe('exchange_token purpose spending', () => {
  beforeEach(() => {
    mockPlaid.itemPublicTokenExchange.mockResolvedValue({ data: { access_token: 'access-sandbox-x', item_id: 'item-x' } });
    mockPlaid.itemGet.mockResolvedValue({ data: { item: { institution_id: 'ins_1' } } });
    mockPlaid.institutionsGetById.mockResolvedValue({ data: { institution: { name: 'Example Bank' } } });
    mockPool.query.mockResolvedValue({ rows: [{ id: 42 }] });
  });

  it('stores a transactions item and runs the initial sync, no holdings sync', async () => {
    mockSpending.initialSyncForItem.mockResolvedValue({ added: 3, modified: 0, removed: 0 });
    const res = await handler(event({ action: 'exchange_token', public_token: 'public-sandbox-x', purpose: 'spending' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ success: true, message: 'Connected to Example Bank' });
    const [sql, params] = mockPool.query.mock.calls[0];
    expect(sql).toContain("ARRAY['transactions']");
    expect(params[0]).toBe('user_spend_a');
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
