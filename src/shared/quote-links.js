/**
 * Links from a holding to its page on public quote sites (news, financials,
 * technical charts). Everything site- or exchange-specific is data in
 * quote-sites.js; this file only works out where a holding is listed.
 */
const { isSyntheticSymbol } = require('./holding-classification');
const sites = require('./quote-sites');

/** A ticker as exchanges write one. Anything else (a name, a code with spaces) gets no link. */
const TICKER = /^[A-Z0-9][A-Z0-9.&-]{0,19}$/;

/** Products that are not exchange listings even when their symbol looks like a ticker. */
const UNLISTED_PRODUCTS = new Set(['MF', 'BOND']);

const upper = (value) => String(value == null ? '' : value).trim().toUpperCase();

/**
 * Where a holding is listed and under which ticker, or null when that is not
 * known for certain. Order: the venue suffix on the symbol (a broker sync or
 * a statement import wrote it), the exchange on the holding, the exchange of
 * its security, then the trading currency where that alone is enough.
 *
 * @param {{symbol?: string, exchange?: string|null, security_exchange?: string|null, currency?: string|null, product?: string|null}} holding
 * @param {typeof sites} [data]
 * @returns {{venue: string, ticker: string}|null}
 */
function listingOf(holding, data = sites) {
    if (!holding) return null;
    const symbol = upper(holding.symbol);
    if (isSyntheticSymbol(symbol) || UNLISTED_PRODUCTS.has(upper(holding.product))) return null;

    let ticker = symbol;
    let venue = null;
    // Longest suffix first, so ".NE" is not read as something shorter.
    const suffixes = Object.keys(data.SUFFIX_VENUES).sort((a, b) => b.length - a.length);
    const suffix = suffixes.find((s) => symbol.length > s.length && symbol.endsWith(s));
    if (suffix) {
        venue = data.SUFFIX_VENUES[suffix];
        ticker = symbol.slice(0, -suffix.length);
    }
    if (!venue) venue = data.EXCHANGE_VENUES[upper(holding.exchange)] || null;
    if (!venue) venue = data.EXCHANGE_VENUES[upper(holding.security_exchange)] || null;
    if (!venue) venue = data.CURRENCY_VENUES[upper(holding.currency)] || null;
    if (!venue || !TICKER.test(ticker)) return null;
    return { venue, ticker };
}

/**
 * The quote-site links of a holding, main one first. Empty when no site has
 * a page we can be sure of (funds, bonds, cash, an unknown exchange).
 *
 * @returns {Array<{id: string, label: string, url: string}>}
 */
function quoteLinksOf(holding, data = sites) {
    const listing = listingOf(holding, data);
    if (!listing) return [];
    const links = [];
    for (const site of data.SITES) {
        const prefix = site.venues[listing.venue];
        if (typeof prefix !== 'string') continue;
        links.push({
            id: site.id,
            label: site.label,
            // The prefix is our own data and is written as the sites spell it; the ticker is encoded.
            url: site.url.replace('{prefix}', prefix).replace('{ticker}', encodeURIComponent(listing.ticker)),
        });
    }
    return links;
}

module.exports = { listingOf, quoteLinksOf };
