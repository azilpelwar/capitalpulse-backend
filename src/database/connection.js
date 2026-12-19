/**
 * PostgreSQL Database Connection Module
 * 
 * Manages connection pool and provides query helpers
 * Uses pg library for PostgreSQL database connections
 */

const { Pool } = require('pg');
const { dbPassword } = require('../shared/secrets');

// ============================================================================
// CONNECTION CONFIGURATION
// ============================================================================

/**
 * Database configuration from environment variables
 */
const DB_CONFIG = {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'portfolio_ai',
    user: process.env.DB_USER || 'postgres',
    // On Lambda this is a function: pg reads the secret from SSM on first connect.
    password: dbPassword('DB_PASSWORD'),
    
    // Connection pool settings
    max: parseInt(process.env.DB_POOL_MAX || '5'),
    min: parseInt(process.env.DB_POOL_MIN || '2'),
    idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000'),
    connectionTimeoutMillis: parseInt(process.env.DB_CONNECTION_TIMEOUT || '10000'),
    
    // SSL configuration (required for RDS)
    ssl: process.env.DB_SSL === 'true' ? {
        rejectUnauthorized: false
    } : false
};

// ============================================================================
// CONNECTION POOL
// ============================================================================

let pool = null;

/**
 * Get or create connection pool
 * @returns {Pool} - PostgreSQL connection pool
 */
function getPool() {
    if (!pool) {
        console.log('Creating new PostgreSQL connection pool:', {
            host: DB_CONFIG.host,
            port: DB_CONFIG.port,
            database: DB_CONFIG.database,
            user: DB_CONFIG.user,
            max: DB_CONFIG.max,
            ssl: !!DB_CONFIG.ssl
        });
        
        pool = new Pool(DB_CONFIG);
        
        // Handle pool errors
        pool.on('error', (err) => {
            console.error('Unexpected error on idle PostgreSQL client', err);
            // Don't exit process, but log the error
        });
        
        // Log pool connections. Skipped under Jest: pg emits 'remove' just after
        // pool.end() resolves, and a log after a test file finishes fails the run.
        if (process.env.NODE_ENV !== 'test') {
            pool.on('connect', () => {
                console.log('New client connected to PostgreSQL pool');
            });

            pool.on('remove', () => {
                console.log('Client removed from PostgreSQL pool');
            });
        }
    }
    
    return pool;
}

/**
 * Close the connection pool
 */
async function closePool() {
    if (pool) {
        console.log('Closing PostgreSQL connection pool...');
        await pool.end();
        pool = null;
        console.log('PostgreSQL connection pool closed');
    }
}

// ============================================================================
// QUERY HELPERS
// ============================================================================

/**
 * Execute a SQL query
 * @param {string} text - SQL query text
 * @param {Array} params - Query parameters
 * @returns {Promise<Object>} - Query result
 */
async function query(text, params = []) {
    const start = Date.now();
    const client = getPool();
    
    try {
        const result = await client.query(text, params);
        const duration = Date.now() - start;
        
        console.log('Executed query', {
            text: text.substring(0, 100) + (text.length > 100 ? '...' : ''),
            rows: result.rowCount,
            duration: duration + 'ms'
        });
        
        return result;
    } catch (error) {
        console.error('Database query error:', {
            text: text.substring(0, 100),
            error: error.message,
            code: error.code
        });
        throw error;
    }
}

/**
 * Execute a query and return all rows
 * @param {string} text - SQL query text
 * @param {Array} params - Query parameters
 * @returns {Promise<Array>} - Array of rows
 */
async function queryRows(text, params = []) {
    const result = await query(text, params);
    return result.rows;
}

/**
 * Execute a query and return first row
 * @param {string} text - SQL query text
 * @param {Array} params - Query parameters
 * @returns {Promise<Object|null>} - First row or null
 */
async function queryOne(text, params = []) {
    const result = await query(text, params);
    return result.rows.length > 0 ? result.rows[0] : null;
}

/**
 * Execute a query within a transaction
 * @param {Function} callback - Async function that receives client
 * @returns {Promise<any>} - Result from callback
 */
async function transaction(callback) {
    const client = await getPool().connect();
    
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Transaction error:', error);
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Check database connection health
 * @returns {Promise<boolean>} - True if connected
 */
async function healthCheck() {
    try {
        const result = await query('SELECT NOW() as now, version() as version');
        console.log('Database health check passed:', {
            timestamp: result.rows[0].now,
            version: result.rows[0].version
        });
        return true;
    } catch (error) {
        console.error('Database health check failed:', error);
        return false;
    }
}

/**
 * Get connection pool statistics
 * @returns {Object} - Pool stats
 */
function getPoolStats() {
    if (!pool) {
        return {
            total: 0,
            idle: 0,
            waiting: 0
        };
    }
    
    return {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount
    };
}

// ============================================================================
// HELPER FUNCTIONS FOR COMMON OPERATIONS
// ============================================================================

/**
 * Build WHERE clause from filters
 * @param {Object} filters - Key-value pairs for filtering
 * @param {number} startIndex - Starting parameter index
 * @returns {Object} - { clause, values, nextIndex }
 */
function buildWhereClause(filters, startIndex = 1) {
    const conditions = [];
    const values = [];
    let paramIndex = startIndex;
    
    Object.entries(filters).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
            conditions.push(`${key} = $${paramIndex}`);
            values.push(value);
            paramIndex++;
        }
    });
    
    const clause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
    
    return {
        clause,
        values,
        nextIndex: paramIndex
    };
}

/**
 * Build SET clause for UPDATE queries
 * @param {Object} updates - Key-value pairs to update
 * @param {number} startIndex - Starting parameter index
 * @returns {Object} - { clause, values, nextIndex }
 */
function buildSetClause(updates, startIndex = 1) {
    const setParts = [];
    const values = [];
    let paramIndex = startIndex;
    
    Object.entries(updates).forEach(([key, value]) => {
        if (value !== undefined) {
            setParts.push(`${key} = $${paramIndex}`);
            values.push(value);
            paramIndex++;
        }
    });
    
    const clause = setParts.length > 0 ? 'SET ' + setParts.join(', ') : '';
    
    return {
        clause,
        values,
        nextIndex: paramIndex
    };
}

/**
 * Escape identifiers for SQL (table/column names)
 * @param {string} identifier - Identifier to escape
 * @returns {string} - Escaped identifier
 */
function escapeIdentifier(identifier) {
    return '"' + identifier.replace(/"/g, '""') + '"';
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    // Core functions
    getPool,
    closePool,
    query,
    queryRows,
    queryOne,
    transaction,
    
    // Health and monitoring
    healthCheck,
    getPoolStats,
    
    // Helper functions
    buildWhereClause,
    buildSetClause,
    escapeIdentifier,
    
    // Configuration
    DB_CONFIG
};

