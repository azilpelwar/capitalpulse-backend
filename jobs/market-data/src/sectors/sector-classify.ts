import { DateTime } from 'luxon';
import type { DbPool, Queryable } from '../db.js';
import { finishJobRun, insertJobRun } from '../job-run.js';
import { log, safeError } from '../logger.js';
import { applySectorClassification } from '../securities.js';
import {
  buildSnapshotIndexes,
  decideAssetType,
  isDowngrade,
  isInStockSnapshot,
  nameTypeSuggestion,
  type SecurityForClassify,
  type SnapshotIndexes,
} from './asset-type.js';
import { parseSectorSource } from './parsers/index.js';
import { createSectorS3, readLatestSnapshot, type SectorS3 } from './s3.js';
import { requireSectorBucket } from './sources.js';
import {
  ETF_SOURCES,
  MARKET_STOCK_SOURCE,
  STOCK_SOURCES,
  type ClassifyOptions,
  type ClassifyReport,
  type ParsedSectorRow,
  type SectorSource,
  type SourceClassifyStats,
} from './types.js';

export interface ClassifyDeps {
  s3?: SectorS3;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

type StockLoadStatus = 'ok' | 'failed' | 'missing';

async function loadSectorMap(db: Queryable): Promise<Map<string, string>> {
  const result = await db.query<{ source: string; raw_label: string; sector: string }>(
    `SELECT source, raw_label, sector FROM sector_map`,
  );
  return new Map(result.rows.map((r) => [`${r.source}\0${r.raw_label}`, r.sector]));
}

/** Per-symbol GICS corrections (sector_symbol_map, migration 014). Empty before 014. */
async function loadSymbolSectorMap(db: Queryable): Promise<Map<string, string>> {
  const exists = await db.query<{ t: string | null }>(
    "SELECT to_regclass('public.sector_symbol_map')::text AS t",
  );
  if (exists.rows[0]?.t == null) {
    return new Map();
  }
  const result = await db.query<{ source: string; symbol: string; sector: string }>(
    `SELECT source, symbol, sector FROM sector_symbol_map`,
  );
  return new Map(result.rows.map((r) => [`${r.source}\0${r.symbol.toUpperCase()}`, r.sector]));
}

function mapSector(
  map: Map<string, string>,
  source: SectorSource,
  rawLabel: string,
): string | null {
  return map.get(`${source}\0${rawLabel}`) ?? null;
}

async function loadSnapshots(
  s3: SectorS3,
  bucket: string,
): Promise<{
  stock: Array<{ source: SectorSource; rows: ParsedSectorRow[] }>;
  etf: Array<{ source: SectorSource; rows: ParsedSectorRow[] }>;
  stockStatus: Map<SectorSource, StockLoadStatus>;
  errors: string[];
}> {
  const stock: Array<{ source: SectorSource; rows: ParsedSectorRow[] }> = [];
  const etf: Array<{ source: SectorSource; rows: ParsedSectorRow[] }> = [];
  const stockStatus = new Map<SectorSource, StockLoadStatus>();
  const errors: string[] = [];

  for (const source of STOCK_SOURCES) {
    try {
      const snap = await readLatestSnapshot(s3, bucket, source);
      if (!snap) {
        stockStatus.set(source, 'missing');
        errors.push(`${source}: no snapshot`);
        log('error', {
          event: 'sector_classify_snapshot_missing',
          source,
          message: 'no snapshot; securities for this market will be skipped',
        });
        continue;
      }
      const rows = parseSectorSource(source, snap.body.toString('utf8'));
      stock.push({ source, rows });
      stockStatus.set(source, 'ok');
    } catch (err) {
      stockStatus.set(source, 'failed');
      errors.push(`${source}: ${safeError(err)}`);
      log('error', {
        event: 'sector_classify_snapshot_failed',
        source,
        message: safeError(err),
      });
    }
  }

  for (const source of ETF_SOURCES) {
    try {
      const snap = await readLatestSnapshot(s3, bucket, source);
      if (!snap) {
        // Rule 5 skipped when list missing — does not fail the market's stock source.
        log('warn', {
          event: 'sector_classify_etf_snapshot_missing',
          source,
          message: 'ETF list snapshot missing; rule 5 skips this provider',
        });
        continue;
      }
      const rows = parseSectorSource(source, snap.body.toString('utf8'));
      etf.push({ source, rows });
    } catch (err) {
      errors.push(`${source}: ${safeError(err)}`);
      log('warn', {
        event: 'sector_classify_etf_snapshot_failed',
        source,
        message: safeError(err),
      });
    }
  }

  return { stock, etf, stockStatus, errors };
}

function emptySourceStats(
  source: SectorSource,
  status: StockLoadStatus,
  rowsParsed: number,
  skipReason?: string,
): SourceClassifyStats {
  return {
    source,
    status,
    rowsParsed,
    matched: 0,
    byRule: {},
    indiaIsinMatches: 0,
    skipped: 0,
    skipReason,
    unmappedLabels: [],
    nameSuggestions: 0,
  };
}

/**
 * Classify securities from the latest S3 snapshots only (never live HTTP).
 * Modes: all | unclassified (classified_at IS NULL).
 *
 * Failed or missing stock sources: skip every security in that market — no
 * UPDATE (sector / classification_source / classified_at unchanged). Never
 * falls those rows to OTHER. Other sources still run.
 *
 * When the stock source is ok: always run rules 1–6. If the row is already
 * classified and `isDowngrade` says the new decision would wipe a real
 * asset_type/sector, keep the stored row byte-identical and report skipped.
 * Reason is `not in snapshot` only when the security is absent from that
 * source's stock list. An INE equity with a symbol hit but no ISIN hit is
 * `would downgrade (no ISIN hit)`. An in-snapshot Unclassified sector is
 * `would downgrade (unmapped label)`. Otherwise `would downgrade`.
 * Upgrades, rule 1/2 overrides, and ETF/FUND reclassifications still apply.
 * Dry-run makes the same keep-or-write decision (no DB writes).
 */
export async function runSectorClassify(
  pool: DbPool,
  options: ClassifyOptions,
  deps: ClassifyDeps = {},
): Promise<{ code: number; report: ClassifyReport }> {
  const env = deps.env ?? process.env;
  const bucket = requireSectorBucket(env);
  const s3 = deps.s3 ?? createSectorS3();
  const now = deps.now ?? new Date();
  const runDate = DateTime.fromJSDate(now, { zone: 'utc' }).toISODate() ?? currentDateFallback(now);

  const report: ClassifyReport = {
    mode: options.mode,
    dryRun: options.dryRun,
    considered: 0,
    updated: 0,
    byRule: {},
    bySource: [],
    skipped: [],
    unmappedLabels: [],
    otherSecurities: [],
    nameSuggestions: [],
    sourceErrors: [],
  };

  // Dry-run must not touch job_runs (or securities). Apply mode records a run.
  let jobId: number | null = null;
  if (!options.dryRun) {
    jobId = await insertJobRun(pool, 'sector_classify', runDate);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const loaded = await loadSnapshots(s3, bucket);
    report.sourceErrors = loaded.errors;
    const sectorMap = await loadSectorMap(client);
    const symbolSectorMap = await loadSymbolSectorMap(client);
    const indexes = buildSnapshotIndexes(loaded.stock, loaded.etf);

    const bySource = new Map<SectorSource, SourceClassifyStats>();
    for (const source of STOCK_SOURCES) {
      const status = loaded.stockStatus.get(source) ?? 'missing';
      const rows = loaded.stock.find((s) => s.source === source)?.rows ?? [];
      const skipReason =
        status === 'ok'
          ? undefined
          : status === 'missing'
            ? 'no snapshot'
            : 'snapshot load/parse failed';
      const stats = emptySourceStats(source, status, rows.length, skipReason);
      if (status === 'ok') {
        const labels = new Set<string>();
        for (const row of rows) {
          const label = (row.rawLabel ?? '').trim();
          if (!label || mapSector(sectorMap, source, label) == null) {
            labels.add(label ? `${source}:${label}` : `${source}:(empty)`);
          }
        }
        stats.unmappedLabels = [...labels].sort();
      }
      bySource.set(source, stats);
    }
    for (const source of ETF_SOURCES) {
      const rows = loaded.etf.find((s) => s.source === source)?.rows ?? [];
      bySource.set(
        source,
        emptySourceStats(source, rows.length > 0 ? 'ok' : 'missing', rows.length),
      );
    }

    const unmapped = new Set<string>();
    for (const stats of bySource.values()) {
      for (const label of stats.unmappedLabels) {
        unmapped.add(label);
      }
    }
    report.unmappedLabels = [...unmapped].sort();
    if (report.unmappedLabels.length > 0) {
      log('warn', {
        event: 'sector_unmapped_labels',
        labels: report.unmappedLabels,
        message: 'Unmapped labels stay Unclassified for Ankur to map',
      });
    }

    const securities = await client.query<SecurityForClassify>(
      options.mode === 'unclassified'
        ? `SELECT id, market, symbol, exchange, isin, name,
                  asset_type, asset_type_override, sector, sector_override,
                  industry, country, classification_source, classified_at
           FROM securities
           WHERE classified_at IS NULL
           ORDER BY id`
        : `SELECT id, market, symbol, exchange, isin, name,
                  asset_type, asset_type_override, sector, sector_override,
                  industry, country, classification_source, classified_at
           FROM securities
           ORDER BY id`,
    );

    report.considered = securities.rows.length;

    for (const security of securities.rows) {
      const market = security.market as keyof typeof MARKET_STOCK_SOURCE;
      const stockSource = MARKET_STOCK_SOURCE[market];
      const sourceStats = stockSource ? bySource.get(stockSource) : undefined;
      const status = sourceStats?.status ?? 'missing';

      if (!stockSource || !sourceStats || status !== 'ok') {
        const reason =
          sourceStats?.skipReason ??
          (status === 'missing' ? 'no snapshot' : 'snapshot load/parse failed');
        const source = stockSource ?? ('nasdaq' as SectorSource);
        report.skipped.push({
          id: security.id,
          market: security.market,
          symbol: security.symbol,
          source,
          reason,
        });
        if (sourceStats) {
          sourceStats.skipped += 1;
        }
        log('info', {
          event: 'sector_classify_security_skipped',
          securityId: security.id,
          market: security.market,
          symbol: security.symbol,
          source,
          reason,
        });
        // Leave the row byte-identical (including classified_at NULL for never-classified).
        continue;
      }

      const decision = decideAssetType(security, indexes, (src, raw, symbol) =>
        (symbol ? symbolSectorMap.get(`${src}\0${symbol.toUpperCase()}`) : undefined) ??
        mapSector(sectorMap, src, raw),
      );

      // Never downgrade an already-classified row; upgrades / ETF/FUND still apply.
      if (isDowngrade(security, decision)) {
        const inSnapshot = isInStockSnapshot(security, indexes, stockSource);
        const isinHit =
          security.isin != null &&
          indexes.byIsin.get(security.isin.toUpperCase())?.source === stockSource;
        const reason = !inSnapshot
          ? 'not in snapshot'
          : decision.rule === 'rule:3:isin_india' &&
              decision.assetType === 'EQUITY' &&
              !isinHit
            ? 'would downgrade (no ISIN hit)'
            : decision.sector === 'Unclassified' || decision.sector == null
              ? 'would downgrade (unmapped label)'
              : 'would downgrade';
        report.skipped.push({
          id: security.id,
          market: security.market,
          symbol: security.symbol,
          source: stockSource,
          reason,
        });
        sourceStats.skipped += 1;
        log('info', {
          event: 'sector_classify_security_skipped',
          securityId: security.id,
          market: security.market,
          symbol: security.symbol,
          source: stockSource,
          reason,
        });
        continue;
      }

      report.byRule[decision.rule] = (report.byRule[decision.rule] ?? 0) + 1;
      sourceStats.matched += 1;
      sourceStats.byRule[decision.rule] = (sourceStats.byRule[decision.rule] ?? 0) + 1;
      if (decision.rule === 'rule:3:isin_india') {
        sourceStats.indiaIsinMatches += 1;
      }

      if (decision.assetType === 'OTHER') {
        report.otherSecurities.push({
          id: security.id,
          market: security.market,
          symbol: security.symbol,
        });
      }

      const hint = nameTypeSuggestion(security.name);
      if (hint) {
        report.nameSuggestions.push({
          id: security.id,
          market: security.market,
          symbol: security.symbol,
          name: security.name ?? '',
          hint,
        });
        sourceStats.nameSuggestions += 1;
      }

      const wrote = await applySectorClassification(
        client,
        {
          securityId: security.id,
          sector: decision.sector,
          industry: decision.industry,
          country: decision.country,
          assetType: decision.assetType,
          classificationSource: decision.rule,
          skipAssetTypeWrite: decision.rule === 'rule:1:asset_type_override',
          officialName: officialIndiaName(security, indexes),
        },
        options.dryRun,
      );
      if (wrote) {
        report.updated += 1;
      }
    }

    report.bySource = [...bySource.values()];

    if (options.dryRun) {
      await client.query('ROLLBACK');
    } else {
      await client.query('COMMIT');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const message = safeError(err);
    log('error', { event: 'sector_classify_failed', message });
    if (jobId != null) {
      await finishJobRun(pool, jobId, 'failed', report, message);
    }
    client.release();
    printClassifyReport(report);
    return { code: 1, report };
  }
  client.release();

  printClassifyReport(report);
  log('info', {
    event: 'sector_classify_report',
    dryRun: options.dryRun,
    considered: report.considered,
    updated: report.updated,
    skipped: report.skipped.length,
    bySource: report.bySource,
    unmappedLabels: report.unmappedLabels,
  });

  if (jobId != null) {
    await finishJobRun(
      pool,
      jobId,
      report.sourceErrors.length > 0 && report.updated === 0 ? 'partial' : 'succeeded',
      report,
      report.sourceErrors.length > 0 ? report.sourceErrors.join('; ') : null,
    );
  }

  // A stock list that is missing or unreadable leaves that market's securities
  // Unclassified. Fail the run so the job alert fires instead of a silent success.
  const blockedSources = report.bySource.filter(
    (stats) =>
      (STOCK_SOURCES as readonly SectorSource[]).includes(stats.source) &&
      stats.status !== 'ok' &&
      stats.skipped > 0,
  );
  if (!options.dryRun && blockedSources.length > 0) {
    log('error', {
      event: 'sector_classify_blocked',
      sources: blockedSources.map((stats) => stats.source),
      skipped: blockedSources.reduce((sum, stats) => sum + stats.skipped, 0),
      message: 'securities left Unclassified because a sector list is missing',
    });
    return { code: 1, report };
  }

  return { code: 0, report };
}

function printClassifyReport(report: ClassifyReport): void {
  const mode = report.dryRun ? 'dry-run' : 'apply';
  process.stdout.write(`\nsector classify (${mode}, mode=${report.mode})\n`);
  process.stdout.write(
    `  considered=${report.considered} updated=${report.updated} skipped=${report.skipped.length}\n`,
  );
  process.stdout.write(`  byRule=${JSON.stringify(report.byRule)}\n`);
  for (const s of report.bySource) {
    process.stdout.write(
      [
        `  ${s.source}:`,
        `status=${s.status}`,
        `rowsParsed=${s.rowsParsed}`,
        `matched=${s.matched}`,
        `byRule=${JSON.stringify(s.byRule)}`,
        s.indiaIsinMatches > 0 ? `indiaIsin=${s.indiaIsinMatches}` : '',
        `skipped=${s.skipped}`,
        s.skipReason ? `skipReason=${s.skipReason}` : '',
        s.unmappedLabels.length > 0
          ? `unmapped=${s.unmappedLabels.join(',')}`
          : '',
        s.nameSuggestions > 0 ? `suggestions=${s.nameSuggestions}` : '',
      ]
        .filter(Boolean)
        .join(' ') + '\n',
    );
  }
  if (report.skipped.length > 0) {
    process.stdout.write(
      `  skipped securities: ${report.skipped
        .slice(0, 30)
        .map((s) => `${s.market}:${s.symbol}(${s.source}:${s.reason})`)
        .join(', ')}${report.skipped.length > 30 ? '…' : ''}\n`,
    );
  }
  if (report.unmappedLabels.length > 0) {
    process.stdout.write(`  unmapped labels: ${report.unmappedLabels.join(', ')}\n`);
  }
  if (report.otherSecurities.length > 0) {
    process.stdout.write(
      `  OTHER (${report.otherSecurities.length}): ${report.otherSecurities
        .slice(0, 20)
        .map((s) => `${s.market}:${s.symbol}`)
        .join(', ')}${report.otherSecurities.length > 20 ? '…' : ''}\n`,
    );
  }
  if (report.nameSuggestions.length > 0) {
    process.stdout.write(
      `  name suggestions (not written): ${report.nameSuggestions
        .slice(0, 20)
        .map((s) => `${s.market}:${s.symbol}~${s.hint}`)
        .join(', ')}${report.nameSuggestions.length > 20 ? '…' : ''}\n`,
    );
  }
  if (report.sourceErrors.length > 0) {
    process.stdout.write(`  source errors: ${report.sourceErrors.join(' | ')}\n`);
  }
}

function currentDateFallback(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * NSE's own company name for an Indian security ("Federal Bank Ltd."), matched
 * by ISIN, then symbol. Statement imports name shares by their depository
 * description ("AFTER SUB DIVISION ..."), which is no good on screen.
 */
export function officialIndiaName(
  security: { market: string; symbol: string; isin: string | null },
  indexes: SnapshotIndexes,
): string | null {
  if (security.market !== 'IN') {
    return null;
  }
  const byIsin = security.isin ? indexes.byIsin.get(security.isin.toUpperCase()) : undefined;
  const row =
    (byIsin?.source === 'nse' ? byIsin.row : undefined) ??
    indexes.stockBySource.get('nse')?.get(security.symbol.toUpperCase());
  const name = row?.name?.trim();
  return name ? name.slice(0, 255) : null;
}
