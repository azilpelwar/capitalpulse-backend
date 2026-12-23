import type { ProviderId, SecurityRef } from './types.js';

function override(security: SecurityRef, provider: ProviderId): string | null {
  const value = security.symbolOverrides[provider];
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return null;
}

/**
 * Canadian venues other than the TSX and TSX Venture that Yahoo quotes under
 * their own suffix (Cboe Canada, CSE). A symbol stored with one of them, like a
 * CDR's AMZN.NE, is already Yahoo's symbol; adding .TO would never price it.
 */
const YAHOO_CA_VENUE = /\.(NE|CN)$/;

function dash(symbol: string): string {
  return symbol.replaceAll('.', '-');
}

export function providerSymbol(security: SecurityRef, provider: ProviderId): string | null {
  const forced = override(security, provider);
  if (forced) {
    return forced;
  }

  switch (provider) {
    case 'tiingo':
      return security.market === 'US' ? dash(security.symbol) : null;
    case 'alphavantage':
      if (security.market !== 'CA' || YAHOO_CA_VENUE.test(security.symbol)) {
        return null;
      }
      return security.exchange === 'TSXV' ? `${security.symbol}.TRV` : `${security.symbol}.TRT`;
    case 'yahoo':
      switch (security.market) {
        case 'US':
          return dash(security.symbol);
        case 'CA':
          if (YAHOO_CA_VENUE.test(security.symbol)) {
            return security.symbol;
          }
          return security.exchange === 'TSXV' ? `${security.symbol}.V` : `${security.symbol}.TO`;
        case 'IN':
          return security.exchange === 'BSE' ? `${security.symbol}.BO` : `${security.symbol}.NS`;
        default: {
          const neverMarket: never = security.market;
          return neverMarket;
        }
      }
    case 'nse':
    case 'bse':
      return security.market === 'IN' ? security.symbol : null;
    default: {
      const neverProvider: never = provider;
      return neverProvider;
    }
  }
}
