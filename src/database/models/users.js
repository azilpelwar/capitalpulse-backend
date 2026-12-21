/**
 * User Model - CRUD operations for users table
 */

const db = require('../connection');
const userData = require('../../shared/user-data');

// ============================================================================
// USER CRUD OPERATIONS
// ============================================================================

/**
 * Create a new user
 * @param {Object} userData - User data
 * @returns {Promise<Object>} - Created user
 */
async function createUser(userData) {
    const { userId, firstName, lastName, email, pictureUrl } = userData;
    
    const query = `
        INSERT INTO users (user_id, first_name, last_name, email, picture_url)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING *
    `;
    
    const result = await db.queryOne(query, [userId, firstName, lastName, email, pictureUrl]);
    return result;
}

/**
 * Get user by user_id (Clerk ID)
 * @param {string} userId - User ID
 * @returns {Promise<Object|null>} - User object or null
 */
async function getUserById(userId) {
    const query = 'SELECT * FROM users WHERE user_id = $1';
    return await db.queryOne(query, [userId]);
}

/**
 * Get user by email
 * @param {string} email - User email
 * @returns {Promise<Object|null>} - User object or null
 */
async function getUserByEmail(email) {
    const query = 'SELECT * FROM users WHERE email = $1';
    return await db.queryOne(query, [email]);
}

/**
 * Update user
 * @param {string} userId - User ID
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object|null>} - Updated user or null
 */
async function updateUser(userId, updates) {
    const allowedFields = ['email', 'first_name', 'last_name', 'picture_url'];
    const setClause = [];
    const values = [];
    let paramIndex = 1;
    
    Object.entries(updates).forEach(([key, value]) => {
        // Convert camelCase to snake_case for database columns
        const dbKey = key === 'pictureUrl' ? 'picture_url' : 
                      key === 'firstName' ? 'first_name' :
                      key === 'lastName' ? 'last_name' : key;
        
        if (allowedFields.includes(dbKey) && value !== undefined) {
            setClause.push(`${dbKey} = $${paramIndex}`);
            values.push(value);
            paramIndex++;
        }
    });
    
    if (setClause.length === 0) {
        return await getUserById(userId);
    }
    
    values.push(userId);
    const query = `
        UPDATE users
        SET ${setClause.join(', ')}, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $${paramIndex}
        RETURNING *
    `;
    
    return await db.queryOne(query, values);
}

/**
 * Delete user
 * @param {string} userId - User ID
 * @returns {Promise<boolean>} - True if deleted
 */
async function deleteUser(userId) {
    const query = 'DELETE FROM users WHERE user_id = $1 RETURNING *';
    const result = await db.queryOne(query, [userId]);
    return result !== null;
}

/**
 * Delete a user completely: end their links at the source (Plaid items, Google
 * grants; best effort, logged), then delete every row they own in one
 * transaction. The table list is discovered from the schema
 * (src/shared/user-data.js), so tables added by later migrations are covered.
 *
 * Used when Clerk reports `user.deleted`. Self-serve deletion
 * (POST /account/delete) runs the same two steps and then deletes the Clerk
 * user, so the webhook that follows finds nothing left to do.
 *
 * @param {string} userId - User ID
 * @param {Object} [deps] - test seams passed to revokeUserConnections
 * @returns {Promise<Object>} - Deletion summary (counts only, no user data)
 */
async function deleteUserWithRelatedRecords(userId, deps = {}) {
    console.log('Starting deletion of user and related records');

    const sources = await userData.revokeUserConnections(db, userId, deps);
    const result = await db.transaction((client) => userData.deleteUserRows(client, userId));

    const deletionSummary = {
        userId,
        sources,
        deletedRecords: {
            ...result.deleted,
            brokerConnections: result.deleted.broker_connections || 0,
            holdings: result.deleted.holdings || 0,
            portfolios: result.deleted.portfolios || 0,
            user: result.userDeleted
        }
    };
    console.log('User deletion completed:', {
        sources,
        tables: Object.keys(result.deleted).length,
        user: result.userDeleted
    });
    return deletionSummary;
}

/**
 * Get or create user (upsert)
 * @param {Object} userData - User data
 * @returns {Promise<Object>} - User object
 */
async function getOrCreateUser(userData) {
    const { userId, firstName, lastName, email, pictureUrl } = userData;
    
    const query = `
        INSERT INTO users (user_id, first_name, last_name, email, picture_url)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id) 
        DO UPDATE SET 
            first_name = EXCLUDED.first_name,
            last_name = EXCLUDED.last_name,
            email = EXCLUDED.email,
            picture_url = EXCLUDED.picture_url,
            updated_at = CURRENT_TIMESTAMP
        RETURNING *
    `;
    
    return await db.queryOne(query, [userId, firstName, lastName, email, pictureUrl]);
}

/**
 * Check if user exists
 * @param {string} userId - User ID
 * @returns {Promise<boolean>} - True if exists
 */
async function userExists(userId) {
    const query = 'SELECT EXISTS(SELECT 1 FROM users WHERE user_id = $1) as exists';
    const result = await db.queryOne(query, [userId]);
    return result.exists;
}

/**
 * List all users (admin function)
 * @param {number} limit - Maximum number of users to return
 * @param {number} offset - Offset for pagination
 * @returns {Promise<Array>} - Array of users
 */
async function listUsers(limit = 100, offset = 0) {
    const query = `
        SELECT * FROM users
        ORDER BY created_at DESC
        LIMIT $1 OFFSET $2
    `;
    
    return await db.queryRows(query, [limit, offset]);
}

/**
 * Get user count
 * @returns {Promise<number>} - Total user count
 */
async function getUserCount() {
    const query = 'SELECT COUNT(*) as count FROM users';
    const result = await db.queryOne(query);
    return parseInt(result.count);
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    createUser,
    getUserById,
    getUserByEmail,
    updateUser,
    deleteUser,
    deleteUserWithRelatedRecords,
    getOrCreateUser,
    userExists,
    listUsers,
    getUserCount
};

