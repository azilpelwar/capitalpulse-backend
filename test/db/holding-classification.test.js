/**
 * Sector and asset type on GET /portfolio rows, and agreement with the chat
 * tools (one shared implementation: src/shared/holding-classification.js).
 * Real SQL against the disposable CI Postgres.
 * Skipped outside CI unless RUN_DB_SMOKE=1.
 */
const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('holding sector and asset type (Postgres)', () => {
    const db = require('../../src/database/connection');
    const holdingsModel = require('../../src/database/models/holdings');
    const { getHoldingsTool } = require('../../src/agent/tools/get_holdings');
    const { getPortfolioSummaryTool } = require('../../src/agent/tools/get_portfolio_summary');
    const { _internals } = require('../../src/functions/portfolio-api/index');

    const userId = 'user_holding_classification_test';
    const SYMBOLS = ['ZCLSEQ', 'ZCLSETF', 'ZCLSFUND', 'ZCLSOTHER', 'ZCLSNONE', 'ZCLSOVR'];
    const ids = {};

    /** symbol -> [sector the API sends, assetType the API sends] */
    const EXPECTED = {
        ZCLSEQ: ['Financials', 'stock'],
        ZCLSETF: ['ETF / Fund', 'etf'],
        ZCLSFUND: ['ETF / Fund', 'mutual_fund'],
        ZCLSOTHER: [null, 'other'],
        ZCLSNONE: [null, null],
        // Overrides win: typed EQUITY/Energy by the job, corrected by hand.
        ZCLSOVR: ['Utilities', 'stock'],
        // No securities row: the statement's own kind is all there is.
        // A statement mutual fund is a fund whatever the scheme.
        'MF:ZCLS1': ['ETF / Fund', 'mutual_fund'],
        ZCLSBOND: ['Bonds', 'bond'],
        'ZCLSCASEQ.NS': [null, 'stock'],
        // An order product from a broker says nothing about the asset.
        'ZCLSKITE.NS': [null, null],
        ZCLSMANUAL: [null, null],
        // A bond the statement names, linked to a security typed OTHER.
        ZCLSLINKEDBOND: ['Bonds', 'bond'],
        // A government security (sovereign gold bond, G-Sec) the statement
        // typed as an equity, linked to a security typed OTHER.
        ZCLSGSEC: ['Bonds', 'bond'],
        // No sector source covers it; the user picked one (by ISIN).
        'ZCLSPICK.NS': ['Industrials', 'stock'],
    };

    beforeAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        await db.query(`DELETE FROM securities WHERE symbol = ANY($1::text[])`, [SYMBOLS]);
        await db.query(
            `INSERT INTO users (user_id, email, first_name, last_name) VALUES ($1, $2, 'T', 'U')`,
            [userId, `${userId}@example.test`]
        );
        const sec = await db.query(
            `INSERT INTO securities (market, symbol, exchange, currency, name, sector, sector_override, asset_type, asset_type_override)
             VALUES ('US', 'ZCLSEQ',    'NYSE', 'USD', 'Classify Equity', 'Financials', NULL,        'EQUITY', NULL),
                    ('US', 'ZCLSETF',   'NYSE', 'USD', 'Classify ETF',    'Financials', NULL,        'ETF',    NULL),
                    ('US', 'ZCLSFUND',  'NYSE', 'USD', 'Classify Fund',   NULL,         NULL,        'EQUITY', 'FUND'),
                    ('US', 'ZCLSOTHER', 'NYSE', 'USD', 'Classify Other',  NULL,         NULL,        'OTHER',  NULL),
                    ('US', 'ZCLSNONE',  'NYSE', 'USD', 'Classify None',   NULL,         NULL,        NULL,     NULL),
                    ('US', 'ZCLSOVR',   'NYSE', 'USD', 'Classify Override','Energy',    'Utilities', 'OTHER',  'EQUITY')
             RETURNING id, symbol`
        );
        for (const row of sec.rows) ids[row.symbol] = row.id;

        const linked = SYMBOLS.map((s, i) => `($1, '${s}', 2, 10, 12, 'USD', 'manual', NULL, $${i + 2}, 20, 24)`).join(',\n');
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, currency, broker_source, product, security_id, total_invested, current_value)
             VALUES ${linked}`,
            [userId, ...SYMBOLS.map((s) => ids[s])]
        );
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, currency, broker_source, product, security_id, total_invested, current_value)
             VALUES ($1, 'MF:ZCLS1',       5, 10, 12, 'INR', 'cas',    'MF',   NULL, 50, 60),
                    ($1, 'ZCLSBOND',       5, 10, 12, 'INR', 'cas',    'BOND', NULL, 50, 60),
                    ($1, 'ZCLSCASEQ.NS',   5, 10, 12, 'INR', 'cas',    'EQ',   NULL, 50, 60),
                    ($1, 'ZCLSKITE.NS',    5, 10, 12, 'INR', 'kite',   'CNC',  NULL, 50, 60),
                    ($1, 'ZCLSMANUAL',     5, 10, 12, 'USD', 'manual', NULL,   NULL, 50, 60),
                    ($1, 'ZCLSLINKEDBOND', 5, 10, 12, 'INR', 'cas',    'BOND', $2,   50, 60)`,
            [userId, ids.ZCLSOTHER]
        );
        await db.query(
            `INSERT INTO holdings (user_id, symbol, shares, average_price, current_price, currency, broker_source, product, security_id, isin, total_invested, current_value)
             VALUES ($1, 'ZCLSGSEC', 5, 10, 12, 'INR', 'cas', 'EQ', $2, 'IN0020230168', 50, 60),
                    ($1, 'ZCLSPICK.NS', 5, 10, 12, 'INR', 'cas', 'EQ', NULL, 'INE999Z01019', 50, 60)`,
            [userId, ids.ZCLSOTHER]
        );
        // A pick never replaces a sector a list gave: ZCLSEQ stays Financials.
        await db.query(
            `INSERT INTO holding_sector_choices (user_id, holding_key, sector)
             VALUES ($1, 'INE999Z01019', 'Industrials'), ($1, 'ZCLSEQ', 'Energy')`,
            [userId]
        );
    });

    afterAll(async () => {
        await db.query(`DELETE FROM users WHERE user_id = $1`, [userId]);
        await db.query(`DELETE FROM securities WHERE symbol = ANY($1::text[])`, [SYMBOLS]);
        await db.closePool();
    });

    async function apiRows() {
        const rows = await holdingsModel.getUserHoldings(userId);
        return rows.map(_internals.transformHoldingToAPI);
    }

    test('every /portfolio row carries sector and assetType with the documented values', async () => {
        const rows = await apiRows();
        expect(rows.map((r) => r.symbol).sort()).toEqual(Object.keys(EXPECTED).sort());
        for (const row of rows) {
            expect(row).toHaveProperty('sector');
            expect(row).toHaveProperty('assetType');
            expect([row.symbol, row.sector, row.assetType]).toEqual([row.symbol, ...EXPECTED[row.symbol]]);
        }
    });

    test('the single-holding read classifies the same way', async () => {
        const one = _internals.transformHoldingToAPI(await holdingsModel.getHoldingBySymbol(userId, 'ZCLSETF'));
        expect(one.sector).toBe('ETF / Fund');
        expect(one.assetType).toBe('etf');
        const unlinked = _internals.transformHoldingToAPI(await holdingsModel.getHoldingBySymbol(userId, 'MF:ZCLS1'));
        expect(unlinked.sector).toBe('ETF / Fund');
        expect(unlinked.assetType).toBe('mutual_fund');
    });

    test('PUT sector saves, changes and clears the pick, and rejects unknown sectors', async () => {
        const set = await _internals.updateHolding(userId, 'ZCLSNONE', { sector: 'Health Care' });
        expect([set.sector, set.sectorChoice]).toEqual(['Health Care', 'Health Care']);
        const changed = await _internals.updateHolding(userId, 'ZCLSNONE', { sector: 'Utilities' });
        expect([changed.sector, changed.sectorChoice]).toEqual(['Utilities', 'Utilities']);
        const cleared = await _internals.updateHolding(userId, 'ZCLSNONE', { sector: null });
        expect([cleared.sector, cleared.sectorChoice]).toEqual([null, null]);
        await expect(_internals.updateHolding(userId, 'ZCLSNONE', { sector: 'Crypto' })).rejects.toThrow('Invalid sector');
    });

    test('sector matches the chat get_holdings tool for every holding (null = its "Unclassified")', async () => {
        const ctx = { userId, conversationId: '00000000-0000-4000-8000-0000000000c1', displayCurrency: 'USD', db: db.getPool() };
        const chat = await getHoldingsTool.handler({ currency: 'USD' }, ctx);
        const chatBySymbol = Object.fromEntries(chat.rows.map((r) => [r.symbol, r.sector]));
        const rows = await apiRows();
        expect(Object.keys(chatBySymbol).sort()).toEqual(rows.map((r) => r.symbol).sort());
        for (const row of rows) {
            expect([row.symbol, row.sector ?? 'Unclassified']).toEqual([row.symbol, chatBySymbol[row.symbol]]);
        }
    });

    test('grouping /portfolio rows by sector gives the chat summary\'s sector groups', async () => {
        const ctx = { userId, conversationId: '00000000-0000-4000-8000-0000000000c1', displayCurrency: 'USD', db: db.getPool() };
        const summary = await getPortfolioSummaryTool.handler({ currency: 'USD' }, ctx);
        const chatKeys = summary.allocationBySector.map((a) => a.key).sort();
        // The test database has no fx_rates, so the summary can only value the
        // USD holdings; compare those.
        const apiKeys = [...new Set((await apiRows())
            .filter((r) => r.currency === 'USD')
            .map((r) => r.sector ?? 'Unclassified'))].sort();
        expect(apiKeys).toEqual(chatKeys);
        expect(apiKeys).toEqual(['ETF / Fund', 'Financials', 'Unclassified', 'Utilities']);
    });
});
