/**
 * Plaid Items Model
 * Handles database operations for Plaid Items (institution connections)
 * 
 * A Plaid Item represents one connection to a financial institution
 * Example: User connects to TD Ameritrade = 1 Plaid Item
 */

/**
 * Create a new Plaid Item
 * @param {Object} client - Database client/transaction
 * @param {Object} data - Item data
 * @param {number} data.user_id - User ID
 * @param {string} data.plaid_item_id - Plaid's Item ID
 * @param {string} data.institution_name - Institution name (e.g., "TD Ameritrade")
 * @param {string} data.institution_id - Plaid's institution ID
 * @param {string} data.access_token - Plaid access token, already encrypted with shared/token-crypto encryptToken()
 * @param {string} data.status - Status: 'active', 'error', 'login_required'
 * @returns {Promise<Object>} Created Plaid Item
 */
async function create(client, data) {
  const {
    user_id,
    plaid_item_id,
    institution_name,
    institution_id,
    access_token,
    status = 'active',
  } = data;

  const query = `
    INSERT INTO plaid_items (
      user_id, 
      plaid_item_id, 
      institution_name, 
      institution_id, 
      access_token, 
      status
    )
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
  `;

  const values = [
    user_id,
    plaid_item_id,
    institution_name,
    institution_id,
    access_token,
    status,
  ];

  const result = await client.query(query, values);
  return result.rows[0];
}

/**
 * Find Plaid Item by ID
 * @param {Object} client - Database client
 * @param {number} id - Item ID
 * @returns {Promise<Object|null>} Plaid Item or null
 */
async function findById(client, id) {
  const query = 'SELECT * FROM plaid_items WHERE id = $1';
  const result = await client.query(query, [id]);
  return result.rows[0] || null;
}

/**
 * Find Plaid Item by Plaid Item ID
 * @param {Object} client - Database client
 * @param {string} plaidItemId - Plaid's Item ID
 * @returns {Promise<Object|null>} Plaid Item or null
 */
async function findByPlaidItemId(client, plaidItemId) {
  const query = 'SELECT * FROM plaid_items WHERE plaid_item_id = $1';
  const result = await client.query(query, [plaidItemId]);
  return result.rows[0] || null;
}

/**
 * Find all Plaid Items for a user
 * @param {Object} client - Database client
 * @param {number} userId - User ID
 * @param {string} status - Optional status filter ('active', 'error', 'login_required')
 * @returns {Promise<Array>} Array of Plaid Items
 */
async function findByUserId(client, userId, status = null) {
  let query = 'SELECT * FROM plaid_items WHERE user_id = $1';
  const values = [userId];

  if (status) {
    query += ' AND status = $2';
    values.push(status);
  }

  query += ' ORDER BY created_at DESC';

  const result = await client.query(query, values);
  return result.rows;
}

/**
 * Update Plaid Item
 * @param {Object} client - Database client
 * @param {number} id - Item ID
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object|null>} Updated Plaid Item or null
 */
async function update(client, id, updates) {
  const allowedFields = [
    'institution_name',
    'institution_id',
    'access_token',
    'status',
    'error_code',
    'last_sync',
  ];

  const fields = [];
  const values = [];
  let paramCounter = 1;

  Object.keys(updates).forEach((key) => {
    if (allowedFields.includes(key)) {
      fields.push(`${key} = $${paramCounter}`);
      values.push(updates[key]);
      paramCounter++;
    }
  });

  if (fields.length === 0) {
    return null;
  }

  values.push(id);
  const query = `
    UPDATE plaid_items 
    SET ${fields.join(', ')}
    WHERE id = $${paramCounter}
    RETURNING *
  `;

  const result = await client.query(query, values);
  return result.rows[0] || null;
}

/**
 * Update Item status
 * @param {Object} client - Database client
 * @param {number} id - Item ID
 * @param {string} status - New status
 * @param {string} errorCode - Optional error code
 * @returns {Promise<Object|null>} Updated Plaid Item or null
 */
async function updateStatus(client, id, status, errorCode = null) {
  const query = `
    UPDATE plaid_items 
    SET status = $1, error_code = $2, updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
    RETURNING *
  `;

  const result = await client.query(query, [status, errorCode, id]);
  return result.rows[0] || null;
}

/**
 * Update last sync timestamp
 * @param {Object} client - Database client
 * @param {number} id - Item ID
 * @returns {Promise<Object|null>} Updated Plaid Item or null
 */
async function updateLastSync(client, id) {
  const query = `
    UPDATE plaid_items 
    SET last_sync = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = $1
    RETURNING *
  `;

  const result = await client.query(query, [id]);
  return result.rows[0] || null;
}

/**
 * Delete Plaid Item
 * This will cascade delete associated accounts and holdings
 * @param {Object} client - Database client
 * @param {number} id - Item ID
 * @returns {Promise<boolean>} True if deleted, false if not found
 */
async function deleteById(client, id) {
  const query = 'DELETE FROM plaid_items WHERE id = $1 RETURNING id';
  const result = await client.query(query, [id]);
  return result.rowCount > 0;
}

/**
 * Delete Plaid Item by Plaid Item ID
 * @param {Object} client - Database client
 * @param {string} plaidItemId - Plaid's Item ID
 * @returns {Promise<boolean>} True if deleted, false if not found
 */
async function deleteByPlaidItemId(client, plaidItemId) {
  const query = 'DELETE FROM plaid_items WHERE plaid_item_id = $1 RETURNING id';
  const result = await client.query(query, [plaidItemId]);
  return result.rowCount > 0;
}

/**
 * Get count of items for a user
 * @param {Object} client - Database client
 * @param {number} userId - User ID
 * @param {string} status - Optional status filter
 * @returns {Promise<number>} Count of items
 */
async function countByUserId(client, userId, status = null) {
  let query = 'SELECT COUNT(*) FROM plaid_items WHERE user_id = $1';
  const values = [userId];

  if (status) {
    query += ' AND status = $2';
    values.push(status);
  }

  const result = await client.query(query, values);
  return parseInt(result.rows[0].count, 10);
}

/**
 * Get items that need re-authentication (login_required status)
 * @param {Object} client - Database client
 * @param {number} userId - Optional user ID filter
 * @returns {Promise<Array>} Array of items needing re-auth
 */
async function findNeedingReauth(client, userId = null) {
  let query = "SELECT * FROM plaid_items WHERE status = 'login_required'";
  const values = [];

  if (userId) {
    query += ' AND user_id = $1';
    values.push(userId);
  }

  query += ' ORDER BY updated_at ASC';

  const result = await client.query(query, values);
  return result.rows;
}

/**
 * Get items that haven't synced recently
 * @param {Object} client - Database client
 * @param {number} hours - Hours since last sync
 * @returns {Promise<Array>} Array of stale items
 */
async function findStaleItems(client, hours = 24) {
  const query = `
    SELECT * FROM plaid_items 
    WHERE status = 'active' 
    AND (last_sync IS NULL OR last_sync < NOW() - INTERVAL '${hours} hours')
    ORDER BY last_sync ASC NULLS FIRST
  `;

  const result = await client.query(query);
  return result.rows;
}

/**
 * Get summary statistics for a user's Plaid items
 * @param {Object} client - Database client
 * @param {number} userId - User ID
 * @returns {Promise<Object>} Statistics object
 */
async function getStatsByUserId(client, userId) {
  const query = `
    SELECT 
      COUNT(*) as total_items,
      COUNT(CASE WHEN status = 'active' THEN 1 END) as active_items,
      COUNT(CASE WHEN status = 'error' THEN 1 END) as error_items,
      COUNT(CASE WHEN status = 'login_required' THEN 1 END) as login_required_items,
      COUNT(CASE WHEN last_sync IS NULL THEN 1 END) as never_synced,
      MAX(last_sync) as last_sync_time
    FROM plaid_items 
    WHERE user_id = $1
  `;

  const result = await client.query(query, [userId]);
  return result.rows[0];
}

module.exports = {
  create,
  findById,
  findByPlaidItemId,
  findByUserId,
  update,
  updateStatus,
  updateLastSync,
  deleteById,
  deleteByPlaidItemId,
  countByUserId,
  findNeedingReauth,
  findStaleItems,
  getStatsByUserId,
};
