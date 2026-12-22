/**
 * GET /public/institutions against the CI Postgres: no authorizer, so it must
 * give out names and logo URLs only, capped and cacheable.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handlePublicInstitutions, PUBLIC_INSTITUTIONS_MAX, publicLogoList } from '../../src/agent/handlers/publicInstitutions';
import { clearInstitutionCache, type Institution } from '../../src/agent/institutions/catalog';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb } from './spending/spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('publicInstitutions.db.test: CI=true but DB gate is off');
}

function event(method = 'GET'): APIGatewayProxyEvent {
  return {
    body: null,
    headers: {},
    multiValueHeaders: {},
    httpMethod: method,
    isBase64Encoded: false,
    path: '/public/institutions',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: '/public/institutions',
    // No authorizer context at all: the route is public.
    requestContext: { requestId: 'req-public-institutions' } as unknown as APIGatewayProxyEvent['requestContext'],
  } as APIGatewayProxyEvent;
}

const inst = (name: string, logoUrl: string | null): Institution => ({ name, logoUrl } as Institution);

describe('publicLogoList', () => {
  it('keeps name and logo only, in order, one per name, capped', () => {
    const rows = [
      inst('Example Bank', 'https://logos.example.test/a.png'),
      inst('No Logo Bank', null),
      inst('example bank', 'https://logos.example.test/a2.png'),
      ...Array.from({ length: 40 }, (_, i) => inst(`Bank ${i}`, `https://logos.example.test/${i}.png`)),
    ];
    const out = publicLogoList(rows);
    expect(out).toHaveLength(PUBLIC_INSTITUTIONS_MAX);
    expect(PUBLIC_INSTITUTIONS_MAX).toBe(24);
    expect(out[0]).toEqual({ name: 'Example Bank', logoUrl: 'https://logos.example.test/a.png' });
    expect(out[1]).toEqual({ name: 'Bank 0', logoUrl: 'https://logos.example.test/0.png' });
    expect(out.every((o) => Object.keys(o).sort().join() === 'logoUrl,name')).toBe(true);
  });
});

const d = shouldRunSpendingDb ? describe : describe.skip;

d('GET /public/institutions (Postgres)', () => {
  let db: ReturnType<typeof asDb>;
  const ids = ['test-pub-logo', 'test-pub-nologo', 'test-pub-off', 'test-pub-http'];

  beforeAll(async () => {
    db = asDb(await openSpendingDb());
    await db.query(`DELETE FROM institutions WHERE id = ANY($1::text[])`, [ids]);
    await db.query(
      `INSERT INTO institutions (id, name, group_key, connect_method, country, currency, sort_order, enabled, logo_url, gmail_senders, aliases) VALUES
         ('test-pub-logo',   'Example Public Bank',   'ca-banks', 'plaid-spending', 'CA', 'CAD', 1, true,  'https://logos.example.test/public.png', '{alerts@bank.example.test}', '{EPB}'),
         ('test-pub-nologo', 'Example Logoless Bank', 'ca-banks', 'plaid-spending', 'CA', 'CAD', 2, true,  NULL, '{}', '{}'),
         ('test-pub-off',    'Example Disabled Bank', 'ca-banks', 'plaid-spending', 'CA', 'CAD', 3, false, 'https://logos.example.test/off.png', '{}', '{}')`,
    );
  });

  beforeEach(() => clearInstitutionCache());

  afterAll(async () => {
    await db.query(`DELETE FROM institutions WHERE id = ANY($1::text[])`, [ids]);
    clearInstitutionCache();
    await closeSpendingDb();
  });

  test('needs no user, returns enabled institutions that have a logo, and nothing but name and logoUrl', async () => {
    const res = await handlePublicInstitutions(event(), { db });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { institutions: Array<Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(['institutions']);
    expect(body.institutions.length).toBeLessThanOrEqual(24);
    // sort_order 1 puts the test row first: the catalog's display order.
    expect(body.institutions[0]).toEqual({ name: 'Example Public Bank', logoUrl: 'https://logos.example.test/public.png' });
    const names = body.institutions.map((i) => i.name);
    expect(names).not.toContain('Example Logoless Bank');
    expect(names).not.toContain('Example Disabled Bank');
    for (const i of body.institutions) {
      expect(Object.keys(i).sort()).toEqual(['logoUrl', 'name']);
      expect(String(i.logoUrl)).toMatch(/^https:\/\//);
    }
    // No ids, sender addresses, aliases or counts leak.
    expect(res.body).not.toContain('test-pub-logo');
    expect(res.body).not.toContain('alerts@bank.example.test');
    expect(res.body).not.toContain('EPB');
  });

  test('is cacheable for a day and open to any origin; only GET and OPTIONS', async () => {
    const res = await handlePublicInstitutions(event(), { db });
    expect(res.headers?.['Cache-Control']).toMatch(/^public, max-age=86400\b/);
    expect(res.headers?.['Access-Control-Allow-Origin']).toBe('*');
    expect((await handlePublicInstitutions(event('OPTIONS'), { db })).statusCode).toBe(204);
    const post = await handlePublicInstitutions(event('POST'), { db });
    expect(post.statusCode).toBe(405);
    expect(post.headers?.['Cache-Control']).toBe('no-store');
  });

  test('a burst of requests reads the table once; a failure is a fixed 500 with no detail and is not cached', async () => {
    let calls = 0;
    const counting = { query: (text: string, params?: unknown[]) => { calls += 1; return db.query(text, params as never); } } as typeof db;
    for (let i = 0; i < 5; i += 1) await handlePublicInstitutions(event(), { db: counting });
    expect(calls).toBe(1);

    clearInstitutionCache();
    const broken = { query: async () => { throw new Error('relation "institutions" does not exist'); } } as unknown as typeof db;
    const res = await handlePublicInstitutions(event(), { db: broken });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('relation');
    expect(res.headers?.['Cache-Control']).toBe('no-store');
  });
});
