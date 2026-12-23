/**
 * Accuracy checks and the holdings writes behind them, with real SQL against
 * the disposable CI Postgres. Skipped outside CI unless RUN_DB_SMOKE=1.
 */
const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('accuracy checks (Postgres)', () => {
    const db = require('../../src/database/connection');
    const holdings = require('../../src/database/models/holdings');
    const { getAccuracyChecks } = require('../../src/database/models/accuracy');
    const userId = 'user_accuracy_test';
    const otherUser = 'user_accuracy_other';

    const codes = (result) => result.issues.map((i) => i.code);
    const find = (result, code) => result.issues.find((i) => i.code === code);

    async function insertHolding(row) {
        const h = {
            shares: 1, average_price: 10, current_price: 10, currency: 'CAD', broker_source: 'kite',
            account_type: null, plaid_account_id: null, isin: null, security_id: null, institution_name: null,
            ...row,
        };
        const value = h.current_value !== undefined ? h.current_value : h.shares * h.current_price;
        await db.query(
            `INSERT INTO holdings (user_id, symbol, company_name, shares, average_price, current_price, currency,
                                   broker_source, account_type, plaid_account_id, isin, security_id, institution_name,
                                   total_invested, current_value, pnl)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [h.user_id || userId, h.symbol, h.company_name || null, h.shares, h.average_price, h.current_price, h.currency,
             h.broker_source, h.account_type, h.plaid_account_id, h.isin, h.security_id, h.institution_name,
             h.average_price > 0 ? h.shares * h.average_price : null, value,
             h.average_price > 0 ? value - h.shares * h.average_price : null]
        );
    }

    async function clear() {
        for (const id of [userId, otherUser]) {
            await db.query(`DELETE FROM holdings WHERE user_id = $1`, [id]);
            await db.query(`DELETE FROM bank_accounts WHERE user_id = $1`, [id]);
            await db.query(`DELETE FROM plaid_items WHERE user_id = $1`, [id]);
            await db.query(`DELETE FROM account_reported_totals WHERE user_id = $1`, [id]);
            await db.query(`DELETE FROM india_demat_accounts WHERE user_id = $1`, [id]);
        }
    }

    beforeAll(async () => {
        for (const id of [userId, otherUser]) {
            await db.query(`DELETE FROM users WHERE user_id = $1`, [id]);
            await db.query(
                `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'Test', 'User')`,
                [id, `${id}@example.test`]
            );
        }
        await db.query(
            `INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES
               ('USD', 'CAD', CURRENT_DATE, 1.4, 'accuracy-test'),
               ('USD', 'INR', CURRENT_DATE, 84, 'accuracy-test')
             ON CONFLICT (base, quote, rate_date) DO NOTHING`
        );
    });

    afterEach(clear);

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = ANY($1)`, [[userId, otherUser]]);
        await db.query(`DELETE FROM fx_rates WHERE source = 'accuracy-test'`);
        await db.closePool();
    });

    test('a clean portfolio has nothing to report', async () => {
        await insertHolding({ symbol: 'AAA', shares: 2, current_price: 50 });
        const result = await getAccuracyChecks(userId, 'CAD');
        expect(result).toEqual({ status: 'ok', issues: [], notChecked: [] });
    });

    test('the same security with the same units from two sources is reported as counted twice', async () => {
        await insertHolding({ symbol: 'INFY.NS', isin: 'INE009A01021', shares: 10, current_price: 1500, currency: 'INR', broker_source: 'kite' });
        await insertHolding({ symbol: 'INE009A01021', isin: 'INE009A01021', shares: 10, current_price: 1500, currency: 'INR', broker_source: 'cas' });
        // Different units at two brokers are two real positions.
        await insertHolding({ symbol: 'QQQ', shares: 1, current_price: 600, currency: 'USD', broker_source: 'plaid', institution_name: 'Bank A', account_type: 'tfsa' });
        await insertHolding({ symbol: 'QQQ', shares: 3.727, current_price: 600, currency: 'USD', broker_source: 'questrade' });

        const result = await getAccuracyChecks(userId, 'CAD');
        const twice = find(result, 'counted_twice');
        expect(result.status).toBe('attention');
        expect(twice.count).toBe(1);
        expect(twice.items[0].amount).toBe(15000);
        expect(twice.amount).toBeCloseTo(15000 / 84 * 1.4, 1);
    });

    test('a stored value that is not units x price is reported with the difference', async () => {
        await insertHolding({ symbol: 'MF:1', company_name: 'Some Fund - Direct', shares: 100, current_price: 10, current_value: 2000, currency: 'INR', broker_source: 'cas' });
        const issue = find(await getAccuracyChecks(userId, 'INR'), 'value_mismatch');
        expect(issue.severity).toBe('high');
        expect(issue.amount).toBe(1000);
        expect(issue.items[0]).toEqual({ label: 'Some Fund', source: 'cas', stored: 2000, computed: 1000, currency: 'INR' });
    });

    test('no price, missing rate, short positions and unknown cost are each reported', async () => {
        await insertHolding({ symbol: 'NOPRICE', shares: 5, current_price: 0, current_value: 0 });
        await insertHolding({ symbol: 'GBPCO', shares: 1, current_price: 10, currency: 'GBP' });
        await insertHolding({ symbol: 'SHORT', shares: -3, current_price: 10 });
        await insertHolding({ symbol: 'NOCOST', shares: 1, average_price: 0, current_price: 10 });

        const result = await getAccuracyChecks(userId, 'CAD');
        expect(codes(result)).toEqual(expect.arrayContaining(['no_price', 'missing_rate', 'not_counted', 'cost_unknown']));
        expect(find(result, 'missing_rate').items).toEqual([{ label: 'GBP', amount: 10, currency: 'GBP' }]);
        expect(find(result, 'cost_unknown').detail).toContain('1 of 3 holdings');
        // Most serious first.
        expect(result.issues[0].severity).toBe('high');
        expect(result.issues[result.issues.length - 1].severity).toBe('info');
    });

    test('connections that failed or have not refreshed, and old statements, are reported', async () => {
        await db.query(
            `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, access_token, status, last_sync, products) VALUES
               ($1, 'acc-item-1', 'Fresh Bank', 'x', 'active', now(), NULL),
               ($1, 'acc-item-2', 'Old Bank', 'x', 'active', now() - interval '6 days', NULL),
               ($1, 'acc-item-3', 'Locked Bank', 'x', 'login_required', now() - interval '1 day', NULL),
               ($1, 'acc-item-4', 'Card Bank', 'x', 'active', NULL, ARRAY['transactions'])`,
            [userId]
        );
        await db.query(
            `INSERT INTO india_demat_accounts (user_id, account_key, kind, depository, client_id, covered_by, last_statement_date) VALUES
               ($1, 'k1', 'demat', 'CDSL', '12345671', 'cas', CURRENT_DATE - 80),
               ($1, 'k2', 'demat', 'NSDL', '12345672', 'cas', CURRENT_DATE - 10)`,
            [userId]
        );
        const result = await getAccuracyChecks(userId, 'CAD');
        const behind = find(result, 'connection_behind');
        expect(behind.severity).toBe('high');
        expect(behind.items.map((i) => i.label).sort()).toEqual(['Locked Bank', 'Old Bank']);
        expect(behind.items.find((i) => i.label === 'Locked Bank').detail).toContain('needs a new sign-in');
        expect(find(result, 'statement_behind').items).toEqual([expect.objectContaining({ label: 'CDSL ..71' })]);
    });

    test('accounts with no balance are listed as not in net worth, as information only', async () => {
        await db.query(
            `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, current_balance, source) VALUES
               ('acc-test-1', $1, 'Any Bank', 'credit_card', '1234', 'CAD', NULL, 'gmail'),
               ('acc-test-2', $1, 'Any Bank', 'savings', '9999', 'CAD', 50, 'plaid')`,
            [userId]
        );
        const result = await getAccuracyChecks(userId, 'CAD');
        expect(result.status).toBe('ok');
        expect(find(result, 'no_balance').items).toEqual([{ label: 'Any Bank credit card ..34', currency: 'CAD' }]);
    });

    test("an account whose holdings do not add up to the institution's total is reported", async () => {
        const item = await db.queryOne(
            `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, access_token, status, last_sync)
             VALUES ($1, 'acc-item-9', 'Broker', 'x', 'active', now()) RETURNING id`, [userId]);
        const accounts = await db.queryRows(
            `INSERT INTO plaid_accounts (plaid_item_id, plaid_account_id, account_name, account_type, currency) VALUES
               ($1, 'pa-1', 'TFSA', 'tfsa', 'CAD'), ($1, 'pa-2', 'RRSP', 'rrsp', 'CAD') RETURNING id`, [item.id]);
        const [tfsa, rrsp] = accounts.map((a) => a.id);
        await insertHolding({ symbol: 'USCO', shares: 10, current_price: 100, currency: 'USD', broker_source: 'plaid', plaid_account_id: tfsa });
        await insertHolding({ symbol: 'CACO', shares: 10, current_price: 10, currency: 'CAD', broker_source: 'plaid', plaid_account_id: rrsp });
        await db.query(
            `INSERT INTO account_reported_totals (user_id, source, account_ref, label, currency, reported_value) VALUES
               ($1, 'plaid', $2, 'Broker TFSA', 'CAD', 1400),
               ($1, 'plaid', $3, 'Broker RRSP', 'CAD', 600)`,
            [userId, String(tfsa), String(rrsp)]
        );
        const issue = find(await getAccuracyChecks(userId, 'CAD'), 'account_total');
        // TFSA: 1000 USD = 1400 CAD matches. RRSP: 100 held, 600 reported.
        expect(issue.items).toEqual([{ label: 'Broker RRSP', reported: 600, counted: 100, amount: 500, currency: 'CAD' }]);
    });

    test("never reads another user's rows", async () => {
        await insertHolding({ user_id: otherUser, symbol: 'NOPRICE', shares: 5, current_price: 0, current_value: 0 });
        expect((await getAccuracyChecks(userId, 'CAD')).issues).toEqual([]);
    });

    describe('holdings writes', () => {
        test('a sync that runs twice at once stores each position once', async () => {
            const rows = [
                { symbol: 'INFY.NS', shares: 10, averagePrice: 1400, currentPrice: 1500, currency: 'INR' },
                { symbol: 'TCS.NS', shares: 2, averagePrice: 3000, currentPrice: 3500, currency: 'INR' },
            ];
            await Promise.all([
                holdings.replaceBrokerHoldings(userId, 'kite', rows),
                holdings.replaceBrokerHoldings(userId, 'kite', rows),
            ]);
            const stored = await db.queryRows(`SELECT symbol, shares FROM holdings WHERE user_id = $1 ORDER BY symbol`, [userId]);
            expect(stored.map((r) => [r.symbol, Number(r.shares)])).toEqual([['INFY.NS', 10], ['TCS.NS', 2]]);
        });

        test('a sync replaces what the source held before, and leaves other sources alone', async () => {
            await insertHolding({ symbol: 'SOLD.NS', broker_source: 'kite' });
            await insertHolding({ symbol: 'KEEP', broker_source: 'cas' });
            await holdings.replaceBrokerHoldings(userId, 'kite', [{ symbol: 'NEW.NS', shares: 1, averagePrice: 5, currentPrice: 6, currency: 'INR' }]);
            const stored = await db.queryRows(`SELECT symbol FROM holdings WHERE user_id = $1 ORDER BY symbol`, [userId]);
            expect(stored.map((r) => r.symbol)).toEqual(['KEEP', 'NEW.NS']);
        });

        test('editing units recalculates invested, value and gain', async () => {
            const created = await holdings.createHolding(userId, { symbol: 'EDIT', shares: 10, averagePrice: 100, currentPrice: 200, currency: 'CAD', brokerSource: 'Manual', accountType: 'manual' });
            const updated = await holdings.updateHolding(userId, created.id, { shares: 20 });
            expect(Number(updated.total_invested)).toBe(2000);
            expect(Number(updated.current_value)).toBe(4000);
            expect(Number(updated.pnl)).toBe(2000);
        });

        test('deleting a typed-in holding never removes the same symbol from a connection', async () => {
            await insertHolding({ symbol: 'DUAL', broker_source: 'cas' });
            await insertHolding({ symbol: 'DUAL', broker_source: 'Manual', account_type: 'manual' });
            await holdings.deleteHoldingBySymbol(userId, 'DUAL');
            const stored = await db.queryRows(`SELECT broker_source FROM holdings WHERE user_id = $1`, [userId]);
            expect(stored.map((r) => r.broker_source)).toEqual(['cas']);
            await holdings.deleteHoldingBySymbol(userId, 'DUAL');
            expect((await db.queryRows(`SELECT 1 FROM holdings WHERE user_id = $1`, [userId]))).toHaveLength(1);
        });

        test('a typed-in holding never adds to a row a connection wrote', async () => {
            await insertHolding({ symbol: 'CONN', shares: 10, broker_source: 'kite', account_type: 'demat' });
            const result = await holdings.createHolding(userId, { symbol: 'CONN', shares: 5, averagePrice: 1, currentPrice: 1, currency: 'CAD', brokerSource: 'kite', accountType: 'manual' });
            expect(result).toBeNull();
            const stored = await db.queryOne(`SELECT shares FROM holdings WHERE user_id = $1 AND symbol = 'CONN'`, [userId]);
            expect(Number(stored.shares)).toBe(10);
        });
    });
});
