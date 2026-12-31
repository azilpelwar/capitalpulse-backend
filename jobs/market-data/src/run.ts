import { loadCommandConfig, requireProviderKeys, type Config } from './config.js';
import { acquireJobLock, createPool, releaseJobLock } from './db.js';
import { todayToronto, windowStart } from './dates.js';
import { daysWithoutFx, heldCurrencies, upsertFx } from './fx.js';
import { alphaVantageCallsToday, finishJobRun, insertJobRun } from './job-run.js';
import { log, safeError } from './logger.js';
import { runPrices } from './price-run.js';
import { BASE_QUOTES, fetchFrankfurter, fxQuotes } from './providers/frankfurter.js';
import { syncSecurities } from './securities.js';
import { emptyStats } from './stats.js';
import type { FxObservation, JobStats, RunOptions } from './types.js';

export function finishStatus(stats: JobStats, options: RunOptions): 'succeeded' | 'partial' | 'failed' {
  const pricesExpected = !options.fxOnly && stats.securitiesTotal > 0;
  if (pricesExpected && stats.rowsUpserted === 0 && stats.failed.length > 0) {
    return 'failed';
  }
  if (stats.failed.length > 0) {
    return 'partial';
  }
  return 'succeeded';
}

export async function run(command: 'sync' | 'backfill', options: RunOptions): Promise<number> {
  const started = Date.now();
  let config: Config;
  let keys: { TIINGO_API_KEY: string; ALPHA_VANTAGE_API_KEY: string };
  try {
    config = loadCommandConfig(command);
    keys = requireProviderKeys(config);
  } catch (err) {
    log('error', { event: 'config', message: safeError(err) });
    return 1;
  }

  const dryRun = options.dryRun || config.DRY_RUN;
  const pool = createPool(config);
  const stats = emptyStats();
  let jobId: number | null = null;
  let lockClient: Awaited<ReturnType<typeof acquireJobLock>> = null;

  try {
    lockClient = await acquireJobLock(pool, 'market_data');
    if (!lockClient) {
      log('info', { event: 'lock_busy' });
      return 0;
    }

    const runDate = todayToronto();
    const jobName = command === 'sync' ? 'market_data_sync' : 'market_data_backfill';
    if (!dryRun) {
      jobId = await insertJobRun(pool, jobName, runDate);
    }

    if (!options.fxOnly) {
      let securities = await syncSecurities(pool, stats, dryRun);
      if (options.market) {
        securities = securities.filter((security) => security.market === options.market);
      }
      if (options.symbols && options.symbols.length > 0) {
        const wanted = new Set(options.symbols);
        securities = securities.filter((security) => wanted.has(security.symbol));
      }
      stats.securitiesTotal = securities.length;
      const prior = await alphaVantageCallsToday(pool, runDate);
      await runPrices({
        pool,
        securities,
        mode: command,
        days: options.days ?? 365,
        endDate: runDate,
        dryRun,
        stats,
        tiingoKey: keys.TIINGO_API_KEY,
        alphaVantageKey: keys.ALPHA_VANTAGE_API_KEY,
        alphaVantagePrior: prior,
      });
    }

    if (!options.pricesOnly) {
      const days = command === 'sync' ? 7 : (options.days ?? 365);
      const onCall = (): void => {
        stats.providerCalls.frankfurter += 1;
      };
      const from = windowStart(runDate, days);
      try {
        // Every currency money is held in, not a fixed list: a holding or
        // account in a new currency gets its rate with no code change.
        let quotes = fxQuotes(await heldCurrencies(pool));
        let rows: FxObservation[];
        try {
          rows = await fetchFrankfurter(from, runDate, onCall, quotes);
        } catch (err) {
          if (quotes.length === BASE_QUOTES.length) {
            throw err;
          }
          // One currency the provider does not quote must not cost the others.
          stats.failed.push({ market: 'FX', symbol: quotes.filter((q) => !(BASE_QUOTES as readonly string[]).includes(q)).join(','), error: safeError(err) });
          quotes = [...BASE_QUOTES];
          rows = await fetchFrankfurter(from, runDate, onCall, quotes);
        }
        stats.fxRows += await upsertFx(pool, rows, dryRun);
        // Days further back that a transaction needs (an imported statement).
        const held = new Set(await heldCurrencies(pool));
        const missing = dryRun ? null : await daysWithoutFx(pool, quotes.filter((q) => held.has(q)), runDate);
        if (missing) {
          stats.fxRows += await upsertFx(pool, await fetchFrankfurter(windowStart(missing.from, 7), missing.to, onCall, quotes), dryRun);
        }
      } catch (err) {
        stats.failed.push({ market: 'FX', symbol: 'USD', error: safeError(err) });
      }
    }

    stats.durationMs = Date.now() - started;
    const status = finishStatus(stats, options);
    if (jobId != null) {
      await finishJobRun(pool, jobId, status, stats, null);
    }
    log('info', { event: 'done', status, ...stats });
    return status === 'failed' ? 1 : 0;
  } catch (err) {
    stats.durationMs = Date.now() - started;
    const message = safeError(err);
    if (jobId != null) {
      await finishJobRun(pool, jobId, 'failed', stats, message);
    }
    log('error', { event: 'done', status: 'failed', message, ...stats });
    return 1;
  } finally {
    if (lockClient) {
      await releaseJobLock(lockClient, 'market_data').catch((err: unknown) => {
        log('error', { event: 'unlock_failed', message: safeError(err) });
      });
    }
    await pool.end();
  }
}
