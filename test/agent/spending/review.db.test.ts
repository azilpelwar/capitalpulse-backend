/**
 * Investments and missing statements of a range (review.ts) against a
 * disposable Postgres. Names and amounts are invented.
 *
 * One broker account, held today: 10 shares at 14 and 500 cash. Six shares were
 * held at the end of March 2, before the trades of the range.
 */
import type { Client } from 'pg';
import { loadSpendingReview, statementHoles } from '../../../src/agent/spending/review';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

const describeDb = shouldRunSpendingDb ? describe : describe.skip;
const USER = SPEND_USER.A;

describe('statementHoles', () => {
  const acc = (id: string, source: 'statement' | 'plaid') => ({ id, institution: 'Northwind', last4: '1111', currency: 'CAD', source });
  const cov = (id: string, from: string, to: string, gaps: { from: string; to: string }[] = []) => ({ accountId: id, from, to, periods: [], gaps, files: 1 });

  test('clips gaps to the range and names the days before and after the files', () => {
    const holes = statementHoles(
      [acc('a', 'statement')],
      [cov('a', '2026-02-01', '2026-10-31', [{ from: '2026-04-01', to: '2026-05-31' }])],
      '2026-01-01',
      '2026-12-31',
    );
    expect(holes.map((h) => [h.kind, h.from, h.to])).toEqual([
      ['before_first', '2026-01-01', '2026-01-31'],
      ['gap', '2026-04-01', '2026-05-31'],
      ['after_last', '2026-11-01', '2026-12-31'],
    ]);
    expect(holes[0]!.label).toBe('Northwind ••1111');
    expect(statementHoles([acc('a', 'statement')], [cov('a', '2026-02-01', '2026-10-31')], '2026-03-01', '2026-03-31')).toEqual([]);
  });

  test('a linked account has no missing end, and an account with no records is not reported', () => {
    // One account stopped long before the other: likely no longer used.
    const two = statementHoles([acc('a', 'statement'), acc('b', 'statement')], [cov('a', '2026-01-01', '2026-03-10'), cov('b', '2026-01-01', '2026-12-20')], '2026-01-01', '2026-12-31');
    expect(two.map((h) => [h.accountId, h.kind, h.dormant ?? false])).toEqual([['a', 'after_last', true], ['b', 'after_last', false]]);
    // Bank emails still come in for it: in use, its statement is missing.
    const used = statementHoles([acc('a', 'statement'), acc('b', 'statement')], [{ ...cov('a', '2026-01-01', '2026-03-10'), latest: '2026-12-10' }, cov('b', '2026-01-01', '2026-12-20')], '2026-01-01', '2026-12-31');
    expect(used.map((h) => h.dormant ?? false)).toEqual([false, false]);
    expect(statementHoles([acc('a', 'plaid'), acc('b', 'statement')], [cov('a', '2026-02-01', '2026-10-31')], '2026-01-01', '2026-12-31')).toEqual([]);
  });
});

describeDb('investments of a range', () => {
  let c: Client;
  const secs: number[] = [];
  const range = { from: '2026-03-03', to: '2026-03-06' };
  const tx = (id: string, date: string, type: string, subtype: string, qty: number, price: number, amount: number, sym: string | null = 'RVW.TO') =>
    c.query(
      `INSERT INTO investment_transactions (user_id, plaid_item_id, plaid_account_id, external_id, trade_date, type, subtype, symbol, currency, quantity, price, amount, amount_currency)
       SELECT $1, pa.plaid_item_id, pa.id, $2, $3, $4, $5, $6, 'CAD', $7, $8, $9, 'CAD' FROM plaid_accounts pa WHERE pa.plaid_account_id = 'rv-acct'`,
      [USER, id, date, type, subtype, sym, qty, price, amount],
    );

  beforeAll(async () => {
    c = await openSpendingDb();
    await c.query(`DELETE FROM securities WHERE symbol = 'RVW.TO'`);
    const item = (await c.query(
      `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, institution_id, access_token, investment_tx_since)
       VALUES ($1, 'rv-item', 'Example Broker', 'ins_x', 'enc', '2026-02-01') RETURNING id`, [USER])).rows[0].id;
    const acct = (await c.query(
      `INSERT INTO plaid_accounts (plaid_item_id, plaid_account_id, account_name, account_type, currency) VALUES ($1, 'rv-acct', 'Plan', 'tfsa', 'CAD') RETURNING id`, [item])).rows[0].id;
    const sec = (await c.query(`INSERT INTO securities (market, symbol, currency, name) VALUES ('CA', 'RVW.TO', 'CAD', 'Review ETF') RETURNING id`)).rows[0].id;
    secs.push(sec as number);
    for (const [d, p] of [['2026-03-02', 10], ['2026-03-03', 11], ['2026-03-04', 12], ['2026-03-05', 13], ['2026-03-06', 14]]) {
      await c.query(`INSERT INTO security_prices (security_id, price_date, close, source) VALUES ($1, $2, $3, 'test')`, [sec, d, p]);
    }
    await c.query(
      `INSERT INTO holdings (user_id, symbol, company_name, shares, average_price, current_price, currency, broker_source, plaid_account_id, security_id, institution_name, current_value)
       VALUES ($1, 'RVW.TO', 'Review ETF', 10, 10, 14, 'CAD', 'plaid', $2, $3, 'Example Broker', 140), ($1, 'CUR:CAD', 'Cash', 500, 1, 1, 'CAD', 'plaid', $2, NULL, 'Example Broker', 500)`,
      [USER, acct, sec]);
    await tx('rv-dep', '2026-03-03', 'cash', 'contribution', 0, 0, -1000, null);
    await tx('rv-buy', '2026-03-04', 'buy', 'buy', 5, 12, 60);
    await tx('rv-sell', '2026-03-05', 'sell', 'sell', -1, 13, -13);
    await tx('rv-div', '2026-03-05', 'cash', 'dividend', 0, 0, -3.5);
    await tx('rv-old', '2026-03-02', 'buy', 'buy', 1, 10, 10);
  });
  afterEach(async () => {
    await c.query(`DELETE FROM portfolio_snapshots WHERE user_id = $1`, [USER]);
    await c.query(`DELETE FROM holdings WHERE user_id = $1 AND broker_source = 'questrade'`, [USER]);
    await c.query(`DELETE FROM mf_transactions WHERE user_id = $1`, [USER]);
  });
  afterAll(async () => {
    await c.query(`DELETE FROM holdings WHERE user_id = $1`, [USER]);
    await c.query(`DELETE FROM securities WHERE id = ANY($1::int[])`, [secs]);
    await closeSpendingDb();
  });

  test('splits the change into trades and prices; a deposit left as cash is neither', async () => {
    const { investments: i } = await loadSpendingReview(asDb(c), USER, range);
    // Mar 2: 6 shares at 10 + cash. Mar 6: 10 at 14 + cash. Traded: +60 -13.
    expect(i).toMatchObject({
      start: { date: '2026-03-02', value: 560 },
      end: { date: '2026-03-06', value: 640 },
      change: 80, bought: 60, sold: 13, income: 3.5, cashChange: 0, priceChange: 33,
      unknownSources: [], missingRates: [],
    });
  });

  test('a saved night holds the cash of that night, so the cash change is taken out', async () => {
    // Real cash on Mar 2: 500 - (1000 - 60 + 13 + 3.5) = -456.5; the saved total has it.
    await c.query(
      `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count) VALUES ($1, '2026-03-02', 'CAD', -396.5, 2)`, [USER]);
    const { investments: i } = await loadSpendingReview(asDb(c), USER, range);
    expect(i).toMatchObject({ change: 1036.5, cashChange: 956.5, priceChange: 33 });
  });

  test('a source without trades is named and the split is not given', async () => {
    await c.query(
      `INSERT INTO holdings (user_id, symbol, company_name, shares, average_price, current_price, currency, broker_source, institution_name, current_value)
       VALUES ($1, 'OTHR', 'Other', 1, 5, 5, 'CAD', 'questrade', 'Sample Trade', 5)`, [USER]);
    const { investments: i } = await loadSpendingReview(asDb(c), USER, range);
    expect(i).toMatchObject({ change: 80, priceChange: null, unknownSources: ['Sample Trade'] });
  });

  test('fund purchases count by their units; no rate leaves the amount out and says so', async () => {
    await c.query(
      `INSERT INTO mf_transactions (user_id, folio, isin, txn_date, txn_type, amount, units) VALUES ($1, 'F1', 'INF000000001', '2026-03-04', 'ANY_NAME', 1000, 10)`, [USER]);
    const { investments: i } = await loadSpendingReview(asDb(c), USER, range);
    expect(i).toMatchObject({ bought: 60, missingRates: ['INR'], priceChange: null });
    await c.query(`INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES ('INR', 'CAD', '2026-03-04', 0.016, 'rvtest') ON CONFLICT DO NOTHING`);
    const again = await loadSpendingReview(asDb(c), USER, range);
    await c.query(`DELETE FROM fx_rates WHERE source = 'rvtest'`);
    expect(again.investments).toMatchObject({ bought: 76, missingRates: [] });
  });

  test('invested and largest follow the transaction list, and the accounts shown', async () => {
    for (const [id, last4] of [['rv-chq', '1111'], ['rv-card', '2222']]) {
      await c.query(
        `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, is_active)
         VALUES ($1, $2, 'Northwind', $3, $4, 'CAD', 'statement', '{"feature":"spending"}', true)`,
        [id, USER, id === 'rv-chq' ? 'checking' : 'credit_card', last4]);
    }
    const row = (id: string, acc: string, kind: string, type: string, text: string, amount: number) =>
      c.query(
        `INSERT INTO bank_transactions (id, user_id, bank_account_id, transaction_date, description, merchant_name, amount, transaction_type, spend_kind, source, category)
         VALUES ($1, $2, $3, '2026-03-04', $4, $4, $5, $6, $7, 'statement', 'shopping')`,
        [id, USER, acc, text, amount, type, kind]);
    await row('rv-1', 'rv-chq', 'other', 'debit', 'MUTUAL FUND CONTRIBUTION', 400);
    await row('rv-2', 'rv-chq', 'other', 'credit', 'MUTUAL FUND REDEMPTION', 150);
    await row('rv-3', 'rv-card', 'purchase', 'debit', 'Example Books', 90);
    await row('rv-4', 'rv-chq', 'purchase', 'debit', 'Example Hydro', 120);
    await row('rv-5', 'rv-card', 'refund', 'credit', 'Example Books', 500);
    await row('rv-6', 'rv-chq', 'income', 'credit', 'Example Works Payroll', 1000);
    await row('rv-7', 'rv-chq', 'income', 'credit', 'Example Works Payroll', 1100);
    const all = await loadSpendingReview(asDb(c), USER, range);
    expect(all).toMatchObject({ currency: 'CAD', invested: 250, investedCount: 2 });
    expect(all.incomeSources).toMatchObject([{ total: 2100, count: 2 }]);
    expect(all.largest.map((t) => t.id)).toEqual(['rv-4', 'rv-3']);
    const some = await loadSpendingReview(asDb(c), USER, { ...range, exclude: new Set(['rv-chq']) });
    expect(some).toMatchObject({ invested: 0, largest: [{ id: 'rv-3', cardLabel: 'Northwind ••2222' }], investments: { change: 80 } });
    // One day of rows each: the days around it have no statement, for shown accounts only.
    expect(new Set(some.missingStatements.map((h) => h.accountId))).toEqual(new Set());
    const month = { from: '2026-03-01', to: '2026-03-31' };
    const holes = await loadSpendingReview(asDb(c), USER, { ...month, compare: range, exclude: new Set(['rv-chq']) });
    expect(holes.compareComplete).toBe(true);
    expect((await loadSpendingReview(asDb(c), USER, { ...range, compare: month })).compareComplete).toBe(false);
    expect(holes.missingStatements.map((h) => [h.accountId, h.kind, h.from, h.to])).toEqual([['rv-card', 'after_last', '2026-03-05', '2026-03-31']]);
  });

  test('another user sees nothing', async () => {
    expect(await loadSpendingReview(asDb(c), SPEND_USER.B, range)).toEqual({
      ...range, currency: 'CAD', invested: 0, investedCount: 0, largest: [], incomeSources: [], investments: null, missingStatements: [], compareComplete: true,
    });
  });
});
