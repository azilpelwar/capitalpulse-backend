/**
 * Allocation slices keep each currency apart so the web app converts each at its own rate.
 */
jest.mock('../../src/database/connection', () => ({ getPool: jest.fn(), query: jest.fn(), queryOne: jest.fn(), queryRows: jest.fn() }));

const { _internals } = require('../../src/functions/analytics-api/index');
const { groupByCurrency } = _internals;

describe('groupByCurrency', () => {
  it('returns one slice per broker with a per-currency breakdown', () => {
    const out = groupByCurrency(
      [
        { broker: 'Questrade', currency: 'USD', value: '5000', holdings_count: '3' },
        { broker: 'Questrade', currency: 'cad', value: '2000.5', holdings_count: '2' },
        { broker: 'Wealthsimple', currency: 'USD', value: '40000', holdings_count: '30' },
      ],
      'broker',
    );
    expect(out.map(s => s.broker)).toEqual(['Wealthsimple', 'Questrade']);
    const q = out[1];
    expect(q.byCurrency).toEqual([
      { currency: 'USD', value: 5000, holdingsCount: 3 },
      { currency: 'CAD', value: 2000.5, holdingsCount: 2 },
    ]);
    expect(q.holdingsCount).toBe(5);
    expect(q.value).toBe(7000.5);
    expect(out[0].percentage + q.percentage).toBeCloseTo(100, 1);
  });

  it('handles no rows', () => {
    expect(groupByCurrency([], 'type')).toEqual([]);
  });
});
