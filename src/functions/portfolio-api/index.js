/**
 * Portfolio CRUD API
 * 
 * Simplified portfolio management API for current holdings only.
 * Uses PostgreSQL with connection pooling
 */

const { requestSummary } = require('../../shared/request-log');
const usersModel = require('../../database/models/users');
const portfoliosModel = require('../../database/models/portfolios');
const holdingsModel = require('../../database/models/holdings');
const { STANDARD_SECTORS } = require('../../shared/holding-classification');
const { quoteLinksOf } = require('../../shared/quote-links');
const { formatCurrency } = require('../../shared/constants/currencies');
const {
    ACCOUNT_TYPE_MANUAL,
    displaySymbol,
    isSyntheticSymbol,
} = require('../../shared/holding-classification');

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Create a standardized API response
 * @param {number} statusCode - HTTP status code
 * @param {Object} body - Response body
 * @param {Object} headers - Additional headers
 * @returns {Object} - API Gateway response object
 */
function createResponse(statusCode, body, headers = {}) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
            'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
            ...headers
        },
        body: JSON.stringify(body, null, 2)
    };
}

/**
 * Extract user ID from Clerk authorizer context
 * @param {Object} event - API Gateway event
 * @returns {string} - User ID
 * @throws {Error} If user ID is not found in authorizer context
 */
function getUserId(event) {
    const clerkUserId = event.requestContext?.authorizer?.userId;
    
    if (!clerkUserId) {
        throw new Error('User authentication required. Please provide valid JWT token.');
    }
    
    console.log('Using Clerk user ID from authorizer:', clerkUserId);
    return clerkUserId;
}

/**
 * Validate holding data
 * @param {Object} holdingData - Holding data to validate
 * @returns {Object} - Validation result { isValid, errors }
 */
function validateHoldingData(holdingData) {
    const errors = [];
    
    // Required fields
    const requiredFields = ['symbol', 'shares', 'averagePurchasePrice', 'currency', 'broker'];
    requiredFields.forEach(field => {
        if (!holdingData[field]) {
            errors.push(`Missing required field: ${field}`);
        }
    });
    
    // Data type validation
    if (holdingData.shares && (typeof holdingData.shares !== 'number' || holdingData.shares <= 0)) {
        errors.push('Shares must be a positive number');
    }
    
    if (holdingData.averagePurchasePrice && (typeof holdingData.averagePurchasePrice !== 'number' || holdingData.averagePurchasePrice <= 0)) {
        errors.push('Average purchase price must be a positive number');
    }
    
    if (holdingData.totalInvested && (typeof holdingData.totalInvested !== 'number' || holdingData.totalInvested <= 0)) {
        errors.push('Total invested must be a positive number');
    }
    
    // Currency validation (basic check)
    if (holdingData.currency && typeof holdingData.currency !== 'string') {
        errors.push('Currency must be a string');
    }
    
    return {
        isValid: errors.length === 0,
        errors
    };
}

/**
 * Key of a holding's series in GET /portfolio/sparklines.
 *   sec_<id>   linked to a priced security (nightly market-data job)
 *   mf_<ISIN>  a mutual fund with no security: its daily NAV history
 *   null       nothing records a price history for it
 */
function priceKeyOf(holding) {
    if (holding.security_id != null) return `sec_${holding.security_id}`;
    const isin = typeof holding.isin === 'string' ? holding.isin.trim().toUpperCase() : '';
    if (holding.product === 'MF' && isin) return `mf_${isin}`;
    return null;
}

/** A DATE column (Date at local midnight, or text) as YYYY-MM-DD; null when empty. */
function isoDay(value) {
    if (value == null) return null;
    if (!(value instanceof Date)) return String(value).slice(0, 10);
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/**
 * Transform PostgreSQL holding to API format
 * @param {Object} holding - Database holding object
 * @returns {Object} - API formatted holding
 */
function transformHoldingToAPI(holding) {
    if (!holding) return null;
    
    // Unknown cost is stored as average_price 0 with total_invested and pnl
    // NULL (statement imports and Plaid holdings whose source reports no
    // cost). It is unknown, not a gain of zero: the cost fields are null.
    const averagePrice = parseFloat(holding.average_price);
    const costKnown = Number.isFinite(averagePrice) && averagePrice > 0;
    const shares = parseFloat(holding.shares);
    const totalInvested = !costKnown ? null
        : holding.total_invested != null ? parseFloat(holding.total_invested)
        : Math.round(shares * averagePrice * 100) / 100;
    const currentValue = holding.current_value ? parseFloat(holding.current_value) : null;
    const pnl = !costKnown ? null
        : holding.pnl != null ? parseFloat(holding.pnl)
        : currentValue != null && totalInvested != null ? Math.round((currentValue - totalInvested) * 100) / 100
        : null;
    const pnlPercent = pnl != null && totalInvested > 0
        ? Math.round((pnl / totalInvested) * 10000) / 100
        : null;

    // Name: the exchange's name, the name the source gave, else (funds) the
    // scheme name from AMFI's list or the user's folio.
    const name = holding.display_name || holding.company_name || holding.fund_name || null;

    const result = {
        userId: holding.user_id,
        symbol: holding.symbol,
        // What to show as the headline: the ticker, or a short name when the
        // symbol is an internal code (MF:<code>, BOND:<isin>, a bare ISIN).
        displaySymbol: displaySymbol(holding.symbol, name),
        symbolIsSynthetic: isSyntheticSymbol(holding.symbol),
        name,
        shares,
        costKnown,
        averagePurchasePrice: costKnown ? averagePrice : null,
        currentPrice: holding.current_price ? parseFloat(holding.current_price) : null,
        totalInvested,
        currentValue,
        currency: holding.currency,
        broker: holding.broker_source,
        companyName: name,
        // Company logo from the nightly logos job; null until it finds one.
        logoUrl: holding.logo_url || null,
        notes: holding.notes,
        tags: holding.tags || [],
        lastUpdated: holding.updated_at,
        createdAt: holding.created_at,
        // Optional fields
        exchange: holding.exchange,
        isin: holding.isin,
        instrumentToken: holding.instrument_token,
        product: holding.product,
        pnl,
        pnlPercent,
        dayChange: holding.day_change ? parseFloat(holding.day_change) : null,
        dayChangePercent: holding.day_change_percent ? parseFloat(holding.day_change_percent) : null,
        // Key of this security's series in GET /portfolio/sparklines; null
        // when the holding has no price history (see priceKeyOf).
        priceKey: priceKeyOf(holding),
        // The same value for the same security in every account.
        securityKey: securityKey(holding),
        // Its page on public quote sites, main one first; [] when none is sure.
        quoteLinks: quoteLinksOf(holding),
        // Holdings read from a statement: its date (YYYY-MM-DD), and whether a
        // newer statement leaves the holding out without proof it was sold.
        statementDate: isoDay(holding.statement_date),
        unconfirmed: holding.unconfirmed === true
    };

    // Kind of account, lower snake case; null = not known. Rows a write
    // returns carry only the stored column.
    const accountType = holding.account_type_key !== undefined ? holding.account_type_key : holding.account_type;
    result.accountType = accountType || null;

    // Sector and asset type are on rows that were read with their security
    // (the GET queries); the row a write returns does not carry them.
    // null = unknown (the web words that as "Unclassified").
    if (holding.sector !== undefined) {
        result.sector = holding.sector || null;
    }
    // The sector the user picked (shown when no sector source covers it).
    if (holding.sector_choice !== undefined) {
        result.sectorChoice = holding.sector_choice || null;
    }
    if (holding.asset_type !== undefined) {
        result.assetType = holding.asset_type || null;
    }
    
    // Add Plaid account information if available
    if (holding.broker_source === 'plaid') {
        if (holding.account_name) {
            result.accountName = holding.account_name;
        }
        if (holding.institution_name) {
            result.institutionName = holding.institution_name;
        }
        if (holding.plaid_account_id) {
            result.plaidAccountId = holding.plaid_account_id;
        }
    }
    
    return result;
}

/** Same rule as holdingSecurityKeySql in src/shared/holding-classification.js. */
function securityKey(holding) {
    if (holding.security_id != null) return `sec_${holding.security_id}`;
    const isin = String(holding.isin || '').trim().toUpperCase();
    if (isin) return `isin_${isin}`;
    return `sym_${String(holding.symbol || '').trim().toUpperCase()}`;
}

/**
 * Transform API request to database format
 * @param {Object} apiData - API request data
 * @returns {Object} - Database formatted data
 */
function transformAPIToHolding(apiData) {
    return {
        symbol: apiData.symbol,
        companyName: apiData.companyName || null,
        shares: apiData.shares,
        averagePrice: apiData.averagePurchasePrice,
        currentPrice: apiData.currentPrice || apiData.averagePurchasePrice,
        currency: apiData.currency,
        purchaseDate: apiData.purchaseDate || null,
        brokerSource: apiData.broker || 'manual',
        brokerAccountId: apiData.brokerAccountId || null,
        instrumentToken: apiData.instrumentToken || null,
        isin: apiData.isin || null,
        exchange: apiData.exchange || null,
        product: apiData.product || null,
        notes: apiData.notes || null,
        tags: apiData.tags || [],
        // POST /portfolio is the hand-entry path: the only writer of 'manual'.
        accountType: ACCOUNT_TYPE_MANUAL
    };
}

/**
 * Calculate portfolio summary by currency
 * @param {Array} holdings - Array of holding items
 * @returns {Object} - Portfolio summary
 */
function calculatePortfolioSummary(holdings) {
    if (!Array.isArray(holdings) || holdings.length === 0) {
        return {
            totalHoldings: 0,
            positionsCount: 0,
            securitiesCount: 0,
            costUnknownCount: 0,
            currencies: {},
            totalValue: 0,
            totalInvested: 0,
            totalUnrealizedGainLoss: 0,
            overallGainLossPercentage: 0
        };
    }
    
    // totalValue / totalInvested / totalUnrealizedGainLoss below add native
    // amounts across currencies (kept for older clients only); use the
    // per-currency groups or GET /analytics?action=summary for real totals.
    const summary = {
        // Rows in `holdings`: one per security per account.
        totalHoldings: holdings.length,
        positionsCount: holdings.length,
        // Distinct securities: the same security in two accounts counts once.
        securitiesCount: new Set(holdings.map(h => h.securityKey)).size,
        costUnknownCount: 0,
        currencies: {},
        totalValue: 0,
        totalInvested: 0,
        totalUnrealizedGainLoss: 0,
        lastUpdated: new Date().toISOString()
    };
    
    holdings.forEach(holding => {
        const currency = holding.currency;
        // A holding whose cost is unknown counts in the value only: it is left
        // out of invested and gain (numerator and denominator), never added as
        // a gain of zero.
        const costKnown = holding.costKnown !== false && holding.totalInvested != null;
        const totalInvested = costKnown ? parseFloat(holding.totalInvested) || 0 : 0;
        const currentValue = parseFloat(holding.currentValue || (costKnown ? holding.totalInvested : 0) || 0);
        const unrealizedGainLoss = costKnown ? currentValue - totalInvested : 0;
        
        // Initialize currency group if not exists
        if (!summary.currencies[currency]) {
            summary.currencies[currency] = {
                holdings: [],
                totalShares: 0,
                totalInvested: 0,
                totalValue: 0,
                costKnownValue: 0,
                costUnknownCount: 0,
                unrealizedGainLoss: 0,
                averagePurchasePrice: 0
            };
        }
        
        // Add to currency group
        const group = summary.currencies[currency];
        group.holdings.push(holding);
        group.totalShares += parseFloat(holding.shares);
        group.totalInvested += totalInvested;
        group.totalValue += currentValue;
        group.unrealizedGainLoss += unrealizedGainLoss;
        if (costKnown) {
            group.costKnownValue += currentValue;
        } else {
            group.costUnknownCount += 1;
            summary.costUnknownCount += 1;
        }
        
        // Update totals
        summary.totalInvested += totalInvested;
        summary.totalValue += currentValue;
        summary.totalUnrealizedGainLoss += unrealizedGainLoss;
    });
    
    // Calculate averages and percentages
    Object.values(summary.currencies).forEach(currency => {
        currency.averagePurchasePrice = currency.totalShares > 0 ? 
            currency.totalInvested / currency.totalShares : 0;
        currency.gainLossPercentage = currency.totalInvested > 0 ? 
            (currency.unrealizedGainLoss / currency.totalInvested) * 100 : 0;
    });
    
    // Calculate overall portfolio performance
    summary.overallGainLossPercentage = summary.totalInvested > 0 ? 
        (summary.totalUnrealizedGainLoss / summary.totalInvested) * 100 : 0;
    
    return summary;
}

// ============================================================================
// SPARKLINES
// ============================================================================

const SPARKLINE_DEFAULT_DAYS = 30;
const SPARKLINE_MIN_DAYS = 7;
// Stock history is kept for about 24 months.
const SPARKLINE_MAX_DAYS = 731;
// Longer windows answer with one close per week, so a year stays about 53 points a security.
const SPARKLINE_DAILY_MAX_DAYS = 90;

/** `days` query parameter: 7 to 90, default 30; null when invalid. */
function parseSparklineDays(raw) {
    if (raw == null || raw === '') return SPARKLINE_DEFAULT_DAYS;
    if (!/^\d{1,3}$/.test(String(raw))) return null;
    const days = parseInt(raw, 10);
    return days >= SPARKLINE_MIN_DAYS && days <= SPARKLINE_MAX_DAYS ? days : null;
}

function isoDaysAgo(days, now = new Date()) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
}

/**
 * Closes of the last `days` calendar days for every security the user holds,
 * keyed by the `priceKey` of the GET /portfolio rows. One query. Daily up to
 * 90 days, the last close of each week beyond that (`interval`).
 * @returns {Promise<{days: number, interval: 'day'|'week', series: Object, unavailable: Object}>}
 */
async function getSparklines(userId, days) {
    const weekly = days > SPARKLINE_DAILY_MAX_DAYS;
    const rows = await holdingsModel.getHoldingSparklines(userId, isoDaysAgo(days), weekly);
    const series = {};
    const unavailable = {};
    for (const row of rows) {
        const key = row.price_key;
        const close = parseFloat(row.close);
        if (row.price_date == null || !Number.isFinite(close)) {
            unavailable[key] = 'no_prices';
            continue;
        }
        if (!series[key]) {
            series[key] = { currency: row.currency, points: [] };
        }
        series[key].points.push({ date: String(row.price_date).slice(0, 10), close });
    }
    return { days, interval: weekly ? 'week' : 'day', series, unavailable };
}

// ============================================================================
// CRUD OPERATIONS
// ============================================================================

/**
 * Get all holdings for a user
 * @param {string} userId - User identifier
 * @returns {Promise<Array>} - Array of holding items
 */
async function getUserPortfolio(userId) {
    try {
        if (!userId) {
            throw new Error('UserId is required');
        }
        
        // Check if user exists
        const userExists = await usersModel.userExists(userId);
        if (!userExists) {
            throw new Error(`User ${userId} does not exist. Please create user first.`);
        }
        
        const holdings = await holdingsModel.getUserHoldings(userId);
        
        console.log(`Retrieved ${holdings.length} holdings for user ${userId}`);
        return holdings.map(transformHoldingToAPI);
        
    } catch (error) {
        console.error('Error retrieving user portfolio:', error);
        throw error;
    }
}

/**
 * Upsert a holding (create or update)
 * @param {string} userId - User identifier
 * @param {Object} holdingData - Holding data
 * @returns {Promise<Object>} - Saved holding item
 */
async function upsertHolding(userId, holdingData) {
    try {
        // Validate inputs
        if (!userId) {
            throw new Error('UserId is required');
        }
        
        // Validate holding data
        const validation = validateHoldingData(holdingData);
        if (!validation.isValid) {
            throw new Error(`Invalid holding data: ${validation.errors.join(', ')}`);
        }
        
        // Check if user exists
        const userExists = await usersModel.userExists(userId);
        if (!userExists) {
            throw new Error(`User ${userId} does not exist. Please create user first.`);
        }
        
        // Get or create default portfolio
        const portfolio = await portfoliosModel.getOrCreateDefaultPortfolio(userId);
        
        // Transform and create holding
        const holdingDataForDb = transformAPIToHolding(holdingData);
        holdingDataForDb.portfolioId = portfolio.id;
        
        const holding = await holdingsModel.createHolding(userId, holdingDataForDb);
        if (!holding) {
            // The symbol is already held under this broker name by a connection.
            throw new Error('Invalid holding data: this holding already comes from a connection; choose another broker name');
        }
        
        console.log(`Holding upserted successfully: ${holding.symbol} for user ${userId}`);
        return transformHoldingToAPI(holding);
        
    } catch (error) {
        console.error('Error upserting holding:', error);
        throw error;
    }
}

/** A holding the user typed in (not written by a link, a broker or a statement). */
function isTypedIn(holding) {
    return holding.plaid_account_id == null && holding.account_type === ACCOUNT_TYPE_MANUAL;
}

/**
 * Update a specific holding
 * @param {string} userId - User identifier
 * @param {string} symbol - Stock symbol
 * @param {Object} updateData - Data to update
 * @returns {Promise<Object>} - Updated holding item
 */
async function updateHolding(userId, symbol, updateData) {
    try {
        if (!userId || !symbol) {
            throw new Error('UserId and symbol are required');
        }
        
        // Get current holding
        const currentHolding = await holdingsModel.getHoldingBySymbol(userId, symbol);
        if (!currentHolding) {
            throw new Error('Holding not found');
        }
        // Units, prices and names of a linked or statement holding come from
        // its source: an edit here would be undone by the next sync, and until
        // then the total would be wrong. Notes, tags and the sector stay editable.
        // The edit form sends every field back, so only a value that really
        // differs from the stored one counts as a change.
        const SOURCE_FIELDS = {
            shares: 'shares', averagePurchasePrice: 'average_price', currentPrice: 'current_price',
            companyName: 'company_name', broker: 'broker_source'
        };
        const changesSourceField = Object.entries(SOURCE_FIELDS).some(([field, column]) => {
            const next = updateData[field];
            if (next === undefined) return false;
            const stored = currentHolding[column];
            const numeric = field !== 'companyName' && field !== 'broker';
            return numeric
                ? Math.abs(Number(next) - Number(stored == null ? 0 : stored)) > 1e-8
                : String(next == null ? '' : next).trim() !== String(stored == null ? '' : stored).trim();
        });
        if (!isTypedIn(currentHolding) && changesSourceField) {
            throw new Error('Holding is kept up to date by its connection and cannot be edited here');
        }
        if (!isTypedIn(currentHolding)) {
            // Unchanged copies of the source's own fields are not written back.
            updateData = { notes: updateData.notes, tags: updateData.tags, sector: updateData.sector };
        }
        
        // Map API fields to database fields
        const dbUpdates = {};
        if (updateData.shares !== undefined) dbUpdates.shares = updateData.shares;
        if (updateData.averagePurchasePrice !== undefined) dbUpdates.average_price = updateData.averagePurchasePrice;
        if (updateData.currentPrice !== undefined) dbUpdates.current_price = updateData.currentPrice;
        if (updateData.companyName !== undefined) dbUpdates.company_name = updateData.companyName;
        if (updateData.notes !== undefined) dbUpdates.notes = updateData.notes;
        if (updateData.tags !== undefined) dbUpdates.tags = updateData.tags;
        if (updateData.broker !== undefined) dbUpdates.broker_source = updateData.broker;
        
        // { sector: '<standard sector>' } saves the user's pick for a holding no
        // sector source covers; { sector: null } clears it.
        if (updateData.sector !== undefined) {
            const sector = updateData.sector;
            if (sector !== null && !STANDARD_SECTORS.includes(sector)) {
                throw new Error(`Invalid sector. Use one of: ${STANDARD_SECTORS.join(', ')}`);
            }
            await holdingsModel.setHoldingSectorChoice(userId, currentHolding, sector);
        }

        if (Object.keys(dbUpdates).length > 0) {
            await holdingsModel.updateHolding(userId, currentHolding.id, dbUpdates);
        }
        
        console.log(`Holding updated: ${symbol} for user ${userId}`);
        return transformHoldingToAPI(await holdingsModel.getHoldingBySymbol(userId, symbol));
        
    } catch (error) {
        console.error('Error updating holding:', error);
        throw error;
    }
}

/**
 * Delete a holding
 * @param {string} userId - User identifier
 * @param {string} symbol - Stock symbol
 * @returns {Promise<Object>} - Deleted holding item
 */
async function deleteHolding(userId, symbol) {
    try {
        if (!userId || !symbol) {
            throw new Error('UserId and symbol are required');
        }
        
        // Only a holding typed in by hand can be deleted here. One that a
        // connection or a statement wrote would come back on the next sync.
        const holding = await holdingsModel.getHoldingBySymbol(userId, symbol, { typedInOnly: true });
        if (!holding) {
            const linked = await holdingsModel.getHoldingBySymbol(userId, symbol);
            throw new Error(linked
                ? 'Holding is kept up to date by its connection and cannot be deleted here'
                : 'Holding not found');
        }
        
        // Delete from database
        await holdingsModel.deleteHoldingBySymbol(userId, symbol);
        
        console.log(`Holding deleted: ${symbol} for user ${userId}`);
        return transformHoldingToAPI(holding);
        
    } catch (error) {
        console.error('Error deleting holding:', error);
        throw error;
    }
}

/**
 * Get a specific holding
 * @param {string} userId - User identifier
 * @param {string} symbol - Stock symbol
 * @returns {Promise<Object|null>} - Holding item or null if not found
 */
async function getHolding(userId, symbol) {
    try {
        if (!userId || !symbol) {
            throw new Error('UserId and symbol are required');
        }
        
        const holding = await holdingsModel.getHoldingBySymbol(userId, symbol);
        return transformHoldingToAPI(holding);
        
    } catch (error) {
        console.error('Error retrieving holding:', error);
        throw error;
    }
}

// ============================================================================
// MAIN HANDLER
// ============================================================================

/**
 * GET /portfolio/sparklines has its own API Gateway resource. The path is
 * checked too, so the route also works where only /portfolio/{symbol} is
 * mapped (no holding can be named "sparklines": symbols are upper-cased).
 */
function isSparklinesRequest(event) {
    if (event.resource === '/portfolio/sparklines') return true;
    const path = String(event.path || event.rawPath || '');
    return /\/portfolio\/sparklines\/?$/.test(path) || event.pathParameters?.symbol === 'sparklines';
}

exports.handler = async (event) => {
    console.log('Received event (summary):', JSON.stringify(requestSummary(event)));
    
    try {
        // Handle CORS preflight requests
        if (event.httpMethod === 'OPTIONS') {
            return createResponse(200, { message: 'CORS preflight successful' });
        }
        
        // Extract user ID
        let userId;
        try {
            userId = getUserId(event);
        } catch (error) {
            return createResponse(401, {
                error: 'Unauthorized',
                message: error.message
            });
        }
        
        // Parse request body
        let body = {};
        if (event.body) {
            try {
                body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
            } catch (error) {
                return createResponse(400, {
                    error: 'Invalid JSON',
                    message: 'Request body must be valid JSON'
                });
            }
        }
        
        // Route based on HTTP method and path
        const httpMethod = event.httpMethod;
        const path = event.path || event.rawPath || '';
        const pathParameters = event.pathParameters || {};
        
        let result;
        let includeSummary = false;
        
        // Check if summary is requested
        if (event.queryStringParameters && event.queryStringParameters.summary === 'true') {
            includeSummary = true;
        }
        
        switch (httpMethod) {
            case 'GET':
                if (isSparklinesRequest(event)) {
                    // GET /portfolio/sparklines?days=30
                    const days = parseSparklineDays(event.queryStringParameters?.days);
                    if (days == null) {
                        return createResponse(400, {
                            error: 'Bad Request',
                            message: `days must be a whole number from ${SPARKLINE_MIN_DAYS} to ${SPARKLINE_MAX_DAYS}`
                        });
                    }
                    // The contract's own shape, not the { success, data } envelope.
                    return createResponse(200, await getSparklines(userId, days));
                } else if (pathParameters.symbol) {
                    // GET /portfolio/{symbol}
                    result = await getHolding(userId, pathParameters.symbol);
                    if (!result) {
                        return createResponse(404, {
                            error: 'Not Found',
                            message: `Holding ${pathParameters.symbol} not found`
                        });
                    }
                } else {
                    // GET /portfolio
                    result = await getUserPortfolio(userId);
                    
                    // Add portfolio summary if requested
                    if (includeSummary) {
                        const summary = calculatePortfolioSummary(result);
                        result = {
                            holdings: result,
                            summary: summary
                        };
                    }
                }
                break;
                
            case 'POST':
                // POST /portfolio
                if (!body.symbol) {
                    return createResponse(400, {
                        error: 'Bad Request',
                        message: 'Symbol is required'
                    });
                }
                result = await upsertHolding(userId, body);
                break;
                
            case 'PUT':
                // PUT /portfolio/{symbol}
                if (!pathParameters.symbol) {
                    return createResponse(400, {
                        error: 'Bad Request',
                        message: 'Symbol is required in path'
                    });
                }
                result = await updateHolding(userId, pathParameters.symbol, body);
                break;
                
            case 'DELETE':
                // DELETE /portfolio/{symbol}
                if (!pathParameters.symbol) {
                    return createResponse(400, {
                        error: 'Bad Request',
                        message: 'Symbol is required in path'
                    });
                }
                result = await deleteHolding(userId, pathParameters.symbol);
                break;
                
            default:
                return createResponse(405, {
                    error: 'Method Not Allowed',
                    message: `HTTP method ${httpMethod} is not supported`
                });
        }
        
        // Return success response
        return createResponse(200, {
            success: true,
            data: result,
            timestamp: new Date().toISOString(),
            userId: userId
        });
        
    } catch (error) {
        console.error('Error in portfolio API:', error);
        
        // Determine appropriate HTTP status code
        let statusCode = 500;
        if (error.message.includes('kept up to date by its connection')) {
            statusCode = 409;
        } else if (error.message.includes('not found') || error.message.includes('Not Found')) {
            statusCode = 404;
        } else if (error.message.includes('required') || error.message.includes('Invalid')) {
            statusCode = 400;
        } else if (error.message.includes('Unauthorized')) {
            statusCode = 401;
        }
        
        return createResponse(statusCode, {
            error: 'Portfolio API Error',
            // 4xx messages are our own validation/auth text; never echo 5xx internals
            message: statusCode < 500 ? error.message : 'Something went wrong. Please try again.',
            timestamp: new Date().toISOString()
        });
    }
};

// Exposed for unit tests only.
exports._internals = { transformHoldingToAPI, calculatePortfolioSummary, parseSparklineDays, updateHolding };
