/**
 * Turn Plaid's investments answer into the rows to store, without losing a
 * position. Pure: no database, no Plaid client.
 *
 * Rules:
 * - Every holding Plaid lists for one of our accounts is kept. A security
 *   with no ticker (many mutual funds, GICs, bonds), or one Plaid sends no
 *   details for, is stored under an internal code (SEC:<isin, cusip, sedol or
 *   Plaid's id>) and shown by its name. Dropping it would understate the
 *   account by its whole value.
 * - A row is one security in one account. The same security listed twice in
 *   an account is one row with the units, cost and value added up. Two
 *   different securities that would get the same symbol in one account keep
 *   separate rows whatever order Plaid lists them in.
 * - Only accounts Plaid answered for can lose holdings. An account missing
 *   from the answer says nothing about what it holds.
 */
const { plaidHoldingMoney } = require('./cost-basis');

/** Yahoo-style suffix for Canadian venues, so the price job looks them up there. */
const MIC_SUFFIX = { XTSE: '.TO', XTSX: '.V', NEOE: '.NE', XNEO: '.NE', XCNQ: '.CN' };

/** Scheme of the internal code for a security that has no ticker. */
const SECURITY_SCHEME = 'SEC';

function clean(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

/** The ticker with its venue suffix (ZMMK -> ZMMK.TO), or null when Plaid has none. */
function tickerSymbol(security) {
  const ticker = clean(security && security.ticker_symbol);
  if (!ticker) return null;
  const suffix = MIC_SUFFIX[security.market_identifier_code];
  return suffix && !ticker.includes('.') ? ticker + suffix : ticker;
}

/** Internal code of a security: the most durable identifier Plaid gives. */
function internalSymbol(security, securityId) {
  const id = clean(security && security.isin) || clean(security && security.cusip)
    || clean(security && security.sedol) || String(securityId || 'UNKNOWN');
  return `${SECURITY_SCHEME}:${id}`.slice(0, 50);
}

/**
 * Symbol to store for a Plaid security (kept for the transactions import,
 * which has no other holdings to compare with).
 */
function plaidSymbol(security, _currency, _seen, securityId) {
  return tickerSymbol(security) || internalSymbol(security, securityId || (security && security.security_id));
}

function addNullable(a, b) {
  return a == null || b == null ? null : a + b;
}

/**
 * @param {Array} holdings - Plaid holdings
 * @param {Object} securityMap - Plaid security_id -> security
 * @param {Object} accountMap - Plaid account_id -> our plaid_accounts row
 * @returns {{rows: Array, notOurs: number}} rows: one per account and security
 */
function planPlaidHoldings(holdings, securityMap, accountMap) {
  let notOurs = 0;
  // One entry per (our account, Plaid security): the same security twice adds up.
  const merged = new Map();
  for (const holding of holdings || []) {
    const account = accountMap[holding.account_id];
    if (!account) {
      // An account of this login the user did not share with us.
      notOurs += 1;
      continue;
    }
    const security = securityMap[holding.security_id] || null;
    const money = plaidHoldingMoney(holding, security || {}, account.currency);
    const key = `${account.id}:${holding.security_id}`;
    const seen = merged.get(key);
    if (!seen) {
      merged.set(key, {
        account,
        securityId: holding.security_id,
        security,
        currency: money.currency,
        shares: money.shares,
        currentValue: money.currentValue,
        totalInvested: money.totalInvested,
        priceAsOf: holding.institution_price_as_of || null,
      });
      continue;
    }
    seen.shares += money.shares;
    seen.currentValue += money.currentValue;
    // Cost is known only when every lot reports it.
    seen.totalInvested = addNullable(seen.totalInvested, money.totalInvested);
    if ((holding.institution_price_as_of || '') > (seen.priceAsOf || '')) {
      seen.priceAsOf = holding.institution_price_as_of;
    }
  }

  // Symbols, per account. A ticker shared by two securities of one account:
  // the Canadian-dollar one with no venue is the CDR (AMZN in CAD next to the
  // US share) and gets .NE. Whatever still clashes after that keeps its
  // ticker for the first security (by Plaid id, so the choice is stable) and
  // an internal code for the others.
  const byAccount = new Map();
  for (const entry of merged.values()) {
    const list = byAccount.get(entry.account.id) || [];
    list.push(entry);
    byAccount.set(entry.account.id, list);
  }
  const rows = [];
  for (const list of byAccount.values()) {
    const tickers = new Map();
    for (const entry of list) {
      entry.symbol = tickerSymbol(entry.security) || internalSymbol(entry.security, entry.securityId);
      tickers.set(entry.symbol, (tickers.get(entry.symbol) || 0) + 1);
    }
    for (const entry of list) {
      if (tickers.get(entry.symbol) > 1 && entry.currency === 'CAD' && !entry.symbol.includes('.') && !entry.symbol.includes(':')) {
        entry.symbol += '.NE';
      }
    }
    const taken = new Set();
    for (const entry of [...list].sort((a, b) => String(a.securityId).localeCompare(String(b.securityId)))) {
      if (taken.has(entry.symbol)) entry.symbol = internalSymbol(null, entry.securityId);
      taken.add(entry.symbol);
    }
    for (const entry of list) {
      const costKnown = entry.totalInvested != null && entry.shares > 0;
      rows.push({
        account: entry.account,
        securityId: entry.securityId,
        symbol: entry.symbol,
        name: (entry.security && entry.security.name) || null,
        isin: clean(entry.security && entry.security.isin) || null,
        currency: entry.currency,
        shares: entry.shares,
        // Value per unit held, so units x price is the value everywhere.
        currentPrice: entry.shares !== 0 ? entry.currentValue / entry.shares : 0,
        currentValue: entry.currentValue,
        averagePrice: costKnown ? entry.totalInvested / entry.shares : 0,
        totalInvested: costKnown ? entry.totalInvested : null,
        pnl: costKnown ? entry.currentValue - entry.totalInvested : null,
        priceAsOf: entry.priceAsOf,
      });
    }
  }
  return { rows, notOurs };
}

/**
 * Our accounts that Plaid's answer covers: the ones in its `accounts` list.
 * Without that list, only accounts it lists a holding for are certain.
 */
function answeredAccounts(accounts, plaidAccounts, holdings) {
  const ids = new Set(
    Array.isArray(plaidAccounts)
      ? plaidAccounts.map((a) => a.account_id)
      : (holdings || []).map((h) => h.account_id),
  );
  return accounts.filter((account) => ids.has(account.plaid_account_id));
}

/** What the institution says each of our accounts is worth, for the accuracy check. */
function reportedTotals(accounts, plaidAccounts) {
  const byId = new Map((Array.isArray(plaidAccounts) ? plaidAccounts : []).map((a) => [a.account_id, a]));
  const totals = [];
  for (const account of accounts) {
    const balances = byId.get(account.plaid_account_id)?.balances;
    const value = balances && typeof balances.current === 'number' && Number.isFinite(balances.current) ? balances.current : null;
    if (value == null) continue;
    totals.push({
      account,
      value,
      currency: clean(balances.iso_currency_code || balances.unofficial_currency_code || account.currency) || null,
    });
  }
  return totals;
}

module.exports = { MIC_SUFFIX, SECURITY_SCHEME, planPlaidHoldings, plaidSymbol, tickerSymbol, internalSymbol, answeredAccounts, reportedTotals };
