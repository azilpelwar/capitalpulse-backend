/**
 * Custom categories, merchant overrides with custom keys, learned Plaid
 * categories and re-running automatic categories. Validation cases need no
 * DB; the rest run on the CI Postgres.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleSpendingCategories } from '../../../src/agent/handlers/spendingCategories';
import { handleMerchantCategory } from '../../../src/agent/handlers/spendingMerchantCategory';
import type { SpendingDb } from '../../../src/agent/spending/db';
import { loadLearnedCategories } from '../../../src/agent/spending/db';
import { loadSpendingSummary } from '../../../src/agent/spending/summary';
import {
  asDb,
  closeSpendingDb,
  daysAgo,
  openSpendingDb,
  shouldRunSpendingDb,
  SPEND_USER,
} from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('customCategories.test: CI=true but DB gate is off');
}

function event(args: { method: string; path: string; userId?: string; body?: unknown; key?: string }): APIGatewayProxyEvent {
  const resource = args.key ? '/spending/categories/{key}' : args.path;
  return {
    body: args.body === undefined ? null : JSON.stringify(args.body),
    headers: {},
    multiValueHeaders: {},
    httpMethod: args.method,
    isBase64Encoded: false,
    path: args.path,
    pathParameters: args.key ? { key: args.key } : null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource,
    requestContext: {
      authorizer: args.userId ? { userId: args.userId } : null,
      requestId: 'req-categories',
    },
  } as unknown as APIGatewayProxyEvent;
}

const noDb: SpendingDb = {
  query: async () => {
    throw new Error('DB must not be called');
  },
};

describe('spending categories handler (no DB)', () => {
  it('needs auth', async () => {
    const res = await handleSpendingCategories(event({ method: 'GET', path: '/spending/categories' }), { pool: noDb });
    expect(res.statusCode).toBe(401);
  });

  it('rejects bad bodies and keys before touching the DB', async () => {
    const extra = await handleSpendingCategories(
      event({ method: 'POST', path: '/spending/categories', userId: SPEND_USER.A, body: { label: 'Kids', userId: SPEND_USER.B } }),
      { pool: noDb },
    );
    expect(extra.statusCode).toBe(400);
    const empty = await handleSpendingCategories(
      event({ method: 'POST', path: '/spending/categories', userId: SPEND_USER.A, body: { label: '  !! ' } }),
      { pool: noDb },
    );
    expect(empty.statusCode).toBe(400);
    const builtIn = await handleSpendingCategories(
      event({ method: 'POST', path: '/spending/categories', userId: SPEND_USER.A, body: { label: 'Dining' } }),
      { pool: noDb },
    );
    expect(builtIn.statusCode).toBe(409);
    const badKey = await handleSpendingCategories(
      event({ method: 'DELETE', path: '/spending/categories/dining', userId: SPEND_USER.A, key: 'dining' }),
      { pool: noDb },
    );
    expect(badKey.statusCode).toBe(404);
  });

  it('merchant-category rejects a malformed category', async () => {
    const res = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'X', category: 'C_Bad' } }),
      { pool: noDb },
    );
    expect(res.statusCode).toBe(400);
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('custom categories (DB)', () => {
  let c: Awaited<ReturnType<typeof openSpendingDb>>;
  let db: SpendingDb;

  beforeEach(async () => {
    c = await openSpendingDb();
    db = asDb(c);
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  async function seedRow(args: {
    userId: string;
    id: string;
    merchant: string;
    source?: 'plaid' | 'gmail';
    category?: string;
    categorySource?: string | null;
    date?: string;
  }) {
    const source = args.source ?? 'gmail';
    const accountId = `ba_cat_${source}_${args.userId.slice(-1)}`;
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata)
       VALUES ($1, $2, 'Example Bank', 'credit_card', '1111', 'CAD', $3, '{"feature":"spending"}')
       ON CONFLICT (id) DO NOTHING`,
      [accountId, args.userId, source],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, category_source, source, external_id, spend_kind)
       VALUES ($1, $2, $3, $4::date, $5, $5, 10, 'debit', $6, $7, $8, $9, 'purchase')`,
      [
        args.id,
        accountId,
        args.userId,
        args.date ?? daysAgo(0),
        args.merchant,
        args.category ?? 'other',
        args.categorySource === undefined ? null : args.categorySource,
        source,
        `ext_${args.id}`,
      ],
    );
  }

  async function categoryOf(id: string) {
    const r = await c.query(`SELECT category, category_source FROM bank_transactions WHERE id = $1`, [id]);
    return r.rows[0];
  }

  it('create, list, use as a merchant override, show in the summary, delete', async () => {
    const created = await handleSpendingCategories(
      event({ method: 'POST', path: '/spending/categories', userId: SPEND_USER.A, body: { label: ' Car & parking ' } }),
      { pool: db },
    );
    expect(created.statusCode).toBe(201);
    expect(JSON.parse(created.body)).toEqual({ key: 'c_car_parking', label: 'Car & parking' });

    const dup = await handleSpendingCategories(
      event({ method: 'POST', path: '/spending/categories', userId: SPEND_USER.A, body: { label: 'car parking' } }),
      { pool: db },
    );
    expect(dup.statusCode).toBe(409);

    const listA = await handleSpendingCategories(event({ method: 'GET', path: '/spending/categories', userId: SPEND_USER.A }), { pool: db });
    expect(JSON.parse(listA.body).custom).toEqual([{ key: 'c_car_parking', label: 'Car & parking' }]);
    const listB = await handleSpendingCategories(event({ method: 'GET', path: '/spending/categories', userId: SPEND_USER.B }), { pool: db });
    expect(JSON.parse(listB.body).custom).toEqual([]);

    await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_1', merchant: 'ONTOP WASH AND DETAILI' });
    // User B cannot use A's custom key.
    const otherUser = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.B, body: { merchant: 'ONTOP WASH', category: 'c_car_parking' } }),
      { pool: db },
    );
    expect(otherUser.statusCode).toBe(400);

    const set = await handleMerchantCategory(
      event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'ONTOP WASH AND DETAILI', category: 'c_car_parking' } }),
      { pool: db },
    );
    expect(JSON.parse(set.body)).toEqual({ updated: 1 });
    expect(await categoryOf('bt_cat_1')).toEqual({ category: 'c_car_parking', category_source: 'user' });

    const summary = await loadSpendingSummary(db, SPEND_USER.A, new Date(), 'UTC');
    expect(summary.customCategories).toEqual([{ key: 'c_car_parking', label: 'Car & parking' }]);
    expect(summary.byCategory.map((b) => b.category)).toContain('c_car_parking');
    expect(summary.recent.find((r) => r.id === 'bt_cat_1')?.category).toBe('c_car_parking');

    // B cannot delete A's category.
    const delB = await handleSpendingCategories(
      event({ method: 'DELETE', path: '/spending/categories/c_car_parking', userId: SPEND_USER.B, key: 'c_car_parking' }),
      { pool: db },
    );
    expect(delB.statusCode).toBe(404);

    const del = await handleSpendingCategories(
      event({ method: 'DELETE', path: '/spending/categories/c_car_parking', userId: SPEND_USER.A, key: 'c_car_parking' }),
      { pool: db },
    );
    expect(JSON.parse(del.body)).toEqual({ deleted: true, moved: 1 });
    // Back through the rules: WASH -> transport.
    expect(await categoryOf('bt_cat_1')).toEqual({ category: 'transport', category_source: 'rule' });
    const overrides = await c.query(`SELECT count(*)::int AS n FROM merchant_categories WHERE user_id = $1`, [SPEND_USER.A]);
    expect(overrides.rows[0]).toEqual({ n: 0 });
  });

  it('database keyword rules and prefix overrides apply to new merchants with no code change', async () => {
    await c.query(`DELETE FROM category_keyword_rules WHERE keyword LIKE 'ZZTEST%'`);
    await c.query(
      `INSERT INTO category_keyword_rules (user_id, keyword, category) VALUES (NULL, 'ZZTESTGYM*', 'personal'), ($1, 'ZZTESTGYM', 'home')`,
      [SPEND_USER.A],
    );
    try {
      await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_k1', merchant: 'ZZTESTGYM' });
      await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_k2', merchant: 'ZZTESTGYMNASIUM WEST' });
      await seedRow({ userId: SPEND_USER.B, id: 'bt_cat_k3', merchant: 'ZZTESTGYM' });
      await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_u1', merchant: 'UNCLE EXAMPLES TORONTO' });
      await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_u2', merchant: 'UNCLE EXAMPLES' });

      for (const u of [SPEND_USER.A, SPEND_USER.B]) {
        await handleSpendingCategories(event({ method: 'POST', path: '/spending/recategorize', userId: u }), { pool: db });
      }
      // A's own rule wins for A; the global rule covers B and the stem.
      expect(await categoryOf('bt_cat_k1')).toEqual({ category: 'home', category_source: 'rule' });
      expect(await categoryOf('bt_cat_k2')).toEqual({ category: 'personal', category_source: 'rule' });
      expect(await categoryOf('bt_cat_k3')).toEqual({ category: 'personal', category_source: 'rule' });

      // One pick on "UNCLE EXAMPLES" also covers the longer name.
      const set = await handleMerchantCategory(
        event({ method: 'PUT', path: '/spending/merchant-category', userId: SPEND_USER.A, body: { merchant: 'UNCLE EXAMPLES', category: 'dining' } }),
        { pool: db },
      );
      expect(JSON.parse(set.body)).toEqual({ updated: 2 });
      expect(await categoryOf('bt_cat_u1')).toEqual({ category: 'dining', category_source: 'user' });
      expect(await categoryOf('bt_cat_u2')).toEqual({ category: 'dining', category_source: 'user' });
    } finally {
      await c.query(`DELETE FROM category_keyword_rules WHERE keyword LIKE 'ZZTEST%'`);
    }
  });

  it('recategorize applies new rules and learned Plaid categories, never touching user or Plaid rows', async () => {
    await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_r1', merchant: 'DIL SE PATIO' });
    await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_r2', merchant: 'UNCLE EXAMPLES', category: 'other', categorySource: null });
    await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_r3', merchant: 'DIL SE PATIO 2', category: 'home', categorySource: 'user' });
    await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_p1', merchant: 'UNCLE EXAMPLES #4', source: 'plaid', category: 'dining', categorySource: 'plaid' });
    await seedRow({ userId: SPEND_USER.A, id: 'bt_cat_p2', merchant: 'EXAMPLE PATIO', source: 'plaid', category: 'shopping', categorySource: 'plaid' });
    await seedRow({ userId: SPEND_USER.B, id: 'bt_cat_b1', merchant: 'DIL SE PATIO' });

    const learned = await loadLearnedCategories(db, SPEND_USER.A);
    expect(learned.get('UNCLE EXAMPLES')).toBe('dining');

    const res = await handleSpendingCategories(event({ method: 'POST', path: '/spending/recategorize', userId: SPEND_USER.A }), { pool: db });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ updated: 2 });

    expect(await categoryOf('bt_cat_r1')).toEqual({ category: 'dining', category_source: 'rule' });
    expect(await categoryOf('bt_cat_r2')).toEqual({ category: 'dining', category_source: 'learned' });
    expect(await categoryOf('bt_cat_r3')).toEqual({ category: 'home', category_source: 'user' });
    expect(await categoryOf('bt_cat_p2')).toEqual({ category: 'shopping', category_source: 'plaid' });
    expect(await categoryOf('bt_cat_b1')).toEqual({ category: 'other', category_source: null });

    // Second run changes nothing.
    const again = await handleSpendingCategories(event({ method: 'POST', path: '/spending/recategorize', userId: SPEND_USER.A }), { pool: db });
    expect(JSON.parse(again.body)).toEqual({ updated: 0 });
  });
});
