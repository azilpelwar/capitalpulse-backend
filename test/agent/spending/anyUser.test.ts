import { stablePeople } from '../../../src/agent/spending/personTransfer';
/**
 * Rules that must hold for people, banks, brokers and currencies nobody here
 * has seen. Names, merchants and amounts are invented; where a test needs a
 * well-known company name, it is one that is on the public institutions list.
 */
import { extractCandidates, parseGeneric } from '../../../src/agent/spending/gmail/generic';
import { parseNumericDate } from '../../../src/agent/spending/gmail/parsers';
import { BUILT_IN_KINDS } from '../../../src/agent/spending/accountKinds';
import { parseMoney, parseSms } from '../../../src/agent/spending/capture';
import { currencyOf, homeCurrency } from '../../../src/agent/spending/money';
import { isBankName, loadOwnMoneyHints, namesOwnInvesting } from '../../../src/agent/spending/ownMoney';
import { payeeKind, type PayeeRow } from '../../../src/agent/spending/payees';
import { clearlyNamesBank, namesUser } from '../../../src/agent/spending/reconcile';
import type { SpendingDb } from '../../../src/agent/spending/db';

describe('the account holder, by name', () => {
  it('is not found inside an ordinary word or another name', () => {
    expect(namesUser('PAYROLL SALARY NORTHWIND', 'Sal', 'Example')).toBe(false);
    expect(namesUser('ANNUITY NORTHWIND', 'Ann', 'Example')).toBe(false);
    expect(namesUser('E-TRANSFER FROM DANIEL SAMPLE', 'Dan', 'Example')).toBe(false);
    expect(namesUser('E-TRANSFER FROM JOHN SAMPLE', 'John', 'Example')).toBe(false);
    expect(namesUser('STUDENT GRANT', 'Grant', 'Example')).toBe(false);
    expect(namesUser('GRANT PAYMENT', 'Grant', 'Example')).toBe(false);
  });

  it('is found in full, reversed, run together, cut short, or alone in a transfer', () => {
    expect(namesUser('WIRE JOHN EXAMPLE', 'John', 'Example')).toBe(true);
    expect(namesUser('NEFT/EXAMPLE JOHN/0042', 'John', 'Example')).toBe(true);
    expect(namesUser('IMPS/P2A/1/JOHNEXAM', 'John', 'Example')).toBe(true);
    expect(namesUser('E-TRANSFER RECEIVED JOHN K7Q2ZD', 'John', 'Example')).toBe(true);
    expect(namesUser('E-TRANSFER FROM JOSE EXAMPLE', 'José', 'Example')).toBe(true);
    expect(namesUser('UPI/P2A/1/JOHN', 'John', null)).toBe(true);
  });
});

describe('a payment to a card with no statement yet', () => {
  it('needs the line to name the card and nobody else', () => {
    expect(clearlyNamesBank('AMERICAN WATER PAYMENT', 'American Express')).toBe(false);
    expect(clearlyNamesBank('STATE EXAMPLE INSURANCE PAYMENT', 'State Bank')).toBe(false);
    expect(clearlyNamesBank('AMERICAN EXPRESS ACH PMT 1234', 'American Express')).toBe(true);
    expect(clearlyNamesBank('AMERICAN CREDIT CARD PAYMENT', 'American Express')).toBe(true);
    expect(clearlyNamesBank('ONLINE BANKING PAYMENT - 1234 FABRIKAM M/C', 'Fabrikam')).toBe(true);
  });
});

describe('own investments', () => {
  const answers = (own: string[]) =>
    ({
      query: async (sql: string) =>
        /FROM institutions/.test(sql)
          ? {
              rows: [
                { name: 'Northwind Brokers', aliases: ['nwbr', 'wing'], group_key: 'brokers' },
                { name: 'Harbour Bank', aliases: ['harbour'], group_key: 'ca-banks' },
              ],
            }
          : { rows: own.map((name) => ({ name })) },
    }) as unknown as SpendingDb;

  it('knows every listed broker, by its short form too, but not by an ordinary search word', async () => {
    const hints = await loadOwnMoneyHints(answers([]), BUILT_IN_KINDS, 'u');
    expect(namesOwnInvesting('ACH NWBR 0042', hints)).toBe(true);
    expect(namesOwnInvesting('NWBRX SUPPLIES', hints)).toBe(false);
    expect(namesOwnInvesting('WING RESTAURANT', hints)).toBe(false);
  });

  it('knows a broker on no list once the user holds something there, but never their bank', async () => {
    const hints = await loadOwnMoneyHints(answers(['Contoso Wealth - Workplace plans', 'Harbour Bank']), BUILT_IN_KINDS, 'u');
    expect(namesOwnInvesting('CONTOSO WEALTH ACH TRNSFR', hints)).toBe(true);
    expect(namesOwnInvesting('HARBOUR BANK MORTGAGE', hints)).toBe(false);
    expect(namesOwnInvesting('CONTOSO WEALTH ACH TRNSFR', await loadOwnMoneyHints(answers([]), BUILT_IN_KINDS, 'u'))).toBe(false);
  });

  it('a three-letter plan name is also a shop or a person', () => {
    expect(namesOwnInvesting('ISA CAFE')).toBe(false);
    expect(namesOwnInvesting('IRA SAMPLE PLUMBING')).toBe(false);
    expect(namesOwnInvesting('TRANSFER TO ISA 0042')).toBe(true);
    expect(namesOwnInvesting('IRA CONTRIBUTION')).toBe(true);
    expect(namesOwnInvesting('NON-REDEEMABLE GIC PURCHASE')).toBe(true);
  });

  it('applies to alerts and stored rows, and the user still decides', () => {
    const row: PayeeRow = { direction: 'debit', kind: 'purchase', description: 'NWBR', payee: 'NWBR', toSelf: false, isCard: false, ownInvesting: true };
    expect(payeeKind(row, new Map())).toBe('other');
    expect(payeeKind({ ...row, direction: 'credit', kind: 'income' }, new Map())).toBe('other');
    expect(payeeKind(row, new Map([['debit|NWBR', 'count']]))).toBe('purchase');
  });
});

describe('money sent to the account holder', () => {
  const sent: PayeeRow = { direction: 'debit', kind: 'purchase', description: 'E-TRANSFER REQUEST FULFILLED SAM SAMPLE AB12', payee: 'SAM SAMPLE', toSelf: true, isCard: false, fromText: true };

  it('is a move between their own accounts, not spending', () => {
    expect(payeeKind(sent, new Map())).toBe('transfer');
    expect(payeeKind({ ...sent, fromText: false }, new Map())).toBe('transfer');
  });

  it('still counts for another person, for a shop that shares the name, and when the user says so', () => {
    expect(payeeKind({ ...sent, toSelf: false }, new Map())).toBe('purchase');
    expect(payeeKind({ ...sent, description: 'SAM SAMPLE BAKERY', payee: 'SAM SAMPLE BAKERY' }, new Map())).toBe('purchase');
    expect(payeeKind(sent, new Map([['debit|SAM SAMPLE', 'count']]))).toBe('purchase');
  });
});

describe('dates and currencies in alerts', () => {
  it('reads the day and the month the way round that fits when the alert came', () => {
    const april = Date.parse('2026-04-03T15:00:00Z');
    const march = Date.parse('2026-03-04T15:00:00Z');
    expect(parseNumericDate('03/04/2026', april)).toBe('2026-04-03');
    expect(parseNumericDate('03/04/2026', march)).toBe('2026-03-04');
    expect(parseNumericDate('12/17/2026', null)).toBe('2026-12-17');
    expect(parseNumericDate('05/01/2026', Date.parse('2026-12-01T12:00:00Z'))).toBe('2026-01-05');
  });

  it('a US alert is dated by its own order', () => {
    const r = parseGeneric(
      { subject: 'x', text: 'You spent $20.00 at EXAMPLE CAFE on 03/04/2026 with card ending in 1234.', receivedAt: Date.parse('2026-03-04T15:00:00Z') },
      'USD',
    );
    expect(r).toMatchObject({ status: 'parsed', alert: { date: '2026-03-04', currency: 'USD', amount: 20 } });
  });

  it('never takes another dollar, or another currency, for the default one', () => {
    const currencyIn = (text: string) => extractCandidates(text, 'CAD').amounts.map((a) => [a.value, a.currency]);
    expect(currencyIn('spent A$45.10')).toEqual([[45.1, 'AUD']]);
    expect(currencyIn('spent AED 45.10')).toEqual([[45.1, 'AED']]);
    expect(currencyIn('spent £45.10')).toEqual([[45.1, 'GBP']]);
    expect(currencyIn('spent 45.10 SGD')).toEqual([[45.1, 'SGD']]);
    expect(currencyIn('spent $45.10')).toEqual([[45.1, 'CAD']]);
    expect(currencyIn('REF 12345, TRY 5 new flavours')).toEqual([]);
    expect(currencyOf('XQ$')).toBeUndefined();
  });

  it('phone captures too', () => {
    expect(parseMoney('A$12.34')).toEqual({ amount: 12.34, currency: 'AUD' });
    expect(parseMoney('12.34 CHF')).toEqual({ amount: 12.34, currency: 'CHF' });
    expect(parseMoney('Rs.500')).toEqual({ amount: 500, currency: 'INR' });
    expect(parseMoney('$12.34')).toEqual({ amount: 12.34, currency: null });
    const sms = (text: string) => parseSms({ kind: 'sms', text }, 'USD', 'UTC', new Date('2026-03-04T12:00:00Z'));
    expect(sms('AED 25.00 spent at EXAMPLE CAFE on card ending 1234')).toMatchObject({ amount: 25, currency: 'AED', last4: '1234' });
    expect(sms('$25.00 spent at EXAMPLE CAFE on card ending 1234')).toMatchObject({ amount: 25, currency: 'USD' });
  });

  it('assumes the currency the user mostly has', async () => {
    const db = (accounts: string | null, holdings: string | null) =>
      ({
        query: async (sql: string) => {
          const currency = /bank_accounts/.test(sql) ? accounts : holdings;
          return { rows: currency ? [{ currency }] : [] };
        },
      }) as unknown as SpendingDb;
    expect(await homeCurrency(db('USD', 'INR'), 'u')).toBe('USD');
    expect(await homeCurrency(db(null, 'INR'), 'u')).toBe('INR');
    expect(await homeCurrency(db(null, null), 'u')).toBe('CAD');
  });
});

describe('stablePeople', () => {
  it('knows a reference code made of letters only by the codes on the same person\'s other lines', () => {
    const lines = ['E-TRANSFER SENT EXAMPLE PERSON K7Q2ZD', 'E-TRANSFER SENT EXAMPLE PERSON QWZXPL', 'E-TRANSFER SENT SAMPLE MARTIN'];
    const name = stablePeople(lines);
    expect(lines.map(name)).toEqual(['E-transfer EXAMPLE PERSON', 'E-transfer EXAMPLE PERSON', 'E-transfer SAMPLE MARTIN']);
  });

  it.each([
    ['NEFT/N123/EXAMPLE PERSON', 'EXAMPLE PERSON', false, 'purchase'],
    ['IMPS-12345-EXAMPLE PERSON-NWBK', 'EXAMPLE PERSON', false, 'purchase'],
    ['RTGS DR EXAMPLE PERSON', 'RTGS DR EXAMPLE PERSON', false, 'purchase'],
    ['WIRE TRANSFER TO EXAMPLE PERSON', 'WIRE TRANSFER TO EXAMPLE PERSON', false, 'purchase'],
    ['NEFT DR EXAMPLE STORES', 'NEFT DR EXAMPLE STORES', false, 'purchase'],
    ['NEFT/N123/NWBK', 'NWBK', true, 'other'],
    ['WIRE TRANSFER NORTHWIND BANK', 'WIRE TRANSFER NORTHWIND BANK', true, 'other'],
    ['WIRE TRANSFER 000222', 'WIRE TRANSFER 000222', false, 'other'],
  ])('money sent over a bank rail is spending when the line names who got it: %s', (description, payee, toBank, kind) => {
    const hints = { investingWords: [], brokerNames: [], bankNames: ['Northwind', 'NWBK'] };
    expect(isBankName(payee, hints)).toBe(toBank);
    const row = { direction: 'debit' as const, description, payee, toBank, toSelf: false, isCard: false, fromText: true };
    for (const was of ['purchase', 'other'] as const) expect(payeeKind({ ...row, kind: was }, new Map())).toBe(kind);
    expect(payeeKind({ ...row, toSelf: true, kind: 'purchase' }, new Map())).toBe('transfer');
  });
});
