import { ChartPayloadSchema } from '../../src/agent/contract';
import { splitChartForModel } from '../../src/agent/loop/chartStrip';
import { chatCaps, costUsd, HAIKU_MODEL_ID, DEFAULT_CHAT_MODEL_ID } from '../../src/agent/loop/cost';
import { checkUsageCaps, nextUtcMidnight, nextUtcMonth } from '../../src/agent/loop/caps';

describe('cost and cap clocks', () => {
  it('prices Sonnet 5.6 at 2/10 and keeps the older models at their own prices', () => {
    expect(costUsd(DEFAULT_CHAT_MODEL_ID, 1_000_000, 0)).toBe(2);
    expect(costUsd(DEFAULT_CHAT_MODEL_ID, 0, 1_000_000)).toBe(10);
    expect(costUsd('us.anthropic.claude-sonnet-4-6', 1_000_000, 1_000_000)).toBe(18);
    expect(costUsd('us.anthropic.claude-haiku-4-5-20251001-v1:0', 1_000_000, 1_000_000)).toBe(6);
  });

  it('prices Haiku 5.5 by prompt size', () => {
    expect(costUsd(HAIKU_MODEL_ID, 100_000, 100_000)).toBe(0.06);
    expect(costUsd(HAIKU_MODEL_ID, 200_000, 100_000)).toBe(0.35);
  });

  it('daily reset is next UTC midnight and monthly reset is the 1st [test]', () => {
    const now = new Date('2026-10-20T15:04:00.000Z');
    expect(nextUtcMidnight(now)).toBe('2026-10-21T00:00:00.000Z');
    expect(nextUtcMonth(now)).toBe('2026-11-01T00:00:00.000Z');
  });
});

describe('shared Ask AI and insights budget', () => {
  const keys = ['AI_CAP_CHAT_DAILY_USD', 'AI_CAP_CHAT_MONTHLY_USD', 'AI_CAP_ALL_USERS_DAILY_USD'] as const;
  const saved = keys.map((key) => process.env[key]);
  beforeEach(() => keys.forEach((key) => delete process.env[key]));
  afterAll(() => keys.forEach((key, i) => (saved[i] == null ? delete process.env[key] : (process.env[key] = saved[i]))));

  it('defaults to 0.50 a day and 5 a month, and ignores a value that is not a limit', () => {
    const defaults = { userDailyUsd: 0.5, userMonthlyUsd: 5, allUsersDailyUsd: 5 };
    expect(chatCaps()).toEqual(defaults);
    for (const bad of ['', 'lots', '-1']) {
      keys.forEach((key) => (process.env[key] = bad));
      expect(chatCaps()).toEqual(defaults);
    }
  });

  it('counts chat and insight cost together against the limits from the environment', async () => {
    const db = {
      query: async () => ({
        rows: [{ user_day: 0.4, user_month: 3, global_day: 0.4, user_recent: 0 }],
      }),
    };
    const now = new Date('2026-12-22T10:00:00Z');
    // 0.40 of chat plus 0.40 of insights today, 6.00 this month.
    expect(await checkUsageCaps(db as never, 'u', now)).toMatchObject({ ok: false, resetAt: nextUtcMidnight(now) });
    process.env.AI_CAP_CHAT_DAILY_USD = '1';
    expect(await checkUsageCaps(db as never, 'u', now)).toMatchObject({ ok: false, resetAt: nextUtcMonth(now) });
    process.env.AI_CAP_CHAT_MONTHLY_USD = '10';
    expect(await checkUsageCaps(db as never, 'u', now)).toEqual({ ok: true });
    process.env.AI_CAP_ALL_USERS_DAILY_USD = '0.5';
    expect(await checkUsageCaps(db as never, 'u', now)).toMatchObject({ ok: false, code: 'CHAT_DISABLED' });
  });
});

describe('splitChartForModel', () => {
  it('drops chart before the model and keeps the full payload for the client', () => {
    const chart = ChartPayloadSchema.parse({
      chartId: 'c1',
      kind: 'net_worth',
      type: 'line',
      title: 'Net worth',
      range: '1M',
      rangeOptions: ['1W', '1M', '3M', '6M', '1Y'],
      params: {},
      defaultCurrency: 'CAD',
      series: {
        USD: [{ x: '2026-10-01', y: 1 }],
        CAD: [{ x: '2026-10-01', y: 2 }],
        INR: [{ x: '2026-10-01', y: 3 }],
      },
      valueFormat: 'currency',
      asOf: '2026-10-15',
      footnotes: ['note'],
    });
    const split = splitChartForModel({
      chartId: chart.chartId,
      kind: chart.kind,
      title: chart.title,
      asOf: chart.asOf,
      pointCount: 3,
      chart,
    });
    expect(split.chart).toEqual(chart);
    expect(split.forModel).toEqual({
      chartId: 'c1',
      kind: 'net_worth',
      title: 'Net worth',
      asOf: '2026-10-15',
      pointCount: 3,
    });
    expect(JSON.stringify(split.forModel)).not.toContain('series');
  });

  it('keeps benchmark index names on the model-facing result [B1c]', () => {
    const chart = ChartPayloadSchema.parse({
      chartId: 'c2',
      kind: 'net_worth_vs_benchmark',
      type: 'line',
      title: 'Net worth vs benchmark',
      range: '1Y',
      rangeOptions: ['1W', '1M', '3M', '6M', '1Y'],
      params: {},
      defaultCurrency: 'CAD',
      series: {
        USD: [{ x: '2026-10-01', y: 0, b: 0 }],
        CAD: [{ x: '2026-10-01', y: 0, b: 0 }],
        INR: [{ x: '2026-10-01', y: 0, b: 0 }],
      },
      valueFormat: 'percent',
      asOf: '2026-10-15',
      footnotes: ['note'],
    });
    const benchmark = {
      USD: { symbol: 'SPY', name: 'S&P 500' },
      CAD: { symbol: 'XIU', name: 'S&P/TSX 60' },
      INR: { symbol: 'NIFTYBEES', name: 'Nifty 50' },
    };
    const split = splitChartForModel({
      chartId: chart.chartId,
      kind: chart.kind,
      title: chart.title,
      asOf: chart.asOf,
      pointCount: 1,
      benchmark,
      chart,
    });
    expect(split.forModel).toEqual({
      chartId: 'c2',
      kind: 'net_worth_vs_benchmark',
      title: 'Net worth vs benchmark',
      asOf: '2026-10-15',
      pointCount: 1,
      benchmark,
    });
    expect(JSON.stringify(split.forModel)).not.toContain('"series"');
  });
});
