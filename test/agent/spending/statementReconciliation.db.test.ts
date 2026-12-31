/**
 * Statement import against a disposable Postgres: overlapping files, repeat
 * purchases, refunds, card payments and own-account transfers across several
 * accounts. All banks, merchants and amounts are invented.
 */
import type { Client } from 'pg';
import { handleMerchantCategory } from '../../../src/agent/handlers/spendingMerchantCategory';
import { listLeftOut } from '../../../src/agent/spending/payees';
import { reconcileUser } from '../../../src/agent/spending/reconcile';
import { importStatementRows, reviewStatements, type StatementAccountInput, type StatementRow } from '../../../src/agent/spending/statements';
import { httpEvent } from './httpEvent';
import { asDb, cleanSpendingDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

const describeDb = shouldRunSpendingDb ? describe : describe.skip;
const USER = SPEND_USER.A;

const CARD: StatementAccountInput = { bankName: 'Northwind Bank', accountType: 'credit_card', last4: '1111', currency: 'CAD' };
const CARD_2: StatementAccountInput = { bankName: 'Fabrikam', accountType: 'credit_card', last4: null, currency: 'CAD' };
const CHEQUING: StatementAccountInput = { bankName: 'Northwind Bank', accountType: 'checking', last4: '2222', currency: 'CAD' };
const SAVINGS: StatementAccountInput = { bankName: 'Northwind Bank', accountType: 'savings', last4: '3333', currency: 'CAD' };

const out = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'debit' });
const back = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'credit' });

describeDb('statement reconciliation', () => {
  let c: Client;
  const load = async (account: StatementAccountInput, rows: StatementRow[]) => {
    const r = await importStatementRows(asDb(c), USER, account, rows);
    if (!r) throw new Error('account not found');
    return r;
  };
  /** Net spending: purchases minus refunds, duplicates left out. */
  const spend = async () => {
    const r = await c.query<{ total: string }>(
      `SELECT COALESCE(sum(CASE spend_kind WHEN 'purchase' THEN amount WHEN 'refund' THEN -amount ELSE 0 END), 0)::numeric(12,2)::text AS total
         FROM bank_transactions WHERE user_id = $1 AND is_duplicate = false`,
      [USER],
    );
    return Number(r.rows[0]!.total);
  };
  const review = async (accountId: string) => (await reviewStatements(asDb(c), USER)).get(accountId);
  const income = async () => {
    const r = await c.query<{ total: string }>(
      `SELECT COALESCE(sum(amount), 0)::text AS total FROM bank_transactions WHERE user_id = $1 AND is_duplicate = false AND spend_kind = 'income'`,
      [USER],
    );
    return Number(r.rows[0]!.total);
  };

  beforeAll(async () => {
    c = await openSpendingDb();
  });
  beforeEach(cleanSpendingDb);
  afterAll(closeSpendingDb);

  it('counts a PDF and a CSV of the same days once, though each words the lines differently', async () => {
    await load(CARD, [
      out('2026-03-02', 'EXAMPLE GROCER', 40),
      out('2026-03-05', 'SAMPLE CAFE', 6.5),
      out('2026-03-05', 'SAMPLE CAFE', 6.5),
      back('2026-03-10', 'PAIEMENT', 300),
      out('2026-03-28', 'DEMO BOOKS', 25),
    ]);
    const csv = [
      out('2026-03-02', 'EXAMPLE GROCER #12 TORONTO ON', 40),
      out('2026-03-06', 'SAMPLE CAFE TORONTO', 6.5),
      out('2026-03-06', 'SAMPLE CAFE TORONTO', 6.5),
      back('2026-03-10', 'PAYMENT - THANK YOU', 300),
      out('2026-03-28', 'DEMO BOOKS', 25),
      out('2026-04-02', 'EXAMPLE GROCER #12 TORONTO ON', 40),
    ];
    const r = await load(CARD, csv);
    expect(r).toMatchObject({ imported: 1, skipped: 5 });
    expect(await spend()).toBe(118);
    expect(await load(CARD, csv)).toMatchObject({ imported: 0, skipped: 6 });
    expect(await spend()).toBe(118);
  });

  it('stops counting transfers to a broker on no list once the user links it', async () => {
    const usd = { ...CHEQUING, currency: 'USD' };
    await load(usd, [out('2026-03-02', 'CONTOSO WEALTH ACH', 500), out('2026-03-03', 'EXAMPLE GROCER', 40), back('2026-03-20', 'CONTOSO WEALTH ACH', 80)]);
    expect(await spend()).toBe(540);
    expect(await income()).toBe(80);
    await c.query(
      `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, access_token, products)
       VALUES ($1, 'item-contoso', 'Contoso Wealth', 'x', ARRAY['investments'])`,
      [USER],
    );
    try {
      await reconcileUser(asDb(c), USER, '2026-01-01');
      expect(await spend()).toBe(40);
      expect(await income()).toBe(0);
      expect((await listLeftOut(asDb(c), USER)).map((p) => [p.payee, p.total]).sort()).toEqual([['CONTOSO WEALTH ACH', 500], ['CONTOSO WEALTH ACH', 80]]);
    } finally {
      await c.query(`DELETE FROM plaid_items WHERE plaid_item_id = 'item-contoso'`);
    }
  });

  it('keeps real repeats: in one file, and either side of a month end in two files', async () => {
    await load(CARD, [out('2026-03-15', 'SAMPLE TRANSIT', 3.3), out('2026-03-15', 'SAMPLE TRANSIT', 3.3), out('2026-03-31', 'SAMPLE CAFE', 5)]);
    const r = await load(CARD, [out('2026-04-01', 'SAMPLE CAFE', 5), out('2026-04-20', 'SAMPLE TRANSIT', 3.3)]);
    expect(r).toMatchObject({ imported: 2, skipped: 0 });
    expect(await spend()).toBeCloseTo(19.9);
  });

  it('keeps two different merchants with the same amount on the same day', async () => {
    await load(CARD, [out('2026-03-15', 'SAMPLE CAFE', 5), out('2026-03-20', 'DEMO BOOKS', 9)]);
    await load(CARD, [out('2026-03-15', 'EXAMPLE PARKING', 5), out('2026-03-20', 'DEMO BOOKS', 9)]);
    expect(await spend()).toBe(19);
  });

  it.each([
    ['card file first', true],
    ['bank file first', false],
  ])('pairs card payments across a weekend whatever the bank calls them (%s)', async (_name, cardFirst) => {
    const card = () => load(CARD_2, [out('2026-03-03', 'EXAMPLE GROCER', 210.11), back('2026-03-20', 'PAYMENT', 210.11)]);
    const bank = () => load(CHEQUING, [out('2026-03-23', 'MISC PAYMENT FABRIKAM', 210.11), out('2026-03-24', 'EXAMPLE HYDRO BILL PAYMENT', 80)]);
    if (cardFirst) {
      await card();
      await bank();
    } else {
      await bank();
      // No file for the card yet: its payment is the only trace of that spending.
      expect(await spend()).toBeCloseTo(290.11);
      await card();
    }
    expect(await spend()).toBeCloseTo(290.11);
  });

  it('treats moves between own accounts as neither spending nor income', async () => {
    const chequing = await load(CHEQUING, [
      out('2026-03-06', 'ONLINE BANKING TRANSFER - 4821', 500),
      out('2026-03-06', 'TO RAINY DAY POT', 2.4),
      out('2026-03-06', 'TO RAINY DAY POT', 2.4),
      back('2026-03-13', 'EXAMPLE EMPLOYER PAYROLL', 1000),
    ]);
    const r = await load(SAVINGS, [
      back('2026-03-06', 'WEB TRANSFER TO DEPOSIT ACCOUNT - 4821', 500),
      back('2026-03-06', 'RAINY DAY POT FROM DEPOSIT ACCOUNT', 2.4),
      back('2026-03-06', 'RAINY DAY POT FROM DEPOSIT ACCOUNT', 2.4),
    ]);
    expect(await spend()).toBe(0);
    expect(await income()).toBe(1000);
    expect(await review(r.accountId)).toMatchObject({ paired: 3, unpaired: { count: 0, amount: 0 } });
    expect(await review(chequing.accountId)).toMatchObject({ paired: 3, unpaired: { count: 0, amount: 0 } });
  });

  it('nets full, partial and later refunds, and never pairs them as payments', async () => {
    await load(CARD, [
      out('2026-01-10', 'DEMO TRAVEL', 800),
      out('2026-01-11', 'SAMPLE SHOES', 120),
      back('2026-01-11', 'SAMPLE SHOES', 120),
      out('2026-01-12', 'EXAMPLE TELECOM BILL PAYMENT', 60),
      back('2026-01-20', 'EXAMPLE TELECOM BILL PAYMENT', 15),
    ]);
    const r = await load(CARD, [back('2026-03-02', 'DEMO TRAVEL CANADA', 350)]);
    expect((await review(r.accountId))?.refunds).toEqual({ count: 3, amount: 485 });
    expect(await spend()).toBe(495);
  });

  it('takes a reversed debit hold and a fee rebate off spending instead of adding income', async () => {
    await load(CHEQUING, [
      out('2026-03-01', 'VISA DEBIT PURCHASE - 5501 SAMPLE FUEL', 100),
      back('2026-03-02', 'VISA DEBIT AUTHORIZATION EXPIRED', 100),
      out('2026-03-02', 'CONTACTLESS INTERAC PURCHASE - 5502 SAMPLE FUEL', 61.2),
      out('2026-03-31', 'MONTHLY FEE', 11),
      back('2026-03-31', 'MONTHLY FEE REBATE', 11),
      back('2026-03-31', 'TAX REFUND', 90),
    ]);
    expect(await spend()).toBeCloseTo(61.2);
    expect(await income()).toBe(90);
  });

  it('reports money moved with no other half, and months with no rows', async () => {
    const r = await load(CHEQUING, [out('2026-01-05', 'ONLINE BANKING TRANSFER - 9001', 700), out('2026-04-05', 'SAMPLE CAFE', 5)]);
    expect(await review(r.accountId)).toEqual({
      from: '2026-01-05',
      to: '2026-04-05',
      refunds: { count: 0, amount: 0 },
      paired: 0,
      unpaired: { count: 1, amount: 700 },
      emptyMonths: ['2026-02', '2026-03'],
    });
  });

  const mark = async (merchant: string, direction: 'debit' | 'credit', treatAs: 'count' | 'leave_out', userId: string = USER) => {
    const res = await handleMerchantCategory(
      httpEvent({ method: 'PUT', path: '/spending/merchant-category', userId, body: { merchant, direction, treatAs } }),
      { pool: asDb(c) },
    );
    expect(res.statusCode).toBe(200);
  };

  it('counts e-transfers to other people under one name, and nets the ones that came back', async () => {
    await load(CHEQUING, [
      out('2026-01-02', 'E-TRANSFER SENT EXAMPLE LANDLORD K7Q2ZD', 900),
      out('2026-02-02', 'E-TRANSFER SENT EXAMPLE LANDLORD B4M8XA', 900),
      out('2026-02-05', 'INTERAC E-TRANSFER SENT SAMPLE CLEANER 88A1', 80),
      back('2026-02-07', 'E-TRANSFER CANCELLED SAMPLE CLEANER 88A1', 80),
      out('2026-02-09', 'E-TRANSFER SENT SPEND ALPHA 77B2', 300),
      back('2026-02-10', 'E-TRANSFER RECEIVED SAMPLE FRIEND 66C3', 20),
    ]);
    expect(await spend()).toBe(1800);
    expect(await income()).toBe(0);
    const names = await c.query(`SELECT DISTINCT merchant_name FROM bank_transactions WHERE user_id = $1 AND amount = 900`, [USER]);
    expect(names.rows).toEqual([{ merchant_name: 'E-transfer EXAMPLE LANDLORD' }]);
  });

  it('still pairs an e-transfer to an own account', async () => {
    await load(CHEQUING, [out('2026-02-02', 'E-TRANSFER SENT RAINY DAY 12AB', 250)]);
    expect(await spend()).toBe(250);
    await load(SAVINGS, [back('2026-02-02', 'DEPOSIT', 250)]);
    expect(await spend()).toBe(0);
    expect(await income()).toBe(0);
  });

  it('remembers payees marked as not spending or not income, for later files too, and can undo it', async () => {
    await load(CHEQUING, [
      out('2026-01-02', 'E-TRANSFER SENT SAMPLE BROKER K7Q2ZD', 500),
      back('2026-01-03', 'WIRE FROM OVERSEAS BANK 1234', 4000),
      back('2026-01-15', 'EXAMPLE EMPLOYER PAYROLL', 1000),
    ]);
    await mark('E-transfer SAMPLE BROKER', 'debit', 'leave_out');
    await mark('WIRE FROM OVERSEAS BANK 1234', 'credit', 'leave_out');
    await mark('EXAMPLE EMPLOYER PAYROLL', 'credit', 'leave_out', SPEND_USER.B);
    expect(await spend()).toBe(0);
    expect(await income()).toBe(1000);
    await load(CHEQUING, [out('2026-02-02', 'E-TRANSFER SENT SAMPLE BROKER Z9Z9', 500), back('2026-02-03', 'WIRE FROM OVERSEAS BANK 5678', 100)]);
    expect(await spend()).toBe(0);
    expect(await income()).toBe(1000);
    expect(await listLeftOut(asDb(c), USER)).toEqual([
      { payee: 'WIRE FROM OVERSEAS BANK 5678', direction: 'credit', countAs: 'income', currency: 'CAD', count: 2, total: 4100, lastDate: '2026-02-03' },
      { payee: 'E-transfer SAMPLE BROKER', direction: 'debit', countAs: 'spending', currency: 'CAD', count: 2, total: 1000, lastDate: '2026-02-02' },
    ]);
    await mark('E-transfer SAMPLE BROKER', 'debit', 'count');
    await mark('WIRE FROM OVERSEAS BANK', 'credit', 'count');
    expect(await spend()).toBe(1000);
    expect(await income()).toBe(5100);
  });

  it('uses one account when two files name the same card differently', async () => {
    const a = await load(CARD, [out('2026-03-02', 'EXAMPLE GROCER', 40)]);
    const b = await load({ ...CARD, bankName: 'Northwind' }, [out('2026-03-02', 'EXAMPLE GROCER 12', 40)]);
    expect(b.accountId).toBe(a.accountId);
    expect(await spend()).toBe(40);
  });

  it('brings back spending when the card a payment was matched to is removed', async () => {
    await load(CHEQUING, [out('2026-03-23', 'MISC PAYMENT FABRIKAM', 50)]);
    const card = await load(CARD_2, [out('2026-03-01', 'EXAMPLE GROCER', 50), back('2026-03-20', 'PAYMENT', 50)]);
    await c.query(`DELETE FROM bank_transactions WHERE user_id = $1 AND bank_account_id = $2`, [USER, card.accountId]);
    expect(await spend()).toBe(0);
    await reconcileUser(asDb(c), USER, '2026-03-01');
    expect(await spend()).toBe(50);
  });
});
