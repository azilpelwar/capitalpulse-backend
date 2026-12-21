import { readFileSync } from 'node:fs';
import { DateTime } from 'luxon';
import type { DbPool } from '../db.js';
import { finishJobRun, insertJobRun } from '../job-run.js';
import { log, safeError } from '../logger.js';
import { fetchBytes, fetchText, type FetchBytesFn, type FetchTextFn } from './http.js';
import { contentTypeForExt, normalizeDownload } from './normalize.js';
import { createSectorS3, listLatestSnapshot, type SectorS3 } from './s3.js';
import {
  US_ORIGIN_META_KEY,
  buildEdgarSnapshots,
  createSecFetch,
  heldUsSymbols,
} from './sec-edgar.js';
import {
  SOURCE_DEFINITIONS,
  STALE_SNAPSHOT_DAYS,
  ageDays,
  currentYearMonth,
  requireSectorBucket,
  snapshotKey,
  type SourceDefinition,
} from './sources.js';
import {
  TMX_ORIGIN_META_KEY,
  TMX_SOURCE,
  discoverTmxSpreadsheetUrl,
  staleThresholdDays,
  type TmxSnapshotOrigin,
} from './tmx-source.js';
import { validateTmxWorkbook } from './tmx-workbook.js';
import type { FetchSourcesOptions, SectorSource, SourceFetchResult } from './types.js';

export interface FetchSourcesDeps {
  s3?: SectorS3;
  fetchText?: FetchTextFn;
  /** SEC EDGAR fetch (sends the SEC User-Agent). Tests inject a fake. */
  fetchSec?: FetchTextFn;
  /** Delay between SEC requests. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  fetchBytes?: FetchBytesFn;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Override local file read (tests). */
  readFile?: (path: string) => Buffer;
}

/**
 * Download every sector source and write monthly S3 snapshots.
 * On failure: keep the previous snapshot, warn with age, continue other sources.
 * Snapshot older than 45 days (100 for manual TMX) → warning in job_runs.stats.
 */
export async function runFetchSources(
  pool: DbPool,
  options: FetchSourcesOptions,
  deps: FetchSourcesDeps = {},
): Promise<{ code: number; results: SourceFetchResult[] }> {
  const env = deps.env ?? process.env;
  const bucket = requireSectorBucket(env);
  const s3 = deps.s3 ?? createSectorS3();
  const httpGet = deps.fetchText ?? fetchText;
  const httpBytes = deps.fetchBytes ?? fetchBytes;
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p));
  const now = deps.now ?? new Date();
  const yyyyMm = currentYearMonth(now);
  const runDate = DateTime.fromJSDate(now, { zone: 'utc' }).toISODate() ?? yyyyMm;

  const jobId = await insertJobRun(pool, 'sector_fetch_sources', runDate);
  const results: SourceFetchResult[] = [];
  const staleWarnings: string[] = [];

  if (options.filePath) {
    if (options.source !== 'tmx' && options.source !== 'tmx_etp') {
      throw new Error('--file requires --source tmx or --source tmx_etp');
    }
    const tmxResults = await fetchTmxFromBuffer({
      s3,
      bucket,
      yyyyMm,
      now,
      dryRun: options.dryRun,
      origin: 'manual',
      buffer: readFile(options.filePath),
      onlySource: options.source,
      staleWarnings,
    });
    results.push(...tmxResults);
  } else {
    let tmxBuffer: Buffer | null = null;
    let tmxDiscoverError: string | null = null;

    for (const def of SOURCE_DEFINITIONS) {
      if (def.format === 'tmx_xlsx') {
        // Handled once below after discovery.
        continue;
      }
      const result = await fetchHttpSource({
        def,
        s3,
        bucket,
        yyyyMm,
        now,
        dryRun: options.dryRun,
        httpGet,
        staleWarnings,
      });
      results.push(result);
    }

    await edgarFallback({
      pool,
      results,
      s3,
      bucket,
      yyyyMm,
      dryRun: options.dryRun,
      // Injected fetchText (tests) also serves SEC, so tests never reach the network.
      fetchSec: deps.fetchSec ?? deps.fetchText ?? createSecFetch(env),
      sleep: deps.sleep,
      staleWarnings,
    });

    try {
      const html = await httpGet(TMX_SOURCE.directoryPageUrl);
      const xlsxUrl = discoverTmxSpreadsheetUrl(html, TMX_SOURCE);
      tmxBuffer = await httpBytes(xlsxUrl);
    } catch (err) {
      tmxDiscoverError = safeError(err);
      log('error', {
        event: 'sector_fetch_tmx_discover_failed',
        message: tmxDiscoverError,
      });
    }

    if (tmxBuffer) {
      const tmxResults = await fetchTmxFromBuffer({
        s3,
        bucket,
        yyyyMm,
        now,
        dryRun: options.dryRun,
        origin: 'discovered',
        buffer: tmxBuffer,
        staleWarnings,
      });
      results.push(...tmxResults);
    } else {
      for (const source of ['tmx', 'tmx_etp'] as const) {
        const previous = await listLatestSnapshot(s3, bucket, source).catch(() => null);
        const previousAge = previous ? ageDays(previous.lastModified, now) : null;
        const origin = readTmxOrigin(previous?.metadata);
        const threshold = staleThresholdDays(source, origin, STALE_SNAPSHOT_DAYS);
        const result: SourceFetchResult = {
          source,
          ok: false,
          wrote: false,
          previousKey: previous?.key,
          previousAgeDays: previousAge,
          error: tmxDiscoverError ?? 'tmx: discovery failed',
          tmxOrigin: origin,
        };
        if (previousAge != null && previousAge >= threshold) {
          result.staleWarning = true;
          staleWarnings.push(
            `${source}: using snapshot age ${previousAge}d (>= ${threshold}d` +
              (origin === 'manual' ? ', manual TMX' : '') +
              ')',
          );
        } else if (!previous) {
          staleWarnings.push(`${source}: fetch failed and no previous snapshot`);
        }
        results.push(result);
        log('warn', {
          event: 'sector_fetch_source_failed',
          source,
          message: result.error,
          previousKey: result.previousKey,
          previousAgeDays: previousAge,
        });
      }
    }
  }

  // Stale check on newest snapshot even when this run did not refresh (dry-run success).
  for (const result of results) {
    if (
      result.ok &&
      options.dryRun &&
      result.previousAgeDays != null &&
      !result.staleWarning
    ) {
      const threshold = staleThresholdDays(
        result.source,
        result.tmxOrigin,
        STALE_SNAPSHOT_DAYS,
      );
      if (result.previousAgeDays >= threshold) {
        result.staleWarning = true;
        staleWarnings.push(
          `${result.source}: newest snapshot age ${result.previousAgeDays}d (>= ${threshold}d)`,
        );
      }
    }
  }

  printFetchSummary(results, options.dryRun);

  const anyOk = results.some((r) => r.ok);
  const allOk = results.every((r) => r.ok);
  const status = allOk ? 'succeeded' : anyOk ? 'partial' : 'failed';
  await finishJobRun(
    pool,
    jobId,
    status,
    {
      dryRun: options.dryRun,
      results,
      staleWarnings,
    },
    staleWarnings.length > 0 ? staleWarnings.join('; ') : null,
  );

  return { code: allOk || anyOk ? 0 : 1, results };
}

async function fetchHttpSource(input: {
  def: SourceDefinition;
  s3: SectorS3;
  bucket: string;
  yyyyMm: string;
  now: Date;
  dryRun: boolean;
  httpGet: FetchTextFn;
  staleWarnings: string[];
}): Promise<SourceFetchResult> {
  const { def, s3, bucket, yyyyMm, now, dryRun, httpGet, staleWarnings } = input;
  const previous = await listLatestSnapshot(s3, bucket, def.source).catch(() => null);
  const previousAge = previous ? ageDays(previous.lastModified, now) : null;
  const result: SourceFetchResult = {
    source: def.source,
    ok: false,
    wrote: false,
    previousKey: previous?.key,
    previousAgeDays: previousAge,
    laptopFetch: def.laptopFetch,
  };

  try {
    if (!def.url) {
      throw new Error(
        def.laptopFetch ? 'no URL configured (laptop-fetch)' : 'no URL configured',
      );
    }

    const raw = await httpGet(def.url);
    const body = normalizeDownload(def, raw);
    const key = snapshotKey(def.source, yyyyMm, def.ext);
    result.key = key;
    result.bytes = body.length;

    if (!dryRun) {
      await s3.putObject({
        bucket,
        key,
        body,
        contentType: contentTypeForExt(def.ext),
      });
      result.wrote = true;
      result.previousAgeDays = 0;
    }

    result.ok = true;
  } catch (err) {
    result.error = safeError(err);
    result.ok = false;
    log('warn', {
      event: 'sector_fetch_source_failed',
      source: def.source,
      message: result.error,
      previousKey: result.previousKey,
      previousAgeDays: previousAge,
      laptopFetch: def.laptopFetch,
    });
    if (previousAge != null && previousAge >= STALE_SNAPSHOT_DAYS) {
      result.staleWarning = true;
      staleWarnings.push(
        `${def.source}: using snapshot age ${previousAge}d (>= ${STALE_SNAPSHOT_DAYS}d)`,
      );
    } else if (!previous) {
      staleWarnings.push(`${def.source}: fetch failed and no previous snapshot`);
    }
  }

  log('info', { event: 'sector_fetch_source', dryRun, ...result });
  return result;
}

async function fetchTmxFromBuffer(input: {
  s3: SectorS3;
  bucket: string;
  yyyyMm: string;
  now: Date;
  dryRun: boolean;
  origin: TmxSnapshotOrigin;
  buffer: Buffer;
  onlySource?: Extract<SectorSource, 'tmx' | 'tmx_etp'>;
  staleWarnings: string[];
}): Promise<SourceFetchResult[]> {
  const { s3, bucket, yyyyMm, now, dryRun, origin, buffer, onlySource, staleWarnings } =
    input;
  const targets: Array<Extract<SectorSource, 'tmx' | 'tmx_etp'>> = onlySource
    ? [onlySource]
    : ['tmx', 'tmx_etp'];

  let validated: Awaited<ReturnType<typeof validateTmxWorkbook>> | null = null;
  let validationError: string | null = null;
  try {
    validated = await validateTmxWorkbook(buffer);
  } catch (err) {
    validationError = safeError(err);
    log('error', {
      event: 'sector_fetch_tmx_validation_failed',
      message: validationError,
      origin,
    });
  }

  const results: SourceFetchResult[] = [];
  for (const source of targets) {
    const previous = await listLatestSnapshot(s3, bucket, source).catch(() => null);
    const previousAge = previous ? ageDays(previous.lastModified, now) : null;
    const previousOrigin = readTmxOrigin(previous?.metadata);
    const threshold = staleThresholdDays(source, previousOrigin, STALE_SNAPSHOT_DAYS);
    const result: SourceFetchResult = {
      source,
      ok: false,
      wrote: false,
      previousKey: previous?.key,
      previousAgeDays: previousAge,
      tmxOrigin: origin,
    };

    if (!validated) {
      result.error = validationError ?? 'tmx: validation failed';
      if (previousAge != null && previousAge >= threshold) {
        result.staleWarning = true;
        staleWarnings.push(
          `${source}: using snapshot age ${previousAge}d (>= ${threshold}d` +
            (previousOrigin === 'manual' ? ', manual TMX' : '') +
            ')',
        );
      } else if (!previous) {
        staleWarnings.push(`${source}: fetch failed and no previous snapshot`);
      }
      results.push(result);
      log('warn', {
        event: 'sector_fetch_source_failed',
        source,
        message: result.error,
        previousKey: result.previousKey,
        previousAgeDays: previousAge,
      });
      continue;
    }

    const csv =
      source === 'tmx'
        ? Buffer.from(validated.equitiesCsv, 'utf8')
        : Buffer.from(validated.etpCsv, 'utf8');
    const key = snapshotKey(source, yyyyMm, 'csv');
    result.key = key;
    result.bytes = csv.length;

    try {
      if (!dryRun) {
        await s3.putObject({
          bucket,
          key,
          body: csv,
          contentType: contentTypeForExt('csv'),
          metadata: { [TMX_ORIGIN_META_KEY]: origin },
        });
        result.wrote = true;
        result.previousAgeDays = 0;
      }
      result.ok = true;
      log('info', {
        event: 'sector_fetch_source',
        dryRun,
        origin,
        equitiesRowCount: validated.equitiesRowCount,
        etpRowCount: validated.etpRowCount,
        ...result,
      });
    } catch (err) {
      result.error = safeError(err);
      result.ok = false;
      if (previousAge != null && previousAge >= threshold) {
        result.staleWarning = true;
        staleWarnings.push(
          `${source}: using snapshot age ${previousAge}d (>= ${threshold}d)`,
        );
      }
      log('warn', {
        event: 'sector_fetch_source_failed',
        source,
        message: result.error,
      });
    }

    results.push(result);
  }

  return results;
}

/**
 * Nasdaq does not answer from AWS. When the nasdaq or nasdaq_etf download
 * failed, build those snapshots from SEC EDGAR for the US symbols we hold and
 * replace the failed result. Leaves the failure in place if EDGAR also fails.
 */
async function edgarFallback(input: {
  pool: DbPool;
  results: SourceFetchResult[];
  s3: SectorS3;
  bucket: string;
  yyyyMm: string;
  dryRun: boolean;
  fetchSec: FetchTextFn;
  sleep?: (ms: number) => Promise<void>;
  staleWarnings: string[];
}): Promise<void> {
  const failed = input.results.filter(
    (r) => (r.source === 'nasdaq' || r.source === 'nasdaq_etf') && !r.ok,
  );
  if (failed.length === 0) {
    return;
  }
  try {
    const symbols = await heldUsSymbols(input.pool);
    const built = await buildEdgarSnapshots({
      symbols,
      fetchSec: input.fetchSec,
      sleep: input.sleep,
    });
    log('info', {
      event: 'sec_edgar_fallback',
      symbols: symbols.length,
      stockRows: built.stockRows,
      fundRows: built.fundRows,
      notFound: built.notFound,
    });
    for (const result of failed) {
      const body = Buffer.from(
        result.source === 'nasdaq' ? built.stocksCsv : built.fundsCsv,
        'utf8',
      );
      const key = snapshotKey(result.source, input.yyyyMm, 'csv');
      if (!input.dryRun) {
        await input.s3.putObject({
          bucket: input.bucket,
          key,
          body,
          contentType: contentTypeForExt('csv'),
          metadata: { [US_ORIGIN_META_KEY]: 'sec_edgar' },
        });
        result.wrote = true;
        result.previousAgeDays = 0;
      }
      result.ok = true;
      result.key = key;
      result.bytes = body.length;
      result.error = `nasdaq unreachable (${result.error ?? 'error'}); built from SEC EDGAR`;
      result.staleWarning = false;
      for (let i = input.staleWarnings.length - 1; i >= 0; i -= 1) {
        if (input.staleWarnings[i]!.startsWith(`${result.source}:`)) {
          input.staleWarnings.splice(i, 1);
        }
      }
    }
  } catch (err) {
    log('warn', { event: 'sec_edgar_fallback_failed', message: safeError(err) });
  }
}

function readTmxOrigin(
  metadata: Record<string, string> | undefined,
): TmxSnapshotOrigin | undefined {
  const raw = metadata?.[TMX_ORIGIN_META_KEY] ?? metadata?.['tmx-origin'];
  if (raw === 'discovered' || raw === 'manual') {
    return raw;
  }
  return undefined;
}

function printFetchSummary(results: SourceFetchResult[], dryRun: boolean): void {
  const mode = dryRun ? 'dry-run' : 'apply';
  process.stdout.write(`\nsector fetch-sources (${mode})\n`);
  for (const r of results) {
    process.stdout.write(
      [
        `  ${r.source}:`,
        r.ok ? 'ok' : 'FAILED',
        r.wrote ? 'wrote' : dryRun && r.ok ? 'no-write' : '',
        r.key ? `key=${r.key}` : '',
        r.bytes != null ? `bytes=${r.bytes}` : '',
        r.previousAgeDays != null ? `prevAgeDays=${r.previousAgeDays}` : '',
        r.staleWarning ? 'STALE' : '',
        r.tmxOrigin ? `origin=${r.tmxOrigin}` : '',
        r.laptopFetch ? 'laptop-fetch' : '',
        r.error ? `error=${r.error}` : '',
      ]
        .filter(Boolean)
        .join(' ') + '\n',
    );
  }
}
