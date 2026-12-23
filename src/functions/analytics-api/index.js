/**
 * Analytics API Lambda Handler
 * Provides aggregated portfolio data for charts and visualizations
 */

const { requestSummary } = require('../../shared/request-log');
const analyticsModel = require('../../database/models/analytics');
const accuracyModel = require('../../database/models/accuracy');
const { parseDisplayCurrency } = require('../../database/models/fx-sql');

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
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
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

// ============================================================================
// ACTION HANDLERS
// ============================================================================

/**
 * Get allocation breakdowns (currency, broker, account type, top holdings)
 */
async function getAllocationData(userId) {
  try {
    console.log(`Fetching allocation data for user: ${userId}`);
    
    // Execute all queries in parallel for better performance
    const [currencyAllocation, brokerAllocation, accountTypeAllocation, topHoldings, cashAccounts] = await Promise.all([
      analyticsModel.getCurrencyAllocation(userId),
      analyticsModel.getBrokerAllocation(userId),
      analyticsModel.getAccountTypeAllocation(userId),
      analyticsModel.getTopHoldings(userId, 10),
      analyticsModel.getCashAccounts(userId)
    ]);
    
    // Transform results to match expected format
    const response = {
      byCurrency: currencyAllocation.map(row => ({
        currency: row.currency,
        value: parseFloat(row.value) || 0,
        holdingsCount: parseInt(row.holdings_count) || 0,
        percentage: parseFloat(row.percentage) || 0
      })),
      byBroker: groupByCurrency(brokerAllocation, 'broker'),
      byAccountType: groupByCurrency(accountTypeAllocation, 'type'),
      topHoldings: topHoldings.map(row => ({
        symbol: row.symbol,
        companyName: row.company_name || null,
        value: parseFloat(row.value) || 0,
        percentage: parseFloat(row.percentage) || 0,
        // null when the holding's cost is unknown (costKnown false): not a gain of 0
        pnl: numberOrNull(row.pnl),
        pnlPercentage: numberOrNull(row.pnl_percentage),
        costKnown: row.cost_known !== false,
        currency: row.currency,
        shares: parseFloat(row.shares) || 0
      })),
      // Chequing/savings balances, each in its own currency (not in the
      // holdings slices above). The web app converts and adds them as Cash.
      cash: buildCash(cashAccounts)
    };
    
    // If no holdings found, return empty arrays with message
    if (response.byCurrency.length === 0) {
      return createResponse(200, {
        ...response,
        message: 'No holdings found'
      });
    }
    
    return createResponse(200, response);
    
  } catch (error) {
    console.error('Error fetching allocation data:', error);
    throw new Error(`Failed to fetch allocation data: ${error.message}`);
  }
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Counts every summary carries, so the numbers on a page add up:
 * holdingsCount = positionsCount = rows GET /portfolio returns (one per
 * security per account); securitiesCount = distinct securities;
 * costUnknownCount = positions with no known cost, which are in the value but
 * not in invested, gain or return; costKnownValue = value of the rest.
 */
function countFields(row) {
  return {
    holdingsCount: parseInt(row?.holdings_count, 10) || 0,
    positionsCount: parseInt(row?.positions_count ?? row?.holdings_count, 10) || 0,
    securitiesCount: parseInt(row?.securities_count, 10) || 0,
    costUnknownCount: parseInt(row?.cost_unknown_count, 10) || 0,
    costKnownValue: parseFloat(row?.cost_known_value) || 0
  };
}

/**
 * Group per-currency rows (one per slice and currency) into one slice each.
 * byCurrency keeps each currency's own amount so the client converts every
 * currency at its own rate. value and percentage are the old native sums
 * (mixed currencies), kept for older clients only.
 */
function groupByCurrency(rows, key) {
  const slices = new Map();
  let total = 0;
  for (const row of rows || []) {
    const name = row[key];
    const value = parseFloat(row.value) || 0;
    const count = parseInt(row.holdings_count) || 0;
    total += value;
    const slice = slices.get(name) || { [key]: name, value: 0, holdingsCount: 0, percentage: 0, byCurrency: [] };
    slice.value += value;
    slice.holdingsCount += count;
    slice.byCurrency.push({
      currency: String(row.currency || '').toUpperCase(),
      value,
      holdingsCount: count
    });
    slices.set(name, slice);
  }
  return [...slices.values()]
    .map(slice => ({
      ...slice,
      value: Math.round(slice.value * 100) / 100,
      percentage: total > 0 ? Math.round((slice.value / total) * 10000) / 100 : 0
    }))
    .sort((a, b) => b.value - a.value);
}

/**
 * Cash section of the allocation response. Amounts stay in each account's
 * currency; byCurrency sums only within one currency (never across).
 */
function buildCash(rows) {
  const accounts = (rows || []).map(row => ({
    id: String(row.id),
    institution: row.institution,
    accountName: row.account_name || null,
    accountType: row.account_type,
    mask: row.mask || null,
    currency: String(row.currency || '').toUpperCase(),
    balance: parseFloat(row.balance) || 0,
    asOf: row.last_synced ? new Date(row.last_synced).toISOString() : null
  }));
  const totals = new Map();
  for (const acc of accounts) {
    const t = totals.get(acc.currency) || { currency: acc.currency, value: 0, accountsCount: 0 };
    t.value = Math.round((t.value + acc.balance) * 100) / 100;
    t.accountsCount += 1;
    totals.set(acc.currency, t);
  }
  return { accounts, byCurrency: [...totals.values()] };
}

/**
 * Get P&L metrics (winners, losers, summary)
 */
async function getPerformanceData(userId, currency) {
  try {
    console.log(`Fetching performance data for user: ${userId}`);
    
    // Execute all queries in parallel
    const [summary, winners, losers, pnlByCurrency] = await Promise.all([
      analyticsModel.getPerformanceSummary(userId, currency),
      analyticsModel.getTopWinners(userId, 5),
      analyticsModel.getTopLosers(userId, 5),
      analyticsModel.getPnlByCurrency(userId)
    ]);
    
    const response = {
      // summary.* is converted into `currency`; winners, losers and byCurrency stay in each row's own currency
      currency,
      summary: {
        currency,
        missingFxCount: parseInt(summary.missing_fx_count, 10) || 0,
        // invested, P&L and return cover holdings with a known cost only
        totalInvested: parseFloat(summary.total_invested) || 0,
        totalValue: parseFloat(summary.total_value) || 0,
        totalPnl: parseFloat(summary.total_pnl) || 0,
        returnPercentage: parseFloat(summary.return_percentage) || 0,
        ...countFields(summary),
        totalDayChange: parseFloat(summary.total_day_change) || 0,
        dayChangePercentage: parseFloat(summary.day_change_percentage) || 0
      },
      winners: winners.map(row => ({
        symbol: row.symbol,
        companyName: row.company_name || null,
        pnl: parseFloat(row.pnl) || 0,
        pnlPercentage: parseFloat(row.pnl_percentage) || 0,
        currentValue: parseFloat(row.current_value) || 0,
        currency: row.currency
      })),
      losers: losers.map(row => ({
        symbol: row.symbol,
        companyName: row.company_name || null,
        pnl: parseFloat(row.pnl) || 0,
        pnlPercentage: parseFloat(row.pnl_percentage) || 0,
        currentValue: parseFloat(row.current_value) || 0,
        currency: row.currency
      })),
      byCurrency: pnlByCurrency.map(row => ({
        currency: row.currency,
        pnl: parseFloat(row.pnl) || 0,
        invested: parseFloat(row.invested) || 0,
        returnPercentage: parseFloat(row.return_percentage) || 0,
        value: parseFloat(row.value) || 0,
        dayChange: parseFloat(row.day_change) || 0,
        holdingsCount: parseInt(row.holdings_count, 10) || 0,
        costUnknownCount: parseInt(row.cost_unknown_count, 10) || 0,
        costKnownValue: parseFloat(row.cost_known_value) || 0
      }))
    };
    
    // If no holdings found, return empty arrays with message
    if (!summary || !(parseInt(summary.holdings_count, 10) > 0)) {
      return createResponse(200, {
        ...response,
        message: 'No holdings found'
      });
    }
    
    return createResponse(200, response);
    
  } catch (error) {
    console.error('Error fetching performance data:', error);
    throw new Error(`Failed to fetch performance data: ${error.message}`);
  }
}

/**
 * Get overall portfolio statistics
 */
async function getSummaryData(userId, currency) {
  try {
    console.log(`Fetching summary data for user: ${userId}`);
    
    // Execute all queries in parallel
    const [summary, currencies, brokers, freshness, accuracy] = await Promise.all([
      analyticsModel.getOverallSummary(userId, currency),
      analyticsModel.getCurrencies(userId),
      analyticsModel.getBrokers(userId),
      analyticsModel.getDataFreshness(userId),
      // Never throws: a check that cannot run is listed in accuracy.notChecked.
      accuracyModel.getAccuracyChecks(userId, currency)
    ]);
    
    const response = {
      // All amounts below are converted into this currency with fx_rates
      currency,
      missingFxCount: parseInt(summary?.missing_fx_count, 10) || 0,
      totalValue: parseFloat(summary?.total_value) || 0,
      totalInvested: parseFloat(summary?.total_invested) || 0,
      totalPnl: parseFloat(summary?.total_pnl) || 0,
      returnPercentage: parseFloat(summary?.return_percentage) || 0,
      ...countFields(summary),
      dayChange: parseFloat(summary?.day_change) || 0,
      dayChangePercentage: parseFloat(summary?.day_change_percentage) || 0,
      currencies: currencies || [],
      currenciesCount: currencies?.length || 0,
      brokers: brokers || [],
      brokersCount: brokers?.length || 0,
      lastUpdated: summary?.last_updated || null,
      pricesAsOf: freshness.pricesAsOf,
      pricesAsOfByMarket: freshness.pricesAsOfByMarket,
      stalePriceCount: freshness.stalePriceCount,
      fxAsOf: freshness.fxAsOf,
      lastSnapshotDate: freshness.lastSnapshotDate,
      lastSync: freshness.lastSync,
      // Can these figures be trusted, and if not why (docs/ACCURACY.md).
      accuracy
    };
    
    // If no holdings found, return zeros with message
    if (!summary || !(parseInt(summary.holdings_count, 10) > 0)) {
      return createResponse(200, {
        ...response,
        message: 'No holdings found'
      });
    }
    
    return createResponse(200, response);
    
  } catch (error) {
    console.error('Error fetching summary data:', error);
    if (error.message === 'Failed to fetch data freshness') {
      throw new Error('Failed to fetch summary data');
    }
    throw new Error(`Failed to fetch summary data: ${error.message}`);
  }
}

const HISTORY_RANGES = {
  '1M': 1,
  '3M': 3,
  '6M': 6,
  '1Y': 12
};

const HISTORY_CURRENCIES = ['USD', 'CAD', 'INR', 'EUR', 'GBP'];

const HISTORY_METHOD = "actual: nightly snapshot; the last point is the current investments total. rebuilt: positions rebuilt from Plaid investment transactions, valued at that day's close. estimated: today's holdings at that day's close (no transactions that far back); holdings with no price history are carried at their current value, and connections linked after a snapshot are added to it. Cash is not included. Converted with each day's FX rate.";

function isTrue(value) {
  return value === true || value === 't' || value === 'true';
}

/**
 * Net worth history. Rejects unknown range or currency with 400.
 */
async function getHistoryData(userId, query) {
  const parsed = parseHistoryParams(query);
  if (parsed.error) {
    return createResponse(400, {
      error: 'Invalid parameters',
      message: parsed.error
    });
  }

  try {
    const today = torontoToday();
    const startDate = subtractMonths(today, parsed.months);
    const rows = await analyticsModel.getNetWorthHistory(userId, startDate, parsed.currency);
    const points = [];

    (rows || []).forEach((row) => {
      const date = toIsoDate(row.date);
      const missingFx = Number(row.missing_fx) || 0;
      if (missingFx > 0) {
        console.warn('Dropping net worth history point with missing FX', { date, missingFx });
        return;
      }
      const value = parseFloat(row.value);
      if (!Number.isFinite(value)) {
        console.warn('Dropping net worth history point with non-numeric value', { date });
        return;
      }
      const estimated = isTrue(row.estimated);
      const rebuilt = !estimated && isTrue(row.rebuilt);
      points.push({
        date,
        value,
        estimated,
        source: estimated ? 'estimated' : rebuilt ? 'rebuilt' : 'actual'
      });
    });

    // Last point = the investments total the summary shows right now (same
    // query), so the chart always ends on the number above it.
    const current = await currentInvestmentsPoint(userId, parsed.currency, today);
    if (current) {
      while (points.length > 0 && points[points.length - 1].date >= current.date) {
        points.pop();
      }
      points.push({ date: current.date, value: current.value, estimated: false, source: 'actual' });
    }

    const firstActual = points.find((point) => point.source === 'actual');
    const firstRebuilt = points.find((point) => point.source === 'rebuilt');

    return createResponse(200, {
      currency: parsed.currency,
      range: parsed.range,
      points,
      firstActualDate: firstActual ? firstActual.date : null,
      firstRebuiltDate: firstRebuilt ? firstRebuilt.date : null,
      current,
      method: HISTORY_METHOD
    });
  } catch (error) {
    console.error('Error fetching net worth history:', error);
    return createResponse(500, {
      error: 'Analytics API Error',
      message: 'Failed to fetch net worth history',
      timestamp: new Date().toISOString()
    });
  }
}

/**
 * Today's investments total, from the same query as the summary
 * (analyticsModel.getOverallSummary). Null when there are no holdings or the
 * total cannot be computed.
 */
async function currentInvestmentsPoint(userId, currency, today) {
  const summary = await analyticsModel.getOverallSummary(userId, currency, today);
  if (!summary || !(parseInt(summary.holdings_count, 10) > 0)) {
    return null;
  }
  const value = parseFloat(summary.total_value);
  if (!Number.isFinite(value)) {
    return null;
  }
  return { date: today, value: Math.round(value * 100) / 100 };
}

function parseHistoryParams(query) {
  const params = query || {};
  const range = (params.range == null || params.range === '')
    ? '1Y'
    : String(params.range).trim().toUpperCase();
  const currency = (params.currency == null || params.currency === '')
    ? 'USD'
    : String(params.currency).trim().toUpperCase();

  if (!Object.prototype.hasOwnProperty.call(HISTORY_RANGES, range)) {
    return { error: 'range must be one of 1M, 3M, 6M, 1Y' };
  }
  if (HISTORY_CURRENCIES.indexOf(currency) === -1) {
    return { error: 'currency must be one of USD, CAD, INR, EUR, GBP' };
  }

  return { range, currency, months: HISTORY_RANGES[range] };
}

function torontoToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

function subtractMonths(isoDate, months) {
  const parts = isoDate.split('-').map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  const target = new Date(Date.UTC(year, month - 1 - months, 1));
  const targetYear = target.getUTCFullYear();
  const targetMonth = target.getUTCMonth();
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  const mm = String(targetMonth + 1).padStart(2, '0');
  const dd = String(targetDay).padStart(2, '0');
  return `${targetYear}-${mm}-${dd}`;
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
    
    // Get action from query parameters
    const action = event.queryStringParameters?.action;
    
    console.log(`Analytics API - Action: ${action}, User: ${userId}`);
    
    if (!action) {
      return createResponse(400, { 
        error: 'Missing action parameter',
        message: 'Please specify an action: allocation, performance, summary, or history'
      });
    }
    
    let currency = null;
    if (action === 'summary' || action === 'performance') {
      currency = parseDisplayCurrency(event.queryStringParameters?.currency);
      if (!currency) {
        return createResponse(400, {
          error: 'Invalid parameters',
          message: 'currency must be one of USD, CAD, INR'
        });
      }
    }
    
    switch (action) {
      case 'allocation':
        return await getAllocationData(userId);
        
      case 'performance':
        return await getPerformanceData(userId, currency);
        
      case 'summary':
        return await getSummaryData(userId, currency);

      case 'history':
        return await getHistoryData(userId, event.queryStringParameters);
        
      default:
        return createResponse(400, { 
          error: 'Invalid action',
          message: 'Valid actions are: allocation, performance, summary, or history'
        });
    }
    
  } catch (error) {
    console.error('Analytics API Error:', error);
    
    // Determine appropriate HTTP status code
    let statusCode = 500;
    if (error.message.includes('not found') || error.message.includes('Not Found')) {
      statusCode = 404;
    } else if (error.message.includes('required') || error.message.includes('Invalid') || error.message.includes('Missing')) {
      statusCode = 400;
    } else if (error.message.includes('Unauthorized') || error.message.includes('authentication required')) {
      statusCode = 401;
    }
    
    return createResponse(statusCode, {
      error: 'Analytics API Error',
      // 4xx messages are our own validation/auth text; never echo 5xx internals
      message: statusCode < 500 ? error.message : 'Something went wrong. Please try again.',
      timestamp: new Date().toISOString()
    });
  }
};


exports._internals = { groupByCurrency };
