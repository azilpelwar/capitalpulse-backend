import type { HoldingMap, Market } from './types.js';

const SUFFIXES = ['.TRT', '.TRV', '.NSE', '.BSE', '.TO', '.NS', '.BO', '.V'] as const;

/** The app's own SCHEME:code symbols (src/shared/holding-classification.js). */
const INTERNAL_CODE = /^[A-Za-z][A-Za-z0-9]*:/;

const OPTION_CONTRACT = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;

export function isUnsupportedInstrument(market: Market, symbol: string): boolean {
  if (market !== 'US') {
    return false;
  }
  if (OPTION_CONTRACT.test(symbol)) {
    return true;
  }
  return symbol.length > 6 && /\d/.test(symbol);
}

type Suffix = (typeof SUFFIXES)[number];

function marketForCurrency(currency: string): Market | null {
  switch (currency) {
    case 'USD':
      return 'US';
    case 'CAD':
      return 'CA';
    case 'INR':
      return 'IN';
    default:
      return null;
  }
}

function exchangeForSuffix(suffix: Suffix, current: string | null): string | null {
  switch (suffix) {
    case '.V':
    case '.TRV':
      return 'TSXV';
    case '.BO':
    case '.BSE':
      return 'BSE';
    case '.TO':
    case '.TRT':
    case '.NS':
    case '.NSE':
      return current;
    default: {
      const neverSuffix: never = suffix;
      return neverSuffix;
    }
  }
}

export function mapHolding(input: {
  symbol: string;
  currency: string;
  exchange: string | null;
  isin: string | null;
}): HoldingMap {
  // Plaid reports cash as a holding with a CUR:<ccy> symbol (e.g. CUR:CAD).
  // It is valued at 1 per unit by the sync; there is no price to fetch.
  if (/^CUR:/i.test(input.symbol.trim())) {
    return { skip: true, reason: 'cash position', cash: true };
  }
  // Any other SCHEME:code symbol is the app's own code for something no
  // exchange quotes under that name (MF: and BOND: from India statements, SEC:
  // for a broker position without a ticker, and whatever a later source adds).
  // Its price comes from its source, so there is nothing to fetch.
  if (INTERNAL_CODE.test(input.symbol.trim())) {
    return { skip: true, reason: 'priced by its source', cash: true };
  }

  const currency = input.currency.trim().toUpperCase();
  const market = marketForCurrency(currency);
  if (!market) {
    return { skip: true, reason: `unsupported currency ${currency}` };
  }

  let symbol = input.symbol.trim().toUpperCase();
  let exchange = input.exchange?.trim() ? input.exchange.trim().toUpperCase() : null;
  for (const suffix of SUFFIXES) {
    if (symbol.endsWith(suffix) && symbol.length > suffix.length) {
      symbol = symbol.slice(0, -suffix.length);
      exchange = exchangeForSuffix(suffix, exchange);
      break;
    }
  }

  if (!symbol) {
    return { skip: true, reason: 'empty symbol' };
  }

  const isin = input.isin?.trim() ? input.isin.trim().toUpperCase() : null;
  return { skip: false, market, symbol, exchange, isin, currency };
}
