/**
 * Scheduled spendingSync: Plaid always, email only behind its flag.
 */
import { runSpendingSync } from '../../../src/agent/handlers/spendingSync';
import type { GmailLike } from '../../../src/agent/spending/gmailAdapter';
import type { PlaidSyncClient } from '../../../src/agent/spending/plaidSync';
import {
  asDb,
  closeSpendingDb,
  daysAgo,
  insertPlaidItem,
  openSpendingDb,
  shouldRunSpendingDb,
  SPEND_USER,
} from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('spendingSync.test: CI=true but DB gate is off');
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

const emptyPlaid: PlaidSyncClient = {
  transactionsSync: async () => ({
    data: { added: [], modified: [], removed: [], next_cursor: 'n', has_more: false, accounts: [] },
  }),
};

function gmailWith(body: string): GmailLike {
  return {
    users: {
      messages: {
        list: async () => ({ data: { messages: [{ id: 'sync-msg-1' }] } }),
        get: async () => ({
          data: {
            id: 'sync-msg-1',
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'MBNA <noreply@mbna.ca>' },
                { name: 'Subject', value: 'MBNA - Transaction Alert' },
              ],
              body: { data: b64(body) },
            },
          },
        }),
      },
    },
  };
}

(shouldRunSpendingDb ? describe : describe.skip)('runSpendingSync (DB)', () => {
  let c: Awaited<ReturnType<typeof openSpendingDb>>;

  beforeEach(async () => {
    c = await openSpendingDb();
    await c.query(`DELETE FROM gmail_connections WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
  });

  afterAll(async () => {
    await c.query(`DELETE FROM gmail_connections WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await closeSpendingDb();
  });

  it('runs Plaid items and skips email while the flag is off', async () => {
    await insertPlaidItem(c, SPEND_USER.A, 'item-sched-a');
    const gmailFor = jest.fn();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const result = await runSpendingSync({ pool: asDb(c), plaid: emptyPlaid, env: {}, gmailFor });
    logSpy.mockRestore();
    expect(result.email).toEqual({ enabled: false, users: 0, inserted: 0, failedUsers: 0 });
    expect(result.plaid.failedItems).toBe(0);
    expect(gmailFor).not.toHaveBeenCalled();
    const item = await c.query(`SELECT transactions_cursor FROM plaid_items WHERE plaid_item_id = 'item-sched-a'`);
    expect(item.rows[0]).toEqual({ transactions_cursor: 'n' });
  });

  it('with SPENDING_EMAIL_SYNC_ENABLED=true reads alerts for active Gmail connections', async () => {
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, is_active)
       VALUES ('gc_spend_a', $1, 'spend-a@example.test', 'synthetic', 'synthetic', now() + interval '1 hour', true)`,
      [SPEND_USER.A],
    );
    const body = `A purchase of $4.50 from EXAMPLE CAFE was made at 8:00 AM UTC on ${daysAgo(1)} through your MBNA credit card ending in 0000.`;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const result = await runSpendingSync({
      pool: asDb(c),
      plaid: emptyPlaid,
      env: { SPENDING_EMAIL_SYNC_ENABLED: 'true' },
      gmailFor: async () => gmailWith(body),
    });
    logSpy.mockRestore();
    expect(result.email).toMatchObject({ enabled: true, inserted: 1, failedUsers: 0 });
    const rows = await c.query(`SELECT external_id, amount::float8 AS amount FROM bank_transactions WHERE user_id = $1`, [SPEND_USER.A]);
    expect(rows.rows).toEqual([{ external_id: 'sync-msg-1', amount: 4.5 }]);
  });
});
