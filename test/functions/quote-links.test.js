/**
 * Links from a holding to public quote sites: built from the data in
 * src/shared/quote-sites.js, and left out whenever the listing is not sure.
 */
jest.mock('../../src/database/connection', () => ({ getPool: jest.fn(), query: jest.fn(), queryOne: jest.fn(), queryRows: jest.fn() }));

const { listingOf, quoteLinksOf } = require('../../src/shared/quote-links');
const sites = require('../../src/shared/quote-sites');
const { _internals } = require('../../src/functions/portfolio-api/index');

const urls = (holding, data) => Object.fromEntries(quoteLinksOf(holding, data).map((link) => [link.id, link.url]));

describe('listingOf', () => {
  it('reads the venue from the symbol suffix and drops the suffix from the ticker', () => {
    expect(listingOf({ symbol: 'SHOP.TO', currency: 'CAD' })).toEqual({ venue: 'TSX', ticker: 'SHOP' });
    expect(listingOf({ symbol: 'fl.v', currency: 'CAD' })).toEqual({ venue: 'TSXV', ticker: 'FL' });
    expect(listingOf({ symbol: 'INFY.NS', currency: 'INR' })).toEqual({ venue: 'NSE', ticker: 'INFY' });
    expect(listingOf({ symbol: 'AMZN.NE', currency: 'CAD' })).toEqual({ venue: 'NEO', ticker: 'AMZN' });
  });

  it('falls back to the exchange on the holding, then on its security', () => {
    expect(listingOf({ symbol: 'WABAG', exchange: 'nse', currency: 'INR' })).toEqual({ venue: 'NSE', ticker: 'WABAG' });
    expect(listingOf({ symbol: 'XIU', security_exchange: 'TSX', currency: 'CAD' })).toEqual({ venue: 'TSX', ticker: 'XIU' });
    expect(listingOf({ symbol: 'VOO', exchange: 'ARCX', currency: 'USD' })).toEqual({ venue: 'US', ticker: 'VOO' });
  });

  it('takes a US dollar ticker with no exchange as a US listing, and keeps share classes', () => {
    expect(listingOf({ symbol: 'BRK.B', currency: 'USD' })).toEqual({ venue: 'US', ticker: 'BRK.B' });
  });

  it('gives nothing when the listing is not sure', () => {
    // A Canadian or Indian ticker with no venue: guessing one can open another company's page.
    expect(listingOf({ symbol: 'SHOP', currency: 'CAD' })).toBeNull();
    expect(listingOf({ symbol: 'INFY', currency: 'INR' })).toBeNull();
    expect(listingOf({ symbol: 'ABC', exchange: 'SOMEWHERE NEW', currency: 'EUR' })).toBeNull();
  });

  it('gives nothing for funds, bonds, cash and codes that are not tickers', () => {
    expect(listingOf({ symbol: 'MF:120503', currency: 'INR', product: 'MF' })).toBeNull();
    expect(listingOf({ symbol: 'BOND:INE000A00000', currency: 'INR' })).toBeNull();
    expect(listingOf({ symbol: 'CUR:CAD', currency: 'CAD' })).toBeNull();
    expect(listingOf({ symbol: 'INE956G01038', currency: 'INR', exchange: 'NSE' })).toBeNull();
    expect(listingOf({ symbol: 'FUNDX', currency: 'USD', product: 'MF' })).toBeNull();
    expect(listingOf({ symbol: 'NOT A TICKER', currency: 'USD' })).toBeNull();
    expect(listingOf({ symbol: '', currency: 'USD' })).toBeNull();
    expect(listingOf(null)).toBeNull();
  });
});

describe('quoteLinksOf', () => {
  it('builds each site in the order of the data, main one first', () => {
    const links = quoteLinksOf({ symbol: 'WABAG', exchange: 'NSE', currency: 'INR' });
    expect(links).toEqual([
      { id: 'google_finance', label: 'Google Finance', url: 'https://www.google.com/finance?q=NSE:WABAG' },
      { id: 'tradingview', label: 'TradingView', url: 'https://www.tradingview.com/symbols/NSE-WABAG/' },
    ]);
  });

  it('uses the forms checked by hand for US, Toronto and BSE', () => {
    expect(urls({ symbol: 'TSLA', currency: 'USD' })).toEqual({
      google_finance: 'https://www.google.com/finance?q=NASDAQ:TSLA',
      tradingview: 'https://www.tradingview.com/symbols/TSLA/',
    });
    expect(urls({ symbol: 'SHOP.TO', currency: 'CAD' })).toEqual({
      google_finance: 'https://www.google.com/finance?q=TSE:SHOP',
      tradingview: 'https://www.tradingview.com/symbols/TSX-SHOP/',
    });
    expect(urls({ symbol: 'ELCIDIN.BO', currency: 'INR' }).google_finance).toBe('https://www.google.com/finance?q=BOM:ELCIDIN');
  });

  it('leaves a site out where it has no page for the venue (a depositary receipt on Cboe Canada)', () => {
    expect(urls({ symbol: 'AMZN.NE', currency: 'CAD' })).toEqual({ tradingview: 'https://www.tradingview.com/symbols/NEO-AMZN/' });
    // No site lists this venue: no links at all, never a broken one.
    expect(quoteLinksOf({ symbol: 'CURA.CN', currency: 'CAD' })).toEqual([]);
  });

  it('encodes the ticker', () => {
    expect(urls({ symbol: 'M&M.NS', currency: 'INR' }).tradingview).toBe('https://www.tradingview.com/symbols/NSE-M%26M/');
  });

  it('needs no code change for a new exchange or a new site: a row of data is enough', () => {
    const data = {
      ...sites,
      SUFFIX_VENUES: { ...sites.SUFFIX_VENUES, '.L': 'LSE' },
      SITES: [
        ...sites.SITES.map((site) => (site.id === 'google_finance' ? { ...site, venues: { ...site.venues, LSE: 'LON:' } } : site)),
        { id: 'example', label: 'Example Quotes', url: 'https://quotes.example/{prefix}{ticker}', venues: { LSE: 'l/' } },
      ],
    };
    expect(urls({ symbol: 'VOD.L', currency: 'GBP' }, data)).toEqual({
      google_finance: 'https://www.google.com/finance?q=LON:VOD',
      example: 'https://quotes.example/l/VOD',
    });
  });

  it('every site in the data is an https link with both placeholders', () => {
    for (const site of sites.SITES) {
      expect(site.url.startsWith('https://')).toBe(true);
      expect(site.url).toContain('{prefix}');
      expect(site.url).toContain('{ticker}');
    }
  });
});

describe('GET /portfolio row', () => {
  const baseRow = { user_id: 'u', shares: '10', average_price: '5.00', current_price: '6.00', broker_source: 'manual', tags: null };

  it('carries quoteLinks, empty when there is no sure page', () => {
    const stock = _internals.transformHoldingToAPI({ ...baseRow, symbol: 'XIU', currency: 'CAD', security_exchange: 'TSX' });
    expect(stock.quoteLinks.map((link) => link.id)).toEqual(['google_finance', 'tradingview']);
    const fund = _internals.transformHoldingToAPI({ ...baseRow, symbol: 'MF:120503', currency: 'INR', product: 'MF' });
    expect(fund.quoteLinks).toEqual([]);
  });
});
