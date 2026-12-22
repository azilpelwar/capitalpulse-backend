/**
 * Matching for banks, languages and habits nobody planned for, and the user's
 * answers that correct it. Disposable Postgres; everything here is invented.
 */
import type { Client } from 'pg';
import { handleMerchantCategory } from '../../../src/agent/handlers/spendingMerchantCategory';
import { handleStatements } from '../../../src/agent/handlers/spendingStatements';
import type { Match } from '../../../src/agent/spending/matches';
import { importStatementRows, type StatementAccountInput, type StatementRow } from '../../../src/agent/spending/statements';
import { httpEvent } from './httpEvent';
import { asDb, cleanSpendingDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

const describeDb = shouldRunSpendingDb ? describe : describe.skip;
const USER = SPEND_USER.A;

const CARD: StatementAccountInput = { bankName: 'Banco Ejemplo', accountType: 'credit_card', last4: '1111', currency: 'EUR' };
const CHECKING: StatementAccountInput = { bankName: 'Northwind Bank', accountType: 'checking', last4: '2222', currency: 'EUR' };
const SAVINGS: StatementAccountInput = { bankName: 'Fabrikam', accountType: 'savings', last4: '3333', currency: 'EUR' };

const out = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'debit' });
const back = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'credit' });

describeDb('matches the user can see and correct', () => {
  let c: Client;
  const load = async (account: StatementAccountInput, rows: StatementRow[]) => {
    const r = await importStatementRows(asDb(c), USER, account, rows);
    if (!r) throw new Error('account not found');
    return r;
  };
  const kinds = async () => {
    const r = await c.query<{ description: string; spend_kind: string }>(
      `SELECT description, spend_kind FROM bank_transactions WHERE user_id = $1 AND is_duplicate = false ORDER BY transaction_date, id`,
      [USER],
    );
    return Object.fromEntries(r.rows.map((x) => [x.description, x.spend_kind]));
  };
  const matches = async (user: string = USER) => {
    const res = await handleStatements(httpEvent({ method: 'GET', path: '/spending/matches', userId: user }), { db: asDb(c) });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as { suggested: Match[]; matched: Match[] };
  };
  const decide = async (m: Match, decision: string, user: string = USER) =>
    (
      await handleStatements(
        httpEvent({ method: 'PUT', path: '/spending/matches', userId: user, body: { a: m.a.id, b: m.b?.id ?? null, decision } }),
        { db: asDb(c) },
      )
    ).statusCode;
  const mark = async (body: Record<string, string>) =>
    (await handleMerchantCategory(httpEvent({ method: 'PUT', path: '/spending/merchant-category', userId: USER, body }), { pool: asDb(c) })).statusCode;

  beforeAll(async () => {
    c = await openSpendingDb();
  });
  beforeEach(cleanSpendingDb);
  afterAll(closeSpendingDb);

  it('links payments and moves in any language when the amount is distinctive', async () => {
    await load(CHECKING, [out('2026-03-02', 'PAGO TARJETA', 812.37), out('2026-03-09', 'UEBERWEISUNG SPARKONTO', 1234.5)]);
    await load(CARD, [back('2026-03-04', 'SU PAGO GRACIAS', 812.37)]);
    await load(SAVINGS, [back('2026-03-10', 'GUTSCHRIFT', 1234.5)]);
    expect(await kinds()).toEqual({
      'PAGO TARJETA': 'transfer',
      'SU PAGO GRACIAS': 'payment',
      'UEBERWEISUNG SPARKONTO': 'transfer',
      GUTSCHRIFT: 'transfer',
    });
    const { suggested, matched } = await matches();
    expect(suggested).toEqual([]);
    expect(matched.map((m) => m.type).sort()).toEqual(['card_payment', 'transfer']);
  });

  it('asks about a round amount instead of guessing, then learns from the answer', async () => {
    await load(CHECKING, [out('2026-03-02', 'PAGO TARJETA', 100)]);
    await load(CARD, [back('2026-03-03', 'SU PAGO GRACIAS', 100)]);
    expect(await kinds()).toMatchObject({ 'PAGO TARJETA': 'purchase' });
    const { suggested, matched } = await matches();
    expect(matched).toEqual([]);
    expect(suggested).toHaveLength(1);
    expect(suggested[0]).toMatchObject({ type: 'card_payment', amount: 100, currency: 'EUR' });
    expect(await decide(suggested[0]!, 'same')).toBe(200);
    expect(await kinds()).toEqual({ 'PAGO TARJETA': 'transfer', 'SU PAGO GRACIAS': 'payment' });

    await load(CHECKING, [out('2026-04-02', 'PAGO TARJETA', 200)]);
    await load(CARD, [back('2026-04-03', 'SU PAGO GRACIAS', 200)]);
    const after = await matches();
    expect(after.suggested).toEqual([]);
    expect(after.matched).toHaveLength(2);
  });

  it('does not take a bill to someone else for a card payment, and stops asking once told', async () => {
    await load(CHECKING, [out('2026-03-10', 'BILL PAYMENT EXAMPLE HYDRO', 100)]);
    await load(CARD, [back('2026-03-12', 'PAYMENT RECEIVED', 100)]);
    expect(await kinds()).toMatchObject({ 'BILL PAYMENT EXAMPLE HYDRO': 'purchase' });
    const { suggested } = await matches();
    expect(await decide(suggested[0]!, 'separate')).toBe(200);
    expect(await matches()).toEqual({ suggested: [], matched: [] });
  });

  it('undoes an automatic link and keeps it undone after another import', async () => {
    await load(CHECKING, [out('2026-03-02', 'EXAMPLE GARAGE', 812.37)]);
    await load(SAVINGS, [back('2026-03-02', 'EXAMPLE CLIENT', 812.37)]);
    const { matched } = await matches();
    expect(await decide(matched[0]!, 'separate')).toBe(200);
    expect(await kinds()).toEqual({ 'EXAMPLE GARAGE': 'purchase', 'EXAMPLE CLIENT': 'income' });
    await load(SAVINGS, [back('2026-03-02', 'EXAMPLE CLIENT', 812.37), back('2026-03-05', 'INTEREST', 1)]);
    expect(await kinds()).toMatchObject({ 'EXAMPLE GARAGE': 'purchase', 'EXAMPLE CLIENT': 'income' });
  });

  it('keeps the copy an overlapping file brings, so a real repeat can be restored', async () => {
    const first = [out('2026-03-01', 'A SHOP', 1), out('2026-03-05', 'SAMPLE TRANSIT FARE', 3), out('2026-03-31', 'Z SHOP', 2)];
    await load(CARD, first);
    const second = [first[0]!, out('2026-03-07', 'SAMPLE TRANSIT FARE', 3), first[2]!];
    expect(await load(CARD, second)).toMatchObject({ imported: 0, skipped: 3 });
    const { matched } = await matches();
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ type: 'duplicate', amount: 3 });
    expect(await decide(matched[0]!, 'separate')).toBe(200);
    const counted = async () =>
      (await c.query(`SELECT 1 FROM bank_transactions WHERE user_id = $1 AND is_duplicate = false`, [USER])).rows.length;
    expect(await counted()).toBe(4);
    await load(CARD, second);
    await load(CARD, first);
    expect(await counted()).toBe(4);
  });

  it('matches names in any alphabet across two files', async () => {
    await load(CARD, [out('2026-03-05', '東京カフェ', 3), out('2026-03-06', 'CAFÉ ÉTOILE', 8)]);
    expect(await load(CARD, [out('2026-03-05', '東京カフェ 渋谷', 3), out('2026-03-06', 'CAFE ETOILE LYON', 8)])).toMatchObject({ imported: 0, skipped: 2 });
  });

  it('lets the user stop counting payments to people, and mark refunds and card payments no rule can read', async () => {
    await load(CHECKING, [out('2026-03-02', 'E-TRANSFER SENT SAMPLE PERSON', 40), back('2026-03-09', 'DEVOLUCION TIENDA', 12)]);
    await load(CARD, [back('2026-03-20', 'SU PAGO GRACIAS', 55)]);
    expect(await kinds()).toEqual({ 'E-TRANSFER SENT SAMPLE PERSON': 'purchase', 'DEVOLUCION TIENDA': 'income', 'SU PAGO GRACIAS': 'refund' });
    expect(await mark({ merchant: '*', direction: 'debit', treatAs: 'leave_out' })).toBe(200);
    expect(await mark({ merchant: 'DEVOLUCION TIENDA', direction: 'credit', treatAs: 'refund' })).toBe(200);
    expect(await mark({ merchant: 'SU PAGO GRACIAS', direction: 'credit', treatAs: 'leave_out' })).toBe(200);
    expect(await kinds()).toEqual({ 'E-TRANSFER SENT SAMPLE PERSON': 'other', 'DEVOLUCION TIENDA': 'refund', 'SU PAGO GRACIAS': 'payment' });
    expect(await mark({ merchant: '*', direction: 'debit', treatAs: 'count' })).toBe(200);
    expect(await kinds()).toMatchObject({ 'E-TRANSFER SENT SAMPLE PERSON': 'purchase' });
  });

  it('reads returned payments and balance transfers as neither spending nor income', async () => {
    await load(CARD, [out('2026-03-02', 'RETURNED PAYMENT', 70), out('2026-03-03', 'BALANCE TRANSFER', 500), out('2026-03-03', 'BALANCE TRANSFER FEE', 5)]);
    await load(CHECKING, [back('2026-03-07', 'ACH RETURN SAMPLE GYM', 30)]);
    expect(await kinds()).toEqual({ 'RETURNED PAYMENT': 'other', 'BALANCE TRANSFER': 'other', 'BALANCE TRANSFER FEE': 'purchase', 'ACH RETURN SAMPLE GYM': 'refund' });
  });

  it("never shows or changes another user's matches", async () => {
    await load(CHECKING, [out('2026-03-02', 'EXAMPLE GARAGE', 812.37)]);
    await load(SAVINGS, [back('2026-03-02', 'EXAMPLE CLIENT', 812.37)]);
    const { matched } = await matches();
    expect(await matches(SPEND_USER.B)).toEqual({ suggested: [], matched: [] });
    expect(await decide(matched[0]!, 'separate', SPEND_USER.B)).toBe(404);
    expect(await decide(matched[0]!, 'maybe')).toBe(400);
    expect((await matches()).matched).toHaveLength(1);
  });
});
