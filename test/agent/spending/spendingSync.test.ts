/**
 * Scheduled spendingSync: Plaid Transactions only.
 */
import { runSpendingSync } from '../../../src/agent/handlers/spendingSync';
import type { PlaidSyncClient } from '../../../src/agent/spending/plaidSync';
import {
  asDb,
  closeSpendingDb,
  insertPlaidItem,
  openSpendingDb,
  shouldRunSpendingDb,
  SPEND_USER,
} from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('spendingSync.test: CI=true but DB gate is off');
}

const emptyPlaid: PlaidSyncClient = {
  transactionsSync: async () => ({
    data: { added: [], modified: [], removed: [], next_cursor: 'n', has_more: false, accounts: [] },
  }),
};

(shouldRunSpendingDb ? describe : describe.skip)('runSpendingSync (DB)', () => {
  let c: Awaited<ReturnType<typeof openSpendingDb>>;

  beforeEach(async () => {
    c = await openSpendingDb();
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('runs Plaid transaction items', async () => {
    await insertPlaidItem(c, SPEND_USER.A, 'item-sched-a');
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const result = await runSpendingSync({ pool: asDb(c), plaid: emptyPlaid });
    logSpy.mockRestore();
    expect(Object.keys(result)).toEqual(['plaid']);
    expect(result.plaid.failedItems).toBe(0);
    const item = await c.query(`SELECT transactions_cursor FROM plaid_items WHERE plaid_item_id = 'item-sched-a'`);
    expect(item.rows[0]).toEqual({ transactions_cursor: 'n' });
  });
});
