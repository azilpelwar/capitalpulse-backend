const path = require('path');
const { requestSummary } = require('../../shared/request-log');
const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid');
const { getPool } = require('../../database/connection');
const PlaidItems = require('../../database/models/plaidItems');
const PlaidAccounts = require('../../database/models/plaidAccounts');
const Holdings = require('../../database/models/holdings');
const portfoliosModel = require('../../database/models/portfolios');
const { planPlaidHoldings, plaidSymbol, answeredAccounts, reportedTotals } = require('./holding-plan');
const { upsertCashAccounts } = require('./cash-accounts');
const { syncInvestmentTransactions } = require('./investment-transactions');
const { startPricingIfNeeded } = require('./price-new-holdings');
const { getSecrets } = require('../../shared/secrets');
const { encryptToken, decryptToken } = require('../../shared/token-crypto');

// Plaid client. Built on the first request, because PLAID_SECRET is read from
// SSM at runtime (src/shared/secrets.js) and is no longer a Lambda env var.
let plaidClient = null;
let plaidSecretSet = false;

async function ensurePlaidClient() {
  if (plaidClient) return plaidClient;
  const { PLAID_SECRET } = await getSecrets([], { optional: ['PLAID_SECRET'] });
  plaidSecretSet = !!PLAID_SECRET;
  plaidClient = new PlaidApi(
    new Configuration({
      basePath: PlaidEnvironments[process.env.PLAID_ENV || 'sandbox'],
      baseOptions: {
        headers: {
          'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
          'PLAID-SECRET': PLAID_SECRET,
        },
      },
    }),
  );
  return plaidClient;
}

// Helper: Response with CORS headers
const response = (statusCode, body) => ({
  statusCode,
  headers: {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Credentials': true,
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'OPTIONS,POST,GET',
  },
  body: JSON.stringify(body),
});

// Helper: Extract user ID from JWT token
const getUserIdFromToken = (event) => {
  // Extract from authorizer context (set by your auth Lambda)
  if (event.requestContext && event.requestContext.authorizer && event.requestContext.authorizer.userId) {
    return event.requestContext.authorizer.userId;
  }
  
  // Fallback: Parse JWT manually if needed
  const authHeader = event.headers.Authorization || event.headers.authorization;
  if (!authHeader) throw new Error('No authorization header');
  
  const token = authHeader.replace('Bearer ', '');
  // Decode JWT and extract user_id
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
  return payload.user_id || payload.sub;
};

/**
 * Main Lambda Handler
 * Handles all Plaid-related operations via action parameter
 */
exports.handler = async (event, context) => {
  console.log('Plaid Integration Event (summary):', JSON.stringify(requestSummary(event)));
  
  // The daily schedule (serverless.yml) sends { plaidJob: 'refresh' }. A request
  // through API Gateway always has httpMethod, so it can never reach this.
  if (!event.httpMethod && event.plaidJob === 'refresh') {
    await ensurePlaidClient();
    return refreshAllItems(context);
  }

  // Handle CORS preflight requests
  if (event.httpMethod === 'OPTIONS') {
    return response(200, { message: 'CORS preflight successful' });
  }
  
  try {
    await ensurePlaidClient();
    const body = JSON.parse(event.body || '{}');
    const action = body.action || event.queryStringParameters?.action;
    const userId = getUserIdFromToken(event);
    
    console.log(`Action: ${action}, User ID: ${userId}`);
    
    switch (action) {
      case 'create_link_token':
        if (body.purpose === 'spending') {
          return await createSpendingLinkToken(userId);
        }
        return await createLinkToken(userId);
        
      case 'exchange_token':
        if (body.purpose === 'spending') {
          return await exchangeSpendingPublicToken(userId, body.public_token);
        }
        return await exchangePublicToken(userId, body.public_token);
        
      case 'sync_transactions':
        return await syncSpendingTransactions(userId);
        
      case 'sync_holdings':
        return await syncHoldings(userId, body.item_id);
        
      case 'sync_all':
        return await syncAllHoldings(userId);
        
      case 'get_institutions':
        return await getConnectedInstitutions(userId);
        
      case 'disconnect':
        return await disconnectInstitution(userId, body.item_id);
        
      case 'get_accounts':
        return await getAccountsForItem(userId, body.item_id);
        
      default:
        return response(400, { error: 'Invalid action', action });
    }
  } catch (error) {
    console.error('Handler Error:', error);
    return response(500, { error: 'Internal server error' });
  }
};

/**
 * redirect_uri for linkTokenCreate. Needed for OAuth banks (e.g. RBC) on phones:
 * the bank sends the browser back here and the web app reopens Link
 * (capitalpulse-web src/features/connections/plaidOAuth.ts). It must be listed under
 * Allowed redirect URIs in the Plaid Dashboard. Empty or unset = omit the field,
 * because Plaid rejects a blank or unregistered redirect_uri.
 */
function plaidRedirectUri() {
  const value = (process.env.PLAID_REDIRECT_URI || '').trim();
  return value ? { redirect_uri: value } : {};
}

/**
 * ACTION 1: Create Link Token
 * Called when user clicks "Connect with Plaid" button
 * Returns token needed to initialize Plaid Link modal
 */
async function createLinkToken(userId) {
  try {
    // Log configuration (without sensitive data)
    console.log('Plaid configuration:', {
      environment: process.env.PLAID_ENV,
      clientIdSet: !!process.env.PLAID_CLIENT_ID,
      secretSet: plaidSecretSet,
      redirectUri: process.env.PLAID_REDIRECT_URI,
      clientIdPrefix: process.env.PLAID_CLIENT_ID?.substring(0, 8) + '...'
    });
    
    const request = {
      user: {
        client_user_id: userId.toString(),
      },
      client_name: 'Portfolio AI',
      products: ['investments'],
      country_codes: ['US', 'CA'], // Add 'GB' for UK if needed
      language: 'en',
      ...plaidRedirectUri(),
    };
    
    const createTokenResponse = await plaidClient.linkTokenCreate(request);
    const linkToken = createTokenResponse.data.link_token;
    
    console.log('Link token created successfully');
    
    return response(200, {
      link_token: linkToken,
      expiration: createTokenResponse.data.expiration,
    });
  } catch (error) {
    console.error('Create link token error:', JSON.stringify({
      message: error.message,
      status: error.response?.status,
      statusText: error.response?.statusText,
      data: error.response?.data,
      plaidError: error.response?.data?.error_code,
      plaidMessage: error.response?.data?.error_message
    }, null, 2));
    throw new Error(`Failed to create Plaid link token: ${error.response?.data?.error_message || error.message}`);
  }
}

/**
 * ACTION 2: Exchange Public Token
 * Called after user successfully connects institution via Plaid Link
 * Exchanges temporary public_token for permanent access_token
 * Stores institution and discovers accounts
 */
async function exchangePublicToken(userId, publicToken) {
  if (!publicToken) {
    throw new Error('public_token is required');
  }
  
  const client = await getPool().connect();
  
  try {
    await client.query('BEGIN');
    
    // Exchange public token for access token
    const exchangeResponse = await plaidClient.itemPublicTokenExchange({
      public_token: publicToken,
    });
    
    const accessToken = exchangeResponse.data.access_token;
    const itemId = exchangeResponse.data.item_id;
    
    console.log('Token exchanged. Item ID:', itemId);
    
    // Get institution info
    const itemResponse = await plaidClient.itemGet({
      access_token: accessToken,
    });
    
    const institution = itemResponse.data.item.institution_id;
    
    // Get institution name
    const instResponse = await plaidClient.institutionsGetById({
      institution_id: institution,
      country_codes: ['US', 'CA'],
    });
    
    const institutionName = instResponse.data.institution.name;
    
    // Accounts first: a re-link of accounts already connected is refused
    // before anything is stored.
    const accountsResponse = await plaidClient.accountsGet({
      access_token: accessToken,
    });
    const accounts = accountsResponse.data.accounts;
    console.log(`Found ${accounts.length} accounts`);
    
    const investmentAccounts = accounts.filter(isInvestmentAccount);
    const duplicate = await findDuplicateConnection(client, userId, institution, 'investments', investmentAccounts);
    if (duplicate) {
      await client.query('ROLLBACK');
      await removeNewPlaidItem(accessToken);
      return duplicateConnectionResponse(institutionName);
    }
    
    // Store Plaid item in database
    const plaidItem = await PlaidItems.create(client, {
      user_id: userId,
      plaid_item_id: itemId,
      institution_name: institutionName,
      institution_id: institution,
      access_token: await encryptToken(accessToken), // AES-256-GCM at rest
      status: 'active',
    });
    
    console.log('Plaid item created:', plaidItem.id);
    
    // Store each investment account
    const createdAccounts = [];
    for (const account of investmentAccounts) {
      const plaidAccount = await PlaidAccounts.create(client, {
        plaid_item_id: plaidItem.id,
        plaid_account_id: account.account_id,
        account_name: account.name,
        account_type: investmentAccountType(account),
        mask: account.mask,
        currency: account.balances.iso_currency_code || 'USD',
      });
      
      // Response shape only. The holdings sync reads accounts back from the
      // DB (with plaid_account_id), never from this list.
      createdAccounts.push({
        id: plaidAccount.id,
        name: account.name,
        type: investmentAccountType(account),
        mask: account.mask,
      });
    }
    
    await client.query('COMMIT');
    await forgetDisconnected(getPool(), userId, 'investments', institution, institutionName);
    
    // Fix 7: Improve error handling in exchangePublicToken()
    // Trigger initial holdings sync
    let syncResult = null;
    try {
      // Pass the accounts we already have so chequing/savings get stored without a second call.
      syncResult = await syncHoldingsForItem(accessToken, plaidItem.id, client, accounts);
      console.log('✅ Initial sync result:', syncResult);
    } catch (syncError) {
      // Log but don't fail the connection if sync fails
      console.error('⚠️  Initial sync failed, but connection successful:', syncError.message);
      // User can manually sync later
      syncResult = {
        success: false,
        message: 'Initial sync failed, please try manual sync',
        error: syncError.message
      };
    }
    
    return response(200, {
      success: true,
      item_id: plaidItem.id,
      institution: institutionName,
      accounts: createdAccounts,
      message: `Connected to ${institutionName} with ${createdAccounts.length} investment account(s)`,
      initialSync: {
        success: syncResult?.success || false,
        synced: syncResult?.holdingsSynced || 0,
        message: syncResult?.message || 'Sync status unknown'
      }
    });
    
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Exchange token error:', JSON.stringify({
      message: error.message,
      status: error.response?.status,
      plaidError: error.response?.data?.error_code,
      plaidMessage: error.response?.data?.error_message,
      details: error.response?.data
    }, null, 2));
    throw new Error(`Failed to exchange token: ${error.response?.data?.error_message || error.message}`);
  } finally {
    client.release();
  }
}

/**
 * ACTION 3: Sync Holdings for Specific Item
 * Syncs holdings from one connected institution
 */
async function syncHoldings(userId, itemId) {
  if (!itemId) {
    throw new Error('item_id is required');
  }
  
  const client = await getPool().connect();
  // Set once the item is known to be this user's; only then is a failure recorded on it.
  let ownItemId = null;
  
  try {
    // Get Plaid item
    const item = await PlaidItems.findById(client, itemId);
    if (!item || item.user_id !== userId) {
      throw new Error('Item not found or access denied');
    }
    ownItemId = item.id;
    
    // Card-spending items have no investments product; Plaid would reject the call.
    if (!hasInvestmentsProduct(item)) {
      return response(400, {
        success: false,
        message: `${item.institution_name} is a spending connection. Use Sync transactions instead.`,
      });
    }
    
    // Sync holdings (accounts are read from the DB inside)
    const syncResult = await syncHoldingsForItem(await decryptToken(item.access_token), item.id, client);
    
    return response(200, {
      success: true,
      message: `Synced holdings for ${item.institution_name}`,
      accounts_synced: syncResult.accountsSynced,
      holdingsSynced: syncResult.holdingsSynced,
      sync: syncResult
    });
    
  } catch (error) {
    console.error('Sync holdings error:', error);
    if (ownItemId != null) await recordHoldingsSyncError(client, ownItemId, error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Record a failed holdings sync on the item, so the app can say which
 * institution is out of date and why. Stores Plaid's error code, never text.
 * @returns {Promise<boolean>} true when the user must sign in again
 */
async function recordHoldingsSyncError(client, itemId, error) {
  const code = error?.plaidErrorCode || error?.response?.data?.error_code || null;
  const needsLogin = code === 'ITEM_LOGIN_REQUIRED' || code === 'PENDING_EXPIRATION' || code === 'PENDING_DISCONNECT';
  try {
    await client.query(
      `UPDATE plaid_items SET status = $2, error_code = $3, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND status IN ('active', 'error', 'login_required')`,
      [itemId, needsLogin ? 'login_required' : 'error', String(code || 'SYNC_FAILED').slice(0, 100)]
    );
  } catch (dbError) {
    console.error('Could not record the sync failure on the item', { itemId, name: dbError?.name });
  }
  return needsLogin;
}

/**
 * ACTION 4: Sync All Holdings
 * Syncs holdings from ALL connected institutions for user
 */
async function syncAllHoldings(userId) {
  const client = await getPool().connect();
  
  try {
    // Get all active items for user
    const items = await PlaidItems.findByUserId(client, userId);
    
    if (items.length === 0) {
      return response(200, {
        success: true,
        message: 'No connected institutions to sync',
        items_synced: 0,
      });
    }
    
    let totalAccounts = 0;
    let totalHoldingsSynced = 0;
    const syncResults = [];
    
    // Sync each item (card-spending items have no investments product)
    // One institution failing (e.g. needs re-login) must not stop the others.
    let itemsSynced = 0;
    const failed = [];
    for (const item of items) {
      if (!hasInvestmentsProduct(item)) continue;
      try {
        const syncResult = await syncHoldingsForItem(await decryptToken(item.access_token), item.id, client);
        itemsSynced++;
        totalAccounts += syncResult.accountsSynced;
        totalHoldingsSynced += syncResult?.holdingsSynced || 0;
        syncResults.push({
          institution: item.institution_name,
          accounts: syncResult.accountsSynced,
          sync: syncResult
        });
      } catch (itemError) {
        console.error('Sync all: item failed', { itemId: item.id, message: itemError.message });
        const needsLogin = await recordHoldingsSyncError(client, item.id, itemError);
        failed.push({ institution: item.institution_name, needsLogin });
        syncResults.push({
          institution: item.institution_name,
          accounts: 0,
          sync: {
            success: false,
            needsLogin,
            message: needsLogin
              ? 'Sign in to this institution again to keep it up to date'
              : 'Sync failed for this institution'
          }
        });
      }
    }
    
    // A sync that updated nothing is not a success: the numbers on screen are
    // as old as the last one that worked.
    const names = failed.map((f) => f.institution).join(', ');
    return response(200, {
      success: failed.length === 0 || itemsSynced > 0,
      message: failed.length === 0
        ? `Synced ${itemsSynced} institution(s) with ${totalAccounts} account(s)`
        : `Synced ${itemsSynced} institution(s). Not updated: ${names}`,
      items_failed: failed.length,
      failed,
      items_synced: itemsSynced,
      holdingsSynced: totalHoldingsSynced,
      accounts_synced: totalAccounts,
      total_holdings_synced: totalHoldingsSynced,
      results: syncResults
    });
    
  } catch (error) {
    console.error('Sync all holdings error:', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * ACTION 5: Get Connected Institutions
 * Returns list of all institutions user has connected
 */
async function getConnectedInstitutions(userId) {
  const client = await getPool().connect();
  
  try {
    const items = await PlaidItems.findByUserId(client, userId);
    
    const institutions = await Promise.all(
      items.map(async (item) => {
        const purpose = itemPurpose(item);
        const accounts = purpose === 'spending'
          ? await findSpendingCards(client, userId, item.id)
          : [
              ...(await PlaidAccounts.findByItemId(client, item.id)).map(acc => ({
                account_id: acc.id,
                account_name: acc.account_name,
                account_type: acc.account_type,
                mask: acc.mask,
                currency: acc.currency,
              })),
              // Chequing/savings on the same login (counted as Cash in net worth).
              ...(await findSpendingCards(client, userId, item.id)),
            ];
        return {
          item_id: item.id,
          institution_name: item.institution_name,
          institution_id: item.institution_id,
          status: item.status,
          // 'investments' feeds Holdings; 'spending' feeds the Spending dashboard.
          purpose,
          connected_at: item.created_at,
          last_synced: item.last_sync,
          accounts,
        };
      })
    );
    
    // Links the user disconnected: shown as "Disconnected" rows, not counted.
    const linked = new Set(items.map((item) => disconnectedRef(itemPurpose(item), item.institution_id, item.institution_name)));
    const disconnected = (await listDisconnected(client, userId)).filter((d) => !linked.has(d.ref));

    return response(200, {
      institutions,
      total: institutions.length,
      disconnected,
    });
    
  } catch (error) {
    console.error('Get institutions error:', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * ACTION 6: Disconnect Institution
 * Removes connection to a Plaid institution
 */
async function disconnectInstitution(userId, itemId) {
  if (!itemId) {
    throw new Error('item_id is required');
  }
  
  const client = await getPool().connect();
  
  try {
    await client.query('BEGIN');
    
    // Get item
    const item = await PlaidItems.findById(client, itemId);
    if (!item || item.user_id !== userId) {
      throw new Error('Item not found or access denied');
    }
    
    // Remove access from Plaid
    try {
      await plaidClient.itemRemove({
        access_token: await decryptToken(item.access_token),
      });
    } catch (plaidError) {
      console.warn('Plaid item removal warning:', plaidError);
      // Continue even if Plaid removal fails
    }
    
    // Delete holdings associated with accounts from this item
    // SECURITY: Include user_id check to prevent cross-user data access
    const accounts = await PlaidAccounts.findByItemId(client, itemId);
    for (const account of accounts) {
      await client.query(
        'DELETE FROM holdings WHERE plaid_account_id = $1 AND user_id = $2',
        [account.id, userId]
      );
    }
    
    // Cards, bank accounts and cash balances this item stored: stop showing
    // them in Spending and stop counting them in net worth.
    await client.query(
      `UPDATE bank_accounts SET is_active = false, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND source = 'plaid'
          AND source_metadata->>'plaidItemId' = $2::text`,
      [userId, String(item.id)]
    );

    await rememberDisconnected(client, userId, item);

    // Delete accounts
    await client.query('DELETE FROM plaid_accounts WHERE plaid_item_id = $1', [itemId]);
    
    // Delete item
    await client.query('DELETE FROM plaid_items WHERE id = $1', [itemId]);
    
    await client.query('COMMIT');
    
    return response(200, {
      success: true,
      message: `Disconnected from ${item.institution_name}`,
    });
    
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Disconnect institution error:', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * ACTION 7: Get Accounts for Item
 * Returns accounts for a specific institution
 */
async function getAccountsForItem(userId, itemId) {
  if (!itemId) {
    throw new Error('item_id is required');
  }
  
  const client = await getPool().connect();
  
  try {
    // Verify ownership
    const item = await PlaidItems.findById(client, itemId);
    if (!item || item.user_id !== userId) {
      throw new Error('Item not found or access denied');
    }
    
    const accounts = await PlaidAccounts.findByItemId(client, itemId);
    
    return response(200, {
      institution: item.institution_name,
      accounts: accounts.map(acc => ({
        account_id: acc.id,
        account_name: acc.account_name,
        account_type: acc.account_type,
        mask: acc.mask,
        currency: acc.currency,
      })),
    });
    
  } catch (error) {
    console.error('Get accounts error:', error);
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Card spending (purpose: 'spending'). Holdings behaviour above is unchanged
// when `purpose` is absent. Sync logic lives in TypeScript
// (src/agent/spending, compiled to dist/spending by `yarn build`).
// ---------------------------------------------------------------------------

const REGISTERED_TYPES = ['fhsa', 'tfsa', 'rrsp', 'rrif', 'resp', 'rdsp', 'lira', 'lif'];
const GENERIC_SUBTYPES = new Set(['', 'brokerage', 'other', 'non-taxable brokerage account', 'investment']);

/**
 * Account type to store. Plaid has no FHSA subtype, so Wealthsimple's
 * "Self-directed FHSA" arrives as `brokerage`; take the registered type from
 * the name when the subtype is generic.
 */
function investmentAccountType(account) {
  const subtype = norm(account.subtype || account.type);
  if (GENERIC_SUBTYPES.has(subtype)) {
    const name = norm(account.name || account.account_name);
    const found = REGISTERED_TYPES.find(t => new RegExp(`\\b${t}\\b`).test(name));
    if (found) return found;
  }
  return subtype || 'investment';
}

function isInvestmentAccount(account) {
  return account.type === 'investment' || account.subtype === 'brokerage' ||
    account.subtype === 'ira' || account.subtype === '401k';
}

/** Same filter as the spending sync (src/agent/spending/plaidSync.ts trackedAccountType). */
function isSpendingAccount(account) {
  return account.type === 'credit' || account.type === 'depository';
}

const norm = (v) => (v == null ? '' : String(v).trim().toLowerCase());

/**
 * An existing connection of the same purpose at the same institution that
 * already holds one of these accounts (same last 4, name and type). Matching
 * accounts, not the institution, lets a second person's login at the same
 * bank through. Re-login (Plaid update mode) never calls exchange, so it is
 * not affected.
 */
async function findDuplicateConnection(db, userId, institutionId, purpose, newAccounts) {
  if (!institutionId || newAccounts.length === 0) return null;
  const items = (await db.query(
    'SELECT id, products, institution_name FROM plaid_items WHERE user_id = $1 AND institution_id = $2',
    [userId, institutionId]
  )).rows.filter(item => itemPurpose(item) === purpose);

  for (const item of items) {
    let existing;
    if (purpose === 'investments') {
      existing = (await db.query(
        'SELECT account_name, account_type, mask FROM plaid_accounts WHERE plaid_item_id = $1',
        [item.id]
      )).rows.map(r => ({ name: r.account_name, type: r.account_type, mask: r.mask }));
    } else {
      existing = (await db.query(
        `SELECT source_metadata->>'accountName' AS account_name, account_type, account_number_last4
           FROM bank_accounts
          WHERE user_id = $1 AND source = 'plaid' AND source_metadata->>'plaidItemId' = $2::text`,
        [userId, String(item.id)]
      )).rows.map(r => ({ name: r.account_name, type: r.account_type, mask: r.account_number_last4 }));
    }
    const keys = new Set(existing.map(a => `${norm(a.mask)}|${norm(a.name)}`));
    const hit = newAccounts.find(a => {
      const mask = purpose === 'spending' ? spendingLast4(a.mask) : a.mask;
      return keys.has(`${norm(mask)}|${norm(a.name)}`) &&
        (purpose === 'spending' || existing.some(e => norm(e.type) === norm(investmentAccountType(a))));
    });
    if (hit) return item;
  }
  return null;
}

/** Same last-4 rule the spending sync stores in bank_accounts. */
function spendingLast4(mask) {
  if (typeof mask !== 'string') return null;
  const digits = mask.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : digits.length > 0 ? digits : null;
}

/** Undo the Item Plaid created for a refused duplicate, so it doesn't use up a connection. */
async function removeNewPlaidItem(accessToken) {
  try {
    await plaidClient.itemRemove({ access_token: accessToken });
  } catch (error) {
    console.warn('Could not remove duplicate Plaid item:', error.response?.data?.error_code || error.message);
  }
}

function duplicateConnectionResponse(institutionName) {
  return response(409, {
    success: false,
    error: 'duplicate_connection',
    message: `These ${institutionName} accounts are already connected. To connect them again, ` +
      'disconnect the existing connection on the Connections page first, then add it again.',
  });
}

/** Items created before migration 007 have products NULL = investments. */
function hasInvestmentsProduct(item) {
  return !Array.isArray(item.products) || item.products.includes('investments');
}

/** Which part of the app an item feeds. Transactions-only items are card spending. */
/**
 * Disconnected links stay on the Connections page as "Disconnected" rows
 * (migration 017). Only a name and dates are kept, never tokens. Best effort:
 * a missing table (migration not applied yet) never breaks a connect or
 * disconnect.
 */
function disconnectedRef(purpose, institutionId, institutionName) {
  return `${purpose}:${institutionId || institutionName}`.slice(0, 300);
}

async function rememberDisconnected(client, userId, item) {
  await client.query('SAVEPOINT remember_disconnected');
  try {
    const purpose = itemPurpose(item);
    await client.query(
      `INSERT INTO disconnected_connections (user_id, kind, ref, name, purpose, connected_at)
       VALUES ($1, 'plaid', $2, $3, $4, $5)
       ON CONFLICT (user_id, kind, ref) DO UPDATE SET
         name = EXCLUDED.name, purpose = EXCLUDED.purpose,
         connected_at = EXCLUDED.connected_at, disconnected_at = CURRENT_TIMESTAMP`,
      [userId, disconnectedRef(purpose, item.institution_id, item.institution_name),
        String(item.institution_name).slice(0, 255), purpose, item.created_at || null]
    );
    await client.query('RELEASE SAVEPOINT remember_disconnected');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT remember_disconnected');
    console.warn('Could not record the disconnected link:', error.code || error.message);
  }
}

async function forgetDisconnected(db, userId, purpose, institutionId, institutionName) {
  try {
    await db.query(
      `DELETE FROM disconnected_connections WHERE user_id = $1 AND kind = 'plaid' AND ref = $2`,
      [userId, disconnectedRef(purpose, institutionId, institutionName)]
    );
  } catch (error) {
    console.warn('Could not clear the disconnected link:', error.code || error.message);
  }
}

async function listDisconnected(db, userId) {
  try {
    const result = await db.query(
      `SELECT ref, name, purpose, connected_at, disconnected_at
         FROM disconnected_connections
        WHERE user_id = $1 AND kind = 'plaid'
        ORDER BY disconnected_at DESC`,
      [userId]
    );
    return result.rows.map((r) => ({
      ref: r.ref,
      institution_name: r.name,
      purpose: r.purpose === 'spending' ? 'spending' : 'investments',
      connected_at: r.connected_at,
      disconnected_at: r.disconnected_at,
    }));
  } catch (error) {
    console.warn('Could not list disconnected links:', error.code || error.message);
    return [];
  }
}

function itemPurpose(item) {
  return hasInvestmentsProduct(item) ? 'investments' : 'spending';
}

/**
 * Cards and bank accounts an item stored in bank_accounts (plaid_accounts only
 * holds investment accounts): a spending item's cards and bank accounts, or an
 * investments item's chequing/savings (cash).
 */
async function findSpendingCards(client, userId, itemId) {
  const result = await client.query(
    `SELECT id, account_type, account_number_last4, currency, source_metadata->>'accountName' AS account_name
       FROM bank_accounts
      WHERE user_id = $1 AND source = 'plaid' AND is_active = true
        AND source_metadata->>'plaidItemId' = $2::text
      ORDER BY created_at`,
    [userId, String(itemId)]
  );
  return result.rows.map(row => ({
    account_id: row.id,
    account_name: row.account_name || (row.account_type === 'credit_card' ? 'Credit card' : 'Bank account'),
    account_type: row.account_type,
    mask: row.account_number_last4,
    currency: row.currency,
  }));
}

/** Compiled TS entry points; loaded lazily so holdings paths never need dist/. */
function loadSpendingModule() {
  return require(path.join(__dirname, '..', '..', '..', 'dist', 'spending', 'plaidRouter.js'));
}

/** Wrap the SDK client in the one-call shape plaidSync expects. */
function spendingSyncClient() {
  return {
    transactionsSync: async (request) => {
      const res = await plaidClient.transactionsSync(request);
      return { data: res.data };
    },
  };
}

async function createSpendingLinkToken(userId) {
  try {
    const createTokenResponse = await plaidClient.linkTokenCreate({
      user: { client_user_id: userId.toString() },
      client_name: 'Portfolio AI',
      products: ['transactions'],
      transactions: { days_requested: 90 },
      // Cards and everyday bank accounts. Investments use the other link (products: investments).
      account_filters: {
        credit: { account_subtypes: ['credit card'] },
        depository: { account_subtypes: ['checking', 'savings'] },
      },
      country_codes: ['CA', 'US'],
      language: 'en',
      ...plaidRedirectUri(),
    });
    return response(200, {
      link_token: createTokenResponse.data.link_token,
      expiration: createTokenResponse.data.expiration,
    });
  } catch (error) {
    console.error('Create spending link token error:', {
      status: error.response?.status,
      plaidError: error.response?.data?.error_code,
    });
    return response(502, { error: 'Could not start the bank connection. Please try again.' });
  }
}

async function exchangeSpendingPublicToken(userId, publicToken) {
  if (!publicToken || typeof publicToken !== 'string') {
    return response(400, { success: false, message: 'public_token is required' });
  }

  let plaidItem;
  let institutionName;
  try {
    const exchangeResponse = await plaidClient.itemPublicTokenExchange({
      public_token: publicToken,
    });
    const accessToken = exchangeResponse.data.access_token;
    const itemId = exchangeResponse.data.item_id;

    const itemResponse = await plaidClient.itemGet({ access_token: accessToken });
    const institutionId = itemResponse.data.item.institution_id;
    institutionName = 'Bank';
    if (institutionId) {
      const instResponse = await plaidClient.institutionsGetById({
        institution_id: institutionId,
        country_codes: ['CA', 'US'],
      });
      institutionName = instResponse.data.institution.name;
    }

    if (institutionId) {
      const accountsResponse = await plaidClient.accountsGet({ access_token: accessToken });
      const cards = accountsResponse.data.accounts.filter(isSpendingAccount);
      const duplicate = await findDuplicateConnection(getPool(), userId, institutionId, 'spending', cards);
      if (duplicate) {
        await removeNewPlaidItem(accessToken);
        return duplicateConnectionResponse(institutionName);
      }
    }

    const inserted = await getPool().query(
      `INSERT INTO plaid_items
         (user_id, plaid_item_id, institution_name, institution_id, access_token, status, products)
       VALUES ($1, $2, $3, $4, $5, 'active', ARRAY['transactions']::text[])
       RETURNING id`,
      [userId, itemId, institutionName, institutionId || null, await encryptToken(accessToken)]
    );
    plaidItem = inserted.rows[0];
    await forgetDisconnected(getPool(), userId, 'spending', institutionId, institutionName);
  } catch (error) {
    console.error('Exchange spending token error:', {
      status: error.response?.status,
      plaidError: error.response?.data?.error_code,
    });
    return response(500, { success: false, message: 'Could not connect the account. Please try again.' });
  }

  // Initial transactions sync: awaited, but a failure never fails the exchange.
  // Plaid often has no transactions ready seconds after Link; the scheduled
  // sync or `sync_transactions` picks them up later.
  try {
    await loadSpendingModule().initialSyncForItem(getPool(), userId, plaidItem.id, spendingSyncClient());
  } catch (syncError) {
    console.error('Initial spending sync failed (connection kept):', {
      itemId: plaidItem.id,
      plaidError: syncError.response?.data?.error_code,
    });
  }

  return response(200, {
    success: true,
    item_id: plaidItem.id,
    institution: institutionName,
    message: `Connected to ${institutionName}`,
  });
}

async function syncSpendingTransactions(userId) {
  try {
    const result = await loadSpendingModule().syncTransactionsForUser(getPool(), userId, spendingSyncClient());
    return response(200, {
      added: result.added,
      modified: result.modified,
      removed: result.removed,
    });
  } catch (error) {
    console.error('Spending sync error:', { name: error?.name });
    return response(500, { error: 'Internal server error' });
  }
}

/**
 * Helper: Sync Holdings for a Plaid Item
 * Fetches holdings from Plaid and stores in database.
 *
 * Accounts are always read from plaid_accounts here (full rows, with Plaid's
 * account id). Callers used to pass their own list, and the exchange path
 * passed objects without plaid_account_id, so every holding was skipped.
 */
async function syncHoldingsForItem(accessToken, plaidItemId, client, plaidAccounts = null) {
  try {
    const item = await PlaidItems.findById(client, plaidItemId);
    const cashAccountsSynced = await syncCashBalances(accessToken, item, client, plaidAccounts);
    const accounts = await PlaidAccounts.findByItemId(client, plaidItemId);
    // Fix types stored before FHSA etc. were read from the account name.
    for (const acc of accounts) {
      const type = investmentAccountType({ subtype: acc.account_type, name: acc.account_name });
      if (type !== norm(acc.account_type)) {
        await client.query('UPDATE plaid_accounts SET account_type = $2 WHERE id = $1', [acc.id, type]);
        acc.account_type = type;
      }
    }
    console.log(`🔄 Starting holdings sync for item ${plaidItemId}...`);
    console.log(`📊 Accounts to sync:`, JSON.stringify(accounts.map(a => ({ 
      id: a.id, 
      plaid_account_id: a.plaid_account_id,
      name: a.account_name 
    }))));
    
    // Get holdings from Plaid
    const holdingsResponse = await plaidClient.investmentsHoldingsGet({
      access_token: accessToken,
    });
    
    const holdings = holdingsResponse.data.holdings || [];
    const securities = holdingsResponse.data.securities || [];
    // Only accounts this answer covers can lose holdings (holding-plan.js).
    const answered = answeredAccounts(accounts, holdingsResponse.data.accounts, holdings);
    
    console.log(`📈 Plaid returned ${holdings.length} holdings and ${securities.length} securities for ${answered.length} of ${accounts.length} accounts`);
    
    // Plaid account_id -> our plaid_accounts row
    const accountMap = {};
    accounts.forEach(acc => {
      accountMap[acc.plaid_account_id] = acc;
    });
    // Create map of security_id -> security details
    const securityMap = {};
    securities.forEach(sec => {
      securityMap[sec.security_id] = sec;
    });
    
    // Every holding of our accounts becomes a row: none is dropped for
    // lacking a ticker or security details.
    const { rows, notOurs } = planPlaidHoldings(holdings, securityMap, accountMap);
    
    // Our account id -> symbols Plaid returned this run (for stale-row cleanup)
    const seenSymbols = new Map();
    // `${our account id}:${Plaid security_id}` -> stored symbol, so transactions use the same symbol
    const symbolBySecurity = new Map();
    
    // Get or create default portfolio for user (required for holdings)
    const portfolio = rows.length > 0 ? await portfoliosModel.getOrCreateDefaultPortfolio(item.user_id) : null;
    
    let syncedCount = 0;
    let updatedCount = 0;
    let insertedCount = 0;
    let removedCount = 0;
    
    // The whole list goes in as one transaction: a reader sees the old list
    // or the new one, and a failure half way leaves the old one.
    await client.query('BEGIN');
    try {
      for (const row of rows) {
        // Codes only (no amounts): enough to check currency handling per institution.
        console.log(`  💼 Processing: ${row.symbol}`, JSON.stringify({ stored: row.currency }));
        
        // Atomic UPSERT on the unique index (user_id, symbol, plaid_account_id, broker_source)
        // WHERE plaid_account_id IS NOT NULL AND broker_source = 'plaid'
        const upsertResult = await client.query(
          `INSERT INTO holdings 
           (user_id, portfolio_id, symbol, company_name, shares, average_price, current_price, currency, 
            broker_source, plaid_account_id, account_name, institution_name,
            total_invested, current_value, pnl, isin)
           VALUES 
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           ON CONFLICT (user_id, symbol, plaid_account_id, broker_source) 
           WHERE plaid_account_id IS NOT NULL AND broker_source = 'plaid'
           DO UPDATE SET
             shares = EXCLUDED.shares,
             current_price = EXCLUDED.current_price,
             average_price = EXCLUDED.average_price,
             currency = EXCLUDED.currency,
             company_name = COALESCE(EXCLUDED.company_name, holdings.company_name),
             total_invested = EXCLUDED.total_invested,
             current_value = EXCLUDED.current_value,
             pnl = EXCLUDED.pnl,
             isin = COALESCE(EXCLUDED.isin, holdings.isin),
             account_name = EXCLUDED.account_name,
             institution_name = EXCLUDED.institution_name,
             portfolio_id = EXCLUDED.portfolio_id,
             updated_at = CURRENT_TIMESTAMP
           RETURNING id, (xmax = 0) AS inserted`,
          [
            item.user_id,
            portfolio.id,
            row.symbol,
            row.name,
            row.shares,
            row.averagePrice,
            row.currentPrice,
            row.currency,
            'plaid',
            row.account.id,
            row.account.account_name || 'Unknown Account',
            item.institution_name,
            row.totalInvested,
            row.currentValue,
            row.pnl,
            row.isin,
          ]
        );
        
        // xmax = 0 means it was an INSERT, xmax > 0 means it was an UPDATE
        if (upsertResult.rows[0]?.inserted) insertedCount++;
        else updatedCount++;
        syncedCount++;
        row.holdingId = upsertResult.rows[0]?.id;
        if (!seenSymbols.has(row.account.id)) seenSymbols.set(row.account.id, []);
        seenSymbols.get(row.account.id).push(row.symbol);
        symbolBySecurity.set(`${row.account.id}:${row.securityId}`, row.symbol);
      }
      
      // Positions sold since the last sync are no longer in Plaid's list.
      removedCount = await removeStaleHoldings(client, item.user_id, answered, seenSymbols);
      await keepNewerMarketPrices(client, item.user_id, rows);
      await storeReportedTotals(client, item, reportedTotals(accounts, holdingsResponse.data.accounts));
      await client.query('COMMIT');
    } catch (writeError) {
      try { await client.query('ROLLBACK'); } catch { /* the first error matters */ }
      throw writeError;
    }
    
    const investmentTransactions = await importInvestmentTransactions(accessToken, client, item, accounts, symbolBySecurity);
    // New securities get prices, history and a snapshot now, not at the next weekday run.
    const pricingJob = await startPricingIfNeeded(client, item.user_id);
    
    // Update last_sync timestamp; a sync that worked clears an earlier failure.
    await client.query(
      `UPDATE plaid_items SET last_sync = CURRENT_TIMESTAMP,
              status = CASE WHEN status IN ('error', 'login_required') THEN 'active' ELSE status END,
              error_code = NULL
        WHERE id = $1`,
      [plaidItemId]
    );
    const skippedCount = notOurs;
    
    // Fix 5: Add summary logging and return stats
    console.log(`✅ Sync complete for item ${plaidItemId}:`, {
      total: holdings.length,
      synced: syncedCount,
      updated: updatedCount,
      inserted: insertedCount,
      skipped: skippedCount,
      removed: removedCount
    });
    
    return {
      success: true,
      accountsSynced: accounts.length,
      cashAccountsSynced,
      investmentTransactions,
      pricingJob,
      holdingsRemoved: removedCount,
      holdingsSynced: syncedCount,
      holdingsUpdated: updatedCount,
      holdingsInserted: insertedCount,
      holdingsSkipped: skippedCount
    };
    
  } catch (error) {
    // Fix 6: Improve error handling in catch block
    console.error('❌ Sync holdings for item error:', {
      itemId: plaidItemId,
      message: error.message,
      status: error.response?.status,
      plaidError: error.response?.data?.error_code,
      plaidMessage: error.response?.data?.error_message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
    
    // CRITICAL: Re-throw so calling function knows sync failed
    const failure = new Error(`Failed to sync holdings: ${error.response?.data?.error_message || error.message}`);
    failure.plaidErrorCode = error.response?.data?.error_code || null;
    throw failure;
  }
}

/**
 * Store the item's chequing/savings balances (cash in net worth). Runs on
 * every holdings sync, so an item linked before this existed picks cash up on
 * its next Sync without a re-link. A failure here never fails the holdings sync.
 * @returns {Promise<number|null>} cash accounts stored, or null if it failed
 */
async function syncCashBalances(accessToken, item, client, plaidAccounts) {
  if (!item) return null;
  try {
    const list = Array.isArray(plaidAccounts)
      ? plaidAccounts
      : (await plaidClient.accountsGet({ access_token: accessToken })).data.accounts;
    return await upsertCashAccounts(client, item, list);
  } catch (error) {
    console.error('Cash balance sync failed (holdings sync continues):', {
      itemId: item.id,
      plaidError: error.response?.data?.error_code,
      name: error?.name,
    });
    return null;
  }
}

/**
 * Store up to 24 months of the item's investment transactions (net worth
 * history). Never throws; returns counts or null.
 */
async function importInvestmentTransactions(accessToken, client, item, accounts, symbolBySecurity) {
  const result = await syncInvestmentTransactions(plaidClient, accessToken, client, item, accounts, {
    symbolBySecurity,
    symbolFor: (security, currency) => plaidSymbol(security, currency),
  });
  return result && { stored: result.stored, removed: result.removed, since: result.since };
}

/**
 * A broker's price is as old as its `institution_price_as_of`. Where a newer
 * market close is already stored for the same security, value the holding at
 * that, so a Sync after the nightly price job never puts back an older price.
 * Only where the broker's value is units x its price: a holding valued by the
 * broker's own total (an option, a bond) keeps it.
 */
async function keepNewerMarketPrices(client, userId, rows) {
  const held = rows.filter((row) => row.holdingId != null);
  if (held.length === 0) return 0;
  const ids = held.map((row) => row.holdingId);
  const dates = held.map((row) => (row.priceAsOf ? String(row.priceAsOf).slice(0, 10) : null));
  await client.query('SAVEPOINT price_dates');
  try {
    // The day each price is from (NULL when the institution gave none), so the
    // nightly job never puts an older close back over it.
    await client.query(
      `UPDATE holdings h SET price_as_of = st.as_of
         FROM unnest($2::int[], $3::date[]) AS st(holding_id, as_of)
        WHERE h.id = st.holding_id AND h.user_id = $1`,
      [userId, ids, dates]
    );
    const result = await client.query(
      `UPDATE holdings h
          SET current_price = lp.close,
              current_value = round(h.shares * lp.close, 2),
              pnl = round(h.shares * lp.close, 2) - h.total_invested,
              price_as_of = lp.price_date
         FROM securities s, latest_security_prices lp
        WHERE h.id = ANY($2::int[]) AND h.user_id = $1 AND h.price_as_of IS NOT NULL
          AND s.id = h.security_id AND s.is_active AND s.currency = h.currency
          AND lp.security_id = s.id AND lp.price_date > h.price_as_of`,
      [userId, ids]
    );
    await client.query('RELEASE SAVEPOINT price_dates');
    return result.rowCount || 0;
  } catch (error) {
    // Migration 035 not applied yet: the sync itself must still succeed.
    await client.query('ROLLBACK TO SAVEPOINT price_dates');
    console.error('Price dates not stored (sync continues):', { name: error?.name, code: error?.code });
    return 0;
  }
}

/**
 * What the institution says each account is worth, kept for the accuracy
 * check (account_reported_totals, migration 035). Never fails the sync.
 */
async function storeReportedTotals(client, item, totals) {
  for (const total of totals) {
    await client.query('SAVEPOINT reported_total');
    try {
      await client.query(
        `INSERT INTO account_reported_totals (user_id, source, account_ref, label, currency, reported_value, reported_at)
         VALUES ($1, 'plaid', $2, $3, $4, $5, now())
         ON CONFLICT (user_id, source, account_ref) DO UPDATE SET
           label = EXCLUDED.label, currency = EXCLUDED.currency,
           reported_value = EXCLUDED.reported_value, reported_at = EXCLUDED.reported_at`,
        [
          item.user_id,
          String(total.account.id),
          `${item.institution_name} ${total.account.account_name || ''}`.trim().slice(0, 255),
          total.currency,
          total.value,
        ]
      );
      await client.query('RELEASE SAVEPOINT reported_total');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT reported_total');
      console.error('Reported account total not stored (sync continues):', { name: error?.name, code: error?.code });
      return;
    }
  }
}

/** Leave this much of the run for the item in progress to finish and commit. */
const REFRESH_RESERVE_MS = 25000;

/**
 * Daily refresh of every investments connection, for every user. Without it
 * holdings and cash are as old as the last press of Sync. The longest-waiting
 * connections go first, so a run that stops for time picks up the rest next
 * time. One failing institution is recorded on its item (the accuracy checks
 * show it) and never stops the others.
 */
async function refreshAllItems(context) {
  const client = await getPool().connect();
  const result = { items: 0, synced: 0, failed: 0, leftForNextRun: 0 };
  try {
    const { rows } = await client.query(
      `SELECT * FROM plaid_items
        WHERE COALESCE(status, 'active') IN ('active', 'error')
        ORDER BY last_sync ASC NULLS FIRST, id`
    );
    const items = rows.filter(hasInvestmentsProduct);
    result.items = items.length;
    for (const [index, item] of items.entries()) {
      const remaining = typeof context?.getRemainingTimeInMillis === 'function' ? context.getRemainingTimeInMillis() : Infinity;
      if (remaining < REFRESH_RESERVE_MS) {
        result.leftForNextRun = items.length - index;
        break;
      }
      try {
        await syncHoldingsForItem(await decryptToken(item.access_token), item.id, client);
        result.synced++;
      } catch (error) {
        result.failed++;
        await recordHoldingsSyncError(client, item.id, error);
      }
    }
    console.log('Plaid daily refresh:', JSON.stringify(result));
    return result;
  } finally {
    client.release();
  }
}

/**
 * Delete Plaid holdings for these accounts whose symbol Plaid did not return
 * this run. `seenSymbols`: our plaid_accounts.id -> symbols synced now.
 * `accounts` must be the accounts Plaid answered for (answeredAccounts).
 */
async function removeStaleHoldings(client, userId, accounts, seenSymbols) {
  let removed = 0;
  for (const acc of accounts) {
    const keep = seenSymbols.get(acc.id) || [];
    const result = await client.query(
      `DELETE FROM holdings
        WHERE plaid_account_id = $1 AND user_id = $2 AND broker_source = 'plaid'
          AND NOT (symbol = ANY($3::text[]))`,
      [acc.id, userId, keep]
    );
    removed += result.rowCount || 0;
  }
  return removed;
}
