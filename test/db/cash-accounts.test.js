/**
 * Cash balances in net worth: real SQL against the disposable CI Postgres.
 * Skipped outside CI unless RUN_DB_SMOKE=1.
 */
const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('cash accounts (Postgres)', () => {
    const db = require('../../src/database/connection');
    const analytics = require('../../src/database/models/analytics');
    const { upsertCashAccounts } = require('../../src/functions/plaid-integration/cash-accounts');
    const userId = 'user_cash_accounts_test';
    const otherUser = 'user_cash_accounts_other';
    let investItem;
    let spendItem;

    async function makeItem(user, plaidItemId, products) {
        const r = await db.query(
            `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, institution_id, access_token, products)
             VALUES ($1, $2, 'Wealthsimple', 'ins_ws', 'enc', $3) RETURNING *`,
            [user, plaidItemId, products]
        );
        return r.rows[0];
    }

    const WS_ACCOUNTS = [
        { account_id: 'ws-tfsa', name: 'TFSA', type: 'investment', subtype: 'tfsa', mask: '1111', balances: { current: 5000, iso_currency_code: 'CAD' } },
        { account_id: 'ws-chq', name: 'Chequing', type: 'depository', subtype: 'checking', mask: '2222', balances: { current: 1503.12, iso_currency_code: 'CAD' } },
        { account_id: 'ws-chq-usd', name: 'Chequing', type: 'depository', subtype: 'checking', mask: '3333', balances: { current: 200, iso_currency_code: 'USD' } },
        { account_id: 'ws-sav', name: 'Savings', type: 'depository', subtype: 'savings', mask: '4444', balances: { current: 8016, iso_currency_code: 'CAD' } },
        { account_id: 'ws-card', name: 'Visa', type: 'credit', subtype: 'credit card', mask: '5555', balances: { current: 900, iso_currency_code: 'CAD' } },
    ];

    beforeAll(async () => {
        for (const u of [userId, otherUser]) {
            await db.query(`DELETE FROM users WHERE user_id = $1`, [u]);
            await db.query(
                `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'T', 'U')`,
                [u, `${u}@example.test`]
            );
        }
        investItem = await makeItem(userId, 'cash-test-invest', null);
    });

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[userId, otherUser]]);
        await db.closePool();
    });

    test('an investments link stores chequing and savings, not investments or cards', async () => {
        const stored = await upsertCashAccounts(db.getPool(), investItem, WS_ACCOUNTS);
        expect(stored).toBe(3);

        const cash = await analytics.getCashAccounts(userId);
        expect(cash.map((r) => [r.account_type, r.currency, Number(r.balance)])).toEqual([
            ['checking', 'CAD', 1503.12],
            ['checking', 'USD', 200],
            ['savings', 'CAD', 8016],
        ]);
    });

    test('a second sync updates balances instead of adding rows', async () => {
        const next = WS_ACCOUNTS.map((a) => (a.account_id === 'ws-sav' ? { ...a, balances: { current: 9000, iso_currency_code: 'CAD' } } : a));
        await upsertCashAccounts(db.getPool(), investItem, next);
        const rows = await db.query(`SELECT count(*)::int AS n FROM bank_accounts WHERE user_id = $1`, [userId]);
        expect(rows.rows[0].n).toBe(3);
        const cash = await analytics.getCashAccounts(userId);
        expect(Number(cash.find((r) => r.account_type === 'savings').balance)).toBe(9000);
    });

    test('an account Plaid stops returning stops counting', async () => {
        await upsertCashAccounts(db.getPool(), investItem, WS_ACCOUNTS.filter((a) => a.account_id !== 'ws-chq-usd'));
        const cash = await analytics.getCashAccounts(userId);
        expect(cash.map((r) => r.currency)).not.toContain('USD');
        await upsertCashAccounts(db.getPool(), investItem, WS_ACCOUNTS); // restore
    });

    test('the same chequing linked through the spending link is counted once', async () => {
        spendItem = await makeItem(userId, 'cash-test-spend', ['transactions']);
        // What the spending sync stores (feature 'spending'), different Plaid account id.
        await db.query(
            `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency,
                current_balance, source, source_metadata, plaid_account_id, is_active, last_synced)
             VALUES ('ba_spend_chq', $1, 'Wealthsimple', 'checking', '2222', 'CAD', 1510, 'plaid',
                     $2::jsonb, 'spend-chq', true, CURRENT_TIMESTAMP - interval '1 day')`,
            [userId, JSON.stringify({ feature: 'spending', plaidItemId: spendItem.id, accountName: 'Chequing' })]
        );
        const cash = await analytics.getCashAccounts(userId);
        const cadChequing = cash.filter((r) => r.account_type === 'checking' && r.currency === 'CAD');
        expect(cadChequing).toHaveLength(1);
        expect(cadChequing[0].id).toBe('ba_spend_chq'); // spending row wins
        expect(cash).toHaveLength(3);
    });

    test('credit cards, inactive rows and other users never count', async () => {
        await db.query(
            `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, currency, current_balance, source,
                source_metadata, plaid_account_id, is_active)
             VALUES ('ba_card', $1, 'RBC', 'credit_card', 'CAD', 700, 'plaid', $2::jsonb, 'card-1', true)`,
            [userId, JSON.stringify({ feature: 'spending', plaidItemId: spendItem.id })]
        );
        const otherItem = await makeItem(otherUser, 'cash-test-other', null);
        await upsertCashAccounts(db.getPool(), otherItem, WS_ACCOUNTS);
        const cash = await analytics.getCashAccounts(userId);
        expect(cash.map((r) => r.id)).not.toContain('ba_card');
        expect(cash).toHaveLength(3);
    });

    test('disconnecting a link (rows deactivated) removes its cash', async () => {
        await db.query(
            `UPDATE bank_accounts SET is_active = false WHERE user_id = $1 AND source_metadata->>'plaidItemId' = $2`,
            [userId, String(investItem.id)]
        );
        const cash = await analytics.getCashAccounts(userId);
        expect(cash.map((r) => r.id)).toEqual(['ba_spend_chq']);
    });
});
