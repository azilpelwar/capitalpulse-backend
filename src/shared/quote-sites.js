/**
 * Public quote sites a holding can link out to, as DATA.
 *
 * A link is `url` with {prefix} and {ticker} filled in. `venues` gives the
 * prefix that site uses for each venue; a venue that has no entry gets no
 * link on that site (never a guessed one). Adding an exchange, or a site, is
 * a row here and nothing else: the API sends ready links and the web app
 * shows whatever it is sent.
 *
 * Neither site documents a link format. What is here was checked by hand on
 * 2026-12-22:
 *  - Google Finance `?q=<EXCHANGE>:<TICKER>` redirects to the quote page and
 *    corrects a wrong US exchange itself (NASDAQ:KO opens KO on NYSE), so one
 *    prefix serves every US venue. A miss lands on the Finance home page.
 *    It has no page for depositary receipts on Cboe Canada, and looking one
 *    up under Toronto silently opens the US share, so NEO has no entry.
 *  - TradingView `symbols/<EXCHANGE>-<TICKER>/` needs the right exchange, but
 *    resolves a US ticker with no exchange at all.
 */
const SUFFIX_VENUES = {
    '.TO': 'TSX',
    '.V': 'TSXV',
    '.NE': 'NEO',
    '.CN': 'CSE',
    '.NS': 'NSE',
    '.BO': 'BSE',
};

/** Names an `exchange` column or a market identifier code can carry, to our venue keys. */
const EXCHANGE_VENUES = {
    NSE: 'NSE', XNSE: 'NSE',
    BSE: 'BSE', XBOM: 'BSE',
    TSX: 'TSX', XTSE: 'TSX',
    TSXV: 'TSXV', XTSX: 'TSXV',
    NEO: 'NEO', NEOE: 'NEO', XNEO: 'NEO',
    CSE: 'CSE', XCNQ: 'CSE',
    NASDAQ: 'US', XNAS: 'US',
    NYSE: 'US', XNYS: 'US',
    NYSEARCA: 'US', ARCX: 'US',
    NYSEAMERICAN: 'US', AMEX: 'US', XASE: 'US',
    BATS: 'US',
};

/** Trading currency to venue, only where one currency means one set of venues a site can resolve by itself. */
const CURRENCY_VENUES = { USD: 'US' };

/** Shown in this order; the first is the main button. */
const SITES = [
    {
        id: 'google_finance',
        label: 'Google Finance',
        url: 'https://www.google.com/finance?q={prefix}{ticker}',
        venues: { US: 'NASDAQ:', TSX: 'TSE:', TSXV: 'CVE:', NSE: 'NSE:', BSE: 'BOM:' },
    },
    {
        id: 'tradingview',
        label: 'TradingView',
        url: 'https://www.tradingview.com/symbols/{prefix}{ticker}/',
        venues: { US: '', TSX: 'TSX-', TSXV: 'TSXV-', NEO: 'NEO-', NSE: 'NSE-', BSE: 'BSE-' },
    },
];

module.exports = { SUFFIX_VENUES, EXCHANGE_VENUES, CURRENCY_VENUES, SITES };
