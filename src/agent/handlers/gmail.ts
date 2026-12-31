/**
 * Gmail bank alerts (docs/GMAIL.md). Every route has the Clerk authorizer and
 * every query is scoped by its userId.
 *
 *   GET    /gmail/status                  -> GmailStatus (connection + bank catalog)
 *   POST   /gmail/auth-url  {banks, extraSenders}       -> {authUrl}
 *   POST   /gmail/connect   {code, state}               -> GmailStatus
 *   PUT    /gmail/banks     {banks, extraSenders, bankSenders?} -> GmailStatus
 *   GET    /gmail/senders?bank=<id>&q=<words>          -> {senders} (find a bank's alert sender)
 *   POST   /gmail/sync                    -> {fetched, parsed, unmatched, backfill}
 *   GET    /gmail/review                  -> {items:[...], groups:[...]}  (emails no parser matched;
 *                                            groups = one row per sender + subject pattern)
 *   POST   /gmail/review/{id}/dismiss     -> {dismissed:true}
 *   GET    /gmail/review/{id}/preview     -> {subject, text, candidates}  (fetched from Gmail, not stored)
 *   POST   /gmail/review/{id}/map  {amount, date, card, merchant, direction, accountType, kind}
 *          -> {parsed, remaining}  saves the mapping for this sender + subject pattern and re-reads the group
 *   POST   /gmail/review/groups/confirm {sender, subjectKey, held} -> {counted, needsMapping, remaining}
 *   POST   /gmail/transactions/{id}/not-transaction  -> {removed}
 *   POST   /gmail/review/groups/ignore  {sender, subjectKey, remember} -> {updated}
 *          remember=true saves an "ignore emails like this" rule for future mail
 *   DELETE /gmail/connection?deleteData=true|false -> {disconnected:true}
 *
 * New connections need GMAIL_OAUTH_ENABLED=true. The OAuth redirect lands on
 * the web app, which posts code + state here with the user's Clerk token; the
 * state must belong to that same user (oauth.ts).
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { getAgentPool } from '../db.js';
import { toIsoOrNull, type SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import {
  buildAuthUrl,
  createGmailApi,
  exchangeCode,
  GoogleApiError,
  revokeToken,
  type FetchLike,
  type OAuthClientConfig,
} from '../spending/gmail/api.js';
import { loadBankCatalog, normalizeSender, parseBankSenders, type BankCatalog, type BankId } from '../spending/gmail/banks.js';
import { cleanSearchText, discoverSenders, discoveryQuery } from '../spending/gmail/discover.js';
import { HELD_PARSER, heldReason } from '../spending/gmail/trust.js';
import {
  clientKeyForUser,
  consumeOAuthState,
  createOAuthState,
  loadClientConfig,
} from '../spending/gmail/oauth.js';
import { homeCurrency } from '../spending/money.js';
import { applyTemplate, extractCandidates, pickFor, TEMPLATE_KINDS, type ParseTemplate } from '../spending/gmail/generic.js';
import { extractEmail } from '../spending/gmail/mime.js';
import { subjectKey, suggestReviewAction } from '../spending/gmail/parsers.js';
import {
  accessTokenFor,
  loadConnection,
  loadDrift,
  loadParseTemplates,
  loadReviewRules,
  reparseReview,
  reviewRuleKey,
  syncConnection,
  type GmailConnectionRow,
  type GmailSyncDeps,
} from '../spending/gmail/sync.js';
import { loadCategoryContext } from '../spending/db.js';
import { reconcileUser } from '../spending/reconcile.js';
import type { GmailApi } from '../spending/gmail/api.js';
import { isInvalidGrant } from '../spending/gmail/api.js';
import { decryptToken, encryptToken } from '../tokenCrypto.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,PUT,DELETE,OPTIONS');
const MANUAL_SYNC_MIN_GAP_MS = 60_000;
const MAX_EXTRA_SENDERS = 10;
const MAX_BANK_SENDERS = 10;

export type GmailStatus = {
  enabled: boolean;
  connected: boolean;
  email: string | null;
  status: 'active' | 'reconnect' | 'error' | null;
  banks: BankId[];
  extraSenders: string[];
  /** Senders the user confirmed per bank (found in their mailbox). */
  bankSenders: Record<string, string[]>;
  /** Selected banks with no sender to search yet: ask the user to find one. */
  needsSender: BankId[];
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  backfill: { status: 'pending' | 'running' | 'done' | 'error'; processed: number };
  counts: { parsed: number; unmatched: number; ignored: number };
  /** knownSenders: the institutions table lists this bank's alert senders. */
  catalog: { id: BankId; name: string; country: string; parser: boolean; knownSenders: boolean }[];
  /** Set when Gmail was connected once and then disconnected (migration 017). */
  disconnected: { email: string; at: string } | null;
  /** Senders whose emails stopped being read lately (likely a new layout). */
  drift: { bankId: string | null; bankName: string | null; sender: string; unmatchedRecent: number; lastParsedAt: string | null }[];
};

/** Best effort: the table may not exist until migration 017 is applied. */
async function loadDisconnectedGmail(db: SpendingDb, userId: string): Promise<GmailStatus['disconnected']> {
  try {
    const r = await db.query(
      `SELECT name, disconnected_at FROM disconnected_connections WHERE user_id = $1 AND kind = 'gmail'`,
      [userId],
    );
    const row = r.rows[0] as { name: string; disconnected_at: unknown } | undefined;
    const at = row ? toIsoOrNull(row.disconnected_at) : null;
    return row && at ? { email: String(row.name), at } : null;
  } catch {
    return null;
  }
}

async function setDisconnectedGmail(db: SpendingDb, userId: string, email: string | null): Promise<void> {
  try {
    if (email) {
      await db.query(
        `INSERT INTO disconnected_connections (user_id, kind, ref, name)
         VALUES ($1, 'gmail', 'gmail', $2)
         ON CONFLICT (user_id, kind, ref) DO UPDATE SET name = EXCLUDED.name, disconnected_at = CURRENT_TIMESTAMP`,
        [userId, email.slice(0, 255)],
      );
    } else {
      await db.query(`DELETE FROM disconnected_connections WHERE user_id = $1 AND kind = 'gmail'`, [userId]);
    }
  } catch {
    console.error('gmail: could not update disconnected_connections');
  }
}

const SelectionSchema = z
  .object({
    banks: z.array(z.string().max(40)).max(50),
    extraSenders: z.array(z.string().max(254)).max(MAX_EXTRA_SENDERS).default([]),
    bankSenders: z.record(z.string().max(40), z.array(z.string().max(254)).max(MAX_BANK_SENDERS)).optional(),
  })
  .strict();

const ConnectSchema = z
  .object({
    code: z.string().min(10).max(2048),
    state: z.string().min(20).max(200),
  })
  .strict();

const CandidateId = z.string().regex(/^(amount|date|card|merchant)-\d{1,3}$/);
const MapSchema = z
  .object({
    amount: CandidateId,
    date: CandidateId.nullable(),
    card: CandidateId.nullable(),
    merchant: CandidateId.nullable(),
    direction: z.enum(['debit', 'credit']),
    accountType: z.enum(['credit_card', 'checking', 'savings']),
    kind: z.enum(['purchase', 'refund', 'payment', 'transfer', 'income', 'other']),
  })
  .strict();

const PREVIEW_MAX_CHARS = 8000;

const ConfirmGroupSchema = z
  .object({
    sender: z.string().min(3).max(254),
    subjectKey: z.string().max(200),
    held: z.enum(['spam', 'unverified']),
  })
  .strict();

const IgnoreGroupSchema = z
  .object({
    sender: z.string().min(3).max(254),
    subjectKey: z.string().max(200),
    remember: z.boolean(),
  })
  .strict();

export type ReviewGroup = {
  sender: string;
  subjectKey: string;
  bankId: string | null;
  bankName: string | null;
  /** Newest subject in the group, as received. */
  sample: string;
  /** Gmail id of the newest email, for an "Open in Gmail" link. */
  latestId: string | null;
  count: number;
  latestAt: string | null;
  suggestion: 'ignore' | 'check';
  /** Read fine but held back: found in Spam, or Gmail couldn't verify the sender. Counted only once confirmed. */
  held: 'spam' | 'unverified' | null;
};

/** Pure: group review-list rows by sender + subject pattern, biggest first. */
export function groupReview(
  rows: ReadonlyArray<{
    id?: string;
    sender: string;
    subject: string;
    bankId: string | null;
    receivedAt: string | null;
    held?: 'spam' | 'unverified' | null;
  }>,
  bankName: (id: string) => string | null,
): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();
  for (const r of rows) {
    const key = `${reviewRuleKey(r.sender, r.subject)}\n${r.held ?? ''}`;
    const g = groups.get(key);
    if (g) {
      g.count += 1;
      if (r.receivedAt && (!g.latestAt || r.receivedAt > g.latestAt)) {
        g.latestAt = r.receivedAt;
        g.sample = r.subject;
        g.latestId = r.id ?? g.latestId;
      }
      continue;
    }
    groups.set(key, {
      sender: r.sender.toLowerCase(),
      subjectKey: subjectKey(r.subject),
      bankId: r.bankId,
      bankName: r.bankId ? bankName(r.bankId) : null,
      sample: r.subject,
      latestId: r.id ?? null,
      count: 1,
      latestAt: r.receivedAt,
      suggestion: r.held ? 'check' : suggestReviewAction(r.subject),
      held: r.held ?? null,
    });
  }
  return [...groups.values()].sort(
    (a, b) => b.count - a.count || (b.latestAt ?? '').localeCompare(a.latestAt ?? '') || a.sample.localeCompare(b.sample),
  );
}

type Selection = { banks: BankId[]; extraSenders: string[]; bankSenders?: Record<string, string[]> };

/** Validate a bank selection; null with a message on bad input. */
export function parseSelection(
  body: unknown,
  catalog: BankCatalog,
): { ok: true; value: Selection } | { ok: false; message: string } {
  const parsed = SelectionSchema.safeParse(body);
  if (!parsed.success) return { ok: false, message: 'Expected {banks: string[], extraSenders?: string[]}' };
  const banks = [...new Set(parsed.data.banks)];
  if (!banks.every((b) => catalog.isBankId(b))) return { ok: false, message: 'Unknown bank in banks' };
  const extra: string[] = [];
  for (const s of parsed.data.extraSenders) {
    const n = normalizeSender(s);
    if (!n) return { ok: false, message: 'Each extra sender must be an email address' };
    if (!extra.includes(n)) extra.push(n);
  }
  if (banks.length === 0 && extra.length === 0) return { ok: false, message: 'Pick at least one bank' };
  let bankSenders: Record<string, string[]> | undefined;
  if (parsed.data.bankSenders) {
    bankSenders = {};
    for (const [id, list] of Object.entries(parsed.data.bankSenders)) {
      if (!catalog.isBankId(id)) return { ok: false, message: 'Unknown bank in bankSenders' };
      const clean: string[] = [];
      for (const s of list) {
        const n = normalizeSender(s);
        if (!n) return { ok: false, message: 'Each bank sender must be an email address' };
        if (!clean.includes(n)) clean.push(n);
      }
      // Kept only for picked banks; unpicking a bank drops its senders.
      if (clean.length && banks.includes(id)) bankSenders[id] = clean;
    }
  }
  return { ok: true, value: { banks: banks as BankId[], extraSenders: extra, ...(bankSenders ? { bankSenders } : {}) } };
}

export function oauthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GMAIL_OAUTH_ENABLED === 'true';
}

export async function loadGmailStatus(db: SpendingDb, userId: string): Promise<GmailStatus> {
  const catalog = await loadBankCatalog(db);
  const result = await db.query(
    `SELECT email_address, is_active, sync_status, banks, extra_senders, bank_senders, last_sync, last_success_at,
            backfill_status, backfill_processed
       FROM gmail_connections WHERE user_id = $1`,
    [userId],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  const counts = await db.query(
    `SELECT status, COUNT(*)::int AS n FROM gmail_messages WHERE user_id = $1 GROUP BY status`,
    [userId],
  );
  const byStatus = new Map(
    (counts.rows as Array<{ status: string; n: number }>).map((r) => [String(r.status), Number(r.n)]),
  );
  const connected = row?.is_active === true;
  const rawStatus = String(row?.sync_status ?? '');
  const status: GmailStatus['status'] = !connected
    ? null
    : rawStatus === 'reconnect'
      ? 'reconnect'
      : rawStatus === 'error'
        ? 'error'
        : 'active';
  const backfillStatus = String(row?.backfill_status ?? 'pending');
  const disconnected = connected ? null : await loadDisconnectedGmail(db, userId);
  const banks = connected ? ((row?.banks as string[] | null) ?? []).filter((b) => catalog.isBankId(b)) : [];
  const bankSenders = connected ? parseBankSenders(row?.bank_senders) : {};
  return {
    disconnected,
    enabled: oauthEnabled(),
    connected,
    email: connected && row ? String(row.email_address) : null,
    status,
    banks,
    extraSenders: connected ? ((row?.extra_senders as string[] | null) ?? []) : [],
    bankSenders,
    needsSender: banks.filter((id) => catalog.sendersFor(id, { banks, extraSenders: [], bankSenders }).length === 0),
    lastSyncAt: connected ? toIsoOrNull(row?.last_sync) : null,
    lastSuccessAt: connected ? toIsoOrNull(row?.last_success_at) : null,
    backfill: {
      status: (['pending', 'running', 'done', 'error'].includes(backfillStatus)
        ? backfillStatus
        : 'pending') as GmailStatus['backfill']['status'],
      processed: Number(row?.backfill_processed ?? 0),
    },
    counts: {
      parsed: byStatus.get('parsed') ?? 0,
      unmatched: byStatus.get('unmatched') ?? 0,
      ignored: (byStatus.get('ignored') ?? 0) + (byStatus.get('dismissed') ?? 0),
    },
    catalog: catalog.list.map((b) => ({
      id: b.id,
      name: b.name,
      country: b.country,
      parser: b.parser,
      knownSenders: b.senders.length > 0,
    })),
    drift: connected
      ? (await loadDrift(db, userId)).map((d) => ({
          bankId: d.bankId,
          bankName: d.bankId ? (catalog.get(d.bankId)?.name ?? null) : null,
          sender: d.sender,
          unmatchedRecent: d.unmatchedRecent,
          lastParsedAt: d.lastParsedAt,
        }))
      : [],
  };
}

export type GmailHandlerDeps = {
  db?: SpendingDb;
  fetch?: FetchLike;
  loadClient?: (key: string) => Promise<OAuthClientConfig>;
  clientKeyForUser?: (userId: string) => Promise<string>;
  sync?: GmailSyncDeps;
  /** Gmail banks; loaded from the institutions table when not given. */
  banks?: BankCatalog;
};

async function gmailApiFor(
  db: SpendingDb,
  conn: GmailConnectionRow,
  deps: GmailHandlerDeps,
  fetchFn: FetchLike,
  loadClient: (key: string) => Promise<OAuthClientConfig>,
): Promise<GmailApi> {
  if (deps.sync?.api) return deps.sync.api;
  return createGmailApi(fetchFn, await accessTokenFor(db, conn, { fetch: fetchFn, loadClient, ...deps.sync }));
}

function route(event: APIGatewayProxyEvent): string {
  return `${event.httpMethod} ${event.resource ?? event.path ?? ''}`;
}

export async function handleGmail(
  event: APIGatewayProxyEvent,
  deps: GmailHandlerDeps = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));

  const fetchFn = deps.fetch ?? fetch;
  const loadClient = deps.loadClient ?? loadClientConfig;

  try {
    const db = deps.db ?? getAgentPool();

    switch (route(event)) {
      case 'GET /gmail/status':
        return json(CORS, 200, await loadGmailStatus(db, userId));

      case 'POST /gmail/auth-url': {
        if (!oauthEnabled()) {
          return json(CORS, 503, errorBody(event, 'GMAIL_DISABLED', 'Connecting Gmail is not turned on yet.'));
        }
        const sel = parseSelection(parseJsonBody(event), deps.banks ?? (await loadBankCatalog(db)));
        if (!sel.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', sel.message));
        const clientKey = await (deps.clientKeyForUser ?? clientKeyForUser)(userId);
        const client = await loadClient(clientKey);
        const { state, codeChallenge } = await createOAuthState(db, userId, { clientKey, ...sel.value });
        return json(CORS, 200, { authUrl: buildAuthUrl({ client, state, codeChallenge }) });
      }

      case 'POST /gmail/connect': {
        if (!oauthEnabled()) {
          return json(CORS, 503, errorBody(event, 'GMAIL_DISABLED', 'Connecting Gmail is not turned on yet.'));
        }
        const parsed = ConnectSchema.safeParse(parseJsonBody(event));
        if (!parsed.success) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {code, state}'));
        const pending = await consumeOAuthState(db, userId, parsed.data.state);
        if (!pending) {
          return json(CORS, 400, errorBody(event, 'INVALID_STATE', 'This Gmail link has expired or is not yours. Start again from Connections.'));
        }
        const client = await loadClient(pending.clientKey);
        let tokens;
        try {
          tokens = await exchangeCode(fetchFn, client, parsed.data.code, pending.codeVerifier);
        } catch (error) {
          console.error('gmail connect: code exchange failed', {
            code: error instanceof GoogleApiError ? error.code : 'UNKNOWN',
          });
          return json(CORS, 400, errorBody(event, 'GMAIL_CONSENT_FAILED', 'Google did not accept the sign-in. Try connecting again.'));
        }
        if (!tokens.scope.split(' ').includes('https://www.googleapis.com/auth/gmail.readonly')) {
          return json(CORS, 400, errorBody(event, 'GMAIL_SCOPE_MISSING', 'Allow CapitalPulse to read email on the Google screen, then try again.'));
        }
        if (!tokens.refreshToken) {
          return json(CORS, 400, errorBody(event, 'GMAIL_NO_REFRESH', 'Google did not grant offline access. Remove CapitalPulse at myaccount.google.com/permissions and connect again.'));
        }
        const profile = await createGmailApi(fetchFn, tokens.accessToken).getProfile();
        await db.query(
          `INSERT INTO gmail_connections
             (id, user_id, email_address, access_token, refresh_token, token_expiry, is_active,
              sync_status, oauth_client_key, banks, extra_senders, backfill_status,
              backfill_page_token, backfill_processed, sync_watermark, last_error_code)
           VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), true, 'active', $7, $8::text[], $9::text[],
                   'pending', NULL, 0, NULL, NULL)
           ON CONFLICT (user_id) DO UPDATE SET
             email_address = EXCLUDED.email_address,
             access_token = EXCLUDED.access_token,
             refresh_token = EXCLUDED.refresh_token,
             token_expiry = EXCLUDED.token_expiry,
             is_active = true,
             sync_status = 'active',
             oauth_client_key = EXCLUDED.oauth_client_key,
             banks = EXCLUDED.banks,
             extra_senders = EXCLUDED.extra_senders,
             backfill_status = 'pending',
             backfill_page_token = NULL,
             last_error_code = NULL,
             updated_at = CURRENT_TIMESTAMP`,
          [
            `gmail_${userId}`.slice(0, 255),
            userId,
            profile.emailAddress.slice(0, 255),
            await encryptToken(tokens.accessToken),
            await encryptToken(tokens.refreshToken),
            tokens.expiresAt,
            pending.clientKey,
            pending.banks,
            pending.extraSenders,
          ],
        );
        await setDisconnectedGmail(db, userId, null);
        return json(CORS, 200, await loadGmailStatus(db, userId));
      }

      case 'PUT /gmail/banks': {
        const sel = parseSelection(parseJsonBody(event), deps.banks ?? (await loadBankCatalog(db)));
        if (!sel.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', sel.message));
        const updated = await db.query(
          `UPDATE gmail_connections
              SET banks = $2::text[], extra_senders = $3::text[],
                  bank_senders = CASE WHEN $4::jsonb IS NULL
                                      THEN (SELECT COALESCE(jsonb_object_agg(k, v), '{}'::jsonb)
                                              FROM jsonb_each(bank_senders) AS e(k, v) WHERE k = ANY($2::text[]))
                                      ELSE $4::jsonb END,
                  backfill_status = 'pending', backfill_page_token = NULL,
                  updated_at = CURRENT_TIMESTAMP
            WHERE user_id = $1 AND is_active = true
            RETURNING id`,
          [userId, sel.value.banks, sel.value.extraSenders, sel.value.bankSenders ? JSON.stringify(sel.value.bankSenders) : null],
        );
        if (updated.rows.length === 0) {
          return json(CORS, 404, errorBody(event, 'GMAIL_NOT_CONNECTED', 'Gmail is not connected'));
        }
        return json(CORS, 200, await loadGmailStatus(db, userId));
      }

      case 'GET /gmail/senders': {
        const catalog = deps.banks ?? (await loadBankCatalog(db));
        const bankId = event.queryStringParameters?.bank ?? '';
        const bank = catalog.isBankId(bankId) ? catalog.get(bankId) : null;
        if (!bank) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unknown bank'));
        const rawQ = event.queryStringParameters?.q;
        const userText = rawQ == null || rawQ === '' ? null : cleanSearchText(rawQ);
        if (rawQ && !userText) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Search words are too short'));
        const conn = await loadConnection(db, userId);
        if (!conn) return json(CORS, 404, errorBody(event, 'GMAIL_NOT_CONNECTED', 'Gmail is not connected'));
        let api: GmailApi;
        try {
          api = await gmailApiFor(db, conn, deps, fetchFn, loadClient);
        } catch (error) {
          if (isInvalidGrant(error)) {
            return json(CORS, 409, errorBody(event, 'GMAIL_RECONNECT', 'Gmail access has expired. Reconnect Gmail.'));
          }
          throw error;
        }
        const query = discoveryQuery(
          { domain: bank.domain ?? null, name: bank.name, aliases: bank.aliases ?? [] },
          userText,
        );
        const found = await discoverSenders(api, query, { deadline: Date.now() + 15_000 });
        const mine = new Set(catalog.sendersFor(bank.id, { banks: [bank.id], extraSenders: [], bankSenders: conn.bankSenders }));
        return json(CORS, 200, {
          bank: { id: bank.id, name: bank.name },
          searched: userText ?? null,
          senders: found.map((s) => ({ ...s, selected: mine.has(s.address) })),
        });
      }

      case 'POST /gmail/sync': {
        const conn = await loadConnection(db, userId);
        if (!conn) return json(CORS, 404, errorBody(event, 'GMAIL_NOT_CONNECTED', 'Gmail is not connected'));
        const recent = await db.query(
          `SELECT 1 FROM gmail_connections
            WHERE id = $1 AND last_sync > now() - ($2 || ' milliseconds')::interval`,
          [conn.id, String(MANUAL_SYNC_MIN_GAP_MS)],
        );
        if (recent.rows.length > 0) {
          return json(CORS, 429, errorBody(event, 'SYNC_TOO_SOON', 'Synced less than a minute ago. Try again shortly.'));
        }
        // API Gateway allows 29 s; the scheduled run continues any backfill.
        const result = await syncConnection(db, conn, {
          fetch: fetchFn,
          loadClient,
          deadline: Date.now() + 22_000,
          ...deps.sync,
        });
        if (result.status === 'reconnect') {
          return json(CORS, 409, errorBody(event, 'GMAIL_RECONNECT', 'Gmail access has expired. Reconnect Gmail.'));
        }
        return json(CORS, 200, {
          fetched: result.fetched,
          parsed: result.parsed,
          unmatched: result.unmatched,
          backfill: result.backfill,
        });
      }

      case 'GET /gmail/review': {
        const result = await db.query(
          `SELECT message_id, bank_id, sender, subject, received_at, parser
             FROM gmail_messages
            WHERE user_id = $1 AND status = 'unmatched'
            ORDER BY received_at DESC NULLS LAST
            LIMIT 5000`,
          [userId],
        );
        const items = (result.rows as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.message_id),
          bankId: r.bank_id == null ? null : String(r.bank_id),
          sender: String(r.sender),
          subject: String(r.subject ?? ''),
          receivedAt: toIsoOrNull(r.received_at),
          held: heldReason(r.parser == null ? null : String(r.parser)),
        }));
        const catalog = deps.banks ?? (await loadBankCatalog(db));
        return json(CORS, 200, {
          total: items.length,
          items: items.slice(0, 100),
          groups: groupReview(items, (id) => catalog.get(id)?.name ?? null),
        });
      }

      case 'GET /gmail/review/{id}/preview':
      case 'POST /gmail/review/{id}/map': {
        const id = event.pathParameters?.id ?? '';
        if (!/^[A-Za-z0-9]{6,64}$/.test(id)) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid message id'));
        }
        const mapBody = event.httpMethod === 'POST' ? MapSchema.safeParse(parseJsonBody(event)) : null;
        if (mapBody && !mapBody.success) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {amount, date, card, merchant, direction, accountType, kind}'));
        }
        if (mapBody?.success && !TEMPLATE_KINDS[mapBody.data.direction].includes(mapBody.data.kind)) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'That kind does not fit the direction'));
        }
        const row = await db.query(
          `SELECT message_id, bank_id, sender, subject FROM gmail_messages
            WHERE user_id = $1 AND message_id = $2 AND status = 'unmatched'`,
          [userId, id],
        );
        const msg = row.rows[0] as { bank_id: string | null; sender: string; subject: string } | undefined;
        if (!msg) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Email not found in review'));
        const conn = await loadConnection(db, userId);
        if (!conn) return json(CORS, 404, errorBody(event, 'GMAIL_NOT_CONNECTED', 'Gmail is not connected'));
        let api: GmailApi;
        try {
          api = await gmailApiFor(db, conn, deps, fetchFn, loadClient);
        } catch (error) {
          if (isInvalidGrant(error)) {
            return json(CORS, 409, errorBody(event, 'GMAIL_RECONNECT', 'Gmail access has expired. Reconnect Gmail.'));
          }
          throw error;
        }
        const catalog = deps.banks ?? (await loadBankCatalog(db));
        const currency = (msg.bank_id ? catalog.get(String(msg.bank_id))?.currency : null) ?? (await homeCurrency(db, userId));
        let email;
        try {
          email = extractEmail(await api.getMessage(id));
        } catch (error) {
          if (error instanceof GoogleApiError && error.status === 404) {
            return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'This email is no longer in Gmail'));
          }
          throw error;
        }
        const candidates = extractCandidates(email.text, currency, email.receivedAt);

        if (!mapBody) {
          // Shown to the signed-in user only; never stored or logged.
          return json(CORS, 200, {
            id,
            subject: email.subject,
            sender: String(msg.sender),
            receivedAt: email.receivedAt == null ? null : new Date(email.receivedAt).toISOString(),
            text: email.text.slice(0, PREVIEW_MAX_CHARS),
            candidates,
          });
        }

        const body = mapBody.data!;
        const all = [...candidates.amounts, ...candidates.dates, ...candidates.cards, ...candidates.merchants];
        const byId = (cid: string | null) => (cid ? (all.find((c) => c.id === cid) ?? null) : null);
        const amount = byId(body.amount);
        if (!amount || amount.kind !== 'amount') {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Pick the amount'));
        }
        const pickOf = (cid: string | null, kind: string) => {
          const c = byId(cid);
          return c && c.kind === kind ? pickFor(c) : null;
        };
        const template: ParseTemplate = {
          amount: pickFor(amount),
          date: pickOf(body.date, 'date'),
          card: pickOf(body.card, 'card'),
          merchant: pickOf(body.merchant, 'merchant'),
          direction: body.direction,
          accountType: body.accountType,
          kind: body.kind,
        };
        if (!applyTemplate(template, { subject: email.subject, text: email.text, receivedAt: email.receivedAt }, currency)) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', "That mapping doesn't read this email"));
        }
        const sender = String(msg.sender).toLowerCase();
        const key = subjectKey(String(msg.subject ?? ''));
        await db.query(
          `INSERT INTO gmail_parse_templates (user_id, sender, subject_key, template)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (user_id, sender, subject_key)
             DO UPDATE SET template = EXCLUDED.template, updated_at = now()`,
          [userId, sender, key, JSON.stringify(template)],
        );

        // Re-read this group now (bodies aren't stored, so each is fetched again).
        const group = await db.query(
          `SELECT message_id, subject FROM gmail_messages
            WHERE user_id = $1 AND status = 'unmatched' AND sender = $2
            ORDER BY received_at DESC NULLS LAST LIMIT 5000`,
          [userId, msg.sender],
        );
        const ids = (group.rows as Array<{ message_id: string; subject: string }>)
          .filter((r) => subjectKey(String(r.subject ?? '')) === key)
          .map((r) => String(r.message_id));
        const now = deps.sync?.now ?? Date.now;
        await reparseReview(
          db,
          api,
          conn,
          await loadCategoryContext(db, userId),
          catalog,
          await loadReviewRules(db, userId),
          {
            now,
            sleep: deps.sync?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
            pace: deps.sync?.minMsPerMessage ?? 300,
            deadline: now() + 18_000,
          },
          await loadParseTemplates(db, userId),
          ids,
        );
        await reconcileUser(db, userId, new Date(now() - 735 * 86_400_000).toISOString().slice(0, 10));
        const left = await db.query(
          `SELECT COUNT(*)::int AS n FROM gmail_messages
            WHERE user_id = $1 AND status = 'unmatched' AND message_id = ANY($2::text[])`,
          [userId, ids],
        );
        const remaining = Number((left.rows[0] as { n: number } | undefined)?.n ?? 0);
        if (remaining > 0) {
          // Whatever this request had no time for is re-read on the next sync.
          await db.query(
            `UPDATE gmail_messages SET parse_revision = 0, updated_at = now()
              WHERE user_id = $1 AND status = 'unmatched' AND message_id = ANY($2::text[])`,
            [userId, ids],
          );
        }
        return json(CORS, 200, { parsed: ids.length - remaining, remaining });
      }

      case 'POST /gmail/review/groups/confirm': {
        // "These are real": count a held group (Spam / unverified sender).
        const parsed = ConfirmGroupSchema.safeParse(parseJsonBody(event));
        const sender = parsed.success ? normalizeSender(parsed.data.sender) : null;
        if (!parsed.success || !sender) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {sender, subjectKey, held}'));
        }
        const rows = await db.query(
          `SELECT message_id, subject FROM gmail_messages
            WHERE user_id = $1 AND status = 'unmatched' AND sender = $2 AND parser = $3
            ORDER BY received_at DESC NULLS LAST LIMIT 5000`,
          [userId, sender, HELD_PARSER[parsed.data.held]],
        );
        const ids = (rows.rows as Array<{ message_id: string; subject: string }>)
          .filter((r) => subjectKey(String(r.subject ?? '')) === parsed.data.subjectKey)
          .map((r) => String(r.message_id));
        if (ids.length === 0) return json(CORS, 200, { counted: 0, needsMapping: 0, remaining: 0 });
        const conn = await loadConnection(db, userId);
        if (!conn) return json(CORS, 404, errorBody(event, 'GMAIL_NOT_CONNECTED', 'Gmail is not connected'));
        let api: GmailApi;
        try {
          api = await gmailApiFor(db, conn, deps, fetchFn, loadClient);
        } catch (error) {
          if (isInvalidGrant(error)) {
            return json(CORS, 409, errorBody(event, 'GMAIL_RECONNECT', 'Gmail access has expired. Reconnect Gmail.'));
          }
          throw error;
        }
        const catalog = deps.banks ?? (await loadBankCatalog(db));
        const now = deps.sync?.now ?? Date.now;
        await reparseReview(
          db,
          api,
          conn,
          await loadCategoryContext(db, userId),
          catalog,
          await loadReviewRules(db, userId),
          {
            now,
            sleep: deps.sync?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
            pace: deps.sync?.minMsPerMessage ?? 300,
            deadline: now() + 18_000,
          },
          await loadParseTemplates(db, userId),
          ids,
          true,
        );
        await reconcileUser(db, userId, new Date(now() - 735 * 86_400_000).toISOString().slice(0, 10));
        const after = await db.query(
          `SELECT status, parser FROM gmail_messages WHERE user_id = $1 AND message_id = ANY($2::text[])`,
          [userId, ids],
        );
        let counted = 0;
        let needsMapping = 0;
        let remaining = 0;
        for (const r of after.rows as Array<{ status: string; parser: string | null }>) {
          if (r.status === 'parsed') counted += 1;
          else if (r.status === 'unmatched' && heldReason(r.parser)) remaining += 1;
          else if (r.status === 'unmatched') needsMapping += 1;
        }
        return json(CORS, 200, { counted, needsMapping, remaining });
      }

      case 'POST /gmail/transactions/{id}/not-transaction': {
        // A Gmail purchase that isn't real: remove it and keep its email out for good.
        const id = event.pathParameters?.id ?? '';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid transaction id'));
        const tx = await db.query(
          `SELECT id, external_id, transaction_date::text AS date FROM bank_transactions
            WHERE user_id = $1 AND id = $2 AND source = 'gmail'`,
          [userId, id],
        );
        const row = tx.rows[0] as { id: string; external_id: string | null; date: string } | undefined;
        if (!row) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'No email transaction with that id'));
        // dismissed rows are never re-read or overwritten by a sync, a re-parse or a mapping.
        await db.query(
          `UPDATE gmail_messages
              SET status = 'dismissed', parser = 'not_transaction', transaction_id = NULL, updated_at = now()
            WHERE user_id = $1 AND (transaction_id = $2 OR message_id = $3)`,
          [userId, row.id, row.external_id ?? ''],
        );
        await db.query(`DELETE FROM bank_transactions WHERE user_id = $1 AND id = $2 AND source = 'gmail'`, [userId, row.id]);
        await reconcileUser(db, userId, new Date(Date.parse(row.date) - 10 * 86_400_000).toISOString().slice(0, 10));
        return json(CORS, 200, { removed: true });
      }

      case 'POST /gmail/review/groups/ignore': {
        const parsed = IgnoreGroupSchema.safeParse(parseJsonBody(event));
        const sender = parsed.success ? normalizeSender(parsed.data.sender) : null;
        if (!parsed.success || !sender) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {sender, subjectKey, remember}'));
        }
        const { subjectKey: key, remember } = parsed.data;
        const rows = await db.query(
          `SELECT message_id, subject FROM gmail_messages
            WHERE user_id = $1 AND status = 'unmatched' AND sender = $2
            LIMIT 5000`,
          [userId, sender],
        );
        const ids = (rows.rows as Array<{ message_id: string; subject: string }>)
          .filter((r) => subjectKey(String(r.subject ?? '')) === key)
          .map((r) => String(r.message_id));
        if (remember) {
          await db.query(
            `INSERT INTO gmail_review_rules (user_id, sender, subject_key, action)
             VALUES ($1, $2, $3, 'ignore')
             ON CONFLICT (user_id, sender, subject_key) DO NOTHING`,
            [userId, sender, key],
          );
        }
        if (ids.length === 0) return json(CORS, 200, { updated: 0 });
        const upd = await db.query(
          `UPDATE gmail_messages
              SET status = $3, parser = $4, updated_at = now()
            WHERE user_id = $1 AND message_id = ANY($2::text[]) AND status = 'unmatched'
            RETURNING message_id`,
          [userId, ids, remember ? 'ignored' : 'dismissed', remember ? 'user_rule' : null],
        );
        return json(CORS, 200, { updated: upd.rows.length });
      }

      case 'POST /gmail/review/{id}/dismiss': {
        const id = event.pathParameters?.id ?? '';
        if (!/^[A-Za-z0-9]{6,64}$/.test(id)) {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid message id'));
        }
        const result = await db.query(
          `UPDATE gmail_messages SET status = 'dismissed', updated_at = now()
            WHERE user_id = $1 AND message_id = $2 AND status = 'unmatched'
            RETURNING message_id`,
          [userId, id],
        );
        if (result.rows.length === 0) {
          return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Email not found'));
        }
        return json(CORS, 200, { dismissed: true });
      }

      case 'DELETE /gmail/connection': {
        const deleteData = event.queryStringParameters?.deleteData === 'true';
        const existing = await db.query(
          `SELECT refresh_token, email_address FROM gmail_connections WHERE user_id = $1`,
          [userId],
        );
        const row = existing.rows[0] as { refresh_token: string; email_address: string | null } | undefined;
        if (row?.refresh_token) {
          try {
            await revokeToken(fetchFn, await decryptToken(String(row.refresh_token)));
          } catch {
            console.error('gmail disconnect: revoke failed');
          }
        }
        await db.query(`DELETE FROM gmail_connections WHERE user_id = $1`, [userId]);
        // Keep a "Disconnected" row on Connections (name and date only).
        if (row?.email_address) await setDisconnectedGmail(db, userId, String(row.email_address));
        await db.query(`DELETE FROM gmail_oauth_states WHERE user_id = $1`, [userId]);
        await db.query(`DELETE FROM gmail_messages WHERE user_id = $1`, [userId]);
        if (deleteData) {
          await db.query(`DELETE FROM bank_transactions WHERE user_id = $1 AND source = 'gmail'`, [userId]);
          await db.query(`DELETE FROM bank_accounts WHERE user_id = $1 AND source = 'gmail'`, [userId]);
        }
        return json(CORS, 200, { disconnected: true, dataDeleted: deleteData });
      }

      default:
        return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Unknown route'));
    }
  } catch (error) {
    console.error('gmail handler failed', {
      requestId: event.requestContext?.requestId,
      route: route(event),
      name: (error as Error)?.name,
      code: error instanceof GoogleApiError ? error.code : undefined,
    });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleGmail(event);
