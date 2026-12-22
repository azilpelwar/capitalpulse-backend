/**
 * Redesign review fixes against the disposable CI Postgres (schema.sql +
 * migrations): GET /portfolio row fields (priceKey, securityKey, accountType,
 * displaySymbol, name, unknown cost), GET /portfolio/sparklines, the analytics
 * counts and cost-known totals, and migration 023's backfill.
 * Invented users, symbols, ISINs and amounts only.
 */
const fs = require('fs');
const path = require('path');

const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('redesign review fixes (Postgres)', () => {
    const db = require('../../src/database/connection');
    const holdingsModel = require('../../src/database/models/holdings');
    const analytics = require('../../src/database/models/analytics');
    const portfolioApi = require('../../src/functions/portfolio-api/index');
    const analyticsApi = require('../../src/functions/analytics-api/index');
    const { transformHoldingToAPI } = portfolioApi._internals;

    const userId = 'user_review_fixes_a';
    const otherId = 'user_review_fixes_b';
    const fxDate = '2001-02-03';
    const FUND_ISIN = 'INF0REVIEW11';
    const FUND_ISIN_2 = 'INF0REVIEW29';
    const SHARE_ISIN = 'INE0REVIEW18';
    let secPriced;
    let secUnpriced;
    let plaidAccountId;

    const event = (method, extra = {}, user = userId) => ({
        httpMethod: method,
        path: '/portfolio',
        resource: '/portfolio',
        pathParameters: null,
        queryStringParameters: null,
        requestContext: { authorizer: { userId: user } },
        ...extra,
    });

    async function cleanup() {
        await db.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[userId, otherId]]);
        await db.query(`DELETE FROM securities WHERE symbol IN ('RVWPRICED', 'RVWNOPX')`);
        await db.query(`DELETE FROM mf_schemes WHERE isin = ANY($1::text[])`, [[FUND_ISIN, FUND_ISIN_2]]);
        await db.query(`DELETE FROM mf_nav_history WHERE isin = ANY($1::text[])`, [[FUND_ISIN, FUND_ISIN_2]]);
        await db.query(`DELETE FROM fx_rates WHERE rate_date = $1 AND source = 'test'`, [fxDate]);
    }

    beforeAll(async () => {
        await cleanup();
        for (const id of [userId, otherId]) {
            await db.query(
                `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'Review', 'User')`,
                [id, `${id}@example.test`]
            );
        }
        await db.query(
            `INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES ('USD', 'INR', $1, 80, 'test')
             ON CONFLICT (base, quote, rate_date) DO NOTHING`,
            [fxDate]
        );
        const sec = await db.queryRows(
            `INSERT INTO securities (market, symbol, exchange, isin, currency, name) VALUES
               ('US', 'RVWPRICED', 'NYSE', NULL, 'USD', 'Review Priced Corp'),
               ('US', 'RVWNOPX', 'NYSE', NULL, 'USD', 'Review Unpriced Corp')
             RETURNING id, symbol`
        );
        secPriced = sec.find(r => r.symbol === 'RVWPRICED').id;
        secUnpriced = sec.find(r => r.symbol === 'RVWNOPX').id;
        // Closes on the last 3 days, and one far outside any window.
        await db.query(
            `INSERT INTO security_prices (security_id, price_date, close, source) VALUES
               ($1, CURRENT_DATE - 2, 10.5, 'test'),
               ($1, CURRENT_DATE - 1, 11, 'test'),
               ($1, CURRENT_DATE, 11.25, 'test'),
               ($1, CURRENT_DATE - 200, 4, 'test')`,
            [secPriced]
        );
        await db.query(
            `INSERT INTO mf_schemes (isin, amfi_code, name, amc) VALUES
               ($1, '990011', 'Example Flexi Cap Fund - Direct Plan - Growth', 'Example Mutual Fund')`,
            [FUND_ISIN]
        );
        const item = await db.queryOne(
            `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, access_token)
             VALUES ($1, 'item_review_fixes', 'Example Brokerage', 'x') RETURNING id`,
            [userId]
        );
        const acct = await db.queryOne(
            `INSERT INTO plaid_accounts (plaid_item_id, plaid_account_id, account_name, account_type, currency)
             VALUES ($1, 'acct_review_fixes', 'Registered 1111', 'TFSA', 'USD') RETURNING id`,
            [item.id]
        );
        plaidAccountId = acct.id;

        await db.query(
            `INSERT INTO holdings
               (user_id, symbol, company_name, shares, average_price, current_price, currency, broker_source,
                plaid_account_id, account_name, institution_name, isin, product, security_id,
                total_invested, current_value, pnl, account_type)
             VALUES
               -- the same security in a Plaid account and typed in by hand
               ($1, 'RVWPRICED', 'Review Priced Corp', 10, 8, 11.25, 'USD', 'plaid', $2, 'Registered 1111', 'Example Brokerage', NULL, NULL, $3, 80, 112.5, 32.5, NULL),
               ($1, 'RVWPRICED', 'Review Priced Corp', 2, 10, 11.25, 'USD', 'manual', NULL, NULL, NULL, NULL, NULL, $3, 20, 22.5, 2.5, 'manual'),
               -- linked to a security that has no closes
               ($1, 'RVWNOPX', 'Review Unpriced Corp', 1, 5, 5, 'USD', 'questrade', NULL, 'Questrade Margin', 'Questrade', NULL, NULL, $4, 5, 5, 0, 'margin'),
               -- statement share: no cost in the statement
               ($1, 'RVWSHARE.NS', 'Review Share Ltd', 4, 0, 250, 'INR', 'cas', NULL, 'Example Broker', 'CAS (CDSL)', $5, 'EQ', NULL, NULL, 1000, NULL, 'demat'),
               -- statement fund with a cost, no name on the row
               ($1, 'MF:990011', NULL, 100, 12, 16, 'INR', 'cas', NULL, 'Mutual fund folios', 'CAS (mutual funds)', $6, 'MF', NULL, 1200, 1600, 400, 'mutual_fund_folio'),
               -- a holding nothing says the account type of
               ($1, 'RVWOTHER', 'Review Other Inc', 1, 3, 4, 'USD', 'some_import', NULL, NULL, NULL, NULL, NULL, NULL, 3, 4, 1, NULL),
               -- closed position: never listed or counted
               ($1, 'RVWCLOSED', 'Review Closed Inc', 0, 3, 4, 'USD', 'manual_closed', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, NULL)`,
            [userId, plaidAccountId, secPriced, secUnpriced, SHARE_ISIN, FUND_ISIN]
        );
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, currency, broker_source,
                                   security_id, total_invested, current_value, pnl, account_type)
             VALUES ($1, 'RVWPRICED', 1, 9, 11.25, 'USD', 'manual', $2, 9, 11.25, 2.25, 'manual')`,
            [otherId, secPriced]
        );
    });

    afterAll(async () => {
        await cleanup();
        await db.closePool();
    });

    async function portfolioRows() {
        const res = await portfolioApi.handler(event('GET', { queryStringParameters: { summary: 'true' } }));
        expect(res.statusCode).toBe(200);
        return JSON.parse(res.body).data;
    }

    test('GET /portfolio rows: account type, display symbol, name, unknown cost and keys', async () => {
        const { holdings, summary } = await portfolioRows();
        const bySymbolSource = new Map(holdings.map(h => [`${h.symbol}|${h.broker}`, h]));

        const plaid = bySymbolSource.get('RVWPRICED|plaid');
        const typed = bySymbolSource.get('RVWPRICED|manual');
        const broker = bySymbolSource.get('RVWNOPX|questrade');
        const share = bySymbolSource.get('RVWSHARE.NS|cas');
        const fund = bySymbolSource.get('MF:990011|cas');
        const other = bySymbolSource.get('RVWOTHER|some_import');

        // Account type: lower snake keys, null when unknown, 'manual' for hand entry only.
        expect(plaid.accountType).toBe('tfsa');
        expect(typed.accountType).toBe('manual');
        expect(broker.accountType).toBe('margin');
        expect(share.accountType).toBe('demat');
        expect(fund.accountType).toBe('mutual_fund_folio');
        expect(other.accountType).toBeNull();
        expect(holdings.map(h => h.accountType)).not.toContain('Manual');

        // One key per security, shared across accounts; a fund without a security is keyed by its ISIN.
        expect(plaid.priceKey).toBe(`sec_${secPriced}`);
        expect(typed.priceKey).toBe(plaid.priceKey);
        expect(typed.securityKey).toBe(plaid.securityKey);
        expect(broker.priceKey).toBe(`sec_${secUnpriced}`);
        expect(share.priceKey).toBeNull();
        expect(fund.priceKey).toBe(`mf_${FUND_ISIN}`);
        expect(share.securityKey).toBe(`isin_${SHARE_ISIN}`);
        expect(other.securityKey).toBe('sym_RVWOTHER');

        // Funds: a readable headline and the scheme name from AMFI's list.
        expect(fund.symbol).toBe('MF:990011');
        expect(fund.symbolIsSynthetic).toBe(true);
        expect(fund.name).toBe('Example Flexi Cap Fund - Direct Plan - Growth');
        expect(fund.companyName).toBe(fund.name);
        expect(fund.displaySymbol).toBe('Example Flexi Cap Fund');
        expect(plaid.displaySymbol).toBe('RVWPRICED');
        expect(plaid.symbolIsSynthetic).toBe(false);
        expect(share.displaySymbol).toBe('RVWSHARE.NS');

        // Unknown cost is null, never a gain of zero.
        expect(share).toMatchObject({ costKnown: false, averagePurchasePrice: null, totalInvested: null, pnl: null, pnlPercent: null, currentValue: 1000 });
        expect(fund).toMatchObject({ costKnown: true, averagePurchasePrice: 12, totalInvested: 1200, pnl: 400, pnlPercent: 33.33 });
        // A known cost equal to the price is a real zero.
        expect(broker).toMatchObject({ costKnown: true, pnl: 0, pnlPercent: 0 });

        // Counts add up: rows = positions; the security held twice counts once.
        expect(holdings).toHaveLength(6);
        expect(summary).toMatchObject({ totalHoldings: 6, positionsCount: 6, securitiesCount: 5, costUnknownCount: 1 });
        // INR: only the fund's cost is known, so the share is in the value but not in invested or gain.
        expect(summary.currencies.INR).toMatchObject({
            totalValue: 2600, totalInvested: 1200, unrealizedGainLoss: 400, costKnownValue: 1600, costUnknownCount: 1,
        });
        expect(summary.currencies.INR.gainLossPercentage).toBeCloseTo(33.33, 2);
    });

    test('a fund with no name anywhere still gets a readable headline; a folio name is used when AMFI has none', async () => {
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, currency, broker_source, isin, product, current_value)
             VALUES ($1, 'MF:990029', 5, 0, 10, 'INR', 'cas', $2, 'MF', 50)`,
            [userId, FUND_ISIN_2]
        );
        try {
            let row = transformHoldingToAPI((await holdingsModel.getUserHoldings(userId)).find(h => h.symbol === 'MF:990029'));
            expect(row).toMatchObject({ name: null, displaySymbol: '990029', symbolIsSynthetic: true });

            await db.query(
                `INSERT INTO mf_folios (user_id, folio, isin, scheme, units, as_of)
                 VALUES ($1, '77/1', $2, 'XY12Z - Example Small Cap Fund - Regular Growth', 5, CURRENT_DATE)`,
                [userId, FUND_ISIN_2]
            );
            row = transformHoldingToAPI((await holdingsModel.getUserHoldings(userId)).find(h => h.symbol === 'MF:990029'));
            expect(row.name).toBe('Example Small Cap Fund - Regular Growth');
            expect(row.displaySymbol).toBe('Example Small Cap Fund');
        } finally {
            await db.query(`DELETE FROM holdings WHERE user_id = $1 AND symbol = 'MF:990029'`, [userId]);
            await db.query(`DELETE FROM mf_folios WHERE user_id = $1`, [userId]);
        }
    });

    test('GET /portfolio/sparklines: one query, one series per security, keyed by priceKey', async () => {
        const spy = jest.spyOn(db, 'queryRows');
        let res;
        try {
            res = await portfolioApi.handler(event('GET', {
                path: '/portfolio/sparklines', resource: '/portfolio/sparklines',
            }));
            // userExists is not needed and no per-holding query is made.
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        expect(Object.keys(body).sort()).toEqual(['days', 'interval', 'series', 'unavailable']);
        expect(body.days).toBe(30);
        expect(body.interval).toBe('day');

        const key = `sec_${secPriced}`;
        expect(Object.keys(body.series)).toEqual([key]);
        expect(body.series[key].currency).toBe('USD');
        expect(body.series[key].points.map(p => p.close)).toEqual([10.5, 11, 11.25]);
        for (const p of body.series[key].points) {
            expect(p.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
        const dates = body.series[key].points.map(p => p.date);
        expect([...dates].sort()).toEqual(dates);
        // The fund has no NAV history yet: a key with a reason, not a line.
        expect(body.unavailable).toEqual({ [`sec_${secUnpriced}`]: 'no_prices', [`mf_${FUND_ISIN}`]: 'no_prices' });

        // Every row with a priceKey has a series or a reason.
        const { holdings } = await portfolioRows();
        for (const h of holdings.filter(r => r.priceKey)) {
            expect(body.series[h.priceKey] || body.unavailable[h.priceKey]).toBeTruthy();
        }
    });

    test('sparklines: days is 7 to 731, the route also answers on the {symbol} resource, and it is per user', async () => {
        const call = (days, user = userId) => portfolioApi.handler(event('GET', {
            path: '/dev/portfolio/sparklines', resource: '/portfolio/{symbol}', pathParameters: { symbol: 'sparklines' },
            queryStringParameters: days === undefined ? null : { days },
        }, user));

        for (const bad of ['6', '732', '1000', '0', '-5', '30.5', 'abc', '1e2']) {
            expect((await call(bad)).statusCode).toBe(400);
        }
        const week = JSON.parse((await call('7')).body);
        expect(week.days).toBe(7);
        expect(week.series[`sec_${secPriced}`].points).toHaveLength(3);
        const ninety = JSON.parse((await call('90')).body);
        expect(ninety.days).toBe(90);
        expect(ninety.interval).toBe('day');

        // A year: the last close of each calendar week, back to the oldest stored close in the window.
        const year = JSON.parse((await call('365')).body);
        expect(year.days).toBe(365);
        expect(year.interval).toBe('week');
        const mondayOf = (iso) => {
            const d = new Date(`${iso}T00:00:00Z`);
            d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
            return d.toISOString().slice(0, 10);
        };
        const lastOfWeek = new Map();
        for (const p of ninety.series[`sec_${secPriced}`].points) lastOfWeek.set(mondayOf(p.date), p);
        const yearPoints = year.series[`sec_${secPriced}`].points;
        expect(yearPoints[0].close).toBe(4);
        expect(yearPoints.slice(1)).toEqual([...lastOfWeek.values()]);
        expect(new Set(yearPoints.map(p => mondayOf(p.date))).size).toBe(yearPoints.length);
        expect(yearPoints[yearPoints.length - 1].close).toBe(11.25);
        expect(JSON.parse((await call('731')).body).interval).toBe('week');

        // Another user holds only the priced security: no trace of this user's other keys.
        const other = JSON.parse((await call(undefined, otherId)).body);
        expect(Object.keys(other.series)).toEqual([`sec_${secPriced}`]);
        expect(other.unavailable).toEqual({});

        // No user id: 401, nothing read.
        const anon = await portfolioApi.handler({ ...event('GET', { path: '/portfolio/sparklines', resource: '/portfolio/sparklines' }), requestContext: {} });
        expect(anon.statusCode).toBe(401);
    });

    test('sparklines: a statement fund gets its line from the NAVs the daily job recorded, through the same priceKey', async () => {
        const { applyNavs } = require('../../src/agent/cas/nav');
        const day = (n) => {
            const d = new Date();
            d.setUTCDate(d.getUTCDate() - n);
            return d.toISOString().slice(0, 10);
        };
        const nav = (value, date) => new Map([[FUND_ISIN, { amfiCode: '990011', isin: FUND_ISIN, nav: value, date }]]);
        try {
            // Three job runs; the second day is run twice with a corrected NAV.
            await applyNavs(db, nav(15.5, day(3)));
            await applyNavs(db, nav(15.7, day(2)));
            await applyNavs(db, nav(15.75, day(2)));
            await applyNavs(db, nav(16, day(1)));
            // A fund nobody holds is not recorded; a NAV older than the window is not returned.
            await applyNavs(db, new Map([[FUND_ISIN_2, { amfiCode: '990029', isin: FUND_ISIN_2, nav: 9, date: day(1) }]]));
            await db.query(`INSERT INTO mf_nav_history (isin, nav_date, nav) VALUES ($1, $2, 12)`, [FUND_ISIN, day(60)]);
            expect((await db.queryRows(`SELECT 1 FROM mf_nav_history WHERE isin = $1`, [FUND_ISIN_2]))).toHaveLength(0);

            const spy = jest.spyOn(db, 'queryRows');
            let res;
            try {
                res = await portfolioApi.handler(event('GET', { path: '/portfolio/sparklines', resource: '/portfolio/sparklines' }));
                expect(spy).toHaveBeenCalledTimes(1);
            } finally {
                spy.mockRestore();
            }
            const body = JSON.parse(res.body);
            const key = `mf_${FUND_ISIN}`;
            expect(body.series[key]).toEqual({
                currency: 'INR',
                points: [{ date: day(3), close: 15.5 }, { date: day(2), close: 15.75 }, { date: day(1), close: 16 }],
            });
            expect(body.unavailable).toEqual({ [`sec_${secUnpriced}`]: 'no_prices' });
            expect(body.series[`sec_${secPriced}`].points).toHaveLength(3);

            const { holdings } = await portfolioRows();
            expect(holdings.find(h => h.symbol === 'MF:990011').priceKey).toBe(key);
            // The other user holds no fund.
            const other = JSON.parse((await portfolioApi.handler(event('GET', { path: '/portfolio/sparklines', resource: '/portfolio/sparklines' }, otherId))).body);
            expect(Object.keys(other.series)).toEqual([`sec_${secPriced}`]);
        } finally {
            await db.query(`DELETE FROM mf_nav_history WHERE isin = ANY($1::text[])`, [[FUND_ISIN, FUND_ISIN_2]]);
            await db.query(`UPDATE holdings SET current_price = 16, current_value = 1600, pnl = 400, company_name = NULL WHERE user_id = $1 AND symbol = 'MF:990011'`, [userId]);
        }
    });

    test('analytics: account types are keys (null when unknown), counts match GET /portfolio, unknown cost is left out of gain', async () => {
        const res = await analyticsApi.handler({
            httpMethod: 'GET',
            queryStringParameters: { action: 'allocation' },
            requestContext: { authorizer: { userId } },
        });
        expect(res.statusCode).toBe(200);
        const allocation = JSON.parse(res.body);
        const types = allocation.byAccountType.map(s => s.type);
        expect(types).toEqual(expect.arrayContaining(['tfsa', 'manual', 'margin', 'demat', 'mutual_fund_folio', null]));
        expect(types).not.toContain('Manual');
        expect(allocation.byAccountType.find(s => s.type === 'manual').holdingsCount).toBe(1);
        expect(allocation.byAccountType.find(s => s.type === null).holdingsCount).toBe(1);
        expect(allocation.byAccountType.reduce((n, s) => n + s.holdingsCount, 0)).toBe(6);
        const share = allocation.topHoldings.find(h => h.symbol === 'RVWSHARE.NS');
        expect(share).toMatchObject({ costKnown: false, pnl: null, pnlPercentage: null });
        expect(allocation.topHoldings.find(h => h.symbol === 'MF:990011')).toMatchObject({ costKnown: true, pnl: 400, pnlPercentage: 33.33 });

        const row = await analytics.getOverallSummary(userId, 'USD', fxDate);
        expect(parseInt(row.holdings_count, 10)).toBe(6);
        expect(parseInt(row.positions_count, 10)).toBe(6);
        expect(parseInt(row.securities_count, 10)).toBe(5);
        expect(parseInt(row.cost_unknown_count, 10)).toBe(1);
        // USD: 112.5 + 22.5 + 5 + 4; INR at 80: 1000/80 + 1600/80.
        expect(parseFloat(row.total_value)).toBeCloseTo(144 + 12.5 + 20, 6);
        expect(parseFloat(row.cost_known_value)).toBeCloseTo(144 + 20, 6);
        // Invested and gain leave the unknown-cost share out of both sides.
        expect(parseFloat(row.total_invested)).toBeCloseTo(80 + 20 + 5 + 3 + 15, 6);
        expect(parseFloat(row.total_pnl)).toBeCloseTo(32.5 + 2.5 + 0 + 1 + 5, 6);
        expect(parseFloat(row.return_percentage)).toBeCloseTo((41 / 123) * 100, 1);

        const perf = await analytics.getPerformanceSummary(userId, 'USD', fxDate);
        expect(parseFloat(perf.total_invested)).toBeCloseTo(123, 6);
        expect(parseFloat(perf.total_pnl)).toBeCloseTo(41, 6);
        expect(parseInt(perf.securities_count, 10)).toBe(5);

        const inr = (await analytics.getPnlByCurrency(userId)).find(r => r.currency === 'INR');
        expect(parseFloat(inr.invested)).toBe(1200);
        expect(parseFloat(inr.pnl)).toBe(400);
        expect(parseFloat(inr.value)).toBe(2600);
        expect(parseFloat(inr.cost_known_value)).toBe(1600);
        expect(parseInt(inr.cost_unknown_count, 10)).toBe(1);

        const summary = JSON.parse((await analyticsApi.handler({
            httpMethod: 'GET',
            queryStringParameters: { action: 'summary', currency: 'USD' },
            requestContext: { authorizer: { userId } },
        })).body);
        expect(summary).toMatchObject({ holdingsCount: 6, positionsCount: 6, securitiesCount: 5, costUnknownCount: 1 });
    });

    test('hand entry is the only writer of manual; a broker sync with no cost stores it as unknown', async () => {
        const post = await portfolioApi.handler(event('POST', {
            body: JSON.stringify({ symbol: 'rvwtyped', shares: 2, averagePurchasePrice: 5, currency: 'usd', broker: 'my_broker' }),
        }));
        expect(post.statusCode).toBe(200);
        expect(JSON.parse(post.body).data).toMatchObject({ symbol: 'RVWTYPED', accountType: 'manual', costKnown: true, totalInvested: 10 });

        const synced = await holdingsModel.createHolding(userId, {
            symbol: 'RVWNOCOST', shares: 3, averagePrice: 0, currentPrice: 7, currency: 'INR', brokerSource: 'kite', accountType: 'Demat',
        });
        expect(synced).toMatchObject({ account_type: 'demat', total_invested: null, pnl: null });
        expect(parseFloat(synced.current_value)).toBe(21);
        expect(transformHoldingToAPI(synced)).toMatchObject({ costKnown: false, totalInvested: null, pnl: null, accountType: 'demat' });

        await db.query(`DELETE FROM holdings WHERE user_id = $1 AND symbol IN ('RVWTYPED', 'RVWNOCOST')`, [userId]);
    });

    test('migration 023 backfills account type and unknown cost from how each row was written', async () => {
        const uid = otherId;
        await db.query(`DELETE FROM holdings WHERE user_id = $1`, [uid]);
        const imp = await db.queryOne(
            `INSERT INTO cas_imports (user_id, source, status) VALUES ($1, 'upload', 'running') RETURNING id::text`, [uid]
        );
        await db.query(
            `INSERT INTO india_demat_accounts (user_id, account_key, kind, depository, covered_by, last_import_id) VALUES
               ($1, 'RVWDEMAT1', 'demat', 'CDSL', 'cas', $2::uuid),
               ($1, 'mf-folios', 'mf_folios', NULL, 'cas', $2::uuid)`,
            [uid, imp.id]
        );
        await db.query(
            `INSERT INTO cas_positions (import_id, user_id, account_key, as_of, kind, isin, name, units, price, value, cost) VALUES
               ($1::uuid, $2, 'RVWDEMAT1', CURRENT_DATE, 'MF', 'INF0REVIEW37', 'Demat Fund No Cost', 10, 20, 200, NULL),
               ($1::uuid, $2, 'RVWDEMAT1', CURRENT_DATE, 'MF', 'INF0REVIEW45', 'Demat Fund With Cost', 10, 20, 200, 150)`,
            [imp.id, uid]
        );
        await db.query(
            `INSERT INTO mf_folios (user_id, folio, isin, scheme, units, cost, as_of) VALUES
               ($1, '1/1', 'INF0REVIEW52', 'Folio Fund With Cost', 10, 90, CURRENT_DATE),
               ($1, '1/2', 'INF0REVIEW60', 'Folio Fund No Cost', 10, NULL, CURRENT_DATE)`,
            [uid]
        );
        // Rows as the code before migration 023 wrote them (cost = price when the statement had none).
        await db.query(
            `INSERT INTO holdings
               (user_id, symbol, shares, average_price, current_price, currency, broker_source, broker_account_id,
                isin, product, account_name, total_invested, current_value, pnl)
             VALUES
               ($1, 'OLDSHARE.NS', 5, 100, 100, 'INR', 'cas', 'RVWDEMAT1', 'INE0REVIEW26', 'EQ', 'Example Broker', 500, 500, 0),
               ($1, 'OLDSHARE2.NS', 5, 100, 100, 'INR', 'cas', 'multiple', 'INE0REVIEW34', 'EQ', 'Several CAS accounts', 500, 500, 0),
               ($1, 'BOND:INE0REVIEW42', 1, 1000, 1000, 'INR', 'cas', 'RVWDEMAT1', 'INE0REVIEW42', 'BOND', 'Example Broker', 1000, 1000, 0),
               ($1, 'MF:INF0REVIEW37', 10, 20, 20, 'INR', 'cas', 'RVWDEMAT1', 'INF0REVIEW37', 'MF', 'Example Broker', 200, 200, 0),
               ($1, 'MF:INF0REVIEW45', 10, 15, 20, 'INR', 'cas', 'RVWDEMAT1', 'INF0REVIEW45', 'MF', 'Example Broker', 150, 200, 50),
               ($1, 'MF:INF0REVIEW52', 10, 9, 12, 'INR', 'cas', 'mf-folios', 'INF0REVIEW52', 'MF', 'Mutual fund folios', 90, 120, 30),
               ($1, 'MF:INF0REVIEW60', 10, 12, 12, 'INR', 'cas', 'mf-folios', 'INF0REVIEW60', 'MF', 'Mutual fund folios', 120, 120, 0),
               ($1, 'OLDKITE.NS', 1, 50, 60, 'INR', 'kite', NULL, NULL, 'CNC', NULL, 50, 60, 10),
               ($1, 'OLDQT1', 1, 50, 60, 'CAD', 'questrade', NULL, NULL, NULL, 'Questrade TFSA', 50, 60, 10),
               ($1, 'OLDQT2', 1, 50, 60, 'CAD', 'questrade', NULL, NULL, NULL, 'Questrade TFSA, Margin', 50, 60, 10),
               ($1, 'OLDQT3', 1, 0, 60, 'CAD', 'questrade', NULL, NULL, NULL, 'Questrade RRSP', 0, 60, 60),
               -- a real zero gain on a hand-typed holding must survive
               ($1, 'OLDTYPED', 1, 60, 60, 'CAD', 'manual', NULL, NULL, NULL, NULL, 60, 60, 0)`,
            [uid]
        );

        // Run the migration's own statements, but inside one transaction that
        // is rolled back: the backfill is not scoped to a user, and the other
        // suites share this database while they run.
        const sql = fs.readFileSync(
            path.join(__dirname, '../../src/database/migrations/023_holding_account_type_cost.sql'), 'utf8'
        ).replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '');
        expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\b/m);
        const client = await db.getPool().connect();
        let rows;
        try {
            await client.query('BEGIN');
            await client.query(sql);
            await client.query(sql); // idempotent
            rows = (await client.query(
                `SELECT symbol, account_type, average_price::float AS avg, total_invested::float AS invested, pnl::float AS pnl
                 FROM holdings WHERE user_id = $1 ORDER BY symbol`, [uid]
            )).rows;
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
        const by = Object.fromEntries(rows.map(r => [r.symbol, r]));
        const unknown = { avg: 0, invested: null, pnl: null };

        expect(by['OLDSHARE.NS']).toMatchObject({ account_type: 'demat', ...unknown });
        expect(by['OLDSHARE2.NS']).toMatchObject({ account_type: 'demat', ...unknown });
        expect(by['BOND:INE0REVIEW42']).toMatchObject({ account_type: 'demat', ...unknown });
        expect(by['MF:INF0REVIEW37']).toMatchObject({ account_type: 'demat', ...unknown });
        expect(by['MF:INF0REVIEW45']).toMatchObject({ account_type: 'demat', avg: 15, invested: 150, pnl: 50 });
        expect(by['MF:INF0REVIEW52']).toMatchObject({ account_type: 'mutual_fund_folio', avg: 9, invested: 90, pnl: 30 });
        expect(by['MF:INF0REVIEW60']).toMatchObject({ account_type: 'mutual_fund_folio', ...unknown });
        expect(by['OLDKITE.NS']).toMatchObject({ account_type: 'demat', avg: 50, invested: 50, pnl: 10 });
        expect(by.OLDQT1).toMatchObject({ account_type: 'tfsa', avg: 50, invested: 50 });
        expect(by.OLDQT2).toMatchObject({ account_type: 'mixed' });
        expect(by.OLDQT3).toMatchObject({ account_type: 'rrsp', ...unknown });
        expect(by.OLDTYPED).toMatchObject({ account_type: 'manual', avg: 60, invested: 60, pnl: 0 });

        await db.query(`DELETE FROM holdings WHERE user_id = $1`, [uid]);
        await db.query(`DELETE FROM mf_folios WHERE user_id = $1`, [uid]);
        await db.query(`DELETE FROM india_demat_accounts WHERE user_id = $1`, [uid]);
        await db.query(`DELETE FROM cas_imports WHERE user_id = $1`, [uid]);
    });
});
