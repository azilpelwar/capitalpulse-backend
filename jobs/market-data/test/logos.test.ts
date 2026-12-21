import { describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/cli.js';
import type { DbPool, Queryable } from '../src/db.js';
import { createLogoDevClient, type LogoDevClient, type LogoResult } from '../src/logos/logo-dev.js';
import { logoLookups, lookupName } from '../src/logos/lookup.js';
import { logoKey, runSecurityLogos } from '../src/logos/run.js';

const ENV = {
  LOGO_DEV_SECRET_KEY: 'sk_test',
  LOGO_BUCKET: 'bucket',
  LOGO_PUBLIC_BASE_URL: 'https://logos.example.com/',
};

describe('logoLookups', () => {
  it('maps markets to Logo.dev identifiers', () => {
    expect(logoLookups({ market: 'US', symbol: 'aapl', exchange: 'NASDAQ', isin: null })).toEqual([
      { param: 'ticker', value: 'AAPL' },
    ]);
    expect(logoLookups({ market: 'CA', symbol: 'ZMMK', exchange: 'TSX', isin: null })).toEqual([
      { param: 'ticker', value: 'ZMMK.TO' },
    ]);
    expect(logoLookups({ market: 'CA', symbol: 'ABC', exchange: 'TSXV', isin: null })).toEqual([
      { param: 'ticker', value: 'ABC.V' },
    ]);
    expect(logoLookups({ market: 'CA', symbol: 'AAPL.NE', exchange: null, isin: null })).toEqual([
      { param: 'ticker', value: 'AAPL.NE' },
      { param: 'ticker', value: 'AAPL' },
    ]);
    expect(logoLookups({ market: 'IN', symbol: 'INFY', exchange: 'NSE', isin: 'ine009a01021' })).toEqual([
      { param: 'isin', value: 'INE009A01021' },
      { param: 'ticker', value: 'INFY.NS' },
    ]);
    expect(logoLookups({ market: 'IN', symbol: '500209', exchange: 'BSE', isin: null })).toEqual([
      { param: 'ticker', value: '500209.BO' },
    ]);
  });
});

describe('Indian name fallback', () => {
  it('adds a company-name lookup after ISIN and ticker', () => {
    expect(
      logoLookups({ market: 'IN', symbol: 'FEDERALBNK', exchange: 'NSE', isin: 'INE171A01029', name: 'Federal Bank Ltd.' }),
    ).toEqual([
      { param: 'isin', value: 'INE171A01029' },
      { param: 'ticker', value: 'FEDERALBNK.NS' },
      { param: 'name', value: 'Federal Bank' },
    ]);
    // Not for other markets.
    expect(logoLookups({ market: 'US', symbol: 'AAPL', exchange: null, isin: null, name: 'Apple Inc' })).toHaveLength(1);
  });

  it('skips depository descriptions that are not company names', () => {
    expect(lookupName('AFTER SUB DIVISION')).toBeNull();
    expect(lookupName('FEDERAL BANK LIMITED - EQ SHARES RS 2/-')).toBeNull();
    expect(lookupName('THE TATA POWER COMPANY LIMITED')).toBe('THE TATA POWER COMPANY');
    expect(lookupName('')).toBeNull();
  });
});

describe('createLogoDevClient', () => {
  it('sends the secret key and reads the signed url', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ data: { url: 'https://dl.logo.dev/x?sig=1', etag: 'e1' } }), {
        status: 200,
      }),
    );
    const client = createLogoDevClient('sk_test', fetchImpl as unknown as typeof fetch);
    await expect(client.lookup({ param: 'ticker', value: 'ZMMK.TO' })).resolves.toEqual({
      kind: 'found',
      downloadUrl: 'https://dl.logo.dev/x?sig=1',
      etag: 'e1',
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.logo.dev/v2/brands/logo?ticker=ZMMK.TO');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk_test');
  });

  it('maps 404, 202 and credit errors', async () => {
    const statuses: Array<[number, LogoResult['kind']]> = [
      [404, 'not_found'],
      [202, 'pending'],
      [402, 'stop'],
      [401, 'stop'],
      [400, 'not_found'],
    ];
    for (const [status, kind] of statuses) {
      const client = createLogoDevClient(
        'sk',
        (async () => new Response(JSON.stringify({ error: { code: 'x' } }), { status })) as unknown as typeof fetch,
      );
      expect((await client.lookup({ param: 'ticker', value: 'A' })).kind).toBe(kind);
    }
  });

  it('downloads png only, without sending the key', async () => {
    const fetchImpl = vi.fn(async () => new Response(Buffer.from('png'), { headers: { 'content-type': 'image/png' } }));
    const client = createLogoDevClient('sk_test', fetchImpl as unknown as typeof fetch);
    const out = await client.download('https://dl.logo.dev/x?sig=1');
    expect(out.contentType).toBe('image/png');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('format=png');
    expect(url).toContain('size=128');
    expect(init.headers).toBeUndefined();

    const svg = createLogoDevClient(
      'sk',
      (async () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })) as unknown as typeof fetch,
    );
    await expect(svg.download('https://dl.logo.dev/y')).rejects.toThrow(/unexpected type/);
  });
});

describe('cli logos', () => {
  it('parses flags', () => {
    expect(parseArgs(['logos', '--dry-run', '--limit', '5'])).toEqual({
      ok: true,
      command: 'logos',
      options: { dryRun: true, limit: 5 },
    });
    expect(parseArgs(['logos', '--limit', '0']).ok).toBe(false);
  });
});

type Row = Record<string, unknown>;

function fakePool(candidates: Row[], callsThisMonth = 0, institutions: Row[] = [], amcs: Row[] = []) {
  const updates: Array<{ sql: string; params: readonly unknown[] }> = [];
  const jobFinish: unknown[][] = [];
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes('INSERT INTO job_runs')) {
      return { rows: [{ id: '7' }], rowCount: 1 };
    }
    if (sql.includes('UPDATE job_runs')) {
      jobFinish.push([...params]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM job_runs')) {
      return { rows: [{ calls: String(callsThisMonth) }], rowCount: 1 };
    }
    if (sql.includes('FROM securities s')) {
      return { rows: candidates, rowCount: candidates.length };
    }
    if (sql.includes('FROM institutions i')) {
      return { rows: institutions, rowCount: institutions.length };
    }
    if (sql.includes('FROM mf_amcs a')) {
      return { rows: amcs, rowCount: amcs.length };
    }
    if (sql.includes('UPDATE securities') || sql.includes('UPDATE institutions') || sql.includes('UPDATE mf_amcs')) {
      updates.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const pool = { query: query as Queryable['query'] } as unknown as DbPool;
  return { pool, updates, jobFinish, query };
}

function security(id: number, extra: Row = {}): Row {
  return { id, market: 'US', symbol: `S${id}`, exchange: null, isin: null, logo_url: null, logo_etag: null, ...extra };
}

function fakeClient(results: LogoResult[]): LogoDevClient & { lookup: ReturnType<typeof vi.fn> } {
  const queue = [...results];
  return {
    lookup: vi.fn(async () => queue.shift() ?? { kind: 'not_found' }),
    download: vi.fn(async () => ({ body: Buffer.from('img'), contentType: 'image/png' })),
  };
}

describe('runSecurityLogos', () => {
  it('looks institutions up by domain first and stores them on institutions', async () => {
    const { pool, updates, query } = fakePool(
      [security(1)],
      0,
      [{ id: 'rbc', domain: ' RBC.com ', logo_url: null, logo_etag: null }],
    );
    const client = fakeClient([
      { kind: 'found', downloadUrl: 'https://dl/rbc', etag: 'r1' },
      { kind: 'not_found' },
    ]);
    const put = vi.fn(async () => undefined);
    const { stats } = await runSecurityLogos(pool, { dryRun: false, limit: 5 }, { client, put, env: ENV });

    expect(client.lookup.mock.calls[0]?.[0]).toEqual({ param: 'domain', value: 'rbc.com' });
    expect(stats).toMatchObject({ candidates: 2, found: 1, notFound: 1 });
    const key = logoKey('inst-rbc', Buffer.from('img'), 'image/png');
    expect(key).toMatch(/^logos\/inst-rbc-[0-9a-f]{12}\.png$/);
    expect(updates[0]?.sql).toContain('UPDATE institutions');
    expect(updates[0]?.params).toEqual(['rbc', `https://logos.example.com/${key}`, 'logo.dev', 'r1']);
    expect(updates[1]?.sql).toContain('UPDATE securities');
    // Securities get what is left of the per-run limit.
    const secCall = query.mock.calls.find(([sql]) => String(sql).includes('FROM securities s'));
    expect(secCall?.[1]?.[0]).toBe(4);
  });


  it('looks mutual fund houses up by domain and stores them on mf_amcs', async () => {
    const { pool, updates } = fakePool([], 0, [], [{ id: 'hdfc', name: 'HDFC Mutual Fund', domain: 'hdfcfund.com', logo_url: null, logo_etag: null }]);
    const client = fakeClient([{ kind: 'found', downloadUrl: 'https://dl/hdfc', etag: 'h1' }]);
    const put = vi.fn(async () => undefined);
    const { stats } = await runSecurityLogos(pool, { dryRun: false, limit: 5 }, { client, put, env: ENV });
    expect(client.lookup.mock.calls[0]?.[0]).toEqual({ param: 'domain', value: 'hdfcfund.com' });
    expect(stats.found).toBe(1);
    const key = logoKey('amc-hdfc', Buffer.from('img'), 'image/png');
    expect(updates[0]?.sql).toContain('UPDATE mf_amcs');
    expect(updates[0]?.params).toEqual(['hdfc', `https://logos.example.com/${key}`, 'logo.dev', 'h1']);
  });

  it('looks a fund house with no known domain up by its AMFI name', async () => {
    const { pool, updates } = fakePool([], 0, [], [
      { id: 'new-house-mutual-fund', name: 'New House Mutual Fund', domain: null, logo_url: null, logo_etag: null },
    ]);
    const client = fakeClient([{ kind: 'found', downloadUrl: 'https://dl/new', etag: 'n1' }]);
    await runSecurityLogos(pool, { dryRun: false, limit: 5 }, { client, put: vi.fn(async () => undefined), env: ENV });
    expect(client.lookup.mock.calls[0]?.[0]).toEqual({ param: 'name', value: 'New House Mutual Fund' });
    expect(updates[0]?.sql).toContain('UPDATE mf_amcs');
  });

  it('stores a found logo under a hashed key and records misses', async () => {
    const { pool, updates, jobFinish } = fakePool([security(1), security(2)]);
    const client = fakeClient([
      { kind: 'found', downloadUrl: 'https://dl/1', etag: 'e1' },
      { kind: 'not_found' },
    ]);
    const put = vi.fn(async () => undefined);
    const { code, stats } = await runSecurityLogos(pool, { dryRun: false }, { client, put, env: ENV });

    expect(code).toBe(0);
    expect(stats).toMatchObject({ found: 1, notFound: 1, apiCalls: 2 });
    const key = logoKey(1, Buffer.from('img'), 'image/png');
    expect(put).toHaveBeenCalledWith({ key, body: Buffer.from('img'), contentType: 'image/png' });
    expect(updates[0]?.params).toEqual([1, `https://logos.example.com/${key}`, 'logo.dev', 'e1']);
    expect(updates[1]?.sql).toContain('logo_checked_at = now()');
    expect(updates[1]?.params).toEqual([2]);
    expect(jobFinish[0]?.[1]).toBe('succeeded');
  });

  it('skips the download when the etag is unchanged', async () => {
    const { pool } = fakePool([security(1, { logo_url: 'https://x/a.png', logo_etag: 'e1' })]);
    const client = fakeClient([{ kind: 'found', downloadUrl: 'https://dl/1', etag: 'e1' }]);
    const put = vi.fn(async () => undefined);
    const { stats } = await runSecurityLogos(pool, { dryRun: false }, { client, put, env: ENV });
    expect(stats.unchanged).toBe(1);
    expect(client.download).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('stops at the monthly budget', async () => {
    const { pool } = fakePool([security(1), security(2)], 199);
    const client = fakeClient([{ kind: 'not_found' }, { kind: 'not_found' }]);
    const { stats } = await runSecurityLogos(pool, { dryRun: false }, { client, put: vi.fn(), env: ENV });
    expect(client.lookup).toHaveBeenCalledTimes(1);
    expect(stats.stoppedReason).toBe('monthly budget used');
  });

  it('stops the run on out-of-credits and fails on a bad key', async () => {
    const credits = fakePool([security(1), security(2)]);
    const r1 = await runSecurityLogos(
      credits.pool,
      { dryRun: false },
      { client: fakeClient([{ kind: 'stop', status: 402, code: 'insufficient_credits' }]), put: vi.fn(), env: ENV },
    );
    expect(r1.code).toBe(0);
    expect(r1.stats.pending).toBe(1);
    expect(credits.updates).toHaveLength(0);

    const badKey = fakePool([security(1)]);
    const r2 = await runSecurityLogos(
      badKey.pool,
      { dryRun: false },
      { client: fakeClient([{ kind: 'stop', status: 401, code: 'unauthorized' }]), put: vi.fn(), env: ENV },
    );
    expect(r2.code).toBe(1);
  });

  it('dry run makes no lookups and no writes', async () => {
    const { pool, updates, query } = fakePool([security(1)]);
    const client = fakeClient([]);
    await runSecurityLogos(pool, { dryRun: true }, { client, put: vi.fn(), env: ENV });
    expect(client.lookup).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO job_runs'))).toBe(false);
  });

  it('refuses to run without config', async () => {
    const { pool } = fakePool([]);
    const { code } = await runSecurityLogos(pool, { dryRun: false }, { env: {} });
    expect(code).toBe(1);
  });
});
