import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { remainingAlphaVantageCalls } from '../src/av-cap.js';
import { currencyMismatch } from '../src/currency.js';
import { finishStatus } from '../src/run.js';
import { indiaWindow, runPrices } from '../src/price-run.js';
import { fetchYahoo, resetYahooRateLimit } from '../src/providers/yahoo.js';
import { refreshCoverage } from '../src/prices.js';
import { BENCHMARKS, syncSecurities } from '../src/securities.js';
import { emptyStats } from '../src/stats.js';
import type { DbPool } from '../src/db.js';
import type { PricedSecurity } from '../src/types.js';
import { parseAlphaVantageDaily } from '../src/parse/alphavantage.js';
import { matchBhavcopy, parseBhavcopyCsv } from '../src/parse/bhavcopy.js';
import { parseFrankfurter } from '../src/parse/frankfurter.js';
import { parseTiingoPrices } from '../src/parse/tiingo.js';
import { parseYahooChart } from '../src/parse/yahoo.js';
import { providerSymbol } from '../src/provider-symbol.js';
import { isUnsupportedInstrument, mapHolding } from '../src/symbols.js';
import type { SecurityRef } from '../src/types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleeps: number[] = [];

vi.mock('../src/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/retry.js')>();
  return {
    ...actual,
    sleep: (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
});

function fixture(name: string): string {
  return readFileSync(path.join(root, 'fixtures', name), 'utf8');
}

function security(partial: Partial<SecurityRef> & Pick<SecurityRef, 'market' | 'symbol'>): SecurityRef {
  return {
    id: 1,
    exchange: null,
    isin: null,
    currency: 'USD',
    symbolOverrides: {},
    ...partial,
  };
}

describe('mapHolding', () => {
  it('skips Plaid cash positions (CUR:CAD) without a warning-level reason', () => {
    expect(mapHolding({ symbol: 'CUR:CAD', currency: 'CAD', exchange: null, isin: null })).toEqual({
      skip: true,
      reason: 'cash position',
      cash: true,
    });
  });

  it('skips India CAS mutual funds and bonds (priced by the AMFI NAV job)', () => {
    for (const symbol of ['MF:119551', 'BOND:INE001A07RS5']) {
      expect(mapHolding({ symbol, currency: 'INR', exchange: null, isin: null })).toMatchObject({ skip: true, cash: true });
    }
  });

  it('keeps internal dots and maps currency to market', () => {
    expect(mapHolding({ symbol: 'BRK.B', currency: 'USD', exchange: null, isin: null })).toMatchObject({
      skip: false,
      market: 'US',
      symbol: 'BRK.B',
    });
    expect(mapHolding({ symbol: 'SHOP.TO', currency: 'CAD', exchange: 'TSX', isin: null })).toMatchObject({
      skip: false,
      market: 'CA',
      symbol: 'SHOP',
      exchange: 'TSX',
    });
    expect(mapHolding({ symbol: 'GPV.V', currency: 'CAD', exchange: null, isin: null })).toMatchObject({
      skip: false,
      market: 'CA',
      symbol: 'GPV',
      exchange: 'TSXV',
    });
    expect(mapHolding({ symbol: 'INFY.NS', currency: 'INR', exchange: null, isin: null })).toMatchObject({
      skip: false,
      market: 'IN',
      symbol: 'INFY',
    });
    expect(mapHolding({ symbol: 'RELIANCE.BO', currency: 'INR', exchange: null, isin: null })).toMatchObject({
      skip: false,
      market: 'IN',
      symbol: 'RELIANCE',
      exchange: 'BSE',
    });
  });

  it('skips an unsupported currency', () => {
    expect(mapHolding({ symbol: 'SAP', currency: 'EUR', exchange: null, isin: null }).skip).toBe(true);
  });
});

describe('providerSymbol', () => {
  it('covers the mapping table and overrides', () => {
    expect(providerSymbol(security({ market: 'US', symbol: 'AAPL' }), 'tiingo')).toBe('AAPL');
    expect(providerSymbol(security({ market: 'US', symbol: 'BRK.B' }), 'tiingo')).toBe('BRK-B');
    expect(providerSymbol(security({ market: 'CA', symbol: 'SHOP' }), 'tiingo')).toBeNull();
    expect(providerSymbol(security({ market: 'CA', symbol: 'SHOP', currency: 'CAD' }), 'alphavantage')).toBe('SHOP.TRT');
    expect(
      providerSymbol(security({ market: 'CA', symbol: 'GPV', exchange: 'TSXV', currency: 'CAD' }), 'alphavantage'),
    ).toBe('GPV.TRV');
    expect(providerSymbol(security({ market: 'US', symbol: 'AAPL' }), 'alphavantage')).toBeNull();
    expect(providerSymbol(security({ market: 'US', symbol: 'BRK.B' }), 'yahoo')).toBe('BRK-B');
    expect(providerSymbol(security({ market: 'CA', symbol: 'SHOP', currency: 'CAD' }), 'yahoo')).toBe('SHOP.TO');
    expect(providerSymbol(security({ market: 'CA', symbol: 'GPV', exchange: 'TSXV', currency: 'CAD' }), 'yahoo')).toBe(
      'GPV.V',
    );
    expect(providerSymbol(security({ market: 'IN', symbol: 'INFY', currency: 'INR' }), 'yahoo')).toBe('INFY.NS');
    expect(
      providerSymbol(security({ market: 'IN', symbol: 'RELIANCE', exchange: 'BSE', currency: 'INR' }), 'yahoo'),
    ).toBe('RELIANCE.BO');
    expect(providerSymbol(security({ market: 'IN', symbol: 'INFY', currency: 'INR' }), 'nse')).toBe('INFY');
    expect(providerSymbol(security({ market: 'US', symbol: 'AAPL' }), 'nse')).toBeNull();
    expect(
      providerSymbol(
        security({
          market: 'CA',
          symbol: 'GPV',
          exchange: 'TSX',
          currency: 'CAD',
          symbolOverrides: { alphavantage: 'GPV.TRV' },
        }),
        'alphavantage',
      ),
    ).toBe('GPV.TRV');
  });
});

describe('bhavcopy', () => {
  it('parses the NSE and BSE fixtures', () => {
    const nse = parseBhavcopyCsv(fixture('nse.csv'));
    const bse = parseBhavcopyCsv(fixture('bse.csv'));
    expect(nse.length).toBeGreaterThan(0);
    expect(bse.length).toBeGreaterThan(0);
    expect(nse.every((row) => row.close > 0)).toBe(true);
    const infy = matchBhavcopy(nse, { isin: 'INE009A01021', symbol: 'INFY' });
    expect(infy?.ticker).toBe('INFY');
    expect(infy?.series).toBe('EQ');
    expect(matchBhavcopy(bse, { isin: 'INE009A01021', symbol: 'INFY' })?.name).toBe('INFOSYS LTD.');
  });

  it('matches by ISIN, falls back to ticker, and prefers EQ then A', () => {
    const csv = [
      'TradDt,ISIN,TckrSymb,SctySrs,OpnPric,HghPric,LwPric,ClsPric,PrvsClsgPric,TtlTradgVol',
      '2026-10-16,INE000TEST01,ABC,BE,1,2,1,1.5,1.4,10',
      '2026-10-16,INE000TEST01,ABC,EQ,1,2,1,2.5,1.4,20',
      '2026-10-16,INE000TEST02,XYZ,BE,1,2,1,3.5,3,30',
      '2026-10-16,INE000TEST02,XYZ,A,1,2,1,4.5,3,40',
      '2026-10-16,INE000OTHER,ONLY,EQ,1,2,1,5.5,5,50',
    ].join('\n');
    const rows = parseBhavcopyCsv(csv);
    expect(matchBhavcopy(rows, { isin: 'INE000TEST01', symbol: 'NOPE' })?.series).toBe('EQ');
    expect(matchBhavcopy(rows, { isin: 'INE000TEST02', symbol: 'XYZ' })?.close).toBe(4.5);
    expect(matchBhavcopy(rows, { isin: null, symbol: 'ONLY' })?.close).toBe(5.5);
    expect(matchBhavcopy(rows, { isin: 'MISSING', symbol: 'ONLY' })?.ticker).toBe('ONLY');
  });
});

describe('provider parsers', () => {
  it('uses the Tiingo close field', () => {
    const raw = JSON.parse(fixture('tiingo-aapl.json')) as { close: number; date: string }[];
    const bars = parseTiingoPrices(raw);
    expect(bars.map((bar) => bar.priceDate)).toEqual(raw.map((row) => row.date.slice(0, 10)));
    expect(bars.map((bar) => bar.close)).toEqual(raw.map((row) => row.close));
  });

  it('parses Alpha Vantage success, Note, and Information', () => {
    const success = parseAlphaVantageDaily(JSON.parse(fixture('av-shop.json')) as unknown);
    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(success.bars.find((bar) => bar.priceDate === '2026-10-16')?.close).toBe(239.71);
    }
    expect(parseAlphaVantageDaily(JSON.parse(fixture('av-note.json')) as unknown)).toMatchObject({
      ok: false,
      kind: 'rate_limit',
    });
    expect(parseAlphaVantageDaily(JSON.parse(fixture('av-ibm.json')) as unknown)).toMatchObject({
      ok: false,
      kind: 'rate_limit',
    });
  });

  it('parses Yahoo chart bars and Frankfurter rows', () => {
    const chart = parseYahooChart(JSON.parse(fixture('yahoo-aapl.json')) as unknown);
    expect(chart.currency).toBeTruthy();
    expect(chart.exchangeTimezoneName).toBeTruthy();
    expect(chart.bars.length).toBeGreaterThan(0);
    expect(chart.bars.every((bar) => bar.close > 0)).toBe(true);
    const fx = parseFrankfurter(JSON.parse(fixture('frankfurter.json')) as unknown);
    expect(fx.length).toBeGreaterThan(0);
    expect(fx[0]?.base).toBe('USD');
  });
});

describe('currency guard and alpha vantage cap', () => {
  it('rejects a currency mismatch and ignores a missing currency', () => {
    expect(currencyMismatch('USD', 'INR')).toBe('currency mismatch: expected USD got INR');
    expect(currencyMismatch('USD', 'USD')).toBeNull();
    expect(currencyMismatch('USD', null)).toBeNull();
  });

  it('counts earlier same-day calls toward the daily cap', () => {
    expect(remainingAlphaVantageCalls(20, 3)).toBe(0);
    expect(remainingAlphaVantageCalls(10, 2)).toBe(11);
  });
});

describe('india holiday window', () => {
  it('does not call Yahoo or fail when the only gap is a holiday', async () => {
    const holiday = '2026-10-15';
    const trading = ['2026-10-14', '2026-10-16'];
    let yahooCalls = 0;
    const csvFor = (date: string) =>
      [
        'TradDt,ISIN,TckrSymb,SctySrs,OpnPric,HghPric,LwPric,ClsPric,PrvsClsgPric,TtlTradgVol',
        `${date},INE009A01021,INFY,EQ,1,2,1,10,9,100`,
        `${date},INE002A01018,RELIANCE,EQ,1,2,1,20,19,100`,
      ].join('\n');
    const download = (date: string) => Promise.resolve(date === holiday ? 'holiday' : csvFor(date));
    const securities: PricedSecurity[] = [
      {
        id: 1,
        market: 'IN',
        symbol: 'INFY',
        exchange: 'NSE',
        isin: 'INE009A01021',
        currency: 'INR',
        symbolOverrides: {},
        firstPriceDate: '2026-01-01',
      },
      {
        id: 2,
        market: 'IN',
        symbol: 'RELIANCE',
        exchange: 'NSE',
        isin: 'INE002A01018',
        currency: 'INR',
        symbolOverrides: {},
        firstPriceDate: '2026-01-01',
      },
    ];
    const stats = emptyStats();
    stats.securitiesTotal = securities.length;
    await indiaWindow({} as DbPool, stats, securities, trading[0] ?? holiday, trading[1] ?? holiday, false, true, {
      downloadNse: download,
      downloadBse: download,
      fetchYahoo: () => {
        yahooCalls += 1;
        return Promise.resolve({ currency: 'INR', exchangeTimezoneName: 'Asia/Kolkata', bars: [] });
      },
    });
    expect(yahooCalls).toBe(0);
    expect(stats.failed).toEqual([]);
    expect(stats.rowsUpserted).toBe(4);
    expect(finishStatus(stats, { fxOnly: false, pricesOnly: true, dryRun: true })).toBe('succeeded');
  });

  it('does not fail when Yahoo writes nothing but a price row already exists', async () => {
    const date = '2026-10-16';
    const csv = [
      'TradDt,ISIN,TckrSymb,SctySrs,OpnPric,HghPric,LwPric,ClsPric,PrvsClsgPric,TtlTradgVol',
      `${date},INE000OTHER,OTHER,EQ,1,2,1,10,9,100`,
    ].join('\n');
    let yahooCalls = 0;
    const security: PricedSecurity = {
      id: 1,
      market: 'IN',
      symbol: 'INFY',
      exchange: 'NSE',
      isin: 'INE009A01021',
      currency: 'INR',
      symbolOverrides: {},
      firstPriceDate: '2026-01-01',
    };
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('INSERT INTO security_prices')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('EXISTS')) {
          return { rows: [{ covered: true }], rowCount: 1 };
        }
        throw new Error(`unexpected sql: ${sql}`);
      },
    } as unknown as DbPool;
    const stats = emptyStats();
    stats.securitiesTotal = 1;
    await indiaWindow(pool, stats, [security], date, date, false, false, {
      downloadNse: () => Promise.resolve(csv),
      downloadBse: () => Promise.resolve(csv),
      fetchYahoo: () => {
        yahooCalls += 1;
        return Promise.resolve({
          currency: 'INR',
          exchangeTimezoneName: 'Asia/Kolkata',
          bars: [
            {
              priceDate: date,
              open: 1,
              high: 2,
              low: 1,
              close: 10,
              volume: 100,
              prevClose: 9,
            },
          ],
        });
      },
    });
    expect(yahooCalls).toBe(1);
    expect(stats.rowsUpserted).toBe(0);
    expect(stats.failed).toEqual([]);
    expect(finishStatus(stats, { fxOnly: false, pricesOnly: true, dryRun: false })).toBe('succeeded');
  });
});

describe('exchange names', () => {
  it('stores the bhavcopy instrument name for a security it prices, unless a better name is set', async () => {
    const date = '2026-10-16';
    const csv = [
      'TradDt,ISIN,TckrSymb,SctySrs,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,PrvsClsgPric,TtlTradgVol',
      `${date},INE171A01029,FEDERALBNK,EQ,FEDERAL BANK LTD,1,2,1,10,9,100`,
    ].join('\n');
    const nameWrites: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO security_prices')) {
          return { rows: [{ inserted: true }], rowCount: 1 };
        }
        if (sql.includes('UPDATE securities') && sql.includes('name_source')) {
          nameWrites.push(params);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as DbPool;
    const security: PricedSecurity = {
      id: 7,
      market: 'IN',
      symbol: 'FEDERALBNK',
      exchange: 'NSE',
      isin: 'INE171A01029',
      currency: 'INR',
      symbolOverrides: {},
      firstPriceDate: '2026-01-01',
    };
    const stats = emptyStats();
    stats.securitiesTotal = 1;
    await indiaWindow(pool, stats, [security], date, date, false, false, {
      downloadNse: () => Promise.resolve(csv),
      downloadBse: () => Promise.resolve(csv),
      fetchYahoo: () => Promise.resolve({ currency: 'INR', exchangeTimezoneName: 'Asia/Kolkata', bars: [] }),
    });
    expect(nameWrites).toEqual([[7, 'FEDERAL BANK LTD']]);
  });
});

describe('dry-run security ids', () => {
  it('matches three new India securities from one bhavcopy file', async () => {
    const holdings = [
      { id: 1, symbol: 'INFY', currency: 'INR', exchange: 'NSE', company_name: null, isin: 'INE009A01021' },
      { id: 2, symbol: 'RELIANCE', currency: 'INR', exchange: 'NSE', company_name: null, isin: 'INE002A01018' },
      { id: 3, symbol: 'TCS', currency: 'INR', exchange: 'NSE', company_name: null, isin: 'INE467B01029' },
    ];
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('to_regclass')) {
          return { rows: [{ t: null }], rowCount: 1 };
        }
        if (sql.includes('FROM holdings')) {
          return { rows: holdings, rowCount: holdings.length };
        }
        if (sql.includes('WHERE market = $1 AND symbol = $2')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('is_active')) {
          return { rows: [], rowCount: 0 };
        }
        throw new Error(sql);
      },
    } as unknown as DbPool;
    const stats = emptyStats();
    const securities = await syncSecurities(pool, stats, true);
    expect(securities.map((security) => security.id)).toEqual([-1, -2, -3]);

    const date = '2026-10-16';
    const csv = [
      'TradDt,ISIN,TckrSymb,SctySrs,OpnPric,HghPric,LwPric,ClsPric,PrvsClsgPric,TtlTradgVol',
      `${date},INE009A01021,INFY,EQ,1,2,1,10,9,100`,
      `${date},INE002A01018,RELIANCE,EQ,1,2,1,20,19,100`,
      `${date},INE467B01029,TCS,EQ,1,2,1,30,29,100`,
    ].join('\n');
    await indiaWindow(pool, stats, securities, date, date, false, true, {
      downloadNse: () => Promise.resolve(csv),
      downloadBse: () => Promise.reject(new Error('bse should not be called')),
      fetchYahoo: () => Promise.reject(new Error('yahoo should not be called')),
    });
    expect(stats.rowsUpserted).toBe(3);
    expect(stats.pricedBySource.nse_bhavcopy).toBe(3);
    expect(stats.failed).toEqual([]);
    expect(finishStatus(stats, { fxOnly: false, pricesOnly: true, dryRun: true })).toBe('succeeded');
  });
});

describe('refreshCoverage', () => {
  it('sets price dates for every security with rows and keeps the error on failed ones', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [], rowCount: 2 };
      },
    } as unknown as DbPool;

    await refreshCoverage(pool, [10, 11], false, [11]);

    expect(calls).toHaveLength(1);
    const sql = calls[0]?.sql ?? '';
    expect(sql).toContain('first_price_date = bounds.min_date');
    expect(sql).toContain('last_price_date = bounds.max_date');
    expect(sql).toContain('FROM security_prices');
    expect(sql).toContain('WHERE security_id = ANY($1::int[])');
    expect(sql).toContain('GROUP BY security_id');
    expect(sql).toContain('WHEN s.id = ANY($2::int[]) THEN s.last_price_error');
    expect(sql).toContain('ELSE NULL');
    expect(calls[0]?.params).toEqual([[10, 11], [11]]);
  });

  it('does not write on a dry run', async () => {
    const pool = {
      query: async () => {
        throw new Error('dry run must not query');
      },
    } as unknown as DbPool;
    await refreshCoverage(pool, [10], true, [10]);
  });

  it('still refreshes a new India security after its Yahoo backfill fails', async () => {
    resetYahooRateLimit();
    const end = '2026-10-16';
    const csv = [
      'TradDt,ISIN,TckrSymb,SctySrs,OpnPric,HghPric,LwPric,ClsPric,PrvsClsgPric,TtlTradgVol',
      `${end},INE009A01021,INFY,EQ,1,2,1,10,9,100`,
    ].join('\n');
    const calls: { sql: string; params: unknown[] }[] = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        if (sql.includes('INSERT INTO security_prices')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT security_id')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('EXISTS')) {
          return { rows: [{ covered: false }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    } as unknown as DbPool;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('finance.yahoo.com')) {
        return new Response('limit', { status: 429, headers: { 'content-type': 'text/plain' } });
      }
      if (url.includes('nseindia.com') && url.includes('20261016')) {
        return new Response(csv, { status: 200, headers: { 'content-type': 'text/csv' } });
      }
      if (url.includes('nseindia.com')) {
        return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      if (url.includes('bseindia.com')) {
        return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const security: PricedSecurity = {
      id: 7,
      market: 'IN',
      symbol: 'INFY',
      exchange: 'NSE',
      isin: 'INE009A01021',
      currency: 'INR',
      symbolOverrides: {},
      firstPriceDate: null,
    };
    const stats = emptyStats();
    try {
      await runPrices({
        pool,
        securities: [security],
        mode: 'sync',
        days: 7,
        endDate: end,
        dryRun: false,
        stats,
        tiingoKey: 'tiingo',
        alphaVantageKey: 'alpha',
        alphaVantagePrior: 0,
      });
    } finally {
      vi.unstubAllGlobals();
      resetYahooRateLimit();
    }

    expect(stats.failed.some((row) => row.symbol === 'INFY')).toBe(true);
    const coverage = calls.find((call) => call.sql.includes('first_price_date = bounds.min_date'));
    expect(coverage?.params[0]).toEqual([7]);
    expect(coverage?.params[1]).toEqual([7]);
    expect(coverage?.sql).toContain('WHEN s.id = ANY($2::int[]) THEN s.last_price_error');
  });
});

describe('unsupported instruments', () => {
  it('skips option contracts and long digit symbols', async () => {
    expect(isUnsupportedInstrument('US', 'NFLX180201C00355000')).toBe(true);
    expect(isUnsupportedInstrument('US', 'NHX105509')).toBe(true);
    expect(isUnsupportedInstrument('US', 'AAPL')).toBe(false);
    expect(isUnsupportedInstrument('IN', 'NHX105509')).toBe(false);

    const holdings = [
      { id: 1, symbol: 'NFLX180201C00355000', currency: 'USD', exchange: null, company_name: null, isin: null },
      { id: 2, symbol: 'NHX105509', currency: 'USD', exchange: null, company_name: null, isin: null },
    ];
    const sqls: string[] = [];
    const pool = {
      query: async (sql: string) => {
        sqls.push(sql);
        if (sql.includes('to_regclass')) {
          return { rows: [{ t: null }], rowCount: 1 };
        }
        if (sql.includes('FROM securities s')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO securities')) {
          const symbol = sqls.filter((line) => line.includes('INSERT INTO securities')).length;
          return { rows: [{ id: symbol, inserted: true }], rowCount: 1 };
        }
        if (sql.includes('symbol_overrides')) {
          return { rows: [{ symbol_overrides: {}, first_price_date: null }], rowCount: 1 };
        }
        if (sql.includes('is_active = false')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE holdings')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM holdings')) {
          return { rows: holdings, rowCount: holdings.length };
        }
        throw new Error(sql);
      },
    } as unknown as DbPool;
    const stats = emptyStats();
    const priced = await syncSecurities(pool, stats, false);
    expect(priced).toEqual([]);
    expect(stats.skippedUnsupported).toBe(2);
    expect(stats.failed).toEqual([]);
    const deactivated = sqls.filter((sql) => sql.includes("last_price_error = 'unsupported instrument'"));
    expect(deactivated).toHaveLength(2);
    expect(deactivated.every((sql) => sql.includes('is_active = false'))).toBe(true);
    const inserts = sqls.filter((sql) => sql.includes('INSERT INTO securities'));
    expect(inserts.length).toBeGreaterThanOrEqual(BENCHMARKS.length);
  });
});

describe('ISIN-only holdings', () => {
  function poolFor(holdings: unknown[], listed: Array<{ symbol: string; exchange: string | null }>) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes('to_regclass')) return { rows: [{ t: null }], rowCount: 1 };
        if (sql.includes('WHERE isin = $1 AND market = $2')) return { rows: listed, rowCount: listed.length };
        if (sql.includes('INSERT INTO securities')) return { rows: [{ id: 7, inserted: true }], rowCount: 1 };
        if (sql.includes('symbol_overrides')) return { rows: [{ symbol_overrides: {}, first_price_date: null }], rowCount: 1 };
        if (sql.includes('UPDATE holdings')) return { rows: [], rowCount: 1 };
        if (sql.includes('FROM securities s')) return { rows: [], rowCount: 0 };
        if (sql.includes('FROM holdings')) return { rows: holdings, rowCount: holdings.length };
        throw new Error(sql);
      },
    } as unknown as DbPool;
    return { pool, calls };
  }

  it('uses the security already listed under its ticker for the same ISIN', async () => {
    const isin = 'INE009A01021';
    const { pool, calls } = poolFor(
      [{ id: 1, symbol: isin, currency: 'INR', exchange: 'NSE', company_name: 'Infosys', isin }],
      [{ symbol: 'INFY', exchange: 'NSE' }],
    );
    await syncSecurities(pool, emptyStats(), false);
    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO securities') && c.params?.[0] === 'IN' && c.params?.[3] != null);
    expect(inserts.map((c) => c.params?.[1])).toEqual(['INFY']);
    expect(inserts[0]?.params?.[3]).toBe(isin);
  });

  it('keeps the ISIN as the symbol when no listed security has it', async () => {
    const isin = 'INE000X01011';
    const { pool, calls } = poolFor(
      [{ id: 1, symbol: isin, currency: 'INR', exchange: 'NSE', company_name: 'New Co', isin }],
      [],
    );
    await syncSecurities(pool, emptyStats(), false);
    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO securities') && c.params?.[0] === 'IN' && c.params?.[3] != null);
    expect(inserts.map((c) => c.params?.[1])).toEqual([isin]);
  });

  it('does not look up ISINs for holdings that have a ticker', async () => {
    const { pool, calls } = poolFor(
      [{ id: 1, symbol: 'TCS.NS', currency: 'INR', exchange: null, company_name: 'TCS', isin: 'INE467B01029' }],
      [{ symbol: 'OLDTCS', exchange: 'NSE' }],
    );
    await syncSecurities(pool, emptyStats(), false);
    expect(calls.some((c) => c.sql.includes('WHERE isin = $1 AND market = $2'))).toBe(false);
  });
});

describe('investment transaction securities', () => {
  it('creates and links securities for positions sold since, and prices them', async () => {
    const sqls: Array<{ sql: string; params?: unknown[] }> = [];
    let inserted = 0;
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        sqls.push({ sql, params });
        if (sql.includes('to_regclass')) {
          return { rows: [{ t: 'investment_transactions' }], rowCount: 1 };
        }
        if (sql.includes('SELECT DISTINCT ON (symbol, currency)')) {
          return {
            rows: [{ symbol: 'ZSOLD.TO', currency: 'CAD', isin: null, security_name: 'Sold ETF' }],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO securities')) {
          inserted += 1;
          return { rows: [{ id: 100 + inserted, inserted: true }], rowCount: 1 };
        }
        if (sql.includes('symbol_overrides')) {
          return { rows: [{ symbol_overrides: {}, first_price_date: null }], rowCount: 1 };
        }
        if (sql.includes('UPDATE investment_transactions')) {
          return { rows: [], rowCount: 2 };
        }
        if (sql.includes('FROM securities s')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM holdings')) {
          return { rows: [], rowCount: 0 };
        }
        throw new Error(sql);
      },
    } as unknown as DbPool;
    const stats = emptyStats();
    await syncSecurities(pool, stats, false);

    const link = sqls.find((call) => call.sql.includes('UPDATE investment_transactions'));
    expect(link?.params).toEqual([100 + inserted, 'ZSOLD.TO', 'CAD']);
    const active = sqls.find((call) => call.sql.includes('FROM securities s'));
    expect(active?.sql).toContain('(true AND EXISTS');
    expect(active?.sql).toContain('FROM investment_transactions t');
  });

  it('skips transactions before backend migration 010 exists', async () => {
    const sqls: string[] = [];
    const pool = {
      query: async (sql: string) => {
        sqls.push(sql);
        if (sql.includes('to_regclass')) {
          return { rows: [{ t: null }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO securities')) {
          return { rows: [{ id: 1, inserted: false }], rowCount: 1 };
        }
        if (sql.includes('FROM securities s') || sql.includes('FROM holdings')) {
          return { rows: [], rowCount: 0 };
        }
        throw new Error(sql);
      },
    } as unknown as DbPool;
    await syncSecurities(pool, emptyStats(), false);
    expect(sqls.some((sql) => sql.includes('SELECT DISTINCT ON (symbol, currency)'))).toBe(false);
    expect(sqls.find((sql) => sql.includes('FROM securities s'))).toContain('(false AND EXISTS');
  });
});

describe('bse html and yahoo 429', () => {
  it('treats NSE 404 and BSE HTML on the same date as a market holiday', async () => {
    const date = '2026-10-16';
    let yahooCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('nseindia.com')) {
        return new Response('missing', { status: 404 });
      }
      if (url.includes('bseindia.com')) {
        return new Response('<html><body>Holiday</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const security: PricedSecurity = {
      id: 1,
      market: 'IN',
      symbol: 'INFY',
      exchange: 'NSE',
      isin: 'INE009A01021',
      currency: 'INR',
      symbolOverrides: {},
      firstPriceDate: '2026-01-01',
    };
    const stats = emptyStats();
    try {
      await indiaWindow({} as DbPool, stats, [security], date, date, false, true, {
        fetchYahoo: () => {
          yahooCalls += 1;
          return Promise.resolve({ currency: 'INR', exchangeTimezoneName: 'Asia/Kolkata', bars: [] });
        },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(yahooCalls).toBe(0);
    expect(stats.failed).toEqual([]);
    expect(stats.providerCalls.nse).toBe(1);
    expect(stats.providerCalls.bse).toBe(1);
  });

  it('stops Yahoo after a second 429 and logs once', async () => {
    resetYahooRateLimit();
    const before = sleeps.length;
    const fetchMock = vi.fn(async () => new Response('limit', { status: 429, headers: { 'content-type': 'text/plain' } }));
    vi.stubGlobal('fetch', fetchMock);
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await expect(fetchYahoo('INFY.NS', '2026-10-16', '2026-10-16')).rejects.toThrow('yahoo rate limited');
      await expect(fetchYahoo('TCS.NS', '2026-10-16', '2026-10-16')).rejects.toThrow('yahoo rate limited');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(sleeps.slice(before)).toContain(30_000);
      expect(lines.filter((line) => line.includes('"event":"yahoo_rate_limited"'))).toHaveLength(1);
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
      resetYahooRateLimit();
    }
  });
});
