/**
 * Net worth history with holdings that have no price series, a price series
 * that starts mid-range, and connections linked after a nightly snapshot.
 * Real SQL against the disposable CI Postgres. Skipped outside CI unless
 * RUN_DB_SMOKE=1.
 *
 * Fixture (user A), days Mon 2026-04-06 .. Fri 2026-04-10:
 *   ZNWP.TO   manual, 10 shares, closes 10 / 11 / 12 / 13 / 14 (CAD)
 *   ZNWQ.TO   manual, 2 shares, first close on 04-08: 50 / 51 / 52 (CAD)
 *   MF:ZNW1   statement import ('cas'), no security, 100.5 units, value 2000.40 INR
 *   BOND:ZNW  statement import ('cas'), no security, no stored value, 3 x 99.5 INR
 * FX on every day: 1 USD = 1.25 CAD = 80 INR, so 1 INR = 0.015625 CAD.
 */
const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('net worth history: unpriced holdings and late connections (Postgres)', () => {
    const db = require('../../src/database/connection');
    const analytics = require('../../src/database/models/analytics');

    const userA = 'user_net_worth_unpriced_a';
    const userFlat = 'user_net_worth_unpriced_flat';
    const DAYS = ['2026-04-06', '2026-04-07', '2026-04-08', '2026-04-09', '2026-04-10'];
    const FX_SOURCE = 'test-nw-unpriced';
    const INR_TO_CAD = 1.25 / 80;
    const FLAT_INR = 2000.4 + 3 * 99.5;
    const FLAT_CAD = FLAT_INR * INR_TO_CAD;
    const securityIds = [];

    async function security(symbol, closesByDay) {
        const r = await db.query(
            `INSERT INTO securities (market, symbol, currency, name) VALUES ('CA', $1, 'CAD', $1) RETURNING id`,
            [symbol]
        );
        const id = r.rows[0].id;
        securityIds.push(id);
        for (const [day, close] of Object.entries(closesByDay)) {
            await db.query(
                `INSERT INTO security_prices (security_id, price_date, close, source) VALUES ($1, $2, $3, 'test')`,
                [id, day, close]
            );
        }
        return id;
    }

    function byDate(rows) {
        return Object.fromEntries(rows.map((r) => [
            (r.date instanceof Date ? r.date.toISOString() : String(r.date)).slice(0, 10),
            { value: Number(r.value), estimated: r.estimated, rebuilt: r.rebuilt, missingFx: Number(r.missing_fx) },
        ]));
    }

    async function history(user = userA, start = '2026-04-06') {
        return byDate(await analytics.getNetWorthHistory(user, start, 'CAD'));
    }

    async function clearSnapshots() {
        await db.query(`DELETE FROM holding_snapshots WHERE user_id = $1`, [userA]);
        await db.query(`DELETE FROM portfolio_snapshots WHERE user_id = $1`, [userA]);
    }

    beforeAll(async () => {
        await db.query(`DELETE FROM securities WHERE market = 'CA' AND symbol IN ('ZNWP.TO', 'ZNWQ.TO')`);
        for (const u of [userA, userFlat]) {
            await db.query(`DELETE FROM users WHERE user_id = $1`, [u]);
            await db.query(
                `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'T', 'U')`,
                [u, `${u}@example.test`]
            );
        }
        await db.query(`DELETE FROM fx_rates WHERE source = $1`, [FX_SOURCE]);
        await db.query(
            `INSERT INTO fx_rates (base, quote, rate_date, rate, source)
             SELECT 'USD', q.quote, d::date, q.rate, $1
               FROM generate_series('2026-04-06'::date, '2026-04-10'::date, interval '1 day') d
              CROSS JOIN (VALUES ('CAD', 1.25), ('INR', 80)) AS q(quote, rate)
             ON CONFLICT DO NOTHING`,
            [FX_SOURCE]
        );

        const p = await security('ZNWP.TO', Object.fromEntries(DAYS.map((d, i) => [d, 10 + i])));
        const q = await security('ZNWQ.TO', { '2026-04-08': 50, '2026-04-09': 51, '2026-04-10': 52 });
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, current_value, currency, broker_source, security_id)
             VALUES ($1, 'ZNWP.TO', 10, 9, 14, 140, 'CAD', 'manual', $2),
                    ($1, 'ZNWQ.TO', 2, 40, 52, 104, 'CAD', 'manual', $3)`,
            [userA, p, q]
        );
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, current_value, currency, broker_source)
             VALUES ($1, 'MF:ZNW1', 100.5, 18, 19.90, 2000.40, 'INR', 'cas'),
                    ($1, 'BOND:ZNW', 3, 100, 99.5, NULL, 'INR', 'cas')`,
            [userA]
        );
    });

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[userA, userFlat]]);
        await db.query(`DELETE FROM securities WHERE id = ANY($1::int[])`, [securityIds]);
        await db.query(`DELETE FROM fx_rates WHERE source = $1`, [FX_SOURCE]);
        await db.closePool();
    });

    test('holdings with no price series are counted on every day at their stored value', async () => {
        const points = await history();
        expect(Object.keys(points)).toEqual(DAYS);
        // 04-06: 10 x 10 + 2 x 50 (first close carried back) + the two unpriced holdings.
        expect(points['2026-04-06'].value).toBeCloseTo(100 + 100 + FLAT_CAD, 2);
        expect(points['2026-04-10'].value).toBeCloseTo(140 + 104 + FLAT_CAD, 2);
        for (const day of DAYS) {
            expect(points[day].estimated).toBe(true);
            expect(points[day].missingFx).toBe(0);
        }
    });

    test('the last point equals the summary investments total', async () => {
        const points = await history();
        const summary = await analytics.getOverallSummary(userA, 'CAD', '2026-04-10');
        // BOND:ZNW stores no current_value, so the summary leaves it out; history
        // values it from its price and quantity.
        const bondCad = 3 * 99.5 * INR_TO_CAD;
        expect(Number(summary.missing_fx_count)).toBe(0);
        expect(points['2026-04-10'].value - bondCad).toBeCloseTo(Number(summary.total_value), 2);

        await db.query(
            `UPDATE holdings SET current_value = 298.5 WHERE user_id = $1 AND symbol = 'BOND:ZNW'`,
            [userA]
        );
        const again = await history();
        const full = await analytics.getOverallSummary(userA, 'CAD', '2026-04-10');
        expect(again['2026-04-10'].value).toBeCloseTo(Number(full.total_value), 2);
        // Most of this portfolio has no price series: it must not be dropped.
        expect(Number(full.total_value)).toBeGreaterThan(140 + 104);
    });

    test('a price series that starts mid-range does not step the line', async () => {
        const points = await history();
        // ZNWQ has no close before 04-08. Day-over-day change is ZNWP's +10 only.
        expect(points['2026-04-07'].value - points['2026-04-06'].value).toBeCloseTo(10, 2);
        expect(points['2026-04-08'].value - points['2026-04-07'].value).toBeCloseTo(10, 2);
        // From 04-08 both series move: +10 and +2.
        expect(points['2026-04-09'].value - points['2026-04-08'].value).toBeCloseTo(12, 2);
    });

    test('a snapshot taken before a connection was linked gets that connection added', async () => {
        // Night of 04-07: only the manual holdings were known (110 + 100 CAD).
        await db.query(
            `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count)
             VALUES ($1, '2026-04-07', 'CAD', 210, 2)`,
            [userA]
        );
        await db.query(
            `INSERT INTO holding_snapshots (snapshot_date, holding_id, user_id, symbol, currency, shares, price, market_value, broker_source)
             VALUES ('2026-04-07', 900001, $1, 'ZNWP.TO', 'CAD', 10, 11, 110, 'manual'),
                    ('2026-04-07', 900002, $1, 'ZNWQ.TO', 'CAD', 2, 50, 100, 'manual')`,
            [userA]
        );
        const points = await history();
        expect(points['2026-04-07'].value).toBeCloseTo(210 + FLAT_CAD, 2);
        expect(points['2026-04-07'].estimated).toBe(true);
        // No artificial step into or out of the snapshot day.
        expect(points['2026-04-07'].value - points['2026-04-06'].value).toBeCloseTo(10, 2);
        expect(points['2026-04-08'].value - points['2026-04-07'].value).toBeCloseTo(10, 2);
        await clearSnapshots();
    });

    test('a snapshot that already knew every connection is used as is', async () => {
        await db.query(
            `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count)
             VALUES ($1, '2026-04-08', 'CAD', 220, 2), ($1, '2026-04-08', 'INR', 1900, 1)`,
            [userA]
        );
        // The statement import had one holding that night; the second one is a
        // later purchase inside a known connection and is not added.
        await db.query(
            `INSERT INTO holding_snapshots (snapshot_date, holding_id, user_id, symbol, currency, shares, price, market_value, broker_source)
             VALUES ('2026-04-08', 900001, $1, 'ZNWP.TO', 'CAD', 10, 12, 120, 'manual'),
                    ('2026-04-08', 900002, $1, 'ZNWQ.TO', 'CAD', 2, 50, 100, 'manual'),
                    ('2026-04-08', 900003, $1, 'MF:ZNW1', 'INR', 100, 19, 1900, 'cas')`,
            [userA]
        );
        const points = await history();
        expect(points['2026-04-08'].value).toBeCloseTo(220 + 1900 * INR_TO_CAD, 2);
        expect(points['2026-04-08'].estimated).toBe(false);
        expect(points['2026-04-08'].rebuilt).toBe(false);
        await clearSnapshots();
    });

    describe('a statement imported after a snapshot, from a source it already knew', () => {
        // Night of 04-08: the first statement was in, with MF:ZNW1 only.
        // BOND:ZNW came with a later import.
        const ISIN_FUND = 'INF000ZNW011';
        const ISIN_LATE = 'INE000ZNW029';
        const SNAPSHOT_CAD = 220 + 1900 * INR_TO_CAD;
        let importId;

        beforeEach(async () => {
            importId = (await db.query(
                `INSERT INTO cas_imports (user_id, source, status) VALUES ($1, 'upload', 'imported') RETURNING id`,
                [userA]
            )).rows[0].id;
            await db.query(`UPDATE holdings SET isin = $2 WHERE user_id = $1 AND symbol = 'MF:ZNW1'`, [userA, ISIN_FUND]);
            await db.query(`UPDATE holdings SET isin = $2 WHERE user_id = $1 AND symbol = 'BOND:ZNW'`, [userA, ISIN_LATE]);
            await db.query(
                `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count)
                 VALUES ($1, '2026-04-08', 'CAD', 220, 2), ($1, '2026-04-08', 'INR', 1900, 1)`,
                [userA]
            );
            await snapshotRows('MF:ZNW1');
        });

        afterEach(async () => {
            await clearSnapshots();
            await db.query(`DELETE FROM mf_transactions WHERE user_id = $1`, [userA]);
            await db.query(`DELETE FROM cas_imports WHERE user_id = $1`, [userA]);
            await db.query(`UPDATE holdings SET isin = NULL WHERE user_id = $1`, [userA]);
        });

        async function snapshotRows(fundSymbol) {
            await db.query(`DELETE FROM holding_snapshots WHERE user_id = $1`, [userA]);
            await db.query(
                `INSERT INTO holding_snapshots (snapshot_date, holding_id, user_id, symbol, currency, shares, price, market_value, broker_source)
                 VALUES ('2026-04-08', 900001, $1, 'ZNWP.TO', 'CAD', 10, 12, 120, 'manual'),
                        ('2026-04-08', 900002, $1, 'ZNWQ.TO', 'CAD', 2, 50, 100, 'manual'),
                        ('2026-04-08', 900003, $1, $2, 'INR', 100, 19, 1900, 'cas')`,
                [userA, fundSymbol]
            );
        }

        async function statement(isin, asOf, { kind = 'MF', amfi = null } = {}) {
            await db.query(
                `INSERT INTO cas_positions (import_id, user_id, account_key, as_of, kind, isin, amfi_code, units)
                 VALUES ($1, $2, 'mf-folios', $3, $4, $5, $6, 3)`,
                [importId, userA, asOf, kind, isin, amfi]
            );
        }

        test('is added when the statement shows it was held by then', async () => {
            await statement(ISIN_LATE, '2026-03-31', { kind: 'BOND' });
            const points = await history();
            expect(points['2026-04-08'].value).toBeCloseTo(SNAPSHOT_CAD + 298.5 * INR_TO_CAD, 2);
            expect(points['2026-04-08'].estimated).toBe(true);
        });

        test('is added when a fund transaction shows it was held by then', async () => {
            await statement(ISIN_LATE, '2026-04-10');
            await db.query(
                `INSERT INTO mf_transactions (user_id, folio, isin, txn_date, txn_type, units, balance)
                 VALUES ($1, 'F1', $2, '2024-01-05', 'PURCHASE', 3, 3)`,
                [userA, ISIN_LATE]
            );
            const points = await history();
            expect(points['2026-04-08'].value).toBeCloseTo(SNAPSHOT_CAD + 298.5 * INR_TO_CAD, 2);
        });

        test('is a purchase, and not added, when the first record of it is later', async () => {
            await statement(ISIN_LATE, '2026-04-09', { kind: 'BOND' });
            const points = await history();
            expect(points['2026-04-08']).toMatchObject({ estimated: false });
            expect(points['2026-04-08'].value).toBeCloseTo(SNAPSHOT_CAD, 2);
        });

        test('is not counted twice when the fund had another symbol that night', async () => {
            await statement(ISIN_FUND, '2026-03-31', { amfi: '999001' });
            for (const before of [`MF:${ISIN_FUND}`, 'MF:999001']) {
                await snapshotRows(before);
                const points = await history();
                expect(points['2026-04-08'].value).toBeCloseTo(SNAPSHOT_CAD, 2);
            }
        });
    });

    test('a snapshot total with no per-holding detail is trusted', async () => {
        await db.query(
            `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count)
             VALUES ($1, '2026-04-09', 'CAD', 999, 4)`,
            [userA]
        );
        const points = await history();
        expect(points['2026-04-09']).toMatchObject({ value: 999, estimated: false, rebuilt: false });
        await clearSnapshots();
    });

    test('a portfolio with nothing priced still gets a weekday series', async () => {
        const start = new Date();
        start.setUTCDate(start.getUTCDate() - 9);
        const startDate = start.toISOString().slice(0, 10);
        await db.query(
            `INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES ('USD', 'CAD', $1::date - 1, 1.25, $2)
             ON CONFLICT DO NOTHING`,
            [startDate, FX_SOURCE]
        );
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, current_value, currency, broker_source)
             VALUES ($1, 'MF:ZNW2', 10, 5, 7, 70, 'CAD', 'cas')`,
            [userFlat]
        );
        const points = await history(userFlat, startDate);
        const days = Object.keys(points);
        expect(days.length).toBeGreaterThanOrEqual(5);
        for (const day of days) {
            expect(new Date(`${day}T00:00:00Z`).getUTCDay() % 6).not.toBe(0);
            expect(points[day]).toMatchObject({ value: 70, estimated: true });
        }
    });

    test('a user with no holdings still gets no history', async () => {
        await db.query(`DELETE FROM holdings WHERE user_id = $1`, [userFlat]);
        expect(await analytics.getNetWorthHistory(userFlat, '2026-04-06', 'CAD')).toEqual([]);
    });
});
