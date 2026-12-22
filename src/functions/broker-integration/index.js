/**
 * Kite (Zerodha) Broker Integration API
 * 
 * Handles OAuth flow and portfolio synchronization for Kite Connect API
 * Uses PostgreSQL for data persistence
 */

const usersModel = require('../../database/models/users');
const portfoliosModel = require('../../database/models/portfolios');
const holdingsModel = require('../../database/models/holdings');
const brokersModel = require('../../database/models/brokers');
const axios = require('axios');
const crypto = require('crypto');
const Joi = require('joi');
const { getSecrets } = require('../../shared/secrets');
const { ACCOUNT_TYPE_DEMAT } = require('../../shared/holding-classification');

// Kite Connect API configuration
const KITE_CONFIG = {
    baseUrl: 'https://api.kite.trade',
    loginUrl: 'https://kite.trade/connect/login',
    apiKey: process.env.KITE_API_KEY,
    // Filled by loadBrokerSecrets() on the first request (SSM at runtime).
    apiSecret: process.env.KITE_API_SECRET,
    redirectUrl: process.env.KITE_REDIRECT_URL || 'https://capitalpulse.app/auth/kite/callback'
};

// Rate limiting configuration
const RATE_LIMIT_DELAY = 100; // 100ms between requests
const MAX_RETRIES = 3;
const RETRY_DELAY = 2000; // 2 seconds between retries

// Encryption key for storing tokens (must be 32 bytes for AES-256).
// KITE_API_SECRET and TOKEN_ENCRYPTION_KEY are read from SSM at runtime
// (src/shared/secrets.js) and are no longer Lambda env vars.
let ENCRYPTION_KEY = null;

async function loadBrokerSecrets() {
    if (ENCRYPTION_KEY) return;
    const secrets = await getSecrets(['TOKEN_ENCRYPTION_KEY'], { optional: ['KITE_API_SECRET'] });
    const key = Buffer.from(secrets.TOKEN_ENCRYPTION_KEY, 'hex');
    if (key.length !== 32) {
        throw new Error(
            `TOKEN_ENCRYPTION_KEY must be exactly 32 bytes (64 hex characters). ` +
            `Current length: ${key.length} bytes. ` +
            `Generate a valid key with: openssl rand -hex 32`
        );
    }
    KITE_CONFIG.apiSecret = secrets.KITE_API_SECRET;
    ENCRYPTION_KEY = key;
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Create a standardized API response
 */
function createResponse(statusCode, body, headers = {}) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
            'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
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
function extractUserId(event) {
    const clerkUserId = event.requestContext?.authorizer?.userId;
    
    if (!clerkUserId) {
        throw new Error('User authentication required. Please provide valid JWT token.');
    }
    
    console.log('Using Clerk user ID from authorizer:', clerkUserId);
    return clerkUserId;
}

/**
 * Encrypt sensitive data for storage
 */
function encrypt(text) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return iv.toString('hex') + ':' + encrypted;
}

/**
 * Decrypt sensitive data
 */
function decrypt(encryptedData) {
    const textParts = encryptedData.split(':');
    const iv = Buffer.from(textParts.shift(), 'hex');
    const encryptedText = textParts.join(':');
    const decipher = crypto.createDecipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
}

/**
 * Generate a secure state parameter for OAuth
 */
function generateState(userId, brokerType = 'kite') {
    const timestamp = Date.now();
    const randomString = crypto.randomBytes(16).toString('hex');
    return Buffer.from(`${userId}:${timestamp}:${randomString}:${brokerType}`).toString('base64');
}

/**
 * Validate and extract state parameter
 */
function validateState(state) {
    if (!state || state.trim() === '') {
        throw new Error('State parameter is required for secure OAuth flow');
    }
    
    try {
        const decoded = Buffer.from(state, 'base64').toString('utf8');
        const [userId, timestamp, randomString, brokerType] = decoded.split(':');
        
        if (!userId || !timestamp || !randomString) {
            throw new Error('State parameter format is invalid');
        }
        
        // Check if state is not older than 10 minutes
        const stateAge = Date.now() - parseInt(timestamp);
        if (stateAge > 10 * 60 * 1000) {
            throw new Error('State parameter expired (session timeout)');
        }
        
        return { 
            userId, 
            timestamp, 
            randomString, 
            brokerType: brokerType || 'kite'
        };
    } catch (error) {
        if (error.message.includes('State parameter')) {
            throw error;
        }
        throw new Error('Invalid state parameter format');
    }
}

/**
 * Delay execution for rate limiting
 */
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Make authenticated request to Kite API with retry logic
 */
async function makeKiteRequest(endpoint, accessToken, options = {}) {    // Validate inputs
    if (!accessToken || accessToken.trim() === '') {
        throw new Error('Access token is required');
    }
    
    if (!KITE_CONFIG.apiKey) {
        throw new Error('Kite API key is not configured');
    }
    
    const authHeader = `token ${KITE_CONFIG.apiKey}:${accessToken}`;
    
    const config = {
        method: 'GET',
        url: `${KITE_CONFIG.baseUrl}${endpoint}`,
        headers: {
            'Authorization': authHeader,
            'X-Kite-Version': '3',
            'User-Agent': 'Portfolio-AI-Backend/1.0.0'
        },
        timeout: 10000,
        ...options
    };

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const response = await axios(config);
            return response.data;
        } catch (error) {
            console.error(`Kite API request failed (attempt ${attempt}/${MAX_RETRIES}):`, error.message);
            
            if (error.response) {
                const status = error.response.status;
                const responseData = error.response.data;
                
                // Log detailed error for auth failures
                if (status === 401 || status === 403) {
                    console.error('Kite API authentication error details:', {
                        status,
                        error_type: responseData?.error_type,
                        message: responseData?.message,
                        data: responseData,
                        endpoint
                    });
                    
                    // Check for specific Kite error types
                    if (responseData?.error_type === 'TokenException' || 
                        responseData?.error_type === 'InvalidSessionException' ||
                        responseData?.message?.includes('token') ||
                        responseData?.message?.includes('session')) {
                        throw new Error('Kite access token has expired. Kite tokens expire daily around 7:30-8:30 AM IST. Please reconnect your Kite account.');
                    }
                    
                    throw new Error(`Kite authentication failed (${status}). ${responseData?.message || responseData?.error_type || 'Token may have expired. Please reconnect your Kite account.'}`);
                }
                
                // Don't retry on client errors (except rate limits)
                if (status >= 400 && status < 500 && status !== 429) {
                    throw new Error(`Kite API error (${status}): ${responseData?.message || responseData?.error_type || error.message}`);
                }
            }
            
            // Retry on network errors and rate limits
            if (attempt < MAX_RETRIES) {
                await delay(RETRY_DELAY * attempt);
                continue;
            }
            
            throw error;
        }
    }
}

/**
 * Total shares Kite reports for a holding. `quantity` is only the settled
 * part; shares bought in the last session sit in `t1_quantity` and margin
 * (MTF) shares in `mtf.quantity`. Using `quantity` alone dropped recent buys.
 */
function kiteHoldingShares(kiteHolding) {
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return n(kiteHolding.quantity) + n(kiteHolding.t1_quantity) + n(kiteHolding.mtf?.quantity);
}

/**
 * Transform Kite holding to our database schema
 */
function transformKiteHolding(kiteHolding) {
    // Map common Kite instruments to standard symbols
    const symbolMapping = {
        'RELIANCE': 'RELIANCE.NS',
        'TCS': 'TCS.NS',
        'HDFCBANK': 'HDFCBANK.NS',
        'INFY': 'INFY.NS',
        'ICICIBANK': 'ICICIBANK.NS'
    };

    // BSE-only scrips need the .BO suffix or the price job looks them up on NSE.
    const suffix = kiteHolding.exchange === 'BSE' ? '.BO' : '.NS';
    const symbol = (suffix === '.NS' && symbolMapping[kiteHolding.tradingsymbol])
        || `${kiteHolding.tradingsymbol}${suffix}`;
    
    return {
        symbol,
        companyName: kiteHolding.tradingsymbol,
        shares: kiteHoldingShares(kiteHolding),
        averagePrice: kiteHolding.average_price || 0,
        currentPrice: kiteHolding.last_price || kiteHolding.average_price || 0,
        currency: 'INR',
        brokerSource: 'kite',
        // Kite holdings are the delivery holdings of the user's demat account.
        accountType: ACCOUNT_TYPE_DEMAT,
        exchange: kiteHolding.exchange || 'NSE',
        instrumentToken: kiteHolding.instrument_token ? String(kiteHolding.instrument_token) : null,
        isin: kiteHolding.isin,
        product: kiteHolding.product,
        dayChange: kiteHolding.day_change || 0,
        dayChangePercent: kiteHolding.day_change_percentage || 0
    };
}

// ============================================================================
// VALIDATION SCHEMAS
// ============================================================================

const authRequestSchema = Joi.object({
    redirectUrl: Joi.string().uri().optional()
});

const callbackRequestSchema = Joi.object({
    request_token: Joi.string().required(),
    state: Joi.string().allow('', null).optional()
});

// ============================================================================
// BROKER INTEGRATION FUNCTIONS
// ============================================================================

/**
 * Initiate broker OAuth flow
 */
async function initiateAuth(event) {
    try {
        const userId = extractUserId(event);
        
        // Validate request body
        const body = event.body ? JSON.parse(event.body) : {};
        const { error, value } = authRequestSchema.validate(body);
        if (error) {
            return createResponse(400, {
                error: 'Invalid request',
                details: error.details[0].message
            });
        }

        // Extract broker type from path or default to kite
        const path = event.path || event.rawPath || '';
        const brokerType = path.includes('/broker/kite/') ? 'kite' : 'kite';

        // Generate state parameter for security
        const state = generateState(userId, brokerType);
        
        return await initiateKiteAuth(userId, state);
        
    } catch (error) {
        console.error('Error initiating auth:', error);
        return createResponse(500, {
            error: 'Failed to initiate authentication'
        });
    }
}

/**
 * Initiate Kite OAuth flow
 */
async function initiateKiteAuth(userId, state) {
    try {
        // Build Kite OAuth URL
        const authUrl = new URL(KITE_CONFIG.loginUrl);
        authUrl.searchParams.set('api_key', KITE_CONFIG.apiKey);
        authUrl.searchParams.set('v', '3');
        authUrl.searchParams.set('state', state);
        
        return createResponse(200, {
            success: true,
            brokerType: 'kite',
            authUrl: authUrl.toString(),
            state,
            redirectUrl: KITE_CONFIG.redirectUrl,
            message: 'Redirect user to authUrl to complete Kite authorization'
        });
        
    } catch (error) {
        console.error('Error initiating Kite auth:', error);
        throw error;
    }
}

/**
 * Handle OAuth callback specifically for Kite Connect
 */
async function handleKiteSpecificCallback(event) {
    try {
        // Parse request body
        let body = {};
        if (event.body) {
            try {
                body = JSON.parse(event.body);
            } catch (parseError) {
                return createResponse(400, {
                    error: 'Invalid JSON in request body',
                    details: parseError.message
                });
            }
        }
        
        // Also check query parameters
        const queryParams = event.queryStringParameters || {};
        const combinedParams = { ...body, ...queryParams };
        
        // Validate request
        const { error, value } = callbackRequestSchema.validate(combinedParams);
        if (error) {
            return createResponse(400, {
                error: 'Invalid callback request',
                details: error.details[0].message
            });
        }

        const { request_token, state } = value;
        
        // Extract user ID from JWT (via authorizer context)
        let userId = extractUserId(event);
        
        // If extraction fails, try state parameter as fallback
        if (!userId && state && state.trim() !== '') {
            try {
                const stateData = validateState(state);
                userId = stateData.userId;
            } catch (stateError) {
                console.warn('State validation failed:', stateError.message);
            }
        }
        
        // Final check
        if (!userId) {
            return createResponse(400, {
                error: 'User identification required',
                details: 'Valid JWT token or state parameter must be provided'
            });
        }
        
        return await handleKiteCallback(userId, request_token, state);
        
    } catch (error) {
        console.error('Error handling Kite callback:', error);
        return createResponse(500, {
            error: 'Failed to complete Kite authentication'
        });
    }
}

/**
 * Handle OAuth callback from Kite
 */
async function handleKiteCallback(userId, requestToken, state) {
    try {
        // Validate Kite configuration
        if (!KITE_CONFIG.apiKey || !KITE_CONFIG.apiSecret) {
            return createResponse(500, {
                error: 'Kite API configuration missing',
                details: 'Kite API key or secret is not configured'
            });
        }
        
        if (!requestToken) {
            return createResponse(400, {
                error: 'Missing request token',
                details: 'Request token is required for Kite authentication'
            });
        }
        
        // Exchange request token for access token
        const tokenData = {
            api_key: KITE_CONFIG.apiKey,
            request_token: requestToken,
            checksum: crypto
                .createHash('sha256')
                .update(KITE_CONFIG.apiKey + requestToken + KITE_CONFIG.apiSecret)
                .digest('hex')
        };
        
        const tokenResponse = await axios.post(
            `${KITE_CONFIG.baseUrl}/session/token`,
            tokenData,
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                timeout: 10000
            }
        );
        
        const { access_token, user_id, user_name, email } = tokenResponse.data.data;
        
        // Validate we got required data from Kite
        if (!access_token) {
            throw new Error('No access token received from Kite API');
        }
        
        // Check if user exists in database
        const user = await usersModel.getUserById(userId);
        if (!user) {
            throw new Error(`User ${userId} does not exist. Please create user account first.`);
        }
        
        // Encrypt and store the access token
        const encryptedToken = encrypt(access_token);
        
        await brokersModel.connectBroker(userId, 'kite', {
            accessTokenEncrypted: encryptedToken,
            brokerUserId: user_id || null,
            brokerUserName: user_name || null,
            brokerEmail: email || null
        });
        
        console.log(`Kite account connected for user ${userId}, Kite user: ${user_name}`);
        
        return createResponse(200, {
            success: true,
            brokerType: 'kite',
            message: 'Kite account connected successfully',
            broker: {
                kiteUserId: user_id || null,
                userName: user_name || null,
                email: email || null,
                connectedAt: new Date().toISOString()
            }
        });
        
    } catch (error) {
        console.error('Error handling Kite callback:', error);
        
        if (error.response) {
            const status = error.response.status;
            const responseData = error.response.data;
            
            if (status === 403) {
                return createResponse(400, {
                    error: 'Kite authentication failed',
                    details: 'Invalid API credentials or request token',
                    kiteError: responseData?.message || responseData?.error_type || 'Unknown error'
                });
            }
            
            if (status === 400) {
                return createResponse(400, {
                    error: 'Invalid Kite request',
                    details: responseData?.message || 'Bad request to Kite API'
                });
            }
        }
        
        throw error;
    }
}

/**
 * Fetch and sync holdings from Kite
 */
/**
 * Check if Kite access token might be expired
 * Kite tokens expire daily around 7:30-8:30 AM IST
 * @param {Date|string} connectedAt - Connection timestamp
 * @returns {Object} - {isExpired: boolean, hoursSinceConnection: number}
 */
function checkTokenExpiry(connectedAt) {
    if (!connectedAt) {
        return { isExpired: true, hoursSinceConnection: null, message: 'Connection timestamp not available' };
    }
    
    const connectionTime = new Date(connectedAt);
    const now = new Date();
    const hoursSinceConnection = (now - connectionTime) / (1000 * 60 * 60);
    
    // Check if connection was before today's market open (8:30 AM IST = 3:00 AM UTC)
    // Also check if more than 24 hours have passed
    const isExpired = hoursSinceConnection > 24 || 
                      (now.getDate() !== connectionTime.getDate() && now.getHours() >= 3);
    
    return {
        isExpired,
        hoursSinceConnection: Math.round(hoursSinceConnection * 10) / 10,
        connectionTime: connectionTime.toISOString(),
        currentTime: now.toISOString()
    };
}

async function syncHoldings(event) {
    try {
        const userId = extractUserId(event);
        
        // Get broker connection
        const brokerConnection = await brokersModel.getBrokerConnection(userId, 'kite');
        
        if (!brokerConnection || !brokerConnection.connected) {
            return createResponse(400, {
                error: 'Kite account not connected',
                message: 'Please connect your Kite account first'
            });
        }
        
        if (!brokerConnection.access_token_encrypted) {
            console.error('No encrypted access token found in broker connection');
            return createResponse(400, {
                error: 'Access token not found',
                message: 'Please reconnect your Kite account'
            });
        }
        
        // Check if token might be expired
        // Kite access tokens expire daily around 7:30-8:30 AM IST
        const expiryCheck = checkTokenExpiry(brokerConnection.connected_at);
        if (expiryCheck.isExpired) {
            console.error('Kite token likely expired:', expiryCheck);
            return createResponse(400, {
                error: 'Kite access token expired',
                message: 'Kite access tokens expire daily around 7:30-8:30 AM IST. Please reconnect your Kite account.',
                details: {
                    connectedAt: expiryCheck.connectionTime,
                    hoursSinceConnection: expiryCheck.hoursSinceConnection,
                    requiresReconnection: true
                }
            });
        }
        
        // Decrypt access token
        let accessToken;
        try {
            accessToken = decrypt(brokerConnection.access_token_encrypted);
            if (!accessToken || accessToken.trim() === '') {
                throw new Error('Decrypted token is empty');
            }
        } catch (decryptError) {
            console.error('Failed to decrypt access token:', decryptError.message);
            console.error('Encrypted token length:', brokerConnection.access_token_encrypted?.length);
            throw new Error('Failed to decrypt access token. Please reconnect your Kite account.');
        }
        
        // Validate API key is configured
        if (!KITE_CONFIG.apiKey) {
            console.error('KITE_API_KEY is not configured');
            throw new Error('Kite API key is not configured');
        }
        
        // Fetch holdings from Kite
        const kiteResponse = await makeKiteRequest('/portfolio/holdings', accessToken);
        
        if (!kiteResponse || !kiteResponse.data || !Array.isArray(kiteResponse.data)) {
            console.error('Invalid Kite API response structure');
            throw new Error('Invalid response from Kite API - expected array in data field');
        }
        
        const kiteHoldings = kiteResponse.data;
        
        // Get or create default portfolio
        const portfolio = await portfoliosModel.getOrCreateDefaultPortfolio(userId);
        
        // Delete existing Kite holdings
        await holdingsModel.deleteHoldingsByBroker(userId, 'kite');
        
        // Transform and store holdings
        const syncedHoldings = [];
        const errors = [];
        
        for (const kiteHolding of kiteHoldings) {
            try {
                // Skip holdings with zero quantity
                if (kiteHoldingShares(kiteHolding) <= 0) {
                    continue;
                }
                
                const holdingData = transformKiteHolding(kiteHolding);
                holdingData.portfolioId = portfolio.id;
                
                const holding = await holdingsModel.createHolding(userId, holdingData);
                syncedHoldings.push(holding);
                
                // Rate limiting
                await delay(RATE_LIMIT_DELAY);
                
            } catch (error) {
                console.error(`Error processing holding ${kiteHolding.tradingsymbol}:`, error);
                errors.push({
                    symbol: kiteHolding.tradingsymbol,
                    error: 'Failed to sync this holding'
                });
            }
        }
        
        // Update last sync time
        await brokersModel.updateLastSync(userId, 'kite');
        
        return createResponse(200, {
            success: true,
            message: 'Holdings synced successfully',
            data: {
                totalHoldings: syncedHoldings.length,
                errors: errors.length > 0 ? errors : undefined,
                lastSyncAt: new Date().toISOString()
            }
        });
        
    } catch (error) {
        console.error('Error syncing holdings:', error);
        return createResponse(500, {
            error: 'Failed to sync holdings'
        });
    }
}

/**
 * Get broker connection status
 */
async function getBrokerStatus(event) {
    try {
        const userId = extractUserId(event);
        
        // Get broker status summary
        const statusSummary = await brokersModel.getBrokerStatusSummary(userId);
        
        return createResponse(200, {
            success: true,
            ...statusSummary
        });
        
    } catch (error) {
        console.error('Error getting broker status:', error);
        return createResponse(500, {
            error: 'Failed to get broker status'
        });
    }
}

/**
 * Disconnect Kite broker
 */
async function disconnectBroker(event) {
    try {
        const userId = extractUserId(event);
        
        // Get broker connection first to check if exists
        const brokerConnection = await brokersModel.getBrokerConnection(userId, 'kite');
        
        if (!brokerConnection) {
            return createResponse(404, {
                error: 'No Kite account found',
                message: 'User does not have a Kite connection to disconnect'
            });
        }
        
        // Check if already disconnected
        if (!brokerConnection.connected) {
            return createResponse(400, {
                error: 'Already disconnected',
                message: 'Kite account is already disconnected'
            });
        }
        
        // Disconnect broker
        await brokersModel.disconnectBroker(userId, 'kite');
        
        return createResponse(200, {
            success: true,
            message: 'Kite account disconnected successfully'
        });
        
    } catch (error) {
        console.error('Error disconnecting broker:', error);
        console.error('Error stack:', error.stack);
        return createResponse(500, {
            error: 'Failed to disconnect broker'
        });
    }
}

// ============================================================================
// MAIN HANDLER
// ============================================================================

exports.handler = async (event) => {
    try {
        await loadBrokerSecrets();
        const path = event.path || event.rawPath || event.requestPath || '';
        const method = event.httpMethod || event.method || event.requestContext?.http?.method || '';
        
        // Route requests to appropriate handlers
        if (method === 'POST' && path.includes('/broker/kite/auth')) {
            return await initiateAuth(event);
        }
        
        if (method === 'POST' && path.includes('/auth/kite/callback')) {
            return await handleKiteSpecificCallback(event);
        }
        
        if (method === 'GET' && path.includes('/broker/status')) {
            return await getBrokerStatus(event);
        }
        
        if (method === 'GET' && path.includes('/broker/kite/holdings')) {
            return await syncHoldings(event);
        }
        
        if (method === 'DELETE' && path.includes('/broker/kite/disconnect')) {
            return await disconnectBroker(event);
        }
        
        if (method === 'OPTIONS') {
            return createResponse(200, { message: 'CORS preflight' });
        }
        
        // Unknown endpoint
        console.error('Unknown endpoint:', { path, method });
        return createResponse(404, {
            error: 'Endpoint not found',
            path,
            method,
            availableEndpoints: [
                'POST /broker/kite/auth',
                'POST /auth/kite/callback',
                'GET /broker/status',
                'GET /broker/kite/holdings',
                'DELETE /broker/kite/disconnect'
            ]
        });
        
    } catch (error) {
        console.error('Unhandled error in broker integration:', error);
        console.error('Error stack:', error.stack);
        return createResponse(500, {
            error: 'Internal server error'
        });
    }
};

// Exposed for unit tests only.
exports._internals = { transformKiteHolding, kiteHoldingShares };
