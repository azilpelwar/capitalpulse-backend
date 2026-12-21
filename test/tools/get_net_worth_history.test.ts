import { clearTools, runTool } from '../../src/agent/tools/registry';
import { registerReadTools } from '../../src/agent/tools/registerReadTools';
import {
  buildNetWorthHistorySql,
  getNetWorthHistoryTool,
  NET_WORTH_POSITIONS_SQL,
} from '../../src/agent/tools/get_net_worth_history';
import { FOOTNOTE_NET_WORTH_SHARE_COUNTS } from '../../src/agent/tools/shared/footnotes';
import { SERIES_POINT_CAP } from '../../src/agent/tools/shared/downsample';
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
  TOOLS_USER,
} from './harness';

/**
 * SQL from `analytics.getNetWorthHistory` (JS). Run via the harness client so
 * tests never open the production connection pool (the pool is lazy).
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const analyticsModel = require('../../src/database/models/analytics') as {
  NET_WORTH_HISTORY_SQL: string;
  NET_WORTH_POSITIONS_SQL: string;
};
const JS_NET_WORTH_HISTORY_SQL = analyticsModel.NET_WORTH_HISTORY_SQL;

if (process.env.CI === 'true' && !shouldRunToolsDb) {
  throw new Error(
    'get_net_worth_history.test: CI=true but shouldRunToolsDb is false',
  );
}

(shouldRunToolsDb ? describe : describe.skip)('get_net_worth_history', () => {
  beforeAll(async () => {
    await seedToolsDb();
    clearTools();
    registerReadTools();
  });

  afterAll(async () => {
    await closeToolsDb();
    clearTools();
  });

  /**
   * Same total as the portfolio summary: TORPHAN has no security (so no price
   * series) and is carried at its stored value.
   */
  function expectedLastCad(): number {
    const usdCad = 1.36;
    const usdInr = 83.5;
    return (
      1900 * usdCad +
      2200 +
      800 * usdCad + // US TSHOP lot
      75000 * (usdCad / usdInr) +
      1250 * usdCad +
      10000 * (usdCad / usdInr) +
      500 * usdCad +
      36 * usdCad // TORPHAN
    );
  }

  it('returns series with asOf, currency, share-count footnote; A points present [test]', async () => {
    const result = (await runTool(
      'get_net_worth_history',
      { range: '3M', currency: 'CAD' },
      ctxFor('A', 'CAD'),
    )) as {
      rows: Array<{ date: string; value: number; estimated: boolean }>;
      asOf: string;
      currency: string;
      sampled?: boolean;
      footnotes?: string[];
    };

    expectAsOf(result);
    expect(result.currency).toBe('CAD');
    expectNoOtherUser(result, 'B', { scope: 'all' });
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.length).toBeLessThanOrEqual(SERIES_POINT_CAP);
    expect(result.sampled).toBe(true);
    expect(result.rows[0]!.date < result.rows[result.rows.length - 1]!.date).toBe(
      true,
    );
    expect(result.footnotes).toEqual(
      expect.arrayContaining([FOOTNOTE_NET_WORTH_SHARE_COUNTS]),
    );
    const last = result.rows[result.rows.length - 1]!;
    expect(last.date).toBe(TOOLS_AS_OF);
    expect(last.value).toBeCloseTo(expectedLastCad(), 2);
  });

  it('drops FX-unavailable days and footnotes them [test]', async () => {
    const result = (await runTool(
      'get_net_worth_history',
      { range: '3M', currency: 'CAD' },
      ctxFor('A', 'CAD'),
    )) as {
      rows: Array<{ date: string }>;
      footnotes?: string[];
    };
    expect(result.rows.map((r) => r.date)).not.toContain('2026-09-28');
    // N4: collapsed FX-drop footnote (exact string for the single-date gap).
    expect(result.footnotes).toEqual(
      expect.arrayContaining(['Dropped 2026-09-28: FX rate unavailable.']),
    );
  });

  it('keeps the positions SQL identical to analytics.js [test]', () => {
    expect(NET_WORTH_POSITIONS_SQL).toBe(analyticsModel.NET_WORTH_POSITIONS_SQL);
    expect(JS_NET_WORTH_HISTORY_SQL).toContain(NET_WORTH_POSITIONS_SQL.trim());
    expect(buildNetWorthHistorySql()).toContain(NET_WORTH_POSITIONS_SQL.trim());
  });

  it('matches analytics.getNetWorthHistory converted per day on the seed [test]', async () => {
    const startDate = '2026-09-15';
    const currency = 'CAD';
    const client = getToolsClient();

    const jsResult = await client.query(JS_NET_WORTH_HISTORY_SQL, [
      TOOLS_USER.A,
      startDate,
      currency,
    ]);
    const jsRows = jsResult.rows as Array<{
      date: string | Date;
      value: string | number;
      missing_fx: string | number;
    }>;

    const tsResult = await client.query(buildNetWorthHistorySql(), [
      TOOLS_USER.A,
      startDate,
      currency,
    ]);

    const jsByDate = new Map<string, number>();
    for (const row of jsRows) {
      if (Number(row.missing_fx) > 0) continue;
      const date =
        typeof row.date === 'string'
          ? row.date.slice(0, 10)
          : (row.date as Date).toISOString().slice(0, 10);
      jsByDate.set(date, Number(row.value));
    }

    const tsByDate = new Map<string, number>();
    for (const row of tsResult.rows as Array<{
      date: string | Date;
      value: string | null;
      missing_fx: string | number;
    }>) {
      if (Number(row.missing_fx) > 0 || row.value == null) continue;
      const date =
        typeof row.date === 'string'
          ? row.date.slice(0, 10)
          : row.date.toISOString().slice(0, 10);
      tsByDate.set(date, Math.round(Number(row.value) * 100) / 100);
    }

    expect(tsByDate.size).toBeGreaterThan(0);
    expect(jsByDate.size).toBeGreaterThan(0);

    // Compare the intersection: TS drops days with FX older than 5d; JS does not.
    // On the seed's dense FX calendar the overlap is the meaningful check.
    let compared = 0;
    for (const [date, jsValue] of jsByDate) {
      const tsValue = tsByDate.get(date);
      if (tsValue === undefined) continue;
      expect(Math.abs(tsValue - jsValue)).toBeLessThanOrEqual(0.01);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(5);
  });

  it('scopes users both directions', async () => {
    const asA = await runTool(
      'get_net_worth_history',
      { range: '1M' },
      ctxFor('A'),
    );
    expectNoOtherUser(asA, 'B', { scope: 'all' });
    expect((asA as { rows: unknown[] }).rows.length).toBeGreaterThan(0);

    const asB = await runTool(
      'get_net_worth_history',
      { range: '1M', currency: 'USD' },
      ctxFor('B', 'USD'),
    );
    expectNoOtherUser(asB, 'A', { scope: 'all' });
    expect((asB as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
  });

  it('empty user → empty + message [test]', async () => {
    const result = (await runTool(
      'get_net_worth_history',
      { range: '1M' },
      { ...ctxFor('A'), userId: 'user_tools_empty_no_holdings' },
    )) as { rows: unknown[]; message?: string };
    expect(result.rows).toEqual([]);
    expect(result.message).toMatch(/no net worth/i);
  });

  it('rejects invalid range [test]', async () => {
    await expectInvalidInput(getNetWorthHistoryTool, { range: '2Y' });
  });

  it('asOf is the seed as-of for 1M', async () => {
    const result = (await runTool(
      'get_net_worth_history',
      { range: '1M', currency: 'USD' },
      ctxFor('A', 'USD'),
    )) as { asOf: string };
    expect(result.asOf).toBe(TOOLS_AS_OF);
  });
});
