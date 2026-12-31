/**
 * Daily account balances (migration 039): real SQL against the disposable CI
 * Postgres. Skipped outside CI unless RUN_DB_SMOKE=1.
 */
const fs = require('fs');
const path = require('path');

const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('account balance history (Postgres)', () => {
    const db = require('../../src/database/connection');
    const { upsertCashAccounts } = require('../../src/functions/plaid-integration/cash-accounts');
    const userId = 'user_balance_history_test';
    let item;

    const account = (current, id = 'bh-chq') => ({
        account_id: id, name: 'Everyday', type: 'depository', subtype: 'checking', mask: '1234',
        balances: { current, iso_currency_code: 'CAD' },
    });
    const history = async () => (await db.query(
        `SELECT account_ref, balance::float AS balance, currency, account_type, is_active,
                balance_date = (now() AT TIME ZONE 'America/Toronto')::date AS today
           FROM account_balance_history WHERE user_id = $1 ORDER BY account_ref, balance_date`,
        [userId],
    )).rows;
    const addAccount = (id, balance, type = 'credit_card') => db.query(
        `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, currency, current_balance, source)
         VALUES ($1, $2, 'Example Bank', $3, 'INR', $4, 'example')`,
        [id, userId, type, balance],
    );

    beforeEach(async () => {
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        await db.query(`INSERT INTO users (user_id, email) VALUES ($1, 'balance-history@example.test')`, [userId]);
        item = (await db.query(
            `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, institution_id, access_token)
             VALUES ($1, 'balance-history-item', 'Example Bank', 'ins_example', 'enc') RETURNING *`,
            [userId],
        )).rows[0];
    });

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        await db.closePool();
    });

    test('a sync records the balance once per day, last one wins', async () => {
        await upsertCashAccounts(db.getPool(), item, [account(100)]);
        await upsertCashAccounts(db.getPool(), item, [account(250.75)]);
        expect(await history()).toEqual([
            { account_ref: 'bh-chq', balance: 250.75, currency: 'CAD', account_type: 'checking', is_active: true, today: true },
        ]);
    });

    test('earlier days are kept, and an unchanged balance is recorded again', async () => {
        await upsertCashAccounts(db.getPool(), item, [account(100)]);
        await db.query(`UPDATE account_balance_history SET balance_date = balance_date - 1 WHERE user_id = $1`, [userId]);
        await upsertCashAccounts(db.getPool(), item, [account(100)]);
        expect((await history()).map((r) => [r.balance, r.today])).toEqual([[100, false], [100, true]]);
    });

    test('any source and account type is covered; no balance means no row', async () => {
        await addAccount('bh_card', 900);
        await addAccount('bh_statement', null);
        expect((await history()).map((r) => [r.account_ref, r.account_type, r.currency, r.balance]))
            .toEqual([['bh_card', 'credit_card', 'INR', 900]]);
    });

    test('an account that is no longer shared or is removed is marked inactive', async () => {
        await upsertCashAccounts(db.getPool(), item, [account(100)]);
        await upsertCashAccounts(db.getPool(), item, []);
        await addAccount('bh_removed', 5);
        await db.query(`DELETE FROM bank_accounts WHERE id = 'bh_removed'`);
        expect((await history()).map((r) => [r.account_ref, r.is_active])).toEqual([['bh-chq', false], ['bh_removed', false]]);

        // Questrade's sync deletes and re-adds its rows: still active.
        await addAccount('bh_removed', 7);
        expect((await history()).map((r) => [r.account_ref, r.balance, r.is_active])).toContainEqual(['bh_removed', 7, true]);
    });

    test('deleting the user deletes the history', async () => {
        await addAccount('bh_card', 900);
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        expect(await history()).toEqual([]);
    });

    test('a failure to write history does not fail the sync', async () => {
        const client = await db.getPool().connect();
        try {
            await client.query('BEGIN');
            await client.query(`ALTER TABLE account_balance_history ADD CONSTRAINT bh_test_fail CHECK (balance < 0) NOT VALID`);
            await upsertCashAccounts(client, item, [account(42)]);
            const row = await client.query(`SELECT current_balance::float AS b FROM bank_accounts WHERE user_id = $1`, [userId]);
            expect(row.rows).toEqual([{ b: 42 }]);
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
    });

    test('the migration starts with the balances known now, on the day they were read', async () => {
        await addAccount('bh_card', 900);
        // 03:00 UTC is still the evening before in Toronto.
        await db.query(`UPDATE bank_accounts SET last_synced = '2026-03-05 03:00:00' WHERE id = 'bh_card'`);
        await db.query(`DELETE FROM account_balance_history WHERE user_id = $1`, [userId]);
        const sql = fs.readFileSync(path.join(__dirname, '../../src/database/migrations/039_account_balance_history.sql'), 'utf8');
        await db.query(sql);
        await db.query(sql);
        const rows = await db.query(
            `SELECT balance_date::text AS d, balance::float AS b FROM account_balance_history WHERE user_id = $1`, [userId]);
        expect(rows.rows).toEqual([{ d: '2026-03-04', b: 900 }]);
    });
});
