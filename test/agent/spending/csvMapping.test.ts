/**
 * CSV column mapping: only header names + masked shapes reach the model,
 * its answer is validated, and confirmed mappings are stored per user.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleStatements } from '../../../src/agent/handlers/spendingStatements';
import { mappingPrompt, MapColumnsSchema, parseModelMapping } from '../../../src/agent/spending/csvMapping';
import type { SpendingPool } from '../../../src/agent/spending/db';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('csvMapping.test: CI=true but DB gate is off');
}

function event(method: string, resource: string, userId: string | null, body?: unknown): APIGatewayProxyEvent {
  return {
    httpMethod: method,
    resource,
    path: resource,
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    isBase64Encoded: false,
    pathParameters: null,
    requestContext: { authorizer: userId ? { userId } : null, requestId: 'req-map' },
  } as unknown as APIGatewayProxyEvent;
}

const noDb = { query: async () => { throw new Error('DB must not be called'); } } as unknown as SpendingPool;
/** Answers only the statement-reading limit check; anything else is a test failure. */
const usageDb = (spentToday: number) =>
  ({
    query: async (text: string) => {
      if (!text.includes('FROM ai_usage')) throw new Error('DB must not be called');
      return { rows: [{ day: spentToday, month: spentToday }] };
    },
  }) as unknown as SpendingPool;
const GOOD = { date: 0, description: 1, amount: 2, debit: null, credit: null, negativeIsSpend: true, dateOrder: 'YMD' };

describe('csv mapping (pure)', () => {
  it('accepts header names and masked shapes only', () => {
    expect(MapColumnsSchema.safeParse({ headers: ['Date', 'Details', 'Amount'], shapes: ['date-iso', 'text', 'money-negative'] }).success).toBe(true);
    // A real value instead of a shape is refused.
    expect(MapColumnsSchema.safeParse({ headers: ['Date', 'Amount'], shapes: ['2026-12-17', 'money'] }).success).toBe(false);
    // A header cell that is really a data row (card number, amount) is refused.
    expect(MapColumnsSchema.safeParse({ headers: ['4500123412341234', 'x'], shapes: ['text', 'text'] }).success).toBe(false);
    expect(MapColumnsSchema.safeParse({ headers: ['Date', 'Amount', 'Extra'], shapes: ['date-iso', 'money'] }).success).toBe(false);
  });

  it('builds a prompt with names and shapes, no values', () => {
    expect(mappingPrompt({ headers: ['Date', 'Details'], shapes: ['date-iso', 'text'] })).toBe('0: "Date" (date-iso)\n1: "Details" (text)');
  });

  it('validates the model answer', () => {
    expect(parseModelMapping(GOOD, 3)).toEqual(GOOD);
    expect(parseModelMapping({ ...GOOD, amount: 5 }, 3)).toBeNull();
    expect(parseModelMapping({ ...GOOD, description: 0 }, 3)).toBeNull();
    expect(parseModelMapping({ ...GOOD, amount: null }, 3)).toBeNull();
    expect(parseModelMapping('nonsense', 3)).toBeNull();
  });

  it('map-columns: rejects values before calling the model; 422 on a bad answer', async () => {
    let calls = 0;
    const mappingModel = async () => { calls += 1; return { bad: true }; };
    const bad = await handleStatements(
      event('POST', '/spending/statements/map-columns', 'u', { headers: ['Date', 'Amount'], shapes: ['12.34', 'money'] }),
      { db: noDb, mappingModel },
    );
    expect(bad.statusCode).toBe(400);
    expect(calls).toBe(0);
    const r = await handleStatements(
      event('POST', '/spending/statements/map-columns', 'u', { headers: ['Date', 'Amount'], shapes: ['date-iso', 'money'] }),
      { db: usageDb(0), mappingModel },
    );
    expect(r.statusCode).toBe(422);
    expect(calls).toBe(1);
  });

  it('map-columns returns a validated mapping', async () => {
    let seen = '';
    const r = await handleStatements(
      event('POST', '/spending/statements/map-columns', 'u', { headers: ['Date', 'Details', 'Amount'], shapes: ['date-iso', 'text', 'money-negative'] }),
      { db: usageDb(0), mappingModel: async (p) => { seen = p; return GOOD; } },
    );
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).mapping).toEqual(GOOD);
    expect(seen).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('map-columns answers 429 without calling the model once the statement limit is reached', async () => {
    let calls = 0;
    const r = await handleStatements(
      event('POST', '/spending/statements/map-columns', 'u', { headers: ['Date', 'Amount'], shapes: ['date-iso', 'money'] }),
      { db: usageDb(1000), mappingModel: async () => { calls += 1; return GOOD; } },
    );
    expect(r.statusCode).toBe(429);
    expect(JSON.parse(r.body).error.code).toBe('USAGE_LIMIT');
    expect(calls).toBe(0);
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('csv mappings (Postgres)', () => {
  afterAll(async () => {
    await closeSpendingDb();
  });

  it('saves per user and format, updates on re-save', async () => {
    const c = await openSpendingDb();
    const db = asDb(c) as unknown as SpendingPool;
    const key = 'a'.repeat(32);
    // (an empty bank name is allowed: the columns are kept, the bank is asked on review)
    const put = (user: string, bankName: string) =>
      handleStatements(event('PUT', '/spending/statements/mappings', user, { formatKey: key, bankName, mapping: GOOD }), { db });
    expect((await put(SPEND_USER.A, 'Example Bank')).statusCode).toBe(200);
    expect((await put(SPEND_USER.A, 'Example Bank 2')).statusCode).toBe(200);
    const a = JSON.parse((await handleStatements(event('GET', '/spending/statements/mappings', SPEND_USER.A), { db })).body);
    expect(a.mappings).toEqual([{ formatKey: key, bankName: 'Example Bank 2', mapping: GOOD }]);
    expect((await put(SPEND_USER.A, '')).statusCode).toBe(200);
    const b = JSON.parse((await handleStatements(event('GET', '/spending/statements/mappings', SPEND_USER.B), { db })).body);
    expect(b.mappings).toEqual([]);
    const bad = await handleStatements(
      event('PUT', '/spending/statements/mappings', SPEND_USER.A, { formatKey: 'x', bankName: 'B', mapping: GOOD }),
      { db },
    );
    expect(bad.statusCode).toBe(400);
  });
});
