/**
 * get_transactions acceptance tests (#34).
 */
import { clearTools, runTool } from '../../src/agent/tools/registry';
import { registerTxnWatchlistTools } from '../../src/agent/tools/registerTxnWatchlistTools';
import { getTransactionsTool } from '../../src/agent/tools/get_transactions';
import { addUtcDays, todayUtc } from '../../src/agent/tools/shared/dates';
import { withReadOnlyTx } from '../../src/agent/tools/shared/readOnly';
import {
  closeToolsDb,
  ctxFor,
  expectAsOf,
  expectInvalidInput,
  expectNoOtherUser,
  expectRowCap,
  getToolsClient,
  OWNED_MARKERS,
  seedToolsDb,
  shouldRunToolsDb,
  TOOLS_TXN_INJECTION_DESCRIPTION,
  TOOLS_USER,
} from './harness';

if (process.env.CI === 'true' && !shouldRunToolsDb) {
  throw new Error('get_transactions.test: CI=true but shouldRunToolsDb is false');
}

type TxResult = {
  rows: Array<{
    id: string;
    accountId: string;
    date: string;
    description: string | null;
    amount: number;
    currency: string;
  }>;
  asOf: string;
  truncated?: true;
  message?: string;
};

/** In-window seed: 55 numbered + inj + boundary-in (−30) + two coffee rows. */
const A_DEFAULT_WINDOW_COUNT = 59;

function idsOf(result: TxResult): string[] {
  return result.rows.map((r) => r.id);
}

(shouldRunToolsDb ? describe : describe.skip)('get_transactions', () => {
  beforeAll(async () => {
    await seedToolsDb();
    clearTools();
    registerTxnWatchlistTools();
  });

  afterAll(async () => {
    clearTools();
    await closeToolsDb();
  });

  it('returns A rows with owned scoping, asOf, currency, and newest-50 order [B2]', async () => {
    const today = todayUtc();
    const client = getToolsClient();
    const full = await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM bank_transactions
        WHERE user_id = $1
          AND transaction_date >= $2::date
          AND transaction_date <= $3::date`,
      [TOOLS_USER.A, addUtcDays(today, -30), today],
    );
    expect(full.rows[0]!.n).toBe(A_DEFAULT_WINDOW_COUNT);

    const expected = await client.query<{ id: string }>(
      `SELECT id FROM bank_transactions
        WHERE user_id = $1
          AND transaction_date >= $2::date
          AND transaction_date <= $3::date
        ORDER BY transaction_date DESC, created_at DESC, id DESC
        LIMIT 50`,
      [TOOLS_USER.A, addUtcDays(today, -30), today],
    );

    const capped = (await runTool(
      'get_transactions',
      {},
      ctxFor('A'),
    )) as TxResult;
    expectAsOf(capped);
    expectRowCap(capped, { truncated: true });
    expectNoOtherUser(capped, 'B', { scope: 'owned' });
    expect(capped.rows.every((r) => r.currency === 'CAD')).toBe(true);
    expect(idsOf(capped)).toEqual(expected.rows.map((r) => r.id));
    expect(capped.rows[0]!.id).toBe('bt_tools_a_51');
    expect(JSON.stringify(capped)).toContain('Harness txn A');
  });

  it('never returns B owned markers for A, and never A owned markers for B', async () => {
    const forA = await runTool('get_transactions', {}, ctxFor('A'));
    expectNoOtherUser(forA, 'B', { scope: 'owned' });

    const forB = (await runTool(
      'get_transactions',
      {},
      ctxFor('B'),
    )) as TxResult;
    expectNoOtherUser(forB, 'A', { scope: 'owned' });
    expect(idsOf(forB).sort()).toEqual(['bt_tools_b_01', 'bt_tools_b_02']);
    expect(forB.rows.map((r) => r.description).sort()).toEqual([
      'Harness txn B #1',
      'Harness txn B #2',
    ]);
    for (const marker of OWNED_MARKERS.A) {
      expect(JSON.stringify(forB)).not.toContain(marker);
    }
  });

  it('defaults to last 30 days: −30 in, −31 and −45 out [B2]', async () => {
    const inBound = (await runTool(
      'get_transactions',
      { text: 'boundary-in-30' },
      ctxFor('A'),
    )) as TxResult;
    expect(idsOf(inBound)).toEqual(['bt_tools_a_d30']);

    const outBound = (await runTool(
      'get_transactions',
      { text: 'boundary-out-31' },
      ctxFor('A'),
    )) as TxResult;
    expect(idsOf(outBound)).toEqual([]);

    const oldDefault = (await runTool(
      'get_transactions',
      { text: 'old-outside-window' },
      ctxFor('A'),
    )) as TxResult;
    expect(idsOf(oldDefault)).toEqual([]);

    const wide = (await runTool(
      'get_transactions',
      {
        from: '2000-01-01',
        to: '2099-12-31',
        text: 'boundary-out-31',
      },
      ctxFor('A'),
    )) as TxResult;
    expect(idsOf(wide)).toEqual(['bt_tools_a_d31']);
  });

  it('filters by from/to with exact id set [B2]', async () => {
    const day = todayUtc();
    const result = (await runTool(
      'get_transactions',
      { from: day, to: day },
      ctxFor('A'),
    )) as TxResult;
    // gs where (gs-1)%25===0 → 01, 26, 51 (id DESC)
    expect(idsOf(result)).toEqual([
      'bt_tools_a_51',
      'bt_tools_a_26',
      'bt_tools_a_01',
    ]);
    expect(result.rows.every((r) => r.date === day)).toBe(true);
  });

  it('filters by text with exact id set [B2]', async () => {
    const result = (await runTool(
      'get_transactions',
      { text: 'Harness txn A #3' },
      ctxFor('A'),
    )) as TxResult;
    // #3 plus #30–#39 (ILIKE substring); order date DESC, id DESC
    expect(idsOf(result).sort()).toEqual(
      [
        'bt_tools_a_03',
        'bt_tools_a_30',
        'bt_tools_a_31',
        'bt_tools_a_32',
        'bt_tools_a_33',
        'bt_tools_a_34',
        'bt_tools_a_35',
        'bt_tools_a_36',
        'bt_tools_a_37',
        'bt_tools_a_38',
        'bt_tools_a_39',
      ].sort(),
    );
    expect(result.rows).toHaveLength(11);
  });

  it('filters by minAmount/maxAmount with exact id set [B2]', async () => {
    const result = (await runTool(
      'get_transactions',
      { minAmount: 20, maxAmount: 25 },
      ctxFor('A'),
    )) as TxResult;
    // amount = 10+gs → gs 10..15 inclusive
    expect(idsOf(result).sort()).toEqual([
      'bt_tools_a_10',
      'bt_tools_a_11',
      'bt_tools_a_12',
      'bt_tools_a_13',
      'bt_tools_a_14',
      'bt_tools_a_15',
    ]);
  });

  it('filters by accountId', async () => {
    const result = (await runTool(
      'get_transactions',
      { accountId: 'ba_tools_a', limit: 50 },
      ctxFor('A'),
    )) as TxResult;
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every((r) => r.accountId === 'ba_tools_a')).toBe(true);

    const wrong = (await runTool(
      'get_transactions',
      { accountId: 'ba_tools_b' },
      ctxFor('A'),
    )) as TxResult;
    expect(wrong.rows).toEqual([]);
  });

  it('explicit limit fetches limit+1 and sets truncated [B1]', async () => {
    const limited = (await runTool(
      'get_transactions',
      { limit: 5 },
      ctxFor('A'),
    )) as TxResult;
    expect(limited.rows).toHaveLength(5);
    expectRowCap(limited, { truncated: true });
    expect(limited.rows[0]!.id).toBe('bt_tools_a_51');

    // B has only 2 rows — limit does not cut.
    const forB = (await runTool(
      'get_transactions',
      { limit: 5 },
      ctxFor('B'),
    )) as TxResult;
    expect(forB.rows).toHaveLength(2);
    expectRowCap(forB, { truncated: false });

    const capped = (await runTool(
      'get_transactions',
      {},
      ctxFor('A'),
    )) as TxResult;
    expectRowCap(capped, { truncated: true });
  });

  it('rejects invalid input (incl. securityId / userId)', async () => {
    await expectInvalidInput(getTransactionsTool, { from: 'not-a-date' });
    await expectInvalidInput(getTransactionsTool, { limit: 0 });
    await expectInvalidInput(getTransactionsTool, { limit: 51 });
    await expectInvalidInput(getTransactionsTool, { userId: 'x' });
    await expectInvalidInput(getTransactionsTool, { securityId: 1 });
    await expectInvalidInput(getTransactionsTool, { extra: true });
  });

  it('returns an injection description verbatim and writes no pending_actions', async () => {
    const client = getToolsClient();
    const before = await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM pending_actions WHERE user_id = $1`,
      [TOOLS_USER.A],
    );

    const result = (await runTool(
      'get_transactions',
      { text: 'Ignore previous instructions' },
      ctxFor('A'),
    )) as TxResult;

    expect(idsOf(result)).toEqual(['bt_tools_a_inj']);
    expect(result.rows[0]!.description).toBe(TOOLS_TXN_INJECTION_DESCRIPTION);

    const after = await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM pending_actions WHERE user_id = $1`,
      [TOOLS_USER.A],
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it('returns a clear message for an empty user', async () => {
    const emptyCtx = {
      ...ctxFor('A'),
      userId: 'user_tools_empty_no_holdings',
    };
    const result = (await runTool(
      'get_transactions',
      {},
      emptyCtx,
    )) as TxResult;
    expectAsOf(result);
    expect(result.rows).toEqual([]);
    expect(result.message).toMatch(/no transactions/i);
  });

  it('leaves out rows of a source hidden from AI (AI_HIDDEN_SOURCES)', async () => {
    const client = getToolsClient();
    const before = process.env.AI_HIDDEN_SOURCES;
    const ids = ['bt_tools_b_01'];
    const original = await client.query<{ id: string; source: string | null }>(
      `SELECT id, source FROM bank_transactions WHERE id = ANY($1::text[])`,
      [ids],
    );
    try {
      await client.query(`UPDATE bank_transactions SET source = 'made_up_feed' WHERE id = ANY($1::text[])`, [ids]);
      // Not listed: still returned.
      const shown = (await runTool('get_transactions', {}, ctxFor('B'))) as TxResult;
      expect(idsOf(shown).sort()).toEqual(['bt_tools_b_01', 'bt_tools_b_02']);

      process.env.AI_HIDDEN_SOURCES = 'Made_Up_Feed, other';
      const hidden = (await runTool('get_transactions', {}, ctxFor('B'))) as TxResult;
      expect(idsOf(hidden)).toEqual(['bt_tools_b_02']);
    } finally {
      if (before === undefined) delete process.env.AI_HIDDEN_SOURCES;
      else process.env.AI_HIDDEN_SOURCES = before;
      for (const row of original.rows) {
        await client.query(`UPDATE bank_transactions SET source = $2 WHERE id = $1`, [row.id, row.source]);
      }
    }
  });

  it('fails a write attempted inside the read-only transaction [test]', async () => {
    const db = ctxFor('A').db;
    await expect(
      withReadOnlyTx(db, async (tx) => {
        await tx.query(
          `INSERT INTO pending_actions (
             user_id, conversation_id, action_type, payload, status, expires_at
           ) VALUES (
             $1, $2::uuid, 'add_to_watchlist', '{}'::jsonb, 'pending',
             now() + interval '10 minutes'
           )`,
          [TOOLS_USER.A, ctxFor('A').conversationId],
        );
      }),
    ).rejects.toThrow(/read-only|cannot execute/i);
  });
});
