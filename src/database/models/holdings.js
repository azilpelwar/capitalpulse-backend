/**
 * Holdings Model - CRUD operations for holdings table
 */

const db = require('../connection');
const {
    holdingSectorOrNullSql,
    holdingSectorChoiceSql,
    holdingAssetTypeSql,
    holdingChoiceKey,
} = require('../../shared/holding-classification');

// ============================================================================
// HOLDINGS CRUD OPERATIONS
// ============================================================================

/**
 * Create a new holding
 * @param {string} userId - User ID
 * @param {Object} holdingData - Holding data
 * @returns {Promise<Object>} - Created holding
 */
async function createHolding(userId, holdingData) {
    const {
        portfolioId = null,
        symbol,
        companyName = null,
        shares,
        averagePrice,
        currentPrice = null,
        currency,
        purchaseDate = null,
        brokerSource = 'manual',
        brokerAccountId = null,
        instrumentToken = null,
        isin = null,
        exchange = null,
        product = null,
        notes = null,
        tags = []
    } = holdingData;
    
    // Calculate derived fields
    const totalInvested = shares * averagePrice;
    const currentValue = currentPrice ? shares * currentPrice : totalInvested;
    const pnl = currentValue - totalInvested;
    
    const query = `
        INSERT INTO holdings (
            user_id, portfolio_id, symbol, company_name, shares, 
            average_price, current_price, currency, purchase_date,
            broker_source, broker_account_id, instrument_token, isin, exchange, product,
            total_invested, current_value, pnl, notes, tags
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
        -- Must match the partial unique index idx_holdings_unique_manual
        -- (user_id, symbol, broker_source) WHERE plaid_account_id IS NULL;
        -- without the predicate Postgres cannot infer the index and every insert fails.
        ON CONFLICT (user_id, symbol, broker_source) WHERE plaid_account_id IS NULL
        DO UPDATE SET
            shares = holdings.shares + EXCLUDED.shares,
            average_price = ((holdings.total_invested + EXCLUDED.total_invested) / (holdings.shares + EXCLUDED.shares)),
            current_price = EXCLUDED.current_price,
            total_invested = holdings.total_invested + EXCLUDED.total_invested,
            current_value = (holdings.shares + EXCLUDED.shares) * COALESCE(EXCLUDED.current_price, EXCLUDED.average_price),
            pnl = ((holdings.shares + EXCLUDED.shares) * COALESCE(EXCLUDED.current_price, EXCLUDED.average_price)) - (holdings.total_invested + EXCLUDED.total_invested),
            updated_at = CURRENT_TIMESTAMP
        RETURNING *
    `;
    
    return await db.queryOne(query, [
        userId, portfolioId, symbol.toUpperCase(), companyName, shares,
        averagePrice, currentPrice, currency.toUpperCase(), purchaseDate,
        brokerSource, brokerAccountId, instrumentToken, isin, exchange, product,
        totalInvested, currentValue, pnl, notes, tags
    ]);
}

/**
 * Get holding by ID
 * @param {string} userId - User ID (required for security)
 * @param {number} holdingId - Holding ID
 * @returns {Promise<Object|null>} - Holding object or null
 */
async function getHoldingById(userId, holdingId) {
    const query = 'SELECT * FROM holdings WHERE id = $1 AND user_id = $2';
    return await db.queryOne(query, [holdingId, userId]);
}

/**
 * Get holding by user and symbol
 * @param {string} userId - User ID
 * @param {string} symbol - Stock symbol
 * @returns {Promise<Object|null>} - Holding object or null
 */
async function getHoldingBySymbol(userId, symbol) {
    const query = `
        SELECT h.*,
            ${holdingSectorOrNullSql('h')} AS sector,
            ${holdingSectorChoiceSql('h')} AS sector_choice,
            ${holdingAssetTypeSql('h', 'sec')} AS asset_type
        FROM holdings h
        LEFT JOIN securities sec ON sec.id = h.security_id
        WHERE h.user_id = $1 AND h.symbol = $2
        ORDER BY h.created_at DESC
        LIMIT 1
    `;
    return await db.queryOne(query, [userId, symbol.toUpperCase()]);
}

/**
 * Get all holdings for a user
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of holdings
 */
async function getUserHoldings(userId) {
    // Use DISTINCT ON to get only the most recent holding for each unique combination
    // For Plaid: (user_id, symbol, plaid_account_id)
    // For Manual/Kite: (user_id, symbol, broker_source)
    const query = `
        SELECT DISTINCT ON (
            h.user_id, 
            h.symbol, 
            COALESCE(h.plaid_account_id, -1), 
            h.broker_source
        )
            h.*,
            pa.account_name,
            pi.institution_name,
            COALESCE(sec.logo_url, amc.logo_url) AS logo_url,
            -- Sector and asset type, classified exactly as the chat tools do
            -- (src/shared/holding-classification.js). NULL = unknown.
            ${holdingSectorOrNullSql('h')} AS sector,
            ${holdingSectorChoiceSql('h')} AS sector_choice,
            ${holdingAssetTypeSql('h', 'sec')} AS asset_type,
            -- Statements name Indian shares by their depository description
            -- ("AFTER SUB DIVISION ..."); the securities row carries the
            -- exchange's name once the sync or classify has set it.
            CASE WHEN sec.market = 'IN' AND sec.name_source IS NOT NULL AND sec.name IS NOT NULL
                 THEN sec.name END AS display_name
        FROM holdings h
        LEFT JOIN plaid_accounts pa ON h.plaid_account_id = pa.id
        LEFT JOIN plaid_items pi ON pa.plaid_item_id = pi.id
        LEFT JOIN securities sec ON sec.id = h.security_id
        -- Mutual funds show their fund house's logo (migration 018): the house
        -- AMFI lists the scheme under, else a name_pattern match on the name.
        LEFT JOIN mf_schemes ms ON h.product = 'MF' AND ms.isin = h.isin
        LEFT JOIN LATERAL (
            SELECT a.logo_url
            FROM mf_amcs a
            WHERE h.product = 'MF'
              AND a.logo_url IS NOT NULL
              AND (
                lower(a.name) = lower(ms.amc)
                OR (a.name_pattern IS NOT NULL AND h.company_name ~* a.name_pattern)
              )
            ORDER BY (lower(a.name) = lower(ms.amc)) IS TRUE DESC, a.sort_order, a.id
            LIMIT 1
        ) amc ON true
        WHERE h.user_id = $1 AND h.shares > 0
        ORDER BY 
            h.user_id, 
            h.symbol, 
            COALESCE(h.plaid_account_id, -1), 
            h.broker_source,
            h.updated_at DESC,
            h.created_at DESC
    `;
    
    return await db.queryRows(query, [userId]);
}

/**
 * Get holdings for a portfolio
 * @param {string} userId - User ID (required for security)
 * @param {number} portfolioId - Portfolio ID
 * @returns {Promise<Array>} - Array of holdings
 */
async function getPortfolioHoldings(userId, portfolioId) {
    const query = `
        SELECT h.* FROM holdings h
        INNER JOIN portfolios p ON h.portfolio_id = p.id
        WHERE h.portfolio_id = $1 AND h.user_id = $2 AND p.user_id = $2 AND h.shares > 0
        ORDER BY h.symbol ASC
    `;
    
    return await db.queryRows(query, [portfolioId, userId]);
}

/**
 * Update holding
 * @param {string} userId - User ID (required for security)
 * @param {number} holdingId - Holding ID
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object|null>} - Updated holding or null
 */
async function updateHolding(userId, holdingId, updates) {
    const allowedFields = [
        'shares', 'average_price', 'current_price', 'company_name',
        'broker_source', 'broker_account_id', 'instrument_token', 
        'isin', 'exchange', 'product', 'notes', 'tags',
        'day_change', 'day_change_percent'
    ];
    
    const setClause = [];
    const values = [];
    let paramIndex = 1;
    
    // Track if we need to recalculate derived fields
    let needsRecalc = false;
    
    Object.entries(updates).forEach(([key, value]) => {
        if (allowedFields.includes(key) && value !== undefined) {
            setClause.push(`${key} = $${paramIndex}`);
            values.push(value);
            paramIndex++;
            
            if (['shares', 'average_price', 'current_price'].includes(key)) {
                needsRecalc = true;
            }
        }
    });
    
    if (setClause.length === 0) {
        return await getHoldingById(userId, holdingId);
    }
    
    // Add recalculation of derived fields if needed
    if (needsRecalc) {
        setClause.push(`total_invested = shares * average_price`);
        setClause.push(`current_value = shares * COALESCE(current_price, average_price)`);
        setClause.push(`pnl = (shares * COALESCE(current_price, average_price)) - (shares * average_price)`);
    }
    
    values.push(holdingId, userId);
    const query = `
        UPDATE holdings
        SET ${setClause.join(', ')}, updated_at = CURRENT_TIMESTAMP
        WHERE id = $${paramIndex} AND user_id = $${paramIndex + 1}
        RETURNING *
    `;
    
    return await db.queryOne(query, values);
}

/**
 * Update holding by symbol
 * @param {string} userId - User ID
 * @param {string} symbol - Stock symbol
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object|null>} - Updated holding or null
 */
async function updateHoldingBySymbol(userId, symbol, updates) {
    const holding = await getHoldingBySymbol(userId, symbol);
    if (!holding) {
        return null;
    }
    return await updateHolding(userId, holding.id, updates);
}

/**
 * Delete holding
 * @param {string} userId - User ID (required for security)
 * @param {number} holdingId - Holding ID
 * @returns {Promise<boolean>} - True if deleted
 */
async function deleteHolding(userId, holdingId) {
    const query = 'DELETE FROM holdings WHERE id = $1 AND user_id = $2 RETURNING *';
    const result = await db.queryOne(query, [holdingId, userId]);
    return result !== null;
}

/**
 * Delete holding by symbol
 * @param {string} userId - User ID
 * @param {string} symbol - Stock symbol
 * @returns {Promise<boolean>} - True if deleted
 */
async function deleteHoldingBySymbol(userId, symbol) {
    const query = `
        DELETE FROM holdings 
        WHERE user_id = $1 AND symbol = $2
        RETURNING *
    `;
    const result = await db.queryOne(query, [userId, symbol.toUpperCase()]);
    return result !== null;
}

/**
 * Bulk upsert holdings (for broker sync)
 * @param {string} userId - User ID
 * @param {Array} holdings - Array of holding objects
 * @returns {Promise<Array>} - Array of upserted holdings
 */
async function bulkUpsertHoldings(userId, holdings) {
    const results = [];
    
    for (const holding of holdings) {
        const result = await createHolding(userId, holding);
        results.push(result);
    }
    
    return results;
}

/**
 * Delete all holdings for a user from a specific broker
 * @param {string} userId - User ID
 * @param {string} brokerSource - Broker source
 * @returns {Promise<number>} - Number of deleted holdings
 */
async function deleteHoldingsByBroker(userId, brokerSource) {
    const query = `
        DELETE FROM holdings 
        WHERE user_id = $1 AND broker_source = $2
        RETURNING *
    `;
    const result = await db.query(query, [userId, brokerSource]);
    return result.rowCount;
}

/**
 * Get portfolio summary by currency
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Summary by currency
 */
async function getPortfolioSummary(userId) {
    const query = `
        SELECT 
            currency,
            COUNT(*) as total_holdings,
            SUM(shares) as total_shares,
            SUM(total_invested) as total_invested,
            SUM(current_value) as total_value,
            SUM(pnl) as total_pnl,
            CASE 
                WHEN SUM(total_invested) > 0 
                THEN (SUM(pnl) / SUM(total_invested) * 100)
                ELSE 0 
            END as pnl_percentage
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        GROUP BY currency
    `;
    
    return await db.queryRows(query, [userId]);
}

/**
 * Update current prices for holdings
 * @param {string} userId - User ID (required for security)
 * @param {Array} priceUpdates - Array of {symbol, price} objects
 * @returns {Promise<number>} - Number of updated holdings
 */
async function updateCurrentPrices(userId, priceUpdates) {
    let updatedCount = 0;
    
    for (const { symbol, price } of priceUpdates) {
        const query = `
            UPDATE holdings
            SET 
                current_price = $1,
                current_value = shares * $1,
                pnl = (shares * $1) - total_invested,
                updated_at = CURRENT_TIMESTAMP
            WHERE user_id = $2 AND symbol = $3 AND shares > 0
        `;
        
        const result = await db.query(query, [price, userId, symbol.toUpperCase()]);
        updatedCount += result.rowCount;
    }
    
    return updatedCount;
}

// ============================================================================
// EXPORTS
// ============================================================================

/**
 * Save (or clear, with sector null) the sector the user picked for a holding.
 * Kept by ISIN, else symbol, so a statement re-import keeps it.
 * @param {string} userId - User ID
 * @param {Object} holding - holdings row (isin, symbol)
 * @param {string|null} sector - one of STANDARD_SECTORS, or null to clear
 */
async function setHoldingSectorChoice(userId, holding, sector) {
    const key = holdingChoiceKey(holding);
    if (sector == null) {
        await db.query(
            'DELETE FROM holding_sector_choices WHERE user_id = $1 AND holding_key = $2',
            [userId, key]
        );
        return;
    }
    await db.query(
        `INSERT INTO holding_sector_choices (user_id, holding_key, sector)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, holding_key) DO UPDATE SET sector = EXCLUDED.sector, updated_at = now()`,
        [userId, key, sector]
    );
}

module.exports = {
    setHoldingSectorChoice,
    createHolding,
    getHoldingById,
    getHoldingBySymbol,
    getUserHoldings,
    getPortfolioHoldings,
    updateHolding,
    updateHoldingBySymbol,
    deleteHolding,
    deleteHoldingBySymbol,
    bulkUpsertHoldings,
    deleteHoldingsByBroker,
    getPortfolioSummary,
    updateCurrentPrices
};

