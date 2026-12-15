import {
  addDays,
  buildSpendingSummary,
  localDate,
  summaryWindows,
  type SummaryAccount,
  type SummaryRow,
  type SummarySource,
} from '../../../src/agent/spending/summary';

const TZ = 'America/Toronto';
// 2026-12-15 03:30 UTC is still 2026-12-14 (22:30) in Toronto.
const NOW = new Date('2026-12-15T03:30:00Z');

const CARD_A: SummaryAccount = { id: 'ba_a', institution: 'RBC', last4: '1111', currency: 'CAD' };
const CARD_B: SummaryAccount = { id: 'ba_b', institution: 'MBNA', last4: '0000', currency: 'CAD' };
const CARD_USD: SummaryAccount = { id: 'ba_usd', institution: 'RBC', last4: '2222', currency: 'USD' };

const SOURCES: SummarySource[] = [
  { source: 'plaid', institution: 'RBC', lastSyncAt: '2026-12-14T20:00:00.000Z', status: 'ok' },
];

let seq = 0;
function row(partial: Partial<SummaryRow> & Pick<SummaryRow, 'date' | 'amount'>): SummaryRow {
  seq += 1;
  return {
    id: `r${String(seq).padStart(3, '0')}`,
    kind: partial.amount >= 0 ? 'purchase' : 'refund',
    category: 'groceries',
    merchant: 'EXAMPLE GROCER',
    accountId: CARD_A.id,
    pending: false,
    source: 'plaid',
    isDuplicate: false,
    createdAt: `${partial.date}T12:00:00.000Z`,
    ...partial,
  };
}

describe('time-zone helpers', () => {
  it('uses the caller time zone for today', () => {
    expect(localDate(NOW, TZ)).toBe('2026-12-14');
    expect(localDate(NOW, 'UTC')).toBe('2026-12-15');
    expect(localDate(NOW, 'Asia/Kolkata')).toBe('2026-12-15');
  });

  it('windows and previous month-to-date clamp to the shorter month', () => {
    const w = summaryWindows('2026-03-31');
    expect(w.monthStart).toBe('2026-03-01');
    expect(w.prevMonthStart).toBe('2026-02-01');
    expect(w.prevMonthToDateEnd).toBe('2026-02-28');
    expect(w.weekStart).toBe('2026-03-25');
    expect(w.monthLabel).toBe('March 2026 so far');
    expect(summaryWindows('2026-01-10').prevMonthStart).toBe('2025-12-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });
});

describe('buildSpendingSummary', () => {
  it('totals today / week / month in the caller time zone', () => {
    const rows = [
      row({ date: '2026-12-14', amount: 10 }), // today in Toronto
      row({ date: '2026-12-15', amount: 99 }), // "tomorrow" in Toronto: excluded
      row({ date: '2026-12-08', amount: 20 }), // in the 7-day window (8..14)
      row({ date: '2026-12-07', amount: 40 }), // outside the week
      row({ date: '2026-12-01', amount: 5, accountId: CARD_B.id }),
      row({ date: '2026-11-30', amount: 1000 }), // last month
    ];
    const s = buildSpendingSummary(rows, [CARD_A, CARD_B], SOURCES, NOW, TZ);
    expect(s.timezone).toBe(TZ);
    expect(s.today).toEqual({ total: 10, count: 1 });
    expect(s.week).toEqual({ total: 30, count: 2 });
    expect(s.month).toMatchObject({ total: 75, count: 4, label: 'December 2026 so far' });
    expect(s.generatedAt).toBe(NOW.toISOString());
    expect(s.lastTransactionAt).toBe('2026-12-14');
    expect(s.sources).toEqual(SOURCES);

    // The same rows seen from UTC: today is the 15th.
    const utc = buildSpendingSummary(rows, [CARD_A, CARD_B], SOURCES, NOW, 'UTC');
    expect(utc.today).toEqual({ total: 99, count: 1 });
  });

  it('nets refunds, leaves out duplicates, payments and other movements', () => {
    const rows = [
      row({ date: '2026-12-10', amount: 50 }),
      row({ date: '2026-12-11', amount: -20 }), // refund
      row({ date: '2026-12-10', amount: 50, source: 'email', isDuplicate: true }),
      row({ date: '2026-12-12', amount: -500, kind: 'payment', category: 'other' }),
      row({ date: '2026-12-12', amount: 300, kind: 'other', category: 'other' }),
      row({ date: '2026-12-12', amount: 7, kind: null }),
    ];
    const s = buildSpendingSummary(rows, [CARD_A], SOURCES, NOW, TZ);
    expect(s.month.total).toBe(30);
    expect(s.month.count).toBe(2);
    expect(s.recent.map((r) => r.amount)).toEqual([-20, 50]);
    expect(s.byCategory).toEqual([{ category: 'groceries', total: 30, count: 2 }]);
  });

  it('keeps other currencies out of the primary totals', () => {
    const rows = [
      row({ date: '2026-12-10', amount: 100 }),
      row({ date: '2026-12-10', amount: 40, accountId: CARD_USD.id }),
      row({ date: '2026-12-11', amount: 2.5, accountId: CARD_USD.id }),
      row({ date: '2026-11-11', amount: 9, accountId: CARD_USD.id }), // last month
    ];
    const s = buildSpendingSummary(rows, [CARD_A, CARD_B, CARD_USD], SOURCES, NOW, TZ);
    expect(s.currency).toBe('CAD');
    expect(s.month.total).toBe(100);
    expect(s.otherCurrencies).toEqual([{ currency: 'USD', monthTotal: 42.5 }]);
    expect(s.byCard.map((c) => c.cardId)).not.toContain(CARD_USD.id);
    expect(s.recent.every((r) => r.cardLabel !== 'RBC ••2222')).toBe(true);
  });

  it('picks the most common card currency, CAD by default', () => {
    expect(buildSpendingSummary([], [], [], NOW, TZ).currency).toBe('CAD');
    const usdOnly = buildSpendingSummary([], [CARD_USD], [], NOW, TZ);
    expect(usdOnly.currency).toBe('USD');
    const tie = buildSpendingSummary([], [CARD_A, CARD_USD], [], NOW, TZ);
    expect(tie.currency).toBe('CAD');
  });

  it('previous month-to-date: same day range last month, null without history', () => {
    const rows = [
      row({ date: '2026-12-02', amount: 10 }),
      row({ date: '2026-11-01', amount: 30 }),
      row({ date: '2026-11-14', amount: 5 }), // day 14: inside MTD (today is the 14th)
      row({ date: '2026-11-15', amount: 700 }), // after the same day: excluded
    ];
    const s = buildSpendingSummary(rows, [CARD_A], SOURCES, NOW, TZ);
    expect(s.month.previousMonthToDateTotal).toBe(35);

    const fresh = buildSpendingSummary([row({ date: '2026-12-02', amount: 10 })], [CARD_A], SOURCES, NOW, TZ);
    expect(fresh.month.previousMonthToDateTotal).toBeNull();
  });

  it('daily: 30 zero-filled days oldest first; byCard includes idle cards', () => {
    const rows = [
      row({ date: '2026-12-14', amount: 1.1 }),
      row({ date: '2026-12-14', amount: 2.2 }),
      row({ date: '2026-11-15', amount: 3 }),
      row({ date: '2026-11-14', amount: 4 }), // 31 days back: outside daily
    ];
    const s = buildSpendingSummary(rows, [CARD_A, CARD_B], SOURCES, NOW, TZ);
    expect(s.daily).toHaveLength(30);
    expect(s.daily[0]).toEqual({ date: '2026-11-15', total: 3 });
    expect(s.daily[29]).toEqual({ date: '2026-12-14', total: 3.3 });
    expect(s.daily[10]?.total).toBe(0);
    expect(s.byCard).toEqual([
      { cardId: 'ba_a', label: 'RBC ••1111', institution: 'RBC', last4: '1111', total: 3.3, count: 2 },
      { cardId: 'ba_b', label: 'MBNA ••0000', institution: 'MBNA', last4: '0000', total: 0, count: 0 },
    ]);
  });

  it('recent: newest first, max 20, with pending and source', () => {
    const rows: SummaryRow[] = [];
    for (let i = 0; i < 25; i += 1) {
      rows.push(row({ date: addDays('2026-12-14', -i), amount: i + 1 }));
    }
    rows.push(row({ date: '2026-12-14', amount: 3, pending: true, source: 'email', merchant: 'EXAMPLE CAFE', category: 'dining' }));
    const s = buildSpendingSummary(rows, [CARD_A], SOURCES, NOW, TZ);
    expect(s.recent).toHaveLength(20);
    expect(s.recent[0]).toMatchObject({ merchant: 'EXAMPLE CAFE', pending: true, source: 'email', category: 'dining', cardLabel: 'RBC ••1111' });
    const dates = s.recent.map((r) => r.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it('rounds to cents and sorts categories by total', () => {
    const rows = [
      row({ date: '2026-12-10', amount: 0.1, category: 'dining' }),
      row({ date: '2026-12-10', amount: 0.2, category: 'dining' }),
      row({ date: '2026-12-10', amount: 5, category: 'transport' }),
      row({ date: '2026-12-10', amount: 1, category: 'not-a-category' }),
    ];
    const s = buildSpendingSummary(rows, [CARD_A], SOURCES, NOW, TZ);
    expect(s.byCategory).toEqual([
      { category: 'transport', total: 5, count: 1 },
      { category: 'other', total: 1, count: 1 },
      { category: 'dining', total: 0.3, count: 2 },
    ]);
  });

  it('ignores rows for accounts it was not given', () => {
    const s = buildSpendingSummary([row({ date: '2026-12-10', amount: 9, accountId: 'ba_other' })], [CARD_A], [], NOW, TZ);
    expect(s.month.total).toBe(0);
    expect(s.lastTransactionAt).toBeNull();
  });

  it('falls back to Toronto for an invalid time zone', () => {
    expect(buildSpendingSummary([], [], [], NOW, 'Not/AZone').timezone).toBe('America/Toronto');
  });
});
