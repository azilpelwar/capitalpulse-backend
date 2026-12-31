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
import { loadCategoryContext, newAccountId, type CategoryContext, newTransactionId, toIsoOrNull, type SpendingDb } from '../db.js';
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
  parseBankSenders,
  senderAddress,
  type BankCatalog,
  type BankCatalogEntry,
  type BankId,
  type SenderSelection,
} from './banks.js';
import { HELD_PARSER, messageTrust, type Trust } from './trust.js';
import { extractEmail } from './mime.js';
import { loadClientConfig } from './oauth.js';
import { homeCurrency, LAST_RESORT_CURRENCY } from '../money.js';
import { applyTemplate, parseGeneric, TEMPLATE_KINDS, type FieldPick, type ParseTemplate } from './generic.js';
import { PARSE_REVISION, parseAlert, subjectKey, type ParsedAlert, type ParseResult } from './parsers.js';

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
  /** Senders the user confirmed per bank (migration 027). */
  bankSenders: Record<string, string[]>;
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
  /** Review-list emails fetched again with newer parsers. */
  reparsed?: number;
  /** Already-counted emails moved back to review (Spam or unverified sender). */
  heldForReview?: number;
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
    bankSenders: parseBankSenders(r.bank_senders),
    syncStatus: r.sync_status == null ? null : String(r.sync_status),
    syncWatermark: toEpoch(r.sync_watermark),
    backfillStatus: (['pending', 'running', 'done', 'error'].includes(status) ? status : 'pending') as GmailConnectionRow['backfillStatus'],
    backfillPageToken: r.backfill_page_token == null ? null : String(r.backfill_page_token),
    backfillProcessed: Number(r.backfill_processed ?? 0),
  };
}

const CONNECTION_COLUMNS = `id, user_id, email_address, access_token, refresh_token, token_expiry,
  oauth_client_key, banks, extra_senders, bank_senders, sync_status, sync_watermark,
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
  categories: CategoryContext,
): Promise<string | null> {
  const spend = alert.kind === 'purchase' || alert.kind === 'refund';
  const decision = spend ? resolveCategory({ merchant: alert.merchant, ...categories }) : { category: 'other', source: null };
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

/** A user's "ignore emails like this" rules, as `sender\nsubjectKey`. */
export type ReviewRules = ReadonlySet<string>;

export function reviewRuleKey(sender: string, subject: string): string {
  return `${sender.trim().toLowerCase()}\n${subjectKey(subject)}`;
}

export async function loadReviewRules(db: SpendingDb, userId: string): Promise<Set<string>> {
  const result = await db.query(
    `SELECT sender, subject_key FROM gmail_review_rules WHERE user_id = $1 AND action = 'ignore'`,
    [userId],
  );
  return new Set(
    (result.rows as Array<{ sender: string; subject_key: string }>).map(
      (r) => `${String(r.sender).toLowerCase()}\n${String(r.subject_key)}`,
    ),
  );
}

/** Saved field mappings, by `sender\nsubjectKey` (same key as review rules). */
export type TemplateMap = ReadonlyMap<string, ParseTemplate>;

function toPick(v: unknown): FieldPick | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.context !== 'string' || typeof o.nth !== 'number' || typeof o.index !== 'number') return null;
  return { context: o.context.slice(0, 100), nth: o.nth, index: o.index };
}

/** Stored JSON -> template, or null when it is not one we wrote. */
export function toTemplate(v: unknown): ParseTemplate | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const amount = toPick(o.amount);
  const direction = o.direction === 'debit' || o.direction === 'credit' ? o.direction : null;
  const accountType =
    o.accountType === 'credit_card' || o.accountType === 'checking' || o.accountType === 'savings' ? o.accountType : null;
  if (!amount || !direction || !accountType) return null;
  const kind = TEMPLATE_KINDS[direction].find((k) => k === o.kind);
  if (!kind) return null;
  return { amount, date: toPick(o.date), card: toPick(o.card), merchant: toPick(o.merchant), direction, accountType, kind };
}

export async function loadParseTemplates(db: SpendingDb, userId: string): Promise<Map<string, ParseTemplate>> {
  const result = await db.query(
    `SELECT sender, subject_key, template FROM gmail_parse_templates WHERE user_id = $1`,
    [userId],
  );
  const out = new Map<string, ParseTemplate>();
  for (const r of result.rows as Array<{ sender: string; subject_key: string; template: unknown }>) {
    const t = toTemplate(r.template);
    if (t) out.set(`${String(r.sender).toLowerCase()}\n${String(r.subject_key)}`, t);
  }
  return out;
}

/**
 * After the bank's own parser: the user's saved mapping for this sender and
 * subject pattern, then the strict generic read. Ignore phrases and rules have
 * already had their say (they only apply to unmatched mail).
 */
export function readWithFallbacks(
  first: ParseResult,
  input: { subject: string; text: string; receivedAt: number | null },
  sender: string,
  defaultCurrency: string,
  templates: TemplateMap,
): ParseResult {
  if (first.status !== 'unmatched') return first;
  const template = templates.get(reviewRuleKey(sender, input.subject));
  if (template) {
    const alert = applyTemplate(template, input, defaultCurrency);
    if (alert) return { status: 'parsed', parser: 'user_map', alert };
  }
  return parseGeneric(input, defaultCurrency);
}

/** A stand-in bank for a sender the user added by hand (no institutions row). */
function senderBank(sender: string, currency: string): BankCatalogEntry {
  const domain = sender.split('@')[1] ?? 'email';
  return {
    id: `x-${domain}`.slice(0, 40),
    name: domain.slice(0, 100),
    country: '',
    currency,
    senders: [sender],
    parserKey: null,
    parser: false,
  };
}

/**
 * Apply the bank's ignore phrases and the user's rules to emails already in
 * the review list (no Gmail fetch: sender and subject are stored). Returns
 * how many left the list.
 */
export async function applyReviewRules(
  db: SpendingDb,
  userId: string,
  catalog: BankCatalog,
  rules?: ReviewRules,
): Promise<number> {
  const userRules = rules ?? (await loadReviewRules(db, userId));
  const result = await db.query(
    `SELECT message_id, bank_id, sender, subject FROM gmail_messages
      WHERE user_id = $1 AND status = 'unmatched'
      LIMIT 5000`,
    [userId],
  );
  const byParser = new Map<string, string[]>();
  for (const r of result.rows as Array<Record<string, unknown>>) {
    const subject = String(r.subject ?? '');
    const sender = String(r.sender ?? '');
    const bank = r.bank_id == null ? null : catalog.get(String(r.bank_id));
    let parser: string | null = null;
    if (userRules.has(reviewRuleKey(sender, subject))) parser = 'user_rule';
    else if (bank && parseAlert(null, { subject, text: '', receivedAt: null }, bank.ignoreSubjects ?? []).status === 'ignored') {
      parser = 'bank_rule';
    }
    if (!parser) continue;
    const ids = byParser.get(parser) ?? [];
    ids.push(String(r.message_id));
    byParser.set(parser, ids);
  }
  let moved = 0;
  for (const [parser, ids] of byParser) {
    const upd = await db.query(
      `UPDATE gmail_messages SET status = 'ignored', parser = $3, updated_at = now()
        WHERE user_id = $1 AND message_id = ANY($2::text[]) AND status = 'unmatched'
        RETURNING message_id`,
      [userId, ids, parser],
    );
    moved += upd.rows.length;
  }
  return moved;
}

/** Fetch, parse and store one message. */
export async function processMessage(
  db: SpendingDb,
  api: GmailApi,
  conn: Pick<GmailConnectionRow, 'userId' | 'banks' | 'extraSenders' | 'bankSenders'>,
  messageId: string,
  categories: CategoryContext,
  catalog: BankCatalog,
  rules: ReviewRules = new Set(),
  templates: TemplateMap = new Map(),
  /** The user confirmed this email in review: count it even if it came from Spam or an unverified sender. */
  opts: { confirmed?: boolean } = {},
): Promise<{ outcome: MessageOutcome; receivedAt: number | null }> {
  const raw = await api.getMessage(messageId);
  const email = extractEmail(raw);
  const sel: SenderSelection = { banks: conn.banks, extraSenders: conn.extraSenders, bankSenders: conn.bankSenders };
  const sender = senderAddress(email.from) ?? '';
  const allowed = catalog.selectedSenders(sel).includes(sender);
  const bank = allowed ? catalog.bankForSender(sender, sel) : null;
  const bankId = bank?.id ?? null;

  let result = allowed
    ? parseAlert(
        bank?.parserKey ?? null,
        { subject: email.subject, text: email.text, receivedAt: email.receivedAt },
        bank?.ignoreSubjects ?? [],
      )
    : ({ status: 'ignored', parser: 'not_selected' } as const);
  if (result.status === 'unmatched' && rules.has(reviewRuleKey(sender, email.subject))) {
    result = { status: 'ignored', parser: 'user_rule' };
  }
  const currency = bank?.currency ?? (allowed ? await homeCurrency(db, conn.userId) : LAST_RESORT_CURRENCY);
  if (allowed) {
    result = readWithFallbacks(
      result,
      { subject: email.subject, text: email.text, receivedAt: email.receivedAt },
      sender,
      currency,
      templates,
    );
  }

  // Spam or a sender Gmail couldn't verify: never counted until the user confirms it in review.
  const trust: Trust = opts.confirmed ? 'ok' : messageTrust(raw, sender);
  let heldParser: string | null = null;
  if (allowed && trust !== 'ok' && result.status !== 'ignored') {
    heldParser = HELD_PARSER[trust];
    result = { status: 'unmatched' };
  }

  let transactionId: string | null = null;
  if (result.status === 'parsed' && allowed) {
    const accountId = await gmailAccountId(db, conn.userId, bank ?? senderBank(sender, currency), result.alert);
    transactionId = await insertGmailTransaction(db, conn.userId, accountId, messageId, result.alert, categories);
  }

  await db.query(
    `INSERT INTO gmail_messages
       (user_id, message_id, bank_id, sender, subject, received_at, status, parser, transaction_id, parse_revision, trust)
     VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), $7, $8, $9, $10, $11)
     ON CONFLICT (user_id, message_id) DO UPDATE
       SET bank_id = EXCLUDED.bank_id, status = EXCLUDED.status, parser = EXCLUDED.parser,
           transaction_id = EXCLUDED.transaction_id, parse_revision = EXCLUDED.parse_revision,
           trust = EXCLUDED.trust, updated_at = now()
       -- Only a re-read of an email still in the review list; dismissed and
       -- parsed rows are never overwritten.
       WHERE gmail_messages.status = 'unmatched'`,
    [
      conn.userId,
      messageId,
      bankId,
      sender.slice(0, 254),
      email.subject.slice(0, 300),
      email.receivedAt,
      result.status,
      result.status === 'unmatched' ? heldParser : result.parser,
      transactionId,
      PARSE_REVISION,
      trust,
    ],
  );
  return { outcome: result.status, receivedAt: email.receivedAt };
}

export type DriftRow = {
  bankId: string | null;
  sender: string;
  parsedRecent: number;
  unmatchedRecent: number;
  parsedBefore: number;
  lastParsedAt: string | null;
};

export const DRIFT_DAYS = 14;

/**
 * Pure: senders whose emails used to be read and lately mostly aren't. A bank
 * changing its alert layout shows up here instead of going missing silently.
 */
export function findDrift(rows: readonly DriftRow[]): DriftRow[] {
  return rows.filter((r) => r.parsedBefore > 0 && r.unmatchedRecent >= 2 && r.unmatchedRecent > r.parsedRecent);
}

export async function loadDrift(db: SpendingDb, userId: string): Promise<DriftRow[]> {
  const result = await db.query(
    `SELECT bank_id, sender,
            COUNT(*) FILTER (WHERE status = 'parsed' AND received_at >= now() - interval '${DRIFT_DAYS} days')::int AS parsed_recent,
            COUNT(*) FILTER (WHERE status = 'unmatched' AND COALESCE(parser, '') NOT LIKE 'held\\_%' AND received_at >= now() - interval '${DRIFT_DAYS} days')::int AS unmatched_recent,
            COUNT(*) FILTER (WHERE status = 'parsed' AND received_at < now() - interval '${DRIFT_DAYS} days')::int AS parsed_before,
            MAX(received_at) FILTER (WHERE status = 'parsed') AS last_parsed
       FROM gmail_messages
      WHERE user_id = $1 AND received_at >= now() - interval '180 days'
      GROUP BY bank_id, sender`,
    [userId],
  );
  return findDrift(
    (result.rows as Array<Record<string, unknown>>).map((r) => ({
      bankId: r.bank_id == null ? null : String(r.bank_id),
      sender: String(r.sender),
      parsedRecent: Number(r.parsed_recent ?? 0),
      unmatchedRecent: Number(r.unmatched_recent ?? 0),
      parsedBefore: Number(r.parsed_before ?? 0),
      lastParsedAt: toIsoOrNull(r.last_parsed),
    })),
  );
}

const REPARSE_BATCH = 200;

/**
 * Fetch and parse again the review-list emails an older parser revision left
 * unmatched (newest first, until the time budget runs out). An email deleted
 * from Gmail since is stamped with the current revision and left as it is.
 */
export async function reparseReview(
  db: SpendingDb,
  api: GmailApi,
  conn: Pick<GmailConnectionRow, 'userId' | 'banks' | 'extraSenders' | 'bankSenders'>,
  categories: CategoryContext,
  catalog: BankCatalog,
  rules: ReviewRules,
  timing: { now: () => number; sleep: (ms: number) => Promise<void>; pace: number; deadline: number },
  templates: TemplateMap = new Map(),
  /** Only these review emails (a group just mapped); default: every stale one. */
  onlyIds?: readonly string[],
  /** The user confirmed these emails: count them even from Spam or an unverified sender. */
  confirmed = false,
): Promise<number> {
  const stale = onlyIds
    ? await db.query(
        `SELECT message_id FROM gmail_messages
          WHERE user_id = $1 AND status = 'unmatched' AND message_id = ANY($2::text[])
          ORDER BY received_at DESC NULLS LAST
          LIMIT ${REPARSE_BATCH}`,
        [conn.userId, [...onlyIds]],
      )
    : await db.query(
        `SELECT message_id FROM gmail_messages
          WHERE user_id = $1 AND status = 'unmatched' AND parse_revision < $2
          ORDER BY received_at DESC NULLS LAST
          LIMIT ${REPARSE_BATCH}`,
        [conn.userId, PARSE_REVISION],
      );
  let done = 0;
  let lastFetch = 0;
  for (const row of stale.rows as Array<{ message_id: string }>) {
    if (timing.now() >= timing.deadline) break;
    const wait = lastFetch + timing.pace - timing.now();
    if (wait > 0) await timing.sleep(wait);
    lastFetch = timing.now();
    const id = String(row.message_id);
    try {
      await processMessage(db, api, conn, id, categories, catalog, rules, templates, { confirmed });
    } catch (error) {
      if (!(error instanceof GoogleApiError && error.status === 404)) throw error;
      await db.query(
        `UPDATE gmail_messages SET parse_revision = $3, updated_at = now()
          WHERE user_id = $1 AND message_id = $2`,
        [conn.userId, id, PARSE_REVISION],
      );
    }
    done += 1;
  }
  return done;
}

export const VERIFY_BATCH = 40;

/**
 * Emails counted before the Spam / sender check existed (trust IS NULL): look
 * at Gmail's labels and Authentication-Results (headers only) and move any
 * that came from Spam or an unverified sender back to review, removing their
 * transaction until the user confirms them. Returns how many were moved.
 */
export async function verifyCountedEmails(
  db: SpendingDb,
  api: GmailApi,
  userId: string,
  timing: { now: () => number; sleep: (ms: number) => Promise<void>; pace: number; deadline: number },
): Promise<number> {
  const rows = await db.query(
    `SELECT message_id, sender, transaction_id FROM gmail_messages
      WHERE user_id = $1 AND status = 'parsed' AND trust IS NULL
      ORDER BY received_at DESC NULLS LAST
      LIMIT ${VERIFY_BATCH}`,
    [userId],
  );
  let moved = 0;
  let lastFetch = 0;
  for (const r of rows.rows as Array<{ message_id: string; sender: string; transaction_id: string | null }>) {
    if (timing.now() >= timing.deadline) break;
    const wait = lastFetch + timing.pace - timing.now();
    if (wait > 0) await timing.sleep(wait);
    lastFetch = timing.now();
    let trust: Trust | 'unchecked';
    try {
      trust = messageTrust(await api.getMetadata(String(r.message_id)), String(r.sender));
    } catch (error) {
      if (!(error instanceof GoogleApiError && error.status === 404)) throw error;
      trust = 'unchecked'; // Email gone from Gmail: leave the transaction as it was.
    }
    if (trust === 'ok' || trust === 'unchecked') {
      await db.query(`UPDATE gmail_messages SET trust = $3 WHERE user_id = $1 AND message_id = $2`, [userId, r.message_id, trust]);
      continue;
    }
    if (r.transaction_id) {
      await db.query(`DELETE FROM bank_transactions WHERE user_id = $1 AND id = $2 AND source = 'gmail'`, [userId, r.transaction_id]);
    }
    await db.query(
      `UPDATE gmail_messages
          SET status = 'unmatched', parser = $3, transaction_id = NULL, trust = $4, updated_at = now()
        WHERE user_id = $1 AND message_id = $2`,
      [userId, r.message_id, HELD_PARSER[trust], trust],
    );
    moved += 1;
  }
  return moved;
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
  const sel: SenderSelection = { banks: conn.banks, extraSenders: conn.extraSenders, bankSenders: conn.bankSenders };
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

  const categories = await loadCategoryContext(db, conn.userId);
  const rules = await loadReviewRules(db, conn.userId);
  const templates = await loadParseTemplates(db, conn.userId);
  await applyReviewRules(db, conn.userId, catalog, rules);
  let lastFetch = 0;
  let watermark = conn.syncWatermark;

  const handleIds = async (ids: string[]): Promise<void> => {
    const known = await knownMessageIds(db, conn.userId, ids);
    for (const id of ids) {
      if (known.has(id)) continue;
      const wait = lastFetch + pace - now();
      if (wait > 0) await sleep(wait);
      lastFetch = now();
      const { outcome, receivedAt } = await processMessage(db, api, conn, id, categories, catalog, rules, templates);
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

  // 1b. Re-read emails left in review by an older parser revision.
  out.reparsed = await reparseReview(db, api, conn, categories, catalog, rules, {
    now,
    sleep,
    pace,
    deadline: deadline - 15_000,
  }, templates);

  // 1c. Emails counted before the Spam / sender check: check them once.
  out.heldForReview = await verifyCountedEmails(db, api, conn.userId, { now, sleep, pace: Math.min(pace, 200), deadline: deadline - 20_000 });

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

  // Format drift: logged for CloudWatch (bank id and counts only, no sender or text).
  const drift = await loadDrift(db, conn.userId);
  for (const d of drift) {
    console.warn('gmail parse drift', {
      connectionId: conn.id,
      bankId: d.bankId ?? 'user_sender',
      unmatchedRecent: d.unmatchedRecent,
      parsedRecent: d.parsedRecent,
    });
  }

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
