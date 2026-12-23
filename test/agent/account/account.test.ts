/**
 * Account export and deletion against the disposable CI Postgres.
 *
 * The user under test has a row in EVERY per-user table (seedUser.ts); a
 * second user with the same data must come through untouched. Outbound calls
 * (Plaid, Google, Clerk) are fakes: nothing leaves the test.
 */
import { Client, Pool } from 'pg';
import {
  anonymizeComment,
  deleteClerkUser,
  parseDeleteRequest,
  type ClerkDeleteResult,
  type DeleteAccountDeps,
} from '../../../src/agent/account/deleteAccount';
import { SENSITIVE_COLUMN_RE, fitExport, buildAccountExport, type AccountExport } from '../../../src/agent/account/exportData';
import { countUserRows, listUserTables } from '../../../src/agent/account/userData';
import { handleAccount } from '../../../src/agent/handlers/account';
import type { SpendingPool } from '../../../src/agent/spending/db';
import { httpEvent, noDb } from '../spending/httpEvent';
import { KNOWN_USER_TABLES, SECRET_MARK, seedFullUser, seedSecurity, type SeededUser } from './seedUser';

const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';
if (process.env.CI === 'true' && !shouldRun) throw new Error('account.test: CI=true but DB gate is off');

const USER = 'user_account_test_a';
const OTHER = 'user_account_test_b';
const SYMBOL = 'ZACCT.TO';
const FUTURE_TABLE = 'zz_future_user_notes';
/** A keyword rule that applies to everyone (user_id NULL): shared data, not a user's. */
const GLOBAL_KEYWORD = 'ZZACCOUNTTEST SHARED';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'portfolio_ai',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : (false as const),
  };
}

type Calls = { order: string[]; plaidTokens: string[]; googleTokens: string[]; clerkUsers: string[] };

function fakes(overrides: { plaidFails?: boolean; googleStatus?: number; clerk?: ClerkDeleteResult } = {}): { deps: DeleteAccountDeps; calls: Calls } {
  const calls: Calls = { order: [], plaidTokens: [], googleTokens: [], clerkUsers: [] };
  const deps: DeleteAccountDeps = {
    plaid: {
      itemRemove: async ({ access_token }) => {
        calls.order.push('plaid');
        calls.plaidTokens.push(access_token);
        if (overrides.plaidFails) throw new Error('plaid down');
        return {};
      },
    },
    fetch: async (url, init) => {
      calls.order.push('google');
      expect(url).toBe('https://oauth2.googleapis.com/revoke');
      calls.googleTokens.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
      return new Response('{}', { status: overrides.googleStatus ?? 200 });
    },
    deleteIdentity: async (userId) => {
      calls.order.push('clerk');
      calls.clerkUsers.push(userId);
      return overrides.clerk ?? 'deleted';
    },
  };
  return { deps, calls };
}

const del = (body: unknown, userId: string | undefined = USER) =>
  httpEvent({ method: 'POST', path: '/account/delete', body, ...(userId ? { userId } : {}) });
const exp = (userId: string | undefined = USER) => httpEvent({ method: 'GET', path: '/account/export', ...(userId ? { userId } : {}) });

describe('account request validation (no DB)', () => {
  const never = async (): Promise<DeleteAccountDeps | null> => {
    throw new Error('deletion deps must not be built');
  };

  it('401 without the authorizer user', async () => {
    expect((await handleAccount(exp(''), { db: noDb })).statusCode).toBe(401);
    expect((await handleAccount(del({ confirm: 'DELETE' }, ''), { db: noDb, deletion: never })).statusCode).toBe(401);
  });

  it('400 unless confirm is exactly DELETE, the reason is known and the comment is short text', async () => {
    for (const body of [
      {},
      { confirm: 'delete' },
      { confirm: 'DELETE ' },
      { confirm: true },
      { confirm: 'DELETE', reason: 'because' },
      { confirm: 'DELETE', reason: 7 },
      { confirm: 'DELETE', comment: 'x'.repeat(501) },
      { confirm: 'DELETE', comment: { text: 'hi' } },
    ]) {
      const res = await handleAccount(del(body), { db: noDb, deletion: never });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'INVALID_INPUT' }, requestId: 'req-test' });
    }
    const raw = await handleAccount(httpEvent({ method: 'POST', path: '/account/delete', userId: USER, rawBody: '{nope' }), { db: noDb, deletion: never });
    expect(raw.statusCode).toBe(400);
  });

  it('503 and nothing touched when the Clerk secret is not configured', async () => {
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await handleAccount(del({ confirm: 'DELETE' }), { db: noDb, deletion: async () => null });
    quiet.mockRestore();
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'ACCOUNT_DELETE_UNAVAILABLE' } });
  });

  it('parses reason and comment; empty values mean none', () => {
    expect(parseDeleteRequest({ confirm: 'DELETE' })).toEqual({ ok: true, value: { reason: null, comment: null } });
    expect(parseDeleteRequest({ confirm: 'DELETE', reason: '', comment: '   ' })).toEqual({ ok: true, value: { reason: null, comment: null } });
    expect(parseDeleteRequest({ confirm: 'DELETE', reason: 'other', comment: ' too many emails ' })).toEqual({
      ok: true,
      value: { reason: 'other', comment: 'too many emails' },
    });
    expect(parseDeleteRequest({ confirm: 'DELETE', comment: 'x'.repeat(500) }).ok).toBe(true);
  });

  it('blanks e-mail addresses and long numbers in the comment', () => {
    expect(anonymizeComment('mail me at sam.example+x@mail.example.test or 416-555-0100 please')).toBe(
      'mail me at [email] or [number] please',
    );
    expect(anonymizeComment('only 3 of 12 accounts synced')).toBe('only 3 of 12 accounts synced');
  });

  it('deletes the Clerk user through the Backend API and never throws', async () => {
    const seen: Array<{ url: string; method: string | undefined; auth: string | undefined }> = [];
    const ok = await deleteClerkUser('sk_test_invented', 'user_1/x', async (url, init) => {
      seen.push({ url, method: init?.method, auth: (init?.headers as Record<string, string>).Authorization });
      return new Response('{}', { status: 200 });
    });
    expect(ok).toBe('deleted');
    expect(seen).toEqual([{ url: 'https://api.clerk.com/v1/users/user_1%2Fx', method: 'DELETE', auth: 'Bearer sk_test_invented' }]);
    expect(await deleteClerkUser('k', 'u', async () => new Response('{}', { status: 404 }))).toBe('not_found');
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await deleteClerkUser('k', 'u', async () => new Response('{}', { status: 500 }))).toBe('failed');
    expect(await deleteClerkUser('k', 'u', async () => { throw new Error('offline'); })).toBe('failed');
    expect(JSON.stringify(quiet.mock.calls)).not.toContain('sk_');
    quiet.mockRestore();
  });

  it('the secret-column rule covers the credential columns and leaves ordinary ones', () => {
    for (const name of ['access_token', 'refresh_token_encrypted', 'token_hash', 'pan_encrypted', 'cams_password_encrypted', 'code_verifier', 'transactions_cursor', 'file_hash', 'client_secret', 'api_key', 'raw_text']) {
      expect(SENSITIVE_COLUMN_RE.test(name)).toBe(true);
    }
    for (const name of ['amount', 'merchant_name', 'email', 'institution_name', 'account_number_last4', 'created_at']) {
      expect(SENSITIVE_COLUMN_RE.test(name)).toBe(false);
    }
  });
});

(shouldRun ? describe : describe.skip)('account export and deletion (Postgres)', () => {
  let c: Client;
  let pool: Pool;
  let seeded: SeededUser;
  let securityId: number;
  const quiet: jest.SpyInstance[] = [];

  const asPool = (): SpendingPool => pool as unknown as SpendingPool;

  async function wipe(): Promise<void> {
    // FUTURE_TABLE has no foreign key, so it is cleared by hand.
    await c.query(`DROP TABLE IF EXISTS ${FUTURE_TABLE}`);
    await c.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[USER, OTHER]]);
    await c.query(`DELETE FROM account_deletion_feedback`);
    await c.query(`DELETE FROM category_keyword_rules WHERE user_id IS NULL AND keyword = $1`, [GLOBAL_KEYWORD]);
  }

  async function reseed(): Promise<void> {
    await wipe();
    securityId = await seedSecurity(c, SYMBOL);
    seeded = await seedFullUser(c, USER, 'acct-a', securityId);
    await seedFullUser(c, OTHER, 'acct-b', securityId);
  }

  beforeAll(async () => {
    c = new Client(dbConfig());
    await c.connect();
    pool = new Pool({ ...dbConfig(), max: 2 });
  });

  beforeEach(async () => {
    await reseed();
    quiet.push(jest.spyOn(console, 'log').mockImplementation(() => {}), jest.spyOn(console, 'error').mockImplementation(() => {}));
  });

  afterEach(() => {
    while (quiet.length) quiet.pop()!.mockRestore();
  });

  afterAll(async () => {
    await wipe();
    await c.query(`DELETE FROM securities WHERE market = 'CA' AND symbol = $1`, [SYMBOL]);
    await pool.end();
    await c.end();
  });

  it('the seed covers every per-user table (a new table must be added to the seed)', async () => {
    const tables = await listUserTables(c);
    expect([...tables].sort()).toEqual([...KNOWN_USER_TABLES].sort());
    expect(tables[tables.length - 1]).toBe('users');
    const counts = await countUserRows(c, USER);
    expect(Object.keys(counts).sort()).toEqual([...KNOWN_USER_TABLES].sort());
  });

  describe('GET /account/export', () => {
    async function exportDoc(): Promise<{ doc: AccountExport; body: string; headers: Record<string, unknown> }> {
      const res = await handleAccount(exp(), { db: asPool(), now: () => new Date('2026-12-21T15:00:00Z') });
      expect(res.statusCode).toBe(200);
      return { doc: JSON.parse(res.body) as AccountExport, body: res.body, headers: res.headers ?? {} };
    }

    it('returns one JSON document with every section filled', async () => {
      const { doc, headers } = await exportDoc();
      expect(headers['Content-Type']).toBe('application/json');
      expect(headers['Content-Disposition']).toBe('attachment; filename="capitalpulse-export-2026-12-21.json"');
      expect(headers['Cache-Control']).toBe('no-store');
      expect(doc).toMatchObject({ format: 'capitalpulse.account-export', version: 1, generatedAt: '2026-12-21T15:00:00.000Z', omitted: [], other: {} });
      expect(doc.profile).toMatchObject({ user_id: USER, first_name: 'Sam', email: 'acct-a@example.test' });

      const filled: Array<[string, unknown[]]> = [
        ['connections.plaid', doc.connections.plaid],
        ['connections.gmail', doc.connections.gmail],
        ['connections.brokers', doc.connections.brokers],
        ['connections.disconnected', doc.connections.disconnected],
        ['connections.indiaAccounts', doc.connections.indiaAccounts],
        ['connections.indiaIdentity', doc.connections.indiaIdentity],
        ['connections.widgetLinks', doc.connections.widgetLinks],
        ['connections.captureLinks', doc.connections.captureLinks],
        ['accounts.investment', doc.accounts.investment],
        ['accounts.bank', doc.accounts.bank],
        ['accounts.reportedTotals', doc.accounts.reportedTotals],
        ['portfolios', doc.portfolios],
        ['holdings', doc.holdings],
        ['watchlist', doc.watchlist],
        ['transactions.investment', doc.transactions.investment],
        ['transactions.mutualFund', doc.transactions.mutualFund],
        ['transactions.spending', doc.transactions.spending],
        ['categories.merchantOverrides', doc.categories.merchantOverrides],
        ['categories.custom', doc.categories.custom],
        ['categories.keywordRules', doc.categories.keywordRules],
        ['memories', doc.memories],
        ['chat.conversations', doc.chat.conversations],
        ['chat.messages', doc.chat.messages],
        ['chat.pendingActions', doc.chat.pendingActions],
        ['settings.insightPreferences', doc.settings.insightPreferences],
        ['settings.recurringCancelPlans', doc.settings.recurringCancelPlans],
        ['settings.statementMappings', doc.settings.statementMappings],
        ['settings.emailReviewRules', doc.settings.emailReviewRules],
        ['settings.emailParseTemplates', doc.settings.emailParseTemplates],
        ['history.portfolioSnapshots', doc.history.portfolioSnapshots],
        ['history.holdingSnapshots', doc.history.holdingSnapshots],
        ['history.aiUsage', doc.history.aiUsage],
        ['history.aiInsightRuns', doc.history.aiInsightRuns],
        ['imports.statements', doc.imports.statements],
        ['imports.positions', doc.imports.positions],
        ['imports.mutualFundFolios', doc.imports.mutualFundFolios],
        ['imports.statementJobs', doc.imports.statementJobs],
        ['imports.statementImports', doc.imports.statementImports],
        ['imports.statementImportFiles', doc.imports.statementImportFiles],
        ['imports.statementImportParts', doc.imports.statementImportParts],
        ['imports.emailAlerts', doc.imports.emailAlerts],
        ['imports.captureEvents', doc.imports.captureEvents],
        ['securities', doc.securities],
      ];
      for (const [name, rows] of filled) {
        expect([name, rows.length > 0]).toEqual([name, true]);
      }

      expect(doc.connections.plaid).toHaveLength(2);
      expect(doc.connections.plaid[0]).toMatchObject({ institution_name: expect.any(String), plaid_item_id: expect.any(String) });
      expect(doc.transactions.spending[0]).toMatchObject({ merchant_name: 'Example Grocer', amount: 42.1, transaction_date: '2026-12-05', category: 'groceries' });
      expect(doc.holdings[0]).toMatchObject({ symbol: 'ZACC.TO', shares: 10, security_id: securityId });
      expect(doc.securities).toEqual([expect.objectContaining({ id: securityId, symbol: SYMBOL, currency: 'CAD' })]);
      expect(doc.accounts.investment).toEqual([expect.objectContaining({ account_name: 'TFSA', mask: '4321' })]);
    });

    it('custom categories, keyword rules and saved email mappings have named sections', async () => {
      // A rule for everyone (user_id NULL) is not the caller's data.
      await c.query(`INSERT INTO category_keyword_rules (user_id, keyword, category) VALUES (NULL, $1, 'dining')`, [GLOBAL_KEYWORD]);
      const { doc, body } = await exportDoc();
      expect(doc.categories.custom).toEqual([
        { id: expect.any(Number), user_id: USER, key: 'c_pets', label: 'Pets', created_at: expect.any(String) },
      ]);
      expect(doc.categories.keywordRules).toEqual([
        { id: expect.any(Number), user_id: USER, keyword: 'EXAMPLE PET*', category: 'c_pets', priority: 5, created_at: expect.any(String) },
      ]);
      expect(body).not.toContain(GLOBAL_KEYWORD);
      expect(doc.settings.emailParseTemplates).toEqual([
        {
          id: expect.any(Number),
          user_id: USER,
          sender: 'alerts@bank.example.test',
          subject_key: 'you spent $# at a store',
          template: expect.objectContaining({ amount: { context: 'purchase of', nth: 0, index: 0 }, direction: 'debit', kind: 'purchase' }),
          created_at: expect.any(String),
          updated_at: expect.any(String),
        },
      ]);
      expect(doc.other).toEqual({});
    });

    it('never contains a token, secret, hash or encrypted value', async () => {
      const { doc, body } = await exportDoc();
      // 1. No seeded secret value anywhere in the document.
      expect(body).not.toContain(SECRET_MARK);
      expect(body).not.toContain('enc:v1:');
      for (const secret of [...seeded.plaidAccessTokens, seeded.googleRefreshToken]) expect(body).not.toContain(secret);

      // 2. No key that looks like a credential, at any depth of any table row.
      // (JSON columns keep their own content: chat messages are the user's text.)
      const bad: string[] = [];
      const visitRows = (path: string, value: unknown): void => {
        if (Array.isArray(value)) {
          for (const row of value) {
            if (row && typeof row === 'object') {
              for (const key of Object.keys(row as object)) if (SENSITIVE_COLUMN_RE.test(key)) bad.push(`${path}.${key}`);
            }
          }
        } else if (value && typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) visitRows(`${path}.${k}`, v);
        }
      };
      const { profile, ...sections } = doc;
      visitRows('', sections);
      for (const key of Object.keys(profile ?? {})) if (SENSITIVE_COLUMN_RE.test(key)) bad.push(`profile.${key}`);
      expect(bad).toEqual([]);

      // 3. The short-lived OAuth state table is not exported at all.
      expect(doc.other).toEqual({});
      expect(body).not.toContain('code_verifier');
    });

    it('every credential-like column in the schema is one the export refuses', async () => {
      // Guards the rule itself: any column of a per-user table whose stored
      // value is a credential must be matched by SENSITIVE_COLUMN_RE.
      const columns = await c.query<{ table_name: string; column_name: string; udt_name: string }>(
        `SELECT table_name, column_name, udt_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
        [[...(await listUserTables(c)), 'plaid_accounts']],
      );
      const exported = new Set<string>();
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) {
            exported.add(k);
            if (Array.isArray(v) || (v && typeof v === 'object')) walk(v);
          }
        }
      };
      const { doc } = await exportDoc();
      walk(doc);
      const leaked = columns.rows
        .filter((col) => /token|secret|password|encrypted|hash|verifier|cursor/i.test(col.column_name) || col.udt_name === 'bytea')
        .filter((col) => exported.has(col.column_name))
        // Token counts and expiry of chat/usage rows are not credentials but
        // are refused by name as well; nothing may slip through.
        .map((col) => `${col.table_name}.${col.column_name}`);
      expect(leaked).toEqual([]);
    });

    it("contains only the caller's rows", async () => {
      const { body } = await exportDoc();
      expect(body).not.toContain(OTHER);
      expect(body).not.toContain('acct-b');
      const other = await handleAccount(exp(OTHER), { db: asPool() });
      expect(other.body).not.toContain(USER);
      expect(other.body).not.toContain('acct-a@');
    });

    it('a table added later is exported under other with its secrets left out', async () => {
      await c.query(`CREATE TABLE ${FUTURE_TABLE} (id SERIAL PRIMARY KEY, user_id VARCHAR(255) NOT NULL, note TEXT, api_token TEXT, blob BYTEA)`);
      await c.query(`INSERT INTO ${FUTURE_TABLE} (user_id, note, api_token, blob) VALUES ($1, 'mine', $3, 'x'), ($2, 'theirs', $3, 'x')`, [USER, OTHER, `${SECRET_MARK}-future`]);
      const { doc, body } = await exportDoc();
      expect(doc.other).toEqual({ [FUTURE_TABLE]: [{ id: expect.any(Number), user_id: USER, note: 'mine' }] });
      expect(body).not.toContain(SECRET_MARK);
    });

    it('404 for a user with no account; 413 when even the trimmed document is too large', async () => {
      const none = await handleAccount(exp('user_account_test_missing'), { db: asPool() });
      expect(none.statusCode).toBe(404);
      const big = await handleAccount(exp(), { db: asPool(), maxExportBytes: 200 });
      expect(big.statusCode).toBe(413);
      expect(JSON.parse(big.body)).toMatchObject({ error: { code: 'EXPORT_TOO_LARGE' } });
    });

    it('drops the bulky optional sections first and names them', async () => {
      const doc = await buildAccountExport(c, USER, new Date('2026-12-21T15:00:00Z'));
      const full = Buffer.byteLength(JSON.stringify(doc), 'utf8');
      const { body, fits } = fitExport(doc, full - 1);
      expect(fits).toBe(true);
      const trimmed = JSON.parse(body) as AccountExport;
      expect(trimmed.omitted).toEqual(['history.holdingSnapshots']);
      expect(trimmed.history.holdingSnapshots).toEqual([]);
      expect(trimmed.transactions.spending).toHaveLength(1);
    });
  });

  describe('POST /account/delete', () => {
    it('revokes at the source, deletes every row, stores anonymous feedback, deletes the Clerk user last', async () => {
      const { deps, calls } = fakes();
      await c.query(`INSERT INTO category_keyword_rules (user_id, keyword, category) VALUES (NULL, $1, 'dining')`, [GLOBAL_KEYWORD]);
      const before = await countUserRows(c, OTHER);
      for (const table of ['user_categories', 'category_keyword_rules', 'gmail_parse_templates']) {
        expect([table, (await countUserRows(c, USER))[table], before[table]]).toEqual([table, 1, 1]);
      }
      const res = await handleAccount(
        del({ confirm: 'DELETE', reason: 'missing_features', comment: 'Write to acct-a@example.test, card 4520 1234 5678 9010. Needs budgets.' }),
        { db: asPool(), deletion: async () => deps },
      );
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        deleted: true,
        identityDeleted: true,
        sources: { plaid: { removed: 2, failed: 0 }, google: { revoked: 1, failed: 0 } },
      });

      // Source revocation used the real (decrypted) tokens, before Clerk.
      expect([...calls.plaidTokens].sort()).toEqual([...seeded.plaidAccessTokens].sort());
      expect(calls.googleTokens).toEqual([seeded.googleRefreshToken]);
      expect(calls.clerkUsers).toEqual([USER]);
      expect(calls.order[calls.order.length - 1]).toBe('clerk');
      expect(calls.order.filter((s) => s === 'clerk')).toHaveLength(1);

      // Nothing of the user is left, in any table.
      expect(await countUserRows(c, USER)).toEqual({});
      const accounts = await c.query(`SELECT 1 FROM plaid_accounts WHERE plaid_account_id = 'acct-acct-a'`);
      expect(accounts.rows).toHaveLength(0);
      // The other user is untouched.
      expect(await countUserRows(c, OTHER)).toEqual(before);
      // Custom categories, keyword rules and saved email mappings: gone for
      // this user only; the rule for everyone stays.
      for (const table of ['user_categories', 'category_keyword_rules', 'gmail_parse_templates']) {
        const left = await c.query<{ user_id: string | null }>(
          `SELECT user_id FROM ${table} WHERE user_id = ANY($1::text[]) ORDER BY user_id`,
          [[USER, OTHER]],
        );
        expect([table, left.rows.map((r) => r.user_id)]).toEqual([table, [OTHER]]);
      }
      const shared = await c.query(`SELECT 1 FROM category_keyword_rules WHERE user_id IS NULL AND keyword = $1`, [GLOBAL_KEYWORD]);
      expect(shared.rows).toHaveLength(1);
      // Shared reference data stays.
      expect((await c.query(`SELECT 1 FROM securities WHERE id = $1`, [securityId])).rows).toHaveLength(1);

      // Feedback: reason, comment, date. No id of the user, no time of day.
      const columns = await c.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'account_deletion_feedback' ORDER BY column_name`,
      );
      expect(columns.rows.map((r) => r.column_name)).toEqual(['comment', 'created_on', 'id', 'reason']);
      const feedback = await c.query<{ reason: string; comment: string; created_on: string }>(
        `SELECT reason, comment, created_on::text AS created_on FROM account_deletion_feedback`,
      );
      expect(feedback.rows).toHaveLength(1);
      expect(feedback.rows[0]!.reason).toBe('missing_features');
      expect(feedback.rows[0]!.comment).toBe('Write to [email], card [number]. Needs budgets.');
      expect(feedback.rows[0]!.created_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(JSON.stringify(feedback.rows)).not.toContain(USER);

      // Logs carry no token and no user id.
      const logged = JSON.stringify(quiet.flatMap((s) => s.mock.calls));
      expect(logged).not.toContain(SECRET_MARK);
      expect(logged).not.toContain(USER);
    });

    it('is idempotent: a second call finds nothing, stores no second feedback, and still succeeds', async () => {
      const first = fakes();
      await handleAccount(del({ confirm: 'DELETE', reason: 'other' }), { db: asPool(), deletion: async () => first.deps });
      const second = fakes({ clerk: 'not_found' });
      const res = await handleAccount(del({ confirm: 'DELETE', reason: 'other', comment: 'again' }), { db: asPool(), deletion: async () => second.deps });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        deleted: true,
        identityDeleted: true,
        sources: { plaid: { removed: 0, failed: 0 }, google: { revoked: 0, failed: 0 } },
      });
      expect(second.calls.plaidTokens).toEqual([]);
      expect(second.calls.googleTokens).toEqual([]);
      expect(second.calls.clerkUsers).toEqual([USER]);
      expect((await c.query(`SELECT 1 FROM account_deletion_feedback`)).rows).toHaveLength(1);
    });

    it('no feedback row when neither reason nor comment is given', async () => {
      const { deps } = fakes();
      await handleAccount(del({ confirm: 'DELETE' }), { db: asPool(), deletion: async () => deps });
      expect(await countUserRows(c, USER)).toEqual({});
      expect((await c.query(`SELECT 1 FROM account_deletion_feedback`)).rows).toHaveLength(0);
    });

    it('a third party that cannot be reached does not stop the deletion', async () => {
      const { deps, calls } = fakes({ plaidFails: true, googleStatus: 503 });
      const res = await handleAccount(del({ confirm: 'DELETE' }), { db: asPool(), deletion: async () => deps });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        deleted: true,
        identityDeleted: true,
        sources: { plaid: { removed: 0, failed: 2 }, google: { revoked: 0, failed: 1 } },
      });
      expect(await countUserRows(c, USER)).toEqual({});
      expect(calls.clerkUsers).toEqual([USER]);
      // The owner can find the item to remove by hand; the token is not logged.
      const logged = JSON.stringify(quiet.flatMap((s) => s.mock.calls));
      expect(logged).toContain('item-acct-a-1');
      expect(logged).not.toContain(SECRET_MARK);
    });

    it('Plaid not configured, an item already gone, a grant already revoked', async () => {
      const gone = fakes({ googleStatus: 400 });
      gone.deps.plaid = {
        itemRemove: async () => {
          throw Object.assign(new Error('gone'), { response: { data: { error_code: 'ITEM_NOT_FOUND' } } });
        },
      };
      const res = await handleAccount(del({ confirm: 'DELETE' }), { db: asPool(), deletion: async () => gone.deps });
      expect(JSON.parse(res.body).sources).toEqual({ plaid: { removed: 2, failed: 0 }, google: { revoked: 1, failed: 0 } });

      await reseed();
      const none = fakes();
      none.deps.plaid = null;
      const res2 = await handleAccount(del({ confirm: 'DELETE' }), { db: asPool(), deletion: async () => none.deps });
      expect(JSON.parse(res2.body).sources.plaid).toEqual({ removed: 0, failed: 2 });
      expect(await countUserRows(c, USER)).toEqual({});
    });

    it('Clerk failing leaves identityDeleted false; repeating the request finishes the job', async () => {
      const failing = fakes({ clerk: 'failed' });
      const res = await handleAccount(del({ confirm: 'DELETE', reason: 'privacy_concerns' }), { db: asPool(), deletion: async () => failing.deps });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ deleted: true, identityDeleted: false });
      expect(await countUserRows(c, USER)).toEqual({});

      const retry = fakes();
      const again = await handleAccount(del({ confirm: 'DELETE', reason: 'privacy_concerns' }), { db: asPool(), deletion: async () => retry.deps });
      expect(JSON.parse(again.body)).toMatchObject({ deleted: true, identityDeleted: true });
      expect(retry.calls.clerkUsers).toEqual([USER]);
      expect((await c.query(`SELECT 1 FROM account_deletion_feedback`)).rows).toHaveLength(1);
    });

    it('a failure while deleting rows changes nothing and never reaches Clerk', async () => {
      const { deps, calls } = fakes();
      const before = await countUserRows(c, USER);
      const failingPool: SpendingPool = {
        query: (text, values) => pool.query(text, values as unknown[]) as Promise<{ rows: unknown[] }>,
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              if (/DELETE FROM "users"/.test(text)) throw new Error('boom');
              return client.query(text, values) as Promise<{ rows: unknown[] }>;
            },
            release: () => client.release(),
          };
        },
      };
      const res = await handleAccount(del({ confirm: 'DELETE', reason: 'other' }), { db: failingPool, deletion: async () => deps });
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'INTERNAL' } });
      expect(await countUserRows(c, USER)).toEqual(before);
      expect(calls.clerkUsers).toEqual([]);
      expect((await c.query(`SELECT 1 FROM account_deletion_feedback`)).rows).toHaveLength(0);
    });

    it('a table added later is cleaned with no code change, even without a foreign key', async () => {
      await c.query(`CREATE TABLE ${FUTURE_TABLE} (id SERIAL PRIMARY KEY, user_id VARCHAR(255) NOT NULL, note TEXT)`);
      await c.query(`INSERT INTO ${FUTURE_TABLE} (user_id, note) VALUES ($1, 'mine'), ($2, 'theirs')`, [USER, OTHER]);
      const { deps } = fakes();
      const res = await handleAccount(del({ confirm: 'DELETE' }), { db: asPool(), deletion: async () => deps });
      expect(res.statusCode).toBe(200);
      const left = await c.query<{ user_id: string }>(`SELECT user_id FROM ${FUTURE_TABLE}`);
      expect(left.rows.map((r) => r.user_id)).toEqual([OTHER]);
    });
  });
});
