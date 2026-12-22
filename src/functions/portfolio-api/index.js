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
const { formatCurrency } = require('../../shared/constants/currencies');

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
 * Transform PostgreSQL holding to API format
 * @param {Object} holding - Database holding object
 * @returns {Object} - API formatted holding
 */
function transformHoldingToAPI(holding) {
    if (!holding) return null;
    
    const result = {
        userId: holding.user_id,
        symbol: holding.symbol,
        shares: parseFloat(holding.shares),
        averagePurchasePrice: parseFloat(holding.average_price),
        currentPrice: holding.current_price ? parseFloat(holding.current_price) : null,
        totalInvested: holding.total_invested ? parseFloat(holding.total_invested) : null,
        currentValue: holding.current_value ? parseFloat(holding.current_value) : null,
        currency: holding.currency,
        broker: holding.broker_source,
        companyName: holding.display_name || holding.company_name,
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
        pnl: holding.pnl ? parseFloat(holding.pnl) : null,
        dayChange: holding.day_change ? parseFloat(holding.day_change) : null,
        dayChangePercent: holding.day_change_percent ? parseFloat(holding.day_change_percent) : null
    };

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
        tags: apiData.tags || []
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
            currencies: {},
            totalValue: 0,
            totalInvested: 0,
            totalUnrealizedGainLoss: 0,
            overallGainLossPercentage: 0
        };
    }
    
    const summary = {
        totalHoldings: holdings.length,
        currencies: {},
        totalValue: 0,
        totalInvested: 0,
        totalUnrealizedGainLoss: 0,
        lastUpdated: new Date().toISOString()
    };
    
    holdings.forEach(holding => {
        const currency = holding.currency;
        const totalInvested = parseFloat(holding.totalInvested || 0);
        const currentValue = parseFloat(holding.currentValue || holding.totalInvested || 0);
        const unrealizedGainLoss = currentValue - totalInvested;
        
        // Initialize currency group if not exists
        if (!summary.currencies[currency]) {
            summary.currencies[currency] = {
                holdings: [],
                totalShares: 0,
                totalInvested: 0,
                totalValue: 0,
                unrealizedGainLoss: 0,
                averagePurchasePrice: 0
            };
        }
        
        // Add to currency group
        summary.currencies[currency].holdings.push(holding);
        summary.currencies[currency].totalShares += parseFloat(holding.shares);
        summary.currencies[currency].totalInvested += totalInvested;
        summary.currencies[currency].totalValue += currentValue;
        summary.currencies[currency].unrealizedGainLoss += unrealizedGainLoss;
        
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
        
        console.log(`Holding upserted successfully: ${holding.symbol} for user ${userId}`);
        return transformHoldingToAPI(holding);
        
    } catch (error) {
        console.error('Error upserting holding:', error);
        throw error;
    }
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
        
        // Get the holding before deletion
        const holding = await holdingsModel.getHoldingBySymbol(userId, symbol);
        if (!holding) {
            throw new Error('Holding not found');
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
                if (pathParameters.symbol) {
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
        if (error.message.includes('not found') || error.message.includes('Not Found')) {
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
exports._internals = { transformHoldingToAPI, updateHolding };
