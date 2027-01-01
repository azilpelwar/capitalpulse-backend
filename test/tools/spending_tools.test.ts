/**
 * get_spending, get_spending_trend and the spending charts, driven by a fake
 * database so "today" is fixed. The SQL itself is covered by the DB-backed
 * spending suites; here the point is what the chat is told.
 */
import { ChartPayloadSchema, ChartQuerySchema } from '../../src/agent/contract';
import { buildChart } from '../../src/agent/charts/buildChart';
import { filterSpendData } from '../../src/agent/spending/chatSpending';
import { getSpendingHandler, getSpendingInput } from '../../src/agent/tools/get_spending';
import { getSpendingTrendHandler, getSpendingTrendInput } from '../../src/agent/tools/get_spending_trend';
import { clearTools, listTools, runTool, type ToolContext, type ToolDb } from '../../src/agent/tools/registry';
import { registerChartTools } from '../../src/agent/tools/registerChartTools';
import { registerTxnWatchlistTools } from '../../src/agent/tools/registerTxnWatchlistTools';

const NOW = new Date('2026-12-22T17:00:00Z');
const USER = 'user_chat_spend';

type Txn = {
  id: string;
  date: string;
  amount: number;
  transaction_type: 'debit' | 'credit';
  spend_kind: string;
  category: string | null;
  merchant: string;
  bank_account_id: string;
};

let seq = 0;
function txn(date: string, amount: number, merchant: string, category: string | null, extra: Partial<Txn> = {}): Txn {
  seq += 1;
  return {
    id: `bt_${String(seq).padStart(4, '0')}`,
    date,
    amount: Math.abs(amount),
    transaction_type: amount < 0 ? 'credit' : 'debit',
    spend_kind: amount < 0 ? 'refund' : 'purchase',
    category,
    merchant,
    bank_account_id: 'card_cad',
    ...extra,
  };
}

const TXNS: Txn[] = [
  // December to the 22nd: dining 150 over 4 purchases, groceries 80, pets 30.
  txn('2026-12-03', 60, 'EXAMPLE BISTRO', 'dining'),
  txn('2026-12-10', 45, 'NOODLE HOUSE', 'dining'),
  txn('2026-12-15', 40, 'EXAMPLE BISTRO', 'dining'),
  txn('2026-12-18', 5, 'CORNER CAFE', 'dining'),
  txn('2026-12-05', 80, 'EXAMPLE GROCER', 'groceries'),
  txn('2026-12-06', 30, 'PET SUPPLY CO', 'c_pets'),
  // 1 to 22 November: dining 50, groceries 100.
  txn('2026-11-04', 30, 'EXAMPLE BISTRO', 'dining'),
  txn('2026-11-12', 20, 'CORNER CAFE', 'dining'),
  txn('2026-11-08', 100, 'EXAMPLE GROCER', 'groceries'),
  // Late November: outside the month-to-date comparison, inside the month.
  txn('2026-11-28', 70, 'NOODLE HOUSE', 'dining'),
  txn('2026-10-09', 90, 'EXAMPLE BISTRO', 'dining'),
  // Never spending: a card payment, pay, and a US-dollar card.
  txn('2026-12-08', 500, 'PAYMENT THANK YOU', null, { spend_kind: 'payment' }),
  txn('2026-12-09', -2000, 'EXAMPLE PAYROLL', null, { spend_kind: 'income' }),
  txn('2026-12-11', 25, 'US DINER', 'dining', { bank_account_id: 'card_usd' }),
];

function fakeDb(txns: Txn[] = TXNS, custom = [{ key: 'c_pets', label: 'Pets' }]): ToolDb & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    query: async (text: string, values: unknown[] = []) => {
      calls.push(text);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET)/.test(text)) return { rows: [] };
      if (values[0] !== USER) return { rows: text.includes('MIN(') ? [{ d: null }] : [] };
      if (text.includes('spending_currency')) return { rows: [] };
      if (text.includes('FROM bank_accounts')) {
        return {
          rows: [
            { id: 'card_cad', bank_name: 'Example Bank', account_number_last4: '1234', currency: 'CAD', source: 'plaid' },
            { id: 'card_usd', bank_name: 'Other Bank', account_number_last4: null, currency: 'USD', source: 'statement' },
          ],
        };
      }
      if (text.includes('MIN(bt.transaction_date)')) {
        return { rows: [{ d: txns.map((t) => t.date).sort()[0] ?? null }] };
      }
      if (text.includes('FROM user_categories')) return { rows: custom };
      if (text.includes('FROM bank_transactions bt')) {
        const from = String(values[1]);
        const to = String(values[2]);
        return {
          rows: txns
            .filter((t) => t.date >= from && t.date <= to)
            .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
            .map((t) => ({ ...t, pending: false, is_duplicate: false, created_at: null, source: 'plaid' })),
        };
      }
      throw new Error(`fakeDb: unexpected query ${text.slice(0, 60)}`);
    },
  };
}

function ctx(db: ToolDb = fakeDb(), userId: string = USER): ToolContext {
  return {
    userId,
    conversationId: '00000000-0000-0000-0000-000000000001',
    displayCurrency: 'CAD',
    db,
    timezone: 'America/Toronto',
    now: () => NOW,
  };
}

type SpendingResult = {
  rows: Array<{ date: string; merchant: string; amount: number; category: string; card: string }>;
  asOf: string;
  currency: string;
  truncated?: true;
  period: { from: string; to: string };
  comparedWith: { from: string; to: string; coverage: string } | null;
  filter?: { category?: string; merchant?: string };
  totals: { spend: number; purchases: number; previousSpend: number | null; change: number | null };
  categories: Array<{ category: string; total: number; previousTotal: number | null; change: number | null }>;
  merchants: Array<{ merchant: string; total: number; previousTotal: number | null; change: number | null }>;
  biggestIncreases: Array<{ merchant: string; change: number | null }>;
  purchaseCount: number;
  otherCurrencies?: Array<{ currency: string; spend: number }>;
  message?: string;
  error?: { code: string; options?: Array<{ key: string; label: string }> };
};

describe('get_spending', () => {
  it('reports this month against the same days of last month, by category', async () => {
    const out = (await getSpendingHandler({}, ctx())) as SpendingResult;
    expect(out.period).toEqual({ from: '2026-12-01', to: '2026-12-22' });
    expect(out.comparedWith).toEqual({ from: '2026-11-01', to: '2026-11-22', coverage: 'full' });
    expect(out).toMatchObject({ currency: 'CAD', asOf: '2026-12-22' });
    expect(out.totals).toMatchObject({ spend: 260, purchases: 6, previousSpend: 150, change: 110 });
    expect(out.categories).toEqual([
      { category: 'Dining', total: 150, purchases: 4, previousTotal: 50, change: 100 },
      { category: 'Groceries', total: 80, purchases: 1, previousTotal: 100, change: -20 },
      { category: 'Pets', total: 30, purchases: 1, previousTotal: 0, change: 30 },
    ]);
    // The US-dollar card is listed apart, never added in.
    expect(out.otherCurrencies).toEqual([{ currency: 'USD', spend: 25 }]);
  });

  it('answers "why is Dining up": the category alone, its merchants and what rose', async () => {
    const out = (await getSpendingHandler({ category: 'Dining' }, ctx())) as SpendingResult;
    expect(out.filter).toEqual({ category: 'Dining' });
    expect(out.totals).toMatchObject({ spend: 150, purchases: 4, previousSpend: 50, change: 100 });
    expect(out.categories).toEqual([
      { category: 'Dining', total: 150, purchases: 4, previousTotal: 50, change: 100 },
    ]);
    expect(out.merchants.map((m) => [m.merchant, m.total, m.previousTotal, m.change])).toEqual([
      ['EXAMPLE BISTRO', 100, 30, 70],
      ['NOODLE HOUSE', 45, 0, 45],
      ['CORNER CAFE', 5, 20, -15],
    ]);
    expect(out.biggestIncreases.map((m) => m.merchant)).toEqual(['EXAMPLE BISTRO', 'NOODLE HOUSE']);
    expect(out.rows.map((r) => r.merchant)).toEqual(['CORNER CAFE', 'EXAMPLE BISTRO', 'NOODLE HOUSE', 'EXAMPLE BISTRO']);
    expect(out.rows.every((r) => r.category === 'Dining' && r.card.includes('Example Bank'))).toBe(true);
    expect(out.purchaseCount).toBe(4);
    // Dining on the US-dollar card is still listed apart.
    expect(out.otherCurrencies).toEqual([{ currency: 'USD', spend: 25 }]);
    const pets = (await getSpendingHandler({ category: 'Pets' }, ctx())) as SpendingResult;
    expect(pets.otherCurrencies).toBeUndefined();
  });

  it('works for a category the user made, by its name', async () => {
    const out = (await getSpendingHandler({ category: 'pets' }, ctx())) as SpendingResult;
    expect(out.filter).toEqual({ category: 'Pets' });
    expect(out.totals).toMatchObject({ spend: 30, purchases: 1, previousSpend: 0, change: 30 });

    const later = fakeDb(
      [...TXNS, txn('2026-12-20', 12, 'LAKE MARINA', 'c_cottage_trips')],
      [{ key: 'c_pets', label: 'Pets' }, { key: 'c_cottage_trips', label: 'Cottage trips' }],
    );
    const added = (await getSpendingHandler({ category: 'Cottage trips' }, ctx(later))) as SpendingResult;
    expect(added.totals.spend).toBe(12);
    expect(added.categories.map((c) => c.category)).toEqual(['Cottage trips']);
  });

  it('lists the categories that exist when the name matches none', async () => {
    const out = (await getSpendingHandler({ category: 'restaurants' }, ctx())) as SpendingResult;
    expect(out.error?.code).toBe('UNKNOWN_CATEGORY');
    expect(out.error?.options).toEqual(expect.arrayContaining([
      { key: 'dining', label: 'Dining' },
      { key: 'c_pets', label: 'Pets' },
    ]));
  });

  it('filters by merchant, sorts by size and cuts at the limit', async () => {
    const bistro = (await getSpendingHandler({ merchant: 'bistro', period: 'last_90_days' }, ctx())) as SpendingResult;
    expect(bistro.filter).toEqual({ merchant: 'bistro' });
    expect(bistro.totals.spend).toBe(220);
    expect(bistro.rows.every((r) => r.merchant === 'EXAMPLE BISTRO')).toBe(true);

    const largest = (await getSpendingHandler({ sort: 'largest', limit: 2 }, ctx())) as SpendingResult;
    expect(largest.rows.map((r) => r.amount)).toEqual([80, 60]);
    expect(largest.truncated).toBe(true);
    expect(largest.purchaseCount).toBe(6);
  });

  it('takes a custom range and rejects a bad one', async () => {
    const out = (await getSpendingHandler({ from: '2026-11-01', to: '2026-11-30', category: 'dining' }, ctx())) as SpendingResult;
    expect(out.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(out.totals.spend).toBe(120);
    const bad = (await getSpendingHandler({ period: 'last_month', from: '2026-11-01' }, ctx())) as SpendingResult;
    expect(bad.error?.code).toBe('INVALID_INPUT');
  });

  it('says so when there is no earlier period or no spending', async () => {
    const fresh = fakeDb([txn('2026-12-10', 20, 'CORNER CAFE', 'dining')]);
    const out = (await getSpendingHandler({ category: 'dining' }, ctx(fresh))) as SpendingResult;
    expect(out.comparedWith?.coverage).toBe('none');
    expect(out.totals).toMatchObject({ spend: 20, previousSpend: null, change: null });
    expect(out.merchants[0]).toMatchObject({ previousTotal: null, change: null });

    const empty = (await getSpendingHandler({ category: 'travel' }, ctx())) as SpendingResult;
    expect(empty.totals.spend).toBe(0);
    expect(empty.message).toMatch(/No card spending/);
  });

  it('is scoped to the caller, runs read-only and returns no ids', async () => {
    const db = fakeDb();
    const other = (await getSpendingHandler({}, ctx(db, 'user_someone_else'))) as SpendingResult;
    expect(other.totals.spend).toBe(0);
    expect(other.rows).toEqual([]);
    expect(db.calls[0]).toBe('BEGIN READ ONLY');

    const mine = await getSpendingHandler({}, ctx());
    expect(JSON.stringify(mine)).not.toMatch(/bt_\d{4}|card_cad|c_pets/);
  });

  it('refuses unknown input keys', () => {
    expect(getSpendingInput.safeParse({ userId: 'x' }).success).toBe(false);
    expect(getSpendingInput.safeParse({ period: 'next_year' }).success).toBe(false);
    expect(getSpendingInput.safeParse({ limit: 51 }).success).toBe(false);
  });
});

type TrendResult = {
  rows: Array<{ month: string; total: number; purchases: number; monthToDate?: true }>;
  asOf: string;
  currency: string;
  filter?: { category?: string };
  monthlyAverage: number | null;
  averagedMonths: number;
  categories: Array<{ category: string; totals: number[]; monthlyAverage: number | null }>;
  error?: { code: string };
};

describe('get_spending_trend', () => {
  it('gives one category month by month with the average of finished months', async () => {
    const out = (await getSpendingTrendHandler({ months: 3, category: 'dining' }, ctx())) as TrendResult;
    expect(out.rows).toEqual([
      { month: '2026-10', total: 90, purchases: 1 },
      { month: '2026-11', total: 120, purchases: 3 },
      { month: '2026-12', total: 150, purchases: 4, monthToDate: true },
    ]);
    // October is only partly covered by the history (it starts on the 9th).
    expect(out).toMatchObject({ currency: 'CAD', asOf: '2026-12-22', averagedMonths: 1, monthlyAverage: 120 });
    expect(out.filter).toEqual({ category: 'Dining' });
  });

  it('lists every category by month when none is named', async () => {
    const out = (await getSpendingTrendHandler({ months: 2 }, ctx())) as TrendResult;
    expect(out.rows.map((r) => r.total)).toEqual([220, 260]);
    expect(out.categories).toEqual([
      { category: 'Dining', totals: [120, 150], monthlyAverage: 120 },
      { category: 'Groceries', totals: [100, 80], monthlyAverage: 100 },
      { category: 'Pets', totals: [0, 30], monthlyAverage: 0 },
    ]);
  });

  it('defaults to six months and validates input', async () => {
    const out = (await getSpendingTrendHandler({}, ctx())) as TrendResult;
    expect(out.rows).toHaveLength(6);
    expect(getSpendingTrendInput.safeParse({ months: 1 }).success).toBe(false);
    expect(getSpendingTrendInput.safeParse({ months: 25 }).success).toBe(false);
    const bad = (await getSpendingTrendHandler({ category: 'nope' }, ctx())) as TrendResult;
    expect(bad.error?.code).toBe('UNKNOWN_CATEGORY');
  });
});

describe('spending charts', () => {
  const chartCtx = (db: ToolDb = fakeDb()) => ({
    userId: USER,
    displayCurrency: 'CAD' as const,
    db,
    timezone: 'America/Toronto',
    now: () => NOW,
  });

  it('spending_by_category: a bar per category with last period beside it', async () => {
    const result = await buildChart({ kind: 'spending_by_category' }, chartCtx());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const chart = ChartPayloadSchema.parse(result.chart);
    expect(chart).toMatchObject({
      kind: 'spending_by_category',
      type: 'bar',
      title: 'Spending by category, this month',
      range: null,
      rangeOptions: [],
      params: { period: 'this_month' },
      defaultCurrency: 'CAD',
      valueFormat: 'currency',
      asOf: '2026-12-22',
    });
    expect(chart.series).toEqual({
      CAD: [
        { x: 'Dining', y: 150, b: 50 },
        { x: 'Groceries', y: 80, b: 100 },
        { x: 'Pets', y: 30, b: 0 },
      ],
    });
    expect(chart.footnotes).toEqual([
      'Compared with 2026-11-01 to 2026-11-22.',
      'Shows CAD only. Not included: USD.',
    ]);
  });

  it('spending_by_merchant: the merchants inside one category', async () => {
    const result = await buildChart({ kind: 'spending_by_merchant', category: 'Dining' }, chartCtx());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chart.title).toBe('Dining by merchant, this month');
    expect(result.chart.params).toEqual({ period: 'this_month', category: 'dining' });
    expect(result.chart.series.CAD).toEqual([
      { x: 'EXAMPLE BISTRO', y: 100, b: 30 },
      { x: 'NOODLE HOUSE', y: 45, b: 0 },
      { x: 'CORNER CAFE', y: 5, b: 20 },
    ]);
  });

  it('spending_trend: a bar per month, for a custom category too', async () => {
    const result = await buildChart({ kind: 'spending_trend', months: 3, category: 'dining' }, chartCtx());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chart).toMatchObject({
      title: 'Dining by month',
      params: { months: 3, category: 'dining' },
      asOf: '2026-12-22',
      footnotes: ['December 2026 is month to date.'],
    });
    expect(result.chart.series.CAD).toEqual([
      { x: '2026-10', y: 90 },
      { x: '2026-11', y: 120 },
      { x: '2026-12', y: 150 },
    ]);

    const pets = await buildChart({ kind: 'spending_trend', category: 'Pets' }, chartCtx());
    expect(pets.ok && pets.chart.title).toBe('Pets by month');
    expect(pets.ok && pets.chart.params).toEqual({ months: 6, category: 'c_pets' });
  });

  it('leaves the comparison out when history does not reach it, and says when there is nothing', async () => {
    const fresh = fakeDb([txn('2026-12-10', 20, 'CORNER CAFE', 'dining')]);
    const result = await buildChart({ kind: 'spending_by_category', period: 'this_month' }, chartCtx(fresh));
    expect(result.ok && result.chart.series.CAD).toEqual([{ x: 'Dining', y: 20 }]);
    expect(result.ok && result.chart.footnotes).toEqual([]);

    const empty = await buildChart({ kind: 'spending_by_merchant', category: 'travel' }, chartCtx());
    expect(empty.ok && empty.chart.series.CAD).toEqual([]);
    expect(empty.ok && empty.chart.footnotes[0]).toBe('No card spending found for this period.');
  });

  it('keeps a custom range in params so the same chart can be built again', async () => {
    const result = await buildChart(
      { kind: 'spending_by_category', from: '2026-11-01', to: '2026-11-30' },
      chartCtx(),
    );
    expect(result.ok && result.chart.params).toEqual({ period: 'custom', from: '2026-11-01', to: '2026-11-30' });
    expect(result.ok && result.chart.title).toBe('Spending by category, 2026-11-01 to 2026-11-30');
  });

  it('uses the spending currency as the series key even when it is not a display currency', async () => {
    const db = fakeDb();
    const original = db.query;
    db.query = async (text, values) => {
      const out = await original(text, values);
      if (text.includes('spending_currency')) return { rows: [] };
      if (text.includes('FROM bank_accounts')) {
        return { rows: [{ id: 'card_cad', bank_name: 'Euro Bank', account_number_last4: null, currency: 'EUR', source: 'statement' }] };
      }
      return out;
    };
    const result = await buildChart({ kind: 'spending_trend', months: 2 }, chartCtx(db));
    expect(result.ok && Object.keys(result.chart.series)).toEqual(['EUR']);
    expect(result.ok && result.chart.defaultCurrency).toBe('CAD');
  });

  it('returns the category options for an unknown category', async () => {
    const result = await buildChart({ kind: 'spending_by_merchant', category: 'restaurants' }, chartCtx());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(400);
    expect(result.error.code).toBe('UNKNOWN_CATEGORY');
  });

  it('GET /chart query accepts the spending parameters as text', () => {
    const parsed = ChartQuerySchema.safeParse({ kind: 'spending_trend', months: '12', category: 'c_pets' });
    expect(parsed.success && parsed.data.months).toBe(12);
    expect(ChartQuerySchema.safeParse({ kind: 'spending_trend', months: '99' }).success).toBe(false);
    expect(ChartQuerySchema.safeParse({ kind: 'spending_by_category', period: 'someday' }).success).toBe(false);
  });
});

describe('registered tools', () => {
  beforeAll(() => {
    clearTools();
    registerTxnWatchlistTools();
    registerChartTools();
  });
  afterAll(() => clearTools());

  it('registers both spending tools and runs them through the registry', async () => {
    expect(listTools().map((t) => t.name)).toEqual(expect.arrayContaining(['get_spending', 'get_spending_trend']));
    const out = (await runTool('get_spending', { category: 'Dining' }, ctx())) as SpendingResult;
    expect(out.totals.change).toBe(100);
    const invalid = (await runTool('get_spending', { userId: 'x' }, ctx())) as { error: { code: string } };
    expect(invalid.error.code).toBe('INVALID_INPUT');
  });

  it('render_chart gives the model a summary and the client the chart', async () => {
    const out = (await runTool('render_chart', { kind: 'spending_by_merchant', category: 'Dining' }, ctx())) as {
      kind: string;
      title: string;
      pointCount: number;
      chart: unknown;
    };
    expect(out).toMatchObject({ kind: 'spending_by_merchant', title: 'Dining by merchant, this month', pointCount: 3 });
    expect(ChartPayloadSchema.safeParse(out.chart).success).toBe(true);
  });
});

describe('filterSpendData', () => {
  it('returns the data untouched with no filter', () => {
    const data = { accounts: [], rows: [], customCategories: [], earliestDate: null };
    expect(filterSpendData(data, { category: null, merchant: null })).toBe(data);
  });
});
