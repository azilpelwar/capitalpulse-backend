/**
 * Net worth history rebuilt from Plaid investment transactions: real SQL
 * against the disposable CI Postgres. Skipped outside CI unless RUN_DB_SMOKE=1.
 *
 * Fixture (all CAD, one Plaid TFSA):
 *   ZHTEST.TO  held today 10 shares; bought 4 on 2026-03-03 (so 6 before)
 *   ZHSOLD.TO  not held today; sold 5 on 2026-03-04 (so 5 before)
 * Closes: ZHTEST 10 / 11 / 12 / 13 / 14, ZHSOLD 20 every day.
 */
const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('investment transactions + history (Postgres)', () => {
    const db = require('../../src/database/connection');
    const analytics = require('../../src/database/models/analytics');
    const {
        storeInvestmentTransactions,
        syncInvestmentTransactions,
        shareChange,
    } = require('../../src/functions/plaid-integration/investment-transactions');

    const { startPricingIfNeeded, windowName } = require('../../src/functions/plaid-integration/price-new-holdings');
    const userId = 'user_investment_history_test';
    const otherUser = 'user_investment_history_other';
    const DAYS = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'];
    let item;
    let account;
    let heldSec;
    let soldSec;

    const window = { startDate: '2025-03-06', endDate: '2026-03-06' };
    const fetched = () => ({
        transactions: [
            { investment_transaction_id: 'itx-buy', account_id: 'pa-tfsa', security_id: 'sec-held', date: '2026-03-03', type: 'buy', subtype: 'buy', name: 'Buy ZHTEST', quantity: 4, price: 11, amount: 44, fees: 0, iso_currency_code: 'CAD' },
            // Institution sends the sell as a positive quantity: must still reduce shares.
            { investment_transaction_id: 'itx-sell', account_id: 'pa-tfsa', security_id: 'sec-sold', date: '2026-03-04', type: 'sell', subtype: 'sell', name: 'Sell ZHSOLD', quantity: 5, price: 20, amount: -100, fees: 0, iso_currency_code: 'CAD' },
            { investment_transaction_id: 'itx-div', account_id: 'pa-tfsa', security_id: 'sec-held', date: '2026-03-05', type: 'cash', subtype: 'dividend', name: 'Dividend', quantity: 0, price: 0, amount: -3.5, fees: 0, iso_currency_code: 'CAD' },
            { investment_transaction_id: 'itx-other-acct', account_id: 'pa-unknown', security_id: 'sec-held', date: '2026-03-05', type: 'buy', quantity: 1, price: 1, amount: 1, iso_currency_code: 'CAD' },
        ],
        securities: new Map([
            ['sec-held', { security_id: 'sec-held', ticker_symbol: 'ZHTEST', market_identifier_code: 'XTSE', iso_currency_code: 'CAD', name: 'Held ETF' }],
            ['sec-sold', { security_id: 'sec-sold', ticker_symbol: 'ZHSOLD', market_identifier_code: 'XTSE', iso_currency_code: 'CAD', name: 'Sold ETF' }],
        ]),
    });
    const opts = {
        symbolBySecurity: new Map(),
        symbolFor: (security) => `${security.ticker_symbol}.TO`,
    };

    async function security(symbol, closes) {
        const r = await db.query(
            `INSERT INTO securities (market, symbol, currency, name) VALUES ('CA', $1, 'CAD', $1) RETURNING id`,
            [symbol]
        );
        const id = r.rows[0].id;
        for (let i = 0; i < DAYS.length; i++) {
            await db.query(
                `INSERT INTO security_prices (security_id, price_date, close, source) VALUES ($1, $2, $3, 'test')`,
                [id, DAYS[i], closes[i]]
            );
        }
        return id;
    }

    function byDate(rows) {
        return Object.fromEntries(rows.map((r) => [
            (r.date instanceof Date ? r.date.toISOString() : String(r.date)).slice(0, 10),
            { value: Number(r.value), estimated: r.estimated, rebuilt: r.rebuilt },
        ]));
    }

    beforeAll(async () => {
        await db.query(`DELETE FROM securities WHERE market = 'CA' AND symbol IN ('ZHTEST.TO', 'ZHSOLD.TO')`);
        for (const u of [userId, otherUser]) {
            await db.query(`DELETE FROM users WHERE user_id = $1`, [u]);
            await db.query(
                `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'T', 'U')`,
                [u, `${u}@example.test`]
            );
        }
        item = (await db.query(
            `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, institution_id, access_token)
             VALUES ($1, 'hist-item', 'Wealthsimple', 'ins_ws', 'enc') RETURNING *`,
            [userId]
        )).rows[0];
        account = (await db.query(
            `INSERT INTO plaid_accounts (plaid_item_id, plaid_account_id, account_name, account_type, currency)
             VALUES ($1, 'pa-tfsa', 'TFSA', 'tfsa', 'CAD') RETURNING *`,
            [item.id]
        )).rows[0];
        // CAD -> CAD still goes through USD in the history SQL, so it needs a rate.
        await db.query(
            `INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES ('USD', 'CAD', '2026-02-27', 1.25, 'test')
             ON CONFLICT DO NOTHING`
        );
        heldSec = await security('ZHTEST.TO', [10, 11, 12, 13, 14]);
        soldSec = await security('ZHSOLD.TO', [20, 20, 20, 20, 20]);
        await db.query(
            `INSERT INTO holdings (user_id, symbol, company_name, shares, average_price, current_price, currency,
                                   broker_source, plaid_account_id, security_id)
             VALUES ($1, 'ZHTEST.TO', 'Held ETF', 10, 10, 14, 'CAD', 'plaid', $2, $3)`,
            [userId, account.id, heldSec]
        );
    });

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[userId, otherUser]]);
        await db.query(`DELETE FROM securities WHERE id = ANY($1::int[])`, [[heldSec, soldSec]]);
        await db.query(`DELETE FROM fx_rates WHERE source = 'test' AND rate_date = '2026-02-27'`);
        await db.closePool();
    });

    test('shareChange signs buys, sells and cash movements', () => {
        expect(shareChange({ type: 'buy', quantity: -2, security_id: 's' })).toBe(2);
        expect(shareChange({ type: 'sell', quantity: 3, security_id: 's' })).toBe(-3);
        expect(shareChange({ type: 'cash', quantity: 1, security_id: 's' })).toBe(0);
        expect(shareChange({ type: 'transfer', quantity: -1.5, security_id: 's' })).toBe(-1.5);
        expect(shareChange({ type: 'buy', quantity: 2, security_id: null })).toBe(0);
    });

    test('stores transactions, skips unknown accounts, records the earliest date', async () => {
        const result = await storeInvestmentTransactions(db.getPool(), item, [account], fetched(), window, opts);
        expect(result).toMatchObject({ stored: 3, skipped: 1, removed: 0, since: '2026-03-03' });

        const rows = (await db.query(
            `SELECT external_id, symbol, currency, quantity::float AS q FROM investment_transactions
             WHERE user_id = $1 ORDER BY external_id`,
            [userId]
        )).rows;
        expect(rows).toEqual([
            { external_id: 'itx-buy', symbol: 'ZHTEST.TO', currency: 'CAD', q: 4 },
            { external_id: 'itx-div', symbol: 'ZHTEST.TO', currency: 'CAD', q: 0 },
            { external_id: 'itx-sell', symbol: 'ZHSOLD.TO', currency: 'CAD', q: -5 },
        ]);
        const since = (await db.query(`SELECT investment_tx_since::text AS d FROM plaid_items WHERE id = $1`, [item.id])).rows[0].d;
        expect(since).toBe('2026-03-03');
    });

    test('a second import is idempotent and drops transactions Plaid no longer returns', async () => {
        const next = fetched();
        next.transactions = next.transactions.filter((t) => t.investment_transaction_id !== 'itx-div');
        const result = await storeInvestmentTransactions(db.getPool(), item, [account], next, window, opts);
        expect(result.removed).toBe(1);
        const n = (await db.query(`SELECT count(*)::int AS n FROM investment_transactions WHERE user_id = $1`, [userId])).rows[0].n;
        expect(n).toBe(2);
    });

    test('history rebuilds past shares, including a position sold since', async () => {
        // The nightly market-data job links the sold position to its security.
        await db.query(
            `UPDATE investment_transactions SET security_id = $2 WHERE user_id = $1 AND symbol = 'ZHSOLD.TO'`,
            [userId, soldSec]
        );
        const points = byDate(await analytics.getNetWorthHistory(userId, '2026-03-01', 'CAD'));

        // Before the import window (since = 03-03): still rolled back, but flagged estimated.
        expect(points['2026-03-02']).toEqual({ value: 6 * 10 + 5 * 20, estimated: true, rebuilt: false });
        // 03-03: buy settled that day -> 10 held; ZHSOLD still held until 03-04.
        expect(points['2026-03-03']).toEqual({ value: 10 * 11 + 5 * 20, estimated: false, rebuilt: true });
        expect(points['2026-03-04']).toEqual({ value: 10 * 12, estimated: false, rebuilt: true });
        expect(points['2026-03-06'].value).toBe(10 * 14);
    });

    test('a nightly snapshot wins on its day', async () => {
        await db.query(
            `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count)
             VALUES ($1, '2026-03-06', 'CAD', 141, 1)`,
            [userId]
        );
        const points = byDate(await analytics.getNetWorthHistory(userId, '2026-03-01', 'CAD'));
        expect(points['2026-03-06']).toEqual({ value: 141, estimated: false, rebuilt: false });
    });

    test('another user sees none of it', async () => {
        const rows = await analytics.getNetWorthHistory(otherUser, '2026-03-01', 'CAD');
        expect(rows).toEqual([]);
    });

    test('a Plaid failure is logged and never throws', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const plaid = {
            investmentsTransactionsGet: jest.fn(async () => {
                const err = new Error('not ready');
                err.response = { data: { error_code: 'PRODUCT_NOT_READY' } };
                throw err;
            }),
        };
        const result = await syncInvestmentTransactions(plaid, 'token', db.getPool(), item, [account], opts);
        expect(result).toBeNull();
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    test('pages through Plaid results', async () => {
        const all = fetched();
        const pages = [all.transactions.slice(0, 2), all.transactions.slice(2)];
        const plaid = {
            investmentsTransactionsGet: jest.fn(async (req) => ({
                data: {
                    investment_transactions: req.options.offset === 0 ? pages[0] : pages[1],
                    securities: [...all.securities.values()],
                    total_investment_transactions: 4,
                },
            })),
        };
        const result = await syncInvestmentTransactions(plaid, 'token', db.getPool(), item, [account], opts);
        expect(plaid.investmentsTransactionsGet).toHaveBeenCalledTimes(2);
        expect(plaid.investmentsTransactionsGet.mock.calls[1][0].options.offset).toBe(2);
        expect(result.stored).toBe(3);
    });

    describe('starting the market-data job for new holdings', () => {
        const ARN = 'arn:aws:states:us-east-1:111111111111:stateMachine:capitalpulse-nightly-jobs';
        const now = new Date('2026-12-20T23:40:00Z');
        let sfn;

        beforeEach(async () => {
            sfn = { send: jest.fn(async () => ({})) };
            await db.query(`DELETE FROM job_runs WHERE job_name = 'market_data_sync' AND stats->>'test' = 'pricing'`);
        });

        afterAll(async () => {
            await db.query(`DELETE FROM job_runs WHERE stats->>'test' = 'pricing'`);
            await db.query(`DELETE FROM holdings WHERE user_id = $1 AND symbol = 'ZHNEW.TO'`, [userId]);
        });

        test('names one execution per 30-minute window', () => {
            expect(windowName(new Date('2026-12-20T23:40:00Z'))).toBe('on-sync-2026-12-20T2330');
            expect(windowName(new Date('2026-12-20T23:59:59Z'))).toBe('on-sync-2026-12-20T2330');
            expect(windowName(new Date('2026-12-21T00:00:00Z'))).toBe('on-sync-2026-12-21T0000');
        });

        test('starts when a holding has no security yet', async () => {
            await db.query(
                `INSERT INTO holdings (user_id, symbol, shares, average_price, currency, broker_source, plaid_account_id)
                 VALUES ($1, 'ZHNEW.TO', 3, 0, 'CAD', 'plaid', $2)`,
                [userId, account.id]
            );
            const result = await startPricingIfNeeded(db.getPool(), userId, { sfn, stateMachineArn: ARN, now });
            expect(result).toEqual({ started: true, name: 'on-sync-2026-12-20T2330' });
            const cmd = sfn.send.mock.calls[0][0];
            expect(cmd.input).toEqual({ stateMachineArn: ARN, name: 'on-sync-2026-12-20T2330', input: '{}' });
        });

        test('skips when a market-data run started after the holding was added', async () => {
            await db.query(
                `INSERT INTO job_runs (job_name, run_date, started_at, stats)
                 VALUES ('market_data_sync', CURRENT_DATE, now() + interval '1 minute', '{"test":"pricing"}')`
            );
            const result = await startPricingIfNeeded(db.getPool(), userId, { sfn, stateMachineArn: ARN, now });
            expect(result).toEqual({ started: false, reason: 'nothing_new' });
            expect(sfn.send).not.toHaveBeenCalled();
        });

        test('a second start in the same window is skipped quietly', async () => {
            sfn.send.mockRejectedValue(Object.assign(new Error('exists'), { name: 'ExecutionAlreadyExists' }));
            const result = await startPricingIfNeeded(db.getPool(), userId, { sfn, stateMachineArn: ARN, now });
            expect(result).toEqual({ started: false, reason: 'already_started_this_window' });
        });

        test('does nothing when the state machine is not configured', async () => {
            const result = await startPricingIfNeeded(db.getPool(), userId, { sfn, stateMachineArn: '' });
            expect(result.started).toBe(false);
            expect(sfn.send).not.toHaveBeenCalled();
        });
    });
});
