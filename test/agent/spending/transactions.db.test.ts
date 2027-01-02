/**
 * How every transaction counts by default, what is left to the user, and what
 * an answer changes. Runs on the CI Postgres; everything is invented.
 */
import type { Client } from 'pg';
import { handleSpendingPeriod } from '../../../src/agent/handlers/spendingPeriod';
import { runSpendingRules } from '../../../src/agent/handlers/spendingRules';
import { merchantGroupKey, type SpendingPeriod } from '../../../src/agent/spending/periods';
import { coverage } from '../../../src/agent/spending/imports';
import { reconcileUser } from '../../../src/agent/spending/reconcile';
import { importStatementRows, type StatementAccountInput, type StatementRow } from '../../../src/agent/spending/statements';
import type { Attention, TransactionList } from '../../../src/agent/spending/transactions';
import { httpEvent, noDb } from './httpEvent';
import { asDb, cleanSpendingDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

const USER = SPEND_USER.A;
const PATH = '/spending/transactions';
const now = () => new Date('2026-03-31T17:00:00Z');
const CHEQUING: StatementAccountInput = { bankName: 'Northwind Bank', accountType: 'checking', last4: '2222', currency: 'CAD' };
const CARD: StatementAccountInput = { bankName: 'Northwind Bank', accountType: 'credit_card', last4: '1111', currency: 'CAD' };
const RUPEES: StatementAccountInput = { bankName: 'Contoso Bank', accountType: 'savings', last4: '3333', currency: 'INR' };
const out = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'debit' });
const back = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'credit' });

/** Thousands of rows take 2 s on an idle machine; the whole suite runs beside them. */
const MANY_ROWS_MS = 20_000;

describe('transactions route without a DB', () => {
  it('rejects bad input before any query', async () => {
    const get = (query: Record<string, string>) => handleSpendingPeriod(httpEvent({ method: 'GET', path: PATH, userId: 'u', query }), { db: noDb });
    for (const query of [{ from: 'x' }, { from: '2026-02-01', to: '2026-01-01' }, { type: 'gift' }, { page: '0' }, { pageSize: '5001' }]) {
      expect((await get(query)).statusCode).toBe(400);
    }
    for (const body of [{}, { transactionId: 't', treatAs: 'gift', applyTo: 'one' }, { transactionId: 't', treatAs: 'count' }]) {
      expect((await handleSpendingPeriod(httpEvent({ method: 'PUT', path: PATH, userId: 'u', body }), { pool: noDb })).statusCode).toBe(400);
    }
    expect((await handleSpendingPeriod(httpEvent({ method: 'GET', path: PATH }), { db: noDb })).statusCode).toBe(401);
    expect((await handleSpendingPeriod(httpEvent({ method: 'PUT', path: '/spending/period', userId: 'u', body: {} }), { db: noDb })).statusCode).toBe(400);
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('transactions (Postgres)', () => {
  let c: Client;
  const load = (account: StatementAccountInput, rows: StatementRow[]) => importStatementRows(asDb(c), USER, account, rows);
  const get = async <T>(query: Record<string, string> = {}, userId: string = USER, path = PATH): Promise<T> => {
    const r = await handleSpendingPeriod(httpEvent({ method: 'GET', path, userId, query }), { db: asDb(c), now });
    expect(r.statusCode).toBe(200);
    return JSON.parse(r.body) as T;
  };
  const attention = () => get<Attention>({ view: 'attention' });
  const answer = (transactionId: string, treatAs: string, applyTo: string, userId: string = USER) =>
    handleSpendingPeriod(httpEvent({ method: 'PUT', path: PATH, userId, body: { transactionId, treatAs, applyTo } }), { pool: asDb(c) });
  const by = (list: TransactionList) => Object.fromEntries(list.transactions.map((t) => [t.description, [t.countsAs, t.reason]]));
  const setRate = (date: string, rate: number) =>
    c.query(
      `INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES ('CAD', 'INR', $1, $2, 'test-tx')
       ON CONFLICT (base, quote, rate_date) DO UPDATE SET rate = EXCLUDED.rate, source = EXCLUDED.source`,
      [date, rate],
    );

  beforeAll(async () => {
    c = await openSpendingDb();
  });
  beforeEach(async () => {
    await cleanSpendingDb();
    await c.query(`DELETE FROM fx_rates WHERE source = 'test-tx'`);
  });
  afterAll(async () => {
    await c.query(`DELETE FROM fx_rates WHERE source = 'test-tx'`);
    await closeSpendingDb();
  });

  it('gives each kind of line a default and a reason', async () => {
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40), back('2026-03-10', 'PAYMENT - THANK YOU', 512.37)]);
    await load(CHEQUING, [
      out('2026-03-09', 'ONLINE BANKING PAYMENT NORTHWIND VISA', 512.37),
      back('2026-03-15', 'PAYROLL DEPOSIT EXAMPLE WORKS', 3000),
      back('2026-03-16', 'HEALTH/DENTAL CLAIM EXAMPLE LIFE 000001', 120),
      back('2026-03-17', 'ATM/MOBILE ADJUSTMENT CREDIT', 5),
      back('2026-03-18', 'GST CLAIM CANADA', 80),
      out('2026-03-19', 'EXAMPLE MUTUAL FUND', 200),
      out('2026-03-20', 'WIRE TRANSFER 000222', 900),
    ]);
    const list = await get<TransactionList>();
    expect(by(list)).toEqual({
      'EXAMPLE GROCER': ['spending', 'default'],
      'PAYMENT - THANK YOU': ['transfer', 'matched'],
      'ONLINE BANKING PAYMENT NORTHWIND VISA': ['transfer', 'matched'],
      'PAYROLL DEPOSIT EXAMPLE WORKS': ['income', 'default'],
      'HEALTH/DENTAL CLAIM EXAMPLE LIFE 000001': ['refund', 'default'],
      'ATM/MOBILE ADJUSTMENT CREDIT': ['refund', 'default'],
      'GST CLAIM CANADA': ['income', 'default'],
      'EXAMPLE MUTUAL FUND': ['investment', 'investing'],
      'WIRE TRANSFER 000222': ['unsure', 'unknown_transfer'],
    });
    expect(list.counts).toEqual({ all: 9, spending: 3, income: 2, transfer: 2, investment: 1, unsure: 1 });
    expect(list.totals).toEqual({ spending: -85, income: 3080 });
    expect(list.transactions.find((t) => t.description.startsWith('ONLINE'))?.pairedWith?.cardLabel).toBe('Northwind Bank ••1111');
    // The list and the page's own figures agree.
    const period = await get<SpendingPeriod>({ preset: 'this_month' }, USER, '/spending/period');
    expect(period.totals).toMatchObject({ spend: -85, moneyIn: 3080 });
  });

  it('reads fund and bill payments out of alert references stored before these rules', async () => {
    await load(RUPEES, [out('2026-03-01', 'SEED', 1)]);
    const acc = (await c.query(`SELECT id FROM bank_accounts WHERE user_id = $1`, [USER])).rows[0].id as string;
    const alert = (id: string, type: string, text: string, kind: string) =>
      c.query(
        `INSERT INTO bank_transactions (id, user_id, bank_account_id, transaction_date, amount, transaction_type, description, category, source, external_id, spend_kind, is_duplicate)
         VALUES ($1::text, $2, $3, '2026-03-05', $4, $5, $6, 'other', 'gmail', $1::text, $7, false)`,
        [id, USER, acc, 1000 + id.length, type, text, kind],
      );
    await alert('txa', 'debit', 'ACH-DR-BD-MF Utilities Example', 'other');
    await alert('txab', 'debit', 'ACH-DR-BD-EXAMPLE POWER LTD', 'other');
    await alert('txabc', 'debit', 'NBSM/100000001/FABRIKAM BANK', 'transfer');
    await reconcileUser(asDb(c), USER, '1970-01-01');
    const list = await get<TransactionList>({ q: 'BD' });
    expect(list.transactions.map((t) => [t.merchant, t.countsAs]).sort()).toEqual([
      ['EXAMPLE POWER LTD', 'spending'],
      ['MF Utilities Example', 'investment'],
    ]);
    // A payment to a card that is not here: its purchases are nowhere, so it is asked about.
    expect((await attention()).items).toMatchObject([{ merchant: 'FABRIKAM BANK', reason: 'unknown_card' }]);
  });

  it('asks about a nameless transfer once per line, and an answer covers only that line', async () => {
    await load(CHEQUING, [
      out('2026-03-01', 'WIRE TRANSFER FABRIKAM BANK', 100),
      out('2026-03-08', 'WIRE TRANSFER FABRIKAM BANK', 150),
      out('2026-03-20', 'TRANSFER 000222', 900),
      out('2026-03-21', 'TRANSFER 000333', 700),
    ]);
    const asked = await attention();
    expect(asked.items.map((i) => [i.merchant, i.count, i.amount, i.namesPayee])).toEqual([
      ['TRANSFER 000222', 1, 900, false],
      ['TRANSFER 000333', 1, 700, false],
      ['WIRE TRANSFER FABRIKAM BANK', 2, 250, true],
    ]);
    const one = await answer(asked.items[0]!.transactionId, 'count', 'all');
    expect(JSON.parse(one.body)).toEqual({ appliedTo: 'one' });
    const all = await answer(asked.items[2]!.transactionId, 'investment', 'all');
    expect(JSON.parse(all.body)).toEqual({ appliedTo: 'all' });
    await reconcileUser(asDb(c), USER, '1970-01-01');

    expect((await attention()).items.map((i) => i.merchant)).toEqual(['TRANSFER 000333']);
    const list = await get<TransactionList>();
    expect(list.totals.spending).toBe(900);
    expect(list.transactions.filter((t) => t.countsAs === 'investment' && t.reason === 'you')).toHaveLength(2);
  });

  it('keeps an answer when a statement line replaces the alert it was given on', async () => {
    await load(CHEQUING, [out('2026-01-01', 'SEED', 1)]);
    const acc = (await c.query(`SELECT id FROM bank_accounts WHERE user_id = $1`, [USER])).rows[0].id as string;
    await c.query(
      `INSERT INTO bank_transactions (id, user_id, bank_account_id, transaction_date, amount, transaction_type, description, category, source, external_id, spend_kind, is_duplicate)
       VALUES ('tx_alert', $1, $2, '2026-03-20', 912.34, 'debit', 'Withdrawal', 'other', 'gmail', 'tx_alert', 'other', false)`,
      [USER, acc],
    );
    expect((await answer('tx_alert', 'count', 'one')).statusCode).toBe(200);
    await load(CHEQUING, [out('2026-03-20', 'TRANSFER 000222', 912.34)]);
    const list = await get<TransactionList>({ from: '2026-03-01' });
    expect(list.transactions).toMatchObject([{ source: 'statement', countsAs: 'spending', reason: 'you' }]);
  });

  it("refuses another user's row and a matched row", async () => {
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40), back('2026-03-10', 'PAYMENT - THANK YOU', 512.37)]);
    await load(CHEQUING, [out('2026-03-09', 'ONLINE BANKING PAYMENT NORTHWIND VISA', 512.37)]);
    const { transactions } = await get<TransactionList>();
    const grocer = transactions.find((t) => t.merchant === 'EXAMPLE GROCER')!;
    const paired = transactions.find((t) => t.reason === 'matched')!;
    expect((await answer(grocer.id, 'leave_out', 'one', SPEND_USER.B)).statusCode).toBe(404);
    expect((await answer(paired.id, 'count', 'one')).statusCode).toBe(404);
    expect((await get<TransactionList>({}, SPEND_USER.B)).total).toBe(0);
  });

  it("converts another currency at its own day's rate, and says so when there is no rate", async () => {
    await setRate('2026-03-04', 60);
    await setRate('2026-03-09', 50);
    await load(CHEQUING, [out('2026-03-02', 'EXAMPLE GROCER', 40)]);
    await load(RUPEES, [out('2026-03-05', 'SAMPLE CAFE', 600), out('2026-03-10', 'SAMPLE CAFE', 600), out('2026-03-25', 'SAMPLE CAFE', 600), back('2026-03-10', 'SALARY EXAMPLE WORKS', 5000)]);
    const period = await get<SpendingPeriod>({ preset: 'this_month' }, USER, '/spending/period');
    expect(period.totals).toMatchObject({ spend: 62, moneyIn: 100 });
    expect(period.converted).toEqual([{ currency: 'INR', spend: 1200, spendConverted: 22, moneyIn: 5000, moneyInConverted: 100 }]);
    // More than 5 days after the last rate: kept apart, never guessed.
    expect(period.otherCurrencies).toMatchObject([{ currency: 'INR', spend: 600 }]);
    const list = await get<TransactionList>({ q: 'cafe' });
    expect(list).toMatchObject({ total: 3, unconverted: 1, totals: { spending: 22 } });
    expect(list.transactions[1]).toMatchObject({ amount: 12, currency: 'CAD', original: { amount: 600, currency: 'INR' } });
    const monthly = await get<{ totals: number[]; income: number[] }>({ months: '2' }, USER, '/spending/monthly');
    expect(monthly.totals).toEqual([0, 62]);
    expect(monthly.income).toEqual([0, 100]);
  });

  it('searches names, amounts and accounts, filters and pages', async () => {
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40), out('2026-03-03', 'SAMPLE CAFE', 1240.5), out('2026-03-04', 'DEMO BOOKS', 25)]);
    const names = async (q: Record<string, string>) => (await get<TransactionList>(q)).transactions.map((t) => t.merchant);
    expect(await names({ q: 'grocer' })).toEqual(['EXAMPLE GROCER']);
    expect(await names({ q: '$1,240' })).toEqual(['SAMPLE CAFE']);
    expect(await names({ q: '1111 books' })).toEqual(['DEMO BOOKS']);
    expect(await names({ category: 'groceries' })).toEqual(['EXAMPLE GROCER']);
    expect(await names({ page: '2', pageSize: '2' })).toEqual(['EXAMPLE GROCER']);
    expect(await names({ type: 'income' })).toEqual([]);
    const all = await get<TransactionList>({});
    expect(await names({ ids: all.transactions[1]!.id })).toEqual([all.transactions[1]!.merchant]);
    expect(await names({ merchant: merchantGroupKey('SAMPLE CAFE') })).toEqual(['SAMPLE CAFE']);
  });

  it('leaves accounts out of every figure without turning a transfer into spending or income', async () => {
    await load(CHEQUING, [out('2026-03-02', 'EXAMPLE GROCER', 40), out('2026-03-10', 'CARD PAYMENT NORTHWIND 1111', 75), back('2026-03-15', 'PAYROLL EXAMPLE WORKS', 900)]);
    await load(CARD, [out('2026-03-03', 'SAMPLE CAFE', 75), back('2026-03-10', 'PAYMENT THANK YOU', 75)]);
    const all = await get<TransactionList>({});
    const card = all.accounts.find((a) => a.label.includes('1111'))!.id;
    const kinds = (l: TransactionList) => l.transactions.map((t) => `${t.description}: ${t.countsAs}`).sort();

    const rest = await get<TransactionList>({ exclude: card });
    expect(rest.accounts).toEqual(all.accounts);
    expect(kinds(rest)).toEqual(['CARD PAYMENT NORTHWIND 1111: transfer', 'EXAMPLE GROCER: spending', 'PAYROLL EXAMPLE WORKS: income']);
    expect(rest.totals).toEqual({ spending: 40, income: 900 });
    // The other half is still named although its account is left out.
    expect(rest.transactions.find((t) => t.countsAs === 'transfer')!.pairedWith?.cardLabel).toContain('1111');

    const at = async (path: string, query: Record<string, string>) =>
      JSON.parse((await handleSpendingPeriod(httpEvent({ method: 'GET', path, userId: USER, query }), { db: asDb(c), now })).body);
    const period = await at('/spending/period', { preset: 'this_month', exclude: card });
    expect(period.totals).toMatchObject({ spend: 40, moneyIn: 900 });
    const monthly = await at('/spending/monthly', { months: '2', exclude: card });
    expect([monthly.totals[1], monthly.income[1]]).toEqual([40, 900]);
    const other = await at('/spending/period', { preset: 'this_month', exclude: 'someone-elses-account' });
    expect(other.totals.spend).toBe(115);
  });

  it('adds up to the same spending and income as the period, refunds included', async () => {
    await load(CHEQUING, [out('2026-03-02', 'EXAMPLE GROCER', 80), back('2026-03-12', 'HEALTH/DENTAL CLAIM EXAMPLE INSURANCE', 30), back('2026-03-15', 'PAYROLL EXAMPLE WORKS', 900)]);
    await load(CARD, [out('2026-03-03', 'SAMPLE CAFE', 75), back('2026-03-10', 'SAMPLE CAFE', 25)]);
    const list = await get<TransactionList>({ from: '2026-03-01', to: '2026-03-31' });
    const response = await handleSpendingPeriod(
      httpEvent({ method: 'GET', path: '/spending/period', userId: USER, query: { preset: 'this_month' } }),
      { db: asDb(c), now },
    );
    const { totals } = JSON.parse(response.body);
    expect(list.transactions.filter((t) => t.countsAs === 'refund').length).toBeGreaterThan(0);
    expect(list.totals).toEqual({ spending: totals.spend, income: totals.moneyIn });
  });

  it('brings rows stored under older rules up to date for every user, and keeps answers', async () => {
    const rows = [out('2026-03-02', 'E-TRANSFER SENT ROBIN SAMPLE A1B2C3', 60), back('2026-03-16', 'HEALTH/DENTAL CLAIM EXAMPLE LIFE 000001', 120), out('2026-03-05', 'EXAMPLE GROCER', 40)];
    await load(CHEQUING, rows);
    await importStatementRows(asDb(c), SPEND_USER.B, CHEQUING, rows);
    const kinds = async (userId: string) => by(await get<TransactionList>({}, userId));
    const before = [await kinds(USER), await kinds(SPEND_USER.B)];
    const grocer = (await get<TransactionList>()).transactions.find((t) => t.description === 'EXAMPLE GROCER')!;
    await answer(grocer.id, 'leave_out', 'one');
    // As an older release stored them.
    await c.query(`UPDATE bank_transactions SET spend_kind = 'other' WHERE description LIKE 'E-TRANSFER%'`);
    await c.query(`UPDATE bank_transactions SET spend_kind = 'income' WHERE description LIKE 'HEALTH%'`);

    expect(await runSpendingRules({ pool: asDb(c) })).toMatchObject({ changed: 4, failed: 0 });
    expect(await kinds(SPEND_USER.B)).toEqual(before[1]);
    expect(await kinds(USER)).toEqual({ ...before[0], 'EXAMPLE GROCER': ['transfer', 'you'] });
    expect(await runSpendingRules({ pool: asDb(c) })).toMatchObject({ changed: 0, failed: 0 });
  });

  const change = async (body: unknown, userId: string = USER) => {
    const r = await handleSpendingPeriod(httpEvent({ method: 'PUT', path: PATH, userId, body }), { pool: asDb(c) });
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  /** Everything a change can touch. */
  const stored = async () => [
    (await c.query(`SELECT id, spend_kind, category, category_source, user_treat_as FROM bank_transactions WHERE user_id = $1 ORDER BY id`, [USER])).rows,
    (await c.query(`SELECT payee_key, direction, treat_as FROM payee_rules WHERE user_id = $1 ORDER BY 1, 2`, [USER])).rows,
    (await c.query(`SELECT merchant_key, category FROM merchant_categories WHERE user_id = $1 ORDER BY 1`, [USER])).rows,
  ];

  it('lists, counts and totals every row, however many there are', async () => {
    const day = (i: number) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    await load(CHEQUING, Array.from({ length: 730 }, (_, i) => out(day(i), 'UNKNOWN PLACE', 1 + i / 100)));
    const list = await get<TransactionList>({ category: 'other', pageSize: '5000' });
    expect([list.total, list.transactions.length, list.counts.all]).toEqual([730, 730, 730]);
    expect(list.totals.spending).toBeCloseTo(730 + (729 * 730) / 200, 2);
  });

  it('sorts by date, amount, name, category and account, either way', async () => {
    await setRate('2026-03-04', 60);
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40), out('2026-03-03', 'SAMPLE CAFE', 9)]);
    await load(CHEQUING, [out('2026-03-04', 'DEMO BOOKS', 25), back('2026-03-15', 'PAYROLL EXAMPLE WORKS', 900)]);
    await load(RUPEES, [out('2026-03-25', 'ZEBRA STALL', 50000)]);
    const names = async (sort: string, direction?: string) =>
      (await get<TransactionList>({ sort, ...(direction ? { direction } : {}) })).transactions.map((t) => t.merchant.split(' ')[0]);
    expect(await names('date')).toEqual(['ZEBRA', 'PAYROLL', 'DEMO', 'SAMPLE', 'EXAMPLE']);
    expect(await names('date', 'asc')).toEqual(['EXAMPLE', 'SAMPLE', 'DEMO', 'PAYROLL', 'ZEBRA']);
    // The rupee line has no rate for its day: last both ways.
    expect(await names('amount')).toEqual(['PAYROLL', 'EXAMPLE', 'DEMO', 'SAMPLE', 'ZEBRA']);
    expect(await names('amount', 'asc')).toEqual(['SAMPLE', 'DEMO', 'EXAMPLE', 'PAYROLL', 'ZEBRA']);
    expect(await names('name')).toEqual(['DEMO', 'EXAMPLE', 'PAYROLL', 'SAMPLE', 'ZEBRA']);
    expect((await names('category')).at(-1)).toBe('PAYROLL');
    expect((await names('category', 'desc')).at(-1)).toBe('PAYROLL');
    expect((await names('account'))[0]).toBe('ZEBRA');
    for (const query of [{ sort: 'colour' }, { sort: 'name', direction: 'up' }]) {
      expect((await handleSpendingPeriod(httpEvent({ method: 'GET', path: PATH, userId: USER, query }), { db: asDb(c), now })).statusCode).toBe(400);
    }
  });

  it('sets a category on the picked rows only, keeps it through every automatic run, and undoes it', async () => {
    await load(CARD, [out('2026-03-02', 'UNKNOWN PLACE', 40), out('2026-03-09', 'UNKNOWN PLACE', 41), out('2026-03-03', 'SAMPLE CAFE', 9)]);
    await load(CHEQUING, [back('2026-03-15', 'PAYROLL EXAMPLE WORKS', 900)]);
    const { transactions } = await get<TransactionList>();
    const id = (day: string) => transactions.find((t) => t.date === day)!.id;
    const before = await stored();
    const { status, body } = await change({ ids: [id('2026-03-02'), id('2026-03-03'), id('2026-03-15'), 'not-mine'], category: 'health', applyTo: 'one' });
    expect(status).toBe(200);
    // Income has no category, and an unknown id is nobody's.
    expect(body).toMatchObject({ changed: 2, alsoChanged: 0, skipped: 2 });
    await runSpendingRules({ pool: asDb(c) });
    await load(CARD, [out('2026-03-02', 'UNKNOWN PLACE', 40)]);
    const categories = Object.fromEntries((await get<TransactionList>()).transactions.map((t) => [t.date, t.category]));
    expect(categories).toMatchObject({ '2026-03-02': 'health', '2026-03-03': 'health', '2026-03-09': 'other' });
    expect((await change({ undo: body.undo })).body).toEqual({ restored: 2 });
    expect(await stored()).toEqual(before);
  });

  it('sets a category for the names of the picked rows, and undoes it', async () => {
    await load(CARD, [out('2026-03-02', 'UNKNOWN PLACE', 40), out('2026-03-09', 'UNKNOWN PLACE', 41), out('2026-03-03', 'SAMPLE CAFE', 9)]);
    const { transactions } = await get<TransactionList>();
    const cafe = transactions.find((t) => t.merchant === 'SAMPLE CAFE')!.id;
    await change({ ids: [cafe], category: 'travel', applyTo: 'all' });
    const before = await stored();
    const { body } = await change({ ids: [transactions[0]!.id, cafe], category: 'health', applyTo: 'all' });
    expect(body).toMatchObject({ changed: 2, alsoChanged: 1, skipped: 0 });
    await load(CARD, [out('2026-03-20', 'UNKNOWN PLACE', 5)]);
    expect((await get<TransactionList>({ category: 'health' })).total).toBe(4);
    await c.query(`DELETE FROM bank_transactions WHERE user_id = $1 AND transaction_date = '2026-03-20'`, [USER]);
    await change({ undo: body.undo });
    expect(await stored()).toEqual(before);
  });

  it('changes how many rows count, leaves matched ones alone, and undoes it', async () => {
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40), out('2026-03-12', 'EXAMPLE GROCER', 60), back('2026-03-10', 'PAYMENT - THANK YOU', 512.37)]);
    await load(CHEQUING, [
      out('2026-03-09', 'ONLINE BANKING PAYMENT NORTHWIND VISA', 512.37),
      out('2026-03-20', 'TRANSFER 000222', 900),
      out('2026-03-21', 'TRANSFER 000333', 700),
    ]);
    const { transactions } = await get<TransactionList>();
    const before = await stored();
    const ids = transactions.filter((t) => t.date !== '2026-03-12').map((t) => t.id);
    const { body } = await change({ ids, treatAs: 'investment', applyTo: 'all' });
    // The two transfers name nobody: each is answered alone. The grocer's other line follows its name.
    expect(body).toMatchObject({ changed: 3, alsoChanged: 1, skipped: 2 });
    expect((await get<TransactionList>()).counts).toMatchObject({ investment: 4, transfer: 2, spending: 0, unsure: 0 });
    await runSpendingRules({ pool: asDb(c) });
    await change({ undo: body.undo });
    expect(await stored()).toEqual(before);
    // Money out can't be a refund.
    expect((await change({ ids, treatAs: 'refund', applyTo: 'one' })).body).toMatchObject({ changed: 0 });
    expect(await stored()).toEqual(before);
  });

  it("never changes or restores another user's rows, and refuses an unknown category", async () => {
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40)]);
    const id = (await get<TransactionList>()).transactions[0]!.id;
    const before = await stored();
    expect((await change({ ids: [id], category: 'health', treatAs: 'leave_out', applyTo: 'all' }, SPEND_USER.B)).body).toMatchObject({ changed: 0, skipped: 1 });
    const undo = { rows: [{ id, kind: 'other', category: 'health', source: 'user', treatAs: null }], payees: [], merchants: [] };
    expect((await change({ undo }, SPEND_USER.B)).body).toEqual({ restored: 0 });
    expect(await stored()).toEqual(before);
    expect((await change({ ids: [id], category: 'c_not_there', applyTo: 'one' })).status).toBe(400);
    for (const body of [{ ids: [], category: 'health', applyTo: 'one' }, { ids: [id], applyTo: 'one' }, { ids: [id], category: 'health' }, { undo: {} }]) {
      expect((await change(body)).status).toBe(400);
    }
  });

  it('sorts stored rows under the current category rules without touching a choice', async () => {
    await load(CHEQUING, [out('2026-03-02', 'ATM WITHDRAWAL - AB123456', 100), out('2026-03-02', 'PLUS - SC', 5), out('2026-03-04', 'E-TRANSFER SENT ROBIN SAMPLE A1B2C3', 60), out('2026-03-05', 'SAMPLE CAFE', 9)]);
    const cafe = (await get<TransactionList>({ q: 'cafe' })).transactions[0]!;
    await change({ ids: [cafe.id], category: 'travel', applyTo: 'one' });
    await c.query(`UPDATE bank_transactions SET category = 'other', category_source = NULL WHERE user_id = $1 AND category_source IS DISTINCT FROM 'user'`, [USER]);
    await runSpendingRules({ pool: asDb(c) });
    const found = Object.fromEntries((await get<TransactionList>()).transactions.map((t) => [t.description, t.category]));
    expect(found).toEqual({ 'ATM WITHDRAWAL - AB123456': 'cash', 'PLUS - SC': 'fees', 'E-TRANSFER SENT ROBIN SAMPLE A1B2C3': 'people', 'SAMPLE CAFE': 'travel' });
  });

  it('keeps the currency of the totals when more accounts abroad are linked, and changes it only when asked', async () => {
    await c.query(`UPDATE users SET spending_currency = NULL WHERE user_id = ANY($1::text[])`, [[USER, SPEND_USER.B]]);
    const put = (currency: string, userId: string = USER) =>
      handleSpendingPeriod(httpEvent({ method: 'PUT', path: '/spending/period', userId, body: { currency } }), { db: asDb(c) });
    await load(CHEQUING, [out('2026-03-02', 'EXAMPLE GROCER', 40)]);
    await runSpendingRules({ pool: asDb(c) });
    await load(RUPEES, [out('2026-03-02', 'SAMPLE CAFE', 600)]);
    await load({ ...RUPEES, last4: '4444' }, [out('2026-03-02', 'SAMPLE CAFE', 700)]);
    expect(await get<TransactionList>()).toMatchObject({ currency: 'CAD', totals: { spending: 40 }, unconverted: 2, currencies: ['CAD', 'INR'] });
    expect((await get<SpendingPeriod>({ preset: 'this_month' }, USER, '/spending/period')).currency).toBe('CAD');
    expect((await put('INR')).statusCode).toBe(200);
    await runSpendingRules({ pool: asDb(c) });
    expect((await get<TransactionList>()).currency).toBe('INR');
    // Not a currency of theirs, and nobody else's choice.
    expect((await put('EUR')).statusCode).toBe(400);
    expect((await put('INR', SPEND_USER.B)).statusCode).toBe(400);
    expect((await handleSpendingPeriod(httpEvent({ method: 'PUT', path: '/spending/period', userId: USER, body: { currency: 'rupees' } }), { db: noDb })).statusCode).toBe(400);
    await c.query(`UPDATE users SET spending_currency = NULL WHERE user_id = $1`, [USER]);
  });

  it('says what is inside a category from every row, also past the rows it sends', async () => {
    await load(CHEQUING, Array.from({ length: 2100 }, (_, i) => out(`2026-03-${String(1 + (i % 28)).padStart(2, '0')}`, i % 2 ? 'UNKNOWN PLACE' : 'OTHER PLACE', 1 + i / 100)));
    const period = await get<SpendingPeriod>({ preset: 'this_month' }, USER, '/spending/period');
    expect(period.transactionsTruncated).toBe(true);
    const list = await get<TransactionList>({ merchant: merchantGroupKey('UNKNOWN PLACE') });
    expect(period.insideCategory.find((m) => m.merchantKey === merchantGroupKey('UNKNOWN PLACE'))).toMatchObject({ category: 'other', count: 1050, total: list.totals.spending });
  }, MANY_ROWS_MS);

  it('asks about each wire that names nobody by itself', async () => {
    await load(CHEQUING, [out('2026-03-01', 'WIRE TRANSFER 000123', 100), out('2026-03-02', 'WIRE TRANSFER 000124', 200), out('2026-03-03', 'WIRE TRANSFER 000125', 300)]);
    const { items } = await attention();
    expect(items.map((i) => [i.count, i.namesPayee])).toEqual([[1, false], [1, false], [1, false]]);
    await answer(items[0]!.transactionId, 'count', 'all');
    expect((await get<TransactionList>()).totals.spending).toBe(300);
  });

  it('covers every spelling of a shop, and leaves a shop with a rule of its own alone', async () => {
    await load(CARD, [
      out('2026-03-01', 'QUILLWORKS.CA', 10),
      out('2026-03-02', 'QUILLWORKS STORE #1234', 20),
      out('2026-03-03', 'COSTCO WHOLESALE W123', 30),
      out('2026-03-04', 'COSTCO GAS W123', 40),
      out('2026-03-05', 'COSTCO', 50),
    ]);
    const { transactions } = await get<TransactionList>();
    const id = (name: string) => transactions.find((t) => t.description === name)!.id;
    expect((await change({ ids: [id('QUILLWORKS.CA')], category: 'home', applyTo: 'all' })).body).toMatchObject({ changed: 1, alsoChanged: 1 });
    await change({ ids: [id('COSTCO')], category: 'shopping', applyTo: 'all' });
    await runSpendingRules({ pool: asDb(c) });
    const found = Object.fromEntries((await get<TransactionList>()).transactions.map((t) => [t.description, t.category]));
    expect(found).toMatchObject({ 'QUILLWORKS.CA': 'home', 'QUILLWORKS STORE #1234': 'home', 'COSTCO WHOLESALE W123': 'groceries', 'COSTCO GAS W123': 'transport', COSTCO: 'shopping' });
  });

  it("gives a purchase its bank category back when it counts again", async () => {
    await load(CARD, [out('2026-03-01', 'UNKNOWN PLACE', 10)]);
    await c.query(`UPDATE bank_transactions SET category = 'dining', category_source = 'plaid' WHERE user_id = $1`, [USER]);
    const id = (await get<TransactionList>()).transactions[0]!.id;
    const before = (await stored())[0];
    await answer(id, 'leave_out', 'one');
    expect((await get<TransactionList>()).counts.transfer).toBe(1);
    await answer(id, 'count', 'one');
    expect((await get<TransactionList>({ category: 'dining' })).total).toBe(1);
    expect((await stored())[0]).toEqual((before as Array<object>).map((r) => ({ ...r, user_treat_as: 'count' })));
  });

  it('finds a row by its category, what it counts as, its date and a written amount', async () => {
    await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 86.4), out('2026-02-03', 'ENBRIDGE GAS', 25), back('2026-03-10', 'EXAMPLE GROCER', 5)]);
    const names = async (q: string) => (await get<TransactionList>({ q })).transactions.map((t) => t.date);
    expect(await names('bills & utilities')).toEqual(['2026-02-03']);
    expect(await names('refund')).toEqual(['2026-03-10']);
    expect(await names('Mar 2')).toContain('2026-03-02');
    expect(await names('2026-02-03')).toEqual(['2026-02-03']);
    expect(await names('C$86')).toEqual(['2026-03-02']);
    expect((await get<TransactionList>({ category: 'bills' })).categories).toEqual(['bills', 'groceries']);
  });

  it('counts money received over a transfer as a transfer, and asks about deposits that say nothing', async () => {
    await load(CHEQUING, [
      back('2026-03-01', 'E-TRANSFER RECEIVED EXAMPLE PERSON K7Q2ZD', 500),
      back('2026-03-02', 'WIRE TRANSFER EXAMPLE PERSON 000111', 900),
      back('2026-03-03', 'NEFT Cr-ABCD0000001-EXAMPLE PERSON', 800),
      back('2026-03-04', 'NEFT Cr-ABCD0000001-EXAMPLE SOFTWARE PVT LTD', 700),
      back('2026-03-05', 'NEFT Cr-ABCD0000001-EXAMPLE SOFTWARE PVT LTD SALARY', 5000),
      back('2026-03-06', 'ATM CASH DEPOSIT 0042', 60),
      back('2026-03-07', 'MOBILE CHEQUE DEPOSIT', 70),
      back('2026-03-08', 'CANADA CARBON REBATE', 140),
      back('2026-03-09', 'TAX REFUND', 300),
      back('2026-03-10', 'INTEREST PAID', 3),
      back('2026-03-11', 'MONTHLY FEE WAIVED', 16),
      back('2026-03-12', 'AUTO SWEEP CREDIT', 400),
      back('2026-03-13', 'EXAMPLE EMPLOYER PAYROLL', 2000),
    ]);
    const found = by(await get<TransactionList>());
    expect(found).toMatchObject({
      'E-TRANSFER RECEIVED EXAMPLE PERSON K7Q2ZD': ['transfer', 'transfer_in'],
      'WIRE TRANSFER EXAMPLE PERSON 000111': ['transfer', 'transfer_in'],
      'NEFT Cr-ABCD0000001-EXAMPLE PERSON': ['transfer', 'transfer_in'],
      // A business may be paying the user: asked, not guessed.
      'NEFT Cr-ABCD0000001-EXAMPLE SOFTWARE PVT LTD': ['unsure', 'unknown_transfer'],
      'NEFT Cr-ABCD0000001-EXAMPLE SOFTWARE PVT LTD SALARY': ['income', 'default'],
      'ATM CASH DEPOSIT 0042': ['unsure', 'unknown_transfer'],
      'MOBILE CHEQUE DEPOSIT': ['unsure', 'unknown_transfer'],
      'CANADA CARBON REBATE': ['income', 'default'],
      'TAX REFUND': ['income', 'default'],
      'INTEREST PAID': ['income', 'default'],
      'MONTHLY FEE WAIVED': ['refund', 'default'],
      'AUTO SWEEP CREDIT': ['investment', 'investing'],
      'EXAMPLE EMPLOYER PAYROLL': ['income', 'default'],
    });
  });

  it('corrects stored rows once a day, but never an answer', async () => {
    await load(CHEQUING, [
      back('2026-03-01', 'NEFT Cr-ABCD0000001-EXAMPLE PERSON', 500),
      back('2026-03-02', 'NEFT Cr-ABCD0000001-SAMPLE FRIEND', 600),
      out('2026-03-03', 'NEFT Dr-ABCD0000001-SAMPLE PAYEE', 50),
      out('2026-03-03', 'NEFT/MB/000111222333/A', 60),
      out('2026-03-03', 'WIRE TRANSFER SAMPLE PAYEE 000111', 70),
      out('2026-03-04', 'E-TRANSFER SENT EXAMPLE PERSON K7Q2ZD', 40),
    ]);
    const rows = (await get<TransactionList>()).transactions;
    await answer(rows.find((t) => t.amount === 600)!.id, 'count', 'one');
    await c.query(`UPDATE bank_transactions SET spend_kind = CASE WHEN transaction_type = 'credit' THEN 'income' ELSE 'purchase' END WHERE user_id = $1`, [USER]);
    await runSpendingRules({ pool: asDb(c) });
    expect(Object.fromEntries((await get<TransactionList>()).transactions.map((t) => [t.amount, t.countsAs]))).toEqual({ 500: 'transfer', 600: 'income', 50: 'spending', 60: 'unsure', 70: 'spending', 40: 'spending' });
  });

  it('retires an old answer that covered every nameless wire, and keeps one that was about a single row', async () => {
    await load(CHEQUING, [out('2026-03-01', 'WIRE TRANSFER 000123', 100), out('2026-03-02', 'WIRE TRANSFER 000124', 200), out('2026-03-03', 'BANK DRAFT 0042', 300)]);
    await c.query(
      `INSERT INTO payee_rules (user_id, payee_key, direction, treat_as) VALUES ($1, 'WIRE TRANSFER', 'debit', 'count'), ($1, 'BANK DRAFT', 'debit', 'leave_out')`,
      [USER],
    );
    await c.query(`UPDATE bank_transactions SET spend_kind = CASE WHEN amount = 300 THEN 'transfer' ELSE 'purchase' END WHERE user_id = $1`, [USER]);
    await runSpendingRules({ pool: asDb(c) });
    const found = Object.fromEntries((await get<TransactionList>()).transactions.map((t) => [t.amount, [t.countsAs, t.reason]]));
    expect(found).toEqual({ 100: ['unsure', 'unknown_transfer'], 200: ['unsure', 'unknown_transfer'], 300: ['transfer', 'you'] });
    expect((await c.query(`SELECT 1 FROM payee_rules WHERE user_id = $1`, [USER])).rows).toEqual([]);
  });

  it("leaves a shop's other businesses alone, whatever the shop", async () => {
    await load(CARD, [out('2026-03-01', 'ZORBLAX', 10), out('2026-03-02', 'ZORBLAX GAS', 20), out('2026-03-03', 'ZORBLAX PHARMACY', 30), out('2026-03-04', 'ZORBLAX SPRINGFIELD', 40)]);
    const id = (await get<TransactionList>()).transactions.find((t) => t.description === 'ZORBLAX')!.id;
    await change({ ids: [id], category: 'groceries', applyTo: 'all' });
    await runSpendingRules({ pool: asDb(c) });
    expect(Object.fromEntries((await get<TransactionList>()).transactions.map((t) => [t.description, t.category]))).toEqual({
      ZORBLAX: 'groceries', 'ZORBLAX GAS': 'transport', 'ZORBLAX PHARMACY': 'health', 'ZORBLAX SPRINGFIELD': 'groceries',
    });
  });

  it('asks once what a repeating payment is for, and applies the answer to past and later ones', async () => {
    const rent = ['2025-10-01', '2025-11-03', '2025-12-01', '2026-01-02', '2026-01-30', '2026-03-02'];
    await load(CHEQUING, [
      ...rent.map((d, i) => out(d, `E-TRANSFER SENT EXAMPLE PERSON ${['K7Q2ZD', 'QWZXPL', 'A1B2C3', 'D4E5F6', 'G7H8J9', 'L1M2N3'][i]}`, 1800)),
      ...['2025-12-15', '2026-01-15', '2026-02-16'].map((d) => out(d, 'XQZLT', 400)),
      ...['2025-12-10', '2026-01-10', '2026-02-10'].map((d) => out(d, 'EXAMPLE HYDRO', 90)),
      ...['2025-12-11', '2026-01-23', '2026-02-02'].map((d) => out(d, 'SAMPLE PLACE', 33)),
    ]);
    const asked = async () => ((await attention()).repeating ?? []).map((r) => [r.merchant, r.cadence, r.typicalAmount, r.count, r.category]);
    expect(await asked()).toEqual([
      ['E-transfer EXAMPLE PERSON', 'monthly', 1800, 6, 'people'],
      ['XQZLT', 'monthly', 400, 3, 'other'],
    ]);
    const [first, second] = (await attention()).repeating!;
    const spent = (await get<TransactionList>()).totals.spending;
    const { body } = await change({ ids: [first!.transactionId], category: 'housing', applyTo: 'all' });
    expect(body).toMatchObject({ changed: 1, alsoChanged: 5 });
    // Keeping it where it is counts as an answer too.
    await change({ ids: [second!.transactionId], category: 'other', applyTo: 'all' });
    expect(await asked()).toEqual([]);
    await load(CHEQUING, [out('2026-03-30', 'E-TRANSFER SENT EXAMPLE PERSON P1Q2R3', 1800)]);
    expect(await asked()).toEqual([]);
    expect((await get<TransactionList>({ category: 'housing' })).total).toBe(7);
    expect((await get<TransactionList>()).totals.spending).toBe(spent + 1800);
    await change({ undo: body.undo });
    expect((await asked()).length).toBeGreaterThan(0);
  });

  it('changes thousands of rows at once and undoes it', async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => out(`2026-0${1 + (i % 3)}-${String(1 + (i % 28)).padStart(2, '0')}`, `EXAMPLE PLACE ${'ABCDEFGHIJ'[i % 10]}`, 10 + i));
    await load(CARD, rows);
    const before = await get<TransactionList>({ pageSize: '5000' });
    const ids = before.transactions.map((t) => t.id);
    expect(ids).toHaveLength(2500);
    const { status, body } = await change({ ids, category: 'travel', treatAs: 'refund', applyTo: 'one' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ changed: 2500, skipped: 0 });
    expect(await change({ undo: body.undo })).toMatchObject({ status: 200, body: { restored: 2500 } });
    expect((await get<TransactionList>({ pageSize: '5000' })).transactions).toEqual(before.transactions);
  }, MANY_ROWS_MS);

  it('covers the statement days of an account that was linked for a while', async () => {
    await load(CHEQUING, [out('2026-03-01', 'EXAMPLE SHOP', 10), out('2026-06-30', 'EXAMPLE SHOP', 20), out('2026-12-30', 'EXAMPLE SHOP', 30)]);
    await c.query(`UPDATE bank_transactions SET source = 'plaid' WHERE user_id = $1 AND amount < 25`, [USER]);
    expect(await coverage(asDb(c), USER)).toMatchObject([{ from: '2026-03-01', to: '2026-12-30', latest: '2026-12-30' }]);
  });
});
