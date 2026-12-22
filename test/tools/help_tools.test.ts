/** Live product-help tools and the help-search guardrails. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EMBEDDING_DIMS, setEmbedderForTests } from '../../src/agent/kb/embed';
import { ingestKnowledge } from '../../src/agent/kb/ingest';
import { clearInstitutionCache, mapInstitutionRow } from '../../src/agent/institutions/catalog';
import { getConnectionStatusHandler } from '../../src/agent/tools/get_connection_status';
import {
  getSupportedInstitutionsHandler,
  matchesInstitution,
} from '../../src/agent/tools/get_supported_institutions';
import { NO_ARTICLE_MESSAGE, searchKnowledgeTool } from '../../src/agent/tools/search_knowledge';
import { closeToolsDb, ctxFor, getToolsClient, mockCtx, seedToolsDb, shouldRunToolsDb, TOOLS_USER } from './harness';

const FLAGS = ['GMAIL_OAUTH_ENABLED', 'SPENDING_CAPTURE_ENABLED', 'QUESTRADE_ENABLED'];
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const flag of FLAGS) delete process.env[flag];
  clearInstitutionCache();
});
afterEach(() => {
  jest.restoreAllMocks();
  setEmbedderForTests(null);
  for (const flag of FLAGS) delete process.env[flag];
});

const bank = (over: Record<string, unknown> = {}) => ({
  id: 'x',
  name: 'Example Bank',
  group_key: 'ca-banks',
  connect_method: 'plaid-spending',
  aliases: ['EXB'],
  gmail_senders: ['alerts@example.com'],
  statement_steps: [],
  ...over,
});
const withRows = (rows: unknown[]) =>
  mockCtx({ db: { query: async (sql: string) => ({ rows: /FROM institutions/.test(sql) ? rows : [] }) } });

describe('get_supported_institutions', () => {
  it('matches whole words in names and aliases', () => {
    const row = mapInstitutionRow(bank({ name: 'TD Canada Trust', aliases: ['TD'] }));
    expect(matchesInstitution(row, 'td')).toBe(true);
    expect(matchesInstitution(row, 'my TD credit card')).toBe(true);
    expect(matchesInstitution(row, 'Foo Ltd')).toBe(false);
    expect(matchesInstitution(row, '!!')).toBe(false);
  });

  it('knows a bank that was only added as a table row, and never returns sender addresses', async () => {
    const result = await getSupportedInstitutionsHandler({ name: 'example bank' }, withRows([bank()]));
    expect(result).toMatchObject({ found: true, institutions: [{ name: 'Example Bank', kind: 'bank or card' }] });
    expect(JSON.stringify(result)).not.toContain('alerts@example.com');
  });

  it('offers a fallback only when its feature is on', async () => {
    const ways = async () =>
      JSON.stringify(await getSupportedInstitutionsHandler({ name: 'exb' }, withRows([bank()])));
    expect(await ways()).not.toContain('Gmail alert emails');
    process.env.GMAIL_OAUTH_ENABLED = 'true';
    clearInstitutionCache();
    expect(await ways()).toContain('Gmail alert emails');
  });

  it('does not claim support for an unlisted name', async () => {
    const result = await getSupportedInstitutionsHandler({ name: 'Nowhere Bank Of Mars' }, withRows([bank()]));
    expect(result).toMatchObject({ found: false, message: expect.stringContaining('Do not say it is supported') });
  });
});

describe('search_knowledge guardrails', () => {
  const run = (row: Record<string, unknown>) => {
    setEmbedderForTests(async () => new Array<number>(EMBEDDING_DIMS).fill(0));
    const ctx = mockCtx({ db: { query: async (sql: string) => ({ rows: /similarity/.test(sql) ? [row] : /chunk_index/.test(sql) ? [{ content: 'Lists' }] : [] }) } });
    return searchKnowledgeTool.handler({ query: 'q' }, ctx);
  };
  const row = { title: 'Connecting Questrade', status: 'supported', feature: 'questrade', content: 'Steps' };

  it('returns nothing, with an instruction, when the closest article is unrelated', async () => {
    expect(await run({ ...row, similarity: 0.05 })).toEqual({
      chunks: [],
      message: NO_ARTICLE_MESSAGE,
      supportSummary: 'Lists',
    });
  });

  it('says when a documented feature is switched off', async () => {
    expect(await run({ ...row, similarity: 0.6 })).toMatchObject({
      chunks: [{ status: 'supported', switchedOff: expect.stringContaining('not switched on') }],
    });
    process.env.QUESTRADE_ENABLED = 'true';
    expect(JSON.stringify(await run({ ...row, similarity: 0.6 }))).not.toContain('switchedOff');
  });
});

(shouldRunToolsDb ? describe : describe.skip)('help tools on Postgres', () => {
  beforeAll(async () => {
    await seedToolsDb();
  });
  afterAll(async () => {
    await getToolsClient().query(`DELETE FROM plaid_items WHERE plaid_item_id LIKE 'help-test-%'`);
    await getToolsClient().query(`DELETE FROM kb_documents`);
    await closeToolsDb();
  });

  it('reports only the caller\'s links, with what to do and no secrets', async () => {
    await getToolsClient().query(
      `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, access_token, status, error_code, products)
       VALUES ($1, 'help-test-1', 'Mine', 'secret-token', 'login_required', 'ITEM_LOGIN_REQUIRED', '{transactions}'),
              ($2, 'help-test-2', 'Theirs', 'secret-token', 'active', NULL, '{investments}')`,
      [TOOLS_USER.A, TOOLS_USER.B],
    );
    const result = (await getConnectionStatusHandler({}, ctxFor('A'))) as {
      connections: Array<Record<string, unknown>>;
      optionalFeatures: unknown[];
    };
    expect(result.connections).toContainEqual(
      expect.objectContaining({ name: 'Mine', feeds: 'spending', status: 'Sign-in needed' }),
    );
    expect(result.optionalFeatures).toContainEqual({ feature: 'Questrade API connection', switchedOn: false });
    expect(JSON.stringify(result)).not.toMatch(/Theirs|secret-token|ITEM_LOGIN_REQUIRED/);
  });

  it('returns the not-supported list for any question, whatever ranks', async () => {
    const client = getToolsClient();
    const db = { query: (sql: string, values?: unknown[]) => client.query(sql, values) };
    // Every section but the Spending ones points away from the question.
    const embed = async (text: string) => {
      const vector = new Array<number>(EMBEDDING_DIMS).fill(0);
      vector[/spending page|QUESTION/i.test(text) ? 0 : 1] = 1;
      return vector;
    };
    // Unchanged articles are skipped, so drop any left by another suite's embedder.
    await client.query(`DELETE FROM kb_documents`);
    await ingestKnowledge(db, path.join(__dirname, '../../kb'), embed);
    setEmbedderForTests(embed);
    const result = (await searchKnowledgeTool.handler({ query: 'QUESTION' }, ctxFor('A'))) as {
      chunks: Array<{ title: string }>;
      supportSummary: string;
    };
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.supportSummary).toMatch(/## Not supported[\s\S]*Budgets/);
    expect(result.supportSummary).toContain('## Partly supported');
    expect(result.chunks.map((chunk) => chunk.title)).not.toContain('What CapitalPulse supports and does not support');
    await client.query(`DELETE FROM kb_documents`);
  });

  it('embeds only changed articles and removes deleted ones', async () => {
    const client = getToolsClient();
    // Hide connect(): a single client is already dedicated, not a pool.
    const db = { query: (sql: string, values?: unknown[]) => client.query(sql, values) };
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kb-'));
    const embed = jest.fn(async () => [1, ...new Array<number>(EMBEDDING_DIMS - 1).fill(0)]);
    const slugs = async () =>
      (await client.query(`SELECT slug FROM kb_documents ORDER BY slug`)).rows.map((r) => r.slug);
    try {
      await writeFile(path.join(dir, 'a.md'), '# A\n\nOne');
      await writeFile(path.join(dir, 'b.md'), '# B\n\nTwo');
      await ingestKnowledge(db, dir, embed);
      expect(await slugs()).toEqual(['a', 'b']);

      embed.mockClear();
      expect(await ingestKnowledge(db, dir, embed)).toEqual({ documents: 2, chunks: 2, updated: 0, removed: 0 });
      expect(embed).not.toHaveBeenCalled();

      await writeFile(path.join(dir, 'a.md'), '# A\n\nOne, changed');
      await rm(path.join(dir, 'b.md'));
      expect(await ingestKnowledge(db, dir, embed)).toMatchObject({ updated: 1, removed: 1 });
      expect(await slugs()).toEqual(['a']);

      await rm(path.join(dir, 'a.md'));
      await expect(ingestKnowledge(db, dir, embed)).rejects.toThrow('No help articles');
      expect(await slugs()).toEqual(['a']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
