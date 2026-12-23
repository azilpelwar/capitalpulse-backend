/**
 * Plaid's investments answer -> rows to store. No database, no Plaid client.
 */
const { planPlaidHoldings, answeredAccounts, reportedTotals } = require('./holding-plan');
const { isSyntheticSymbol, displaySymbol } = require('../../shared/holding-classification');

const TFSA = { id: 5, plaid_account_id: 'acc-tfsa', account_name: 'TFSA', currency: 'CAD' };
const RRSP = { id: 6, plaid_account_id: 'acc-rrsp', account_name: 'RRSP', currency: 'CAD' };
const accountMap = { 'acc-tfsa': TFSA, 'acc-rrsp': RRSP };

const holding = (over) => ({ account_id: 'acc-tfsa', quantity: 1, institution_price: 10, iso_currency_code: 'CAD', ...over });
const symbols = (plan) => plan.rows.map((r) => r.symbol).sort();

describe('planPlaidHoldings', () => {
  it('keeps every holding of our accounts: none is dropped for lack of a ticker or details', () => {
    const plan = planPlaidHoldings(
      [
        holding({ security_id: 's1' }),
        holding({ security_id: 's2' }),
        holding({ security_id: 's3' }),
        holding({ security_id: 's4', account_id: 'someone-elses' }),
      ],
      {
        s1: { ticker_symbol: 'XEQT', name: 'ETF', iso_currency_code: 'CAD' },
        s2: { ticker_symbol: null, name: 'Balanced Fund Series A', cusip: '12345678', iso_currency_code: 'CAD' },
      },
      accountMap,
    );
    expect(symbols(plan)).toEqual(['SEC:12345678', 'SEC:s3', 'XEQT']);
    expect(plan.notOurs).toBe(1);
  });

  it('gives a position without a ticker a code that is shown by name and never looked up as a ticker', () => {
    const plan = planPlaidHoldings(
      [holding({ security_id: 's2' })],
      { s2: { ticker_symbol: null, name: 'Balanced Fund Series A', isin: 'CA1234567890' } },
      accountMap,
    );
    const row = plan.rows[0];
    expect(row).toMatchObject({ symbol: 'SEC:CA1234567890', isin: 'CA1234567890', name: 'Balanced Fund Series A' });
    expect(isSyntheticSymbol(row.symbol)).toBe(true);
    expect(displaySymbol(row.symbol, row.name)).toBe('Balanced Fund Series A');
  });

  it('adds up the same security listed twice in one account, and keeps it apart in another account', () => {
    const plan = planPlaidHoldings(
      [
        holding({ security_id: 's1', quantity: 2, cost_basis: 18 }),
        holding({ security_id: 's1', quantity: 3, cost_basis: 30 }),
        holding({ security_id: 's1', quantity: 7, account_id: 'acc-rrsp' }),
      ],
      { s1: { ticker_symbol: 'XEQT', iso_currency_code: 'CAD' } },
      accountMap,
    );
    const tfsa = plan.rows.find((r) => r.account.id === 5);
    expect(plan.rows).toHaveLength(2);
    expect(tfsa).toMatchObject({ shares: 5, currentValue: 50, totalInvested: 48 });
    expect(plan.rows.find((r) => r.account.id === 6).shares).toBe(7);
  });

  it('keeps a US stock and its same-ticker Canadian receipt apart, whatever order Plaid lists them in', () => {
    const securities = {
      us: { ticker_symbol: 'AMZN', name: 'Amazon', iso_currency_code: 'USD' },
      cdr: { ticker_symbol: 'AMZN', name: 'Amazon CDR', iso_currency_code: 'CAD' },
    };
    const us = holding({ security_id: 'us', iso_currency_code: 'USD', institution_price: 200 });
    const cdr = holding({ security_id: 'cdr', iso_currency_code: 'CAD', institution_price: 20 });
    const forward = planPlaidHoldings([us, cdr], securities, accountMap);
    const reverse = planPlaidHoldings([cdr, us], securities, accountMap);
    const bySymbol = (plan) => Object.fromEntries(plan.rows.map((r) => [r.symbol, r.currency]));
    expect(bySymbol(forward)).toEqual({ AMZN: 'USD', 'AMZN.NE': 'CAD' });
    expect(bySymbol(reverse)).toEqual(bySymbol(forward));
  });

  it('never merges two different securities that would share a symbol', () => {
    const plan = planPlaidHoldings(
      [holding({ security_id: 'a' }), holding({ security_id: 'b' })],
      { a: { ticker_symbol: 'DUP', iso_currency_code: 'CAD' }, b: { ticker_symbol: 'DUP', iso_currency_code: 'CAD' } },
      accountMap,
    );
    expect(plan.rows).toHaveLength(2);
    expect(new Set(plan.rows.map((r) => r.symbol)).size).toBe(2);
  });
});

describe('answeredAccounts', () => {
  it('is the accounts Plaid lists, so an account left out cannot lose holdings', () => {
    expect(answeredAccounts([TFSA, RRSP], [{ account_id: 'acc-tfsa' }], [])).toEqual([TFSA]);
  });

  it('falls back to accounts that have a holding in the answer when Plaid lists none', () => {
    expect(answeredAccounts([TFSA, RRSP], undefined, [holding({ account_id: 'acc-rrsp' })])).toEqual([RRSP]);
    expect(answeredAccounts([TFSA, RRSP], undefined, [])).toEqual([]);
  });
});

describe('reportedTotals', () => {
  it("reads each account's value as the institution states it", () => {
    const totals = reportedTotals([TFSA, RRSP], [
      { account_id: 'acc-tfsa', balances: { current: 1200.5, iso_currency_code: 'CAD' } },
      { account_id: 'acc-rrsp', balances: { current: null } },
    ]);
    expect(totals).toEqual([{ account: TFSA, value: 1200.5, currency: 'CAD' }]);
  });
});
