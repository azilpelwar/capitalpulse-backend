/**
 * Self-test: prove tools_seed.sql / cleanup / expectNoOtherUser markers.
 */
import { z } from 'zod';
import { clearTools, registerTool, runTool } from '../../src/agent/tools/registry';
import { toolResult } from '../../src/agent/tools/result';
import { todayUtc } from '../../src/agent/tools/shared/dates';
import {
  cleanupToolsDb,
  closeToolsDb,
  ctxFor,
  expectAsOf,
  expectInvalidInput,
  expectNoOtherUser,
  expectRowCap,
  FX_GAP_GT_5_DATE,
  FX_GAP_LE_5_DATE,
  getToolsClient,
  makeDummyTool,
  seedToolsDb,
  shouldRunToolsDb,
  GLOBAL_MARKERS,
  OWNED_MARKERS,
  TOOLS_AS_OF,
  TOOLS_B_DISTINCTIVE_VALUE,
  TOOLS_HARNESS_SYMBOLS,
  TOOLS_SYMBOL,
  TOOLS_USER,
} from './harness';

describe('expectNoOtherUser markers (unit)', () => {
  it('owned scope ignores global ticker leaks (BONLY / TAAPL)', () => {
    // Global securities markers are NOT in the owned set.
    expect(() =>
      expectNoOtherUser({ rows: [{ symbol: 'BONLY' }] }, 'B', {
        scope: 'owned',
      }),
    ).not.toThrow();
    expect(() =>
      expectNoOtherUser({ rows: [{ symbol: 'TAAPL' }] }, 'A', {
        scope: 'owned',
      }),
    ).not.toThrow();
  });

  it('owned scope throws when a B bank/txn marker leaks into an A result', () => {
    expect(() =>
      expectNoOtherUser(
        { rows: [{ description: 'Harness txn B #1' }] },
        'B',
        { scope: 'owned' },
      ),
    ).toThrow();
    expect(() =>
      expectNoOtherUser({ rows: [{ bank: 'Harness Bank B' }] }, 'B'),
    ).toThrow();
  });

  it('owned scope throws when an A bank/txn marker leaks into a B result', () => {
    expect(() =>
      expectNoOtherUser(
        { rows: [{ description: 'Harness txn A #3' }] },
        'A',
        { scope: 'owned' },
      ),
    ).toThrow();
  });

  it('scope=all also catches global ticker markers', () => {
    expect(() =>
      expectNoOtherUser({ rows: [{ symbol: 'BONLY' }] }, 'B', {
        scope: 'all',
      }),
    ).toThrow();
    expect(() =>
      expectNoOtherUser({ rows: [{ symbol: 'TAAPL' }] }, 'A', {
        scope: 'all',
      }),
    ).toThrow();
  });

  it('passes when the other user owned markers are absent', () => {
    expect(() =>
      expectNoOtherUser({ rows: [{ symbol: 'TAAPL' }], asOf: TOOLS_AS_OF }, 'B'),
    ).not.toThrow();
    expect(() =>
      expectNoOtherUser({ rows: [{ symbol: 'BONLY' }], asOf: TOOLS_AS_OF }, 'A'),
    ).not.toThrow();
  });

  it('exports distinctive B holding value', () => {
    expect(TOOLS_B_DISTINCTIVE_VALUE).toBe(777777.77);
  });
});

(shouldRunToolsDb ? describe : describe.skip)(
  'tools harness seed self-test',
  () => {
    beforeAll(async () => {
      await seedToolsDb();
    });

    afterAll(async () => {
      await closeToolsDb();
    });

    it('has users A and B', async () => {
      const client = getToolsClient();
      const result = await client.query(
        `SELECT user_id FROM users
          WHERE user_id IN ($1, $2)
          ORDER BY user_id`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(result.rows.map((r) => r.user_id)).toEqual([
        TOOLS_USER.A,
        TOOLS_USER.B,
      ]);
    });

    it('has holdings in USD, CAD, and INR for user A', async () => {
      const client = getToolsClient();
      const result = await client.query(
        `SELECT DISTINCT currency FROM holdings WHERE user_id = $1 ORDER BY 1`,
        [TOOLS_USER.A],
      );
      expect(result.rows.map((r) => r.currency)).toEqual(['CAD', 'INR', 'USD']);
    });

    it('B holding market value is the distinctive fixture amount', async () => {
      const client = getToolsClient();
      const result = await client.query(
        `SELECT current_value::float8 AS v FROM holdings
          WHERE user_id = $1 AND symbol = $2`,
        [TOOLS_USER.B, TOOLS_SYMBOL.BONLY],
      );
      expect(result.rows).toHaveLength(1);
      expect(Number(result.rows[0].v)).toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE, 2);
    });

    it('has fx_rates for every USD/CAD/INR pair on as-of', async () => {
      const client = getToolsClient();
      const result = await client.query(
        `SELECT base, quote FROM fx_rates
          WHERE source = 'tools_seed' AND rate_date = $1
          ORDER BY base, quote`,
        [TOOLS_AS_OF],
      );
      const pairs = result.rows.map((r) => `${r.base}->${r.quote}`);
      expect(pairs).toEqual(
        expect.arrayContaining([
          'USD->CAD',
          'USD->INR',
          'CAD->USD',
          'INR->USD',
          'CAD->INR',
          'INR->CAD',
        ]),
      );
      expect(pairs).toHaveLength(6);
    });

    it('has a ≤5-day FX gap and a >5-day FX gap for USD→CAD', async () => {
      const client = getToolsClient();

      const onGapLe5 = await client.query(
        `SELECT 1 FROM fx_rates
          WHERE base = 'USD' AND quote = 'CAD' AND rate_date = $1`,
        [FX_GAP_LE_5_DATE],
      );
      expect(onGapLe5.rows).toHaveLength(0);

      const lookbackLe5 = await client.query(
        `SELECT rate_date::text AS d, ($1::date - rate_date) AS age
           FROM fx_rates
          WHERE base = 'USD' AND quote = 'CAD' AND rate_date < $1::date
          ORDER BY rate_date DESC
          LIMIT 1`,
        [FX_GAP_LE_5_DATE],
      );
      expect(Number(lookbackLe5.rows[0].age)).toBeLessThanOrEqual(5);
      expect(Number(lookbackLe5.rows[0].age)).toBeGreaterThan(0);

      const onGapGt5 = await client.query(
        `SELECT 1 FROM fx_rates
          WHERE base = 'USD' AND quote = 'CAD' AND rate_date = $1`,
        [FX_GAP_GT_5_DATE],
      );
      expect(onGapGt5.rows).toHaveLength(0);

      const lookbackGt5 = await client.query(
        `SELECT rate_date::text AS d, ($1::date - rate_date) AS age
           FROM fx_rates
          WHERE base = 'USD' AND quote = 'CAD' AND rate_date < $1::date
          ORDER BY rate_date DESC
          LIMIT 1`,
        [FX_GAP_GT_5_DATE],
      );
      expect(Number(lookbackGt5.rows[0].age)).toBeGreaterThan(5);
    });

    it('has holding edge cases: no price, null security_id, ETF, INE Unclassified, unknown cost', async () => {
      const client = getToolsClient();

      const noPrice = await client.query(
        `SELECT symbol, current_price, security_id FROM holdings
          WHERE user_id = $1 AND symbol = $2`,
        [TOOLS_USER.A, TOOLS_SYMBOL.NOPRICE],
      );
      expect(noPrice.rows).toHaveLength(1);
      expect(noPrice.rows[0].current_price).toBeNull();

      const orphan = await client.query(
        `SELECT symbol, security_id FROM holdings
          WHERE user_id = $1 AND symbol = $2`,
        [TOOLS_USER.A, TOOLS_SYMBOL.ORPHAN],
      );
      expect(orphan.rows).toHaveLength(1);
      expect(orphan.rows[0].security_id).toBeNull();

      const etf = await client.query(
        `SELECT s.symbol, s.asset_type FROM holdings h
          JOIN securities s ON s.id = h.security_id
         WHERE h.user_id = $1 AND s.asset_type = 'ETF'`,
        [TOOLS_USER.A],
      );
      expect(etf.rows.length).toBeGreaterThanOrEqual(1);
      expect(etf.rows[0].symbol).toBe(TOOLS_SYMBOL.VTI);

      const ine = await client.query(
        `SELECT s.symbol, s.market, s.sector, s.isin FROM holdings h
          JOIN securities s ON s.id = h.security_id
         WHERE h.user_id = $1 AND s.market = 'IN' AND s.sector = 'Unclassified'`,
        [TOOLS_USER.A],
      );
      expect(ine.rows).toHaveLength(1);
      expect(ine.rows[0].symbol).toBe(TOOLS_SYMBOL.INEUNC);
      expect(ine.rows[0].isin).toBe('INETOOLS0001');

      const flat = await client.query(
        `SELECT symbol, average_price, total_invested FROM holdings
          WHERE user_id = $1 AND symbol = $2`,
        [TOOLS_USER.A, TOOLS_SYMBOL.FLAT],
      );
      expect(flat.rows).toHaveLength(1);
      // Unknown cost as the writers store it: average_price 0, total_invested NULL.
      expect(Number(flat.rows[0].average_price)).toBe(0);
      expect(flat.rows[0].total_invested).toBeNull();
    });

    it('has one symbol listed on two exchanges (TSHOP)', async () => {
      const client = getToolsClient();
      const result = await client.query(
        `SELECT market, exchange FROM securities
          WHERE symbol = $1
          ORDER BY market`,
        [TOOLS_SYMBOL.SHOP],
      );
      expect(result.rows).toEqual([
        { market: 'CA', exchange: 'TSX' },
        { market: 'US', exchange: 'NYSE' },
      ]);
    });

    it('has 55+ bank transactions (cap fixture) and exact watchlist rows', async () => {
      const client = getToolsClient();
      const tx = await client.query(
        `SELECT COUNT(*)::int AS n FROM bank_transactions WHERE user_id = $1`,
        [TOOLS_USER.A],
      );
      // 55 numbered + inj + d30 + d31 + old + two coffee rows
      expect(tx.rows[0].n).toBe(61);

      // N19: seed "today" row must match Node todayUtc() (UTC), not session CURRENT_DATE.
      const todayRow = await client.query(
        `SELECT transaction_date::text AS d FROM bank_transactions WHERE id = $1`,
        ['bt_tools_a_01'],
      );
      expect(todayRow.rows[0].d).toBe(todayUtc());

      const inWindow = await client.query(
        `SELECT COUNT(*)::int AS n FROM bank_transactions
          WHERE user_id = $1
            AND transaction_date >= (now() AT TIME ZONE 'UTC')::date - INTERVAL '30 days'
            AND transaction_date <= (now() AT TIME ZONE 'UTC')::date`,
        [TOOLS_USER.A],
      );
      // 55 numbered + inj + boundary-in (−30) + two coffee rows; old and −31 excluded
      expect(inWindow.rows[0].n).toBe(59);

      const wl = await client.query(
        `SELECT s.symbol, w.note
           FROM watchlist w
           JOIN securities s ON s.id = w.security_id
          WHERE w.user_id = $1
          ORDER BY s.symbol`,
        [TOOLS_USER.A],
      );
      expect(wl.rows).toEqual([
        { symbol: 'TAAPL', note: 'A watches TAAPL' },
        { symbol: 'TVTI', note: 'A watches TVTI' },
      ]);

      const wlB = await client.query(
        `SELECT s.symbol, w.note
           FROM watchlist w
           JOIN securities s ON s.id = w.security_id
          WHERE w.user_id = $1`,
        [TOOLS_USER.B],
      );
      expect(wlB.rows).toEqual([{ symbol: 'BONLY', note: 'B watches BONLY' }]);
    });

    it('exported owned + global markers exist in the seeded DB', async () => {
      const client = getToolsClient();

      const blobFor = async (userId: string): Promise<string> => {
        const [holdings, txns, accounts, portfolios, watch, users] =
          await Promise.all([
            client.query(
              `SELECT symbol, company_name, current_value FROM holdings WHERE user_id = $1`,
              [userId],
            ),
            client.query(
              `SELECT id, description FROM bank_transactions WHERE user_id = $1`,
              [userId],
            ),
            client.query(
              `SELECT id, bank_name FROM bank_accounts WHERE user_id = $1`,
              [userId],
            ),
            client.query(
              `SELECT name FROM portfolios WHERE user_id = $1`,
              [userId],
            ),
            client.query(
              `SELECT note FROM watchlist WHERE user_id = $1`,
              [userId],
            ),
            client.query(`SELECT user_id FROM users WHERE user_id = $1`, [
              userId,
            ]),
          ]);
        return JSON.stringify({
          users: users.rows,
          holdings: holdings.rows,
          txns: txns.rows,
          accounts: accounts.rows,
          portfolios: portfolios.rows,
          watch: watch.rows,
        });
      };

      const aBlob = await blobFor(TOOLS_USER.A);
      for (const marker of OWNED_MARKERS.A) {
        expect(aBlob).toContain(marker);
      }
      for (const marker of GLOBAL_MARKERS.A) {
        // Global tickers/names appear on A's holdings or as TORPHAN symbol.
        expect(aBlob).toContain(marker);
      }

      const bBlob = await blobFor(TOOLS_USER.B);
      for (const marker of OWNED_MARKERS.B) {
        expect(bBlob).toContain(marker);
      }
      for (const marker of GLOBAL_MARKERS.B) {
        expect(bBlob).toContain(marker);
      }
      expect(bBlob).toContain(String(TOOLS_B_DISTINCTIVE_VALUE));

      const secs = await client.query(
        `SELECT DISTINCT symbol FROM securities WHERE symbol = ANY($1::text[])`,
        [TOOLS_HARNESS_SYMBOLS],
      );
      expect(secs.rows.map((r) => r.symbol).sort()).toEqual(
        [...TOOLS_HARNESS_SYMBOLS].sort(),
      );
    });

    it('exports helpers: ctxFor, expectNoOtherUser, expectAsOf, expectRowCap, expectInvalidInput', async () => {
      clearTools();
      const tool = makeDummyTool({
        name: '__harness_helper_tool',
        handler: async () => {
          const rows = Array.from({ length: 60 }, (_, i) => ({ i }));
          return toolResult(rows, { asOf: TOOLS_AS_OF, currency: 'CAD' });
        },
      });
      registerTool(tool);

      const ctx = ctxFor('A');
      expect(ctx.userId).toBe(TOOLS_USER.A);

      const result = await runTool('__harness_helper_tool', {}, ctx);
      expectNoOtherUser(result, 'B');
      expectAsOf(result);
      expectRowCap(result);
      expect((result as { rows: unknown[] }).rows).toHaveLength(50);

      await expectInvalidInput(
        makeDummyTool({
          name: '__harness_bad_input',
          input: z.object({ must: z.string() }).strict(),
        }),
        {},
      );

      clearTools();
    });

    it('cleanupToolsDb removes all harness-owned rows including portfolios/conversations/messages/prices', async () => {
      const client = getToolsClient();
      await cleanupToolsDb();

      const users = await client.query(
        `SELECT COUNT(*)::int AS n FROM users
          WHERE user_id IN ($1, $2)`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(users.rows[0].n).toBe(0);

      const holdings = await client.query(
        `SELECT COUNT(*)::int AS n FROM holdings
          WHERE user_id IN ($1, $2)`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(holdings.rows[0].n).toBe(0);

      const portfolios = await client.query(
        `SELECT COUNT(*)::int AS n FROM portfolios
          WHERE user_id IN ($1, $2)`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(portfolios.rows[0].n).toBe(0);

      const conversations = await client.query(
        `SELECT COUNT(*)::int AS n FROM conversations
          WHERE user_id IN ($1, $2)`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(conversations.rows[0].n).toBe(0);

      const messages = await client.query(
        `SELECT COUNT(*)::int AS n FROM messages
          WHERE user_id IN ($1, $2)`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(messages.rows[0].n).toBe(0);

      const accounts = await client.query(
        `SELECT COUNT(*)::int AS n FROM bank_accounts
          WHERE id IN ('ba_tools_a', 'ba_tools_b')`,
      );
      expect(accounts.rows[0].n).toBe(0);

      const txns = await client.query(
        `SELECT COUNT(*)::int AS n FROM bank_transactions
          WHERE id LIKE 'bt_tools_a_%' OR id LIKE 'bt_tools_b_%'`,
      );
      expect(txns.rows[0].n).toBe(0);

      const watch = await client.query(
        `SELECT COUNT(*)::int AS n FROM watchlist
          WHERE user_id IN ($1, $2)`,
        [TOOLS_USER.A, TOOLS_USER.B],
      );
      expect(watch.rows[0].n).toBe(0);

      const secs = await client.query(
        `SELECT COUNT(*)::int AS n FROM securities
          WHERE symbol = ANY($1::text[])`,
        [TOOLS_HARNESS_SYMBOLS],
      );
      expect(secs.rows[0].n).toBe(0);

      const prices = await client.query(
        `SELECT COUNT(*)::int AS n FROM security_prices sp
          WHERE sp.source = 'tools_seed'
             OR sp.security_id IN (
               SELECT id FROM securities WHERE symbol = ANY($1::text[])
             )`,
        [TOOLS_HARNESS_SYMBOLS],
      );
      expect(prices.rows[0].n).toBe(0);

      const fx = await client.query(
        `SELECT COUNT(*)::int AS n FROM fx_rates WHERE source = 'tools_seed'`,
      );
      expect(fx.rows[0].n).toBe(0);
    });
  },
);
