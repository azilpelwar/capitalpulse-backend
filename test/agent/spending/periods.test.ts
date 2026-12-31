/**
 * GET /spending/period: range resolution and the pure builder.
 */
import {
  addMonths,
  buildSpendingPeriod,
  daysBetween,
  isIsoDate,
  MAX_PERIOD_DAYS,
  resolvePeriod,
  type ResolvedPeriod,
} from '../../../src/agent/spending/periods';
import type { SpendData, SpendRow } from '../../../src/agent/spending/rows';

const NOW = new Date('2026-12-21T17:00:00Z');
const TZ = 'America/Toronto';

function resolved(request: Parameters<typeof resolvePeriod>[0], today = '2026-12-21'): ResolvedPeriod {
  const r = resolvePeriod(request, today);
  if (!r.ok) throw new Error(r.message);
  return r.value;
}

let seq = 0;
function row(partial: Partial<SpendRow> & { date: string; amount: number }): SpendRow {
  seq += 1;
  return {
    id: `bt_${String(seq).padStart(4, '0')}`,
    kind: partial.amount < 0 ? 'refund' : 'purchase',
    category: 'groceries',
    merchant: 'Example Grocer',
    accountId: 'card_cad',
    pending: false,
    source: 'plaid',
    isDuplicate: false,
    createdAt: null,
    ...partial,
  };
}

function dataOf(rows: SpendRow[], earliestDate: string | null = '2025-01-01'): SpendData {
  return {
    accounts: [
      { id: 'card_cad', institution: 'Example Bank', last4: '1234', currency: 'CAD', source: 'plaid' },
      { id: 'chq_cad', institution: 'Example Bank', last4: '9876', currency: 'CAD', source: 'plaid' },
      { id: 'card_usd', institution: 'Other Bank', last4: null, currency: 'USD', source: 'statement' },
    ],
    rows,
    customCategories: [{ key: 'c_pets', label: 'Pets' }],
    earliestDate,
  };
}

describe('resolvePeriod', () => {
  it('compares whole calendar months with the whole months before them', () => {
    expect(resolved({ from: '2026-03-01', to: '2026-03-31' }).previous).toEqual({ from: '2026-02-01', to: '2026-02-28', days: 28 });
    expect(resolved({ from: '2026-01-01', to: '2026-02-28' }).previous).toEqual({ from: '2025-11-01', to: '2025-12-31', days: 61 });
    expect(resolved({ from: '2026-03-02', to: '2026-03-31' }).previous).toEqual({ from: '2026-01-31', to: '2026-03-01', days: 30 });
  });

  it('defaults to this month, compared with the same days of last month', () => {
    expect(resolved({})).toEqual({
      preset: 'this_month',
      period: { from: '2026-12-01', to: '2026-12-21', days: 21 },
      previous: { from: '2026-11-01', to: '2026-11-21', days: 21 },
    });
  });

  it('clamps month-to-date comparison to a shorter previous month', () => {
    const r = resolved({ preset: 'this_month' }, '2026-03-31');
    expect(r.previous).toEqual({ from: '2026-02-01', to: '2026-02-28', days: 28 });
  });

  it('last month is the full month, compared with the month before', () => {
    expect(resolved({ preset: 'last_month' }, '2026-01-15')).toEqual({
      preset: 'last_month',
      period: { from: '2025-12-01', to: '2025-12-31', days: 31 },
      previous: { from: '2025-11-01', to: '2025-11-30', days: 30 },
    });
  });

  it('rolling windows compare with the same number of days before', () => {
    expect(resolved({ preset: 'last_30_days' })).toMatchObject({
      period: { from: '2026-11-22', to: '2026-12-21', days: 30 },
      previous: { from: '2026-10-23', to: '2026-11-21', days: 30 },
    });
    expect(resolved({ preset: 'last_90_days' })).toMatchObject({
      period: { from: '2026-09-23', to: '2026-12-21', days: 90 },
      previous: { from: '2026-06-25', to: '2026-09-22', days: 90 },
    });
  });

  it('year to date compares with the same span last year, leap day included', () => {
    expect(resolved({ preset: 'year_to_date' })).toMatchObject({
      period: { from: '2026-01-01', to: '2026-12-21' },
      previous: { from: '2025-01-01', to: '2025-12-21' },
    });
    expect(resolved({ preset: 'year_to_date' }, '2028-02-29').previous).toEqual({ from: '2027-01-01', to: '2027-02-28', days: 59 });
  });

  it('custom ranges are inclusive; from/to alone imply custom', () => {
    expect(resolved({ from: '2026-10-05', to: '2026-10-11' })).toEqual({
      preset: 'custom',
      period: { from: '2026-10-05', to: '2026-10-11', days: 7 },
      previous: { from: '2026-09-28', to: '2026-10-04', days: 7 },
    });
    expect(resolved({ preset: 'custom', from: '2026-10-05', to: '2026-10-05', compare: 'none' }).previous).toBeNull();
  });

  it('rejects bad input with a reason', () => {
    const bad = (request: Parameters<typeof resolvePeriod>[0]) => resolvePeriod(request, '2026-12-21');
    expect(bad({ preset: 'fortnight' })).toMatchObject({ ok: false });
    expect(bad({ preset: 'custom' })).toMatchObject({ ok: false });
    expect(bad({ preset: 'custom', from: '2026-02-30', to: '2026-03-01' })).toMatchObject({ ok: false });
    expect(bad({ preset: 'custom', from: '2026-03-02', to: '2026-03-01' })).toMatchObject({ ok: false });
    expect(bad({ preset: 'this_month', from: '2026-03-01', to: '2026-03-02' })).toMatchObject({ ok: false });
    expect(bad({ compare: 'year' })).toMatchObject({ ok: false });
    expect(bad({ from: '2020-01-01', to: '2026-01-01' })).toMatchObject({ ok: false });
    expect(daysBetween('2024-01-01', '2025-12-31')).toBe(MAX_PERIOD_DAYS);
    expect(bad({ from: '2024-01-01', to: '2025-12-31' })).toMatchObject({ ok: true });
  });

  it('date helpers', () => {
    expect(isIsoDate('2028-02-29')).toBe(true);
    expect(isIsoDate('2027-02-29')).toBe(false);
    expect(isIsoDate('2027-2-9')).toBe(false);
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-01-15', -2)).toBe('2025-11-15');
    expect(addMonths('2028-02-29', 12)).toBe('2029-02-28');
  });
});

describe('buildSpendingPeriod', () => {
  const period = resolved({ from: '2026-12-01', to: '2026-12-07' });

  it('counts purchases and refunds only, with money in apart', () => {
    const out = buildSpendingPeriod(
      dataOf([
        row({ date: '2026-12-01', amount: 40 }),
        row({ date: '2026-12-01', amount: 10.5, category: 'dining', merchant: 'SQ *EXAMPLE CAFE #12' }),
        row({ date: '2026-12-03', amount: -5.5, category: 'dining', merchant: 'Example Cafe' }),
        row({ date: '2026-12-04', amount: 500, kind: 'payment' }),
        row({ date: '2026-12-04', amount: 300, kind: 'transfer', accountId: 'chq_cad' }),
        row({ date: '2026-12-04', amount: 20, kind: 'other' }),
        row({ date: '2026-12-05', amount: -2500, kind: 'income', accountId: 'chq_cad', merchant: 'Example Payroll' }),
        row({ date: '2026-12-06', amount: 99, isDuplicate: true }),
        row({ date: '2026-12-06', amount: 12, accountId: 'unknown_account' }),
        row({ date: '2026-12-08', amount: 77 }),
      ]),
      period,
      NOW,
      TZ,
    );
    expect(out.currency).toBe('CAD');
    expect(out.totals).toEqual({ spend: 45, count: 3, refunds: 5.5, moneyIn: 2500, moneyInCount: 1 });
    expect(out.daily).toHaveLength(7);
    expect(out.daily[0]).toEqual({ date: '2026-12-01', total: 50.5 });
    expect(out.daily[2]).toEqual({ date: '2026-12-03', total: -5.5 });
    expect(out.daily.reduce((sum, d) => sum + d.total, 0)).toBeCloseTo(out.totals.spend, 2);
    expect(out.transactions.map((t) => t.amount)).toEqual([-5.5, 10.5, 40]);
    expect(out.moneyIn).toEqual([
      expect.objectContaining({ date: '2026-12-05', amount: 2500, description: 'Example Payroll', accountLabel: 'Example Bank ••9876' }),
    ]);
    expect(out.transactionsTruncated).toBe(false);
  });

  it('breaks down by category and merchant with the previous period beside each', () => {
    const out = buildSpendingPeriod(
      dataOf([
        row({ date: '2026-12-02', amount: 60 }),
        row({ date: '2026-12-02', amount: 15, category: 'dining', merchant: 'SQ *EXAMPLE CAFE #12 TORONTO' }),
        row({ date: '2026-12-06', amount: 5, category: 'dining', merchant: 'Example Cafe Toronto' }),
        row({ date: '2026-12-06', amount: 30, category: 'c_pets', merchant: 'Example Vet' }),
        row({ date: '2026-12-06', amount: 8, category: 'c_removed', merchant: 'Corner Shop' }),
        // previous period (11-24 .. 11-30)
        row({ date: '2026-11-25', amount: 50 }),
        row({ date: '2026-11-26', amount: 9, category: 'dining', merchant: 'Example Cafe Toronto' }),
        row({ date: '2026-11-27', amount: 22, category: 'travel', merchant: 'Example Rail' }),
      ]),
      period,
      NOW,
      TZ,
    );
    expect(out.previous).toEqual({ from: '2026-11-24', to: '2026-11-30', days: 7, coverage: 'full' });
    expect(out.previousTotals).toMatchObject({ spend: 81, count: 3 });
    expect(out.previousDaily).toHaveLength(7);
    expect(out.byCategory).toEqual([
      { category: 'groceries', total: 60, count: 1, previousTotal: 50 },
      { category: 'c_pets', total: 30, count: 1, previousTotal: 0 },
      { category: 'dining', total: 20, count: 2, previousTotal: 9 },
      { category: 'other', total: 8, count: 1, previousTotal: 0 },
      { category: 'travel', total: 0, count: 0, previousTotal: 22 },
    ]);
    expect(out.byMerchant[0]).toEqual({
      merchantKey: 'EXAMPLE GROCER',
      merchant: 'Example Grocer',
      category: 'groceries',
      total: 60,
      count: 1,
      previousTotal: 50,
    });
    expect(out.byMerchant.find((m) => m.merchantKey === 'EXAMPLE CAFE TORONTO')).toMatchObject({ total: 20, count: 2, previousTotal: 9 });
    expect(out.customCategories).toEqual([{ key: 'c_pets', label: 'Pets' }]);
  });

  it('never adds another currency into the totals', () => {
    const out = buildSpendingPeriod(
      dataOf([
        row({ date: '2026-12-02', amount: 60 }),
        row({ date: '2026-12-02', amount: 200, accountId: 'card_usd' }),
        row({ date: '2026-11-25', amount: 80, accountId: 'card_usd' }),
      ]),
      period,
      NOW,
      TZ,
    );
    expect(out.totals.spend).toBe(60);
    expect(out.otherCurrencies).toEqual([{ currency: 'USD', spend: 200, previousSpend: 80, moneyIn: 0, previousMoneyIn: 0 }]);
  });

  it('reports how far history reaches into the previous period', () => {
    const rows = [row({ date: '2026-12-02', amount: 60 }), row({ date: '2026-11-28', amount: 10 })];
    const partial = buildSpendingPeriod(dataOf(rows, '2026-11-28'), period, NOW, TZ);
    expect(partial.previous?.coverage).toBe('partial');
    expect(partial.previousTotals?.spend).toBe(10);

    const none = buildSpendingPeriod(dataOf([rows[0] as SpendRow], '2026-12-02'), period, NOW, TZ);
    expect(none.previous?.coverage).toBe('none');
    expect(none.previousTotals).toBeNull();
    expect(none.previousDaily).toBeNull();
    expect(none.byCategory[0]?.previousTotal).toBeNull();
    expect(none.byMerchant[0]?.previousTotal).toBeNull();

    const off = buildSpendingPeriod(dataOf(rows), resolved({ from: '2026-12-01', to: '2026-12-07', compare: 'none' }), NOW, TZ);
    expect(off.previous).toBeNull();
    expect(off.previousTotals).toBeNull();
  });
});

describe('buildSpendingPeriod: one merchant written several ways', () => {
  const period = resolved({ from: '2026-12-01', to: '2026-12-07' });

  it('groups web, store-number and branch-code spellings; the rows keep their own text', () => {
    const out = buildSpendingPeriod(
      dataOf([
        row({ date: '2026-12-01', amount: 30, merchant: 'NORTHWIND.CA' }),
        row({ date: '2026-12-02', amount: 20, merchant: 'NORTHWIND.CA' }),
        row({ date: '2026-12-03', amount: 50, merchant: 'NORTHWIND STORE #1234' }),
        row({ date: '2026-12-04', amount: 15, merchant: 'NORTHWIND GARDEN CENTRE' }),
        row({ date: '2026-11-25', amount: 40, merchant: 'NORTHWIND SUPERCENTER #88' }),
      ]),
      period,
      NOW,
      TZ,
    );
    expect(out.byMerchant.map((m) => [m.merchantKey, m.merchant, m.total, m.count, m.previousTotal])).toEqual([
      ['NORTHWIND', 'NORTHWIND', 100, 3, 40],
      ['NORTHWIND GARDEN CENTRE', 'NORTHWIND GARDEN CENTRE', 15, 1, 0],
    ]);
    expect(out.transactions.map((t) => [t.merchant, t.merchantKey])).toEqual([
      ['NORTHWIND GARDEN CENTRE', 'NORTHWIND GARDEN CENTRE'],
      ['NORTHWIND STORE #1234', 'NORTHWIND'],
      ['NORTHWIND.CA', 'NORTHWIND'],
      ['NORTHWIND.CA', 'NORTHWIND'],
    ]);
  });
});
