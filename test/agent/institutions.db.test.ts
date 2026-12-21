/**
 * Institutions table (migration 012) against the CI Postgres: the seed, the
 * GET /connections/catalog handler, and the Gmail bank list built from it.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleInstitutions } from '../../src/agent/handlers/institutions';
import { clearInstitutionCache, loadInstitutions } from '../../src/agent/institutions/catalog';
import { loadBankCatalog } from '../../src/agent/spending/gmail/banks';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb } from './spending/spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('institutions.db.test: CI=true but DB gate is off');
}

function event(method: string, path: string, userId: string | null = 'user_spend_a'): APIGatewayProxyEvent {
  return {
    body: null,
    headers: {},
    multiValueHeaders: {},
    httpMethod: method,
    isBase64Encoded: false,
    path,
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: path,
    requestContext: {
      authorizer: userId ? { userId } : null,
      requestId: 'req-institutions',
    } as unknown as APIGatewayProxyEvent['requestContext'],
  } as APIGatewayProxyEvent;
}

const d = shouldRunSpendingDb ? describe : describe.skip;

d('institutions table', () => {
  let db: ReturnType<typeof asDb>;

  beforeAll(async () => {
    db = asDb(await openSpendingDb());
  });

  beforeEach(() => clearInstitutionCache());

  afterAll(async () => {
    await db.query(`DELETE FROM institutions WHERE id = 'test-bank'`);
    clearInstitutionCache();
    await closeSpendingDb();
  });

  test('seed has the Add connection list in order, with Gmail parsers for RBC, MBNA, SBI, HDFC and Axis', async () => {
    const rows = await loadInstitutions(db);
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(['rbc', 'mbna', 'pcf']);
    expect(rows.find((r) => r.id === 'mbna')).toMatchObject({
      method: 'plaid-spending',
      statementProfile: 'mbna',
      gmailSenders: ['noreply@mbna.ca'],
      gmailParser: 'mbna_v1',
    });
    expect(rows.find((r) => r.id === 'questrade')?.fallback).toBe('questrade');
    expect(rows.find((r) => r.id === 'zerodha')?.method).toBe('kite');

    const banks = await loadBankCatalog(db);
    expect(banks.list.filter((b) => b.parser).map((b) => b.id)).toEqual(['rbc', 'mbna', 'sbi', 'hdfc', 'axis']);
  });

  test('GET /connections/catalog returns the list without sender addresses', async () => {
    const res = await handleInstitutions(event('GET', '/connections/catalog'), { db });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { institutions: Array<{ id: string; gmail: boolean }> };
    expect(body.institutions.find((i) => i.id === 'rbc')).toMatchObject({ gmail: true });
    expect(res.body).not.toContain('@');
  });

  test('a new row shows up without a deploy; a disabled row disappears', async () => {
    await db.query(
      `INSERT INTO institutions (id, name, group_key, connect_method, gmail_senders, sort_order)
       VALUES ('test-bank', 'Test Bank', 'ca-banks', 'plaid-spending', ARRAY['alerts@test-bank.example'], 15)`,
    );
    let banks = await loadBankCatalog(db);
    expect(banks.get('test-bank')).toMatchObject({ parser: false, senders: ['alerts@test-bank.example'] });

    await db.query(`UPDATE institutions SET enabled = false WHERE id = 'test-bank'`);
    clearInstitutionCache();
    banks = await loadBankCatalog(db);
    expect(banks.isBankId('test-bank')).toBe(false);
  });

  test('auth and unknown routes', async () => {
    expect((await handleInstitutions(event('GET', '/connections/catalog', null), { db })).statusCode).toBe(401);
    expect((await handleInstitutions(event('POST', '/connections/catalog'), { db })).statusCode).toBe(404);
  });
});
