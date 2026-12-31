/**
 * Account kinds: the words that name a kind, how each kind is counted, and
 * the statement-date maths behind "missing periods". No DB.
 */
import { BUILT_IN_KINDS, isOwedAccount, kindFromText, suggestKindFromRows, treatmentOf, type AccountKind } from '../../../src/agent/spending/accountKinds';
import { findGaps, groupKey, quietDaysOf } from '../../../src/agent/spending/imports';
import { statementSpendKind } from '../../../src/agent/spending/statementKind';
import { checkBalances, legacyPdfStatement, parseModelStatement, statementToolSchema, type StatementRow } from '../../../src/agent/spending/statements';

const out = (description: string, amount = 10, date = '2026-03-02'): StatementRow => ({ date, description, amount, direction: 'debit' });
const back = (description: string, amount = 10, date = '2026-03-02'): StatementRow => ({ date, description, amount, direction: 'credit' });

describe('kindFromText', () => {
  it.each([
    ['Visa Infinite', 'credit_card'],
    ['Chequing', 'checking'],
    ['High Interest Savings Account', 'savings'],
    ['Home Equity Line of Credit', 'line_of_credit'],
    ['Credit Line', 'line_of_credit'],
    ['Tax-Free Savings Account (TFSA)', 'investment'],
    ['Registered Retirement Savings Plan', 'investment'],
    ['Self-Directed Brokerage', 'investment'],
    ['Mortgage', 'mortgage'],
  ])('%s -> %s', (text, kind) => {
    expect(kindFromText(text)).toBe(kind);
  });

  it('does not decide when the text names nothing, or two kinds equally', () => {
    expect(kindFromText('Account 1234')).toBeNull();
    expect(kindFromText('')).toBeNull();
    expect(kindFromText(null)).toBeNull();
    const kinds: AccountKind[] = [
      { kind: 'a', label: 'A', treatment: 'bank', keywords: ['gold'], sortOrder: 1 },
      { kind: 'b', label: 'B', treatment: 'card', keywords: ['plus'], sortOrder: 2 },
    ];
    expect(kindFromText('Gold Plus', kinds)).toBeNull();
  });

  it('matches whole words only', () => {
    expect(kindFromText('Responsible Spending Account')).toBeNull();
  });

  it('a kind added as a row works with no code change', () => {
    const kinds: AccountKind[] = [...BUILT_IN_KINDS, { kind: 'store_card', label: 'Store card', treatment: 'card', keywords: ['fuel card'], sortOrder: 35 }];
    expect(kindFromText('Example Fuel Card', kinds)).toBe('store_card');
    expect(treatmentOf('store_card', kinds)).toBe('card');
    expect(statementSpendKind(treatmentOf('store_card', kinds), out('SAMPLE CAFE'), new Set<string>())).toBe('purchase');
    const schema = JSON.stringify(statementToolSchema(kinds));
    expect(schema).toContain('store_card');
  });
});

describe('treatments', () => {
  it('a kind nobody knows counts nothing rather than counting wrongly', () => {
    expect(treatmentOf('something_new', BUILT_IN_KINDS)).toBe('loan');
    expect(statementSpendKind('something_new', out('SAMPLE CAFE'), new Set<string>())).toBe('other');
  });

  it('cards and lines of credit are money owed; bank accounts are not', () => {
    expect(isOwedAccount('credit_card')).toBe(true);
    expect(isOwedAccount('line_of_credit')).toBe(true);
    expect(isOwedAccount('checking')).toBe(false);
    expect(isOwedAccount('savings')).toBe(false);
  });

  it('line of credit: interest and things paid from it are spending; moves and repayments are not', () => {
    const kind = (row: StatementRow) => statementSpendKind('line_of_credit', row, new Set<string>());
    expect(kind(out('INTEREST CHARGE'))).toBe('purchase');
    expect(kind(out('ANNUAL FEE'))).toBe('purchase');
    expect(kind(out('EXAMPLE HARDWARE STORE'))).toBe('purchase');
    expect(kind(out('TRANSFER TO CHEQUING'))).toBe('other');
    expect(kind(out('CASH ADVANCE'))).toBe('other');
    expect(kind(back('PAYMENT RECEIVED'))).toBe('payment');
    expect(kind(back('TRANSFER FROM CHEQUING'))).toBe('payment');
  });

  it('loan and investment statements add nothing to spending or income', () => {
    for (const k of ['mortgage', 'loan', 'bnpl', 'investment', 'not_statement']) {
      expect(statementSpendKind(k, out('ANYTHING'), new Set<string>())).toBe('other');
      expect(statementSpendKind(k, back('ANYTHING'), new Set<string>())).toBe('other');
    }
  });

  it('card and bank rows are counted as before', () => {
    expect(statementSpendKind('credit_card', out('SAMPLE CAFE'), new Set<string>())).toBe('purchase');
    expect(statementSpendKind('credit_card', back('PAYMENT - THANK YOU'), new Set<string>())).toBe('payment');
    expect(statementSpendKind('checking', back('PAYROLL EXAMPLE CORP'), new Set<string>())).toBe('income');
    expect(statementSpendKind('checking', out('EXAMPLE GROCER'), new Set<string>())).toBe('purchase');
  });
});

describe('suggestKindFromRows', () => {
  it('suggests a line of credit for interest plus money moves and little else', () => {
    expect(suggestKindFromRows([out('INTEREST CHARGE', 40), out('TRANSFER TO CHEQUING', 2000), out('TRANSFER TO SAVINGS', 300), back('PAYMENT RECEIVED', 500)])).toBe('line_of_credit');
  });
  it('suggests nothing for ordinary purchases', () => {
    expect(suggestKindFromRows([out('SAMPLE CAFE'), out('EXAMPLE GROCER'), out('DEMO BOOKS'), out('INTEREST CHARGE')])).toBeNull();
    expect(suggestKindFromRows([])).toBeNull();
  });
});

describe('findGaps', () => {
  const p = (from: string, to: string, printed = true) => ({ from, to, printed });

  it('back-to-back cycles that start on the 20th have no gap', () => {
    expect(findGaps([p('2026-01-20', '2026-02-19'), p('2026-02-20', '2026-03-19'), p('2026-03-20', '2026-04-19')])).toEqual([]);
  });
  it('a missing cycle is reported by its dates, in any upload order', () => {
    expect(findGaps([p('2026-04-20', '2026-05-19'), p('2026-01-20', '2026-02-19'), p('2026-02-20', '2026-03-19')])).toEqual([
      { from: '2026-03-20', to: '2026-04-19' },
    ]);
  });
  it('overlapping and nested files are fine', () => {
    expect(findGaps([p('2026-01-01', '2026-03-31'), p('2026-02-01', '2026-02-28'), p('2026-03-15', '2026-04-30')])).toEqual([]);
  });
  it('a weekend between printed periods is not a gap', () => {
    expect(findGaps([p('2026-01-01', '2026-01-30'), p('2026-02-02', '2026-02-27')])).toEqual([]);
  });
  it('periods taken from the first and last row allow for a quiet account', () => {
    const rows = [p('2026-01-03', '2026-01-27', false), p('2026-02-05', '2026-02-26', false)];
    expect(findGaps(rows)).toEqual([]);
    expect(findGaps([p('2026-01-03', '2026-01-27', false), p('2026-03-05', '2026-03-26', false)])).toEqual([{ from: '2026-01-28', to: '2026-03-04' }]);
    // An account used about once a month is not flagged for a five-week pause.
    expect(findGaps([p('2026-01-03', '2026-01-27', false), p('2026-03-05', '2026-03-26', false)], 60)).toEqual([]);
  });
  it('two files with an ordinary quiet stretch between them are not a gap', () => {
    expect(findGaps([p('2026-01-03', '2026-01-27', false), p('2026-02-08', '2026-02-26', false)], 3)).toEqual([]);
  });
  it('quietDaysOf is three times the usual spacing', () => {
    expect(quietDaysOf(['2026-01-01', '2026-01-08', '2026-01-15', '2026-01-22', '2026-01-29'])).toBe(21);
    expect(quietDaysOf(['2026-01-01', '2026-01-02'])).toBe(0);
  });
});

describe('groupKey', () => {
  it('groups files of one account by its last four digits and currency', () => {
    const a = groupKey({ id: '1', bankName: 'Northwind Bank', kind: 'credit_card', last4: '1111', currency: 'CAD' });
    const b = groupKey({ id: '2', bankName: 'NORTHWIND', kind: null, last4: '1111', currency: 'CAD' });
    expect(a).toBe(b);
    expect(groupKey({ id: '3', bankName: 'Northwind Bank', kind: 'credit_card', last4: '1111', currency: 'USD' })).not.toBe(a);
  });
  it('without digits or a bank name, every file stands alone', () => {
    expect(groupKey({ id: '1', bankName: null, kind: null, last4: null, currency: 'CAD' })).not.toBe(
      groupKey({ id: '2', bankName: null, kind: null, last4: null, currency: 'CAD' }),
    );
  });
});

describe('parseModelStatement', () => {
  const rows = [
    { date: '2026-03-02', description: 'SAMPLE CAFE', amount: 12, direction: 'debit' },
    { date: '2026-03-11', description: 'PAYMENT - THANK YOU', amount: 300, direction: 'credit' },
  ];

  it('reads every account of a statement that holds several', () => {
    const s = parseModelStatement({
      documentType: 'statement',
      accounts: [
        { bankName: 'Northwind Bank', accountKind: 'checking', kindStated: true, last4: '2222', currency: 'cad', periodStart: '2026-03-01', periodEnd: '2026-03-31', transactions: rows },
        { bankName: 'Northwind Bank', accountKind: 'line_of_credit', kindStated: false, last4: '3333', currency: 'CAD', transactions: rows },
      ],
    });
    expect(s?.notStatement).toBe(false);
    expect(s?.accounts).toHaveLength(2);
    expect(s?.accounts[0]).toMatchObject({ accountType: 'checking', kindStated: true, last4: '2222', currency: 'CAD', periodFrom: '2026-03-01', periodTo: '2026-03-31' });
    expect(s?.accounts[1]).toMatchObject({ accountType: 'line_of_credit', kindStated: false, periodFrom: null });
  });

  it('a kind the model made up is dropped, so the user is asked', () => {
    const s = parseModelStatement({ accounts: [{ accountKind: 'magic_account', kindStated: true, transactions: rows }] });
    expect(s?.accounts[0]).toMatchObject({ accountType: null, kindStated: false });
  });

  it('a payslip or bill is not a statement', () => {
    expect(parseModelStatement({ documentType: 'not_statement' })).toEqual({ notStatement: true, accounts: [] });
  });

  it('nothing usable is null', () => {
    expect(parseModelStatement(null)).toBeNull();
    expect(parseModelStatement({ accounts: [] })).toBeNull();
    expect(parseModelStatement('text')).toBeNull();
  });

  it('the old single-account answer is still produced for the first screen', () => {
    const s = parseModelStatement({ accounts: [{ bankName: 'Northwind Bank', accountKind: 'line_of_credit', last4: '3333', currency: 'CAD', transactions: rows }] })!;
    expect(legacyPdfStatement(s)).toMatchObject({ bankName: 'Northwind Bank', accountType: null, last4: '3333', rows: expect.any(Array) });
  });
});

describe('checkBalances', () => {
  const rows = [out('SAMPLE CAFE', 100), back('PAYMENT', 40)];
  it('a card or line of credit balance grows with debits', () => {
    expect(checkBalances(rows, 'credit_card', 500, 560).status).toBe('match');
    expect(checkBalances(rows, 'line_of_credit', 500, 560).status).toBe('match');
    expect(checkBalances(rows, 'credit_card', 500, 600).status).toBe('mismatch');
  });
  it('a bank balance shrinks with debits', () => {
    expect(checkBalances(rows, 'checking', 500, 440).status).toBe('match');
  });
  it('is unknown without both balances', () => {
    expect(checkBalances(rows, 'checking', null, 440).status).toBe('unknown');
  });
});
