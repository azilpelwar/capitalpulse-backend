import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSnapshotIndexes,
  decideAssetType,
  indiaIsinAssetType,
  isDowngrade,
  nameTypeSuggestion,
  type AssetTypeDecision,
  type SecurityForClassify,
} from '../src/sectors/asset-type.js';
import { parseArgs } from '../src/cli.js';
import { runFetchSources } from '../src/sectors/fetch-sources.js';
import {
  parseNasdaqSectorCsv,
  parseNseSectorCsv,
  parseTmxSectorCsv,
} from '../src/sectors/parsers/index.js';
import { ensureSectorSnapshots, missingSnapshotSources } from '../src/sectors/ensure-snapshots.js';
import { runSectorClassify } from '../src/sectors/sector-classify.js';
import {
  SEC_FUND_TICKERS_URL,
  SEC_TICKERS_URL,
  US_ORIGIN_META_KEY,
  buildEdgarSnapshots,
  secSubmissionsUrl,
  sicToSectorLabel,
} from '../src/sectors/sec-edgar.js';
import type { SectorS3 } from '../src/sectors/s3.js';
import {
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
  readBodyCapped,
} from '../src/sectors/http.js';
import {
  STALE_SNAPSHOT_DAYS,
} from '../src/sectors/sources.js';
import {
  STALE_TMX_MANUAL_DAYS,
  TMX_SOURCE,
  discoverTmxSpreadsheetUrl,
  staleThresholdDays,
} from '../src/sectors/tmx-source.js';
import { validateTmxWorkbook } from '../src/sectors/tmx-workbook.js';
import { SourceLayoutError } from '../src/sectors/types.js';
import type { DbPool, Queryable } from '../src/db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixture(name: string): string {
  return readFileSync(path.join(root, 'test/fixtures/sectors', name), 'utf8');
}

function fixtureBuf(name: string): Buffer {
  return readFileSync(path.join(root, 'test/fixtures/sectors', name));
}

function mockS3(
  objects: Map<string, { body: Buffer; lastModified: Date; metadata?: Record<string, string> }>,
): SectorS3 {
  return {
    putObject: vi.fn(async ({ key, body, metadata }) => {
      objects.set(key, {
        body,
        lastModified: new Date(),
        metadata: metadata ?? {},
      });
    }),
    getObject: vi.fn(async ({ key }) => {
      const hit = objects.get(key);
      if (!hit) {
        throw new Error(`missing ${key}`);
      }
      return hit.body;
    }),
    headObject: vi.fn(async ({ key }) => {
      const hit = objects.get(key);
      if (!hit) {
        throw new Error(`missing ${key}`);
      }
      return { lastModified: hit.lastModified, metadata: hit.metadata ?? {} };
    }),
    listPrefix: vi.fn(async ({ prefix }) =>
      [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, v]) => ({ key, lastModified: v.lastModified })),
    ),
  };
}

function security(partial: Partial<SecurityForClassify> & Pick<SecurityForClassify, 'id' | 'market' | 'symbol'>): SecurityForClassify {
  return {
    exchange: null,
    isin: null,
    name: null,
    asset_type: null,
    asset_type_override: null,
    sector: null,
    sector_override: null,
    industry: null,
    country: null,
    classification_source: null,
    classified_at: null,
    ...partial,
  };
}

function decision(partial: Partial<AssetTypeDecision> & Pick<AssetTypeDecision, 'assetType' | 'rule'>): AssetTypeDecision {
  return {
    sector: null,
    industry: null,
    country: null,
    ...partial,
  };
}

describe('sector parsers', () => {
  it('parses NSE fixture', () => {
    const rows = parseNseSectorCsv(fixture('nse_sample.csv'));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows.find((r) => r.symbol === 'INFY')?.isin).toBe('INE009A01021');
    expect(rows.find((r) => r.symbol === 'INFY')?.rawLabel).toBe('Information Technology');
  });

  it('parses TMX fixture', () => {
    const rows = parseTmxSectorCsv(fixture('tmx_sample.csv'));
    expect(rows.map((r) => r.symbol)).toContain('SHOP');
    expect(rows.find((r) => r.symbol === 'SHOP')?.rawLabel).toBe('Information Technology');
  });

  it('parses Nasdaq fixture including empty sector (not dropped)', () => {
    const rows = parseNasdaqSectorCsv(fixture('nasdaq_sample.csv'));
    expect(rows.find((r) => r.symbol === 'AAPL')?.rawLabel).toBe('Technology');
    expect(rows.find((r) => r.symbol === 'XYZ')?.rawLabel).toBe('Miscellaneous');
    const empty = rows.find((r) => r.symbol === 'EMPTYSEC');
    expect(empty).toBeDefined();
    expect(empty?.rawLabel).toBeUndefined();
  });

  it('throws SourceLayoutError on broken NSE layout', () => {
    expect(() => parseNseSectorCsv(fixture('nse_broken.csv'))).toThrow(SourceLayoutError);
  });

  it('throws SourceLayoutError on broken TMX layout', () => {
    expect(() => parseTmxSectorCsv(fixture('tmx_broken.csv'))).toThrow(SourceLayoutError);
  });

  it('throws SourceLayoutError on broken Nasdaq layout', () => {
    expect(() => parseNasdaqSectorCsv(fixture('nasdaq_broken.csv'))).toThrow(SourceLayoutError);
  });
});

describe('asset-type rules 1–6', () => {
  const emptyIndexes = buildSnapshotIndexes([], []);

  it('rule 1: asset_type_override wins', () => {
    const d = decideAssetType(
      security({ id: 1, market: 'US', symbol: 'X', asset_type_override: 'ETF', asset_type: 'EQUITY' }),
      emptyIndexes,
      () => null,
    );
    expect(d.rule).toBe('rule:1:asset_type_override');
    expect(d.assetType).toBe('ETF');
  });

  it('rule 2: broker type skipped when nothing stored', () => {
    const d = decideAssetType(
      security({ id: 2, market: 'US', symbol: 'AAPL' }),
      emptyIndexes,
      () => null,
    );
    expect(d.rule).not.toBe('rule:2:broker');
  });

  it('rule 3: INE → EQUITY, INF with symbol → ETF', () => {
    expect(
      indiaIsinAssetType(security({ id: 3, market: 'IN', symbol: 'INFY', isin: 'INE009A01021' })),
    ).toBe('EQUITY');
    expect(
      indiaIsinAssetType(
        security({ id: 4, market: 'IN', symbol: 'NIFTYBEES', isin: 'INF204KB14I2', exchange: 'NSE' }),
      ),
    ).toBe('ETF');
  });

  it('rule 4: stock list → EQUITY with mapped sector', () => {
    const nseRows = parseNseSectorCsv(fixture('nse_sample.csv'));
    const indexes = buildSnapshotIndexes([{ source: 'nse', rows: nseRows }], []);
    const d = decideAssetType(
      security({ id: 5, market: 'IN', symbol: 'INFY', isin: 'INE009A01021' }),
      indexes,
      (source, raw) => (source === 'nse' && raw === 'Information Technology' ? 'Information Technology' : null),
    );
    // Rule 3 fires first for INE…
    expect(d.rule).toBe('rule:3:isin_india');
    expect(d.assetType).toBe('EQUITY');
  });

  it('rule 4 without ISIN uses stock list', () => {
    const nasdaqRows = parseNasdaqSectorCsv(fixture('nasdaq_sample.csv'));
    const indexes = buildSnapshotIndexes([{ source: 'nasdaq', rows: nasdaqRows }], []);
    const d = decideAssetType(
      security({ id: 6, market: 'US', symbol: 'AAPL' }),
      indexes,
      (source, raw) => (raw === 'Technology' ? 'Information Technology' : null),
    );
    expect(d.rule).toBe('rule:4:stock_list:nasdaq');
    expect(d.assetType).toBe('EQUITY');
    expect(d.sector).toBe('Information Technology');
  });

  it('unmapped NSE/Nasdaq labels stay Unclassified (never guessed)', () => {
    const nseRows = parseNseSectorCsv(fixture('nse_sample.csv'));
    const nasdaqRows = parseNasdaqSectorCsv(fixture('nasdaq_sample.csv'));
    const indexes = buildSnapshotIndexes(
      [
        { source: 'nse', rows: nseRows },
        { source: 'nasdaq', rows: nasdaqRows },
      ],
      [],
    );
    // Only unambiguous maps — leave Services/Diversified/Miscellaneous/empty unmapped.
    const mapSector = (source: 'nse' | 'tmx' | 'nasdaq' | 'tmx_etp' | 'nasdaq_etf', raw: string) => {
      if (source === 'nse' && raw === 'Information Technology') return 'Information Technology';
      if (source === 'nse' && raw === 'Financial Services') return 'Financials';
      if (source === 'nse' && raw === 'Oil Gas & Consumable Fuels') return 'Energy';
      if (source === 'nasdaq' && raw === 'Technology') return 'Information Technology';
      if (source === 'nasdaq' && raw === 'Finance') return 'Financials';
      return null;
    };

    const ports = decideAssetType(
      security({ id: 20, market: 'IN', symbol: 'ADANIPORTS', isin: 'INE742F01042' }),
      indexes,
      mapSector,
    );
    // INE → rule 3 EQUITY; sector from NSE label Services is unmapped → Unclassified
    expect(ports.assetType).toBe('EQUITY');
    expect(ports.sector).toBe('Unclassified');

    const misc = decideAssetType(
      security({ id: 21, market: 'US', symbol: 'XYZ' }),
      indexes,
      mapSector,
    );
    expect(misc.rule).toBe('rule:4:stock_list:nasdaq');
    expect(misc.sector).toBe('Unclassified');

    const empty = decideAssetType(
      security({ id: 22, market: 'US', symbol: 'EMPTYSEC' }),
      indexes,
      mapSector,
    );
    expect(empty.rule).toBe('rule:4:stock_list:nasdaq');
    expect(empty.sector).toBe('Unclassified');
  });

  it('rule 5: ETF list → ETF (skips when list empty)', () => {
    const indexes = buildSnapshotIndexes([], [
      { source: 'nasdaq_etf', rows: [{ symbol: 'SPY' }] },
    ]);
    const d = decideAssetType(
      security({ id: 7, market: 'US', symbol: 'SPY' }),
      indexes,
      () => null,
    );
    expect(d.rule).toBe('rule:5:etf_list:nasdaq_etf');
    expect(d.assetType).toBe('ETF');
    expect(d.sector).toBeNull();
  });

  it('rule 6: otherwise OTHER', () => {
    const d = decideAssetType(
      security({ id: 8, market: 'US', symbol: 'ZZZZ' }),
      emptyIndexes,
      () => null,
    );
    expect(d.rule).toBe('rule:6:other');
    expect(d.assetType).toBe('OTHER');
    expect(d.sector).toBe('Unclassified');
  });

  it('rule 3 INE without snapshot ISIN hit is still EQUITY (Unclassified sector)', () => {
    const d = decideAssetType(
      security({
        id: 81,
        market: 'IN',
        symbol: 'NOTONSE',
        isin: 'INEORPH01017',
        classified_at: null,
      }),
      emptyIndexes,
      () => null,
    );
    expect(d.rule).toBe('rule:3:isin_india');
    expect(d.assetType).toBe('EQUITY');
    expect(d.sector).toBe('Unclassified');
  });

  it('name heuristics never assign a type (suggestions only)', () => {
    expect(nameTypeSuggestion('Foo ETF Bar')).toBe('ETF');
    expect(nameTypeSuggestion('NIFTYBEES')).toBe('BEES');
    const d = decideAssetType(
      security({ id: 9, market: 'US', symbol: 'FOO', name: 'Something ETF Trust' }),
      emptyIndexes,
      () => null,
    );
    expect(d.assetType).toBe('OTHER');
    expect(d.rule).toBe('rule:6:other');
  });
});

describe('isDowngrade', () => {
  it('never-classified rows are never a downgrade', () => {
    expect(
      isDowngrade(
        security({ id: 1, market: 'US', symbol: 'X', classified_at: null, asset_type: null }),
        decision({ assetType: 'OTHER', rule: 'rule:6:other', sector: 'Unclassified' }),
      ),
    ).toBe(false);
  });

  it('never keeps a row stored as rule:6:other', () => {
    expect(
      isDowngrade(
        security({
          id: 2,
          market: 'US',
          symbol: 'Y',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'OTHER',
          sector: 'Unclassified',
          classification_source: 'rule:6:other',
        }),
        decision({ assetType: 'ETF', rule: 'rule:5:etf_list:nasdaq_etf' }),
      ),
    ).toBe(false);
  });

  it('(a) OTHER wiping a known non-OTHER asset_type is a downgrade', () => {
    expect(
      isDowngrade(
        security({
          id: 3,
          market: 'US',
          symbol: 'Z',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'EQUITY',
          sector: 'Financials',
          classification_source: 'rule:4:stock_list:nasdaq',
        }),
        decision({ assetType: 'OTHER', rule: 'rule:6:other', sector: 'Unclassified' }),
      ),
    ).toBe(true);
  });

  it('(b) losing a real sector to Unclassified on EQUITY is a downgrade', () => {
    expect(
      isDowngrade(
        security({
          id: 4,
          market: 'IN',
          symbol: 'INE1',
          isin: 'INEAAAA01017',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'EQUITY',
          sector: 'Financials',
          classification_source: 'rule:3:isin_india',
        }),
        decision({
          assetType: 'EQUITY',
          rule: 'rule:3:isin_india',
          sector: 'Unclassified',
        }),
      ),
    ).toBe(true);
  });

  it('ETF/FUND reclassification is not a downgrade', () => {
    expect(
      isDowngrade(
        security({
          id: 5,
          market: 'US',
          symbol: 'SPY',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'EQUITY',
          sector: 'Financials',
          classification_source: 'rule:4:stock_list:nasdaq',
        }),
        decision({ assetType: 'ETF', rule: 'rule:5:etf_list:nasdaq_etf', sector: null }),
      ),
    ).toBe(false);
  });

  it('upgrading Unclassified sector to a real sector is not a downgrade', () => {
    expect(
      isDowngrade(
        security({
          id: 6,
          market: 'IN',
          symbol: 'INE2',
          isin: 'INEBBBB01017',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'EQUITY',
          sector: 'Unclassified',
          classification_source: 'rule:3:isin_india',
        }),
        decision({
          assetType: 'EQUITY',
          rule: 'rule:3:isin_india',
          sector: 'Information Technology',
        }),
      ),
    ).toBe(false);
  });

  it('rule 1 asset_type_override is never a downgrade (even with null sector)', () => {
    expect(
      isDowngrade(
        security({
          id: 7,
          market: 'US',
          symbol: 'ATO',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'EQUITY',
          sector: 'Financials',
          classification_source: 'rule:4:stock_list:nasdaq',
          asset_type_override: 'EQUITY',
        }),
        decision({
          assetType: 'EQUITY',
          rule: 'rule:1:asset_type_override',
          sector: null,
        }),
      ),
    ).toBe(false);
  });

  it('rule 2 broker is never a downgrade (even with null sector)', () => {
    expect(
      isDowngrade(
        security({
          id: 8,
          market: 'US',
          symbol: 'BRK',
          classified_at: new Date('2026-01-01T00:00:00Z'),
          asset_type: 'EQUITY',
          sector: 'Financials',
          classification_source: 'rule:4:stock_list:nasdaq',
        }),
        // OTHER would wipe stored EQUITY — false only because rule 2 is exempt.
        decision({
          assetType: 'OTHER',
          rule: 'rule:2:broker',
          sector: 'Unclassified',
        }),
      ),
    ).toBe(false);
  });
});

describe('cli parseArgs sector commands', () => {
  it('parses fetch-sources --dry-run', () => {
    expect(parseArgs(['fetch-sources', '--dry-run'])).toEqual({
      ok: true,
      command: 'fetch-sources',
      options: { dryRun: true },
    });
  });

  it('parses fetch-sources --source tmx --file', () => {
    expect(parseArgs(['fetch-sources', '--source', 'tmx', '--file', '/tmp/a.xlsx'])).toEqual({
      ok: true,
      command: 'fetch-sources',
      options: { dryRun: false, source: 'tmx', filePath: '/tmp/a.xlsx' },
    });
  });

  it('rejects --file without --source', () => {
    expect(parseArgs(['fetch-sources', '--file', '/tmp/a.xlsx']).ok).toBe(false);
  });

  it('parses classify modes', () => {
    expect(parseArgs(['classify', '--mode', 'unclassified', '--dry-run'])).toEqual({
      ok: true,
      command: 'classify',
      options: { dryRun: true, mode: 'unclassified' },
    });
  });
});

function mockPool(handlers: {
  query: Queryable['query'];
}): DbPool {
  const client = {
    query: handlers.query,
    release: vi.fn(),
  };
  return {
    connect: vi.fn(async () => client),
    query: handlers.query,
    end: vi.fn(async () => undefined),
  } as unknown as DbPool;
}

function jobPool(): DbPool {
  let jobId = 0;
  return mockPool({
    query: vi.fn(async (sql: string) => {
      if (String(sql).includes('INSERT INTO job_runs')) {
        jobId += 1;
        return { rows: [{ id: String(jobId) }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }) as Queryable['query'],
  });
}

describe('download limits (mocked HTTP body)', () => {
  it('exports timeout and size constants', () => {
    expect(DOWNLOAD_TIMEOUT_MS).toBe(60_000);
    expect(MAX_DOWNLOAD_BYTES).toBe(50 * 1024 * 1024);
  });

  it('readBodyCapped rejects when Content-Length exceeds the max', async () => {
    const response = new Response('x', {
      headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
    });
    await expect(readBodyCapped(response, MAX_DOWNLOAD_BYTES)).rejects.toThrow(
      /Content-Length.*MAX_DOWNLOAD_BYTES/i,
    );
  });

  it('readBodyCapped streams and aborts when body exceeds the max', async () => {
    const chunk = new Uint8Array(1024).fill(1);
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 5) {
          controller.enqueue(chunk);
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const response = new Response(stream);
    await expect(readBodyCapped(response, 2048)).rejects.toThrow(/MAX_DOWNLOAD_BYTES/i);
  });

  it('readBodyCapped accepts a body under the cap', async () => {
    const response = new Response('hello-world', {
      headers: { 'content-length': '11' },
    });
    const buf = await readBodyCapped(response, 100);
    expect(buf.toString('utf8')).toBe('hello-world');
  });
});

describe('TMX discovery + workbook validation (fixtures only)', () => {
  it('discovery finds the spreadsheet link in the directory HTML fixture', () => {
    const url = discoverTmxSpreadsheetUrl(fixture('tmx_directory.html'), TMX_SOURCE);
    expect(url).toBe('https://www.tsx.com/en/resource/571');
  });

  it('discovery fails cleanly when no link matches', () => {
    expect(() =>
      discoverTmxSpreadsheetUrl(fixture('tmx_directory_no_link.html'), TMX_SOURCE),
    ).toThrow(/no spreadsheet link matched/i);
  });

  it('validation passes on a good sheet (≥1000 rows)', async () => {
    const v = await validateTmxWorkbook(fixtureBuf('tmx_good.xlsx'));
    expect(v.sheet.sheetName).toMatch(/^TSX Issuers /i);
    expect(v.equitiesRowCount).toBeGreaterThan(0);
    expect(v.etpRowCount).toBeGreaterThan(0);
    expect(v.equitiesCsv).toContain('Company Name,Symbol,Exchange,Sector');
  });

  it('validation fails on the wrong sheet name', async () => {
    await expect(validateTmxWorkbook(fixtureBuf('tmx_wrong_sheet.xlsx'))).rejects.toThrow(
      /expected sheet matching/i,
    );
  });

  it('validation fails on a missing header', async () => {
    await expect(validateTmxWorkbook(fixtureBuf('tmx_missing_header.xlsx'))).rejects.toThrow(
      /missing required headers/i,
    );
  });

  it('validation fails when fewer than 1000 data rows', async () => {
    await expect(validateTmxWorkbook(fixtureBuf('tmx_few_rows.xlsx'))).rejects.toThrow(
      /need ≥ 1000/i,
    );
  });

  it('100-day vs 45-day stale threshold for manual TMX', () => {
    expect(staleThresholdDays('tmx', 'manual', STALE_SNAPSHOT_DAYS)).toBe(STALE_TMX_MANUAL_DAYS);
    expect(staleThresholdDays('tmx', 'discovered', STALE_SNAPSHOT_DAYS)).toBe(STALE_SNAPSHOT_DAYS);
    expect(staleThresholdDays('nse', undefined, STALE_SNAPSHOT_DAYS)).toBe(STALE_SNAPSHOT_DAYS);
    expect(STALE_TMX_MANUAL_DAYS).toBe(100);
    expect(STALE_SNAPSHOT_DAYS).toBe(45);
  });
});

describe('fetch-sources (mocked S3 + HTTP)', () => {
  it('keeps previous snapshot when fetch fails and warns when stale', async () => {
    const objects = new Map([
      [
        'sector-sources/nse/2025-01.csv',
        {
          body: Buffer.from(fixture('nse_sample.csv')),
          lastModified: new Date('2025-01-01T00:00:00Z'),
          metadata: {},
        },
      ],
    ]);
    const s3 = mockS3(objects);

    const { results } = await runFetchSources(
      jobPool(),
      { dryRun: true },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-10-20T00:00:00Z'),
        fetchText: async () => {
          throw new Error('network down');
        },
        fetchBytes: async () => {
          throw new Error('network down');
        },
      },
    );

    const nse = results.find((r) => r.source === 'nse');
    expect(nse?.ok).toBe(false);
    expect(nse?.previousKey).toBe('sector-sources/nse/2025-01.csv');
    expect(nse?.staleWarning).toBe(true);
    expect(s3.putObject).not.toHaveBeenCalled();
  });

  it('TMX discovery + validation writes snapshots with discovered origin (no live network)', async () => {
    const objects = new Map<
      string,
      { body: Buffer; lastModified: Date; metadata?: Record<string, string> }
    >();
    const s3 = mockS3(objects);
    const good = fixtureBuf('tmx_good.xlsx');

    const { results } = await runFetchSources(
      jobPool(),
      { dryRun: false },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-10-20T00:00:00Z'),
        fetchText: async (url) => {
          if (url === TMX_SOURCE.directoryPageUrl) {
            return fixture('tmx_directory.html');
          }
          // NSE/Nasdaq HTTP — return minimal valid-ish payloads or fail soft
          if (url.includes('niftyindices')) {
            return fixture('nse_sample.csv');
          }
          if (url.includes('screener/stocks')) {
            return JSON.stringify({
              data: {
                rows: [{ symbol: 'AAPL', name: 'Apple', sector: 'Technology', country: 'United States' }],
              },
            });
          }
          if (url.includes('screener/etf')) {
            return JSON.stringify({
              data: { data: { rows: [{ symbol: 'SPY', companyName: 'SPDR' }] } },
            });
          }
          throw new Error(`unexpected fetchText ${url}`);
        },
        fetchBytes: async (url) => {
          expect(url).toBe('https://www.tsx.com/en/resource/571');
          return good;
        },
      },
    );

    const tmx = results.find((r) => r.source === 'tmx');
    const etp = results.find((r) => r.source === 'tmx_etp');
    expect(tmx?.ok).toBe(true);
    expect(tmx?.wrote).toBe(true);
    expect(tmx?.tmxOrigin).toBe('discovered');
    expect(etp?.ok).toBe(true);
    expect(objects.get('sector-sources/tmx/2026-10.csv')?.metadata?.['tmx-origin']).toBe(
      'discovered',
    );
  });

  it('--file path runs the same validation and records manual origin', async () => {
    const objects = new Map<
      string,
      { body: Buffer; lastModified: Date; metadata?: Record<string, string> }
    >();
    const s3 = mockS3(objects);

    const { results } = await runFetchSources(
      jobPool(),
      { dryRun: false, source: 'tmx', filePath: '/virtual/tmx_good.xlsx' },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-10-20T00:00:00Z'),
        readFile: (p) => {
          expect(p).toBe('/virtual/tmx_good.xlsx');
          return fixtureBuf('tmx_good.xlsx');
        },
        fetchText: async () => {
          throw new Error('CI must not call external URLs');
        },
        fetchBytes: async () => {
          throw new Error('CI must not call external URLs');
        },
      },
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(true);
    expect(results[0]?.tmxOrigin).toBe('manual');
    expect(objects.get('sector-sources/tmx/2026-10.csv')?.metadata?.['tmx-origin']).toBe(
      'manual',
    );
  });

  it('--file with invalid workbook saves nothing and keeps previous', async () => {
    const objects = new Map([
      [
        'sector-sources/tmx/2026-01.csv',
        {
          body: Buffer.from(fixture('tmx_sample.csv')),
          lastModified: new Date('2026-01-01T00:00:00Z'),
          metadata: { 'tmx-origin': 'discovered' },
        },
      ],
    ]);
    const s3 = mockS3(objects);

    const { results } = await runFetchSources(
      jobPool(),
      { dryRun: false, source: 'tmx', filePath: '/virtual/bad.xlsx' },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-10-20T00:00:00Z'),
        readFile: () => fixtureBuf('tmx_few_rows.xlsx'),
      },
    );

    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.wrote).toBe(false);
    expect(results[0]?.previousKey).toBe('sector-sources/tmx/2026-01.csv');
    expect(objects.has('sector-sources/tmx/2026-10.csv')).toBe(false);
  });

  it('manual TMX snapshot warns at 100 days, not 45', async () => {
    const objects = new Map([
      [
        'sector-sources/tmx/2026-01.csv',
        {
          body: Buffer.from(fixture('tmx_sample.csv')),
          lastModified: new Date('2026-06-01T00:00:00Z'), // ~141 days before 2026-10-20? wait June 1 to Oct 20 = ~141 days
          metadata: { 'tmx-origin': 'manual' },
        },
      ],
    ]);
    // Use age between 45 and 100: e.g. 70 days before 2026-10-20 → 2026-08-11
    objects.set('sector-sources/tmx/2026-01.csv', {
      body: Buffer.from(fixture('tmx_sample.csv')),
      lastModified: new Date('2026-08-11T00:00:00Z'),
      metadata: { 'tmx-origin': 'manual' },
    });
    const s3 = mockS3(objects);

    const { results } = await runFetchSources(
      jobPool(),
      { dryRun: false, source: 'tmx', filePath: '/virtual/bad.xlsx' },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-10-20T00:00:00Z'),
        readFile: () => fixtureBuf('tmx_few_rows.xlsx'),
      },
    );

    // 70 days old manual → should NOT warn yet (< 100)
    expect(results[0]?.previousAgeDays).toBe(70);
    expect(results[0]?.staleWarning).toBeFalsy();

    // Same age with discovered origin would warn at 45 — covered by threshold unit test.
    // Now age past 100 days:
    objects.set('sector-sources/tmx/2026-01.csv', {
      body: Buffer.from(fixture('tmx_sample.csv')),
      lastModified: new Date('2026-06-01T00:00:00Z'),
      metadata: { 'tmx-origin': 'manual' },
    });
    const { results: results2 } = await runFetchSources(
      jobPool(),
      { dryRun: false, source: 'tmx', filePath: '/virtual/bad.xlsx' },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-10-20T00:00:00Z'),
        readFile: () => fixtureBuf('tmx_few_rows.xlsx'),
      },
    );
    expect(results2[0]?.previousAgeDays).toBeGreaterThanOrEqual(100);
    expect(results2[0]?.staleWarning).toBe(true);
  });
});

describe('classify (mocked S3, no HTTP)', () => {
  it('layout error on one source does not abort others; dry-run writes nothing', async () => {
    const s3: SectorS3 = {
      putObject: vi.fn(async () => undefined),
      getObject: vi.fn(async ({ key }) => {
        if (key.includes('/nse/')) {
          return Buffer.from(fixture('nse_broken.csv'));
        }
        if (key.includes('/nasdaq/')) {
          return Buffer.from(fixture('nasdaq_sample.csv'));
        }
        if (key.includes('/tmx/')) {
          return Buffer.from(fixture('tmx_sample.csv'));
        }
        throw new Error(`unexpected get ${key}`);
      }),
      headObject: vi.fn(async ({ key }) => ({
        lastModified: new Date(),
        metadata: {},
        key,
      })),
      listPrefix: vi.fn(async ({ prefix }) => {
        if (prefix.includes('nse')) {
          return [{ key: 'sector-sources/nse/2026-10.csv', lastModified: new Date() }];
        }
        if (prefix.includes('nasdaq') && !prefix.includes('etf')) {
          return [{ key: 'sector-sources/nasdaq/2026-10.csv', lastModified: new Date() }];
        }
        if (prefix.includes('tmx') && !prefix.includes('etp')) {
          return [{ key: 'sector-sources/tmx/2026-10.csv', lastModified: new Date() }];
        }
        return [];
      }),
    };

    const updates: unknown[] = [];
    const pool = mockPool({
      query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
        const text = String(sql);
        if (text.includes('INSERT INTO job_runs')) {
          return { rows: [{ id: '1' }], rowCount: 1 };
        }
        if (text.includes('BEGIN') || text.includes('ROLLBACK') || text.includes('COMMIT')) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes('FROM sector_map')) {
          return {
            rows: [
              { source: 'nasdaq', raw_label: 'Technology', sector: 'Information Technology' },
              { source: 'tmx', raw_label: 'Information Technology', sector: 'Information Technology' },
            ],
            rowCount: 2,
          };
        }
        if (text.includes('FROM securities')) {
          return {
            rows: [
              security({
                id: 10,
                market: 'US',
                symbol: 'AAPL',
                sector_override: 'Energy',
                asset_type_override: null,
              }),
            ],
            rowCount: 1,
          };
        }
        if (text.includes('UPDATE securities')) {
          updates.push(params);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as Queryable['query'],
    });

    const { report } = await runSectorClassify(
      pool,
      { dryRun: true, mode: 'all' },
      { s3, env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' } },
    );

    expect(report.sourceErrors.some((e) => e.startsWith('nse:'))).toBe(true);
    expect(report.considered).toBe(1);
    expect(updates).toHaveLength(0); // dry-run
    expect(report.bySource.find((s) => s.source === 'nse')?.status).toBe('failed');
    expect(report.bySource.find((s) => s.source === 'nasdaq')?.status).toBe('ok');
    expect(report.bySource.find((s) => s.source === 'nasdaq')?.matched).toBe(1);
    // Unmapped labels from parsed snapshots are listed (not guessed/dropped).
    expect(report.unmappedLabels).toEqual(
      expect.arrayContaining([
        'nasdaq:Miscellaneous',
        'nasdaq:(empty)',
        'tmx:Financials',
        'tmx:Materials',
      ]),
    );
  });

  it('logs known unmapped NSE/Nasdaq labels as Unclassified list', async () => {
    const s3: SectorS3 = {
      putObject: vi.fn(async () => undefined),
      getObject: vi.fn(async ({ key }) => {
        if (key.includes('/nse/')) return Buffer.from(fixture('nse_sample.csv'));
        if (key.includes('/nasdaq/')) return Buffer.from(fixture('nasdaq_sample.csv'));
        throw new Error(`unexpected ${key}`);
      }),
      headObject: vi.fn(async () => ({ lastModified: new Date(), metadata: {} })),
      listPrefix: vi.fn(async ({ prefix }) => {
        if (prefix.includes('nse')) {
          return [{ key: 'sector-sources/nse/2026-10.csv', lastModified: new Date() }];
        }
        if (prefix.includes('nasdaq') && !prefix.includes('etf')) {
          return [{ key: 'sector-sources/nasdaq/2026-10.csv', lastModified: new Date() }];
        }
        return [];
      }),
    };
    const pool = mockPool({
      query: vi.fn(async (sql: string) => {
        const text = String(sql);
        if (text.includes('INSERT INTO job_runs')) {
          return { rows: [{ id: '1' }], rowCount: 1 };
        }
        if (text.includes('FROM sector_map')) {
          return {
            rows: [
              { source: 'nse', raw_label: 'Information Technology', sector: 'Information Technology' },
              { source: 'nse', raw_label: 'Financial Services', sector: 'Financials' },
              { source: 'nse', raw_label: 'Oil Gas & Consumable Fuels', sector: 'Energy' },
              { source: 'nasdaq', raw_label: 'Technology', sector: 'Information Technology' },
              { source: 'nasdaq', raw_label: 'Finance', sector: 'Financials' },
            ],
            rowCount: 5,
          };
        }
        if (text.includes('FROM securities')) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      }) as Queryable['query'],
    });

    const { report } = await runSectorClassify(
      pool,
      { dryRun: true, mode: 'all' },
      { s3, env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' } },
    );

    expect(report.unmappedLabels).toEqual(
      expect.arrayContaining([
        'nse:Services',
        'nse:Diversified',
        'nasdaq:Miscellaneous',
        'nasdaq:(empty)',
      ]),
    );
    expect(report.unmappedLabels).not.toContain('nse:Information Technology');
    expect(report.unmappedLabels).not.toContain('nasdaq:Technology');
  });

  it('never overwrites sector_override or asset_type_override columns', async () => {
    const s3: SectorS3 = {
      putObject: vi.fn(async () => undefined),
      getObject: vi.fn(async () => Buffer.from(fixture('nasdaq_sample.csv'))),
      headObject: vi.fn(async () => ({ lastModified: new Date(), metadata: {} })),
      listPrefix: vi.fn(async ({ prefix }) => {
        if (prefix.includes('nasdaq') && !prefix.includes('etf')) {
          return [{ key: 'sector-sources/nasdaq/2026-10.csv', lastModified: new Date() }];
        }
        return [];
      }),
    };

    const sqlSeen: string[] = [];
    const pool = mockPool({
      query: vi.fn(async (sql: string) => {
        const text = String(sql);
        sqlSeen.push(text);
        if (text.includes('INSERT INTO job_runs')) {
          return { rows: [{ id: '1' }], rowCount: 1 };
        }
        if (text.includes('FROM sector_map')) {
          return {
            rows: [{ source: 'nasdaq', raw_label: 'Technology', sector: 'Information Technology' }],
            rowCount: 1,
          };
        }
        if (text.includes('FROM securities')) {
          return {
            rows: [
              security({
                id: 11,
                market: 'US',
                symbol: 'AAPL',
                sector_override: 'Energy',
                asset_type_override: 'ETF',
              }),
            ],
            rowCount: 1,
          };
        }
        if (text.includes('UPDATE securities')) {
          expect(text).not.toMatch(/sector_override\s*=/);
          expect(text).not.toMatch(/asset_type_override\s*=/);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as Queryable['query'],
    });

    await runSectorClassify(
      pool,
      { dryRun: false, mode: 'all' },
      { s3, env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' } },
    );

    expect(sqlSeen.some((s) => s.includes('UPDATE securities'))).toBe(true);
  });
});

describe('missing sector lists', () => {
  const env = { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' };

  it('fetches sources before classify when a list was never downloaded', async () => {
    const objects = new Map<string, { body: Buffer; lastModified: Date }>([
      ['sector-sources/nse/2026-12.csv', { body: Buffer.from('x'), lastModified: new Date() }],
    ]);
    const fetchSources = vi.fn(async () => ({ code: 0, results: [] }));
    const missing = await ensureSectorSnapshots(jobPool(), { s3: mockS3(objects), env }, fetchSources);
    expect(missing).toEqual(['tmx', 'nasdaq', 'tmx_etp', 'nasdaq_etf']);
    expect(fetchSources).toHaveBeenCalledTimes(1);
    expect(fetchSources.mock.calls[0]?.[1]).toEqual({ dryRun: false });
  });

  it('does not fetch when every list exists', async () => {
    const objects = new Map<string, { body: Buffer; lastModified: Date }>();
    for (const source of ['nse', 'tmx', 'nasdaq', 'tmx_etp', 'nasdaq_etf']) {
      objects.set(`sector-sources/${source}/2026-12.csv`, { body: Buffer.from('x'), lastModified: new Date() });
    }
    const fetchSources = vi.fn(async () => ({ code: 0, results: [] }));
    expect(await missingSnapshotSources({ s3: mockS3(objects), env })).toEqual([]);
    await ensureSectorSnapshots(jobPool(), { s3: mockS3(objects), env }, fetchSources);
    expect(fetchSources).not.toHaveBeenCalled();
  });

  it('classify exits non-zero when securities are skipped for a missing list', async () => {
    const pool = mockPool({
      query: vi.fn(async (sql: string) => {
        const text = String(sql);
        if (text.includes('INSERT INTO job_runs')) {
          return { rows: [{ id: '1' }], rowCount: 1 };
        }
        if (text.includes('FROM securities')) {
          return { rows: [security({ id: 1, market: 'US', symbol: 'AAPL' })], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as Queryable['query'],
    });
    const { code, report } = await runSectorClassify(
      pool,
      { dryRun: false, mode: 'unclassified' },
      { s3: mockS3(new Map()), env },
    );
    expect(report.skipped).toHaveLength(1);
    expect(code).toBe(1);
  });
});

describe('sector mapping corrections', () => {
  const labelMap = (source: string, raw: string, symbol?: string): string | null => {
    if (source === 'nasdaq' && symbol === 'GOOG') return 'Communication Services';
    if (source === 'tmx' && symbol === 'ENB') return 'Energy';
    if (source === 'nasdaq' && raw === 'Consumer Discretionary') return 'Consumer Discretionary';
    if (source === 'nasdaq' && raw === 'Technology') return 'Information Technology';
    if (source === 'tmx' && raw === 'Utilities & Pipelines') return 'Utilities';
    return null;
  };
  const indexes = buildSnapshotIndexes(
    [
      {
        source: 'tmx',
        rows: [
          { symbol: 'ENB', rawLabel: 'Utilities & Pipelines' },
          { symbol: 'FTS', rawLabel: 'Utilities & Pipelines' },
          { symbol: 'MMMM', rawLabel: 'CDR' },
          { symbol: 'IGBT', rawLabel: 'Closed-End Funds' },
        ],
      },
      {
        source: 'nasdaq',
        rows: [
          { symbol: 'AMZN', rawLabel: 'Consumer Discretionary' },
          { symbol: 'GOOG', rawLabel: 'Technology' },
        ],
      },
    ],
    [],
  );

  it('per-symbol sector wins over the exchange label', () => {
    expect(decideAssetType(security({ id: 1, market: 'CA', symbol: 'ENB' }), indexes, labelMap).sector).toBe('Energy');
    expect(decideAssetType(security({ id: 2, market: 'CA', symbol: 'FTS' }), indexes, labelMap).sector).toBe('Utilities');
    expect(decideAssetType(security({ id: 3, market: 'US', symbol: 'GOOG' }), indexes, labelMap).sector).toBe(
      'Communication Services',
    );
  });

  it('a Canadian CDR not in the TSX list takes the US share sector', () => {
    const d = decideAssetType(security({ id: 4, market: 'CA', symbol: 'AMZN' }), indexes, labelMap);
    expect(d.assetType).toBe('EQUITY');
    expect(d.sector).toBe('Consumer Discretionary');
  });

  it('a TSX CDR with no US match stays Unclassified', () => {
    const d = decideAssetType(security({ id: 5, market: 'CA', symbol: 'MMMM' }), indexes, labelMap);
    expect(d.sector).toBe('Unclassified');
  });

  it('TSX closed-end funds are classified as FUND', () => {
    const d = decideAssetType(security({ id: 6, market: 'CA', symbol: 'IGBT' }), indexes, labelMap);
    expect(d.assetType).toBe('FUND');
    expect(d.sector).toBeNull();
  });
});

describe('officialIndiaName', () => {
  it('uses the NSE company name by ISIN, then symbol, for Indian securities only', async () => {
    const { officialIndiaName } = await import('../src/sectors/sector-classify.js');
    const row = { symbol: 'FEDERALBNK', isin: 'INE171A01029', name: 'Federal Bank Ltd.', rawLabel: 'Financial Services' };
    const indexes = {
      stockBySource: new Map([['nse' as const, new Map([['FEDERALBNK', row]])]]),
      etfSymbols: new Map(),
      byIsin: new Map([['INE171A01029', { source: 'nse' as const, row }]]),
    };
    expect(officialIndiaName({ market: 'IN', symbol: 'X', isin: 'ine171a01029' }, indexes)).toBe('Federal Bank Ltd.');
    expect(officialIndiaName({ market: 'IN', symbol: 'federalbnk', isin: null }, indexes)).toBe('Federal Bank Ltd.');
    expect(officialIndiaName({ market: 'US', symbol: 'FEDERALBNK', isin: null }, indexes)).toBeNull();
    expect(officialIndiaName({ market: 'IN', symbol: 'NOPE', isin: null }, indexes)).toBeNull();
  });
});

describe('SEC EDGAR fallback for US sectors', () => {
  it('maps SIC codes to sector labels sector_map knows', () => {
    expect(sicToSectorLabel(3571)).toBe('Technology'); // AAPL
    expect(sicToSectorLabel(3674)).toBe('Technology'); // NVDA
    expect(sicToSectorLabel(7372)).toBe('Technology'); // MSFT
    expect(sicToSectorLabel(5961)).toBe('Consumer Discretionary'); // AMZN
    expect(sicToSectorLabel(3711)).toBe('Consumer Discretionary'); // TSLA
    expect(sicToSectorLabel(2834)).toBe('Health Care');
    expect(sicToSectorLabel(6022)).toBe('Finance');
    expect(sicToSectorLabel(6798)).toBe('Real Estate');
    expect(sicToSectorLabel(1311)).toBe('Energy');
    expect(sicToSectorLabel(4911)).toBe('Utilities');
    expect(sicToSectorLabel(4813)).toBe('Telecommunications');
    expect(sicToSectorLabel(5411)).toBe('Consumer Staples');
    expect(sicToSectorLabel(9995)).toBeNull();
    expect(sicToSectorLabel(Number.NaN)).toBeNull();
  });

  const secResponses: Record<string, string> = {
    [SEC_TICKERS_URL]: JSON.stringify({
      0: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' },
      1: { cik_str: 1018724, ticker: 'AMZN', title: 'AMAZON COM INC' },
    }),
    [SEC_FUND_TICKERS_URL]: JSON.stringify({
      fields: ['cik', 'seriesId', 'classId', 'symbol'],
      data: [[36405, 'S000002839', 'C000092055', 'VOO']],
    }),
    [secSubmissionsUrl(320193)]: JSON.stringify({ sic: '3571', sicDescription: 'Electronic Computers' }),
    [secSubmissionsUrl(1018724)]: JSON.stringify({ sic: '5961', sicDescription: 'Retail-Catalog & Mail-Order Houses' }),
  };
  const fakeSec = async (url: string): Promise<string> => {
    const body = secResponses[url];
    if (!body) throw new Error(`unexpected ${url}`);
    return body;
  };

  it('builds Nasdaq-format stock and fund snapshots for held symbols', async () => {
    const built = await buildEdgarSnapshots({
      symbols: ['AAPL', 'AMZN', 'VOO', 'NOPE'],
      fetchSec: fakeSec,
      sleep: async () => undefined,
    });
    const stocks = parseNasdaqSectorCsv(built.stocksCsv);
    expect(stocks.map((r) => [r.symbol, r.rawLabel])).toEqual([
      ['AAPL', 'Technology'],
      ['AMZN', 'Consumer Discretionary'],
    ]);
    expect(parseNasdaqSectorCsv(built.fundsCsv, 'nasdaq_etf').map((r) => r.symbol)).toEqual(['VOO']);
    expect(built.notFound).toEqual(['NOPE']);
  });

  it('fetch-sources writes nasdaq snapshots from EDGAR when Nasdaq fails', async () => {
    const objects = new Map<string, { body: Buffer; lastModified: Date; metadata?: Record<string, string> }>();
    const s3 = mockS3(objects);
    const pool = mockPool({
      query: vi.fn(async (sql: string) => {
        const text = String(sql);
        if (text.includes('INSERT INTO job_runs')) return { rows: [{ id: '1' }], rowCount: 1 };
        if (text.includes('FROM securities')) {
          return { rows: [{ symbol: 'AAPL' }, { symbol: 'VOO' }], rowCount: 2 };
        }
        return { rows: [], rowCount: 0 };
      }) as Queryable['query'],
    });
    const { results } = await runFetchSources(
      pool,
      { dryRun: false },
      {
        s3,
        env: { SECTOR_SNAPSHOT_BUCKET: 'test-bucket' },
        now: new Date('2026-12-21T00:00:00Z'),
        fetchText: async () => {
          throw new Error('timeout');
        },
        fetchBytes: async () => {
          throw new Error('timeout');
        },
        fetchSec: fakeSec,
        sleep: async () => undefined,
      },
    );
    const nasdaq = results.find((r) => r.source === 'nasdaq');
    expect(nasdaq?.ok).toBe(true);
    expect(results.find((r) => r.source === 'nasdaq_etf')?.ok).toBe(true);
    const stored = objects.get('sector-sources/nasdaq/2026-12.csv');
    expect(stored?.metadata?.[US_ORIGIN_META_KEY]).toBe('sec_edgar');
    expect(parseNasdaqSectorCsv(stored!.body.toString('utf8'))[0]?.rawLabel).toBe('Technology');
    expect(results.find((r) => r.source === 'nse')?.ok).toBe(false);
  });
});
