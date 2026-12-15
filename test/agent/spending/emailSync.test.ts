/**
 * Email card alerts -> bank_transactions (DB-backed, synthetic messages).
 */
import { syncCardAlertEmails } from '../../../src/agent/spending/emailSync';
import type { EmailMessage } from '../../../src/agent/spending/emailParsers';
import {
  asDb,
  closeSpendingDb,
  daysAgo,
  openSpendingDb,
  shouldRunSpendingDb,
  SPEND_USER,
} from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('emailSync.test: CI=true but DB gate is off');
}

function rbcPurchase(
  id: string,
  last4: string,
  amount: string,
  date: string,
  merchant = 'EXAMPLE GROCER',
): EmailMessage {
  return {
    id,
    from: 'RBC <alerts@rbc.com>',
    subject: 'You made a purchase.',
    body: [
      `Account: ************${last4}`,
      `Purchase Amount: $${amount}`,
      `Transaction Date: ${date}`,
      `Transaction Description: ${merchant}`,
    ].join('\n'),
  };
}

function mbnaPurchase(id: string, amount: string, date: string): EmailMessage {
  return {
    id,
    from: 'MBNA <noreply@mbna.ca>',
    subject: 'MBNA - Transaction Alert',
    body: `A purchase of $${amount} from EXAMPLE CAFE was made at 8:00 AM UTC on ${date} through your MBNA credit card ending in 0000.`,
  };
}

(shouldRunSpendingDb ? describe : describe.skip)('syncCardAlertEmails (DB)', () => {
  let c: Awaited<ReturnType<typeof openSpendingDb>>;

  beforeEach(async () => {
    c = await openSpendingDb();
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('stores parsed alerts, keeps two cards from one bank apart, and is idempotent', async () => {
    const db = asDb(c);
    const msgs: EmailMessage[] = [
      rbcPurchase('g1', '1111', '12.34', daysAgo(1)),
      rbcPurchase('g2', '0000', '5.00', daysAgo(1), 'EXAMPLE CAFE'),
      mbnaPurchase('g3', '7.25', daysAgo(2)),
      {
        id: 'g4',
        from: 'someone@example.com',
        subject: 'You made a purchase.',
        body: 'Account: ************1111\nPurchase Amount: $1.00',
      },
      { id: 'g5', from: 'alerts@rbc.com', subject: 'Your statement is ready', body: 'hello' },
    ];
    expect(await syncCardAlertEmails(db, SPEND_USER.A, msgs)).toEqual({
      received: 5,
      parsed: 3,
      inserted: 3,
      duplicates: 0,
    });
    expect(await syncCardAlertEmails(db, SPEND_USER.A, msgs)).toMatchObject({ parsed: 3, inserted: 0 });

    const accounts = await c.query(
      `SELECT bank_name, account_number_last4, account_type, currency, source
         FROM bank_accounts WHERE user_id = $1 ORDER BY bank_name, account_number_last4`,
      [SPEND_USER.A],
    );
    expect(accounts.rows).toEqual([
      { bank_name: 'MBNA', account_number_last4: '0000', account_type: 'credit_card', currency: 'CAD', source: 'email' },
      { bank_name: 'RBC', account_number_last4: '0000', account_type: 'credit_card', currency: 'CAD', source: 'email' },
      { bank_name: 'RBC', account_number_last4: '1111', account_type: 'credit_card', currency: 'CAD', source: 'email' },
    ]);

    const rows = await c.query(
      `SELECT external_id, source_email_id, amount::float8 AS amount, spend_kind, category, merchant_name, raw_text
         FROM bank_transactions WHERE user_id = $1 ORDER BY external_id`,
      [SPEND_USER.A],
    );
    expect(rows.rows).toEqual([
      { external_id: 'g1', source_email_id: 'g1', amount: 12.34, spend_kind: 'purchase', category: 'groceries', merchant_name: 'EXAMPLE GROCER', raw_text: null },
      { external_id: 'g2', source_email_id: 'g2', amount: 5, spend_kind: 'purchase', category: 'dining', merchant_name: 'EXAMPLE CAFE', raw_text: null },
      { external_id: 'g3', source_email_id: 'g3', amount: 7.25, spend_kind: 'purchase', category: 'dining', merchant_name: 'EXAMPLE CAFE', raw_text: null },
    ]);
  });

  it('marks an email row duplicate when Plaid already has it (±3 days, same last4/amount)', async () => {
    const db = asDb(c);
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, plaid_account_id)
       VALUES ('ba_spend_plaid_a', $1, 'Example Bank', 'credit_card', '1111', 'CAD', 'plaid', '{"feature":"spending"}', 'acc_x')`,
      [SPEND_USER.A],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, amount, transaction_type, source, external_id, spend_kind)
       VALUES ('bt_spend_plaid_1', 'ba_spend_plaid_a', $1, $2::date, 'EXAMPLE GROCER', 12.34, 'debit', 'plaid', 'p-1', 'purchase')`,
      [SPEND_USER.A, daysAgo(1)],
    );
    const result = await syncCardAlertEmails(db, SPEND_USER.A, [
      rbcPurchase('d1', '1111', '12.34', daysAgo(3)), // matches the Plaid row
      rbcPurchase('d2', '1111', '12.34', daysAgo(3)), // identical second email: no Plaid row left
      rbcPurchase('d3', '1111', '12.34', daysAgo(9)), // too far apart
    ]);
    expect(result).toMatchObject({ inserted: 3, duplicates: 1 });
    const rows = await c.query(
      `SELECT external_id, is_duplicate FROM bank_transactions
        WHERE user_id = $1 AND source = 'email' ORDER BY external_id`,
      [SPEND_USER.A],
    );
    expect(rows.rows.filter((r) => r.is_duplicate)).toHaveLength(1);
    expect(rows.rows.find((r) => r.external_id === 'd3')).toEqual({ external_id: 'd3', is_duplicate: false });
  });

  it('keeps each user separate', async () => {
    const db = asDb(c);
    await syncCardAlertEmails(db, SPEND_USER.B, [rbcPurchase('b1', '1111', '3.00', daysAgo(1))]);
    await syncCardAlertEmails(db, SPEND_USER.A, [rbcPurchase('b1', '1111', '3.00', daysAgo(1))]);
    const counts = await c.query(
      `SELECT user_id, COUNT(*)::int AS n FROM bank_transactions
        WHERE user_id = ANY($1::text[]) GROUP BY user_id ORDER BY user_id`,
      [[SPEND_USER.A, SPEND_USER.B]],
    );
    // The same Gmail id for two users is two rows (unique per user).
    expect(counts.rows).toEqual([
      { user_id: SPEND_USER.A, n: 1 },
      { user_id: SPEND_USER.B, n: 1 },
    ]);
  });
});
