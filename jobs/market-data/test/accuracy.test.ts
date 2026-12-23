import { describe, expect, it } from 'vitest';

import { providerSymbol } from '../src/provider-symbol.js';
import { BASE_QUOTES, fxQuotes } from '../src/providers/frankfurter.js';
import { mapHolding } from '../src/symbols.js';
import type { SecurityRef } from '../src/types.js';

function security(partial: Partial<SecurityRef>): SecurityRef {
  return { id: 1, market: 'CA', symbol: 'X', exchange: null, isin: null, currency: 'CAD', symbolOverrides: {}, ...partial };
}

describe('Canadian listings outside the TSX', () => {
  it('asks Yahoo for a Cboe Canada or CSE symbol as it is, never with .TO added', () => {
    expect(providerSymbol(security({ symbol: 'AMZN.NE' }), 'yahoo')).toBe('AMZN.NE');
    expect(providerSymbol(security({ symbol: 'XYZ.CN' }), 'yahoo')).toBe('XYZ.CN');
    expect(providerSymbol(security({ symbol: 'SHOP' }), 'yahoo')).toBe('SHOP.TO');
  });

  it('does not send them to a provider that only knows the TSX', () => {
    expect(providerSymbol(security({ symbol: 'AMZN.NE' }), 'alphavantage')).toBeNull();
  });
});

describe("the app's own codes", () => {
  it('never looks up a market price for any SCHEME:code symbol, known or new', () => {
    for (const symbol of ['MF:118692', 'BOND:INE1', 'SEC:CA123', 'NEWKIND:abc']) {
      expect(mapHolding({ symbol, currency: 'CAD', exchange: null, isin: null })).toMatchObject({ skip: true });
    }
    expect(mapHolding({ symbol: 'SHOP.TO', currency: 'CAD', exchange: null, isin: null })).toMatchObject({ skip: false, symbol: 'SHOP' });
  });
});

describe('exchange rates', () => {
  it('fetches a rate for every currency money is held in', () => {
    expect(fxQuotes(['cad', 'AED', ' sgd ', 'USD'])).toEqual(['AED', 'CAD', 'EUR', 'GBP', 'INR', 'SGD']);
  });

  it('ignores values that are not currency codes', () => {
    expect(fxQuotes(['', 'DOLLARS', 'A1B', 'x,y'])).toEqual([...BASE_QUOTES].sort());
  });
});
