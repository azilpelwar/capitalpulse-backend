/**
 * Gmail bank-alert sync.
 *
 * Every run, per active connection:
 * 1. Get an access token (refresh when expired; encrypted at rest). A revoked
 *    or expired grant marks the connection 'reconnect' and stops there.
 * 2. Incremental: search only the chosen bank senders received since
 *    2 days before the newest email already processed (Trash included), fetch
 *    the ones not seen before, parse, store.
 * 3. Backfill (best effort): the same search over the last 24 months, one
 *    page at a time, resuming from the stored page token on the next run,
 *    until the time budget for this run is used.
 * 4. Reconcile against Plaid and statement rows (reconcile.ts).
 *
 * Pacing: at most ~80 full-message fetches a minute (60 quota units each, so
 * under Gmail's 6,000 units per user per minute).
 *
 * Nothing here logs tokens, email bodies or amounts.
 */
import { resolveCategory } from '../categories.js';
import { loadMerchantOverrides, newAccountId, newTransactionId, toIsoOrNull, type SpendingDb } from '../db.js';
import { reconcileUser } from '../reconcile.js';
import { decryptToken, encryptToken } from '../../tokenCrypto.js';
import {
  createGmailApi,
  GoogleApiError,
  isInvalidGrant,
  refreshAccessToken,
  type FetchLike,
  type GmailApi,
  type OAuthClientConfig,
} from './api.js';
import {
  loadBankCatalog,
  senderAddress,
  type BankCatalog,
  type BankCatalogEntry,
  type BankId,
  type SenderSelection,
} from './banks.js';
import { extractEmail } from './mime.js';
import { loadClientConfig } from './oauth.js';
import { parseAlert, type ParsedAlert } from './parsers.js';

export const BACKFILL_DAYS = 730;
export const INCREMENTAL_OVERLAP_MS = 2 * 86_400_000;
const PAGE_SIZE = 100;
const MAX_INCREMENTAL_PAGES = 5;

export type GmailConnectionRow = {
  id: string;
  userId: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiry: number;
  clientKey: string;
  banks: BankId[];
  extraSenders: string[];
  syncStatus: string | null;
  syncWatermark: number | null;
  backfillStatus: 'pending' | 'running' | 'done' | 'error';
  backfillPageToken: string | null;
  backfillProcessed: number;
};

export type GmailSyncDeps = {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Minimum ms between message fetches (pacing). */
  minMsPerMessage?: number;
  /** Stop starting new backfill pages after this epoch ms. */
  deadline?: number;
  loadClient?: (key: string) => Promise<OAuthClientConfig>;
  /** Test hook: use this API instead of building one from a token. */
  api?: GmailApi;
  /** Gmail banks; loaded from the institutions table when not given. */
  banks?: BankCatalog;
};

export type ConnectionSyncResult = {
  status: 'ok' | 'reconnect' | 'error';
  fetched: number;
  parsed: number;
  unmatched: number;
  backfill: GmailConnectionRow['backfillStatus'];
  duplicatesFlagged: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function toEpoch(value: unknown): number | null {
  const iso = toIsoOrNull(value);
  return iso ? Date.parse(iso) : null;
}

export function mapConnectionRow(r: Record<string, unknown>): GmailConnectionRow {
  // Ids not in the institutions table (removed or disabled) are skipped at sync time.
  const banks = (Array.isArray(r.banks) ? r.banks : []).filter((b): b is string => typeof b === 'string');
  const status = String(r.backfill_status ?? 'pending');
  return {
    id: String(r.id),
    userId: String(r.user_id),
    email: String(r.email_address ?? ''),
    accessToken: String(r.access_token ?? ''),
    refreshToken: String(r.refresh_token ?? ''),
    tokenExpiry: toEpoch(r.token_expiry) ?? 0,
    clientKey: String(r.oauth_client_key ?? 'default'),
    banks,
    extraSenders: Array.isArray(r.extra_senders) ? (r.extra_senders as string[]) : [],
    syncStatus: r.sync_status == null ? null : String(r.sync_status),
    syncWatermark: toEpoch(r.sync_watermark),
    backfillStatus: (['pending', 'running', 'done', 'error'].includes(status) ? status : 'pending') as GmailConnectionRow['backfillStatus'],
    backfillPageToken: r.backfill_page_token == null ? null : String(r.backfill_page_token),
    backfillProcessed: Number(r.backfill_processed ?? 0),
  };
}

const CONNECTION_COLUMNS = `id, user_id, email_address, access_token, refresh_token, token_expiry,
  oauth_client_key, banks, extra_senders, sync_status, sync_watermark,
  backfill_status, backfill_page_token, backfill_processed`;

export async function loadConnection(db: SpendingDb, userId: string): Promise<GmailConnectionRow | null> {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS} FROM gmail_connections WHERE user_id = $1 AND is_active = true`,
    [userId],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ? mapConnectionRow(row) : null;
}

export async function loadActiveConnections(db: SpendingDb): Promise<GmailConnectionRow[]> {
  const result = await db.query(
    `SELECT ${CONNECTION_COLUMNS} FROM gmail_connections
      WHERE is_active = true AND COALESCE(sync_status, 'active') <> 'reconnect'
      ORDER BY user_id`,
  );
  return (result.rows as Array<Record<string, unknown>>).map(mapConnectionRow);
}

/** A usable access token, refreshing (and storing, encrypted) when needed. */
export async function accessTokenFor(
  db: SpendingDb,
  conn: GmailConnectionRow,
  deps: GmailSyncDeps,
): Promise<string> {
  const now = (deps.now ?? Date.now)();
  if (conn.tokenExpiry > now + 60_000 && conn.accessToken) {
    return decryptToken(conn.accessToken);
  }
  const client = await (deps.loadClient ?? loadClientConfig)(conn.clientKey);
  const refreshToken = await decryptToken(conn.refreshToken);
  const tokens = await refreshAccessToken(deps.fetch ?? fetch, client, refreshToken, now);
  await db.query(
    `UPDATE gmail_connections
        SET access_token = $2, token_expiry = to_timestamp($3 / 1000.0),
            refresh_token = COALESCE($4, refresh_token), updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [
      conn.id,
      await encryptToken(tokens.accessToken),
      tokens.expiresAt,
      tokens.refreshToken ? await encryptToken(tokens.refreshToken) : null,
    ],
  );
  return tokens.accessToken;
}

/** Message ids from `ids` this user has already processed. */
async function knownMessageIds(db: SpendingDb, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const result = await db.query(
    `SELECT message_id FROM gmail_messages WHERE user_id = $1 AND message_id = ANY($2::text[])`,
    [userId, ids],
  );
  return new Set((result.rows as Array<{ message_id: string }>).map((r) => String(r.message_id)));
}

function accountKey(bankId: BankId, alert: ParsedAlert): string {
  return `${bankId}:${alert.accountType}:${alert.last4 ?? 'none'}`;
}

/** Find or create the bank_accounts row for a bank + account type + last 4. */
async function gmailAccountId(
  db: SpendingDb,
  userId: string,
  bank: BankCatalogEntry,
  alert: ParsedAlert,
): Promise<string> {
  const key = accountKey(bank.id, alert);
  const existing = await db.query(
    `SELECT id FROM bank_accounts
      WHERE user_id = $1 AND source = 'gmail' AND source_metadata->>'gmailKey' = $2
      LIMIT 1`,
    [userId, key],
  );
  const row = existing.rows[0] as { id: string } | undefined;
  if (row) return String(row.id);
  const id = newAccountId();
  const typeLabel = alert.accountType === 'credit_card' ? 'card' : alert.accountType === 'savings' ? 'savings' : 'chequing';
  await db.query(
    `INSERT INTO bank_accounts
       (id, user_id, bank_name, account_type, account_number_last4, currency,
        source, source_metadata, is_active, last_synced)
     VALUES ($1, $2, $3, $4, $5, $6, 'gmail', $7::jsonb, true, CURRENT_TIMESTAMP)`,
    [
      id,
      userId,
      bank.name,
      alert.accountType,
      alert.last4,
      alert.currency,
      JSON.stringify({
        feature: 'spending',
        gmailKey: key,
        bankId: bank.id,
        accountName: `${bank.name} ${typeLabel}`.slice(0, 100),
      }),
    ],
  );
  return id;
}

async function insertGmailTransaction(
  db: SpendingDb,
  userId: string,
  accountId: string,
  messageId: string,
  alert: ParsedAlert,
  overrides: ReadonlyMap<string, string>,
): Promise<string | null> {
  const spend = alert.kind === 'purchase' || alert.kind === 'refund';
  const decision = spend ? resolveCategory({ merchant: alert.merchant, overrides }) : { category: 'other', source: null };
  const result = await db.query(
    `INSERT INTO bank_transactions
       (id, bank_account_id, user_id, transaction_date, description, amount,
        transaction_type, category, source, external_id, source_email_id, pending,
        merchant_name, category_source, spend_kind, is_duplicate)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, 'gmail', $9, $13, false, $10, $11, $12, false)
     ON CONFLICT (user_id, source, external_id) WHERE external_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      newTransactionId(),
      accountId,
      userId,
      alert.date,
      alert.description.slice(0, 500),
      alert.amount,
      alert.direction,
      decision.category,
      messageId,
      alert.merchant,
      decision.source,
      alert.kind,
      messageId,
    ],
  );
  const row = result.rows[0] as { id: string } | undefined;
  return row ? String(row.id) : null;
}

export type MessageOutcome = 'parsed' | 'ignored' | 'unmatched';

/** Fetch, parse and store one message. */
export async function processMessage(
  db: SpendingDb,
  api: GmailApi,
  conn: Pick<GmailConnectionRow, 'userId' | 'banks' | 'extraSenders'>,
  messageId: string,
  overrides: ReadonlyMap<string, string>,
  catalog: BankCatalog,
): Promise<{ outcome: MessageOutcome; receivedAt: number | null }> {
  const email = extractEmail(await api.getMessage(messageId));
  const sel: SenderSelection = { banks: conn.banks, extraSenders: conn.extraSenders };
  const sender = senderAddress(email.from) ?? '';
  const allowed = catalog.selectedSenders(sel).includes(sender);
  const bank = allowed ? catalog.bankForSender(sender, sel) : null;
  const bankId = bank?.id ?? null;

  const result = allowed
    ? parseAlert(bank?.parserKey ?? null, { subject: email.subject, text: email.text, receivedAt: email.receivedAt })
    : ({ status: 'ignored', parser: 'not_selected' } as const);

  let transactionId: string | null = null;
  if (result.status === 'parsed' && bank) {
    const accountId = await gmailAccountId(db, conn.userId, bank, result.alert);
    transactionId = await insertGmailTransaction(db, conn.userId, accountId, messageId, result.alert, overrides);
  }

  await db.query(
    `INSERT INTO gmail_messages
       (user_id, message_id, bank_id, sender, subject, received_at, status, parser, transaction_id)
     VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), $7, $8, $9)
     ON CONFLICT (user_id, message_id) DO NOTHING`,
    [
      conn.userId,
      messageId,
      bankId,
      sender.slice(0, 254),
      email.subject.slice(0, 300),
      email.receivedAt,
      result.status,
      result.status === 'unmatched' ? null : result.parser,
      transactionId,
    ],
  );
  return { outcome: result.status, receivedAt: email.receivedAt };
}

/**
 * Sync one connection. Throws only on unexpected errors; Google auth
 * failures come back as status 'reconnect'.
 */
export async function syncConnection(
  db: SpendingDb,
  conn: GmailConnectionRow,
  deps: GmailSyncDeps = {},
): Promise<ConnectionSyncResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const pace = deps.minMsPerMessage ?? 750;
  const deadline = deps.deadline ?? now() + 240_000;
  const out: ConnectionSyncResult = {
    status: 'ok',
    fetched: 0,
    parsed: 0,
    unmatched: 0,
    backfill: conn.backfillStatus,
    duplicatesFlagged: 0,
  };
  const sel: SenderSelection = { banks: conn.banks, extraSenders: conn.extraSenders };
  const catalog = deps.banks ?? (await loadBankCatalog(db));

  let api: GmailApi;
  try {
    api = deps.api ?? createGmailApi(deps.fetch ?? fetch, await accessTokenFor(db, conn, deps));
  } catch (error) {
    if (isInvalidGrant(error)) {
      await db.query(
        `UPDATE gmail_connections
            SET sync_status = 'reconnect', last_error_code = 'invalid_grant',
                last_sync = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [conn.id],
      );
      return { ...out, status: 'reconnect' };
    }
    throw error;
  }

  const overrides = await loadMerchantOverrides(db, conn.userId);
  let lastFetch = 0;
  let watermark = conn.syncWatermark;

  const handleIds = async (ids: string[]): Promise<void> => {
    const known = await knownMessageIds(db, conn.userId, ids);
    for (const id of ids) {
      if (known.has(id)) continue;
      const wait = lastFetch + pace - now();
      if (wait > 0) await sleep(wait);
      lastFetch = now();
      const { outcome, receivedAt } = await processMessage(db, api, conn, id, overrides, catalog);
      out.fetched += 1;
      if (outcome === 'parsed') out.parsed += 1;
      if (outcome === 'unmatched') out.unmatched += 1;
      if (receivedAt != null && (watermark == null || receivedAt > watermark)) watermark = receivedAt;
    }
  };

  // 1. Incremental.
  const since = (conn.syncWatermark ?? now()) - INCREMENTAL_OVERLAP_MS;
  const incrementalQuery = catalog.buildSearchQuery(sel, since / 1000);
  if (incrementalQuery) {
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_INCREMENTAL_PAGES; page += 1) {
      const res = await api.listMessages({ q: incrementalQuery, pageToken, maxResults: PAGE_SIZE });
      await handleIds(res.ids);
      pageToken = res.nextPageToken;
      if (!pageToken) break;
    }
  }

  // 2. Backfill, resumable.
  let backfillToken = conn.backfillPageToken;
  let backfillProcessed = conn.backfillProcessed;
  let backfillStatus = conn.backfillStatus;
  if ((backfillStatus === 'pending' || backfillStatus === 'running') && now() < deadline - 30_000) {
    const backfillQuery = catalog.buildSearchQuery(sel, (now() - BACKFILL_DAYS * 86_400_000) / 1000);
    if (!backfillQuery) {
      backfillStatus = 'done';
    } else {
      backfillStatus = 'running';
      while (now() < deadline - 30_000) {
        const res = await api.listMessages({ q: backfillQuery, pageToken: backfillToken, maxResults: PAGE_SIZE });
        const before = out.fetched;
        await handleIds(res.ids);
        backfillProcessed += out.fetched - before;
        backfillToken = res.nextPageToken;
        await db.query(
          `UPDATE gmail_connections
              SET backfill_status = 'running', backfill_page_token = $2, backfill_processed = $3,
                  backfill_started_at = COALESCE(backfill_started_at, CURRENT_TIMESTAMP)
            WHERE id = $1`,
          [conn.id, backfillToken, backfillProcessed],
        );
        if (!backfillToken) {
          backfillStatus = 'done';
          break;
        }
      }
    }
  }
  out.backfill = backfillStatus;

  // 3. Reconcile: recent window normally, the whole backfill range while it runs.
  const windowDays = backfillStatus === 'done' && conn.backfillStatus === 'done' ? 45 : BACKFILL_DAYS + 5;
  const fromDate = new Date(now() - windowDays * 86_400_000).toISOString().slice(0, 10);
  out.duplicatesFlagged = await reconcileUser(db, conn.userId, fromDate);

  await db.query(
    `UPDATE gmail_connections
        SET sync_status = 'active', last_error_code = NULL,
            last_sync = CURRENT_TIMESTAMP, last_success_at = now(),
            sync_watermark = CASE WHEN $2::double precision IS NULL THEN sync_watermark
                                  ELSE to_timestamp($2 / 1000.0) END,
            backfill_status = $3, backfill_page_token = $4, backfill_processed = $5,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [conn.id, watermark ?? (conn.syncWatermark == null ? now() : null), backfillStatus, backfillToken, backfillProcessed],
  );
  return out;
}

export async function recordConnectionError(db: SpendingDb, connId: string, error: unknown): Promise<void> {
  const code = error instanceof GoogleApiError ? error.code : 'SYNC_FAILED';
  await db.query(
    `UPDATE gmail_connections
        SET sync_status = 'error', last_error_code = $2, last_sync = CURRENT_TIMESTAMP,
            backfill_status = CASE WHEN backfill_status = 'running' THEN 'running' ELSE backfill_status END,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [connId, code.slice(0, 50)],
  );
}

/** Sync every active connection. One failing does not stop the rest. */
export async function syncAllGmail(
  db: SpendingDb,
  deps: GmailSyncDeps = {},
): Promise<{ connections: number; failed: number; reconnect: number; parsed: number; unmatched: number }> {
  const conns = await loadActiveConnections(db);
  const banks = deps.banks ?? (await loadBankCatalog(db));
  const total = { connections: conns.length, failed: 0, reconnect: 0, parsed: 0, unmatched: 0 };
  for (const conn of conns) {
    try {
      const r = await syncConnection(db, conn, { ...deps, banks });
      if (r.status === 'reconnect') total.reconnect += 1;
      total.parsed += r.parsed;
      total.unmatched += r.unmatched;
    } catch (error) {
      total.failed += 1;
      console.error('gmail sync failed', {
        connectionId: conn.id,
        errorCode: error instanceof GoogleApiError ? error.code : 'UNKNOWN',
      });
      try {
        await recordConnectionError(db, conn.id, error);
      } catch {
        console.error('gmail sync: could not record error', { connectionId: conn.id });
      }
    }
  }
  return total;
}
