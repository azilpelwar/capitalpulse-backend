/**
 * Money fields for one Plaid investment holding.
 *
 * Plaid's `cost_basis` is the total original cost of the position (not per
 * share) and may be null when the institution does not report it.
 *
 * holdings.average_price is NOT NULL in the schema, so an unknown cost is
 * stored as average_price = 0 with total_invested and pnl NULL. The nightly
 * market-data job then keeps pnl NULL (shares * close - NULL), the analytics
 * SUMs skip the row for cost/P&L, and the agent's get_holdings already treats
 * average_price = 0 as "cost unavailable".
 */
/** ISO-10383 MICs of US venues (Nasdaq, NYSE, NYSE Arca, Cboe BZX, NYSE American, IEX). */
const US_MICS = new Set(['XNAS', 'XNGS', 'XNMS', 'XNCM', 'XNYS', 'ARCX', 'BATS', 'XASE', 'IEXG']);

function plaidHoldingMoney(holding, security = {}, accountCurrency = null) {
  const shares = parseFloat(holding.quantity) || 0;
  const quotedPrice = parseFloat(holding.institution_price) || 0;

  // The price is in the security's currency (Plaid: security.iso_currency_code is
  // "the currency code of the price given"). The holding's own code can be the
  // account's currency instead: Wealthsimple labels US stocks in a CAD account
  // as CAD while institution_price is in USD. Store the price currency.
  // A US trading venue settles the question when the institution mislabels both.
  const priceCurrency = plaidPriceCurrency(security, holding.iso_currency_code || accountCurrency);
  const holdingCurrency = holding.iso_currency_code || accountCurrency || priceCurrency;

  // What the institution says the position is worth. Units x price is not
  // always that: an option is priced per share and held per contract, a bond
  // per 100 of face value, and some institutions send no price at all. When
  // the two are in the same currency and disagree, the institution's own
  // value is the position's value, and the price becomes that value per unit
  // so units x price stays true everywhere it is recomputed.
  const institutionValue = parseFloat(holding.institution_value);
  let currentPrice = quotedPrice;
  let currentValue = shares * quotedPrice;
  if (holdingCurrency === priceCurrency && Number.isFinite(institutionValue) && shares !== 0) {
    const gap = Math.abs(institutionValue - currentValue);
    if (quotedPrice === 0 || gap > Math.max(0.01, Math.abs(institutionValue) * 0.005)) {
      currentValue = institutionValue;
      currentPrice = institutionValue / shares;
    }
  }

  let costBasis = holding.cost_basis == null ? NaN : parseFloat(holding.cost_basis);
  // cost_basis and institution_value are in the holding's currency. When that
  // differs from the price currency, convert cost with the rate implied by
  // the institution's own numbers (value in holding ccy vs shares * price).
  if (Number.isFinite(costBasis) && holdingCurrency !== priceCurrency) {
    if (Number.isFinite(institutionValue) && institutionValue > 0 && currentValue > 0) {
      costBasis = costBasis * (currentValue / institutionValue);
    } else {
      costBasis = NaN; // no safe rate: leave cost unknown rather than mix currencies
    }
  }
  const costKnown = Number.isFinite(costBasis) && shares > 0;

  if (!costKnown) {
    return {
      currency: priceCurrency,
      shares,
      currentPrice,
      currentValue,
      averagePrice: 0,
      totalInvested: null,
      pnl: null,
      costKnown: false
    };
  }

  return {
    currency: priceCurrency,
    shares,
    currentPrice,
    currentValue,
    averagePrice: costBasis / shares,
    totalInvested: costBasis,
    pnl: currentValue - costBasis,
    costKnown: true
  };
}

/**
 * Currency of a Plaid security's price: a US venue means USD, else the
 * security's own code, else `fallback` (holding/transaction/account code).
 */
function plaidPriceCurrency(security = {}, fallback = null) {
  return (US_MICS.has(security.market_identifier_code) && 'USD')
    || security.iso_currency_code || fallback || 'USD';
}

module.exports = { plaidHoldingMoney, plaidPriceCurrency };
