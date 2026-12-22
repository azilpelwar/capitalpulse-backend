/**
 * Bank-agnostic extraction, saved mappings and the strict generic read.
 * Synthetic emails only.
 */
import {
  applyTemplate,
  extractCandidates,
  parseGeneric,
  pickFor,
  type ParseTemplate,
} from '../../../src/agent/spending/gmail/generic';

const at = Date.parse('2026-12-01T12:00:00Z');

const AXIS_LABELS = (amount: string, merchant: string, date: string) =>
  `${date} Dear Customer,\nHere's the summary of your Credit Card Transaction:\nTransaction Amount:\nINR ${amount}\nMerchant Name:\n${merchant}\nCredit Card No.\nXX1234\nDate & Time:\n${date}, 12:58:58 IST\nAvailable Limit*:\nINR 100000\nTotal Credit Limit*:\nINR 225000`;

describe('extractCandidates', () => {
  test('finds amounts with context and currency, dates, cards and merchants', () => {
    const c = extractCandidates(AXIS_LABELS('25345.28', 'Example Store', '31-12-2025'), 'INR');
    expect(c.amounts.map((a) => [a.value, a.currency, a.context])).toEqual([
      [25345.28, 'INR', 'transaction transaction amount'],
      [100000, 'INR', 'ist available limit'],
      [225000, 'INR', 'total credit limit'],
    ]);
    expect(c.dates[0]).toMatchObject({ value: '2025-12-31', index: 0 });
    expect(c.cards.map((x) => x.value)).toEqual(['1234']);
    expect(c.merchants.map((m) => [m.value, m.context])).toEqual([['Example Store', 'merchant name']]);
    expect(c.direction).toBeNull();
  });

  test('bare $ uses the bank currency; context folds digits', () => {
    const c = extractCandidates('A purchase of $20.34 was made on card ****9876 on December 2, 2026 at EXAMPLE CAFE.', 'CAD');
    expect(c.amounts[0]).toMatchObject({ value: 20.34, currency: 'CAD', context: 'a purchase of' });
    expect(c.cards[0]!.value).toBe('9876');
    expect(c.dates[0]!.value).toBe('2026-12-02');
    expect(c.merchants[0]!.value).toBe('EXAMPLE CAFE');
    expect(c.direction).toBe('debit');
  });
});

describe('saved mapping', () => {
  test('a mapping made on one email reads the next one in the same layout', () => {
    const first = extractCandidates(AXIS_LABELS('25345.28', 'Example Store', '31-12-2025'), 'INR');
    const template: ParseTemplate = {
      amount: pickFor(first.amounts[0]!),
      date: pickFor(first.dates[0]!),
      card: pickFor(first.cards[0]!),
      merchant: pickFor(first.merchants[0]!),
      direction: 'debit',
      accountType: 'credit_card',
      kind: 'purchase',
    };
    const next = applyTemplate(template, { subject: 'x', text: AXIS_LABELS('149.00', 'Other Shop', '05-01-2026'), receivedAt: at }, 'INR');
    expect(next).toMatchObject({
      accountType: 'credit_card',
      last4: '1234',
      amount: 149,
      currency: 'INR',
      direction: 'debit',
      kind: 'purchase',
      date: '2026-01-05',
      merchant: 'Other Shop',
    });
  });

  test('no amount where the mapping expects it: not read', () => {
    const template: ParseTemplate = {
      amount: { context: 'nothing like this', nth: 0, index: 5 },
      date: null,
      card: null,
      merchant: null,
      direction: 'debit',
      accountType: 'checking',
      kind: 'other',
    };
    expect(applyTemplate(template, { subject: 'x', text: 'INR 5.00 paid', receivedAt: at }, 'INR')).toBeNull();
  });

  test('a transfer mapping keeps no merchant', () => {
    const c = extractCandidates('Sent $50.00 to EXAMPLE PERSON from account ****1111', 'CAD');
    const t: ParseTemplate = {
      amount: pickFor(c.amounts[0]!),
      date: null,
      card: pickFor(c.cards[0]!),
      merchant: null,
      direction: 'debit',
      accountType: 'checking',
      kind: 'transfer',
    };
    expect(applyTemplate(t, { subject: 'x', text: 'Sent $75.00 to EXAMPLE PERSON from account ****1111', receivedAt: at }, 'CAD')).toMatchObject({
      amount: 75,
      kind: 'transfer',
      merchant: null,
      date: '2026-12-01',
      last4: '1111',
    });
  });
});

describe('parseGeneric (strict)', () => {
  test('one clear card purchase is read for any bank', () => {
    const r = parseGeneric(
      {
        subject: 'Card alert',
        text: 'Thank you for using your credit card no. XX1234 for INR 149 at EXAMPLEVIDEO on 21-04-2025 23:17:24 IST. The total credit limit across all your cards is INR 100000 while the available limit is now INR 99851.',
        receivedAt: at,
      },
      'INR',
    );
    expect(r).toMatchObject({
      status: 'parsed',
      parser: 'generic_v1',
      alert: { accountType: 'credit_card', last4: '1234', amount: 149, currency: 'INR', kind: 'purchase', date: '2025-04-21', direction: 'debit' },
    });
  });

  test('bank deposit is income', () => {
    const r = parseGeneric({ subject: 'x', text: 'INR 5,000.00 credited to your account XX9876 on 02-12-2026.', receivedAt: at }, 'INR');
    expect(r).toMatchObject({ status: 'parsed', alert: { accountType: 'savings', kind: 'income', direction: 'credit', amount: 5000 } });
  });

  test('anything ambiguous goes to review', () => {
    const cases = [
      'Your statement is ready. Minimum due INR 500 on card XX1234.', // no direction word, only a due amount
      'INR 100 debited and INR 200 credited on account XX1234.', // both directions
      'INR 100 debited from account XX1234 and INR 300 debited from XX9999.', // two amounts, two accounts
      'INR 100 spent at SHOP.', // no card/account number
    ];
    for (const text of cases) {
      expect(parseGeneric({ subject: 'x', text, receivedAt: at }, 'INR')).toEqual({ status: 'unmatched' });
    }
  });
});

describe('drift and stored templates', () => {
  // Imported here to keep the pure tests above free of DB modules.
  const { findDrift, toTemplate } = jest.requireActual('../../../src/agent/spending/gmail/sync') as typeof import('../../../src/agent/spending/gmail/sync');

  test('a sender that used to parse and now mostly lands in review is flagged', () => {
    const base = { bankId: 'b', sender: 's@example.test', lastParsedAt: null };
    expect(findDrift([{ ...base, parsedBefore: 10, parsedRecent: 0, unmatchedRecent: 3 }])).toHaveLength(1);
    expect(findDrift([{ ...base, parsedBefore: 10, parsedRecent: 5, unmatchedRecent: 3 }])).toHaveLength(0);
    expect(findDrift([{ ...base, parsedBefore: 0, parsedRecent: 0, unmatchedRecent: 9 }])).toHaveLength(0);
    expect(findDrift([{ ...base, parsedBefore: 4, parsedRecent: 0, unmatchedRecent: 1 }])).toHaveLength(0);
  });

  test('stored templates are checked before use', () => {
    const ok = { amount: { context: 'a', nth: 0, index: 0 }, date: null, card: null, merchant: null, direction: 'debit', accountType: 'checking', kind: 'purchase' };
    expect(toTemplate(ok)).toMatchObject({ kind: 'purchase' });
    expect(toTemplate({ ...ok, kind: 'income' })).toBeNull(); // income is never a debit
    expect(toTemplate({ ...ok, amount: null })).toBeNull();
    expect(toTemplate('nope')).toBeNull();
  });
});
