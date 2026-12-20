/**
 * Kite holdings transform: share count and exchange suffix.
 */
jest.mock('../../src/database/connection', () => ({ getPool: jest.fn(), query: jest.fn(), queryOne: jest.fn(), queryRows: jest.fn() }));

const { _internals } = require('../../src/functions/broker-integration/index');
const { transformKiteHolding, kiteHoldingShares } = _internals;

describe('kiteHoldingShares', () => {
  it('adds T1 (bought last session) and MTF shares to settled quantity', () => {
    expect(kiteHoldingShares({ quantity: 10, t1_quantity: 5 })).toBe(15);
    expect(kiteHoldingShares({ quantity: 0, t1_quantity: 4 })).toBe(4); // was skipped as 0 before
    expect(kiteHoldingShares({ quantity: 2, t1_quantity: 0, mtf: { quantity: 3 } })).toBe(5);
    expect(kiteHoldingShares({})).toBe(0);
  });
});

describe('transformKiteHolding', () => {
  it('keeps .NS for NSE holdings', () => {
    expect(transformKiteHolding({ tradingsymbol: 'INFY', exchange: 'NSE', quantity: 1 }).symbol).toBe('INFY.NS');
  });

  it('uses .BO for BSE holdings so prices come from BSE', () => {
    const h = transformKiteHolding({ tradingsymbol: 'SOMEBSE', exchange: 'BSE', quantity: 2, t1_quantity: 1 });
    expect(h.symbol).toBe('SOMEBSE.BO');
    expect(h.shares).toBe(3);
  });
});
