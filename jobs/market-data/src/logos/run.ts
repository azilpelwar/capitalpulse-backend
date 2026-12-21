import { createHash } from 'node:crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DateTime } from 'luxon';
import type { DbPool, Queryable } from '../db.js';
import { finishJobRun, insertJobRun } from '../job-run.js';
import { log, safeError } from '../logger.js';
import type { Market } from '../types.js';
import { createLogoDevClient, type LogoDevClient } from './logo-dev.js';
import { logoLookups, type LogoLookup } from './lookup.js';

export const LOGO_JOB_NAME = 'security_logos';
export const LOGO_SOURCE = 'logo.dev';
/** Securities handled per run. The daily schedule picks up the rest. */
export const DEFAULT_LOGO_RUN_LIMIT = 40;
/**
 * Logo.dev lookups per calendar month, 404s included. The free Community plan
 * grants $5 of API credit (about 250 logo lookups at $0.02); 200 leaves room
 * for manual runs.
 */
export const DEFAULT_LOGO_MONTHLY_BUDGET = 200;
export const RETRY_NOT_FOUND_DAYS = 60;
export const REFRESH_FOUND_DAYS = 180;

export interface LogoOptions {
  dryRun: boolean;
  limit?: number;
}

export type LogoPut = (input: { key: string; body: Buffer; contentType: string }) => Promise<void>;

export interface LogoDeps {
  client?: LogoDevClient;
  put?: LogoPut;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface LogoStats {
  candidates: number;
  apiCalls: number;
  found: number;
  unchanged: number;
  notFound: number;
  pending: number;
  failed: number;
  budgetRemaining: number;
  stoppedReason: string | null;
}

interface InstitutionRow {
  id: string;
  domain: string;
  logo_url: string | null;
  logo_etag: string | null;
}

/** One thing that needs a logo: a security, or a bank/broker on Add connection. */
interface LogoTarget {
  /** Log label and S3 key prefix, e.g. 42 or inst-rbc. */
  ref: string;
  lookups: LogoLookup[];
  logo_url: string | null;
  logo_etag: string | null;
  table: 'securities' | 'institutions' | 'mf_amcs';
  id: number | string;
}

interface CandidateRow {
  id: number;
  market: Market;
  symbol: string;
  exchange: string | null;
  isin: string | null;
  name: string | null;
  logo_url: string | null;
  logo_etag: string | null;
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function s3Put(bucket: string, s3 = new S3Client({})): LogoPut {
  return async ({ key, body, contentType }) => {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        // Keys carry a content hash, so a changed logo gets a new URL.
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  };
}

export async function logoCallsThisMonth(pool: Queryable, runDate: string): Promise<number> {
  const result = await pool.query<{ calls: string }>(
    `SELECT COALESCE(SUM(COALESCE((stats->>'apiCalls')::int, 0)), 0)::text AS calls
     FROM job_runs
     WHERE job_name = $1
       AND run_date >= date_trunc('month', $2::date)::date`,
    [LOGO_JOB_NAME, runDate],
  );
  return Number(result.rows[0]?.calls ?? 0);
}

export async function selectLogoCandidates(pool: Queryable, limit: number): Promise<CandidateRow[]> {
  const result = await pool.query<CandidateRow>(
    `SELECT s.id, s.market, s.symbol, s.exchange, s.isin, s.name, s.logo_url, s.logo_etag
     FROM securities s
     WHERE s.is_active
       AND COALESCE(s.logo_source, '') <> 'manual'
       AND (
         s.logo_checked_at IS NULL
         OR (s.logo_url IS NULL AND s.logo_checked_at < now() - make_interval(days => $2))
         OR (s.logo_url IS NOT NULL AND s.logo_checked_at < now() - make_interval(days => $3))
       )
     ORDER BY
       EXISTS (SELECT 1 FROM holdings h WHERE h.security_id = s.id AND h.shares > 0) DESC,
       s.logo_checked_at ASC NULLS FIRST,
       s.id
     LIMIT $1`,
    [limit, RETRY_NOT_FOUND_DAYS, REFRESH_FOUND_DAYS],
  );
  return result.rows;
}

/**
 * Banks, cards and brokers on Add connection (migration 016). Looked up by
 * their website domain; only rows with a domain, never manual ones.
 */
export async function selectInstitutionCandidates(pool: Queryable, limit: number): Promise<InstitutionRow[]> {
  const result = await pool.query<InstitutionRow>(
    `SELECT i.id, i.domain, i.logo_url, i.logo_etag
     FROM institutions i
     WHERE i.enabled
       AND i.domain IS NOT NULL AND i.domain <> ''
       AND COALESCE(i.logo_source, '') <> 'manual'
       AND (
         i.logo_checked_at IS NULL
         OR (i.logo_url IS NULL AND i.logo_checked_at < now() - make_interval(days => $2))
         OR (i.logo_url IS NOT NULL AND i.logo_checked_at < now() - make_interval(days => $3))
       )
     ORDER BY i.logo_checked_at ASC NULLS FIRST, i.sort_order, i.id
     LIMIT $1`,
    [limit, RETRY_NOT_FOUND_DAYS, REFRESH_FOUND_DAYS],
  );
  return result.rows;
}

interface AmcRow {
  id: string;
  name: string;
  domain: string | null;
  logo_url: string | null;
  logo_etag: string | null;
}

/**
 * Indian mutual fund houses (migration 018). A fund has no ticker, so it shows
 * its AMC's logo. The AMFI NAV job adds every house it sees, so any new AMC is
 * picked up here: by domain when one is known, else by its AMFI name.
 */
export async function selectAmcCandidates(pool: Queryable, limit: number): Promise<AmcRow[]> {
  const result = await pool.query<AmcRow>(
    `SELECT a.id, a.name, a.domain, a.logo_url, a.logo_etag
     FROM mf_amcs a
     WHERE COALESCE(a.logo_source, '') <> 'manual'
       AND (
         a.logo_checked_at IS NULL
         OR (a.logo_url IS NULL AND a.logo_checked_at < now() - make_interval(days => $2))
         OR (a.logo_url IS NOT NULL AND a.logo_checked_at < now() - make_interval(days => $3))
       )
     ORDER BY
       EXISTS (
         SELECT 1
         FROM holdings h
         LEFT JOIN mf_schemes ms ON ms.isin = h.isin
         WHERE h.product = 'MF' AND h.shares > 0
           AND (lower(ms.amc) = lower(a.name)
                OR (a.name_pattern IS NOT NULL AND h.company_name ~* a.name_pattern))
       ) DESC,
       a.logo_checked_at ASC NULLS FIRST, a.sort_order, a.id
     LIMIT $1`,
    [limit, RETRY_NOT_FOUND_DAYS, REFRESH_FOUND_DAYS],
  );
  return result.rows;
}

/** Domain first when known (exact brand), then the fund house's name. */
export function amcLookups(amc: { name: string; domain: string | null }): LogoLookup[] {
  const out: LogoLookup[] = [];
  const domain = amc.domain?.trim().toLowerCase();
  if (domain) {
    out.push({ param: 'domain', value: domain });
  }
  const name = amc.name.trim();
  if (name) {
    out.push({ param: 'name', value: name });
  }
  return out;
}

/** `ref` is a security id (42), an institution ref (inst-rbc) or an AMC ref (amc-hdfc). */
export function logoKey(ref: number | string, body: Buffer, contentType: string): string {
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 12);
  return `logos/${ref}-${hash}.${EXT_BY_TYPE[contentType] ?? 'png'}`;
}

async function saveLogo(pool: Queryable, target: LogoTarget, url: string, etag: string | null): Promise<void> {
  // Table name comes from our own union type, never from input.
  await pool.query(
    `UPDATE ${target.table}
     SET logo_url = $2, logo_source = $3, logo_etag = $4, logo_checked_at = now(), updated_at = now()
     WHERE id = $1`,
    [target.id, url, LOGO_SOURCE, etag],
  );
}

async function touchLogo(pool: Queryable, target: LogoTarget): Promise<void> {
  await pool.query(`UPDATE ${target.table} SET logo_checked_at = now() WHERE id = $1`, [target.id]);
}

/**
 * Find a logo for each institution and security that has none (or a stale
 * one), copy it to our public bucket, and store its URL on logo_url.
 *
 * Logo.dev terms allow self-hosting only from the REST API's signed download
 * URL (not the img.logo.dev CDN), which is what this does.
 */
export async function runSecurityLogos(
  pool: DbPool,
  options: LogoOptions,
  deps: LogoDeps = {},
): Promise<{ code: number; stats: LogoStats }> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const runDate = DateTime.fromJSDate(now, { zone: 'America/Toronto' }).toISODate() ?? '';
  const stats: LogoStats = {
    candidates: 0,
    apiCalls: 0,
    found: 0,
    unchanged: 0,
    notFound: 0,
    pending: 0,
    failed: 0,
    budgetRemaining: 0,
    stoppedReason: null,
  };

  const secretKey = env.LOGO_DEV_SECRET_KEY?.trim() ?? '';
  const bucket = env.LOGO_BUCKET?.trim() ?? '';
  const baseUrl = (env.LOGO_PUBLIC_BASE_URL?.trim() ?? '').replace(/\/+$/, '');
  const missing = [
    !secretKey && 'LOGO_DEV_SECRET_KEY',
    !bucket && !deps.put && 'LOGO_BUCKET',
    !baseUrl && 'LOGO_PUBLIC_BASE_URL',
  ].filter(Boolean);
  if (missing.length > 0) {
    log('error', { event: 'logos_config', message: `missing env: ${missing.join(', ')}` });
    return { code: 1, stats };
  }
  if (!baseUrl.startsWith('https://')) {
    log('error', { event: 'logos_config', message: 'LOGO_PUBLIC_BASE_URL must start with https://' });
    return { code: 1, stats };
  }

  const client = deps.client ?? createLogoDevClient(secretKey);
  const put = deps.put ?? s3Put(bucket);
  const limit = options.limit ?? positiveInt(env.LOGO_RUN_LIMIT, DEFAULT_LOGO_RUN_LIMIT);
  const budget = positiveInt(env.LOGO_MONTHLY_CALL_BUDGET, DEFAULT_LOGO_MONTHLY_BUDGET);

  const jobId = options.dryRun ? null : await insertJobRun(pool, LOGO_JOB_NAME, runDate);
  let remaining = budget - (await logoCallsThisMonth(pool, runDate));
  let fatal: string | null = null;

  try {
    // Institutions first: a few dozen rows, shared by every user, checked once
    // and then every REFRESH_FOUND_DAYS. Securities take the rest of the run.
    const institutions = remaining > 0 ? await selectInstitutionCandidates(pool, limit) : [];
    const amcs =
      remaining > 0 && institutions.length < limit ? await selectAmcCandidates(pool, limit - institutions.length) : [];
    const used = institutions.length + amcs.length;
    const securities = remaining > 0 && used < limit ? await selectLogoCandidates(pool, limit - used) : [];
    const candidates: LogoTarget[] = [
      ...institutions.map((i) => ({
        ref: `inst-${i.id}`,
        lookups: [{ param: 'domain' as const, value: i.domain.trim().toLowerCase() }],
        logo_url: i.logo_url,
        logo_etag: i.logo_etag,
        table: 'institutions' as const,
        id: i.id,
      })),
      ...amcs.map((a) => ({
        ref: `amc-${a.id}`,
        lookups: amcLookups(a),
        logo_url: a.logo_url,
        logo_etag: a.logo_etag,
        table: 'mf_amcs' as const,
        id: a.id,
      })),
      ...securities.map((s) => ({
        ref: String(s.id),
        lookups: logoLookups(s),
        logo_url: s.logo_url,
        logo_etag: s.logo_etag,
        table: 'securities' as const,
        id: s.id,
      })),
    ];
    stats.candidates = candidates.length;
    if (remaining <= 0) {
      stats.stoppedReason = 'monthly budget used';
    }

    for (const security of candidates) {
      if (stats.stoppedReason) {
        break;
      }
      let outcome: 'found' | 'unchanged' | 'not_found' | 'pending' | 'failed' = 'not_found';
      for (const lookup of security.lookups) {
        if (remaining <= 0) {
          stats.stoppedReason = 'monthly budget used';
          outcome = 'pending';
          break;
        }
        if (options.dryRun) {
          log('info', { event: 'logo_dry_run', ref: security.ref, [lookup.param]: lookup.value });
          outcome = 'pending';
          break;
        }

        let result;
        try {
          result = await client.lookup(lookup);
        } catch (err) {
          log('warn', { event: 'logo_lookup_error', ref: security.ref, message: safeError(err) });
          outcome = 'failed';
          break;
        }
        if (result.kind !== 'pending') {
          stats.apiCalls += 1;
          remaining -= 1;
        }
        if (result.kind === 'stop') {
          stats.stoppedReason = `logo.dev ${result.status} ${result.code}`;
          if (result.status === 401 || result.status === 403) {
            fatal = stats.stoppedReason;
          }
          outcome = 'pending';
          break;
        }
        if (result.kind === 'pending') {
          outcome = 'pending';
          break;
        }
        if (result.kind === 'not_found') {
          continue;
        }

        if (security.logo_url && result.etag && result.etag === security.logo_etag) {
          outcome = 'unchanged';
          break;
        }
        try {
          const image = await client.download(result.downloadUrl);
          const key = logoKey(security.ref, image.body, image.contentType);
          await put({ key, body: image.body, contentType: image.contentType });
          await saveLogo(pool, security, `${baseUrl}/${key}`, result.etag || null);
          outcome = 'found';
        } catch (err) {
          log('warn', { event: 'logo_store_error', ref: security.ref, message: safeError(err) });
          outcome = 'failed';
        }
        break;
      }

      switch (outcome) {
        case 'found':
          stats.found += 1;
          break;
        case 'unchanged':
          stats.unchanged += 1;
          await touchLogo(pool, security);
          break;
        case 'not_found':
          stats.notFound += 1;
          // Keep an existing logo if a refresh lookup misses; just push the next check out.
          await touchLogo(pool, security);
          break;
        case 'pending':
          stats.pending += 1;
          break;
        case 'failed':
          stats.failed += 1;
          break;
      }
    }
  } catch (err) {
    fatal = safeError(err);
    log('error', { event: 'logos_failed', message: fatal });
  }

  stats.budgetRemaining = Math.max(0, remaining);
  const status = fatal ? 'failed' : stats.failed > 0 || stats.stoppedReason ? 'partial' : 'succeeded';
  if (jobId != null) {
    await finishJobRun(pool, jobId, status, stats, fatal);
  }
  log('info', { event: 'logos_done', status, ...stats });
  // A spent budget or a missing logo is not a job failure.
  return { code: fatal ? 1 : 0, stats };
}
