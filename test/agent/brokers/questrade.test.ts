/**
 * Questrade: symbol mapping, aggregation, token rotation and holdings
 * replacement with a fake API. Synthetic data only.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import {
  aggregatePositions,
  cashBalances,
  isPlausibleRefreshToken,
  QuestradeError,
  questradeHttp,
  toAppSymbol,
  type QuestradeApi,
} from '../../../src/agent/brokers/questrade';
import { handleQuestrade, runQuestradeSchedule } from '../../../src/agent/handlers/questrade';
import type { SpendingPool } from '../../../src/agent/spending/db';
import { decryptToken } from '../../../src/agent/tokenCrypto';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from '../spending/spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('questrade.test: CI=true but DB gate is off');
}

const ON = { QUESTRADE_ENABLED: 'true' };
const T1 = 'refreshTokenNumberOne_abcdefgh';

function event(method: string, resource: string, userId: string | null, body?: unknown): APIGatewayProxyEvent {
  return {
    httpMethod: method,
    resource,
    path: resource,
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    isBase64Encoded: false,
    pathParameters: null,
    requestContext: { authorizer: userId ? { userId } : null, requestId: 'req-qt' },
  } as unknown as APIGatewayProxyEvent;
}

const SYMBOLS = new Map([
  [1, { currency: 'CAD', description: 'Example Equity ETF', securityType: 'Stock' }],
  [2, { currency: 'USD', description: 'Example Corp', securityType: 'Stock' }],
  [3, { currency: 'USD', description: 'Example call', securityType: 'Option' }],
  [4, { currency: 'CAD', description: 'Example Venture', securityType: 'Stock' }],
]);

describe('questrade (pure)', () => {
  it('maps symbols to app symbols', () => {
    expect(toAppSymbol('xeqt.to')).toBe('XEQT.TO');
    expect(toAppSymbol('ABC.VN')).toBe('ABC.V');
    expect(toAppSymbol('AAPL')).toBe('AAPL');
  });

  it('checks token shape', () => {
    expect(isPlausibleRefreshToken(T1)).toBe(true);
    expect(isPlausibleRefreshToken('short')).toBe(false);
    expect(isPlausibleRefreshToken('has spaces in the token here')).toBe(false);
  });

  it('reads cash per currency from balances and skips zero or bad rows', () => {
    expect(
      cashBalances('00000001', 'RESP', {
        perCurrencyBalances: [
          { currency: 'CAD', cash: 54.044 },
          { currency: 'USD', cash: 0 },
          { currency: 'usd', cash: -3.5 },
          { currency: 'X', cash: 9 },
          { currency: 'CAD', cash: 'n/a' },
        ],
      }),
    ).toEqual([
      { accountNumber: '00000001', accountType: 'RESP', currency: 'CAD', cash: 54.04 },
      { accountNumber: '00000001', accountType: 'RESP', currency: 'USD', cash: -3.5 },
    ]);
    expect(cashBalances('1', 'TFSA', null)).toEqual([]);
  });

  it('sums positions per symbol across accounts and skips options and closed rows', () => {
    const out = aggregatePositions(
      [
        {
          accountType: 'TFSA',
          positions: [
            { symbol: 'XEQT.TO', symbolId: 1, openQuantity: 10, currentPrice: 30, totalCost: 250 },
            { symbol: 'EXMP', symbolId: 2, openQuantity: 0, currentPrice: 5, totalCost: 0 },
            { symbol: 'EXMP20Jan27C10.00', symbolId: 3, openQuantity: 1, currentPrice: 1, totalCost: 50 },
          ],
        },
        {
          accountType: 'RRSP',
          positions: [
            { symbol: 'XEQT.TO', symbolId: 1, openQuantity: 5, currentPrice: 31, totalCost: 140 },
            { symbol: 'ABC.VN', symbolId: 4, openQuantity: 100, currentPrice: 0.5, averageEntryPrice: 0.4 },
          ],
        },
      ],
      SYMBOLS,
    );
    expect(out).toEqual([
      { symbol: 'ABC.V', companyName: 'Example Venture', shares: 100, averagePrice: 0.4, currentPrice: 0.5, currency: 'CAD', accounts: ['RRSP'] },
      { symbol: 'XEQT.TO', companyName: 'Example Equity ETF', shares: 15, averagePrice: 26, currentPrice: 31, currency: 'CAD', accounts: ['TFSA', 'RRSP'] },
    ]);
  });

  it('http client refuses an api_server that is not Questrade and maps 400 to TOKEN_INVALID', async () => {
    const respond = (status: number, body: unknown) =>
      (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    await expect(questradeHttp(respond(400, {})).refresh(T1)).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
    await expect(
      questradeHttp(respond(200, { access_token: 'a', refresh_token: 'b', api_server: 'https://evil.example.com/' })).refresh(T1),
    ).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const ok = await questradeHttp(
      respond(200, { access_token: 'a', refresh_token: 'b', api_server: 'https://api05.iq.questrade.com/' }),
    ).refresh(T1);
    expect(ok).toEqual({ accessToken: 'a', refreshToken: 'b', apiServer: 'https://api05.iq.questrade.com' });
  });

  it('routes are 404 when disabled and 401 without a user; bad token shape is 400', async () => {
    const noDb = { query: async () => { throw new Error('no DB'); } } as unknown as SpendingPool;
    expect((await handleQuestrade(event('GET', '/questrade/status', 'u'), { db: noDb, env: {} })).statusCode).toBe(404);
    expect((await handleQuestrade(event('GET', '/questrade/status', null), { db: noDb, env: ON })).statusCode).toBe(401);
    expect(
      (await handleQuestrade(event('POST', '/questrade/connect', 'u', { refreshToken: 'x' }), { db: noDb, env: ON })).statusCode,
    ).toBe(400);
    expect(await runQuestradeSchedule({ db: noDb, env: {} })).toEqual({ synced: 0, failed: 0 });
  });
});

function fakeApi(): QuestradeApi & { valid: Set<string>; n: number } {
  const api = {
    valid: new Set([T1]),
    n: 0,
    async refresh(token: string) {
      if (!api.valid.has(token)) throw new QuestradeError('TOKEN_INVALID');
      api.valid.delete(token); // single use
      api.n += 1;
      const next = `rotatedRefreshToken_${api.n}_xxxxxxxx`;
      api.valid.add(next);
      return { accessToken: `acc${api.n}`, refreshToken: next, apiServer: 'https://api01.iq.questrade.com' };
    },
    async get(_t: unknown, path: string) {
      if (path === 'v1/accounts') return { accounts: [{ type: 'TFSA', number: '00000001', status: 'Active' }] };
      if (path.endsWith('/balances')) {
        return {
          perCurrencyBalances: [
            { currency: 'CAD', cash: 54.04, marketValue: 120 },
            { currency: 'USD', cash: 0, marketValue: 0 },
          ],
        };
      }
      if (path.startsWith('v1/accounts/')) {
        return { positions: [{ symbol: 'XEQT.TO', symbolId: 1, openQuantity: 4, currentPrice: 30, totalCost: 100 }] };
      }
      if (path.startsWith('v1/symbols')) return { symbols: [{ symbolId: 1, currency: 'CAD', description: 'Example Equity ETF', securityType: 'Stock' }] };
      throw new Error(`unexpected ${path}`);
    },
  };
  return api;
}

(shouldRunSpendingDb ? describe : describe.skip)('questrade (Postgres)', () => {
  afterAll(async () => {
    const c = await openSpendingDb();
    await c.query(`DELETE FROM holdings WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await c.query(`DELETE FROM bank_accounts WHERE user_id = ANY($1::text[]) AND source = 'questrade'`, [[SPEND_USER.A, SPEND_USER.B]]);
    await c.query(`DELETE FROM portfolios WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await c.query(`DELETE FROM broker_connections WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await closeSpendingDb();
  });

  it('connects, stores the rotated token encrypted, replaces holdings, and flags a dead token', async () => {
    const c = await openSpendingDb();
    const db = asDb(c) as unknown as SpendingPool;
    const api = fakeApi();
    const user = SPEND_USER.A;

    const connect = await handleQuestrade(event('POST', '/questrade/connect', user, { refreshToken: T1 }), { db, api, env: ON });
    expect(connect.statusCode).toBe(200);
    expect(JSON.parse(connect.body)).toEqual({ connected: true, holdings: 1, accounts: 1 });

    const stored = await c.query(`SELECT refresh_token_encrypted, api_server FROM broker_connections WHERE user_id = $1 AND broker_type = 'questrade'`, [user]);
    expect(stored.rows[0].refresh_token_encrypted).not.toContain('rotated');
    expect(await decryptToken(String(stored.rows[0].refresh_token_encrypted))).toBe('rotatedRefreshToken_1_xxxxxxxx');

    // Sync uses the stored token and rotates again; holdings are replaced, not added.
    expect((await handleQuestrade(event('POST', '/questrade/sync', user), { db, api, env: ON })).statusCode).toBe(200);
    expect((await runQuestradeSchedule({ db, api, env: ON }))).toEqual({ synced: 1, failed: 0 });
    const h = await c.query(`SELECT symbol, shares::float AS shares, average_price::float AS avg, currency FROM holdings WHERE user_id = $1 AND broker_source = 'questrade'`, [user]);
    expect(h.rows).toEqual([{ symbol: 'XEQT.TO', shares: 4, avg: 25, currency: 'CAD' }]);
    const cash = await c.query(
      `SELECT bank_name, account_type, currency, current_balance::float AS balance FROM bank_accounts WHERE user_id = $1 AND source = 'questrade'`,
      [user],
    );
    expect(cash.rows).toEqual([{ bank_name: 'Questrade', account_type: 'brokerage_cash', currency: 'CAD', balance: 54.04 }]);

    // Token revoked on Questrade's side -> reconnect needed.
    api.valid.clear();
    const dead = await handleQuestrade(event('POST', '/questrade/sync', user), { db, api, env: ON });
    expect(dead.statusCode).toBe(400);
    expect(JSON.parse(dead.body).error.code).toBe('QUESTRADE_TOKEN_INVALID');
    const status = JSON.parse((await handleQuestrade(event('GET', '/questrade/status', user), { db, api, env: ON })).body);
    expect(status).toMatchObject({ connected: false, needsReconnect: true, holdings: 1 });

    // Other users see nothing; disconnect removes holdings and tokens.
    const other = JSON.parse((await handleQuestrade(event('GET', '/questrade/status', SPEND_USER.B), { db, api, env: ON })).body);
    expect(other).toMatchObject({ connected: false, holdings: 0 });
    await handleQuestrade(event('DELETE', '/questrade/connection', user), { db, api, env: ON });
    const after = await c.query(`SELECT COUNT(*)::int AS n FROM holdings WHERE user_id = $1 AND broker_source = 'questrade'`, [user]);
    expect(after.rows[0].n).toBe(0);
    const cashAfter = await c.query(`SELECT COUNT(*)::int AS n FROM bank_accounts WHERE user_id = $1 AND source = 'questrade'`, [user]);
    expect(cashAfter.rows[0].n).toBe(0);
    const tok = await c.query(`SELECT refresh_token_encrypted FROM broker_connections WHERE user_id = $1`, [user]);
    expect(tok.rows[0].refresh_token_encrypted).toBeNull();
    // Disconnected, not forgotten: the web app keeps a "Disconnected" row.
    const gone = JSON.parse((await handleQuestrade(event('GET', '/questrade/status', user), { db, api, env: ON })).body);
    expect(gone).toMatchObject({ connected: false, holdings: 0 });
    expect(typeof gone.disconnectedAt).toBe('string');
    expect(other.disconnectedAt).toBeNull();
  });
});
