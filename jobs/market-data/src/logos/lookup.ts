import type { Market } from '../types.js';

/** One Logo.dev lookup: exactly one identifier per request. */
export type LogoLookup = { param: 'ticker' | 'isin' | 'domain'; value: string };

export interface LogoSecurity {
  market: Market;
  symbol: string;
  exchange: string | null;
  isin: string | null;
}

// Suffixes Plaid sync keeps on CA symbols (Cboe Canada CDRs, CSE). Logo.dev
// takes the same exchange suffixes as Yahoo.
const KEPT_CA_SUFFIX = /\.(NE|CN)$/;

/**
 * Identifiers to try, best first. Each costs one Logo.dev credit when it is
 * sent, so the runner stops at the first hit.
 *
 *   US  AAPL                         -> ticker AAPL
 *   CA  ZMMK (TSX) / ABC (TSXV)      -> ticker ZMMK.TO / ABC.V
 *   CA  AAPL.NE (CDR)                -> ticker AAPL.NE, then AAPL (same company)
 *   IN  INFY with ISIN               -> isin INE009A01021, then INFY.NS
 *   IN  BSE-only                     -> isin, then ticker 500209.BO
 */
export function logoLookups(security: LogoSecurity): LogoLookup[] {
  const symbol = security.symbol.trim().toUpperCase();
  const exchange = security.exchange?.trim().toUpperCase() ?? null;
  const isin = security.isin?.trim().toUpperCase() || null;
  const out: LogoLookup[] = [];

  switch (security.market) {
    case 'US':
      out.push({ param: 'ticker', value: symbol });
      break;
    case 'CA': {
      const kept = KEPT_CA_SUFFIX.exec(symbol);
      if (kept) {
        out.push({ param: 'ticker', value: symbol });
        const base = symbol.slice(0, kept.index);
        if (base) {
          out.push({ param: 'ticker', value: base });
        }
      } else {
        out.push({ param: 'ticker', value: exchange === 'TSXV' ? `${symbol}.V` : `${symbol}.TO` });
      }
      break;
    }
    case 'IN':
      if (isin) {
        out.push({ param: 'isin', value: isin });
      }
      out.push({ param: 'ticker', value: exchange === 'BSE' ? `${symbol}.BO` : `${symbol}.NS` });
      break;
    default: {
      const never: never = security.market;
      return never;
    }
  }
  return out;
}
