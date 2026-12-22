/**
 * GET /spending/period, GET /spending/recurring and the cancel-plan route:
 * auth, validation and user scoping. Validation needs no DB; the rest runs on
 * the CI Postgres.
 */
import type { Client } from 'pg';
import { handleSpendingPeriod } from '../../../src/agent/handlers/spendingPeriod';
import { handleSpendingRecurring } from '../../../src/agent/handlers/spendingRecurring';
import { handleSpendingSummary } from '../../../src/agent/handlers/spendingSummary';
import type { SpendingDb } from '../../../src/agent/spending/db';
import type { SpendingMonthly } from '../../../src/agent/spending/monthly';
import type { SpendingPeriod } from '../../../src/agent/spending/periods';
import type { SpendingSummary } from '../../../src/agent/spending/summary';
import { seriesId, type RecurringResponse } from '../../../src/agent/spending/recurring';
import { httpEvent, noDb } from './httpEvent';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('periodRecurringHandlers.test: CI=true but DB gate is off');
}

const NOW = new Date('2026-12-21T17:00:00Z');
const now = () => NOW;

describe('period and recurring handlers without a DB', () => {
  it('401 without the authorizer user', async () => {
    for (const res of [
      await handleSpendingPeriod(httpEvent({ method: 'GET', path: '/spending/period' }), { db: noDb }),
      await handleSpendingRecurring(httpEvent({ method: 'GET', path: '/spending/recurring' }), { db: noDb }),
      await handleSpendingRecurring(httpEvent({ method: 'POST', path: '/spending/recurring/cancel-plan', body: {} }), { db: noDb }),
    ]) {
      expect(res.statusCode).toBe(401);
    }
  });

  it('400 for a bad range, preset, time zone or body, before any query', async () => {
    const period = (query: Record<string, string>) =>
      handleSpendingPeriod(httpEvent({ method: 'GET', path: '/spending/period', userId: 'u', query }), { db: noDb, now });
    for (const query of [
      { preset: 'fortnight' },
      { preset: 'custom' },
      { from: '2026-13-01', to: '2026-12-01' },
      { from: '2026-12-02', to: '2026-12-01' },
      { preset: 'last_month', from: '2026-12-01', to: '2026-12-02' },
      { compare: 'year' },
      { tz: 'Mars/Olympus' },
    ]) {
      const res = await period(query);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'INVALID_INPUT' }, requestId: 'req-test' });
    }

    for (const query of [{ months: '1' }, { months: '25' }, { months: 'all' }, { tz: 'Mars/Olympus' }]) {
      const res = await handleSpendingPeriod(
        httpEvent({ method: 'GET', path: '/spending/monthly', userId: 'u', query }),
        { db: noDb, now },
      );
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    }

    const plan = (body: unknown) =>
      handleSpendingRecurring(httpEvent({ method: 'POST', path: '/spending/recurring/cancel-plan', userId: 'u', body }), { db: noDb, now });
    for (const body of [{}, { seriesId: 'rec_xyz', planned: true }, { seriesId: `rec_${'a'.repeat(16)}`, planned: 'yes' }, { seriesId: "rec_'; DROP TABLE users", planned: true }]) {
      expect((await plan(body)).statusCode).toBe(400);
    }
    const include = await handleSpendingRecurring(
      httpEvent({ method: 'GET', path: '/spending/recurring', userId: 'u', query: { include: 'some' } }),
      { db: noDb, now },
    );
    expect(include.statusCode).toBe(400);
  });

  it('OPTIONS answers 204 with CORS', async () => {
    const res = await handleSpendingPeriod(httpEvent({ method: 'OPTIONS', path: '/spending/period' }), { db: noDb });
    expect(res.statusCode).toBe(204);
    expect(res.headers?.['Access-Control-Allow-Origin']).toBe('*');
  });

  it('500 hides the error', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await handleSpendingPeriod(httpEvent({ method: 'GET', path: '/spending/period', userId: 'u' }), { db: noDb, now });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('DB must not be called');
    spy.mockRestore();
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('period and recurring handlers (Postgres)', () => {
  let c: Client;
  let db: SpendingDb;
  let n = 0;

  async function account(userId: string, id: string, currency = 'CAD'): Promise<void> {
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, plaid_account_id)
       VALUES ($1, $2, 'Example Bank', 'credit_card', '1111', $3, 'plaid', '{"feature":"spending"}', $4)`,
      [id, userId, currency, `acc_${id}`],
    );
  }

  async function txn(userId: string, accountId: string, date: string, amount: number, merchant: string, kind = 'purchase', category = 'subscriptions'): Promise<void> {
    n += 1;
    const id = `bt_pr_${n}`;
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, category_source, source, external_id, spend_kind)
       VALUES ($1, $2, $3, $4::date, $5, $5, $6, $7, $8, 'rule', 'plaid', $9, $10)`,
      [id, accountId, userId, date, merchant, Math.abs(amount), kind === 'refund' || kind === 'income' ? 'credit' : 'debit', category, `ext_${id}`, kind],
    );
  }

  beforeAll(async () => {
    c = await openSpendingDb();
    db = asDb(c);
    await account(SPEND_USER.A, 'ba_pr_a');
    await account(SPEND_USER.B, 'ba_pr_b');
    // A: a monthly subscription that went up, groceries in both periods, a refund, pay, a card payment.
    for (const [date, amount] of [['2026-08-05', 14.99], ['2026-09-05', 14.99], ['2026-10-05', 14.99], ['2026-11-05', 17.99], ['2026-12-05', 17.99]] as const) {
      await txn(SPEND_USER.A, 'ba_pr_a', date, amount, 'Example Stream');
    }
    await txn(SPEND_USER.A, 'ba_pr_a', '2026-12-10', 80, 'Example Grocer', 'purchase', 'groceries');
    await txn(SPEND_USER.A, 'ba_pr_a', '2026-12-12', -20, 'Example Grocer', 'refund', 'groceries');
    await txn(SPEND_USER.A, 'ba_pr_a', '2026-11-10', 50, 'Example Grocer', 'purchase', 'groceries');
    await txn(SPEND_USER.A, 'ba_pr_a', '2026-12-15', 3000, 'Example Payroll', 'income', 'other');
    await txn(SPEND_USER.A, 'ba_pr_a', '2026-12-16', 500, 'Payment thank you', 'payment', 'other');
    // B: a different subscription only B may see.
    for (const date of ['2026-10-07', '2026-11-07', '2026-12-07']) {
      await txn(SPEND_USER.B, 'ba_pr_b', date, 9, 'Example Radio');
    }
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('monthly: a total per month and category for the caller only', async () => {
    const res = await handleSpendingPeriod(
      httpEvent({ method: 'GET', path: '/spending/monthly', userId: SPEND_USER.A, query: { months: '4' } }),
      { db, now },
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['Cache-Control']).toBe('no-store');
    const body = JSON.parse(res.body) as SpendingMonthly;
    expect(body.months).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
    // History starts 5 August, so September to November are averaged.
    expect(body.averagedMonths).toBe(3);
    expect(body.totals).toEqual([14.99, 14.99, 67.99, 77.99]);
    expect(body.categories).toEqual([
      { category: 'groceries', totals: [0, 0, 50, 60], counts: [0, 0, 1, 2], monthlyAverage: 16.67 },
      { category: 'subscriptions', totals: [14.99, 14.99, 17.99, 17.99], counts: [1, 1, 1, 1], monthlyAverage: 15.99 },
    ]);
    expect(res.body).not.toContain('Example Radio');

    const other = await handleSpendingPeriod(
      httpEvent({ method: 'GET', path: '/spending/monthly', userId: SPEND_USER.B, query: { months: '2' } }),
      { db, now },
    );
    expect((JSON.parse(other.body) as SpendingMonthly).totals).toEqual([9, 9]);
  });

  it('period: totals, comparison, breakdowns and transactions for the caller only', async () => {
    const res = await handleSpendingPeriod(
      httpEvent({ method: 'GET', path: '/spending/period', userId: SPEND_USER.A, query: { preset: 'this_month' } }),
      { db, now },
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers?.['Cache-Control']).toBe('no-store');
    const body = JSON.parse(res.body) as SpendingPeriod;
    expect(body).toMatchObject({
      currency: 'CAD',
      timezone: 'America/Toronto',
      preset: 'this_month',
      period: { from: '2026-12-01', to: '2026-12-21', days: 21 },
      previous: { from: '2026-11-01', to: '2026-11-21', days: 21, coverage: 'full' },
      totals: { spend: 77.99, count: 3, refunds: 20, moneyIn: 3000, moneyInCount: 1 },
      previousTotals: { spend: 67.99, count: 2, refunds: 0, moneyIn: 0, moneyInCount: 0 },
      transactionsTruncated: false,
      customCategories: [],
    });
    expect(body.daily).toHaveLength(21);
    expect(body.previousDaily).toHaveLength(21);
    expect(body.byCategory).toEqual([
      { category: 'groceries', total: 60, count: 2, previousTotal: 50 },
      { category: 'subscriptions', total: 17.99, count: 1, previousTotal: 17.99 },
    ]);
    expect(body.byMerchant.map((m) => [m.merchantKey, m.total, m.previousTotal])).toEqual([
      ['EXAMPLE GROCER', 60, 50],
      ['EXAMPLE STREAM', 17.99, 17.99],
    ]);
    expect(body.transactions.map((t) => [t.date, t.merchant, t.amount])).toEqual([
      ['2026-12-12', 'Example Grocer', -20],
      ['2026-12-10', 'Example Grocer', 80],
      ['2026-12-05', 'Example Stream', 17.99],
    ]);
    expect(body.transactions[0]).toMatchObject({ cardId: 'ba_pr_a', cardLabel: 'Example Bank ••1111', pending: false, source: 'plaid', merchantKey: 'EXAMPLE GROCER' });
    expect(body.moneyIn).toEqual([expect.objectContaining({ date: '2026-12-15', amount: 3000, description: 'Example Payroll' })]);
    expect(res.body).not.toContain('Example Radio');
  });

  it('period: a custom range with no comparison', async () => {
    const res = await handleSpendingPeriod(
      httpEvent({ method: 'GET', path: '/spending/period', userId: SPEND_USER.A, query: { from: '2026-11-01', to: '2026-11-30', compare: 'none' } }),
      { db, now },
    );
    const body = JSON.parse(res.body) as SpendingPeriod;
    expect(body).toMatchObject({ preset: 'custom', previous: null, previousTotals: null, previousDaily: null, totals: { spend: 67.99, count: 2 } });
    expect(body.daily).toHaveLength(30);
  });

  it('the existing summary answer keeps its shape', async () => {
    const res = await handleSpendingSummary(httpEvent({ method: 'GET', path: '/spending/summary', userId: SPEND_USER.A }), { db, now });
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['byCard', 'byCategory', 'currency', 'customCategories', 'daily', 'generatedAt', 'lastTransactionAt', 'moneyIn', 'month', 'otherCurrencies', 'recent', 'sources', 'timezone', 'today', 'week'],
    );
    expect(body.month).toMatchObject({ total: 77.99, count: 3, previousMonthToDateTotal: 67.99 });
  });

  it('recurring: series, flags and cancel plan, scoped to the caller', async () => {
    const get = async (userId: string, query?: Record<string, string>) => {
      const res = await handleSpendingRecurring(
        httpEvent({ method: 'GET', path: '/spending/recurring', userId, ...(query ? { query } : {}) }),
        { db, now },
      );
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body) as RecurringResponse;
    };
    const id = seriesId('EXAMPLE STREAM', 'CAD', 'monthly', 0);
    const first = await get(SPEND_USER.A);
    expect(first.recurring).toHaveLength(1);
    expect(first.recurring[0]).toMatchObject({ id, merchant: 'Example Stream', cadence: 'monthly', typicalAmount: 17.99, yearlyCost: 215.88, plannedCancel: null, expectedNextDate: '2027-01-05' });
    expect(first.flags.map((f) => f.id)).toEqual([`price_increase:${id}:2026-11-05`]);
    expect(first.savings).toMatchObject({ currency: 'CAD', yearly: 36, plannedCancelYearly: 0 });
    expect(JSON.stringify(first)).not.toContain('Example Radio');

    // B cannot plan A's series; an unknown series is 404.
    const post = (userId: string, body: unknown) =>
      handleSpendingRecurring(httpEvent({ method: 'POST', path: '/spending/recurring/cancel-plan', userId, body }), { db, now: () => new Date('2026-11-20T12:00:00Z') });
    expect((await post(SPEND_USER.B, { seriesId: id, planned: true })).statusCode).toBe(404);

    const planned = await post(SPEND_USER.A, { seriesId: id, planned: true });
    expect(planned.statusCode).toBe(200);
    expect(JSON.parse(planned.body)).toEqual({ seriesId: id, plannedCancel: { plannedAt: '2026-11-20T12:00:00.000Z' } });
    // Planning twice keeps the first date.
    const again = await handleSpendingRecurring(
      httpEvent({ method: 'POST', path: '/spending/recurring/cancel-plan', userId: SPEND_USER.A, body: { seriesId: id, planned: true } }),
      { db, now },
    );
    expect(JSON.parse(again.body)).toEqual({ seriesId: id, plannedCancel: { plannedAt: '2026-11-20T12:00:00.000Z' } });

    const after = await get(SPEND_USER.A);
    expect(after.recurring[0]?.plannedCancel).toEqual({ plannedAt: '2026-11-20T12:00:00.000Z' });
    expect(after.flags.map((f) => f.kind).sort()).toEqual(['charged_after_cancel_plan', 'price_increase']);
    expect(after.flags.find((f) => f.kind === 'charged_after_cancel_plan')?.id).toBe(`charged_after_cancel_plan:${id}:2026-12-05`);
    expect(after.savings.plannedCancelYearly).toBe(215.88);
    expect((await get(SPEND_USER.B)).recurring.map((s) => s.plannedCancel)).toEqual([null]);

    // Preferences are applied: a muted kind and a dismissed id disappear, include=all shows them.
    await c.query(
      `INSERT INTO insight_preferences (user_id, kind, key) VALUES ($1, 'muted', 'price_increase'), ($1, 'dismissed', $2)`,
      [SPEND_USER.A, `charged_after_cancel_plan:${id}:2026-12-05`],
    );
    const quiet = await get(SPEND_USER.A);
    expect(quiet.flags).toEqual([]);
    expect(quiet.muted).toEqual(['price_increase']);
    const all = await get(SPEND_USER.A, { include: 'all' });
    expect(all.flags.map((f) => [f.kind, f.dismissed]).sort()).toEqual([['charged_after_cancel_plan', true], ['price_increase', false]]);
    await c.query(`DELETE FROM insight_preferences WHERE user_id = $1`, [SPEND_USER.A]);

    const removed = await post(SPEND_USER.A, { seriesId: id, planned: false });
    expect(JSON.parse(removed.body)).toEqual({ seriesId: id, plannedCancel: null });
    expect((await get(SPEND_USER.A)).recurring[0]?.plannedCancel).toBeNull();
  });

  it('custom categories: period, recurring and the summary agree, for the caller only', async () => {
    const firstNew = n + 1;
    try {
      await c.query(`INSERT INTO user_categories (user_id, key, label) VALUES ($1, 'c_pets', 'Pets'), ($1, 'c_art', 'Art')`, [SPEND_USER.A]);
      // A monthly charge in A's own category, and a row left on a category A has since deleted.
      for (const date of ['2026-10-03', '2026-11-03', '2026-12-03']) {
        await txn(SPEND_USER.A, 'ba_pr_a', date, 25, 'Example Pet Shop', 'purchase', 'c_pets');
      }
      await txn(SPEND_USER.A, 'ba_pr_a', '2026-12-04', 5, 'Example Kiosk', 'purchase', 'c_gone');
      // B has no such category: the same key on B's row is not B's.
      await txn(SPEND_USER.B, 'ba_pr_b', '2026-12-04', 7, 'Example Kiosk', 'purchase', 'c_pets');

      const load = async (userId: string) => {
        const period = await handleSpendingPeriod(
          httpEvent({ method: 'GET', path: '/spending/period', userId, query: { preset: 'this_month' } }),
          { db, now },
        );
        const summary = await handleSpendingSummary(httpEvent({ method: 'GET', path: '/spending/summary', userId }), { db, now });
        const recurring = await handleSpendingRecurring(httpEvent({ method: 'GET', path: '/spending/recurring', userId }), { db, now });
        expect([period.statusCode, summary.statusCode, recurring.statusCode]).toEqual([200, 200, 200]);
        return {
          period: JSON.parse(period.body) as SpendingPeriod,
          summary: JSON.parse(summary.body) as SpendingSummary,
          recurring: JSON.parse(recurring.body) as RecurringResponse,
        };
      };
      const totals = (rows: { category: string; total: number; count: number }[]) =>
        rows.map((r) => [r.category, r.total, r.count]).sort();

      const a = await load(SPEND_USER.A);
      const custom = [{ key: 'c_pets', label: 'Pets' }, { key: 'c_art', label: 'Art' }];
      expect(a.summary.customCategories).toEqual(custom);
      expect(a.period.customCategories).toEqual(custom);
      expect(a.recurring.customCategories).toEqual(custom);
      expect(a.period.byCategory).toEqual([
        { category: 'groceries', total: 60, count: 2, previousTotal: 50 },
        { category: 'c_pets', total: 25, count: 1, previousTotal: 25 },
        { category: 'subscriptions', total: 17.99, count: 1, previousTotal: 17.99 },
        { category: 'other', total: 5, count: 1, previousTotal: 0 },
      ]);
      expect(totals(a.period.byCategory)).toEqual(totals(a.summary.byCategory));
      expect(a.period.byMerchant.find((m) => m.merchantKey === 'EXAMPLE PET SHOP')?.category).toBe('c_pets');
      const categoryOf = (rows: { merchant: string; category: string }[]) =>
        Object.fromEntries(rows.filter((t) => /Pet Shop|Kiosk/.test(t.merchant)).map((t) => [t.merchant, t.category]));
      expect(categoryOf(a.period.transactions)).toEqual({ 'Example Pet Shop': 'c_pets', 'Example Kiosk': 'other' });
      expect(categoryOf(a.summary.recent)).toEqual(categoryOf(a.period.transactions));
      expect(a.recurring.recurring.map((s) => [s.merchant, s.category]).sort()).toEqual([
        ['Example Pet Shop', 'c_pets'],
        ['Example Stream', 'subscriptions'],
      ]);

      const b = await load(SPEND_USER.B);
      expect([b.summary.customCategories, b.period.customCategories, b.recurring.customCategories]).toEqual([[], [], []]);
      expect(totals(b.period.byCategory)).toEqual([['other', 7, 1], ['subscriptions', 9, 1]]);
      expect(totals(b.period.byCategory)).toEqual(totals(b.summary.byCategory));
      expect(JSON.stringify(b)).not.toContain('c_pets');
    } finally {
      const ids = Array.from({ length: n - firstNew + 1 }, (_, k) => `bt_pr_${firstNew + k}`);
      await c.query(`DELETE FROM bank_transactions WHERE id = ANY($1::text[])`, [ids]);
      await c.query(`DELETE FROM user_categories WHERE user_id = $1`, [SPEND_USER.A]);
    }
  });
});
