/**
 * Analytics Model - Aggregated portfolio analytics queries
 * Provides data for charts, visualizations, and dashboard summaries
 */

const db = require('../connection');
const { fxRateSql, DEFAULT_DISPLAY_CURRENCY } = require('./fx-sql');

// ============================================================================
// ALLOCATION ANALYTICS
// ============================================================================

/**
 * Get currency allocation breakdown
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of currency allocations with percentages
 */
async function getCurrencyAllocation(userId) {
    const query = `
        SELECT 
            currency,
            SUM(current_value) as value,
            COUNT(*) as holdings_count,
            ROUND(SUM(current_value) / NULLIF((
                SELECT SUM(current_value) 
                FROM holdings 
                WHERE user_id = $1 AND shares > 0
            ), 0) * 100, 2) as percentage
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        GROUP BY currency
        ORDER BY value DESC
    `;
    
    return await db.queryRows(query, [userId]);
}

/**
 * Get broker allocation breakdown
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of broker allocations with percentages
 */
async function getBrokerAllocation(userId) {
    // One row per broker and currency: amounts in different currencies are
    // never summed here. The API groups them into one slice per broker.
    const query = `
        SELECT 
            COALESCE(institution_name, broker_source, 'Unknown') as broker,
            currency,
            SUM(current_value) as value,
            COUNT(*) as holdings_count
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        GROUP BY COALESCE(institution_name, broker_source, 'Unknown'), currency
        ORDER BY broker, currency
    `;
    
    return await db.queryRows(query, [userId]);
}

/**
 * Get account type allocation breakdown
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of account type allocations with percentages
 */
async function getAccountTypeAllocation(userId) {
    // One row per account type and currency (see getBrokerAllocation).
    const query = `
        SELECT 
            COALESCE(pa.account_type, 'Manual') as type,
            h.currency,
            SUM(h.current_value) as value,
            COUNT(DISTINCT h.id) as holdings_count
        FROM holdings h
        LEFT JOIN plaid_accounts pa ON h.plaid_account_id = pa.id
        WHERE h.user_id = $1 AND h.shares > 0
        GROUP BY COALESCE(pa.account_type, 'Manual'), h.currency
        ORDER BY type, h.currency
    `;
    
    return await db.queryRows(query, [userId]);
}

/**
 * Get top holdings by value
 * @param {string} userId - User ID
 * @param {number} limit - Number of holdings to return (default: 10)
 * @returns {Promise<Array>} - Array of top holdings
 */
async function getTopHoldings(userId, limit = 10) {
    const query = `
        SELECT 
            symbol,
            company_name,
            current_value as value,
            ROUND(current_value / NULLIF((
                SELECT SUM(current_value) 
                FROM holdings 
                WHERE user_id = $1 AND shares > 0
            ), 0) * 100, 2) as percentage,
            pnl,
            ROUND(pnl / NULLIF(total_invested, 0) * 100, 2) as pnl_percentage,
            currency,
            shares
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        ORDER BY current_value DESC
        LIMIT $2
    `;
    
    return await db.queryRows(query, [userId, limit]);
}

/**
 * Chequing and savings balances (cash) from active Plaid links, in each
 * account's own currency. Credit cards are excluded (liabilities, not cash).
 *
 * The same account can arrive through two links (an investments link that also
 * shares chequing, plus a spending link at the same bank). Plaid gives it a
 * different account_id per link, so a row is dropped when another link at the
 * same institution has an account with the same last 4, name, type and
 * currency. The spending link's row wins (it refreshes on every transactions
 * sync), then the most recently synced.
 *
 * Also returns uninvested brokerage cash synced from Questrade's API
 * (account_type 'brokerage_cash'), so a broker's total includes its cash.
 * @param {string} userId
 * @returns {Promise<Array>} rows: id, institution, account_name, account_type, mask, currency, balance, last_synced
 */
async function getCashAccounts(userId) {
    const query = `
        WITH cash AS (
            SELECT
                ba.id,
                ba.bank_name AS institution,
                COALESCE(ba.source_metadata->>'accountName', '') AS account_name,
                ba.account_type,
                ba.account_number_last4 AS mask,
                ba.currency,
                ba.current_balance AS balance,
                ba.last_synced,
                COALESCE(ba.last_synced, 'epoch'::timestamp) AS synced_at,
                pi.id AS item_id,
                COALESCE(pi.institution_id, lower(ba.bank_name)) AS inst_key,
                CASE WHEN ba.source_metadata->>'feature' = 'spending' THEN 0 ELSE 1 END AS priority
            FROM bank_accounts ba
            JOIN plaid_items pi
              ON pi.id::text = ba.source_metadata->>'plaidItemId'
             AND pi.user_id = ba.user_id
            WHERE ba.user_id = $1
              AND ba.is_active = true
              AND ba.source = 'plaid'
              AND ba.account_type IN ('checking', 'savings')
              AND ba.current_balance IS NOT NULL
        )
        SELECT id, institution, account_name, account_type, mask, currency, balance, last_synced
        FROM cash c
        WHERE NOT EXISTS (
            SELECT 1 FROM cash o
            WHERE o.item_id <> c.item_id
              AND o.inst_key = c.inst_key
              AND o.account_type = c.account_type
              AND o.currency = c.currency
              AND COALESCE(o.mask, '') = COALESCE(c.mask, '')
              AND lower(o.account_name) = lower(c.account_name)
              -- o outranks c: spending first, then newest sync, then id as a tiebreak
              AND (o.priority, -EXTRACT(EPOCH FROM o.synced_at), o.id)
                < (c.priority, -EXTRACT(EPOCH FROM c.synced_at), c.id)
        )
        UNION ALL
        -- Uninvested cash in brokerage accounts synced from the broker's own API (Questrade).
        SELECT ba.id, ba.bank_name, COALESCE(ba.source_metadata->>'accountName', ''), ba.account_type,
               ba.account_number_last4, ba.currency, ba.current_balance, ba.last_synced
        FROM bank_accounts ba
        WHERE ba.user_id = $1
          AND ba.is_active = true
          AND ba.source = 'questrade'
          AND ba.account_type = 'brokerage_cash'
          AND ba.current_balance IS NOT NULL
        ORDER BY 2, 4, 3
    `;

    return await db.queryRows(query, [userId]);
}

// ============================================================================
// PERFORMANCE ANALYTICS
// ============================================================================

/**
 * Holdings with a per-row FX rate into `$2` (display currency) as of `$3`.
 * Shared by the two summary queries so totals are never summed across currencies.
 * Rows whose rate is NULL (no fx_rates row within the lookback) drop out of the
 * SUMs and are counted in missing_fx_count.
 */
function convertedHoldingsCte() {
    return `
        WITH h AS (
            SELECT
                holdings.*,
                ${fxRateSql('holdings.currency', '$2::text', '$3::date')} AS fx
            FROM holdings
            WHERE holdings.user_id = $1 AND holdings.shares > 0
        )`;
}

/**
 * Get overall performance summary, converted into one display currency.
 * @param {string} userId - User ID
 * @param {string} currency - Display currency (USD, CAD, INR)
 * @param {string} [asOfDate] - FX valuation date (YYYY-MM-DD), default Toronto today
 * @returns {Promise<Object>} - Performance summary object
 */
async function getPerformanceSummary(userId, currency = DEFAULT_DISPLAY_CURRENCY, asOfDate = torontoToday()) {
    const query = `${convertedHoldingsCte()}
        SELECT 
            SUM(total_invested * fx) as total_invested,
            SUM(current_value * fx) as total_value,
            SUM(pnl * fx) as total_pnl,
            ROUND(SUM(pnl * fx) / NULLIF(SUM(total_invested * fx), 0) * 100, 2) as return_percentage,
            SUM(day_change * fx) as total_day_change,
            ROUND(SUM(day_change * fx) / NULLIF(SUM(current_value * fx) - SUM(day_change * fx), 0) * 100, 2) as day_change_percentage,
            COUNT(*) as holdings_count,
            COUNT(*) FILTER (WHERE fx IS NULL) as missing_fx_count
        FROM h
    `;
    
    const result = await db.queryOne(query, [userId, currency, asOfDate]);
    return result || {};
}

/**
 * Get top winning holdings
 * @param {string} userId - User ID
 * @param {number} limit - Number of winners to return (default: 5)
 * @returns {Promise<Array>} - Array of top winning holdings
 */
async function getTopWinners(userId, limit = 5) {
    const query = `
        SELECT 
            symbol,
            company_name,
            pnl,
            ROUND(pnl / NULLIF(total_invested, 0) * 100, 2) as pnl_percentage,
            current_value,
            currency
        FROM holdings
        WHERE user_id = $1 AND shares > 0 AND pnl > 0
        ORDER BY pnl DESC
        LIMIT $2
    `;
    
    return await db.queryRows(query, [userId, limit]);
}

/**
 * Get top losing holdings
 * @param {string} userId - User ID
 * @param {number} limit - Number of losers to return (default: 5)
 * @returns {Promise<Array>} - Array of top losing holdings
 */
async function getTopLosers(userId, limit = 5) {
    const query = `
        SELECT 
            symbol,
            company_name,
            pnl,
            ROUND(pnl / NULLIF(total_invested, 0) * 100, 2) as pnl_percentage,
            current_value,
            currency
        FROM holdings
        WHERE user_id = $1 AND shares > 0 AND pnl < 0
        ORDER BY pnl ASC
        LIMIT $2
    `;
    
    return await db.queryRows(query, [userId, limit]);
}

/**
 * Get P&L breakdown by currency
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of P&L by currency
 */
async function getPnlByCurrency(userId) {
    const query = `
        SELECT 
            currency,
            SUM(pnl) as pnl,
            SUM(total_invested) as invested,
            ROUND(SUM(pnl) / NULLIF(SUM(total_invested), 0) * 100, 2) as return_percentage,
            SUM(current_value) AS value,
            SUM(day_change) AS day_change,
            COUNT(*) AS holdings_count
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        GROUP BY currency
        ORDER BY pnl DESC
    `;
    
    return await db.queryRows(query, [userId]);
}

// ============================================================================
// SUMMARY ANALYTICS
// ============================================================================

/**
 * Get overall portfolio summary statistics, converted into one display currency.
 * @param {string} userId - User ID
 * @param {string} currency - Display currency (USD, CAD, INR)
 * @param {string} [asOfDate] - FX valuation date (YYYY-MM-DD), default Toronto today
 * @returns {Promise<Object>} - Overall summary object
 */
async function getOverallSummary(userId, currency = DEFAULT_DISPLAY_CURRENCY, asOfDate = torontoToday()) {
    const query = `${convertedHoldingsCte()}
        SELECT 
            SUM(current_value * fx) as total_value,
            SUM(total_invested * fx) as total_invested,
            SUM(pnl * fx) as total_pnl,
            ROUND(SUM(pnl * fx) / NULLIF(SUM(total_invested * fx), 0) * 100, 2) as return_percentage,
            COUNT(*) as holdings_count,
            SUM(day_change * fx) as day_change,
            ROUND(SUM(day_change * fx) / NULLIF(SUM(current_value * fx) - SUM(day_change * fx), 0) * 100, 2) as day_change_percentage,
            COUNT(DISTINCT currency) as currencies_count,
            COUNT(DISTINCT COALESCE(institution_name, broker_source)) as brokers_count,
            COUNT(*) FILTER (WHERE fx IS NULL) as missing_fx_count,
            MAX(updated_at) as last_updated
        FROM h
    `;
    
    return await db.queryOne(query, [userId, currency, asOfDate]);
}

/**
 * Get list of currencies in portfolio
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of currency strings
 */
async function getCurrencies(userId) {
    const query = `
        SELECT DISTINCT currency
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        ORDER BY currency
    `;
    
    const rows = await db.queryRows(query, [userId]);
    return rows.map(row => row.currency);
}

/**
 * Get list of brokers in portfolio
 * @param {string} userId - User ID
 * @returns {Promise<Array>} - Array of broker strings
 */
async function getBrokers(userId) {
    const query = `
        SELECT DISTINCT COALESCE(institution_name, broker_source, 'Unknown') as broker
        FROM holdings
        WHERE user_id = $1 AND shares > 0
        ORDER BY broker
    `;
    
    const rows = await db.queryRows(query, [userId]);
    return rows.map(row => row.broker);
}

// ============================================================================
// MARKET DATA FRESHNESS AND NET WORTH HISTORY
// ============================================================================

const STALE_PRICE_DAYS = 5;

/**
 * Prices, FX, snapshot, and sync freshness for the user's held active securities.
 * Held: holdings.shares > 0, joined to an active security.
 * @param {string} userId
 */
async function getDataFreshness(userId) {
    const staleBefore = addCalendarDays(torontoToday(), -STALE_PRICE_DAYS);

    const priceQuery = `
        WITH held AS (
            SELECT DISTINCT h.security_id, s.market
            FROM holdings h
            JOIN securities s ON s.id = h.security_id
            WHERE h.user_id = $1
              AND h.shares > 0
              AND s.is_active
        )
        SELECT
            MIN(lsp.price_date) AS prices_as_of,
            COUNT(*) FILTER (
                WHERE lsp.price_date IS NULL OR lsp.price_date < $2::date
            )::int AS stale_price_count
        FROM held
        LEFT JOIN latest_security_prices lsp ON lsp.security_id = held.security_id
    `;

    const marketQuery = `
        WITH held AS (
            SELECT DISTINCT h.security_id, s.market
            FROM holdings h
            JOIN securities s ON s.id = h.security_id
            WHERE h.user_id = $1
              AND h.shares > 0
              AND s.is_active
        )
        SELECT held.market, MIN(lsp.price_date) AS price_date
        FROM held
        LEFT JOIN latest_security_prices lsp ON lsp.security_id = held.security_id
        GROUP BY held.market
        ORDER BY held.market
    `;

    const fxQuery = `
        SELECT MAX(rate_date) AS fx_as_of
        FROM fx_rates
        WHERE base = 'USD'
    `;

    const snapshotQuery = `
        SELECT MAX(snapshot_date) AS last_snapshot_date
        FROM portfolio_snapshots
        WHERE user_id = $1
    `;

    const syncQuery = `
        SELECT status, finished_at
        FROM job_runs
        WHERE job_name = 'market_data_sync'
        ORDER BY started_at DESC, id DESC
        LIMIT 1
    `;

    try {
        const [priceRow, marketRows, fxRow, snapshotRow, syncRow] = await Promise.all([
            db.queryOne(priceQuery, [userId, staleBefore]),
            db.queryRows(marketQuery, [userId]),
            db.queryOne(fxQuery),
            db.queryOne(snapshotQuery, [userId]),
            db.queryOne(syncQuery)
        ]);

        const pricesAsOfByMarket = {};
        (marketRows || []).forEach((row) => {
            pricesAsOfByMarket[row.market] = toIsoDate(row.price_date);
        });

        let lastSync = null;
        if (syncRow) {
            lastSync = {
                status: syncRow.status,
                finishedAt: syncRow.finished_at ? new Date(syncRow.finished_at).toISOString() : null
            };
        }

        return {
            pricesAsOf: toIsoDate(priceRow && priceRow.prices_as_of),
            pricesAsOfByMarket,
            stalePriceCount: parseInt(priceRow && priceRow.stale_price_count, 10) || 0,
            fxAsOf: toIsoDate(fxRow && fxRow.fx_as_of),
            lastSnapshotDate: toIsoDate(snapshotRow && snapshotRow.last_snapshot_date),
            lastSync
        };
    } catch (error) {
        console.error('Error fetching data freshness:', error);
        throw new Error('Failed to fetch data freshness');
    }
}

/**
 * Positions over time, shared with the agent's get_net_worth_history
 * (src/agent/tools/get_net_worth_history.ts keeps an identical copy; a test
 * checks they match). $1 = user id, $2 = first day.
 *
 * Shares on day d = shares held today - sum(Plaid transaction quantities
 * after d), per (Plaid account, security). Positions sold since are included
 * through their transactions. A row is `estimated` unless its account has
 * transactions imported back to d (plaid_items.investment_tx_since); manual
 * and Kite holdings have none, so they are today's shares at past prices.
 *
 * Output CTE `est`: (d, currency, value, estimated) in each holding currency.
 */
const NET_WORTH_POSITIONS_SQL = `
cur AS (
  SELECT h.plaid_account_id AS acct, h.security_id, h.currency, SUM(h.shares) AS shares
  FROM holdings h
  JOIN securities s ON s.id = h.security_id
  WHERE h.user_id = $1 AND h.shares > 0 AND s.is_active AND s.currency = h.currency
  GROUP BY h.plaid_account_id, h.security_id, h.currency
),
tx AS (
  SELECT t.plaid_account_id AS acct,
         COALESCE(t.security_id, hh.security_id) AS security_id,
         t.trade_date, t.quantity
  FROM investment_transactions t
  LEFT JOIN LATERAL (
    SELECT h.security_id FROM holdings h
    WHERE h.user_id = t.user_id AND h.broker_source = 'plaid'
      AND h.plaid_account_id = t.plaid_account_id AND h.symbol = t.symbol
      AND h.security_id IS NOT NULL
    LIMIT 1
  ) hh ON true
  WHERE t.user_id = $1 AND t.quantity <> 0 AND t.trade_date > $2::date
),
keys AS (
  SELECT acct, security_id, currency FROM cur
  UNION
  SELECT tx.acct, tx.security_id, s.currency
  FROM tx JOIN securities s ON s.id = tx.security_id
  WHERE s.is_active
),
cov AS (
  SELECT pa.id AS acct, pi.investment_tx_since AS since
  FROM plaid_accounts pa
  JOIN plaid_items pi ON pi.id = pa.plaid_item_id
  WHERE pi.user_id = $1 AND pi.investment_tx_since IS NOT NULL
),
days AS (
  SELECT DISTINCT sp.price_date AS d
  FROM security_prices sp
  WHERE sp.security_id IN (SELECT security_id FROM keys)
    AND sp.price_date >= $2::date
),
pos AS (
  SELECT days.d, k.security_id, k.currency,
         GREATEST(COALESCE(c.shares, 0) - COALESCE((
           SELECT SUM(tx.quantity) FROM tx
           WHERE tx.acct = k.acct AND tx.security_id = k.security_id AND tx.trade_date > days.d
         ), 0), 0) AS shares,
         (cov.since IS NULL OR days.d < cov.since) AS estimated
  FROM days
  CROSS JOIN keys k
  LEFT JOIN cur c ON c.acct IS NOT DISTINCT FROM k.acct AND c.security_id = k.security_id
  LEFT JOIN cov ON cov.acct = k.acct
),
est AS (
  SELECT pos.d, pos.currency, SUM(pos.shares * px.close) AS value, bool_or(pos.estimated) AS estimated
  FROM pos
  JOIN LATERAL (
    SELECT p.close FROM security_prices p
    WHERE p.security_id = pos.security_id AND p.price_date <= pos.d
    ORDER BY p.price_date DESC LIMIT 1
  ) px ON true
  WHERE pos.shares > 0
  GROUP BY pos.d, pos.currency
)`;

const NET_WORTH_HISTORY_SQL = `
WITH ${NET_WORTH_POSITIONS_SQL.trim()},
snap AS (
  SELECT snapshot_date AS d, currency, market_value AS value
  FROM portfolio_snapshots
  WHERE user_id = $1 AND snapshot_date >= $2::date
),
merged AS (
  SELECT d, currency, value, CASE WHEN estimated THEN 'estimated' ELSE 'rebuilt' END AS kind FROM est
  WHERE d NOT IN (SELECT d FROM snap)
  UNION ALL
  SELECT d, currency, value, 'actual' FROM snap
),
converted AS (
  SELECT m.d, m.kind, m.currency, m.value,
         CASE WHEN m.currency = 'USD' THEN 1 ELSE src.rate END AS usd_per_unit_inv,
         CASE WHEN $3 = 'USD' THEN 1 ELSE tgt.rate END AS usd_to_target
  FROM merged m
  LEFT JOIN LATERAL (
    SELECT rate FROM fx_rates WHERE base = 'USD' AND quote = m.currency AND rate_date <= m.d
    ORDER BY rate_date DESC LIMIT 1
  ) src ON true
  LEFT JOIN LATERAL (
    SELECT rate FROM fx_rates WHERE base = 'USD' AND quote = $3 AND rate_date <= m.d
    ORDER BY rate_date DESC LIMIT 1
  ) tgt ON true
)
SELECT d AS date,
       round(SUM(value / usd_per_unit_inv * usd_to_target), 2) AS value,
       bool_or(kind = 'estimated') AS estimated,
       bool_or(kind = 'rebuilt') AS rebuilt,
       count(*) FILTER (WHERE usd_per_unit_inv IS NULL OR usd_to_target IS NULL) AS missing_fx
FROM converted
GROUP BY d
ORDER BY d
`;

/**
 * Daily net worth in `currency` from `startDate` through the latest priced day.
 * Nightly snapshots win on their days ("actual"). Other days come from
 * positions rebuilt from Plaid transactions ("rebuilt") or, where there are
 * none, today's holdings at that day's close ("estimated").
 */
async function getNetWorthHistory(userId, startDate, currency) {
    return await db.queryRows(NET_WORTH_HISTORY_SQL, [userId, startDate, currency]);
}

function torontoToday(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(now);
}

function addCalendarDays(isoDate, days) {
    const parts = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
}

function toIsoDate(value) {
    if (value == null || value === '') {
        return null;
    }
    if (typeof value === 'string') {
        const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
        return match ? match[1] : null;
    }
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value.toISOString().slice(0, 10);
    }
    return null;
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    // Allocation analytics
    getCurrencyAllocation,
    getBrokerAllocation,
    getAccountTypeAllocation,
    getTopHoldings,
    getCashAccounts,
    
    // Performance analytics
    getPerformanceSummary,
    getTopWinners,
    getTopLosers,
    getPnlByCurrency,
    
    // Summary analytics
    getOverallSummary,
    getCurrencies,
    getBrokers,

    // Market data
    getDataFreshness,
    getNetWorthHistory,
    NET_WORTH_POSITIONS_SQL,
    NET_WORTH_HISTORY_SQL
};

