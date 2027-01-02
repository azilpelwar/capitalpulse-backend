/**
 * Recurring charge detector and insight flags: pure rules, no database.
 * Merchants are invented; nothing in the detector knows a real one.
 */
import {
  buildInsights,
  detectRecurring,
  fitCadence,
  NOT_SUBSCRIPTION_PREFIX,
  seriesId,
  type CancelPlan,
  type InsightFlag,
} from '../../../src/agent/spending/recurring';
import type { SpendData, SpendRow } from '../../../src/agent/spending/rows';

const NOW = new Date('2026-12-21T17:00:00Z');
const TODAY = '2026-12-21';
const TZ = 'America/Toronto';

let seq = 0;
function row(date: string, amount: number, merchant: string, partial: Partial<SpendRow> = {}): SpendRow {
  seq += 1;
  return {
    id: `bt_${String(seq).padStart(5, '0')}`,
    date,
    amount,
    kind: amount < 0 ? 'refund' : 'purchase',
    category: 'subscriptions',
    merchant,
    accountId: 'card_cad',
    pending: false,
    source: 'plaid',
    isDuplicate: false,
    createdAt: null,
    ...partial,
  };
}

function dataOf(rows: SpendRow[], earliestDate: string | null = '2024-12-01'): SpendData {
  return {
    accounts: [
      { id: 'card_cad', institution: 'Example Bank', last4: '1234', currency: 'CAD', source: 'plaid' },
      { id: 'card_cad_2', institution: 'Example Bank', last4: '5678', currency: 'CAD', source: 'plaid' },
      { id: 'card_usd', institution: 'Other Bank', last4: '4321', currency: 'USD', source: 'plaid' },
    ],
    rows,
    customCategories: [],
    earliestDate,
  };
}

/** `count` charges ending at `last`, `stepDays` apart, with small drift. */
function every(stepDays: number, last: string, count: number, amount: number | ((i: number) => number), merchant: string, partial: Partial<SpendRow> = {}): SpendRow[] {
  const out: SpendRow[] = [];
  const end = new Date(`${last}T00:00:00Z`).getTime();
  for (let i = count - 1; i >= 0; i -= 1) {
    const drift = [0, 1, -1, 1][i % 4] as number;
    const d = new Date(end - i * stepDays * 86_400_000 + (i === 0 ? 0 : drift) * 86_400_000).toISOString().slice(0, 10);
    out.push(row(d, typeof amount === 'function' ? amount(count - 1 - i) : amount, merchant, partial));
  }
  return out;
}

function flagsOf(out: { flags: InsightFlag[] }, kind: string): InsightFlag[] {
  return out.flags.filter((f) => f.kind === kind);
}

describe('fitCadence', () => {
  it('accepts drift of a few days and one skipped charge', () => {
    expect(fitCadence(['2026-01-05', '2026-02-04', '2026-03-07', '2026-04-05'])).toBe('monthly');
    expect(fitCadence(['2026-01-05', '2026-02-04', '2026-04-05', '2026-05-05', '2026-06-04', '2026-07-05'])).toBe('monthly');
    expect(fitCadence(['2026-11-23', '2026-11-30', '2026-12-08', '2026-12-14'])).toBe('weekly');
    expect(fitCadence(['2026-03-01', '2026-06-02', '2026-09-01'])).toBe('quarterly');
    expect(fitCadence(['2025-12-10', '2026-12-08'])).toBe('yearly');
  });

  it('rejects too few charges and irregular gaps', () => {
    expect(fitCadence(['2026-11-01', '2026-12-01'])).toBeNull();
    expect(fitCadence(['2026-01-05', '2026-01-19', '2026-03-02', '2026-03-09'])).toBeNull();
    expect(fitCadence(['2026-11-30', '2026-12-08', '2026-12-14'])).toBeNull();
  });
});

describe('detectRecurring', () => {
  it('finds a monthly series and projects its cost', () => {
    const data = dataOf(every(30, '2026-12-05', 6, 14.99, 'Example Stream'));
    const [s, ...rest] = detectRecurring(data, TODAY);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({
      id: seriesId('EXAMPLE STREAM', 'CAD', 'monthly', 0),
      merchantKey: 'EXAMPLE STREAM',
      merchant: 'Example Stream',
      category: 'subscriptions',
      currency: 'CAD',
      cadence: 'monthly',
      amountType: 'fixed',
      typicalAmount: 14.99,
      monthlyEquivalent: 14.99,
      yearlyCost: 179.88,
      chargeCount: 6,
      lastCharge: { date: '2026-12-05', amount: 14.99 },
      expectedNextDate: '2027-01-05',
      status: 'active',
      cardLabel: 'Example Bank ••1234',
    });
    expect(s?.recentCharges).toHaveLength(6);
    expect(s?.recentCharges[0]?.date).toBe('2026-12-05');
  });

  it('handles weekly, quarterly and yearly cadences', () => {
    const data = dataOf([
      ...every(7, '2026-12-18', 8, 12, 'Example Meal Box'),
      ...every(91, '2026-11-02', 4, 45, 'Example Water Utility', { category: 'bills' }),
      ...every(365, '2026-06-10', 2, 120, 'Example Domain Host'),
    ]);
    const byMerchant = new Map(detectRecurring(data, TODAY).map((s) => [s.merchantKey, s]));
    expect(byMerchant.get('EXAMPLE MEAL BOX')).toMatchObject({ cadence: 'weekly', monthlyEquivalent: 52, yearlyCost: 624, expectedNextDate: '2026-12-25' });
    expect(byMerchant.get('EXAMPLE WATER UTILITY')).toMatchObject({ cadence: 'quarterly', monthlyEquivalent: 15, yearlyCost: 180, expectedNextDate: '2027-02-02' });
    expect(byMerchant.get('EXAMPLE DOMAIN HOST')).toMatchObject({ cadence: 'yearly', monthlyEquivalent: 10, yearlyCost: 120, expectedNextDate: '2027-06-10' });
  });

  it('treats a monthly bill that moves as variable, and ignores shopping habits', () => {
    const bill = every(30, '2026-12-02', 6, (i) => [80, 95, 70, 110, 88, 92][i] as number, 'Example Power Co', { category: 'bills' });
    const groceries = [
      row('2026-11-02', 61.2, 'Example Grocer'),
      row('2026-11-06', 18.4, 'Example Grocer'),
      row('2026-11-19', 95.1, 'Example Grocer'),
      row('2026-12-01', 33.3, 'Example Grocer'),
      row('2026-12-15', 71.9, 'Example Grocer'),
    ];
    const weeklyHabit = every(7, '2026-12-19', 8, (i) => 20 + i * 7, 'Example Market');
    const out = detectRecurring(dataOf([...bill, ...groceries, ...weeklyHabit]), TODAY);
    expect(out.map((s) => s.merchantKey)).toEqual(['EXAMPLE POWER CO']);
    expect(out[0]).toMatchObject({ amountType: 'variable', cadence: 'monthly', typicalAmount: 90 });
  });

  it('finds a subscription inside a merchant that also has one-off purchases', () => {
    const data = dataOf([
      ...every(30, '2026-12-10', 5, 9.99, 'Example Marketplace'),
      row('2026-10-03', 54.2, 'Example Marketplace', { category: 'shopping' }),
      row('2026-11-21', 130, 'Example Marketplace', { category: 'shopping' }),
      row('2026-12-12', 18.75, 'Example Marketplace', { category: 'shopping' }),
    ]);
    const out = detectRecurring(data, TODAY);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ cadence: 'monthly', typicalAmount: 9.99, chargeCount: 5, id: seriesId('EXAMPLE MARKETPLACE', 'CAD', 'monthly', 0) });
  });

  it('keeps currencies apart and marks a series lapsed once the charge is overdue', () => {
    const data = dataOf([
      ...every(30, '2026-12-05', 4, 10, 'Example Cloud'),
      ...every(30, '2026-12-06', 4, 8, 'Example Cloud', { accountId: 'card_usd' }),
      ...every(30, '2026-09-01', 5, 20, 'Example Gym', { category: 'personal' }),
    ]);
    const out = detectRecurring(data, TODAY);
    expect(out.filter((s) => s.merchantKey === 'EXAMPLE CLOUD').map((s) => s.currency).sort()).toEqual(['CAD', 'USD']);
    expect(new Set(out.map((s) => s.id)).size).toBe(3);
    expect(out.find((s) => s.merchantKey === 'EXAMPLE GYM')?.status).toBe('lapsed');
  });

  it('ignores duplicates, payments and future rows', () => {
    const base = every(30, '2026-12-05', 4, 10, 'Example Cloud');
    const data = dataOf([
      ...base,
      row('2026-12-05', 10, 'Example Cloud', { isDuplicate: true }),
      row('2026-12-09', 10, 'Example Cloud', { kind: 'payment' }),
      row('2027-01-05', 10, 'Example Cloud'),
    ]);
    expect(detectRecurring(data, TODAY)[0]).toMatchObject({ chargeCount: 4, lastCharge: { date: '2026-12-05' } });
  });
});

describe('detectRecurring: money that came back', () => {
  const fee = { category: 'fees', accountId: 'card_cad_2' } as const;

  it('does not list a fee that the bank gives back each time, whatever the wording or the day', () => {
    const fees = every(30, '2026-12-05', 12, 6, 'ACCOUNT FEE', fee);
    const back = fees.map((f, i) => {
      const day = new Date(Date.parse(`${f.date}T00:00:00Z`) + [0, 2, -1][i % 3]! * 86_400_000).toISOString().slice(0, 10);
      return row(day, -6, i % 2 ? 'ACCOUNT FEE REBATE' : 'Refund Account Fee', fee);
    });
    expect(detectRecurring(dataOf([...fees, ...back]), TODAY)).toEqual([]);
  });

  it('keeps only the months that were really paid when some were given back', () => {
    const fees = every(30, '2026-12-05', 12, 6, 'ACCOUNT FEE', fee);
    // The newest eight were given back; the four before them were paid.
    const back = fees.slice(4).map((f) => row(f.date, -6, 'ACCOUNT FEE REBATE', fee));
    const [series] = detectRecurring(dataOf([...fees, ...back]), TODAY);
    expect(series).toMatchObject({ chargeCount: 4, typicalAmount: 6, status: 'lapsed' });
  });

  it('counts what was really paid when part of each charge comes back', () => {
    const charges = every(30, '2026-12-05', 6, 20, 'Example Cloud');
    const back = charges.map((c) => row(c.date, -5, 'Example Cloud'));
    const [series] = detectRecurring(dataOf([...charges, ...back]), TODAY);
    expect(series).toMatchObject({ chargeCount: 6, typicalAmount: 15, monthlyEquivalent: 15 });
  });

  it('leaves a charge alone when the money back is for someone else, another account, larger, or long after', () => {
    const charges = every(30, '2026-12-05', 6, 20, 'Example Cloud');
    const data = dataOf([
      ...charges,
      row('2026-12-06', -20, 'Sample Gym'),
      row('2026-12-06', -20, 'Example Cloud', { accountId: 'card_cad_2' }),
      row('2026-12-06', -45, 'Example Cloud'),
      row('2026-12-06', -20, 'Example Cloud', { kind: 'payment' }),
      row('2026-03-20', -20, 'Example Cloud'),
    ]);
    expect(detectRecurring(data, TODAY)[0]).toMatchObject({ chargeCount: 6, typicalAmount: 20, lastCharge: { date: '2026-12-05' } });
  });

  it('takes a refund out of one charge only', () => {
    const charges = every(30, '2026-12-05', 6, 20, 'Example Cloud');
    const [series] = detectRecurring(dataOf([...charges, row('2026-12-07', -20, 'Example Cloud')]), TODAY);
    expect(series).toMatchObject({ chargeCount: 5 });
    expect(series!.lastCharge.date < '2026-12-05').toBe(true);
  });
});

describe('detectRecurring: visits are not subscriptions', () => {
  const dining = { category: 'dining' } as const;

  it('two visits about a year apart are not a yearly series, whatever they cost', () => {
    // Different bills a year apart.
    expect(detectRecurring(dataOf([
      row('2025-11-14', 86.4, 'Example Bistro', dining),
      row('2026-11-20', 112.75, 'Example Bistro', dining),
    ]), TODAY)).toEqual([]);
    // The same bill, but not on the date a renewal would land on.
    expect(detectRecurring(dataOf([
      row('2025-11-01', 64, 'Example Bistro', dining),
      row('2026-11-19', 64, 'Example Bistro', dining),
    ]), TODAY)).toEqual([]);
  });

  it('a place visited now and then is not recurring because two bills match a year apart', () => {
    const visits = [
      row('2025-10-04', 58.2, 'Example Bistro', dining),
      row('2025-12-12', 72.5, 'Example Bistro', dining),
      row('2026-02-21', 41.9, 'Example Bistro', dining),
      row('2026-05-09', 96.3, 'Example Bistro', dining),
      row('2026-08-15', 63.75, 'Example Bistro', dining),
      row('2026-12-10', 72.5, 'Example Bistro', dining),
    ];
    expect(detectRecurring(dataOf(visits), TODAY)).toEqual([]);
    expect(buildInsights(dataOf(visits), NOW, TZ).recurring).toEqual([]);
  });

  it('visits that happen to be about three months apart, or about a month apart, are not a bill', () => {
    const quarterlyish = [
      row('2026-03-07', 48.1, 'Example Noodle Bar', dining),
      row('2026-06-13', 77.4, 'Example Noodle Bar', dining),
      row('2026-09-05', 52.9, 'Example Noodle Bar', dining),
    ];
    const monthlyish = [
      row('2026-09-12', 31.2, 'Example Taqueria', dining),
      row('2026-10-17', 54.6, 'Example Taqueria', dining),
      row('2026-11-12', 44.3, 'Example Taqueria', dining),
    ];
    // Four in a row on a loose rhythm: still visits (the gaps wander).
    const loose = [
      row('2026-08-08', 35, 'Example Diner', dining),
      row('2026-09-12', 61.5, 'Example Diner', dining),
      row('2026-10-08', 42.25, 'Example Diner', dining),
      row('2026-11-12', 88, 'Example Diner', dining),
    ];
    expect(detectRecurring(dataOf([...quarterlyish, ...monthlyish, ...loose]), TODAY)).toEqual([]);
  });

  it('a few same-priced visits a quarter apart do not outweigh many irregular ones', () => {
    const rows = [
      ...every(91, '2026-11-02', 3, 25, 'Example Cafe', dining),
      row('2026-05-20', 12.4, 'Example Cafe', dining),
      row('2026-07-03', 31.8, 'Example Cafe', dining),
      row('2026-09-18', 9.75, 'Example Cafe', dining),
      row('2026-10-25', 18.2, 'Example Cafe', dining),
    ];
    expect(detectRecurring(dataOf(rows), TODAY)).toEqual([]);
  });

  it('still finds the real ones: a yearly renewal beside one other purchase, three yearly charges with a price change, a quarterly bill that moves', () => {
    const out = detectRecurring(dataOf([
      ...every(365, '2026-06-10', 2, 120, 'Example Domain Host'),
      row('2026-03-02', 18, 'Example Domain Host'),
      ...every(365, '2026-10-01', 3, (i) => (i === 2 ? 109 : 99), 'Example Antivirus'),
      ...every(91, '2026-11-02', 5, (i) => [140, 162, 131, 155, 149][i] as number, 'Example Water Utility', { category: 'bills' }),
    ], '2024-09-01'), TODAY);
    const byMerchant = new Map(out.map((s) => [s.merchantKey, s]));
    expect(byMerchant.get('EXAMPLE DOMAIN HOST')).toMatchObject({ cadence: 'yearly', amountType: 'fixed', chargeCount: 2, typicalAmount: 120 });
    expect(byMerchant.get('EXAMPLE ANTIVIRUS')).toMatchObject({ cadence: 'yearly', amountType: 'fixed', chargeCount: 3, typicalAmount: 109 });
    expect(byMerchant.get('EXAMPLE WATER UTILITY')).toMatchObject({ cadence: 'quarterly', amountType: 'variable', chargeCount: 5 });
    expect(out).toHaveLength(3);
  });
});

describe('buildInsights flags', () => {
  it('price increase: old, new, since, yearly impact; id survives later calls', () => {
    const rows = every(30, '2026-12-05', 6, (i) => (i >= 4 ? 17.99 : 14.99), 'Example Stream');
    const out = buildInsights(dataOf(rows), NOW, TZ);
    const [flag] = flagsOf(out, 'price_increase');
    const id = seriesId('EXAMPLE STREAM', 'CAD', 'monthly', 0);
    expect(flag).toMatchObject({
      id: `price_increase:${id}:${rows[4]?.date}`,
      seriesId: id,
      merchant: 'Example Stream',
      currency: 'CAD',
      facts: { kind: 'price_increase', oldAmount: 14.99, newAmount: 17.99, since: rows[4]?.date, increase: 3, increasePercent: 20.01, yearlyImpact: 36, cadence: 'monthly' },
    });
    expect(out.recurring[0]).toMatchObject({ typicalAmount: 17.99, yearlyCost: 215.88 });

    // Three days later, with an unrelated purchase at the same merchant: same ids.
    const later = buildInsights(
      dataOf([...rows, row('2026-12-22', 3.5, 'Example Stream', { category: 'shopping' })]),
      new Date('2026-12-24T17:00:00Z'),
      TZ,
    );
    expect(flagsOf(later, 'price_increase')[0]?.id).toBe(flag?.id);
    expect(later.recurring[0]?.id).toBe(id);
  });

  it('a price increase right at the newest charge is caught in a mixed merchant too', () => {
    const rows = [
      ...every(30, '2026-11-10', 5, 9.99, 'Example Marketplace'),
      row('2026-12-10', 11.99, 'Example Marketplace'),
      row('2026-11-21', 130, 'Example Marketplace', { category: 'shopping' }),
      row('2026-10-02', 47, 'Example Marketplace', { category: 'shopping' }),
    ];
    const out = buildInsights(dataOf(rows), NOW, TZ);
    expect(flagsOf(out, 'price_increase')[0]?.facts).toMatchObject({ oldAmount: 9.99, newAmount: 11.99, since: '2026-12-10' });
  });

  it('an old price change and a price drop are not flagged', () => {
    const old = every(30, '2026-12-05', 12, (i) => (i >= 2 ? 12 : 10), 'Example Stream');
    expect(flagsOf(buildInsights(dataOf(old), NOW, TZ), 'price_increase')).toEqual([]);
    const drop = every(30, '2026-12-05', 6, (i) => (i >= 4 ? 8 : 10), 'Example Stream');
    expect(flagsOf(buildInsights(dataOf(drop), NOW, TZ), 'price_increase')).toEqual([]);
  });

  it('bill above its usual amount', () => {
    const rows = every(30, '2026-12-02', 7, (i) => [80, 95, 70, 110, 88, 92, 150][i] as number, 'Example Power Co', { category: 'bills' });
    const out = buildInsights(dataOf(rows), NOW, TZ);
    const [flag] = flagsOf(out, 'bill_above_usual');
    expect(flag?.id).toBe(`bill_above_usual:${seriesId('EXAMPLE POWER CO', 'CAD', 'monthly', 0)}:2026-12-02`);
    expect(flag?.facts).toEqual({ kind: 'bill_above_usual', amount: 150, usualAmount: 90, date: '2026-12-02', percentAbove: 66.67, cadence: 'monthly' });
    expect(out.savings.oneOff).toBe(60);
  });

  it('possible duplicate: same merchant, card and amount within three days', () => {
    const out = buildInsights(
      dataOf([
        row('2026-12-15', 42.1, 'Example Hardware', { category: 'home' }),
        row('2026-12-16', 42.1, 'Example Hardware', { category: 'home' }),
        // different card, different amount, too far apart: not duplicates
        row('2026-12-16', 42.1, 'Example Hardware', { accountId: 'card_cad_2' }),
        row('2026-12-16', 42.11, 'Example Hardware'),
        row('2026-12-01', 42.1, 'Example Hardware'),
      ]),
      NOW,
      TZ,
    );
    const flags = flagsOf(out, 'duplicate_charge');
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      seriesId: null,
      merchantKey: 'EXAMPLE HARDWARE',
      facts: { kind: 'duplicate_charge', amount: 42.1, dates: ['2026-12-15', '2026-12-16'], cardLabel: 'Example Bank ••1234' },
    });
    expect(flags[0]?.id).toMatch(/^duplicate_charge:[a-f0-9]{12}:2026-12-15:4210$/);
    expect(out.savings.oneOff).toBe(42.1);
  });

  it('no duplicate flag for a habit, a refunded charge, or a pending row and its posted twin', () => {
    const habit = [
      ...['2026-11-20', '2026-11-27', '2026-12-04', '2026-12-11'].map((d) => row(d, 3.4, 'Example Transit', { category: 'transport' })),
      row('2026-12-18', 3.4, 'Example Transit', { category: 'transport' }),
      row('2026-12-18', 3.4, 'Example Transit', { category: 'transport' }),
    ];
    const refunded = [
      row('2026-12-10', 25, 'Example Books'),
      row('2026-12-10', 25, 'Example Books'),
      row('2026-12-12', -25, 'Example Books'),
    ];
    const pending = [row('2026-12-19', 60, 'Example Fuel', { pending: true }), row('2026-12-19', 60, 'Example Fuel')];
    const out = buildInsights(dataOf([...habit, ...refunded, ...pending]), NOW, TZ);
    expect(flagsOf(out, 'duplicate_charge')).toEqual([]);
  });

  it('renewal due: yearly and quarterly only; upcoming lists every cadence in the next 14 days', () => {
    const out = buildInsights(
      dataOf([
        ...every(365, '2025-12-29', 2, 120, 'Example Domain Host'),
        ...every(30, '2026-12-01', 5, 14.99, 'Example Stream'),
        ...every(7, '2026-12-18', 6, 12, 'Example Meal Box'),
        ...every(30, '2026-12-15', 5, 30, 'Example Gym'),
      ]),
      NOW,
      TZ,
    );
    const renewals = flagsOf(out, 'renewal_due');
    expect(renewals).toHaveLength(1);
    const host = seriesId('EXAMPLE DOMAIN HOST', 'CAD', 'yearly', 0);
    expect(renewals[0]).toMatchObject({
      id: `renewal_due:${host}:2026-12-29`,
      facts: { kind: 'renewal_due', expectedDate: '2026-12-29', daysUntil: 8, amount: 120, cadence: 'yearly' },
    });
    expect(out.upcoming.map((u) => u.expectedDate)).toEqual(['2026-12-25', '2026-12-29', '2027-01-01', '2027-01-01']);
    expect(out.upcoming.map((u) => `${u.merchant}|${u.expectedDate}|${u.daysUntil}|${u.amount}`).sort()).toEqual([
      'Example Domain Host|2026-12-29|8|120',
      'Example Meal Box|2026-12-25|4|12',
      'Example Meal Box|2027-01-01|11|12',
      'Example Stream|2027-01-01|11|14.99',
    ]);
    expect(flagsOf(out, 'new_recurring')).toEqual([]);
    expect(out.savings).toMatchObject({ yearly: 120, flaggedSeries: 1 });
  });

  it('new recurring charge: started recently and history reaches back before it', () => {
    const rows = every(30, '2026-12-08', 3, 22, 'Example News');
    const out = buildInsights(dataOf(rows, '2025-01-01'), NOW, TZ);
    const id = seriesId('EXAMPLE NEWS', 'CAD', 'monthly', 0);
    expect(flagsOf(out, 'new_recurring')[0]).toMatchObject({
      id: `new_recurring:${id}:${rows[0]?.date}`,
      facts: { kind: 'new_recurring', amount: 22, cadence: 'monthly', yearlyCost: 264 },
    });
    // History that starts with the series cannot tell new from old.
    const fresh = buildInsights(dataOf(rows, rows[0]?.date ?? null), NOW, TZ);
    expect(flagsOf(fresh, 'new_recurring')).toEqual([]);
    // A long-running series is not new.
    const old = buildInsights(dataOf(every(30, '2026-12-08', 9, 22, 'Example News')), NOW, TZ);
    expect(flagsOf(old, 'new_recurring')).toEqual([]);
  });

  it('category unusually high against the trailing three windows', () => {
    const rows: SpendRow[] = [];
    // dining: 100 per 30-day window before, 220 in the last 30 days
    for (const d of ['2026-09-05', '2026-10-05', '2026-11-04']) rows.push(row(d, 100, 'Example Bistro', { category: 'dining' }));
    rows.push(row('2026-12-03', 120, 'Example Bistro', { category: 'dining' }), row('2026-12-14', 100, 'Other Bistro', { category: 'dining' }));
    // groceries steady at 400
    for (const d of ['2026-09-10', '2026-10-10', '2026-11-09', '2026-12-09']) rows.push(row(d, 400, 'Example Grocer', { category: 'groceries' }));
    const out = buildInsights(dataOf(rows, '2026-01-01'), NOW, TZ);
    const flags = flagsOf(out, 'category_high');
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      id: 'category_high:dining:2026-12',
      category: 'dining',
      seriesId: null,
      facts: { kind: 'category_high', category: 'dining', amount: 220, averageAmount: 100, percentAbove: 120, windowDays: 30, from: '2026-11-22', to: '2026-12-21' },
    });
    // Too little history: no comparison.
    expect(flagsOf(buildInsights(dataOf(rows, '2026-10-01'), NOW, TZ), 'category_high')).toEqual([]);
  });

  it('foreign transaction fees are grouped by the month they were charged', () => {
    const out = buildInsights(
      dataOf([
        row('2026-12-03', 1.25, 'Foreign Transaction Fee', { category: 'fees' }),
        row('2026-12-11', 2.5, 'FOREIGN TRANSACTION FEE', { category: 'fees' }),
        row('2026-12-11', 4, 'Annual Fee', { category: 'fees' }),
        row('2026-12-12', 30, 'Foreign Foods Market', { category: 'groceries' }),
      ]),
      NOW,
      TZ,
    );
    const flags = flagsOf(out, 'fx_fee');
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ id: 'fx_fee:CAD:2026-12', facts: { kind: 'fx_fee', month: '2026-12', total: 3.75, count: 2 } });
  });
});

describe('plan to cancel', () => {
  const rows = every(30, '2026-12-05', 6, 14.99, 'Example Stream');
  const id = seriesId('EXAMPLE STREAM', 'CAD', 'monthly', 0);
  const plan = (plannedAt: string): CancelPlan => ({ seriesId: id, merchantKey: 'EXAMPLE STREAM', currency: 'CAD', cadence: 'monthly', amount: 14.99, plannedAt });

  it('marks the series and counts its yearly cost as planned savings', () => {
    const out = buildInsights(dataOf(rows), NOW, TZ, { plans: [plan('2026-12-10T15:00:00.000Z')] });
    expect(out.recurring[0]?.plannedCancel).toEqual({ plannedAt: '2026-12-10T15:00:00.000Z' });
    expect(flagsOf(out, 'charged_after_cancel_plan')).toEqual([]);
    expect(out.savings.plannedCancelYearly).toBe(179.88);

    const dueSoon = buildInsights(dataOf(every(30, '2026-12-01', 6, 14.99, 'Example Stream')), NOW, TZ, { plans: [plan('2026-12-10T15:00:00.000Z')] });
    expect(dueSoon.upcoming).toEqual([
      { seriesId: id, merchant: 'Example Stream', category: 'subscriptions', cadence: 'monthly', expectedDate: '2027-01-01', daysUntil: 11, amount: 14.99, currency: 'CAD', plannedCancel: true },
    ]);
  });

  it('a later charge on the series raises charged_after_cancel_plan', () => {
    const out = buildInsights(dataOf(rows), NOW, TZ, { plans: [plan('2026-11-20T15:00:00Z')] });
    const [flag] = flagsOf(out, 'charged_after_cancel_plan');
    expect(flag).toMatchObject({
      id: `charged_after_cancel_plan:${id}:2026-12-05`,
      seriesId: id,
      merchant: 'Example Stream',
      facts: { kind: 'charged_after_cancel_plan', plannedAt: '2026-11-20', lastChargeDate: '2026-12-05', lastChargeAmount: 14.99, chargesSincePlan: 1, totalSincePlan: 14.99, yearlyCost: 179.88 },
    });
    expect(out.savings.yearly).toBe(179.88);
    // A charge on the day of the plan itself does not count.
    const sameDay = buildInsights(dataOf(rows), NOW, TZ, { plans: [plan('2026-12-05T15:00:00Z')] });
    expect(flagsOf(sameDay, 'charged_after_cancel_plan')).toEqual([]);
  });

  it('still matches by merchant and amount when the series is no longer detected', () => {
    const stale: CancelPlan = { ...plan('2026-11-20T15:00:00Z'), seriesId: 'rec_0000000000000000' };
    const out = buildInsights(dataOf([row('2026-12-05', 15.49, 'Example Stream'), row('2026-12-06', 80, 'Example Stream')]), NOW, TZ, { plans: [stale] });
    expect(flagsOf(out, 'charged_after_cancel_plan')[0]?.facts).toMatchObject({ lastChargeDate: '2026-12-05', lastChargeAmount: 15.49, chargesSincePlan: 1, yearlyCost: null });
  });

  it('a cancelled series stays listed as lapsed while the plan exists', () => {
    const ended = every(30, '2026-09-05', 6, 14.99, 'Example Stream');
    const without = buildInsights(dataOf(ended), NOW, TZ);
    expect(without.recurring).toEqual([]);
    const withPlan = buildInsights(dataOf(ended), NOW, TZ, { plans: [plan('2026-09-10T15:00:00Z')] });
    expect(withPlan.recurring[0]).toMatchObject({ id, status: 'lapsed' });
    expect(withPlan.upcoming).toEqual([]);
    expect(withPlan.savings.plannedCancelYearly).toBe(0);
  });
});

describe('dismissed and muted', () => {
  const rows = [
    ...every(30, '2026-12-05', 6, (i) => (i >= 4 ? 17.99 : 14.99), 'Example Stream'),
    row('2026-12-15', 42.1, 'Example Hardware', { category: 'home' }),
    row('2026-12-16', 42.1, 'Example Hardware', { category: 'home' }),
  ];

  it('leaves them out of flags and savings; include=all returns them marked', () => {
    const all = buildInsights(dataOf(rows), NOW, TZ);
    expect(all.flags.map((f) => f.kind).sort()).toEqual(['duplicate_charge', 'price_increase']);
    expect(all.savings).toMatchObject({ yearly: 36, oneOff: 42.1, flaggedSeries: 1 });
    const priceId = flagsOf(all, 'price_increase')[0]?.id as string;

    const filtered = buildInsights(dataOf(rows), NOW, TZ, { dismissed: new Set([priceId]), muted: new Set(['duplicate_charge']) });
    expect(filtered.flags).toEqual([]);
    expect(filtered.savings).toMatchObject({ yearly: 0, oneOff: 0, flaggedSeries: 0 });
    expect(filtered.muted).toEqual(['duplicate_charge']);
    expect(filtered.recurring).toHaveLength(1);

    const everything = buildInsights(dataOf(rows), NOW, TZ, { dismissed: new Set([priceId]), muted: new Set(['duplicate_charge']), includeAll: true });
    expect(everything.flags.map((f) => [f.kind, f.dismissed]).sort()).toEqual([['duplicate_charge', false], ['price_increase', true]]);
    expect(everything.savings.yearly).toBe(0);
  });

  it('flags are newest first and other currencies are summarised apart', () => {
    const out = buildInsights(
      dataOf([...rows, ...every(30, '2026-12-08', 6, (i) => (i >= 5 ? 12 : 10), 'Example Cloud', { accountId: 'card_usd' })]),
      NOW,
      TZ,
    );
    expect(out.flags.map((f) => f.date)).toEqual([...out.flags.map((f) => f.date)].sort().reverse());
    expect(out.currency).toBe('CAD');
    expect(out.savings.otherCurrencies).toEqual([{ currency: 'USD', yearly: 24, oneOff: 0, plannedCancelYearly: 0 }]);
  });
});

describe('not a subscription', () => {
  const stream = every(30, '2026-12-02', 6, (i) => (i >= 4 ? 17.99 : 14.99), 'Example Stream');
  const rows = [
    ...stream,
    ...every(30, '2026-12-01', 6, 9, 'Example Cloud'),
    row('2026-12-15', 42.1, 'Example Hardware', { category: 'home' }),
    row('2026-12-16', 42.1, 'Example Hardware', { category: 'home' }),
  ];
  const id = seriesId('EXAMPLE STREAM', 'CAD', 'monthly', 0);
  const cloudId = seriesId('EXAMPLE CLOUD', 'CAD', 'monthly', 0);
  const mark = new Set([`${NOT_SUBSCRIPTION_PREFIX}${id}`]);
  const plan: CancelPlan = { seriesId: id, merchantKey: 'EXAMPLE STREAM', currency: 'CAD', cadence: 'monthly', amount: 17.99, plannedAt: '2026-11-20T15:00:00.000Z' };

  it('without the mark the series, its flags, its upcoming charge and its totals are all there', () => {
    const out = buildInsights(dataOf(rows), NOW, TZ, { plans: [plan] });
    expect(out.hidden).toEqual([]);
    expect(out.recurring.map((s) => s.id).sort()).toEqual([cloudId, id].sort());
    expect(out.flags.filter((f) => f.seriesId === id).map((f) => f.kind).sort()).toEqual(['charged_after_cancel_plan', 'price_increase']);
    expect(out.upcoming.map((u) => u.seriesId).sort()).toEqual([cloudId, id].sort());
    expect(out.savings.plannedCancelYearly).toBe(215.88);
    expect(out.savings.flaggedSeries).toBe(1);
  });

  it('the mark takes the series out of recurring, upcoming, flags and savings, and lists it in hidden', () => {
    const out = buildInsights(dataOf(rows), NOW, TZ, { plans: [plan], dismissed: mark });
    expect(out.recurring.map((s) => s.id)).toEqual([cloudId]);
    expect(out.upcoming.map((u) => u.seriesId)).toEqual([cloudId]);
    expect(out.flags.filter((f) => f.seriesId !== null)).toEqual([]);
    // Flags that are not about the series stay.
    expect(out.flags.map((f) => f.kind)).toEqual(['duplicate_charge']);
    expect(out.savings).toMatchObject({ yearly: 0, oneOff: 42.1, plannedCancelYearly: 0, flaggedSeries: 0 });
    expect(out.hidden.map((s) => [s.id, s.merchant, s.status])).toEqual([[id, 'Example Stream', 'active']]);
    expect(out.hidden[0]).not.toHaveProperty('charges');
    expect(out.hidden[0]).not.toHaveProperty('aliasIds');
  });

  it('include=all still leaves it out of the lists; a mark for an unknown series changes nothing', () => {
    const all = buildInsights(dataOf(rows), NOW, TZ, { dismissed: mark, includeAll: true });
    expect(all.recurring.map((s) => s.id)).toEqual([cloudId]);
    expect(all.hidden.map((s) => s.id)).toEqual([id]);
    const other = buildInsights(dataOf(rows), NOW, TZ, { dismissed: new Set([`${NOT_SUBSCRIPTION_PREFIX}rec_0000000000000000`]) });
    expect(other.hidden).toEqual([]);
    expect(other.recurring).toHaveLength(2);
  });
});

describe('one merchant written several ways', () => {
  it('a series whose description never varies keeps the id it had before grouping was widened', () => {
    const web = detectRecurring(dataOf(every(30, '2026-12-05', 6, 14.99, 'EXAMPLESTREAM.COM')), TODAY);
    expect(web).toHaveLength(1);
    expect(web[0]?.merchantKey).toBe('EXAMPLESTREAM');
    expect(web[0]?.merchant).toBe('EXAMPLESTREAM');
    // The older key kept the web ending as a word.
    expect(web[0]?.id).toBe(seriesId('EXAMPLESTREAM COM', 'CAD', 'monthly', 0));

    const store = detectRecurring(dataOf(every(30, '2026-12-05', 6, 14.99, 'EXAMPLE GYM STORE #12')), TODAY);
    expect(store[0]?.merchantKey).toBe('EXAMPLE GYM');
    expect(store[0]?.id).toBe(seriesId('EXAMPLE GYM STORE', 'CAD', 'monthly', 0));
  });

  it('spellings of one merchant make one series; marks and plans stored under either old id still apply', () => {
    const spellings = ['EXAMPLE GYM.CA', 'EXAMPLE GYM #204', 'EXAMPLE GYM', 'EXAMPLE GYM.CA', 'EXAMPLE GYM STORE 12', 'EXAMPLE GYM'];
    const mixed = every(30, '2026-12-05', 6, 14.99, 'EXAMPLE GYM').map((r, i) => ({ ...r, merchant: spellings[i] as string }));
    const detected = detectRecurring(dataOf(mixed), TODAY);
    expect(detected).toHaveLength(1);
    expect(detected[0]?.chargeCount).toBe(6);
    const mainId = seriesId('EXAMPLE GYM', 'CAD', 'monthly', 0);
    const otherId = seriesId('EXAMPLE GYM CA', 'CAD', 'monthly', 0);
    expect(detected[0]?.id).toBe(mainId);

    for (const stored of [mainId, otherId]) {
      const marked = buildInsights(dataOf(mixed), NOW, TZ, { dismissed: new Set([`${NOT_SUBSCRIPTION_PREFIX}${stored}`]) });
      expect(marked.recurring).toEqual([]);
      expect(marked.hidden.map((s) => s.id)).toEqual([mainId]);

      const planned = buildInsights(dataOf(mixed), NOW, TZ, {
        plans: [{ seriesId: stored, merchantKey: 'EXAMPLE GYM CA', currency: 'CAD', cadence: 'monthly', amount: 14.99, plannedAt: '2026-11-20T15:00:00.000Z' }],
      });
      expect(planned.recurring[0]?.plannedCancel).toEqual({ plannedAt: '2026-11-20T15:00:00.000Z' });
      const flag = flagsOf(planned, 'charged_after_cancel_plan')[0];
      expect(flag?.id).toBe(`charged_after_cancel_plan:${stored}:2026-12-05`);
      expect(flag?.seriesId).toBe(mainId);
    }
  });

  it('a plan stored with the older merchant key still finds the charges when no series is detected', () => {
    const rows = [row('2026-11-01', 14.99, 'EXAMPLEGYM.CA'), row('2026-12-10', 14.99, 'EXAMPLEGYM.CA')];
    const out = buildInsights(dataOf(rows), NOW, TZ, {
      plans: [{ seriesId: 'rec_1111111111111111', merchantKey: 'EXAMPLEGYM CA', currency: 'CAD', cadence: 'monthly', amount: 14.99, plannedAt: '2026-11-20T15:00:00.000Z' }],
    });
    expect(flagsOf(out, 'charged_after_cancel_plan')).toHaveLength(1);
  });

  it('different merchants that share a first word stay separate series', () => {
    const detected = detectRecurring(
      dataOf([...every(30, '2026-12-05', 6, 14.99, 'EXAMPLE GYM'), ...every(30, '2026-12-03', 6, 20, 'EXAMPLE GARDEN')]),
      TODAY,
    );
    expect(detected.map((s) => s.merchantKey).sort()).toEqual(['EXAMPLE GARDEN', 'EXAMPLE GYM']);
  });
});

describe('payments that repeat without a fixed gap', () => {
  const found = (rows: SpendRow[]) => detectRecurring({ rows, accounts: dataOf([]).accounts, customCategories: [] }, TODAY).map((s) => [s.merchant, s.cadence, s.amountType, s.chargeCount]);
  const on = (dates: string[], amount: number | ((i: number) => number), merchant: string) => dates.map((d, i) => row(d, typeof amount === 'function' ? amount(i) : amount, merchant));

  it('finds a payment every two weeks', () => {
    const rows = every(14, '2026-12-18', 8, 310, 'EXAMPLE LENDING');
    expect(found(rows)).toEqual([['EXAMPLE LENDING', 'biweekly', 'fixed', 8]]);
    const [s] = detectRecurring({ rows, accounts: dataOf([]).accounts, customCategories: [] }, TODAY);
    expect(s).toMatchObject({ yearlyCost: 8060, monthlyEquivalent: 671.67, status: 'active', expectedNextDate: '2027-01-01' });
  });

  it('finds rent sent by hand, on a day that moves', () => {
    const rent = ['2026-04-01', '2026-05-04', '2026-05-29', '2026-07-05', '2026-07-31', '2026-09-01', '2026-10-06', '2026-10-30', '2026-12-02'];
    expect(found(on(rent, 1800, 'E-transfer EXAMPLE PERSON'))).toEqual([['E-transfer EXAMPLE PERSON', 'monthly', 'fixed', 9]]);
    // The same days at any price are visits.
    expect(found(on(rent, (i) => [20, 95, 41, 300, 12, 77, 160, 33, 58][i]!, 'EXAMPLE SHOP'))).toEqual([]);
  });

  it('finds a utility that costs several times more in winter', () => {
    const days = ['2026-02-12', '2026-03-13', '2026-04-10', '2026-05-13', '2026-06-12', '2026-07-13', '2026-08-12', '2026-09-11', '2026-10-13', '2026-11-12', '2026-12-11'];
    expect(found(on(days, (i) => [210, 180, 120, 70, 42, 38, 36, 40, 66, 120, 190][i]!, 'EXAMPLE GAS CO'))).toEqual([['EXAMPLE GAS', 'monthly', 'variable', 11]]);
  });

  it('keeps a phone bill together when the bank adds a city to its name', () => {
    const rows = every(30, '2026-11-15', 6, 55, 'EXAMPLE TELECOM').concat(row('2026-12-15', 55, 'EXAMPLE TELECOM SPRINGFIELD'));
    expect(found(rows)).toEqual([['EXAMPLE TELECOM', 'monthly', 'fixed', 7]]);
    // Another business with a longer name stays its own.
    expect(found(every(30, '2026-12-15', 6, 55, 'EXAMPLE TELECOM').concat(row('2026-12-03', 9, 'EXAMPLE TELECOM CAFE')))).toEqual([['EXAMPLE TELECOM', 'monthly', 'fixed', 6]]);
  });
});
