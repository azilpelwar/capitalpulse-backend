import { clearTools, runTool } from '../../src/agent/tools/registry';
import { registerReadTools } from '../../src/agent/tools/registerReadTools';
import { getHoldingsTool } from '../../src/agent/tools/get_holdings';
import { FOOTNOTE_FX_UNAVAILABLE } from '../../src/agent/tools/shared/footnotes';
import {
  closeToolsDb,
  ctxFor,
  expectAsOf,
  expectInvalidInput,
  expectNoOtherUser,
  expectRowCap,
  getToolsClient,
  seedToolsDb,
  shouldRunToolsDb,
  TOOLS_B_DISTINCTIVE_VALUE,
  TOOLS_SYMBOL,
  TOOLS_USER,
} from './harness';

if (process.env.CI === 'true' && !shouldRunToolsDb) {
  throw new Error('get_holdings.test: CI=true but shouldRunToolsDb is false');
}

type HoldingRow = {
  symbol: string;
  sector: string;
  nativeCurrency: string;
  valueConverted: number | null;
  unrealizedGain: number | null;
  unrealizedGainPct: number | null;
  dayChange: number | null;
};

type HoldingsResult = {
  rows: HoldingRow[];
  asOf: string;
  truncated?: boolean;
  footnotes?: string[];
  missingPrices: Array<{ symbol: string }>;
  message?: string;
  error?: {
    code: string;
    options?: Array<{ symbol: string; market: string; retryAs: string }>;
  };
};

/** Fixture sort order in CAD (NULLS LAST, then symbol ASC). Dual TSHOP lots both appear. */
const SORT_ORDER = {
  value: [
    TOOLS_SYMBOL.AAPL,
    TOOLS_SYMBOL.SHOP, // CA 2200 CAD
    TOOLS_SYMBOL.VTI,
    TOOLS_SYMBOL.INFY,
    TOOLS_SYMBOL.SHOP, // US 1088 CAD
    TOOLS_SYMBOL.FLAT,
    TOOLS_SYMBOL.INEUNC,
    TOOLS_SYMBOL.ORPHAN,
    TOOLS_SYMBOL.NOPRICE,
  ],
  gain: [
    TOOLS_SYMBOL.AAPL,
    TOOLS_SYMBOL.SHOP, // CA
    TOOLS_SYMBOL.INFY,
    TOOLS_SYMBOL.SHOP, // US
    TOOLS_SYMBOL.VTI,
    TOOLS_SYMBOL.INEUNC,
    TOOLS_SYMBOL.ORPHAN,
    TOOLS_SYMBOL.FLAT,
    TOOLS_SYMBOL.NOPRICE,
  ],
  gainPct: [
    TOOLS_SYMBOL.AAPL,
    TOOLS_SYMBOL.INEUNC,
    TOOLS_SYMBOL.INFY,
    TOOLS_SYMBOL.SHOP, // CA ~22.2%
    TOOLS_SYMBOL.ORPHAN,
    TOOLS_SYMBOL.SHOP, // US ~14.3%
    TOOLS_SYMBOL.VTI,
    TOOLS_SYMBOL.FLAT,
    TOOLS_SYMBOL.NOPRICE,
  ],
  dayChange: [
    TOOLS_SYMBOL.AAPL,
    TOOLS_SYMBOL.SHOP, // CA
    TOOLS_SYMBOL.SHOP, // US
    TOOLS_SYMBOL.INFY,
    TOOLS_SYMBOL.VTI,
    TOOLS_SYMBOL.INEUNC,
    TOOLS_SYMBOL.FLAT,
    TOOLS_SYMBOL.NOPRICE,
    TOOLS_SYMBOL.ORPHAN,
  ],
} as const;

(shouldRunToolsDb ? describe : describe.skip)('get_holdings', () => {
  beforeAll(async () => {
    await seedToolsDb();
    clearTools();
    registerReadTools();
  });

  afterAll(async () => {
    await closeToolsDb();
    clearTools();
  });

  async function holdings(
    input: Record<string, unknown> = {},
    user: 'A' | 'B' = 'A',
  ): Promise<HoldingsResult> {
    return (await runTool(
      'get_holdings',
      input,
      ctxFor(user, user === 'B' ? 'USD' : 'CAD'),
    )) as HoldingsResult;
  }

  it('returns A rows with FX conversion; B markers absent [test]', async () => {
    const result = await holdings({ currency: 'CAD' });
    expectAsOf(result);
    expectRowCap(result);
    expect(result.truncated).toBeUndefined();
    expectNoOtherUser(result, 'B', { scope: 'all' });

    const symbols = result.rows.map((r) => r.symbol);
    expect(symbols).toEqual(
      expect.arrayContaining([
        TOOLS_SYMBOL.AAPL,
        TOOLS_SYMBOL.SHOP,
        TOOLS_SYMBOL.INFY,
        TOOLS_SYMBOL.VTI,
        TOOLS_SYMBOL.ORPHAN,
        TOOLS_SYMBOL.FLAT,
      ]),
    );
    expect(symbols).not.toContain(TOOLS_SYMBOL.BONLY);

    const aapl = result.rows.find((r) => r.symbol === TOOLS_SYMBOL.AAPL);
    expect(aapl?.valueConverted).toBeCloseTo(2584, 2);
  });

  it('sets truncated when limit cuts rows [test]', async () => {
    const result = await holdings({ limit: 2 });
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it('sets truncated for >50 holdings (cap user) [test]', async () => {
    const result = (await runTool(
      'get_holdings',
      {},
      { ...ctxFor('A'), userId: 'user_tools_cap' },
    )) as HoldingsResult;
    expect(result.rows).toHaveLength(50);
    expect(result.truncated).toBe(true);
  });

  it('lists missingPrices and null security_id as Unclassified [test]', async () => {
    const result = await holdings({});
    expect(result.missingPrices.map((m) => m.symbol)).toContain(
      TOOLS_SYMBOL.NOPRICE,
    );
    const orphan = result.rows.find((r) => r.symbol === TOOLS_SYMBOL.ORPHAN);
    expect(orphan).toBeDefined();
    expect(orphan?.sector).toBe('Unclassified');
  });

  it('sets gain and cost basis null + footnote when the cost is unknown [test]', async () => {
    const result = await holdings({});
    const flat = result.rows.find((r) => r.symbol === TOOLS_SYMBOL.FLAT);
    expect(flat).toBeDefined();
    expect((flat as { costBasis?: unknown } | undefined)?.costBasis).toBeNull();
    expect(flat?.unrealizedGain).toBeNull();
    expect(flat?.unrealizedGainPct).toBeNull();
    // A known cost that happens to equal the price is a real gain of zero.
    const known = result.rows.find((r) => r.symbol === TOOLS_SYMBOL.AAPL);
    expect((known as { costBasis?: unknown } | undefined)?.costBasis).toEqual(expect.any(Number));
    expect(known?.unrealizedGain).not.toBeNull();
    expect(result.footnotes).toEqual(
      expect.arrayContaining(['cost basis unavailable']),
    );
  });

  it('returns AMBIGUOUS_SYMBOL with retryAs for dual-listed ticker [test]', async () => {
    const result = await holdings({ symbol: TOOLS_SYMBOL.SHOP });
    expect(result.error?.code).toBe('AMBIGUOUS_SYMBOL');
    expect(result.error?.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          symbol: TOOLS_SYMBOL.SHOP,
          market: 'US',
          retryAs: `${TOOLS_SYMBOL.SHOP}.NYSE`,
        }),
        expect.objectContaining({
          symbol: TOOLS_SYMBOL.SHOP,
          market: 'CA',
          retryAs: `${TOOLS_SYMBOL.SHOP}.TO`,
        }),
      ]),
    );
  });

  it('filters by nativeCurrency', async () => {
    const result = await holdings({ nativeCurrency: 'INR' });
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.map((r) => r.symbol)).toEqual(
      expect.arrayContaining([TOOLS_SYMBOL.INFY, TOOLS_SYMBOL.INEUNC]),
    );
    for (const row of result.rows) {
      expect(row.nativeCurrency).toBe('INR');
    }
  });

  it('filters by symbol (unique)', async () => {
    const result = await holdings({ symbol: TOOLS_SYMBOL.AAPL });
    expect(result.rows.length).toBeGreaterThanOrEqual(1);
    expect(result.rows.every((r) => r.symbol === TOOLS_SYMBOL.AAPL)).toBe(true);
  });

  it('filters by effective_sector (never sector IS NULL)', async () => {
    const etf = await holdings({ sector: 'ETF / Fund' });
    expect(etf.rows.map((r) => r.symbol)).toContain(TOOLS_SYMBOL.VTI);

    const unc = await holdings({ sector: 'Unclassified' });
    expect(unc.rows.map((r) => r.symbol)).toEqual(
      expect.arrayContaining([TOOLS_SYMBOL.INEUNC, TOOLS_SYMBOL.ORPHAN]),
    );
  });

  it('filters by accountId (no match → empty)', async () => {
    const result = await holdings({ accountId: 'no-such-account' });
    expect(result.rows).toEqual([]);
    expect(result.message ?? '').toMatch(/no holdings/i);
  });

  it("as B, B's broker accountId returns BONLY [test]", async () => {
    const result = await holdings({ accountId: 'brk_tools_b' }, 'B');
    expect(result.rows.map((r) => r.symbol)).toEqual([TOOLS_SYMBOL.BONLY]);
    const b = result.rows[0]!;
    expect(b.valueConverted).toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE, 2);
  });

  it("as A, B's accountId returns empty with no B markers [test]", async () => {
    const result = await holdings({ accountId: 'brk_tools_b' });
    expect(result.rows).toEqual([]);
    expect(result.message ?? '').toMatch(/no holdings/i);
    expectNoOtherUser(result, 'B', { scope: 'all' });
  });

  it('filters by broker_account_id (positive match) [test]', async () => {
    const result = await holdings({ accountId: 'brk_tools_a' });
    expect(result.rows.length).toBeGreaterThanOrEqual(1);
    expect(result.rows.every((r) => r.symbol === TOOLS_SYMBOL.AAPL)).toBe(true);
  });

  it('filters by plaid account id (positive match) [test]', async () => {
    const client = getToolsClient();
    const pa = await client.query<{ id: number }>(
      `SELECT id FROM plaid_accounts WHERE plaid_account_id = 'plaid_acc_tools_a'`,
    );
    expect(pa.rows).toHaveLength(1);
    const result = await holdings({ accountId: pa.rows[0]!.id });
    expect(result.rows.length).toBeGreaterThanOrEqual(1);
    expect(result.rows.every((r) => r.symbol === TOOLS_SYMBOL.VTI)).toBe(true);
  });

  it.each([
    ['value', SORT_ORDER.value],
    ['gain', SORT_ORDER.gain],
    ['gainPct', SORT_ORDER.gainPct],
    ['dayChange', SORT_ORDER.dayChange],
  ] as const)('sortBy=%s returns fixture symbol order [test]', async (sortBy, order) => {
    const result = await holdings({ sortBy });
    expect(result.rows.map((r) => r.symbol)).toEqual([...order]);
    expectAsOf(result);
  });

  it('B result has distinctive holding; A markers absent', async () => {
    const asB = await holdings({ currency: 'USD' }, 'B');
    expectNoOtherUser(asB, 'A', { scope: 'all' });
    expect(asB.rows.map((r) => r.symbol)).toContain(TOOLS_SYMBOL.BONLY);
    const b = asB.rows.find((r) => r.symbol === TOOLS_SYMBOL.BONLY);
    expect(b?.valueConverted).toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE, 2);
  });

  it('rejects invalid sortBy [test]', async () => {
    await expectInvalidInput(getHoldingsTool, { sortBy: 'not-a-sort' });
  });

  it('empty user → empty + message [test]', async () => {
    const result = (await runTool(
      'get_holdings',
      {},
      { ...ctxFor('A'), userId: 'user_tools_empty_no_holdings' },
    )) as { rows: unknown[]; message?: string };
    expect(result.rows).toEqual([]);
    expect(result.message).toMatch(/no holdings/i);
  });

  it('seeds user_tools_cap with 51 holdings', async () => {
    const client = getToolsClient();
    const count = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM holdings
        WHERE user_id = $1 AND shares > 0`,
      ['user_tools_cap'],
    );
    expect(Number(count.rows[0]!.n)).toBe(51);
    expect(TOOLS_USER.A).toBe('user_tools_a');
  });

  it('footnotes FOOTNOTE_FX_UNAVAILABLE when price present but FX null [N3]', async () => {
    const client = getToolsClient();
    await client.query(
      `INSERT INTO holdings (
         user_id, portfolio_id, symbol, company_name, shares, average_price,
         current_price, currency, broker_source, security_id, total_invested, current_value
       )
       SELECT 'user_tools_a', p.id, 'TAAPL', 'EUR lot', 1, 10, 10, 'EUR',
              'manual_eur_fx', s.id, 10, 10
         FROM portfolios p
         JOIN securities s ON s.market = 'US' AND s.symbol = 'TAAPL'
        WHERE p.user_id = 'user_tools_a'`,
    );
    try {
      const result = await holdings({ currency: 'CAD' });
      expect(result.footnotes).toEqual(
        expect.arrayContaining([FOOTNOTE_FX_UNAVAILABLE]),
      );
      const eur = result.rows.find(
        (r) => r.nativeCurrency === 'EUR' && r.valueConverted == null,
      );
      expect(eur).toBeDefined();
    } finally {
      await client.query(
        `DELETE FROM holdings
          WHERE user_id = 'user_tools_a' AND broker_source = 'manual_eur_fx'`,
      );
    }
  });
});
