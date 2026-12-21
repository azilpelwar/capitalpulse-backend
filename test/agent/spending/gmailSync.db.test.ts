/**
 * Gmail sync against the CI Postgres with a fake Gmail API: parse, store,
 * skip already-seen messages, backfill to done, and dedupe against Plaid
 * and statement rows. Synthetic data only.
 */
import type { GmailApi } from '../../../src/agent/spending/gmail/api';
import type { GmailMessage } from '../../../src/agent/spending/gmail/mime';
import { loadConnection, syncConnection } from '../../../src/agent/spending/gmail/sync';
import { importStatementRows } from '../../../src/agent/spending/statements';
import { loadSpendingSummary } from '../../../src/agent/spending/summary';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('gmailSync.db.test: CI=true but DB gate is off');
}

const RBC_FROM = 'RBC Royal Bank Alerts <rbcroyalbankalerts@alerts.rbc.com>';

function alertHtml(amount: string, date: string, merchant: string): string {
  return `<html><body><p>As requested, we&rsquo;re letting you know that a purchase of $${amount} was made on your RBC Royal Bank credit card account ************1234 on ${date} towards ${merchant}.</p>
<table><tr><td><strong>Account:</strong></td><td>************1234</td></tr>
<tr><td><strong>Purchase Amount:</strong></td><td>$${amount}</td></tr>
<tr><td><strong>Transaction Date:</strong></td><td>${date}</td></tr>
<tr><td><strong>Transaction Description:</strong></td><td>${merchant}</td></tr></table></body></html>`;
}

function message(id: string, subject: string, html: string, internalDate: number): GmailMessage {
  return {
    id,
    internalDate: String(internalDate),
    payload: {
      mimeType: 'text/html',
      headers: [
        { name: 'From', value: RBC_FROM },
        { name: 'Subject', value: subject },
      ],
      body: { data: Buffer.from(html).toString('base64url') },
    },
  };
}

type FakeApi = GmailApi & { gets: string[]; queries: string[] };

function fakeApi(messages: GmailMessage[]): FakeApi {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const ids = messages.map((m) => m.id);
  const api: FakeApi = {
    gets: [],
    queries: [],
    getProfile: async () => ({ emailAddress: 'someone@example.test' }),
    listMessages: async ({ q, pageToken }) => {
      api.queries.push(q);
      // Two pages so the resumable page-token path runs.
      if (!pageToken) return { ids: ids.slice(0, 2), nextPageToken: ids.length > 2 ? 'p2' : null };
      return { ids: ids.slice(2), nextPageToken: null };
    },
    getMessage: async (id) => {
      api.gets.push(id);
      const m = byId.get(id);
      if (!m) throw new Error('unknown id');
      return m;
    },
  };
  return api;
}

(shouldRunSpendingDb ? describe : describe.skip)('gmail sync (Postgres)', () => {
  const NOW = Date.parse('2026-12-20T12:00:00Z');

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('stores parsed alerts, queues unknown ones, skips seen ids, and dedupes against Plaid and statements', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status)
       VALUES ('gc_test_a', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active')`,
      [user],
    );
    // Plaid already has the coffee purchase (posted a day later).
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, plaid_account_id)
       VALUES ('ba_plaid_gm', $1, 'Example Bank', 'credit_card', '1234', 'CAD', 'plaid', '{"feature":"spending"}', 'acc_gm')`,
      [user],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, category_source, source, external_id, spend_kind)
       VALUES ('bt_plaid_gm', 'ba_plaid_gm', $1, '2026-12-17', 'EXAMPLE COFFEE', 'EXAMPLE COFFEE', 14.62, 'debit', 'dining', 'rule', 'plaid', 'ext_gm', 'purchase')`,
      [user],
    );

    const api = fakeApi([
      message('m1', 'You made a purchase.', alertHtml('14.62', 'December 16, 2026', 'EXAMPLE COFFEE CO'), NOW - 3 * 86_400_000),
      message('m2', 'You made a purchase.', alertHtml('40.00', 'December 18, 2026', 'EXAMPLE BOOKS'), NOW - 86_400_000),
      message('m3', 'Something new from your bank', '<p>Unrecognised layout</p>', NOW - 3_600_000),
    ]);
    const fast = { api, now: () => NOW, sleep: async () => {}, minMsPerMessage: 0, deadline: NOW + 600_000 };

    const conn = await loadConnection(db, user);
    expect(conn).not.toBeNull();
    const first = await syncConnection(db, conn!, fast);
    expect(first).toMatchObject({ status: 'ok', fetched: 3, parsed: 2, unmatched: 1, backfill: 'done' });
    expect(api.queries[0]).toMatch(/^from:\(rbcroyalbankalerts@alerts\.rbc\.com\) after:\d+$/);

    const gmailRows = await c.query(
      `SELECT external_id, amount::float AS amount, is_duplicate, duplicate_of FROM bank_transactions
        WHERE user_id = $1 AND source = 'gmail' ORDER BY external_id`,
      [user],
    );
    expect(gmailRows.rows).toEqual([
      { external_id: 'm1', amount: 14.62, is_duplicate: true, duplicate_of: 'bt_plaid_gm' },
      { external_id: 'm2', amount: 40, is_duplicate: false, duplicate_of: null },
    ]);
    const seen = await c.query(`SELECT message_id, status FROM gmail_messages WHERE user_id = $1 ORDER BY message_id`, [user]);
    expect(seen.rows).toEqual([
      { message_id: 'm1', status: 'parsed' },
      { message_id: 'm2', status: 'parsed' },
      { message_id: 'm3', status: 'unmatched' },
    ]);

    // Second run: nothing is fetched again.
    api.gets.length = 0;
    const second = await syncConnection(db, (await loadConnection(db, user))!, fast);
    expect(second.fetched).toBe(0);
    expect(api.gets).toEqual([]);

    // A statement line for the books purchase outranks the Gmail alert; re-import is idempotent.
    const rows = [{ date: '2026-12-18', description: 'EXAMPLE BOOKS', amount: 40, direction: 'debit' as const }];
    const account = { bankName: 'RBC', accountType: 'credit_card' as const, last4: '1234', currency: 'CAD' };
    expect(await importStatementRows(db, user, account, rows)).toMatchObject({ imported: 1, skipped: 0 });
    expect(await importStatementRows(db, user, account, rows)).toMatchObject({ imported: 0, skipped: 1 });
    const m2 = await c.query(`SELECT is_duplicate FROM bank_transactions WHERE user_id = $1 AND external_id = 'm2'`, [user]);
    expect(m2.rows[0]).toEqual({ is_duplicate: true });

    // The month counts each purchase once: 14.62 (Plaid) + 40 (statement).
    const summary = await loadSpendingSummary(db, user, new Date(NOW), 'America/Toronto');
    expect(summary.month.total).toBeCloseTo(54.62, 2);
    expect(summary.month.count).toBe(2);
    expect(summary.recent.map((r) => r.amount).sort()).toEqual([14.62, 40]);
  });
});
