/**
 * India CAS import (docs/INDIA_CAS.md). Clerk authorizer on every HTTP route;
 * every query scoped by userId. Off (404) unless CAS_IMPORT_ENABLED === 'true'.
 *
 *   GET    /cas/status                       -> setup, accounts, recent imports
 *   PUT    /cas/identity {pan, dob?, holds?}  -> {saved, panChanged}
 *   DELETE /cas/identity                     -> {deleted}  (all CAS data and holdings)
 *   POST   /cas/cams-password                -> {password} generated, shown once, for the CAMS form
 *   POST   /cas/cams-password {password}     -> {saved} the user's own CAMS / KFintech password
 *   PUT    /cas/accounts/{id} {coveredBy}    -> {account}  'cas' imports it, 'kite' leaves it to Kite
 *   POST   /cas/imports/{id}/dismiss         -> {dismissed} clears a statement that could not be imported from the list
 *   POST   /cas/upload {fileName, dataBase64, password?} -> 202 {importId}
 *   POST   /cas/sync                         -> 202 {started}  read new CAS emails now
 *
 * Parsing runs longer than API Gateway's 29 s, so uploads and syncs invoke
 * this Lambda asynchronously ({casImportId} / {casSyncUserId}). Scheduled
 * events: {casJob: 'sync'} reads every user's Gmail, {casJob: 'nav'} prices
 * mutual funds from AMFI and then fills any missing year of NAV history for
 * the funds held ({casJob: 'navBackfill'} runs only that second part).
 *
 * Never logged or returned: the PAN, DOB, passwords, PDFs, holdings.
 */
import { createHash } from 'node:crypto';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import { rebuildCasHoldings } from '../cas/apply.js';
import { casImportEnabled, syncCasGmail, type CasGmailResult } from '../cas/gmail.js';
import {
  deleteCasData,
  generateCamsPassword,
  isHolds,
  isValidCamsPassword,
  loadIdentity,
  normalizeDob,
  normalizePan,
  saveIdentity,
  setCamsPassword,
} from '../cas/identity.js';
import { applyNavs, fetchNavFile } from '../cas/nav.js';
import { backfillNavHistory, type NavBackfillResult } from '../cas/navBackfill.js';
import { lambdaCasParser, type CasParser } from '../cas/parserClient.js';
import { MAX_CAS_PDF_BYTES, processCasPdf } from '../cas/process.js';
import type { SpendingPool } from '../spending/db.js';
import { loadActiveConnections, loadConnection, type GmailSyncDeps } from '../spending/gmail/sync.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { decryptToken, encryptToken } from '../tokenCrypto.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,PUT,DELETE,OPTIONS');
const MAX_BODY_CHARS = 5_900_000;
/** A statement older than this (by period end) counts as "not arriving". */
const STALE_DAYS = 200;

export type CasDeps = {
  db?: SpendingPool;
  env?: NodeJS.ProcessEnv;
  parser?: CasParser;
  /** Start async work (default: async self-invoke of this Lambda). */
  startAsync?: (payload: { casImportId: string } | { casSyncUserId: string }) => Promise<void>;
  gmail?: GmailSyncDeps;
  now?: () => number;
  /** The NAV history backfill (default: the real one, which downloads from AMFI). */
  navBackfill?: (db: SpendingPool) => Promise<NavBackfillResult>;
};

async function defaultStartAsync(payload: Record<string, string>): Promise<void> {
  const fn = process.env.CAS_FUNCTION_NAME || process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!fn) throw new Error('not on Lambda');
  const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
  await new LambdaClient({}).send(
    new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(payload)) }),
  );
}

function parseLargeBody(event: APIGatewayProxyEvent): Record<string, unknown> | null {
  if (!event.body || event.body.length > MAX_BODY_CHARS) return null;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const isoDate = (v: unknown): string | null => {
  const s = iso(v);
  return s ? s.slice(0, 10) : null;
};

export async function casStatus(db: SpendingPool, userId: string, now = Date.now()) {
  const identity = await db.query(
    `SELECT pan_last4, holds, dob_encrypted IS NOT NULL AS has_dob, cams_password_encrypted IS NOT NULL AS has_cams,
            gmail_backfill_done
       FROM india_identities WHERE user_id = $1`,
    [userId],
  );
  const id = identity.rows[0] as
    | { pan_last4: string; holds: string; has_dob: boolean; has_cams: boolean; gmail_backfill_done: boolean }
    | undefined;
  const gmail = await loadConnection(db, userId);
  const accounts = await db.query(
    `SELECT a.id, a.kind, a.depository, a.broker_name, a.client_id, a.covered_by, a.suggested, a.last_statement_date,
            CASE WHEN a.kind = 'mf_folios'
                 THEN (SELECT count(*)::int FROM mf_folios f WHERE f.user_id = a.user_id AND f.units > 0)
                 ELSE (SELECT count(*)::int FROM cas_positions p
                        WHERE p.user_id = a.user_id AND p.import_id = a.last_import_id
                          AND p.account_key = a.account_key AND p.units > 0)
            END AS holdings
       FROM india_demat_accounts a WHERE a.user_id = $1 ORDER BY a.kind DESC, a.id`,
    [userId],
  );
  const imports = await db.query(
    `SELECT id::text, source, issuer, cas_type, status, error_code, period_from, period_to, received_at, created_at,
            file_name, accounts_count, positions_count
       FROM cas_imports WHERE user_id = $1 AND status <> 'not_mine' AND dismissed_at IS NULL
      ORDER BY created_at DESC LIMIT 20`,
    [userId],
  );
  const counts = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'not_mine')::int AS not_mine,
            count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS running,
            max(period_to) FILTER (WHERE status IN ('imported', 'history')) AS last_period
       FROM cas_imports WHERE user_id = $1`,
    [userId],
  );
  const c = counts.rows[0] as { not_mine: number; running: number; last_period: unknown } | undefined;

  const accountRows = (accounts.rows as Array<Record<string, unknown>>).map((a) => ({
    id: Number(a.id),
    kind: String(a.kind) as 'demat' | 'mf_folios',
    depository: a.depository == null ? null : String(a.depository),
    brokerName: a.broker_name == null ? null : String(a.broker_name),
    accountLast4: a.client_id ? String(a.client_id).slice(-4) : null,
    coveredBy: String(a.covered_by) as 'cas' | 'kite' | 'pending',
    suggested: a.suggested == null ? null : String(a.suggested),
    lastStatementDate: isoDate(a.last_statement_date),
    holdings: Number(a.holdings ?? 0),
  }));
  const importRows = (imports.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    source: String(r.source) as 'gmail' | 'upload',
    issuer: r.issuer == null ? null : String(r.issuer),
    status: String(r.status),
    errorCode: r.error_code == null ? null : String(r.error_code),
    periodFrom: isoDate(r.period_from),
    periodTo: isoDate(r.period_to),
    receivedAt: iso(r.received_at),
    createdAt: iso(r.created_at),
    fileName: r.file_name == null ? null : String(r.file_name),
    accounts: Number(r.accounts_count ?? 0),
    positions: Number(r.positions_count ?? 0),
  }));
  // Accounts whose newest statement did not add up to its printed total.
  const mismatched = (await db.query(
    `SELECT a.id FROM india_demat_accounts a JOIN cas_imports i ON i.id = a.last_import_id
      WHERE a.user_id = $1 AND a.covered_by = 'cas' AND i.total_check -> a.account_key ->> 'ok' = 'false'`,
    [userId],
  )).rows as Array<{ id: number }>;
  const unconfirmed = (await db.query(
    `SELECT scheme AS name, units::float8 AS units, value::float8 AS value, as_of FROM mf_folios
      WHERE user_id = $1 AND unconfirmed AND units > 0 ORDER BY value DESC NULLS LAST, scheme`,
    [userId],
  )).rows as Array<{ name: string | null; units: number; value: number | null; as_of: unknown }>;
  const lastStatementDate = isoDate(c?.last_period);
  const attention: string[] = [];
  if (accountRows.some((a) => a.coveredBy === 'pending')) attention.push('confirm_accounts');
  if (importRows.slice(0, 5).some((r) => r.status === 'wrong_password')) attention.push('wrong_password');
  if (id && gmail && id.gmail_backfill_done && !lastStatementDate) attention.push('no_statements_found');
  if (mismatched.length > 0) attention.push('statement_mismatch');
  if (unconfirmed.length > 0) attention.push('unconfirmed_funds');
  if (lastStatementDate && now - Date.parse(`${lastStatementDate}T00:00:00Z`) > STALE_DAYS * 86_400_000) {
    attention.push('statements_stale');
  }

  return {
    identity: id
      ? { panLast4: id.pan_last4, holds: id.holds, hasDob: id.has_dob, hasCamsPassword: id.has_cams }
      : null,
    gmail: {
      connected: gmail != null,
      needsReconnect: gmail?.syncStatus === 'reconnect',
      backfillDone: id?.gmail_backfill_done === true,
    },
    accounts: accountRows,
    imports: importRows,
    otherInvestorStatements: c?.not_mine ?? 0,
    running: (c?.running ?? 0) > 0,
    lastStatementDate,
    mismatchedAccounts: mismatched.map((m) => Number(m.id)),
    /** Still counted: a newer statement leaves them out, and nothing proves they were sold. */
    unconfirmedFunds: unconfirmed.map((u) => ({ name: u.name, units: u.units, value: u.value, lastSeen: isoDate(u.as_of) })),
    attention,
  };
}

/** Process one queued upload (async invoke). */
export async function processUploadJob(db: SpendingPool, parser: CasParser, importId: string, now = Date.now()): Promise<string> {
  const claimed = await db.query(
    `UPDATE cas_imports SET status = 'running', updated_at = now()
      WHERE id = $1::uuid AND status = 'queued' AND source = 'upload'
      RETURNING user_id, pdf, upload_password_encrypted`,
    [importId],
  );
  const row = claimed.rows[0] as { user_id: string; pdf: Buffer | null; upload_password_encrypted: string | null } | undefined;
  if (!row) return 'skipped';
  const identity = await loadIdentity(db, row.user_id);
  if (!identity || !row.pdf) {
    await db.query(
      `UPDATE cas_imports SET status = 'failed', error_code = 'NO_IDENTITY', pdf = NULL, upload_password_encrypted = NULL, updated_at = now()
        WHERE id = $1::uuid`,
      [importId],
    );
    return 'failed';
  }
  const uploadPassword = row.upload_password_encrypted ? await decryptToken(row.upload_password_encrypted) : null;
  return processCasPdf(db, parser, {
    importId,
    identity,
    pdf: Buffer.from(row.pdf),
    source: 'upload',
    uploadPassword,
    today: new Date(now).toISOString().slice(0, 10),
  });
}

/** Read new CAS emails for one user (async invoke from POST /cas/sync). */
export async function syncUserCas(db: SpendingPool, parser: CasParser, userId: string, gmail: GmailSyncDeps = {}): Promise<CasGmailResult | null> {
  const conn = await loadConnection(db, userId);
  if (!conn || conn.syncStatus === 'reconnect') return null;
  return syncCasGmail(db, conn, { ...gmail, parser, deadline: gmail.deadline ?? Date.now() + 240_000 });
}

/** Daily: every user with a saved identity and an active Gmail connection. */
export async function syncAllCas(db: SpendingPool, parser: CasParser, gmail: GmailSyncDeps = {}) {
  const deadline = gmail.deadline ?? Date.now() + 840_000;
  const withIdentity = new Set(
    ((await db.query(`SELECT user_id FROM india_identities`)).rows as Array<{ user_id: string }>).map((r) => r.user_id),
  );
  const total = { users: 0, imported: 0, notMine: 0, failed: 0, errors: 0 };
  for (const conn of await loadActiveConnections(db)) {
    if (!withIdentity.has(conn.userId)) continue;
    if (Date.now() > deadline - 60_000) break;
    total.users += 1;
    try {
      const r = await syncCasGmail(db, conn, { ...gmail, parser, deadline });
      total.imported += r.imported;
      total.notMine += r.notMine;
      total.failed += r.failed;
    } catch (error) {
      total.errors += 1;
      console.error('cas gmail sync failed', { name: (error as Error)?.name });
    }
  }
  return total;
}

/** Statements that did not import: only these can be cleared from the list. */
const DISMISSABLE = ['wrong_password', 'failed', 'not_cas'] as const;

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export async function handleCas(event: APIGatewayProxyEvent, deps: CasDeps = {}): Promise<APIGatewayProxyResult> {
  if (!casImportEnabled(deps.env ?? process.env)) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const route = `${event.httpMethod} ${event.resource ?? ''}`;
  const startAsync = deps.startAsync ?? defaultStartAsync;
  const now = deps.now ?? Date.now;

  try {
    const db = deps.db ?? getAgentPool();

    if (route === 'GET /cas/status') return json(CORS, 200, await casStatus(db, userId, now()));

    if (route === 'PUT /cas/identity') {
      const body = parseJsonBody(event);
      const pan = normalizePan(body?.pan);
      if (!body || !pan) return json(CORS, 400, errorBody(event, 'INVALID_PAN', 'Enter a PAN like ABCDE1234F'));
      let dob: string | null | undefined;
      if (hasOwn(body, 'dob')) {
        dob = body.dob === null || body.dob === '' ? null : normalizeDob(body.dob, new Date(now()));
        if (dob === null && body.dob) return json(CORS, 400, errorBody(event, 'INVALID_DOB', 'Enter the date of birth as YYYY-MM-DD'));
      }
      if (body.holds !== undefined && !isHolds(body.holds)) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'holds must be mf, demat, both or unknown'));
      }
      const result = await saveIdentity(db, userId, { pan, dob, holds: isHolds(body.holds) ? body.holds : undefined });
      return json(CORS, 200, { saved: true, panChanged: result.panChanged });
    }

    if (route === 'DELETE /cas/identity') {
      await deleteCasData(db, userId);
      return json(CORS, 200, { deleted: true });
    }

    if (route === 'POST /cas/cams-password') {
      if (!(await loadIdentity(db, userId))) {
        return json(CORS, 400, errorBody(event, 'IDENTITY_REQUIRED', 'Save your PAN first'));
      }
      const body = parseJsonBody(event);
      if (body && body.password !== undefined) {
        // The password the user typed on the CAMS / KFintech form themselves.
        const own = typeof body.password === 'string' ? body.password.trim() : '';
        if (!isValidCamsPassword(own)) {
          return json(
            CORS,
            400,
            errorBody(
              event,
              'INVALID_PASSWORD',
              'CAMS passwords are 8-15 letters and digits, start with a letter, and have a capital, a digit and one of @ # $ * _',
            ),
          );
        }
        await setCamsPassword(db, userId, own);
        return json(CORS, 200, { saved: true });
      }
      const password = generateCamsPassword();
      await setCamsPassword(db, userId, password);
      return json(CORS, 200, { password });
    }

    if (route === 'PUT /cas/accounts/{id}') {
      const id = Number(event.pathParameters?.id);
      const coveredBy = parseJsonBody(event)?.coveredBy;
      if (!Number.isInteger(id) || id <= 0 || (coveredBy !== 'cas' && coveredBy !== 'kite')) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', "coveredBy must be 'cas' or 'kite'"));
      }
      const updated = await db.query(
        `UPDATE india_demat_accounts SET covered_by = $3, updated_at = now()
          WHERE id = $1 AND user_id = $2 AND kind = 'demat' RETURNING account_key`,
        [id, userId, coveredBy],
      );
      if (updated.rows.length === 0) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Account not found'));
      const holdings = await rebuildCasHoldings(db, userId);
      return json(CORS, 200, { account: { id, coveredBy }, holdings });
    }

    if (route === 'POST /cas/upload') {
      const body = parseLargeBody(event);
      const data = typeof body?.dataBase64 === 'string' ? body.dataBase64 : '';
      const fileName = typeof body?.fileName === 'string' ? body.fileName.trim().slice(0, 200) : '';
      const password = typeof body?.password === 'string' ? body.password.trim() : '';
      if (!body || !data || password.length > 64) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Choose a PDF statement'));
      }
      const pdf = Buffer.from(data, 'base64');
      if (pdf.length > MAX_CAS_PDF_BYTES) {
        return json(CORS, 413, errorBody(event, 'TOO_LARGE', 'This PDF is larger than 4 MB'));
      }
      if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return json(CORS, 400, errorBody(event, 'NOT_A_PDF', 'This file is not a PDF'));
      }
      if (!(await loadIdentity(db, userId))) {
        return json(CORS, 400, errorBody(event, 'IDENTITY_REQUIRED', 'Save your PAN first'));
      }
      const hash = createHash('sha256').update(pdf).digest('hex');
      const pw = password ? await encryptToken(password) : null;
      const existing = await db.query(
        `SELECT id::text, status FROM cas_imports WHERE user_id = $1 AND file_hash = $2`,
        [userId, hash],
      );
      const prior = existing.rows[0] as { id: string; status: string } | undefined;
      let importId: string;
      if (prior && !['wrong_password', 'failed', 'not_mine'].includes(prior.status)) {
        return json(CORS, 200, { importId: prior.id, duplicate: true });
      }
      if (prior) {
        // Same file again after a wrong password or a failure: try it again.
        await db.query(
          `UPDATE cas_imports SET status = 'queued', error_code = NULL, pdf = $3, upload_password_encrypted = $4,
                  file_name = $5, dismissed_at = NULL, updated_at = now()
            WHERE id = $1::uuid AND user_id = $2`,
          [prior.id, userId, pdf, pw, fileName || null],
        );
        importId = prior.id;
      } else {
        const inserted = await db.query(
          `INSERT INTO cas_imports (user_id, source, file_hash, file_name, status, pdf, upload_password_encrypted)
           VALUES ($1, 'upload', $2, $3, 'queued', $4, $5) RETURNING id::text`,
          [userId, hash, fileName || null, pdf, pw],
        );
        importId = (inserted.rows[0] as { id: string }).id;
      }
      try {
        await startAsync({ casImportId: importId });
      } catch {
        await db.query(
          `UPDATE cas_imports SET status = 'failed', error_code = 'NOT_STARTED', pdf = NULL, upload_password_encrypted = NULL, updated_at = now()
            WHERE id = $1::uuid`,
          [importId],
        );
        throw new Error('could not start cas import');
      }
      return json(CORS, 202, { importId });
    }

    if (route === 'POST /cas/sync') {
      if (!(await loadIdentity(db, userId))) {
        return json(CORS, 400, errorBody(event, 'IDENTITY_REQUIRED', 'Save your PAN first'));
      }
      const conn = await loadConnection(db, userId);
      if (!conn) return json(CORS, 400, errorBody(event, 'GMAIL_NOT_CONNECTED', 'Connect Gmail first, or upload a statement'));
      await startAsync({ casSyncUserId: userId });
      return json(CORS, 202, { started: true });
    }

    if (route === 'POST /cas/imports/{id}/dismiss') {
      // Clears a statement that could not be imported from the list. The row
      // stays, so the same email is not fetched and shown again.
      const id = event.pathParameters?.id ?? '';
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid statement id'));
      }
      const r = await db.query(
        `UPDATE cas_imports SET dismissed_at = now(), pdf = NULL, upload_password_encrypted = NULL, updated_at = now()
          WHERE id = $1::uuid AND user_id = $2 AND status IN (${DISMISSABLE.map((s) => `'${s}'`).join(', ')})
          RETURNING id`,
        [id, userId],
      );
      return r.rows.length > 0
        ? json(CORS, 200, { dismissed: true })
        : json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Statement not found'));
    }

    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Not found'));
  } catch (error) {
    console.error('cas failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

type AsyncEvent = { casImportId?: unknown; casSyncUserId?: unknown; casJob?: unknown };

async function runNavBackfill(db: SpendingPool, deps: CasDeps): Promise<NavBackfillResult | { failed: true }> {
  try {
    const r = await (deps.navBackfill ?? backfillNavHistory)(db);
    console.log('cas nav backfill done', r);
    return r;
  } catch (err) {
    console.error('cas nav backfill failed', { name: err instanceof Error ? err.name : 'unknown' });
    return { failed: true };
  }
}

export async function runCasEvent(event: AsyncEvent, deps: CasDeps = {}): Promise<unknown> {
  if (!casImportEnabled(deps.env ?? process.env)) return { skipped: 'disabled' };
  const db = deps.db ?? getAgentPool();
  const parser = deps.parser ?? lambdaCasParser();
  if (typeof event.casImportId === 'string') {
    return { status: await processUploadJob(db, parser, event.casImportId) };
  }
  if (typeof event.casSyncUserId === 'string') {
    const r = await syncUserCas(db, parser, event.casSyncUserId, deps.gmail);
    return { synced: r != null };
  }
  if (event.casJob === 'sync') {
    const r = await syncAllCas(db, parser, deps.gmail);
    console.log('cas sync done', r);
    return r;
  }
  if (event.casJob === 'nav') {
    const r = await applyNavs(db, await fetchNavFile());
    console.log('cas nav done', r);
    // Today's prices are in. The history backfill is extra: its failure never fails the job.
    return { ...r, backfill: await runNavBackfill(db, deps) };
  }
  if (event.casJob === 'navBackfill') {
    return runNavBackfill(db, deps);
  }
  return { skipped: 'unknown event' };
}

export const handler = (event: APIGatewayProxyEvent | AsyncEvent) =>
  'httpMethod' in event && event.httpMethod
    ? handleCas(event as APIGatewayProxyEvent)
    : runCasEvent(event as AsyncEvent);
