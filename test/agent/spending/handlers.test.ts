/**
 * /spending HTTP handlers: auth, flag behaviour, user scoping, token hashing.
 * Flag / 401 / validation cases need no DB; the rest run on the CI Postgres.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleMerchantCategory } from '../../../src/agent/handlers/spendingMerchantCategory';
import { handleSpendingSummary } from '../../../src/agent/handlers/spendingSummary';
import { handleSpendingWidget } from '../../../src/agent/handlers/spendingWidget';
import { handleWidgetTokens } from '../../../src/agent/handlers/widgetTokens';
import type { SpendingDb } from '../../../src/agent/spending/db';
import {
  generateWidgetToken,
  hashWidgetToken,
  isWellFormedWidgetToken,
} from '../../../src/agent/spending/widgetTokens';
import {
  asDb,
  closeSpendingDb,
  daysAgo,
  openSpendingDb,
  shouldRunSpendingDb,
  SPEND_USER,
} from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('handlers.test: CI=true but DB gate is off');
}

function event(args: {
  method: string;
  path: string;
  userId?: string;
  body?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  id?: string;
}): APIGatewayProxyEvent {
  return {
    body: args.body === undefined ? null : JSON.stringify(args.body),
    headers: args.headers ?? {},
    multiValueHeaders: {},
    httpMethod: args.method,
    isBase64Encoded: false,
    path: args.path,
    pathParameters: args.id ? { id: args.id } : null,
    queryStringParameters: args.query ?? null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: args.path,
    requestContext: {
      accountId: '123',
      apiId: 'api',
      authorizer: args.userId ? { userId: args.userId } : null,
      protocol: 'HTTP/1.1',
      httpMethod: args.method,
      identity: {} as APIGatewayProxyEvent['requestContext']['identity'],
      path: args.path,
      stage: 'dev',
      requestId: 'req-spending',
      requestTimeEpoch: Date.now(),
      resourceId: 'res',
      resourcePath: args.path,
    },
  } as APIGatewayProxyEvent;
}

/** A DB that fails the test if any query reaches it. */
const noDb: SpendingDb = {
  query: async () => {
    throw new Error('DB must not be called');
  },
};

const ON = { SPENDING_WIDGET_ENABLED: 'true' };

describe('widget token helpers', () => {
  it('generates 32-byte base64url tokens and stores only a sha256 hex', () => {
    const t = generateWidgetToken();
    expect(isWellFormedWidgetToken(t)).toBe(true);
    expect(Buffer.from(t, 'base64url')).toHaveLength(32);
    expect(generateWidgetToken()).not.toBe(t);
    expect(hashWidgetToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashWidgetToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedWidgetToken('short')).toBe(false);
    expect(isWellFormedWidgetToken(`${t.slice(0, 42)}!`)).toBe(false);
  });
});

describe('handlers without a DB', () => {
  it('widget is 404 for everything unless SPENDING_WIDGET_ENABLED is "true"', async () => {
    for (const env of [{}, { SPENDING_WIDGET_ENABLED: 'false' }, { SPENDING_WIDGET_ENABLED: '1' }]) {
      const res = await handleSpendingWidget(
        event({ method: 'GET', path: '/spending/widget', headers: { 'X-Widget-Token': generateWidgetToken() } }),
        { db: noDb, env },
      );
      expect(res.statusCode).toBe(404);
    }
    const opts = await handleSpendingWidget(event({ method: 'OPTIONS', path: '/spending/widget' }), { db: noDb, env: {} });
    expect(opts.statusCode).toBe(404);
  });

  it('widget token list reports whether display links are switched on', async () => {
    const empty: SpendingDb = { query: async () => ({ rows: [] }) };
    for (const [env, enabled] of [[{}, false], [{ SPENDING_WIDGET_ENABLED: 'false' }, false], [ON, true]] as const) {
      const res = await handleWidgetTokens(
        event({ method: 'GET', path: '/spending/widget-tokens', userId: SPEND_USER.A }),
        { db: empty, env },
      );
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ enabled, tokens: [] });
    }
  });

  it('widget: missing or malformed token is 401 with a generic message', async () => {
    for (const headers of [{}, { 'X-Widget-Token': 'nope' }, { 'x-widget-token': '' }]) {
      const res = await handleSpendingWidget(event({ method: 'GET', path: '/spending/widget', headers }), {
        db: noDb,
        env: ON,
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } });
    }
  });

  it('widget CORS allows the token header', async () => {
    const res = await handleSpendingWidget(event({ method: 'OPTIONS', path: '/spending/widget' }), { db: noDb, env: ON });
    expect(res.statusCode).toBe(204);
    expect(res.headers?.['Access-Control-Allow-Headers']).toContain('X-Widget-Token');
  });

  it('widget: 5xx never leaks the error text', async () => {
    const failing: SpendingDb = {
      query: async () => {
        throw new Error('relation "secret_table" does not exist');
      },
    };
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await handleSpendingWidget(
      event({ method: 'GET', path: '/spending/widget', headers: { 'X-Widget-Token': generateWidgetToken() } }),
      { db: failing, env: ON },
    );
    spy.mockRestore();
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret_table');
  });

  it('authenticated routes are 401 without an authorizer userId', async () => {
    expect((await handleSpendingSummary(event({ method: 'GET', path: '/spending/summary' }), { db: noDb })).statusCode).toBe(401);
    expect((await handleWidgetTokens(event({ method: 'GET', path: '/spending/widget-tokens' }), { db: noDb })).statusCode).toBe(401);
    expect(
      (await handleMerchantCategory(event({ method: 'PUT', path: '/spending/merchant-category', body: { merchant: 'X', category: 'home' } }), { pool: noDb })).statusCode,
    ).toBe(401);
  });

  it('validates input before touching the DB', async () => {
    const tz = await handleSpendingSummary(
      event({ method: 'GET', path: '/spending/summary', userId: SPEND_USER.A, query: { tz: 'Mars/Base' } }),
      { db: noDb },
    );
    expect(tz.statusCode).toBe(400);
    const badCategory = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'EXAMPLE', category: 'payment' } }),
      { pool: noDb },
    );
    expect(badCategory.statusCode).toBe(400);
    const extraKey = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'EXAMPLE', category: 'home', userId: SPEND_USER.B } }),
      { pool: noDb },
    );
    expect(extraKey.statusCode).toBe(400);
    const badLabel = await handleWidgetTokens(
      event({ method: 'POST', path: '/spending/widget-tokens', userId: SPEND_USER.A, body: { label: '' } }),
      { db: noDb },
    );
    expect(badLabel.statusCode).toBe(400);
    const badId = await handleWidgetTokens(
      event({ method: 'DELETE', path: '/spending/widget-tokens/x', userId: SPEND_USER.A, id: 'not-a-uuid' }),
      { db: noDb },
    );
    expect(badId.statusCode).toBe(400);
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('handlers (DB)', () => {
  let c: Awaited<ReturnType<typeof openSpendingDb>>;
  let db: SpendingDb;

  beforeEach(async () => {
    c = await openSpendingDb();
    db = asDb(c);
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  async function seedCardRow(userId: string, id: string, merchant: string, amount: number, date: string) {
    const accountId = `ba_spend_${userId.slice(-1)}`;
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, plaid_account_id)
       VALUES ($1, $2, 'Example Bank', 'credit_card', '1111', 'CAD', 'plaid', '{"feature":"spending"}', $3)
       ON CONFLICT (id) DO NOTHING`,
      [accountId, userId, `acc_${userId}`],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, category_source, source, external_id, spend_kind)
       VALUES ($1, $2, $3, $4::date, $5, $5, $6, 'debit', 'groceries', 'rule', 'plaid', $7, 'purchase')`,
      [id, accountId, userId, date, merchant, amount, `ext_${id}`],
    );
  }

  it('widget tokens: create returns the token once, list hides hashes, revoke is user-scoped', async () => {
    const created = await handleWidgetTokens(
      event({ method: 'POST', path: '/spending/widget-tokens', userId: SPEND_USER.A, body: { label: 'Phone' } }),
      { db },
    );
    expect(created.statusCode).toBe(201);
    const body = JSON.parse(created.body) as { id: string; token: string; label: string; createdAt: string };
    expect(body.label).toBe('Phone');
    expect(isWellFormedWidgetToken(body.token)).toBe(true);
    expect(typeof body.createdAt).toBe('string');

    const stored = await c.query(`SELECT token_hash FROM widget_tokens WHERE id = $1`, [body.id]);
    expect(stored.rows[0]).toEqual({ token_hash: hashWidgetToken(body.token) });
    expect(JSON.stringify(stored.rows)).not.toContain(body.token);

    const listA = await handleWidgetTokens(event({ method: 'GET', path: '/spending/widget-tokens', userId: SPEND_USER.A }), { db });
    const tokens = (JSON.parse(listA.body) as { tokens: Array<Record<string, unknown>> }).tokens;
    expect(tokens).toEqual([{ id: body.id, label: 'Phone', createdAt: body.createdAt, lastUsedAt: null }]);
    expect(listA.body).not.toContain(body.token);
    expect(listA.body).not.toContain(hashWidgetToken(body.token));

    const listB = await handleWidgetTokens(event({ method: 'GET', path: '/spending/widget-tokens', userId: SPEND_USER.B }), { db });
    expect(JSON.parse(listB.body)).toMatchObject({ tokens: [] });

    const otherUserDelete = await handleWidgetTokens(
      event({ method: 'DELETE', path: `/spending/widget-tokens/${body.id}`, userId: SPEND_USER.B, id: body.id }),
      { db },
    );
    expect(otherUserDelete.statusCode).toBe(404);

    // Token works for the widget until revoked.
    await seedCardRow(SPEND_USER.A, 'bt_spend_w1', 'EXAMPLE GROCER', 12.5, daysAgo(0));
    const ok = await handleSpendingWidget(
      event({ method: 'GET', path: '/spending/widget', headers: { 'x-widget-token': body.token }, query: { tz: 'UTC' } }),
      { db, env: ON },
    );
    expect(ok.statusCode).toBe(200);
    const summary = JSON.parse(ok.body) as { currency: string; month: { total: number }; recent: unknown[] };
    expect(summary.currency).toBe('CAD');
    expect(summary.recent).toHaveLength(1);
    const used = await c.query(`SELECT last_used_at IS NOT NULL AS used FROM widget_tokens WHERE id = $1`, [body.id]);
    expect(used.rows[0]).toEqual({ used: true });

    const revoked = await handleWidgetTokens(
      event({ method: 'DELETE', path: `/spending/widget-tokens/${body.id}`, userId: SPEND_USER.A, id: body.id }),
      { db },
    );
    expect(revoked.statusCode).toBe(200);
    expect(JSON.parse(revoked.body)).toEqual({ revoked: true });

    const after = await handleSpendingWidget(
      event({ method: 'GET', path: '/spending/widget', headers: { 'X-Widget-Token': body.token } }),
      { db, env: ON },
    );
    expect(after.statusCode).toBe(401);

    const unknown = await handleSpendingWidget(
      event({ method: 'GET', path: '/spending/widget', headers: { 'X-Widget-Token': generateWidgetToken() } }),
      { db, env: ON },
    );
    expect(unknown.statusCode).toBe(401);
  });

  it('widget summary only contains the token owner’s data', async () => {
    await seedCardRow(SPEND_USER.A, 'bt_spend_a1', 'EXAMPLE GROCER', 10, daysAgo(0));
    await seedCardRow(SPEND_USER.B, 'bt_spend_b1', 'EXAMPLE OTHER USER SHOP', 777.77, daysAgo(0));
    const created = await handleWidgetTokens(
      event({ method: 'POST', path: '/spending/widget-tokens', userId: SPEND_USER.A, body: { label: 'Tablet' } }),
      { db },
    );
    const { token } = JSON.parse(created.body) as { token: string };
    const res = await handleSpendingWidget(
      event({ method: 'GET', path: '/spending/widget', headers: { 'X-Widget-Token': token }, query: { tz: 'UTC' } }),
      { db, env: ON },
    );
    expect(res.body).not.toContain('777.77');
    expect(res.body).not.toContain('OTHER USER');
    // The link is readable without signing in: no income, bank names per card or card digits.
    const feed = JSON.parse(res.body) as Record<string, unknown> & { recent: Array<{ merchant: string; cardLabel: string }> };
    expect(feed).not.toHaveProperty('moneyIn');
    expect(feed.byCard).toEqual([]);
    expect(feed.recent.map((t) => [t.merchant, t.cardLabel])).toEqual([['EXAMPLE GROCER', '']]);
    expect(res.body).not.toContain('••');
  });

  it('summary handler returns the contract shape for the caller only', async () => {
    await seedCardRow(SPEND_USER.A, 'bt_spend_s1', 'EXAMPLE GROCER', 20, daysAgo(0));
    await seedCardRow(SPEND_USER.B, 'bt_spend_s2', 'EXAMPLE GROCER', 999, daysAgo(0));
    const res = await handleSpendingSummary(
      event({ method: 'GET', path: '/spending/summary', userId: SPEND_USER.A, query: { tz: 'UTC' } }),
      { db },
    );
    expect(res.statusCode).toBe(200);
    const s = JSON.parse(res.body) as Record<string, unknown> & { today: { total: number }; daily: unknown[] };
    expect(Object.keys(s).sort()).toEqual(
      ['byCard', 'byCategory', 'currency', 'customCategories', 'daily', 'generatedAt', 'lastTransactionAt', 'moneyIn', 'month', 'otherCurrencies', 'recent', 'sources', 'timezone', 'today', 'week'].sort(),
    );
    expect(s.today.total).toBe(20);
    expect(s.daily).toHaveLength(30);
  });

  it('merchant-category: refuses a name that names nobody, so unrelated payments keep their category', async () => {
    await seedCardRow(SPEND_USER.A, 'bt_spend_w1', 'WIRE TRANSFER 000111', 5, daysAgo(1));
    await seedCardRow(SPEND_USER.A, 'bt_spend_w2', 'WIRE TRANSFER 000112', 6, daysAgo(2));
    const res = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'WIRE TRANSFER 000112', category: 'home' } }),
      { pool: db },
    );
    expect(res.statusCode).toBe(400);
    const rows = await db.query(`SELECT 1 FROM bank_transactions WHERE id LIKE 'bt_spend_w%' AND category_source = 'user'`, []);
    expect(rows.rows).toEqual([]);
  });

  it('merchant-category: upserts override and re-labels only the caller’s matching rows', async () => {
    await seedCardRow(SPEND_USER.A, 'bt_spend_m1', 'EXAMPLE GROCER #12', 5, daysAgo(1));
    await seedCardRow(SPEND_USER.A, 'bt_spend_m2', 'Example Grocer 99', 6, daysAgo(2));
    await seedCardRow(SPEND_USER.A, 'bt_spend_m3', 'EXAMPLE CAFE', 7, daysAgo(2));
    await seedCardRow(SPEND_USER.B, 'bt_spend_m4', 'EXAMPLE GROCER', 8, daysAgo(1));

    const res = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'Example Grocer', category: 'home' } }),
      { pool: db },
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ updated: 2 });

    const rows = await c.query(
      `SELECT id, category, category_source FROM bank_transactions WHERE id LIKE 'bt_spend_m%' ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      { id: 'bt_spend_m1', category: 'home', category_source: 'user' },
      { id: 'bt_spend_m2', category: 'home', category_source: 'user' },
      { id: 'bt_spend_m3', category: 'groceries', category_source: 'rule' },
      { id: 'bt_spend_m4', category: 'groceries', category_source: 'rule' },
    ]);
    const overrides = await c.query(`SELECT user_id, merchant_key, category FROM merchant_categories WHERE user_id = ANY($1::text[])`, [
      [SPEND_USER.A, SPEND_USER.B],
    ]);
    expect(overrides.rows).toEqual([{ user_id: SPEND_USER.A, merchant_key: 'EXAMPLE GROCER', category: 'home' }]);

    // Changing it again updates the override in place.
    await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'EXAMPLE GROCER', category: 'groceries' } }),
      { pool: db },
    );
    const again = await c.query(`SELECT category FROM merchant_categories WHERE user_id = $1`, [SPEND_USER.A]);
    expect(again.rows).toEqual([{ category: 'groceries' }]);
  });
});
