import { windowStart, weekdays } from './dates.js';
import type { DbPool } from './db.js';
import { currencyMismatch } from './currency.js';
import { log, safeError } from './logger.js';
import { matchBhavcopy, parseBhavcopyCsv } from './parse/bhavcopy.js';
import { remainingAlphaVantageCalls } from './av-cap.js';
import { providerSymbol } from './provider-symbol.js';
import { fetchAlphaVantage } from './providers/alphavantage.js';
import { downloadBseBhavcopy } from './providers/bse.js';
import { downloadNseBhavcopy } from './providers/nse.js';
import { fetchTiingo } from './providers/tiingo.js';
import { fetchYahoo, resetYahooRateLimit, yahooRateLimited } from './providers/yahoo.js';
import {
  fillMissingPrevClose,
  pricedIdsOnDate,
  refreshCoverage,
  setPriceError,
  upsertPrices,
} from './prices.js';
import { sleep } from './retry.js';
import type { DailyBar, JobStats, Market, PriceBar, PriceSource, PricedSecurity, YahooChart } from './types.js';

type BhavDownload = (isoDate: string) => Promise<'holiday' | string>;

export interface IndiaWindowDeps {
  downloadNse?: BhavDownload;
  downloadBse?: BhavDownload;
  fetchYahoo?: (symbol: string, start: string, end: string) => Promise<YahooChart>;
}

const TIINGO_CAP = 45;

async function hasStoredPrice(pool: DbPool, securityId: number, dates: string[]): Promise<boolean> {
  if (dates.length === 0) {
    return false;
  }
  const result = await pool.query<{ covered: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM security_prices
       WHERE security_id = $1 AND price_date = ANY($2::date[])
     ) AS covered`,
    [securityId, dates],
  );
  return result.rows[0]?.covered === true;
}

function inWindow(bars: DailyBar[], start: string, end: string): DailyBar[] {
  return bars.filter((bar) => bar.priceDate >= start && bar.priceDate <= end);
}

function toPriceBars(securityId: number, source: PriceSource, bars: DailyBar[]): PriceBar[] {
  return bars.map((bar) => ({ ...bar, securityId, source }));
}

/**
 * The exchange's own name for an Indian security, from the bhavcopy row that
 * priced it. Covers every traded NSE/BSE stock, new listings included. Never
 * replaces a name from the NSE company list (classify) or a manual one.
 */
async function rememberExchangeName(
  pool: DbPool,
  securityId: number,
  name: string | undefined,
  dryRun: boolean,
): Promise<void> {
  if (dryRun || !name) {
    return;
  }
  await pool.query(
    `UPDATE securities
     SET name = $2, name_source = 'bhavcopy', updated_at = now()
     WHERE id = $1
       AND COALESCE(name_source, 'bhavcopy') = 'bhavcopy'
       AND name IS DISTINCT FROM $2`,
    [securityId, name],
  );
}

async function remember(
  pool: DbPool,
  stats: JobStats,
  bars: PriceBar[],
  dryRun: boolean,
): Promise<number> {
  if (bars.length === 0) {
    return 0;
  }
  const written = await upsertPrices(pool, bars, dryRun);
  stats.rowsUpserted += written;
  const source = bars[0]?.source;
  if (source) {
    stats.pricedBySource[source] += written;
  }
  return written;
}

function fail(stats: JobStats, security: PricedSecurity, error: unknown): void {
  stats.failed.push({
    market: security.market,
    symbol: security.symbol,
    error: safeError(error),
  });
}

async function yahooBars(
  pool: DbPool,
  stats: JobStats,
  security: PricedSecurity,
  start: string,
  end: string,
  dryRun: boolean,
): Promise<number> {
  const symbol = providerSymbol(security, 'yahoo');
  if (!symbol) {
    fail(stats, security, new Error('no yahoo symbol'));
    return 0;
  }
  if (yahooRateLimited()) {
    await setPriceError(pool, security.id, 'yahoo rate limited', dryRun);
    fail(stats, security, new Error('yahoo rate limited'));
    return 0;
  }
  if (stats.providerCalls.yahoo > 0) {
    await sleep(1500);
  }
  stats.providerCalls.yahoo += 1;
  const chart = await fetchYahoo(symbol, start, end);
  const mismatch = currencyMismatch(security.currency, chart.currency);
  if (mismatch) {
    await setPriceError(pool, security.id, mismatch, dryRun);
    fail(stats, security, new Error(mismatch));
    return 0;
  }
  return remember(pool, stats, toPriceBars(security.id, 'yahoo', inWindow(chart.bars, start, end)), dryRun);
}

async function tiingoOrYahoo(
  pool: DbPool,
  stats: JobStats,
  security: PricedSecurity,
  start: string,
  end: string,
  apiKey: string,
  dryRun: boolean,
): Promise<number> {
  const ticker = providerSymbol(security, 'tiingo');
  if (!ticker || stats.providerCalls.tiingo >= TIINGO_CAP) {
    return yahooBars(pool, stats, security, start, end, dryRun);
  }
  if (stats.providerCalls.tiingo > 0) {
    await sleep(1000);
  }
  stats.providerCalls.tiingo += 1;
  try {
    const bars = await fetchTiingo(ticker, start, end, apiKey);
    if (bars === 'not_found') {
      await setPriceError(pool, security.id, `tiingo: unknown ticker ${ticker}`, dryRun);
      return yahooBars(pool, stats, security, start, end, dryRun);
    }
    const written = await remember(
      pool,
      stats,
      toPriceBars(security.id, 'tiingo', inWindow(bars, start, end)),
      dryRun,
    );
    if (written === 0) {
      return yahooBars(pool, stats, security, start, end, dryRun);
    }
    return written;
  } catch (err) {
    log('warn', { event: 'tiingo_failed', symbol: security.symbol, message: safeError(err) });
    return yahooBars(pool, stats, security, start, end, dryRun);
  }
}

async function alphaOrYahoo(
  pool: DbPool,
  stats: JobStats,
  security: PricedSecurity,
  start: string,
  end: string,
  apiKey: string,
  priorCalls: number,
  state: { stopped: boolean },
  dryRun: boolean,
): Promise<number> {
  const symbol = providerSymbol(security, 'alphavantage');
  if (!symbol || state.stopped || remainingAlphaVantageCalls(priorCalls, stats.providerCalls.alphavantage) <= 0) {
    return yahooBars(pool, stats, security, start, end, dryRun);
  }
  if (stats.providerCalls.alphavantage > 0) {
    await sleep(13_000);
  }
  stats.providerCalls.alphavantage += 1;
  try {
    const result = await fetchAlphaVantage(symbol, apiKey);
    if (!result.ok) {
      if (result.kind === 'rate_limit') {
        state.stopped = true;
      }
      log('warn', { event: 'alphavantage_failed', symbol: security.symbol, message: result.message });
      return yahooBars(pool, stats, security, start, end, dryRun);
    }
    const written = await remember(
      pool,
      stats,
      toPriceBars(security.id, 'alphavantage', inWindow(result.bars, start, end)),
      dryRun,
    );
    if (written === 0) {
      return yahooBars(pool, stats, security, start, end, dryRun);
    }
    return written;
  } catch (err) {
    log('warn', { event: 'alphavantage_failed', symbol: security.symbol, message: safeError(err) });
    return yahooBars(pool, stats, security, start, end, dryRun);
  }
}

export async function indiaWindow(
  pool: DbPool,
  stats: JobStats,
  securities: PricedSecurity[],
  start: string,
  end: string,
  skipCoveredDates: boolean,
  dryRun: boolean,
  deps: IndiaWindowDeps = {},
): Promise<Set<number>> {
  const downloadNse = deps.downloadNse ?? downloadNseBhavcopy;
  const downloadBse = deps.downloadBse ?? downloadBseBhavcopy;
  const fetchChart = deps.fetchYahoo ?? fetchYahoo;
  const filled = new Set<number>();
  const missing = new Map<number, Set<string>>();
  for (const security of securities) {
    missing.set(security.id, new Set(weekdays(start, end)));
  }
  const ids = securities.map((security) => security.id);

  const markHoliday = (date: string): void => {
    for (const dates of missing.values()) {
      dates.delete(date);
    }
    log('info', { event: 'market_holiday', date });
  };

  for (const date of weekdays(start, end)) {
    if (skipCoveredDates) {
      const have = await pricedIdsOnDate(pool, ids, date);
      if (ids.every((id) => have.has(id))) {
        for (const dates of missing.values()) {
          dates.delete(date);
        }
        continue;
      }
    }

    let nseHoliday = false;
    let nseRows: ReturnType<typeof parseBhavcopyCsv> = [];
    try {
      if (stats.providerCalls.nse > 0) {
        await sleep(1000);
      }
      stats.providerCalls.nse += 1;
      const file = await downloadNse(date);
      if (file === 'holiday') {
        nseHoliday = true;
      } else {
        nseRows = parseBhavcopyCsv(file);
      }
    } catch (err) {
      log('warn', { event: 'nse_failed', date, message: safeError(err) });
    }

    const still = new Set<number>();
    for (const security of securities) {
      const dates = missing.get(security.id);
      if (!dates?.has(date)) {
        continue;
      }
      const matched = matchBhavcopy(nseRows, security);
      if (!matched || matched.priceDate !== date) {
        still.add(security.id);
        continue;
      }
      const written = await remember(
        pool,
        stats,
        toPriceBars(security.id, 'nse_bhavcopy', [{ ...matched, prevClose: matched.prevClose }]),
        dryRun,
      );
      if (written > 0) {
        await rememberExchangeName(pool, security.id, matched.name, dryRun);
        dates.delete(date);
        filled.add(security.id);
      } else {
        still.add(security.id);
      }
    }

    if (still.size === 0) {
      if (nseHoliday) {
        markHoliday(date);
      }
      continue;
    }

    let bseHoliday = false;
    let bseRows: ReturnType<typeof parseBhavcopyCsv> = [];
    try {
      if (stats.providerCalls.bse > 0) {
        await sleep(1000);
      }
      stats.providerCalls.bse += 1;
      const file = await downloadBse(date);
      if (file === 'holiday') {
        bseHoliday = true;
      } else {
        bseRows = parseBhavcopyCsv(file);
      }
    } catch (err) {
      log('warn', { event: 'bse_failed', date, message: safeError(err) });
    }

    for (const security of securities) {
      if (!still.has(security.id)) {
        continue;
      }
      const matched = matchBhavcopy(bseRows, security);
      if (!matched || matched.priceDate !== date) {
        continue;
      }
      const written = await remember(
        pool,
        stats,
        toPriceBars(security.id, 'bse_bhavcopy', [matched]),
        dryRun,
      );
      if (written > 0) {
        await rememberExchangeName(pool, security.id, matched.name, dryRun);
        missing.get(security.id)?.delete(date);
        filled.add(security.id);
      }
    }

    if (nseHoliday && bseHoliday) {
      markHoliday(date);
    }
  }

  for (const security of securities) {
    const dates = missing.get(security.id);
    if (!dates || dates.size === 0) {
      continue;
    }
    try {
      const symbol = providerSymbol(security, 'yahoo');
      if (!symbol) {
        fail(stats, security, new Error('no yahoo symbol'));
        continue;
      }
      if (yahooRateLimited()) {
        await setPriceError(pool, security.id, 'yahoo rate limited', dryRun);
        fail(stats, security, new Error('yahoo rate limited'));
        continue;
      }
      if (stats.providerCalls.yahoo > 0) {
        await sleep(1500);
      }
      stats.providerCalls.yahoo += 1;
      const chart = await fetchChart(symbol, start, end);
      const mismatch = currencyMismatch(security.currency, chart.currency);
      if (mismatch) {
        await setPriceError(pool, security.id, mismatch, dryRun);
        fail(stats, security, new Error(mismatch));
        continue;
      }
      const missingDates = [...dates];
      const wanted = inWindow(chart.bars, start, end).filter((bar) => dates.has(bar.priceDate));
      for (const bar of wanted) {
        const written = await remember(pool, stats, toPriceBars(security.id, 'yahoo', [bar]), dryRun);
        if (written > 0) {
          dates.delete(bar.priceDate);
          filled.add(security.id);
        }
      }
      const stillMissing = missingDates.filter((date) => dates.has(date));
      const covered =
        stillMissing.length < missingDates.length || (await hasStoredPrice(pool, security.id, stillMissing));
      if (!covered) {
        fail(stats, security, new Error('india price missing after nse, bse, and yahoo'));
      }
    } catch (err) {
      await setPriceError(pool, security.id, safeError(err), dryRun);
      fail(stats, security, err);
    }
  }

  return filled;
}

export async function runPrices(input: {
  pool: DbPool;
  securities: PricedSecurity[];
  mode: 'sync' | 'backfill';
  days: number;
  endDate: string;
  dryRun: boolean;
  stats: JobStats;
  tiingoKey: string;
  alphaVantageKey: string;
  alphaVantagePrior: number;
}): Promise<void> {
  const { pool, stats, dryRun, endDate } = input;
  resetYahooRateLimit();
  const touched = new Set<number>();
  const avState = { stopped: false };

  const priceOne = async (
    security: PricedSecurity,
    start: string,
    kind: 'sync' | 'backfill',
  ): Promise<number> => {
    if (security.market === 'US') {
      return tiingoOrYahoo(pool, stats, security, start, endDate, input.tiingoKey, dryRun);
    }
    if (security.market === 'CA') {
      if (kind === 'backfill') {
        return yahooBars(pool, stats, security, start, endDate, dryRun);
      }
      return alphaOrYahoo(
        pool,
        stats,
        security,
        start,
        endDate,
        input.alphaVantageKey,
        input.alphaVantagePrior,
        avState,
        dryRun,
      );
    }
    return 0;
  };

  if (input.mode === 'sync') {
    for (const security of input.securities.filter((row) => row.firstPriceDate == null)) {
      try {
        const written = await priceOne(security, windowStart(endDate, 365), 'backfill');
        if (security.market === 'IN') {
          const yahooWritten = await yahooBars(pool, stats, security, windowStart(endDate, 365), endDate, dryRun);
          if (yahooWritten > 0) {
            stats.newSecuritiesBackfilled += 1;
            touched.add(security.id);
          } else if (!stats.failed.some((row) => row.market === security.market && row.symbol === security.symbol)) {
            fail(stats, security, new Error('new india security backfill returned no rows'));
          }
        } else if (written > 0) {
          stats.newSecuritiesBackfilled += 1;
          touched.add(security.id);
        } else {
          fail(stats, security, new Error('new security backfill returned no rows'));
        }
      } catch (err) {
        await setPriceError(pool, security.id, safeError(err), dryRun);
        fail(stats, security, err);
      }
    }
  }

  const start = windowStart(endDate, input.mode === 'sync' ? 7 : input.days);
  const india = input.securities.filter((security) => security.market === 'IN');
  const others = input.securities.filter((security) => security.market !== 'IN');
  const markets: Market[] = ['IN', 'US', 'CA'];
  for (const market of markets) {
    const count = input.securities.filter((security) => security.market === market).length;
    if (count === 0) {
      continue;
    }
    log('info', { event: 'market_start', market, securities: count, from: start, to: endDate });
  }

  if (india.length > 0) {
    try {
      const filled = await indiaWindow(pool, stats, india, start, endDate, input.mode === 'sync', dryRun);
      for (const security of india) {
        if (filled.has(security.id)) {
          touched.add(security.id);
        }
      }
    } catch (err) {
      for (const security of india) {
        fail(stats, security, err);
        touched.delete(security.id);
      }
    }
  }

  for (const security of others) {
    try {
      const written = await priceOne(security, start, input.mode);
      if (written > 0) {
        touched.add(security.id);
      } else if (!stats.failed.some((row) => row.symbol === security.symbol && row.market === security.market)) {
        fail(stats, security, new Error('no prices in window'));
      }
    } catch (err) {
      await setPriceError(pool, security.id, safeError(err), dryRun);
      fail(stats, security, err);
    }
  }

  const ids = [...touched];
  await fillMissingPrevClose(pool, ids, dryRun);
  const failedIds = input.securities
    .filter((security) =>
      stats.failed.some((row) => row.market === security.market && row.symbol === security.symbol),
    )
    .map((security) => security.id)
    .filter((id) => id > 0);
  const coverageIds = input.securities.map((security) => security.id).filter((id) => id > 0);
  await refreshCoverage(pool, coverageIds, dryRun, failedIds);
}
