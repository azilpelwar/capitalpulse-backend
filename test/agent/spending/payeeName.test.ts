/** Names read out of payment references. All banks and payees are invented. */
import { isAutomaticDebit, isGenericPayee, railPayee, withoutBalance } from '../../../src/agent/spending/payeeName';

describe('railPayee', () => {
  it.each([
    ['ACH-DR-BD-EXAMPLE POWER LTD', 'debit', 'EXAMPLE POWER LTD', true],
    ['NEFT Cr-ABCD0000001-NORTHWIND BROKING LTD-DSCNB A/C-SPEND ALPHA-REFX36248620 Available Balance: INR 1,234.42 For real-time', 'credit', 'NORTHWIND BROKING LTD', true],
    ['NBSM/100000001/FABRIKAM BANK', 'debit', 'FABRIKAM BANK', true],
    ['NEFT/MB/ABCMB00000000001/A', 'debit', 'NEFT transfer', false],
    ['IMPS/000000000001', 'credit', 'IMPS received', false],
    ['Ac xfr from gl 00001 to 07', 'debit', 'Ac xfr from gl 00001 to 07', false],
    ['EXAMPLE GROCER #12', 'debit', 'EXAMPLE GROCER #12', true],
  ] as const)('%s', (text, direction, name, named) => {
    expect(railPayee(text, direction)).toEqual({ name, named });
  });

  it('drops the balance sentence of an alert, and nothing else', () => {
    expect(withoutBalance('EXAMPLE CAFE. Available Balance: INR 10.00')).toBe('EXAMPLE CAFE');
    expect(withoutBalance('NEW BALANCE SHOES')).toBe('NEW BALANCE SHOES');
  });

  it('knows a name that could be anybody', () => {
    for (const n of ['NEFT transfer', 'NEFT received', 'E-transfer (no name)', 'ATM DEPOSIT - T000001', '']) expect(isGenericPayee(n)).toBe(true);
    for (const n of ['E-transfer EXAMPLE PERSON', 'EXAMPLE GROCER']) expect(isGenericPayee(n)).toBe(false);
  });

  it('knows an automatic debit to a named biller', () => {
    expect(isAutomaticDebit('ACH-DR-BD-EXAMPLE POWER LTD')).toBe(true);
    expect(isAutomaticDebit('ACH-DR-BD-000001')).toBe(false);
    expect(isAutomaticDebit('ACH TRANSFER - EXAMPLE SAVINGS')).toBe(false);
    expect(isAutomaticDebit('EXAMPLE ACHIEVERS CLUB')).toBe(false);
  });
});
