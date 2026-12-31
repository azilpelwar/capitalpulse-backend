/**
 * Review-list work: RBC payment/deposit, Axis and HDFC parsers, ignore
 * phrases, subject grouping, payment/transfer pairing and Money in.
 * Synthetic data only (masked numbers, example names).
 */
import { groupReview } from '../../../src/agent/handlers/gmail';
import {
  classifyIndianReference,
  parseAlert,
  parseDayMonthNameDate,
  subjectKey,
  suggestReviewAction,
} from '../../../src/agent/spending/gmail/parsers';
import { findPairs, namesUser, type ReconcileRow } from '../../../src/agent/spending/reconcile';
import { buildSpendingSummary, type SummaryRow } from '../../../src/agent/spending/summary';

const at = Date.parse('2026-12-01T12:00:00Z');
const rbc = (subject: string, text: string) => parseAlert('rbc_v1', { subject, text, receivedAt: at });
const axis = (subject: string, text: string) => parseAlert('axis_v1', { subject, text, receivedAt: at });
const hdfc = (subject: string, text: string) => parseAlert('hdfc_v1', { subject, text, receivedAt: at });

describe('RBC payment and deposit', () => {
  test('Payment Made is a payment on the card', () => {
    const r = rbc(
      'Payment Made',
      'A payment for $1,234.00 has been made to your credit card ************1111.\nAccount:\n************1111\nPayment Amount:\n$1,234.00\nTransaction Date:\nNovember 29, 2026',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'credit_card',
      last4: '1111',
      amount: 1234,
      direction: 'credit',
      kind: 'payment',
      date: '2026-11-29',
    });
  });

  test('Deposit Notice is money in on the bank account', () => {
    const r = rbc('Deposit Notice', 'A deposit of $75.00 was made to your bank account ********2222 on November 18, 2026.');
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'checking',
      last4: '2222',
      amount: 75,
      direction: 'credit',
      kind: 'income',
      date: '2026-11-18',
    });
  });
});

describe('Axis Bank', () => {
  test('format A: credited, reference after', () => {
    const r = axis(
      'Credit notification from Axis Bank',
      'Dear Customer, INR 25000.00 has been credited to A/c no. XX1234 on 18-12-26 at 07:14:30 IST. Reference no. - IMPS/P2A/600000000001/EXAMPLESEN. Regards',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'savings',
      last4: '1234',
      amount: 25000,
      currency: 'INR',
      direction: 'credit',
      kind: 'income',
      date: '2026-12-18',
      description: 'IMPS/P2A/600000000001/EXAMPLESEN.',
    });
  });

  test('format B: credited with, by NEFT', () => {
    const r = axis(
      'Credit transaction alert for Axis Bank A/c',
      'Dear Customer, your A/c no. XX1234 has been credited with INR 7382.39 on 25-11-2026 at 07:33:27 IST by NEFT/EXMP0000001/EXAMPLE CO. Available balance ...',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({ amount: 7382.39, date: '2026-11-25', kind: 'income', direction: 'credit' });
  });

  test('format C: a card bill paid from the account is a transfer', () => {
    const r = axis(
      'Debit transaction alert for Axis Bank A/c',
      'your A/c no. XX1234 has been debited with INR 869.38 on 06-11-2026 21:40:08 IST by NBSM/100000001/EXAMPLE BANK . Not you? Call us.',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({ amount: 869.38, direction: 'debit', kind: 'transfer', date: '2026-11-06' });
  });

  test('format D: label layout, UPI P2M is a purchase at the merchant', () => {
    const r = axis(
      'INR 152.15 was debited from your A/c no. XX1234.',
      'Amount Debited:\nINR 152.15\nAccount Number:\nXX1234\nDate & Time:\n11-01-26, 20:42:00 IST\nTransaction Info:\nUPI/P2M/500000000001/EXAMPLE FOOD STALL\nIf this transaction was not initiated by you, call us.',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      amount: 152.15,
      direction: 'debit',
      kind: 'purchase',
      merchant: 'EXAMPLE FOOD STALL',
      date: '2026-01-11',
    });
  });

  test('format E: label layout credit (P2A) is income', () => {
    const r = axis(
      'INR 50000.00 was credited to your A/c.',
      'Amount Credited:\nINR 50000.00\nAccount Number:\nXX1234\nDate & Time:\n12-12-26, 10:00:00 IST\nTransaction Info:\nUPI/P2A/200000000001/EXAMPLEPER/BANK/Paym\nPlease call us',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({ amount: 50000, direction: 'credit', kind: 'income', date: '2026-12-12' });
  });

  test('non-transaction mail is ignored by the bank phrases, else sent to review', () => {
    const phrases = ['otp', 'ckyc', 'scheduled maintenance'];
    expect(parseAlert('axis_v1', { subject: 'Action needed: Complete your CKYC details', text: 'x', receivedAt: at }, phrases)).toEqual({
      status: 'ignored',
      parser: 'bank_rule',
    });
    expect(parseAlert('axis_v1', { subject: 'Something new', text: 'x', receivedAt: at }, phrases)).toEqual({ status: 'unmatched' });
  });

  test('reference classification', () => {
    expect(classifyIndianReference('UPI/P2M/1/SHOP', 'debit')).toEqual({ kind: 'purchase', merchant: 'SHOP' });
    expect(classifyIndianReference('UPI/P2A/1/PERSON', 'debit').kind).toBe('other');
    expect(classifyIndianReference('NEFT/ABC/PERSON', 'debit').kind).toBe('other');
    expect(classifyIndianReference('BILLDESK/CREDIT CARD', 'debit').kind).toBe('transfer');
    expect(classifyIndianReference('UPI/P2M/1/SHOP', 'credit').kind).toBe('income');
  });
});

describe('layouts that were missed (Dec 21)', () => {
  test('RBC older purchase layout: amount only in the table, no card number', () => {
    const r = rbc(
      'You made a purchase.',
      'Hello,\nAs requested, we\u2019re letting you know that a purchase of was made on your RBC Royal Bank credit card account on September 02, 2025 towards EXAMPLE BISTRO.\nIf you don\u2019t recognize this transaction, call us.\nAccount:\nPurchase Amount:\n$20.34\nTransaction Date:\nSeptember 02, 2025\nTransaction Description:\nEXAMPLE BISTRO\nThank you!',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'credit_card',
      last4: null,
      amount: 20.34,
      kind: 'purchase',
      date: '2025-09-02',
      merchant: 'EXAMPLE BISTRO',
    });
  });

  test('Axis credit card, label layout', () => {
    const r = axis(
      'INR 25345.28 spent on credit card no. XX1234',
      "31-12-2025 Dear Customer,\nHere's the summary of your Axis Bank Credit Card Transaction:\nTransaction Amount:\nINR 25345.28\nMerchant Name:\nExample Store\nAxis Bank Credit Card No.\nXX1234\nDate & Time:\n31-12-2025, 12:58:58 IST\nAvailable Limit*:\nINR 100000",
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'credit_card',
      last4: '1234',
      amount: 25345.28,
      currency: 'INR',
      direction: 'debit',
      kind: 'purchase',
      merchant: 'Example Store',
      date: '2025-12-31',
    });
  });

  test('Axis credit card, sentence layout', () => {
    const r = axis(
      'Transaction alert on Axis Bank Credit Card no. XX1234',
      '21-04-2025 Dear Customer, Thank you for using your credit card no. XX1234 for INR 149 at EXAMPLEVIDEO on 21-04-2025 23:17:24 IST. The total credit limit across all your cards is INR 100000.',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'credit_card',
      last4: '1234',
      amount: 149,
      kind: 'purchase',
      merchant: 'EXAMPLEVIDEO',
      date: '2025-04-21',
    });
  });

  test('SBI KYC update is not a transaction', () => {
    const r = parseAlert('sbi_v1', {
      subject: 'CBSSBI ALERT',
      text: 'Dear Customer, we have to advise that your KYC details has been updated for account no. XXXXX001234 on 22/04/26. Thank you. Team SBI',
      receivedAt: at,
    });
    expect(r).toEqual({ status: 'ignored', parser: 'sbi_v1' });
  });
});

describe('HDFC Bank', () => {
  test('new deposit layout', () => {
    const r = hdfc(
      '❗ New Deposit Alert: Check your A/c balance now!',
      'You have received a credit in your HDFC Bank account. Details of the transaction: Amount received: INR 50783.30 Account: XX5678 Date: 05-SEP-2026 Reference Details: NEFT Cr-EXMP0000001-EXAMPLE CO If you did not ...',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      last4: '5678',
      amount: 50783.3,
      direction: 'credit',
      kind: 'income',
      date: '2026-09-05',
      description: 'NEFT Cr-EXMP0000001-EXAMPLE CO',
    });
  });

  test('old deposit layout', () => {
    const r = hdfc(
      'Deposit alert',
      'Dear Customer, The amount credited/received is INR 28938.00 in your account XX5678 on 07-APR-2025 on account of NEFT Cr-EXMP0000002-EXAMPLE. Regards',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({ amount: 28938, date: '2025-04-07', kind: 'income' });
  });

  test('month-name dates', () => {
    expect(parseDayMonthNameDate('05-SEP-2026')).toBe('2026-09-05');
    expect(parseDayMonthNameDate('31-FEB-2026')).toBeNull();
  });
});

describe('review grouping', () => {
  test('subject key folds numbers and masked accounts', () => {
    expect(subjectKey('INR 152.15 was debited from your A/c no. XX1234.')).toBe(subjectKey('INR 9.00 was debited from your A/c no. XX9999.'));
    expect(subjectKey('Your query reference no. 12345 has been registered')).toBe('your query reference no. # has been registered');
  });

  test('suggestion', () => {
    expect(suggestReviewAction('Scheduled maintenance intimation')).toBe('ignore');
    expect(suggestReviewAction('Something new from your bank')).toBe('check');
  });

  test('groups by sender + pattern, biggest first, newest subject as sample', () => {
    const groups = groupReview(
      [
        { sender: 'alerts@bank.example', subject: 'Your query reference no. 1 has been registered', bankId: 'axis', receivedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'g2', sender: 'alerts@bank.example', subject: 'Your query reference no. 2 has been registered', bankId: 'axis', receivedAt: '2026-02-01T00:00:00.000Z' },
        { sender: 'alerts@bank.example', subject: 'Something new', bankId: 'axis', receivedAt: '2026-03-01T00:00:00.000Z' },
      ],
      () => 'Axis Bank',
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      count: 2,
      sample: 'Your query reference no. 2 has been registered',
      latestId: 'g2',
      bankName: 'Axis Bank',
      suggestion: 'ignore',
    });
    expect(groups[1]).toMatchObject({ count: 1, suggestion: 'check' });
  });
});

function row(over: Partial<ReconcileRow> & { id: string }): ReconcileRow {
  return {
    source: 'gmail',
    date: '2026-11-29',
    amountCents: 184900,
    direction: 'debit',
    currency: 'CAD',
    last4: null,
    merchant: '',
    isDuplicate: false,
    accountId: 'acc',
    accountType: 'checking',
    kind: 'other',
    description: '',
    pairedWith: null,
    ...over,
  };
}

describe('pairing', () => {
  test('a withdrawal and a same-amount card payment pair; the withdrawal becomes a transfer', () => {
    const out = findPairs([
      row({ id: 'w', last4: '0001', accountId: 'chq' }),
      row({ id: 'p', direction: 'credit', accountType: 'credit_card', kind: 'payment', last4: '1111', accountId: 'card' }),
    ]);
    expect(out).toEqual([
      { id: 'w', kind: 'transfer', pairedWith: 'p' },
      { id: 'p', kind: 'payment', pairedWith: 'w' },
    ]);
  });

  test('a withdrawal and a deposit to another own account are both transfers', () => {
    const out = findPairs([
      row({ id: 'w', amountCents: 7500, last4: '0001', accountId: 'chq' }),
      row({ id: 'd', amountCents: 7500, direction: 'credit', kind: 'income', last4: '0002', accountId: 'sav', date: '2026-11-30' }),
    ]);
    expect(out.map((p) => [p.id, p.kind, p.pairedWith])).toEqual([
      ['w', 'transfer', 'd'],
      ['d', 'transfer', 'w'],
    ]);
  });

  test('no pair: same account, purchase debit, amount or date apart, other currency', () => {
    const d = row({ id: 'd', amountCents: 7500, direction: 'credit', kind: 'income', last4: '0002', accountId: 'sav' });
    expect(findPairs([row({ id: 'w', amountCents: 7500, accountId: 'sav', last4: '0002' }), d])).toEqual([]);
    expect(findPairs([row({ id: 'w', amountCents: 7500, kind: 'purchase' }), d])).toEqual([]);
    expect(findPairs([row({ id: 'w', amountCents: 7501 }), d])).toEqual([]);
    expect(findPairs([row({ id: 'w', amountCents: 7500, date: '2026-11-25' }), d])).toEqual([]);
    expect(findPairs([row({ id: 'w', amountCents: 7500, currency: 'INR' }), d])).toEqual([]);
    expect(findPairs([row({ id: 'w', amountCents: 7500, pairedWith: 'x' }), d])).toEqual([]);
  });

  test('money in that names the user is a transfer on its own', () => {
    const credit = row({ id: 'c', direction: 'credit', kind: 'income', currency: 'INR', description: 'IMPS/P2A/1/EXAMPLESUR' });
    expect(findPairs([credit], { firstName: 'Example', lastName: 'Surname' })).toEqual([{ id: 'c', kind: 'transfer', pairedWith: null }]);
    expect(findPairs([credit], { firstName: 'Other' })).toEqual([]);
    expect(namesUser('NEFT/X/EXAMPLE CO', 'ex')).toBe(false);
  });
});

describe('Money in', () => {
  test('income rows are totalled apart and never reduce spend', () => {
    const base: Omit<SummaryRow, 'id' | 'amount' | 'kind'> = {
      date: '2026-12-10',
      category: 'other',
      merchant: 'X',
      accountId: 'a',
      pending: false,
      source: 'gmail',
      isDuplicate: false,
    };
    const s = buildSpendingSummary(
      [
        { ...base, id: 'p', amount: 50, kind: 'purchase', category: 'dining' },
        { ...base, id: 'i', amount: -1000, kind: 'income', merchant: 'Deposit' },
        { ...base, id: 't', amount: -75, kind: 'transfer' },
        { ...base, id: 'dup', amount: -1000, kind: 'income', isDuplicate: true },
      ],
      [{ id: 'a', institution: 'Bank', last4: '0001', currency: 'CAD', source: 'gmail' }],
      [],
      new Date('2026-12-15T12:00:00Z'),
      'America/Toronto',
    );
    expect(s.month.total).toBe(50);
    expect(s.moneyIn.month).toEqual({ total: 1000, count: 1 });
    expect(s.moneyIn.recent).toEqual([
      { id: 'i', date: '2026-12-10', description: 'Deposit', amount: 1000, currency: 'CAD', accountLabel: 'Bank ••0001', source: 'gmail' },
    ]);
  });
});
