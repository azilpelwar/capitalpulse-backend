import type { DbPool } from '../db.js';
import { log } from '../logger.js';
import { runFetchSources, type FetchSourcesDeps } from './fetch-sources.js';
import { createSectorS3, listLatestSnapshot } from './s3.js';
import { requireSectorBucket } from './sources.js';
import { ETF_SOURCES, STOCK_SOURCES, type SectorSource } from './types.js';

/** Sources with no snapshot in S3 at all (not stale ones: the monthly job refreshes those). */
export async function missingSnapshotSources(
  deps: Pick<FetchSourcesDeps, 's3' | 'env'> = {},
): Promise<SectorSource[]> {
  const bucket = requireSectorBucket(deps.env ?? process.env);
  const s3 = deps.s3 ?? createSectorS3();
  const missing: SectorSource[] = [];
  for (const source of [...STOCK_SOURCES, ...ETF_SOURCES]) {
    if (!(await listLatestSnapshot(s3, bucket, source))) {
      missing.push(source);
    }
  }
  return missing;
}

/**
 * Classify reads sector lists only from S3. When a list has never been
 * downloaded (fresh bucket, or the monthly job has not run yet), fetch the
 * sources once first so classify does not skip every security.
 * Returns the sources that were missing before the fetch.
 */
export async function ensureSectorSnapshots(
  pool: DbPool,
  deps: FetchSourcesDeps = {},
  fetchSources: typeof runFetchSources = runFetchSources,
): Promise<SectorSource[]> {
  const s3 = deps.s3 ?? createSectorS3();
  const missing = await missingSnapshotSources({ ...deps, s3 });
  if (missing.length === 0) {
    return missing;
  }
  log('warn', {
    event: 'sector_snapshots_missing_fetching',
    sources: missing,
    message: 'no sector list in S3 yet; running fetch-sources before classify',
  });
  await fetchSources(pool, { dryRun: false }, { ...deps, s3 });
  return missing;
}
