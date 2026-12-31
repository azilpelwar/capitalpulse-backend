/**
 * Pure tests: money moved to or from the user's own investments, card
 * payments a bank line names by a short form, and payments to a card whose
 * statement is not in yet. All banks, brokers, payees and amounts are invented.
 */
import { BUILT_IN_KINDS } from '../../../src/agent/spending/accountKinds';
import { BUILT_IN_HINTS, investingWordsOf, loadOwnMoneyHints, namesOwnInvesting, type OwnMoneyHints } from '../../../src/agent/spending/ownMoney';
import { analyzePairs, nameInitials, type ReconcileRow } from '../../../src/agent/spending/reconcile';
import { statementSpendKind } from '../../../src/agent/spending/statementKind';
import type { SpendingDb } from '../../../src/agent/spending/db';

const HINTS: OwnMoneyHints = {
  investingWords: investingWordsOf(BUILT_IN_KINDS),
  brokerNames: ['Northwind Brokers', 'Tradewell', 'Harbour Bank Direct Brokerage', 'nwb'],
};
const kind = (description: string, direction: 'debit' | 'credit' = 'debit', hints = HINTS) =>
  statementSpendKind('checking', { description, amount: 250, direction }, new Set(), hints);

describe('money moved to own investments', () => {
  it('knows a line by a word for investing', () => {
    expect(namesOwnInvesting('INVESTMENT EX INVESTMENTS')).toBe(true);
    expect(namesOwnInvesting('MISC PAYMENT TFSA')).toBe(true);
    expect(namesOwnInvesting('MUTUAL FUNDS PURCHASE PLAN')).toBe(true);
    expect(namesOwnInvesting('EXAMPLE GROCER 12')).toBe(false);
    // A word inside another word is not the word.
    expect(namesOwnInvesting('RESPONSE CLEANING CO')).toBe(false);
  });

  it('knows a broker by its name, also when the bank cuts it short', () => {
    expect(namesOwnInvesting('MISC PAYMENT TRADEWELL INC', HINTS)).toBe(true);
    expect(namesOwnInvesting('CASH MANAGEMENT NORTHWIND BRO', HINTS)).toBe(true);
    expect(namesOwnInvesting('CASH MANAGEMENT NORTHWIND BROKERS 0042', HINTS)).toBe(true);
    // Too little of the name, a cut in the middle of the text's word, or a short alias.
    expect(namesOwnInvesting('PAYMENT NORTHWIND HYDRO', HINTS)).toBe(false);
    expect(namesOwnInvesting('MORTGAGE HARBOUR BANK', HINTS)).toBe(false);
    expect(namesOwnInvesting('TRADEWIND SUPPLIES', HINTS)).toBe(false);
    expect(namesOwnInvesting('NWB PARKING', HINTS)).toBe(false);
    expect(namesOwnInvesting('MISC PAYMENT TRADEWELL INC', BUILT_IN_HINTS)).toBe(false);
  });

  it('is neither spending nor income on a bank account, in either direction', () => {
    expect(kind('INVESTMENT EX INVESTMENTS')).toBe('other');
    expect(kind('MISC PAYMENT TRADEWELL INC')).toBe('other');
    expect(kind('MISC PAYMENT TFSA', 'credit')).toBe('other');
    expect(kind('CASH MANAGEMENT NORTHWIND BRO', 'credit')).toBe('other');
    // Unknown brokers are ordinary payees until the list has them.
    expect(kind('MISC PAYMENT TRADEWELL INC', 'debit', BUILT_IN_HINTS)).toBe('purchase');
  });

  it('still counts fees, card purchases and money that is earned', () => {
    expect(kind('TRADEWELL ACCOUNT FEE')).toBe('purchase');
    expect(kind('INTERAC PURCHASE - 1234 INVESTMENT BOOKS')).toBe('purchase');
    expect(kind('EXAMPLE PENSION PLAN', 'credit')).toBe('income');
    expect(kind('TRADEWELL DIVIDEND', 'credit')).toBe('income');
    expect(kind('EXAMPLE GROCER 12')).toBe('purchase');
    expect(kind('PAYROLL EXAMPLE CORP', 'credit')).toBe('income');
  });

  it('counts the fee for a wire, not the wire', () => {
    expect(kind('FUNDS TRANSFER FEE TT EXAMPLE PERSON')).toBe('purchase');
    expect(kind('FUNDS TRANSFER CREDIT TT EXAMPLE PERSON', 'credit')).toBe('other');
    expect(kind('ONLINE BANKING TRANSFER - 1234')).toBe('other');
  });

  it('applies to bank accounts only', () => {
    expect(statementSpendKind('credit_card', { description: 'TRADEWELL INC', amount: 20, direction: 'debit' }, new Set(), HINTS)).toBe('purchase');
  });

  it('reads brokers from the institutions list and survives a missing table', async () => {
    const db = { query: async () => ({ rows: [{ name: 'Tradewell', aliases: ['tw direct', 7], group_key: 'brokers' }, { name: 'Harbour Bank', aliases: [], group_key: 'ca-banks' }, { name: null, aliases: null, group_key: 'brokers' }] }) } as unknown as SpendingDb;
    expect((await loadOwnMoneyHints(db, BUILT_IN_KINDS)).brokerNames).toEqual(['Tradewell', 'tw direct']);
    const broken = { query: async () => Promise.reject(new Error('no table')) } as unknown as SpendingDb;
    const hints = await loadOwnMoneyHints(broken, BUILT_IN_KINDS);
    expect(hints.brokerNames).toEqual([]);
    expect(hints.investingWords).toContain('tfsa');
  });
});

const CHQ = { accountId: 'chq', accountType: 'checking', treatment: 'bank' as const, bankName: 'Harbour Bank', last4: '1111' };
const CARD = { accountId: 'card', accountType: 'credit_card', treatment: 'card' as const, bankName: 'AB Example', last4: '2222' };

function row(over: Partial<ReconcileRow> & Pick<ReconcileRow, 'id'>): ReconcileRow {
  return { source: 'statement', date: '2026-03-10', amountCents: 5000, direction: 'debit', currency: 'CAD', last4: null, merchant: '', isDuplicate: false, ...over };
}
const bankDebit = (id: string, date: string, cents: number, description: string, over: Partial<ReconcileRow> = {}) =>
  row({ id, date, amountCents: cents, description, merchant: description, kind: 'purchase', ...CHQ, ...over });
const cardCredit = (id: string, date: string, cents: number, over: Partial<ReconcileRow> = {}) =>
  row({ id, date, amountCents: cents, direction: 'credit', description: 'PRE-AUTHORIZED PAYMENT', merchant: 'PRE-AUTHORIZED PAYMENT', kind: 'payment', ...CARD, ...over });
const cardBuy = (id: string, date: string, over: Partial<ReconcileRow> = {}) =>
  row({ id, date, amountCents: 1999, description: 'SAMPLE CAFE', merchant: 'SAMPLE CAFE', kind: 'purchase', ...CARD, ...over });
const linked = (updates: ReturnType<typeof analyzePairs>['updates'], id: string) => updates.find((u) => u.id === id);

describe('card payments', () => {
  it('builds the short forms of a name', () => {
    expect(nameInitials('AB EXAMPLE')).toEqual(expect.arrayContaining(['ABE']));
    expect(nameInitials('NORTHWIND SAMPLE CARD')).toEqual(expect.arrayContaining(['NSC']));
    // Nothing under three letters, and nothing for a single word.
    expect(nameInitials('AB EXAMPLE')).not.toContain('AE');
    expect(nameInitials('EXAMPLE')).toEqual([]);
  });

  it('links a small payment when the bank line names the card by a short form', () => {
    const { updates, suggestions } = analyzePairs([
      bankDebit('d', '2026-03-12', 4275, 'MISC PAYMENT ABE PAD W/D'),
      cardCredit('c', '2026-03-09', 4275),
    ]);
    expect(linked(updates, 'd')).toEqual({ id: 'd', kind: 'transfer', pairedWith: 'c' });
    expect(linked(updates, 'c')).toEqual({ id: 'c', kind: 'payment', pairedWith: 'd' });
    expect(suggestions).toEqual([]);
  });

  it('learns the wording from a payment it was sure of', () => {
    const rows = [
      // An amount that is unlikely to repeat by chance: linked on amount and dates.
      bankDebit('d1', '2026-02-03', 120417, 'MISC PAYMENT ZED PAD'),
      cardCredit('c1', '2026-01-30', 120417),
      // A small one worded the same way.
      bankDebit('d2', '2026-03-03', 900, 'MISC PAYMENT ZED PAD'),
      cardCredit('c2', '2026-02-28', 900),
      // Other wording, small amount: still a question for the user.
      bankDebit('d3', '2026-04-03', 2000, 'NORTHSIDE HYDRO'),
      cardCredit('c3', '2026-04-01', 2000),
    ];
    const { updates, suggestions } = analyzePairs(rows);
    expect(linked(updates, 'd1')?.pairedWith).toBe('c1');
    expect(linked(updates, 'd2')).toEqual({ id: 'd2', kind: 'transfer', pairedWith: 'c2' });
    expect(linked(updates, 'd3')).toBeUndefined();
    expect(suggestions).toEqual([{ debitId: 'd3', creditId: 'c3', type: 'card_payment' }]);
  });

  it('learns the wording from a payment linked on an earlier import', () => {
    const { updates } = analyzePairs([
      bankDebit('old', '2026-02-03', 4000, 'MISC PAYMENT ZED PAD', { kind: 'transfer', pairedWith: 'oldc' }),
      cardCredit('oldc', '2026-01-30', 4000, { pairedWith: 'old' }),
      bankDebit('d', '2026-03-03', 900, 'MISC PAYMENT ZED PAD'),
      cardCredit('c', '2026-02-28', 900),
    ]);
    expect(linked(updates, 'd')?.pairedWith).toBe('c');
  });

  it('does not count a payment to a card twice while its statement is missing', () => {
    const rows = [
      cardBuy('b1', '2026-02-20'),
      // The card's statement with this payment on it is not imported yet.
      bankDebit('named', '2026-03-12', 64210, 'MISC PAYMENT ABE PAD W/D'),
      // Not a payment to the card: a shop, a person, a purchase by debit card.
      bankDebit('shop', '2026-03-12', 4100, 'EXAMPLE GROCER'),
      bankDebit('person', '2026-03-12', 4100, 'E-TRANSFER SENT ABE EXAMPLE'),
      bankDebit('bought', '2026-03-12', 4100, 'INTERAC PURCHASE - 12 ABE PAYMENT KIOSK'),
    ];
    const { updates } = analyzePairs(rows);
    expect(updates).toEqual([{ id: 'named', kind: 'transfer', pairedWith: null }]);
  });

  it('keeps the payment as the only trace when the card has nothing imported before it', () => {
    const none = analyzePairs([bankDebit('d', '2026-03-12', 64210, 'MISC PAYMENT ABE PAD W/D')]);
    expect(none.updates).toEqual([]);
    const old = analyzePairs([cardBuy('b1', '2025-11-01'), bankDebit('d', '2026-03-12', 64210, 'MISC PAYMENT ABE PAD W/D')]);
    expect(old.updates).toEqual([]);
  });
});
