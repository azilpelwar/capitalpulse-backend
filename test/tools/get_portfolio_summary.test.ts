import { clearTools, runTool } from '../../src/agent/tools/registry';
import { registerReadTools } from '../../src/agent/tools/registerReadTools';
import { getPortfolioSummaryTool } from '../../src/agent/tools/get_portfolio_summary';
import {
  closeToolsDb,
  ctxFor,
  expectAsOf,
  expectInvalidInput,
  expectNoOtherUser,
  seedToolsDb,
  shouldRunToolsDb,
  TOOLS_AS_OF,
  TOOLS_B_DISTINCTIVE_VALUE,
  TOOLS_SYMBOL,
} from './harness';
import { FOOTNOTE_SECTOR_UNCLASSIFIED } from '../../src/agent/tools/shared/footnotes';

if (process.env.CI === 'true' && !shouldRunToolsDb) {
  throw new Error('get_portfolio_summary.test: CI=true but shouldRunToolsDb is false');
}

/** Expected totals from fixture holdings × fixture FX on as-of. */
function expectedTotal(currency: 'CAD' | 'USD' | 'INR'): number {
  const usdCad = 1.36;
  const usdInr = 83.5;
  const cadUsd = 0.73529412;
  const cadInr = 61.39705882;
  const native = {
    TAAPL: { v: 1900, c: 'USD' as const },
    TSHOP_CA: { v: 2200, c: 'CAD' as const },
    TSHOP_US: { v: 800, c: 'USD' as const },
    TINFY: { v: 75000, c: 'INR' as const },
    TVTI: { v: 1250, c: 'USD' as const },
    TINEUNC: { v: 10000, c: 'INR' as const },
    TFLAT: { v: 500, c: 'USD' as const },
    TORPHAN: { v: 36, c: 'USD' as const },
  };
  const convert = (v: number, from: 'USD' | 'CAD' | 'INR'): number => {
    if (from === currency) return v;
    if (currency === 'CAD') {
      if (from === 'USD') return v * usdCad;
      return v * (usdCad / usdInr);
    }
    if (currency === 'USD') {
      if (from === 'CAD') return v * cadUsd;
      return v / usdInr;
    }
    // INR
    if (from === 'USD') return v * usdInr;
    return v * cadInr;
  };
  return Object.values(native).reduce((sum, row) => sum + convert(row.v, row.c), 0);
}

(shouldRunToolsDb ? describe : describe.skip)('get_portfolio_summary', () => {
  beforeAll(async () => {
    await seedToolsDb();
    clearTools();
    registerReadTools();
  });

  afterAll(async () => {
    await closeToolsDb();
    clearTools();
  });

  it('returns exact FX-converted total from fixture rates [test]', async () => {
    const result = (await runTool(
      'get_portfolio_summary',
      { currency: 'CAD' },
      ctxFor('A', 'CAD'),
    )) as {
      total: number;
      dayChange: number;
      asOf: string;
      currency: string;
      allocationByCurrency: Array<{ key: string; value: number }>;
      allocationByAccountType: Array<{ key: string; value: number }>;
      allocationBySector: Array<{ key: string; value: number }>;
      missingPrices: Array<{ symbol: string }>;
      rows: unknown[];
    };

    expectAsOf(result);
    expect(result.asOf).toBe(TOOLS_AS_OF);
    expect(result.currency).toBe('CAD');
    expectNoOtherUser(result, 'B', { scope: 'all' });

    const expected = expectedTotal('CAD');
    expect(result.total).toBeCloseTo(expected, 2);
    expect(Math.abs(result.total - expected)).toBeLessThanOrEqual(0.01);
    // Distinctive B value must not leak into A's total.
    expect(result.total).not.toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE * 1.36, 0);

    // A's expected holdings are present via allocations / missingPrices.
    expect(result.missingPrices.map((m) => m.symbol)).toContain(
      TOOLS_SYMBOL.NOPRICE,
    );
    expect(result.allocationBySector.map((a) => a.key)).toEqual(
      expect.arrayContaining(['ETF / Fund', 'Unclassified', 'Information Technology']),
    );
    expect((result as { footnotes?: string[] }).footnotes).toContain(
      FOOTNOTE_SECTOR_UNCLASSIFIED,
    );
    expect(result.allocationByCurrency.map((a) => a.key).sort()).toEqual([
      'CAD',
      'INR',
      'USD',
    ]);

    const sum = (rows: Array<{ value: number }>) =>
      rows.reduce((a, r) => a + r.value, 0);
    expect(Math.abs(sum(result.allocationByCurrency) - result.total)).toBeLessThanOrEqual(
      0.01,
    );
    expect(Math.abs(sum(result.allocationByAccountType) - result.total)).toBeLessThanOrEqual(
      0.01,
    );
    expect(Math.abs(sum(result.allocationBySector) - result.total)).toBeLessThanOrEqual(
      0.01,
    );
  });

  it('scopes users: B markers absent from A; reverse check', async () => {
    const asA = await runTool('get_portfolio_summary', {}, ctxFor('A'));
    expectNoOtherUser(asA, 'B', { scope: 'all' });
    expect((asA as { total: number }).total).toBeGreaterThan(0);

    const asB = (await runTool(
      'get_portfolio_summary',
      { currency: 'USD' },
      ctxFor('B', 'USD'),
    )) as { total: number };
    expectNoOtherUser(asB, 'A', { scope: 'all' });
    expect(asB.total).toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE, 2);
  });

  it('returns exact USD and INR totals from fixture rates [test]', async () => {
    const usd = (await runTool(
      'get_portfolio_summary',
      { currency: 'USD' },
      ctxFor('A', 'USD'),
    )) as { total: number; currency: string };
    expect(usd.currency).toBe('USD');
    expect(usd.total).toBeCloseTo(expectedTotal('USD'), 2);

    const inr = (await runTool(
      'get_portfolio_summary',
      { currency: 'INR' },
      ctxFor('A', 'INR'),
    )) as { total: number; currency: string };
    expect(inr.currency).toBe('INR');
    expect(inr.total).toBeCloseTo(expectedTotal('INR'), 2);
  });

  it('returns empty result + message for a user with no holdings [test]', async () => {
    const emptyCtx = {
      ...ctxFor('A'),
      userId: 'user_tools_empty_no_holdings',
    };
    const result = (await runTool(
      'get_portfolio_summary',
      {},
      emptyCtx,
    )) as {
      rows: unknown[];
      total: number;
      message?: string;
    };
    expect(result.total).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.message).toMatch(/no holdings/i);
  });

  it('rejects invalid input with structured error [test]', async () => {
    await expectInvalidInput(getPortfolioSummaryTool, {
      currency: 'EUR',
    });
  });
});
