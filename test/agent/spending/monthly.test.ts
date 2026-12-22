/**
 * GET /spending/monthly: the pure builder and the `months` value.
 */
import { buildSpendingMonthly, monthlyStart, resolveMonths } from '../../../src/agent/spending/monthly';
import type { SpendData, SpendRow } from '../../../src/agent/spending/rows';

const NOW = new Date('2026-12-21T17:00:00Z');
const TZ = 'America/Toronto';
const TODAY = '2026-12-21';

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
      { id: 'card_usd', institution: 'Other Bank', last4: null, currency: 'USD', source: 'statement' },
    ],
    rows,
    customCategories: [{ key: 'c_pets', label: 'Pets' }],
    earliestDate,
  };
}

describe('resolveMonths', () => {
  it('defaults to 12 and accepts 2 to 24', () => {
    expect(resolveMonths(undefined)).toEqual({ ok: true, value: 12 });
    expect(resolveMonths('')).toEqual({ ok: true, value: 12 });
    expect(resolveMonths('2')).toEqual({ ok: true, value: 2 });
    expect(resolveMonths('24')).toEqual({ ok: true, value: 24 });
  });

  it('rejects anything else', () => {
    for (const raw of ['1', '25', '6.5', 'six', '-3']) {
      expect(resolveMonths(raw).ok).toBe(false);
    }
  });
});

describe('monthlyStart', () => {
  it('is the first day of the oldest month, across a year end', () => {
    expect(monthlyStart('2026-12-21', 12)).toBe('2026-01-01');
    expect(monthlyStart('2026-03-31', 4)).toBe('2025-12-01');
  });
});

describe('buildSpendingMonthly', () => {
  it('lists every month oldest first, zeros included', () => {
    const out = buildSpendingMonthly(dataOf([row({ date: '2026-12-02', amount: 40 })]), 4, TODAY, NOW, TZ);
    expect(out.months).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
    expect(out.totals).toEqual([0, 0, 0, 40]);
    expect(out.categories).toEqual([
      { category: 'groceries', totals: [0, 0, 0, 40], counts: [0, 0, 0, 1], monthlyAverage: 0 },
    ]);
    expect(out).toMatchObject({ currency: 'CAD', timezone: TZ, averagedMonths: 3, monthlyAverage: 0 });
  });

  it('averages finished months only: the current month is left out', () => {
    const out = buildSpendingMonthly(
      dataOf([
        row({ date: '2026-09-10', amount: 100 }),
        row({ date: '2026-10-10', amount: 200 }),
        row({ date: '2026-11-10', amount: 300 }),
        row({ date: '2026-12-10', amount: 900 }),
      ]),
      4,
      TODAY,
      NOW,
      TZ,
    );
    expect(out.averagedMonths).toBe(3);
    expect(out.monthlyAverage).toBe(200);
    expect(out.categories[0]?.monthlyAverage).toBe(200);
  });

  it('leaves out months before the first full month of history', () => {
    const rows = [
      row({ date: '2026-10-20', amount: 30 }),
      row({ date: '2026-11-10', amount: 300 }),
      row({ date: '2026-12-10', amount: 50 }),
    ];
    const out = buildSpendingMonthly(dataOf(rows, '2026-10-20'), 6, TODAY, NOW, TZ);
    // October is only partly covered, so November is the one averaged month.
    expect(out.averagedMonths).toBe(1);
    expect(out.monthlyAverage).toBe(300);
    expect(out.totals).toEqual([0, 0, 0, 30, 300, 50]);
  });

  it('has no average when no finished month is covered', () => {
    const out = buildSpendingMonthly(dataOf([row({ date: '2026-12-10', amount: 50 })], '2026-12-03'), 12, TODAY, NOW, TZ);
    expect(out.averagedMonths).toBe(0);
    expect(out.monthlyAverage).toBeNull();
    expect(out.categories[0]?.monthlyAverage).toBeNull();
  });

  it('counts purchases minus refunds, and nothing else', () => {
    const out = buildSpendingMonthly(
      dataOf([
        row({ date: '2026-11-03', amount: 80 }),
        row({ date: '2026-11-05', amount: -20 }),
        row({ date: '2026-11-06', amount: 500, kind: 'payment' }),
        row({ date: '2026-11-07', amount: -3000, kind: 'income' }),
        row({ date: '2026-11-08', amount: 40, isDuplicate: true }),
        row({ date: '2026-11-09', amount: 70, accountId: 'card_usd' }),
        row({ date: '2026-11-10', amount: 15, accountId: 'unknown' }),
      ]),
      2,
      TODAY,
      NOW,
      TZ,
    );
    expect(out.totals).toEqual([60, 0]);
    expect(out.categories).toEqual([{ category: 'groceries', totals: [60, 0], counts: [2, 0], monthlyAverage: 60 }]);
  });

  it('keeps custom categories, sends unknown ones to other, and sorts by average', () => {
    const out = buildSpendingMonthly(
      dataOf([
        row({ date: '2026-11-03', amount: 10, category: 'c_pets' }),
        row({ date: '2026-11-04', amount: 90, category: 'not_a_category' }),
        row({ date: '2026-11-05', amount: 50, category: null }),
        row({ date: '2026-11-06', amount: 20 }),
      ]),
      2,
      TODAY,
      NOW,
      TZ,
    );
    expect(out.categories.map((c) => [c.category, c.monthlyAverage])).toEqual([
      ['other', 140],
      ['groceries', 20],
      ['c_pets', 10],
    ]);
    expect(out.customCategories).toEqual([{ key: 'c_pets', label: 'Pets' }]);
  });
});
