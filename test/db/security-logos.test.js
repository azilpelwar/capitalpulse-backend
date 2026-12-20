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
            `INSERT INTO securities (market, symbol, exchange, currency, name, logo_url, logo_source)
             VALUES ('CA', 'ZLOGOTEST', 'TSX', 'CAD', 'Logo Test', 'https://logos.example.com/logos/1-abc.png', 'logo.dev')
             ON CONFLICT (market, symbol) DO UPDATE SET logo_url = EXCLUDED.logo_url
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
