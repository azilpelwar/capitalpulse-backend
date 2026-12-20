/**
 * Plaid investment transactions (buys, sells, dividends, contributions,
 * withdrawals, fees) for one Plaid item, stored in investment_transactions.
 *
 * Net worth history uses them to rebuild what was held on each past day:
 * shares on day d = shares today - sum(quantity of transactions after d).
 *
 * Runs inside every investments holdings sync (link, Sync, Sync all). A
 * failure here never fails the holdings sync: the item keeps its last import.
 */
const { plaidPriceCurrency } = require('./cost-basis');

/** Plaid returns at most 24 months. */
const HISTORY_DAYS = 730;
/** Plaid's maximum page size for /investments/transactions/get. */
const PAGE_SIZE = 500;
/** Stop runaway paging if Plaid's total is ever wrong. */
const MAX_PAGES = 40;

const UPSERT_BATCH = 500;

const UPSERT_SQL = `
INSERT INTO investment_transactions
  (user_id, plaid_item_id, plaid_account_id, external_id, trade_date, type, subtype,
   name, symbol, security_name, isin, currency, quantity, price, amount, fees, amount_currency)
SELECT $1, $2, r.plaid_account_id, r.external_id, r.trade_date, r.type, r.subtype,
       r.name, r.symbol, r.security_name, r.isin, r.currency, r.quantity, r.price, r.amount, r.fees, r.amount_currency
FROM jsonb_to_recordset($3::jsonb) AS r(
  plaid_account_id int, external_id text, trade_date date, type text, subtype text,
  name text, symbol text, security_name text, isin text, currency text,
  quantity numeric, price numeric, amount numeric, fees numeric, amount_currency text)
ON CONFLICT (user_id, external_id) DO UPDATE SET
  plaid_item_id    = EXCLUDED.plaid_item_id,
  plaid_account_id = EXCLUDED.plaid_account_id,
  trade_date       = EXCLUDED.trade_date,
  type             = EXCLUDED.type,
  subtype          = EXCLUDED.subtype,
  name             = EXCLUDED.name,
  symbol           = EXCLUDED.symbol,
  security_name    = EXCLUDED.security_name,
  isin             = EXCLUDED.isin,
  currency         = EXCLUDED.currency,
  quantity         = EXCLUDED.quantity,
  price            = EXCLUDED.price,
  amount           = EXCLUDED.amount,
  fees             = EXCLUDED.fees,
  amount_currency  = EXCLUDED.amount_currency,
  -- A new symbol or currency needs a fresh security match from the nightly job.
  security_id      = CASE WHEN investment_transactions.symbol IS DISTINCT FROM EXCLUDED.symbol
                           OR investment_transactions.currency IS DISTINCT FROM EXCLUDED.currency
                          THEN NULL ELSE investment_transactions.security_id END,
  updated_at       = now()
`;

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function historyWindow(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - HISTORY_DAYS);
  return { startDate: isoDate(start), endDate: isoDate(end) };
}

/**
 * Share change for one transaction, signed the way history needs it.
 * Plaid documents buys as positive and sells as negative; some institutions
 * send both positive, so buys and sells are forced to the right sign. Cash
 * movements (dividends paid out, deposits, fees in cash) never change shares.
 */
function shareChange(tx) {
  const quantity = Number(tx.quantity);
  if (!Number.isFinite(quantity) || quantity === 0 || !tx.security_id) return 0;
  switch (tx.type) {
    case 'buy':
      return Math.abs(quantity);
    case 'sell':
      return -Math.abs(quantity);
    case 'cash':
      return 0;
    default:
      // transfer, fee (paid in shares), cancel: Plaid's sign is the direction.
      return quantity;
  }
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** All pages of /investments/transactions/get for the window. */
async function fetchInvestmentTransactions(plaidClient, accessToken, { startDate, endDate }) {
  const transactions = [];
  const securities = new Map();
  let total = Infinity;
  for (let page = 0; page < MAX_PAGES && transactions.length < total; page++) {
    const response = await plaidClient.investmentsTransactionsGet({
      access_token: accessToken,
      start_date: startDate,
      end_date: endDate,
      options: { count: PAGE_SIZE, offset: transactions.length },
    });
    const data = response.data || {};
    const batch = data.investment_transactions || [];
    for (const sec of data.securities || []) securities.set(sec.security_id, sec);
    total = Number(data.total_investment_transactions);
    if (!Number.isFinite(total)) total = transactions.length + batch.length;
    transactions.push(...batch);
    if (batch.length === 0) break;
  }
  return { transactions, securities };
}

/**
 * Upsert one item's transactions and drop rows in the window that Plaid no
 * longer returns (canceled or corrected). Returns counts for the sync result.
 *
 * @param {object} client pg client
 * @param {object} item plaid_items row
 * @param {object[]} accounts plaid_accounts rows for the item
 * @param {{transactions: object[], securities: Map}} fetched
 * @param {{startDate: string, endDate: string}} window
 * @param {object} opts
 * @param {Map<string,string>} opts.symbolBySecurity `${ourAccountId}:${plaidSecurityId}` -> holdings.symbol stored this sync
 * @param {(security: object, currency: string) => string} opts.symbolFor same symbol rule as the holdings sync
 */
async function storeInvestmentTransactions(client, item, accounts, fetched, window, opts) {
  const accountByPlaidId = new Map(accounts.map((acc) => [acc.plaid_account_id, acc]));
  const kept = [];
  const rows = [];
  const seen = new Set();
  let stored = 0;
  let skipped = 0;
  let since = null;

  for (const tx of fetched.transactions) {
    const account = accountByPlaidId.get(tx.account_id);
    if (!account || !tx.investment_transaction_id || !tx.date || seen.has(tx.investment_transaction_id)) {
      skipped++;
      continue;
    }
    const security = tx.security_id ? fetched.securities.get(tx.security_id) : null;
    const currency = security ? plaidPriceCurrency(security, tx.iso_currency_code || account.currency) : null;
    let symbol = opts.symbolBySecurity.get(`${account.id}:${tx.security_id}`) || null;
    if (!symbol && security && security.ticker_symbol) {
      symbol = opts.symbolFor(security, currency);
    }

    rows.push({
      plaid_account_id: account.id,
      external_id: tx.investment_transaction_id,
      trade_date: tx.date,
      type: String(tx.type || 'other').slice(0, 20),
      subtype: tx.subtype ? String(tx.subtype).slice(0, 40) : null,
      name: tx.name || null,
      symbol,
      security_name: security ? security.name || null : null,
      isin: security ? security.isin || null : null,
      currency,
      quantity: shareChange(tx),
      price: numberOrNull(tx.price),
      amount: numberOrNull(tx.amount),
      fees: numberOrNull(tx.fees),
      amount_currency: tx.iso_currency_code || null,
    });
    seen.add(tx.investment_transaction_id);
    kept.push(tx.investment_transaction_id);
    stored++;
    if (!since || tx.date < since) since = tx.date;
  }

  // One statement per batch: a few hundred rows must fit in the API's 29 s.
  for (let i = 0; i < rows.length; i += UPSERT_BATCH) {
    await client.query(UPSERT_SQL, [item.user_id, item.id, JSON.stringify(rows.slice(i, i + UPSERT_BATCH))]);
  }

  const removed = await client.query(
    `DELETE FROM investment_transactions
      WHERE plaid_item_id = $1 AND user_id = $2
        AND trade_date BETWEEN $3::date AND $4::date
        AND NOT (external_id = ANY($5::text[]))`,
    [item.id, item.user_id, window.startDate, window.endDate, kept]
  );

  // Earliest date we hold transactions from. Never moves later: an older
  // import stays valid when Plaid's 24-month window slides forward.
  await client.query(
    `UPDATE plaid_items
        SET investment_tx_since = CASE
              WHEN $2::date IS NULL THEN investment_tx_since
              WHEN investment_tx_since IS NULL OR $2::date < investment_tx_since THEN $2::date
              ELSE investment_tx_since END,
            investment_tx_synced_at = now()
      WHERE id = $1`,
    [item.id, since]
  );

  return { stored, skipped, removed: removed.rowCount || 0, since };
}

/**
 * Fetch and store one item's investment transactions. Never throws.
 * @returns {Promise<object|null>} counts, or null if Plaid or the DB failed
 */
async function syncInvestmentTransactions(plaidClient, accessToken, client, item, accounts, opts) {
  if (!item) return null;
  const window = historyWindow(opts.now);
  try {
    const fetched = await fetchInvestmentTransactions(plaidClient, accessToken, window);
    const result = await storeInvestmentTransactions(client, item, accounts, fetched, window, opts);
    console.log('Investment transactions synced', { itemId: item.id, ...result });
    return result;
  } catch (error) {
    // PRODUCT_NOT_READY is normal right after a link; the next Sync picks it up.
    console.error('Investment transactions sync failed (holdings sync continues):', {
      itemId: item.id,
      plaidError: error.response?.data?.error_code,
      name: error?.name,
    });
    return null;
  }
}

module.exports = {
  HISTORY_DAYS,
  historyWindow,
  shareChange,
  fetchInvestmentTransactions,
  storeInvestmentTransactions,
  syncInvestmentTransactions,
};
