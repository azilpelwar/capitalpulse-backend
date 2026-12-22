/**
 * render_chart + shared builder coverage (#35).
 */
import { ChartPayloadSchema } from '../../src/agent/contract';
import { clearTools, runTool } from '../../src/agent/tools/registry';
import { registerChartTools } from '../../src/agent/tools/registerChartTools';
import { registerReadTools } from '../../src/agent/tools/registerReadTools';
import { renderChartTool } from '../../src/agent/tools/render_chart';
import { buildChart } from '../../src/agent/charts/buildChart';
import { collapsePieSlices } from '../../src/agent/charts/pie';
import {
  FOOTNOTE_BENCHMARK_INDEX,
  FOOTNOTE_FX_UNAVAILABLE,
  FOOTNOTE_NET_WORTH_SHARE_COUNTS,
  footnoteBenchmarkHistoryStarts,
  NET_WORTH_SHARE_COUNT_CUTOFF,
} from '../../src/agent/tools/shared/footnotes';
import {
  closeToolsDb,
  ctxFor,
  expectAsOf,
  expectInvalidInput,
  expectNoOtherUser,
  getToolsClient,
  seedToolsDb,
  shouldRunToolsDb,
  TOOLS_AS_OF,
  TOOLS_B_DISTINCTIVE_VALUE,
  TOOLS_SYMBOL,
} from './harness';
import { FOOTNOTE_SECTOR_UNCLASSIFIED } from '../../src/agent/tools/shared/footnotes';

if (process.env.CI === 'true' && !shouldRunToolsDb) {
  throw new Error('render_chart.test: CI=true but shouldRunToolsDb is false');
}

type RenderResult = {
  chartId: string;
  kind: string;
  title: string;
  asOf: string;
  pointCount: number;
  benchmark?: {
    USD: { symbol: string; name: string };
    CAD: { symbol: string; name: string };
    INR: { symbol: string; name: string };
  };
  chart: unknown;
  error?: { code: string; message?: string; options?: unknown[] };
};

/** Expected holdings_bar series after dual TSHOP seed (rounded 2dp). */
const HOLDINGS_BAR_EXPECTED = {
  CAD: [
    { x: 'TAAPL', y: 2584 },
    { x: 'TSHOP.TO', y: 2200 },
    { x: 'TVTI', y: 1700 },
    { x: 'TINFY', y: 1221.56 },
    { x: 'TSHOP.NYSE', y: 1088 },
    { x: 'TFLAT', y: 680 },
    { x: 'TINEUNC', y: 162.87 },
    { x: 'TORPHAN', y: 48.96 },
  ],
  USD: [
    { x: 'TAAPL', y: 1900 },
    { x: 'TSHOP.TO', y: 1617.65 },
    { x: 'TVTI', y: 1250 },
    { x: 'TINFY', y: 898.2 },
    { x: 'TSHOP.NYSE', y: 800 },
    { x: 'TFLAT', y: 500 },
    { x: 'TINEUNC', y: 119.76 },
    { x: 'TORPHAN', y: 36 },
  ],
  INR: [
    { x: 'TAAPL', y: 158650 },
    { x: 'TSHOP.TO', y: 135073.53 },
    { x: 'TVTI', y: 104375 },
    { x: 'TINFY', y: 75000 },
    { x: 'TSHOP.NYSE', y: 66800 },
    { x: 'TFLAT', y: 41750 },
    { x: 'TINEUNC', y: 10000 },
    { x: 'TORPHAN', y: 3006 },
  ],
} as const;

const ALLOCATION_SECTOR_EXPECTED = {
  CAD: {
    'Information Technology': 7093.56,
    'ETF / Fund': 1700,
    Industrials: 680,
    Unclassified: 211.83,
  },
  USD: {
    'Information Technology': 5215.85,
    'ETF / Fund': 1250,
    Industrials: 500,
    Unclassified: 155.76,
  },
  INR: {
    'Information Technology': 435523.53,
    'ETF / Fund': 104375,
    Industrials: 41750,
    Unclassified: 13006,
  },
} as const;

(shouldRunToolsDb ? describe : describe.skip)('render_chart', () => {
  beforeAll(async () => {
    await seedToolsDb();
    clearTools();
    registerReadTools();
    registerChartTools();
  });

  afterAll(async () => {
    await closeToolsDb();
    clearTools();
  });

  async function render(
    input: Record<string, unknown>,
    user: 'A' | 'B' = 'A',
  ): Promise<RenderResult> {
    return (await runTool(
      'render_chart',
      input,
      ctxFor(user, user === 'B' ? 'USD' : 'CAD'),
    )) as RenderResult;
  }

  it('net_worth returns ChartPayload with USD/CAD/INR series [test]', async () => {
    const result = await render({ kind: 'net_worth', range: '1M' });
    expect(result.error).toBeUndefined();
    expectAsOf(result);
    expect(result.kind).toBe('net_worth');
    expect(result.pointCount).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('series');

    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.kind).toBe('net_worth');
    expect(chart.type).toBe('line');
    expect(chart.range).toBe('1M');
    expect(chart.rangeOptions).toEqual(['1W', '1M', '3M', '6M', '1Y']);
    expect(Object.keys(chart.series).sort()).toEqual(['CAD', 'INR', 'USD']);
    expect(chart.series.CAD!.length).toBeGreaterThan(0);
    expect(chart.asOf).toBe(TOOLS_AS_OF);
    expectNoOtherUser(result, 'B', { scope: 'all' });
  });

  it('net_worth series matches get_net_worth_history per currency [B2]', async () => {
    const result = await render({ kind: 'net_worth', range: '1M' });
    const chart = ChartPayloadSchema.parse(result.chart);
    for (const currency of ['CAD', 'USD', 'INR'] as const) {
      const hist = (await runTool(
        'get_net_worth_history',
        { range: '1M', currency },
        ctxFor('A', currency),
      )) as { rows: Array<{ date: string; value: number }> };
      // History tool downsamples; compare the last (as-of) point.
      const lastHist = hist.rows[hist.rows.length - 1]!;
      const lastChart = chart.series[currency]![chart.series[currency]!.length - 1]!;
      expect(lastChart.x).toBe(lastHist.date);
      expect(lastChart.y).toBeCloseTo(lastHist.value, 2);
    }
  });

  it('holding_price is one-key native series [test]', async () => {
    const result = await render({
      kind: 'holding_price',
      symbol: TOOLS_SYMBOL.AAPL,
      range: '1M',
    });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.type).toBe('line');
    expect(Object.keys(chart.series)).toEqual(['USD']);
    expect(chart.defaultCurrency).toBe('USD');
    expect(chart.params.symbol).toBe(TOOLS_SYMBOL.AAPL);
    expect(chart.series.USD!.length).toBeGreaterThan(0);
  });

  it('holding_value converts across USD/CAD/INR [test]', async () => {
    const result = await render({
      kind: 'holding_value',
      symbol: TOOLS_SYMBOL.AAPL,
      range: '1M',
    });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.type).toBe('line');
    expect(Object.keys(chart.series).sort()).toEqual(['CAD', 'INR', 'USD']);
    const lastUsd = chart.series.USD![chart.series.USD!.length - 1]!;
    const lastCad = chart.series.CAD![chart.series.CAD!.length - 1]!;
    expect(lastUsd.y).toBeCloseTo(1900, 2);
    expect(lastCad.y).toBeCloseTo(2584, 2);
  });

  it('allocation pie collapses 9+ slices to top 7 + Other [test]', () => {
    const slices = Array.from({ length: 9 }, (_, i) => ({
      key: `S${i}`,
      value: 100 - i,
    }));
    const collapsed = collapsePieSlices(slices);
    expect(collapsed).toHaveLength(8);
    expect(collapsed[collapsed.length - 1]!.key).toBe('Other');
    expect(collapsePieSlices(slices.slice(0, 5))).toHaveLength(5);
  });

  it('allocation by sector exact FX values + Unclassified = TINEUNC+TORPHAN [B2]', async () => {
    const result = await render({
      kind: 'allocation',
      groupBy: 'sector',
    });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.type).toBe('pie');
    expect(chart.range).toBeNull();
    expect(chart.rangeOptions).toEqual([]);
    for (const currency of ['CAD', 'USD', 'INR'] as const) {
      const byKey = Object.fromEntries(
        chart.series[currency]!.map((p) => [p.x, p.y]),
      );
      const expected = ALLOCATION_SECTOR_EXPECTED[currency];
      for (const [key, value] of Object.entries(expected)) {
        expect(byKey[key]).toBeCloseTo(value, 2);
      }
    }
    // Unclassified = TINEUNC + TORPHAN proves null security_id path.
    expect(chart.series.CAD!.find((p) => p.x === 'Unclassified')!.y).toBeCloseTo(
      162.87 + 48.96,
      2,
    );
    expect(chart.footnotes).toContain(
      'Excluded 1 holding with no price yet: TNOPRICE',
    );
    expect(chart.series.CAD!.map((p) => p.x)).not.toContain(TOOLS_SYMBOL.NOPRICE);
    expect(chart.footnotes).toContain(FOOTNOTE_SECTOR_UNCLASSIFIED);
    expectNoOtherUser(result, 'B', { scope: 'all' });
  });

  it("allocation by account_type: 'manual' is hand-typed only, unknown is 'Other accounts' [Lead]", async () => {
    const result = await render({
      kind: 'allocation',
      groupBy: 'account_type',
    });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.series.CAD!.map((p) => p.x)).toEqual(
      expect.arrayContaining(['manual', 'Other accounts']),
    );
    expect(chart.series.CAD!.map((p) => p.x)).not.toContain('Manual');
  });

  it('holdings_bar exact series + dual-listed TSHOP labels [B2/Lead]', async () => {
    const result = await render({ kind: 'holdings_bar' });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.type).toBe('bar');
    expect(chart.range).toBeNull();
    expect(chart.rangeOptions).toEqual([]);
    expect(chart.defaultCurrency).toBe('CAD');
    for (const currency of ['CAD', 'USD', 'INR'] as const) {
      expect(chart.series[currency]).toEqual(
        HOLDINGS_BAR_EXPECTED[currency].map((p) => ({ ...p })),
      );
    }
    expect(chart.series.CAD!.map((p) => p.x)).toEqual(
      expect.arrayContaining(['TSHOP.TO', 'TSHOP.NYSE']),
    );
    expect(chart.footnotes).toContain(
      'Excluded 1 holding with no price yet: TNOPRICE',
    );
    expect(chart.series.CAD!.map((p) => p.x)).not.toContain(TOOLS_SYMBOL.NOPRICE);
    expectNoOtherUser(result, 'B', { scope: 'all' });
  });

  it('holdings_bar top 10 with symbol ASC tie-break [B7]', async () => {
    const client = getToolsClient();
    // Reverse insert order so lowest security_id is TPAD05 — proves symbol ASC,
    // not insertion/id order.
    const padSymbols = ['TPAD05', 'TPAD04', 'TPAD03', 'TPAD02', 'TPAD01'];
    try {
      for (const symbol of padSymbols) {
        await client.query(
          `INSERT INTO securities (
             market, symbol, exchange, currency, name, sector, asset_type, country, classified_at
           ) VALUES (
             'US', $1, 'NYSE', 'USD', $1, 'Materials', 'EQUITY', 'US', '2026-10-01T00:00:00Z'
           )
           ON CONFLICT DO NOTHING`,
          [symbol],
        );
        await client.query(
          `INSERT INTO security_prices (security_id, price_date, close, prev_close, source)
           SELECT id, DATE '2026-10-15', 1.00, 1.00, 'tools_seed'
             FROM securities WHERE market = 'US' AND symbol = $1
           ON CONFLICT DO NOTHING`,
          [symbol],
        );
        await client.query(
          `INSERT INTO holdings (
             user_id, portfolio_id, symbol, company_name, shares, average_price,
             current_price, currency, broker_source, security_id, total_invested, current_value
           )
           SELECT 'user_tools_a', p.id, $1, $1, 1, 1, 1, 'USD', $2, s.id, 1, 1
             FROM portfolios p
             JOIN securities s ON s.market = 'US' AND s.symbol = $1
            WHERE p.user_id = 'user_tools_a'`,
          [symbol, `pad_${symbol}`],
        );
      }

      const result = await render({ kind: 'holdings_bar' });
      const chart = ChartPayloadSchema.parse(result.chart);
      expect(chart.series.CAD).toHaveLength(10);
      expect(chart.series.CAD!.slice(0, 8).map((p) => p.x)).toEqual(
        HOLDINGS_BAR_EXPECTED.CAD.map((p) => p.x),
      );
      expect(chart.series.CAD!.slice(8)).toEqual([
        { x: 'TPAD01', y: 1.36 },
        { x: 'TPAD02', y: 1.36 },
      ]);
    } finally {
      await client.query(
        `DELETE FROM holdings WHERE user_id = 'user_tools_a' AND symbol LIKE 'TPAD%'`,
      );
      await client.query(
        `DELETE FROM security_prices WHERE security_id IN (
           SELECT id FROM securities WHERE symbol LIKE 'TPAD%'
         )`,
      );
      await client.query(`DELETE FROM securities WHERE symbol LIKE 'TPAD%'`);
    }
  });

  it('EUR lot dropped from holdings_bar + allocation with FOOTNOTE_FX_UNAVAILABLE [B10]', async () => {
    const client = getToolsClient();
    try {
      // Priced EUR lot — no EUR→CAD rate within lookback (same pattern as N3).
      await client.query(
        `INSERT INTO holdings (
           user_id, portfolio_id, symbol, company_name, shares, average_price,
           current_price, currency, broker_source, security_id, total_invested, current_value
         )
         SELECT 'user_tools_a', p.id, 'TAAPL', 'EUR lot B10', 1, 10, 10, 'EUR',
                'manual_b10', s.id, 10, 10
           FROM portfolios p
           JOIN securities s ON s.market = 'US' AND s.symbol = 'TAAPL'
          WHERE p.user_id = 'user_tools_a'`,
      );

      const bar = await render({ kind: 'holdings_bar' });
      const barChart = ChartPayloadSchema.parse(bar.chart);
      expect(barChart.footnotes).toContain(FOOTNOTE_FX_UNAVAILABLE);
      // EUR value must not inflate TAAPL (still 10 × 190 × 1.36).
      expect(barChart.series.CAD!.find((p) => p.x === 'TAAPL')?.y).toBeCloseTo(
        2584,
        2,
      );

      const alloc = await render({
        kind: 'allocation',
        groupBy: 'holding',
      });
      const allocChart = ChartPayloadSchema.parse(alloc.chart);
      expect(allocChart.footnotes).toContain(FOOTNOTE_FX_UNAVAILABLE);
      expect(allocChart.series.CAD!.find((p) => p.x === 'TAAPL')?.y).toBeCloseTo(
        2584,
        2,
      );
    } finally {
      await client.query(
        `DELETE FROM holdings
          WHERE user_id = 'user_tools_a' AND broker_source = 'manual_b10'`,
      );
    }
  });

  it('holdings_bar sums lots that share security_id (no double count) [N32]', async () => {
    const client = getToolsClient();
    try {
      // Second TAAPL lot, same security_id, different raw holdings.symbol.
      // GROUP BY h.symbol would emit two bars (TAAPL and TAAPL.RAW).
      // GROUP BY security_id emits one TAAPL bar whose value is the sum.
      await client.query(
        `INSERT INTO holdings (
           user_id, portfolio_id, symbol, company_name, shares, average_price,
           current_price, currency, broker_source, security_id, total_invested, current_value
         )
         SELECT 'user_tools_a', p.id, 'TAAPL.RAW', 'Tools Apple lot 2', 5, 150, 190, 'USD',
                'manual_n32', s.id, 750, 950
           FROM portfolios p
           JOIN securities s ON s.market = 'US' AND s.symbol = 'TAAPL'
          WHERE p.user_id = 'user_tools_a'`,
      );
      const result = await render({ kind: 'holdings_bar' });
      const chart = ChartPayloadSchema.parse(result.chart);
      const labels = chart.series.CAD!.map((p) => p.x);
      expect(labels.filter((x) => x === 'TAAPL' || x === 'TAAPL.RAW')).toEqual([
        'TAAPL',
      ]);
      const taaplBars = chart.series.CAD!.filter((p) => p.x === 'TAAPL');
      expect(taaplBars).toHaveLength(1);
      // (10+5) × 190 × 1.36 = 3876
      expect(taaplBars[0]!.y).toBeCloseTo(3876, 2);
    } finally {
      await client.query(
        `DELETE FROM holdings
          WHERE user_id = 'user_tools_a' AND broker_source = 'manual_n32'`,
      );
    }
  });

  it('null security_id lots with the same symbol and different currencies stay separate [N37]', async () => {
    const client = getToolsClient();
    try {
      // Unique key is (user_id, symbol, broker_source), so currency cannot
      // distinguish rows. Same symbol + same currency must still be one bar;
      // a second currency must be a second bar.
      await client.query(
        `INSERT INTO holdings (
           user_id, portfolio_id, symbol, company_name, shares, average_price,
           current_price, currency, broker_source, security_id, total_invested, current_value
         )
         SELECT 'user_tools_a', p.id, 'DUALORPH', 'Orphan dual', v.shares, 10, v.price,
                v.currency, v.source, NULL, v.shares * 10, v.shares * v.price
           FROM portfolios p
           CROSS JOIN (VALUES
             (10::numeric, 10::numeric, 'USD', 'manual_n37a'),
             (5::numeric, 10::numeric, 'USD', 'manual_n37b'),
             (4::numeric, 25::numeric, 'CAD', 'manual_n37c')
           ) AS v(shares, price, currency, source)
          WHERE p.user_id = 'user_tools_a'`,
      );
      const result = await render({ kind: 'holdings_bar' });
      const chart = ChartPayloadSchema.parse(result.chart);
      const bars = chart.series.CAD!.filter((p) => String(p.x).startsWith('DUALORPH'));
      expect(bars.map((p) => p.x).sort()).toEqual(['DUALORPH (CAD)', 'DUALORPH (USD)']);
      const byLabel = new Map(bars.map((p) => [p.x, p.y]));
      // CAD: 4 × 25 = 100. USD: (10 + 5) × 10 × 1.36 = 204.
      expect(byLabel.get('DUALORPH (CAD)')).toBeCloseTo(100, 2);
      expect(byLabel.get('DUALORPH (USD)')).toBeCloseTo(204, 2);
    } finally {
      await client.query(
        `DELETE FROM holdings
          WHERE user_id = 'user_tools_a' AND broker_source LIKE 'manual_n37%'`,
      );
    }
  });

  it('holdings_bar drops missing-FX bars (never 0) + FOOTNOTE_FX_UNAVAILABLE [N33]', async () => {
    const client = getToolsClient();
    try {
      // Remove every INR path so USD/CAD→INR conversion returns NULL for all bars.
      await client.query(
        `DELETE FROM fx_rates
          WHERE source = 'tools_seed'
            AND (base = 'INR' OR quote = 'INR')`,
      );
      const result = await render({ kind: 'holdings_bar' });
      const chart = ChartPayloadSchema.parse(result.chart);
      expect(chart.series.CAD!.some((p) => p.x === 'TAAPL')).toBe(true);
      // INR series must omit bars rather than plotting 0.
      expect(chart.series.INR).toEqual([]);
      expect(chart.footnotes).toContain(FOOTNOTE_FX_UNAVAILABLE);
    } finally {
      await seedToolsDb();
    }
  });

  it('allocation by holding uses security_id groups + TSHOP suffixes [N34]', async () => {
    const result = await render({
      kind: 'allocation',
      groupBy: 'holding',
    });
    const chart = ChartPayloadSchema.parse(result.chart);
    const keys = chart.series.CAD!.map((p) => p.x);
    expect(keys).toEqual(
      expect.arrayContaining(['TSHOP.TO', 'TSHOP.NYSE', 'TAAPL']),
    );
    expect(keys.filter((k) => k === 'TSHOP')).toHaveLength(0);
    const shopTo = chart.series.CAD!.find((p) => p.x === 'TSHOP.TO');
    const shopUs = chart.series.CAD!.find((p) => p.x === 'TSHOP.NYSE');
    expect(shopTo?.y).toBeCloseTo(2200, 2);
    expect(shopUs?.y).toBeCloseTo(1088, 2);
  });

  it('fx_rate uses BASE/QUOTE symbol with quote-key series [test]', async () => {
    const result = await render({
      kind: 'fx_rate',
      symbol: 'USD/INR',
      range: '1M',
    });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.type).toBe('line');
    expect(Object.keys(chart.series)).toEqual(['INR']);
    expect(chart.defaultCurrency).toBe('INR');
    expect(chart.params.symbol).toBe('USD/INR');
    expect(chart.valueFormat).toBe('currency');
    const onAsOf = chart.series.INR!.find((p) => p.x === TOOLS_AS_OF);
    expect(onAsOf?.y).toBeCloseTo(83.5, 8);
  });

  it('fx_rate inverse / cross / normalize / malformed / FX-gap footnote [B3]', async () => {
    const inverse = await render({
      kind: 'fx_rate',
      symbol: 'INR/USD',
      range: '1W',
    });
    const invChart = ChartPayloadSchema.parse(inverse.chart);
    const invPoint = invChart.series.USD!.find((p) => p.x === '2026-10-14');
    expect(invPoint?.y).toBeCloseTo(1 / 83.4, 8);

    const cross = await render({
      kind: 'fx_rate',
      symbol: 'CAD/INR',
      range: '1W',
    });
    const crossChart = ChartPayloadSchema.parse(cross.chart);
    const crossPoint = crossChart.series.INR!.find((p) => p.x === '2026-10-14');
    expect(crossPoint?.y).toBeCloseTo(83.4 / 1.358, 5);

    const lower = await render({
      kind: 'fx_rate',
      symbol: 'usd/inr',
      range: '1W',
    });
    expect(ChartPayloadSchema.parse(lower.chart).params.symbol).toBe('USD/INR');

    for (const symbol of ['USDINR', 'USD/USD', 'EUR/USD', 'USD/INR/CAD']) {
      const bad = await render({ kind: 'fx_rate', symbol, range: '1W' });
      expect(bad.error?.code).toBe('INVALID_INPUT');
    }

    const gap = await render({
      kind: 'fx_rate',
      symbol: 'USD/CAD',
      range: '1M',
    });
    const gapChart = ChartPayloadSchema.parse(gap.chart);
    expect(gapChart.series.CAD!.map((p) => p.x)).not.toContain('2026-09-28');
    expect(gapChart.footnotes).toContain(
      'Dropped 2026-09-28: FX rate unavailable.',
    );
  });

  it('missing-FX footnote on net_worth and holding_value [B4]', async () => {
    const nw = await render({ kind: 'net_worth', range: '1M' });
    const nwChart = ChartPayloadSchema.parse(nw.chart);
    expect(nwChart.series.CAD!.map((p) => p.x)).not.toContain('2026-09-28');
    expect(nwChart.footnotes).toContain(
      'Dropped 2026-09-28: FX rate unavailable.',
    );

    const hv = await render({
      kind: 'holding_value',
      symbol: TOOLS_SYMBOL.AAPL,
      range: '1M',
    });
    const hvChart = ChartPayloadSchema.parse(hv.chart);
    expect(hvChart.series.CAD!.map((p) => p.x)).not.toContain('2026-09-28');
    expect(hvChart.footnotes).toContain(
      'Dropped 2026-09-28: FX rate unavailable.',
    );
  });

  it('empty user empty series for allocation / bar / value / net_worth [B4]', async () => {
    const emptyCtx = {
      ...ctxFor('A'),
      userId: 'user_tools_empty_no_holdings',
    };
    for (const input of [
      { kind: 'net_worth', range: '1M' },
      { kind: 'allocation', groupBy: 'sector' },
      { kind: 'holdings_bar' },
      { kind: 'holding_value', symbol: TOOLS_SYMBOL.AAPL, range: '1M' },
    ]) {
      const result = (await runTool(
        'render_chart',
        input,
        emptyCtx,
      )) as RenderResult;
      const chart = ChartPayloadSchema.parse(result.chart);
      for (const currency of ['CAD', 'USD', 'INR'] as const) {
        if (chart.series[currency] !== undefined) {
          expect(chart.series[currency]).toEqual([]);
        }
      }
      expect(chart.footnotes.join(' ').length).toBeGreaterThan(0);
    }
  });

  async function seedBenchmarkPrices(opts?: {
    spyFrom?: string;
    includeCadInr?: boolean;
  }): Promise<void> {
    const client = getToolsClient();
    const spyFrom = opts?.spyFrom ?? '2026-09-15';
    const includeCadInr = opts?.includeCadInr ?? true;

    const spy = await client.query(
      `INSERT INTO securities (market, symbol, exchange, currency, name)
       VALUES ('US', 'SPY', 'NYSE', 'USD', 'SPDR S&P 500 ETF')
       ON CONFLICT (market, symbol) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );
    const spyId = Number((spy.rows[0] as { id: number }).id);
    // Drop prior harness SPY rows so a late spyFrom is not masked by earlier tests.
    await client.query(
      `DELETE FROM security_prices WHERE security_id = $1 AND source = 'tools_bench'`,
      [spyId],
    );
    await client.query(
      `INSERT INTO security_prices (security_id, price_date, close, source)
       SELECT $1, d::date,
              (100 + (d::date - $2::date) * 0.5)::numeric,
              'tools_bench'
       FROM generate_series($2::date, $3::date, INTERVAL '1 day') AS d
       WHERE EXTRACT(ISODOW FROM d) < 6
       ON CONFLICT (security_id, price_date) DO UPDATE SET close = EXCLUDED.close`,
      [spyId, spyFrom, TOOLS_AS_OF],
    );

    if (!includeCadInr) return;

    const xiu = await client.query(
      `INSERT INTO securities (market, symbol, exchange, currency, name)
       VALUES ('CA', 'XIU', 'TSX', 'CAD', 'iShares Core S&P/TSX 60')
       ON CONFLICT (market, symbol) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );
    const xiuId = Number((xiu.rows[0] as { id: number }).id);
    const nifty = await client.query(
      `INSERT INTO securities (market, symbol, exchange, currency, name)
       VALUES ('IN', 'NIFTYBEES', 'NSE', 'INR', 'Nippon India ETF Nifty BeES')
       ON CONFLICT (market, symbol) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );
    const niftyId = Number((nifty.rows[0] as { id: number }).id);
    for (const [id, base] of [
      [xiuId, 30],
      [niftyId, 250],
    ] as const) {
      await client.query(
        `DELETE FROM security_prices WHERE security_id = $1 AND source = 'tools_bench'`,
        [id],
      );
      await client.query(
        `INSERT INTO security_prices (security_id, price_date, close, source)
         SELECT $1, d::date,
                ($4::numeric + (d::date - $2::date) * 0.1)::numeric,
                'tools_bench'
         FROM generate_series($2::date, $3::date, INTERVAL '1 day') AS d
         WHERE EXTRACT(ISODOW FROM d) < 6
         ON CONFLICT (security_id, price_date) DO UPDATE SET close = EXCLUDED.close`,
        [id, '2026-09-15', TOOLS_AS_OF, base],
      );
    }
  }

  it('net_worth_vs_benchmark is percent change with the deposits footnote [test]', async () => {
    await seedBenchmarkPrices();
    const result = await render({ kind: 'net_worth_vs_benchmark', range: '1M' });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.kind).toBe('net_worth_vs_benchmark');
    expect(chart.valueFormat).toBe('percent');
    expect(chart.footnotes).toContain(
      'Net worth change includes deposits and withdrawals; not a like-for-like return.',
    );
    const usd = chart.series.USD ?? [];
    expect(usd.length).toBeGreaterThan(0);
    expect(usd[0]?.y).toBe(0);
    expect(typeof usd[0]?.b).toBe('number');
    expect(usd[0]?.b).toBe(0);
    expect(usd.some((point) => typeof point.b === 'number')).toBe(true);
  });

  it('net_worth_vs_benchmark footnotes FX-missing dates with FOOTNOTE_FX_UNAVAILABLE [B1a]', async () => {
    await seedBenchmarkPrices();
    const result = await render({ kind: 'net_worth_vs_benchmark', range: '3M' });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.footnotes).toContain(FOOTNOTE_FX_UNAVAILABLE);
    // Seed FX gap drops 2026-09-28 from the net-worth series.
    for (const currency of ['USD', 'CAD', 'INR'] as const) {
      const xs = (chart.series[currency] ?? []).map((p) => p.x);
      expect(xs).not.toContain('2026-09-28');
    }
  });

  it('net_worth_vs_benchmark adds pre-cutoff share-count footnote [B1b]', async () => {
    await seedBenchmarkPrices();
    const result = await render({ kind: 'net_worth_vs_benchmark', range: '1Y' });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.footnotes).toContain(FOOTNOTE_NET_WORTH_SHARE_COUNTS);
    const usd = chart.series.USD ?? [];
    expect(usd.length).toBeGreaterThan(0);
    expect(usd.some((p) => p.x < NET_WORTH_SHARE_COUNT_CUTOFF)).toBe(true);
  });

  it('net_worth_vs_benchmark names the index in footnotes and model result [B1c]', async () => {
    await seedBenchmarkPrices();
    const result = await render({ kind: 'net_worth_vs_benchmark', range: '1M' });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.footnotes).toContain(FOOTNOTE_BENCHMARK_INDEX);
    expect(result.benchmark).toEqual({
      USD: { symbol: 'SPY', name: 'S&P 500' },
      CAD: { symbol: 'XIU', name: 'S&P/TSX 60' },
      INR: { symbol: 'NIFTYBEES', name: 'Nifty 50' },
    });
    expect(result.kind).toBe('net_worth_vs_benchmark');
  });

  it('net_worth_vs_benchmark rebases both lines from the first common date [B1d]', async () => {
    // SPY history starts after portfolio 1M start → common start is SPY's first close.
    await seedBenchmarkPrices({ spyFrom: '2026-10-01', includeCadInr: true });
    const result = await render({ kind: 'net_worth_vs_benchmark', range: '1M' });
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.footnotes).toContain(
      footnoteBenchmarkHistoryStarts('2026-10-01'),
    );
    const usd = chart.series.USD ?? [];
    expect(usd.length).toBeGreaterThan(0);
    expect(usd[0]!.x).toBe('2026-10-01');
    expect(usd[0]!.y).toBe(0);
    expect(usd[0]!.b).toBe(0);
    expect(usd.every((p) => p.x >= '2026-10-01')).toBe(true);
  });

  it('AMBIGUOUS_SYMBOL on dual-listed ticker [test]', async () => {
    const result = await render({
      kind: 'holding_price',
      symbol: TOOLS_SYMBOL.SHOP,
    });
    expect(result.error?.code).toBe('AMBIGUOUS_SYMBOL');
    expect(result.error?.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ retryAs: `${TOOLS_SYMBOL.SHOP}.TO` }),
      ]),
    );
  });

  it('dual-listed holding_price TSHOP.TO / TSHOP.NYSE [B5]', async () => {
    const ca = await render({
      kind: 'holding_price',
      symbol: 'TSHOP.TO',
      range: '3M',
    });
    const caChart = ChartPayloadSchema.parse(ca.chart);
    expect(caChart.params.symbol).toBe('TSHOP.TO');
    expect(Object.keys(caChart.series)).toEqual(['CAD']);
    expect(caChart.series.CAD!.find((p) => p.x === TOOLS_AS_OF)?.y).toBeCloseTo(
      110,
      2,
    );

    const us = await render({
      kind: 'holding_price',
      symbol: 'TSHOP.NYSE',
      range: '3M',
    });
    const usChart = ChartPayloadSchema.parse(us.chart);
    expect(usChart.params.symbol).toBe('TSHOP.NYSE');
    expect(Object.keys(usChart.series)).toEqual(['USD']);
    expect(usChart.series.USD!.find((p) => p.x === TOOLS_AS_OF)?.y).toBeCloseTo(
      80,
      2,
    );
  });

  it('B holdings_bar shows distinctive BONLY INR; A markers absent [B2]', async () => {
    const result = await render({ kind: 'holdings_bar' }, 'B');
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart.series.USD!.map((p) => p.x)).toContain(TOOLS_SYMBOL.BONLY);
    const bUsd = chart.series.USD!.find((p) => p.x === TOOLS_SYMBOL.BONLY);
    expect(bUsd?.y).toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE, 2);
    const bInr = chart.series.INR!.find((p) => p.x === TOOLS_SYMBOL.BONLY);
    expect(bInr?.y).toBeCloseTo(TOOLS_B_DISTINCTIVE_VALUE * 83.5, 2);
    expectNoOtherUser(result, 'A', { scope: 'owned' });
  });

  it('rejects userId in input [test]', async () => {
    await expectInvalidInput(renderChartTool, {
      kind: 'net_worth',
      userId: 'nope',
    });
  });

  it('render_chart and buildChart match except chartId [test]', async () => {
    const toolResult = await render({ kind: 'allocation', groupBy: 'currency' });
    const built = await buildChart(
      { kind: 'allocation', groupBy: 'currency' },
      {
        userId: ctxFor('A').userId,
        displayCurrency: 'CAD',
        db: ctxFor('A').db,
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const a = ChartPayloadSchema.parse(toolResult.chart);
    const b = built.chart;
    expect({ ...a, chartId: 'x' }).toEqual({ ...b, chartId: 'x' });
  });
});

describe('collapsePieSlices unit', () => {
  it('keeps ≤8 unchanged and collapses 9+', () => {
    expect(collapsePieSlices([{ key: 'A', value: 1 }])).toEqual([
      { key: 'A', value: 1 },
    ]);
    const nine = Array.from({ length: 9 }, (_, i) => ({
      key: `k${i}`,
      value: 10 - i,
    }));
    const out = collapsePieSlices(nine);
    expect(out).toHaveLength(8);
    expect(out[7]!.key).toBe('Other');
    expect(out[7]!.value).toBe(5);
  });
});
