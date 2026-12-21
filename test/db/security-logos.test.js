/**
 * Security logos (migration 009): holdings come back with the logo of their
 * linked security. Real SQL against the disposable CI Postgres.
 * Skipped outside CI unless RUN_DB_SMOKE=1.
 */
const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('security logos (Postgres)', () => {
    const db = require('../../src/database/connection');
    const holdingsModel = require('../../src/database/models/holdings');
    const userId = 'user_security_logos_test';
    let securityId;

    beforeAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        await db.query(
            `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'T', 'U')`,
            [userId, `${userId}@example.test`]
        );
        const sec = await db.query(
            `INSERT INTO securities (market, symbol, exchange, currency, name, name_source, logo_url, logo_source)
             VALUES ('IN', 'ZLOGOTEST', 'NSE', 'INR', 'Logo Test', 'bhavcopy', 'https://logos.example.com/logos/1-abc.png', 'logo.dev')
             ON CONFLICT (market, symbol) DO UPDATE SET logo_url = EXCLUDED.logo_url, name_source = EXCLUDED.name_source
             RETURNING id`
        );
        securityId = sec.rows[0].id;
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, currency, broker_source, security_id)
             VALUES ($1, 'ZLOGOTEST.TO', 10, 5, 'CAD', 'manual', $2),
                    ($1, 'NOLINK', 1, 1, 'USD', 'manual', NULL)`,
            [userId, securityId]
        );
    });

    test('mutual funds show their fund house logo; CAS shares show the securities name', async () => {
        await db.query(`UPDATE mf_amcs SET logo_url = 'https://logos.example.com/logos/amc-hdfc-1.png' WHERE id = 'hdfc'`);
        await db.query(
            `INSERT INTO holdings (user_id, symbol, company_name, shares, average_price, currency, broker_source, product, isin, security_id)
             VALUES ($1, 'MF:130503', 'HDFC Flexi Cap Fund - Direct Growth', 5, 10, 'INR', 'cas', 'MF', 'INF179K01UT0', NULL),
                    ($1, 'MF:999999', 'Unknown House Fund', 5, 10, 'INR', 'cas', 'MF', 'INF000000000', NULL),
                    ($1, 'ZLOGOTEST.NS', 'AFTER SUB DIVISION', 1, 10, 'INR', 'cas', 'EQ', NULL, $2),
                    ($1, 'MF:888888', 'Some Scheme Without The Brand', 5, 10, 'INR', 'cas', 'MF', 'INF888888888', NULL)`,
            [userId, securityId]
        );
        // The fund house AMFI lists the scheme under wins over the name.
        await db.query(
            `INSERT INTO mf_schemes (isin, name, amc) VALUES ('INF888888888', 'Some Scheme', 'HDFC Mutual Fund')
             ON CONFLICT (isin) DO UPDATE SET amc = EXCLUDED.amc`
        );
        try {
            const rows = await holdingsModel.getUserHoldings(userId);
            const by = Object.fromEntries(rows.map((r) => [r.symbol, r]));
            expect(by['MF:130503'].logo_url).toBe('https://logos.example.com/logos/amc-hdfc-1.png');
            expect(by['MF:999999'].logo_url).toBeNull();
            expect(by['MF:888888'].logo_url).toBe('https://logos.example.com/logos/amc-hdfc-1.png');
            expect(by['ZLOGOTEST.NS'].display_name).toBe('Logo Test');
            expect(by.NOLINK.display_name).toBeNull();
        } finally {
            await db.query(`UPDATE mf_amcs SET logo_url = NULL WHERE id = 'hdfc'`);
            await db.query(`DELETE FROM mf_schemes WHERE isin = 'INF888888888'`);
        }
    });

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        await db.query(`DELETE FROM securities WHERE id = $1`, [securityId]);
        await db.closePool();
    });

    test('getUserHoldings returns logo_url from the linked security, null otherwise', async () => {
        const rows = await holdingsModel.getUserHoldings(userId);
        const bySymbol = Object.fromEntries(rows.map((r) => [r.symbol, r.logo_url]));
        expect(bySymbol['ZLOGOTEST.TO']).toBe('https://logos.example.com/logos/1-abc.png');
        expect(bySymbol.NOLINK).toBeNull();
    });
});
