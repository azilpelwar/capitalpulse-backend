/**
 * Analytics Model - Aggregated portfolio analytics queries
 * Provides data for charts, visualizations, and dashboard summaries
 */

const db = require('../connection');
const { fxRateSql, DEFAULT_DISPLAY_CURRENCY } = require('./fx-sql');
const {
    currentHoldingsSql,
    holdingAccountTypeSql,
    holdingCostKnownSql,
    holdingSecurityKeySql,
} = require('../../shared/holding-classification');

/**
 * The rows GET /portfolio lists (shares > 0, newest row per symbol, Plaid
 * account and source), aliased `holdings`, so every count and total here is
 * over exactly the rows the holdings table shows. $1 = user id.
 */
const CURRENT_HOLDINGS = `${currentHoldingsSql('$1')} AS holdings`;
const COST_KNOWN = holdingCostKnownSql('holdings');

/**
 * Counts shared by the summary queries (FROM a set of holdings rows):
 *  - holdings_count / positions_count: rows, one per security per account;
 *  - securities_count: distinct securities (one security held in two
 *    accounts counts once);
 *  - cost_unknown_count: rows whose cost is unknown. They count in the value
 *    and are left out of invested, gain and return (both sides of the ratio).
 */
const COUNT_COLUMNS = `
            COUNT(*) as holdings_count,
            COUNT(*) as positions_count,
            COUNT(DISTINCT ${holdingSecurityKeySql('h')}) as securities_count,
            COUNT(*) FILTER (WHERE NOT ${holdingCostKnownSql('h')}) as cost_unknown_count,
            SUM(current_value * fx) FILTER (WHERE ${holdingCostKnownSql('h')}) as cost_known_value,`;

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
                FROM ${CURRENT_HOLDINGS}
            ), 0) * 100, 2) as percentage
        FROM ${CURRENT_HOLDINGS}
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
        FROM ${CURRENT_HOLDINGS}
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
    // type is a lower snake case key (tfsa, demat, mutual_fund_folio, manual
    // ...), NULL when nothing stored says what kind of account it is.
    // 'manual' is only a holding typed in by hand (migration 023).
    const query = `
        SELECT 
            ${holdingAccountTypeSql('h', 'pa')} as type,
            h.currency,
            SUM(h.current_value) as value,
            COUNT(DISTINCT h.id) as holdings_count
        FROM ${currentHoldingsSql('$1')} AS h
        LEFT JOIN plaid_accounts pa ON h.plaid_account_id = pa.id
        GROUP BY 1, h.currency
        ORDER BY type NULLS LAST, h.currency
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
                FROM ${CURRENT_HOLDINGS}
            ), 0) * 100, 2) as percentage,
            CASE WHEN ${COST_KNOWN} THEN pnl END as pnl,
            CASE WHEN ${COST_KNOWN} THEN ROUND(pnl / NULLIF(total_invested, 0) * 100, 2) END as pnl_percentage,
            ${COST_KNOWN} as cost_known,
            currency,
            shares
        FROM ${CURRENT_HOLDINGS}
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
 * Invested, gain and return over the holdings whose cost is known only. An
 * unknown-cost holding is in neither the gain nor the invested amount, so it
 * does not pull the return toward zero.
 */
const COST_SUMS = `
            SUM(total_invested * fx) FILTER (WHERE ${holdingCostKnownSql('h')}) as total_invested,
            SUM(pnl * fx) FILTER (WHERE ${holdingCostKnownSql('h')}) as total_pnl,
            ROUND(SUM(pnl * fx) FILTER (WHERE ${holdingCostKnownSql('h')})
                  / NULLIF(SUM(total_invested * fx) FILTER (WHERE ${holdingCostKnownSql('h')}), 0) * 100, 2) as return_percentage,`;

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
            FROM ${CURRENT_HOLDINGS}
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
            ${COST_SUMS}
            SUM(current_value * fx) as total_value,
            SUM(day_change * fx) as total_day_change,
            ROUND(SUM(day_change * fx) / NULLIF(SUM(current_value * fx) - SUM(day_change * fx), 0) * 100, 2) as day_change_percentage,
            ${COUNT_COLUMNS}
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
        FROM ${CURRENT_HOLDINGS}
        WHERE ${COST_KNOWN} AND pnl > 0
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
        FROM ${CURRENT_HOLDINGS}
        WHERE ${COST_KNOWN} AND pnl < 0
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
            SUM(pnl) FILTER (WHERE ${COST_KNOWN}) as pnl,
            SUM(total_invested) FILTER (WHERE ${COST_KNOWN}) as invested,
            ROUND(SUM(pnl) FILTER (WHERE ${COST_KNOWN})
                  / NULLIF(SUM(total_invested) FILTER (WHERE ${COST_KNOWN}), 0) * 100, 2) as return_percentage,
            SUM(current_value) AS value,
            SUM(current_value) FILTER (WHERE ${COST_KNOWN}) AS cost_known_value,
            SUM(day_change) AS day_change,
            COUNT(*) AS holdings_count,
            COUNT(*) FILTER (WHERE NOT ${COST_KNOWN}) AS cost_unknown_count
        FROM ${CURRENT_HOLDINGS}
        GROUP BY currency
        ORDER BY pnl DESC NULLS LAST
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
            ${COST_SUMS}
            ${COUNT_COLUMNS}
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
        FROM ${CURRENT_HOLDINGS}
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
        FROM ${CURRENT_HOLDINGS}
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
 * Every holding with shares > 0 counts (cash is separate, by design):
 * - priced (active security, same currency, has a price series): shares on
 *   day d = shares held today - sum(Plaid transaction quantities after d), per
 *   (Plaid account, security), at the last close on or before d. Before the
 *   first close of a series the first close is carried back flat, so a series
 *   that starts mid-range does not make the line step up. Positions sold
 *   since are included through their transactions.
 * - no price series (for example statement-imported funds): carried flat at
 *   the value the holding itself stores (current_value, else shares x
 *   current_price), the same number the summary total uses.
 * A row is `estimated` unless its account has transactions imported back to d
 * (plaid_items.investment_tx_since) and a real close on or before d.
 *
 * Nightly snapshots win on their days. A snapshot only knows the connections
 * linked that night, so positions of a connection (Plaid account, else broker
 * source) that is absent from that night's holding_snapshots are added on top
 * (`late`), and the day is then `estimated`. A new position inside a
 * connection the snapshot already knew is a real purchase and is not added,
 * unless a record proves it was held by then (`proof`: a statement dated on or
 * before that night, or a fund transaction). Statements arrive in any order, so
 * a fund can be held for years and imported a day after the first ones. Such
 * positions are added on top (`missed`) and the day is `estimated`. Another
 * source that keeps dated records adds a branch to `proof`. Snapshot rows are
 * matched by security, symbol or ISIN, because a fund's symbol changes from its
 * ISIN to its AMFI code once that is known.
 *
 * Output CTEs: `est` (d, currency, value, estimated) from positions only, and
 * `nw` (d, currency, value, kind) = snapshots + late + missed + est on other days, in
 * each holding currency.
 */
const NET_WORTH_POSITIONS_SQL = `
held AS (
  SELECT h.id AS holding_id, h.plaid_account_id AS acct, h.security_id,
         COALESCE(h.broker_source, '') AS src, h.currency, h.shares, h.symbol, h.isin,
         COALESCE(h.current_value, h.shares * h.current_price) AS carried,
         (s.id IS NOT NULL AND s.is_active AND s.currency = h.currency
          AND EXISTS (SELECT 1 FROM security_prices p WHERE p.security_id = s.id)) AS priced
  FROM holdings h
  LEFT JOIN securities s ON s.id = h.security_id
  WHERE h.user_id = $1 AND h.shares > 0
),
cur AS (
  SELECT acct, security_id, currency, SUM(shares) AS shares, array_agg(DISTINCT src) AS srcs
  FROM held
  WHERE priced
  GROUP BY acct, security_id, currency
),
flat AS (
  SELECT acct, security_id, src, currency, carried AS value
  FROM held
  WHERE NOT priced AND carried IS NOT NULL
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
  SELECT acct, security_id, currency, srcs FROM cur
  UNION
  SELECT tx.acct, tx.security_id, s.currency, NULL::text[]
  FROM tx JOIN securities s ON s.id = tx.security_id
  WHERE s.is_active
    AND NOT EXISTS (SELECT 1 FROM cur c WHERE c.acct = tx.acct AND c.security_id = tx.security_id)
    AND NOT EXISTS (SELECT 1 FROM flat f WHERE f.acct = tx.acct AND f.security_id = tx.security_id)
),
cov AS (
  SELECT pa.id AS acct, pi.investment_tx_since AS since
  FROM plaid_accounts pa
  JOIN plaid_items pi ON pi.id = pa.plaid_item_id
  WHERE pi.user_id = $1 AND pi.investment_tx_since IS NOT NULL
),
snap AS (
  SELECT snapshot_date AS d, currency, market_value AS value
  FROM portfolio_snapshots
  WHERE user_id = $1 AND snapshot_date >= $2::date
),
known AS (
  SELECT DISTINCT hs.snapshot_date AS d, hs.plaid_account_id AS acct, COALESCE(hs.broker_source, '') AS src
  FROM holding_snapshots hs
  WHERE hs.user_id = $1 AND hs.snapshot_date >= $2::date
),
days AS (
  SELECT DISTINCT sp.price_date AS d
  FROM security_prices sp
  WHERE sp.security_id IN (SELECT security_id FROM keys)
    AND sp.price_date >= $2::date
  UNION
  SELECT d FROM snap
  UNION
  SELECT g::date
  FROM generate_series($2::date, CURRENT_DATE, interval '1 day') g
  WHERE EXTRACT(ISODOW FROM g) < 6
    AND NOT EXISTS (SELECT 1 FROM keys)
    AND EXISTS (SELECT 1 FROM flat)
),
pos AS (
  SELECT days.d, k.acct, k.srcs, k.security_id, k.currency,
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
val AS (
  SELECT pos.d, pos.acct, pos.srcs, pos.currency,
         pos.shares * COALESCE(px.before, px.after) AS value,
         (pos.estimated OR px.before IS NULL) AS estimated
  FROM pos
  CROSS JOIN LATERAL (
    SELECT (SELECT p.close FROM security_prices p
             WHERE p.security_id = pos.security_id AND p.price_date <= pos.d
             ORDER BY p.price_date DESC LIMIT 1) AS before,
           (SELECT p.close FROM security_prices p
             WHERE p.security_id = pos.security_id AND p.price_date > pos.d
             ORDER BY p.price_date ASC LIMIT 1) AS after
  ) px
  WHERE pos.shares > 0 AND COALESCE(px.before, px.after) IS NOT NULL
  UNION ALL
  SELECT days.d, f.acct, ARRAY[f.src], f.currency, f.value, true
  FROM days CROSS JOIN flat f
),
est AS (
  SELECT d, currency, SUM(value) AS value, bool_or(estimated) AS estimated
  FROM val
  GROUP BY d, currency
),
late AS (
  SELECT v.d, v.currency, SUM(v.value) AS value
  FROM val v
  WHERE v.d IN (SELECT d FROM snap)
    AND EXISTS (SELECT 1 FROM known k WHERE k.d = v.d)
    AND NOT EXISTS (
      SELECT 1 FROM known k
      WHERE k.d = v.d
        AND CASE WHEN v.acct IS NOT NULL THEN k.acct = v.acct
                 ELSE k.acct IS NULL AND k.src = ANY(v.srcs) END
    )
  GROUP BY v.d, v.currency
),
proof AS (
  SELECT src, isin, MIN(d) AS since, array_remove(array_agg(DISTINCT amfi), NULL) AS amfi
  FROM (
    SELECT 'cas' AS src, isin, as_of AS d, amfi_code AS amfi
    FROM cas_positions WHERE user_id = $1 AND isin IS NOT NULL AND units > 0
    UNION ALL
    SELECT 'cas', isin, txn_date, NULL
    FROM mf_transactions WHERE user_id = $1 AND (balance > 0 OR (balance IS NULL AND units > 0))
  ) e
  GROUP BY src, isin
),
missed AS (
  SELECT sd.d, h.currency,
         SUM(COALESCE(CASE WHEN h.priced THEN h.shares * COALESCE(
           (SELECT p.close FROM security_prices p
             WHERE p.security_id = h.security_id AND p.price_date <= sd.d
             ORDER BY p.price_date DESC LIMIT 1),
           (SELECT p.close FROM security_prices p
             WHERE p.security_id = h.security_id AND p.price_date > sd.d
             ORDER BY p.price_date ASC LIMIT 1)) END, h.carried)) AS value
  FROM (SELECT DISTINCT d FROM snap) sd
  JOIN held h ON h.acct IS NULL
  JOIN proof ON proof.src = h.src AND proof.isin = h.isin AND proof.since <= sd.d
  WHERE EXISTS (SELECT 1 FROM known k WHERE k.d = sd.d AND k.acct IS NULL AND k.src = h.src)
    AND NOT EXISTS (
      SELECT 1 FROM holding_snapshots hs
      WHERE hs.user_id = $1 AND hs.snapshot_date = sd.d AND hs.plaid_account_id IS NULL
        AND COALESCE(hs.broker_source, '') = h.src
        AND (hs.security_id = h.security_id
             OR hs.symbol IN (h.symbol, h.isin, 'MF:' || h.isin, 'BOND:' || h.isin)
             OR hs.symbol IN (SELECT 'MF:' || code FROM unnest(proof.amfi) AS code))
    )
  GROUP BY sd.d, h.currency
),
nw AS (
  SELECT d, currency, value, CASE WHEN estimated THEN 'estimated' ELSE 'rebuilt' END AS kind
  FROM est
  WHERE d NOT IN (SELECT d FROM snap)
  UNION ALL
  SELECT d, currency, value, 'actual' FROM snap
  UNION ALL
  SELECT d, currency, value, 'estimated' FROM late
  UNION ALL
  SELECT d, currency, value, 'estimated' FROM missed WHERE value IS NOT NULL
)`;

const NET_WORTH_HISTORY_SQL = `
WITH ${NET_WORTH_POSITIONS_SQL.trim()},
merged AS (
  SELECT d, currency, value, kind FROM nw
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
 * none, today's holdings at that day's close ("estimated"). Holdings with no
 * price series are carried at their stored value (NET_WORTH_POSITIONS_SQL).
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

