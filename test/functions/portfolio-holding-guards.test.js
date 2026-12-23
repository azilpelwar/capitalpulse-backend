/**
 * PUT / DELETE / POST /portfolio: a holding that a connection or a statement
 * keeps up to date is never changed by hand, and a typed-in one never changes
 * a connection's row. The holdings model is mocked; no database.
 */
jest.mock('../../src/database/connection', () => ({ getPool: jest.fn(), query: jest.fn(), queryOne: jest.fn(), queryRows: jest.fn() }));
jest.mock('../../src/database/models/holdings', () => ({
  getHoldingBySymbol: jest.fn(),
  updateHolding: jest.fn(),
  deleteHoldingBySymbol: jest.fn(),
  createHolding: jest.fn(),
  setHoldingSectorChoice: jest.fn(),
}));
jest.mock('../../src/database/models/users', () => ({ userExists: jest.fn(async () => true) }));
jest.mock('../../src/database/models/portfolios', () => ({ getOrCreateDefaultPortfolio: jest.fn(async () => ({ id: 1 })) }));

const holdingsModel = require('../../src/database/models/holdings');
const { handler } = require('../../src/functions/portfolio-api/index');

const USER = 'user_guard';
const row = (over) => ({
  id: 1, user_id: USER, symbol: 'ABC', shares: '10', average_price: '5.00', current_price: '6.00',
  total_invested: '50.00', current_value: '60.00', currency: 'CAD', broker_source: 'Manual',
  account_type: 'manual', plaid_account_id: null, tags: null, ...over,
});
const typedIn = row();
const fromPlaid = row({ broker_source: 'plaid', account_type: null, plaid_account_id: 5 });
const fromStatement = row({ broker_source: 'cas', account_type: 'demat' });

function event(method, body, symbol = 'ABC') {
  return {
    httpMethod: method,
    path: symbol ? `/portfolio/${symbol}` : '/portfolio',
    pathParameters: symbol ? { symbol } : null,
    headers: {},
    body: body ? JSON.stringify(body) : null,
    requestContext: { authorizer: { userId: USER } },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('PUT /portfolio/{symbol}', () => {
  it.each([['a linked', fromPlaid], ['a statement', fromStatement]])('refuses to change units of %s holding', async (_name, holding) => {
    holdingsModel.getHoldingBySymbol.mockResolvedValue(holding);
    const res = await handler(event('PUT', { shares: 99 }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).message).toContain('kept up to date by its connection');
    expect(holdingsModel.updateHolding).not.toHaveBeenCalled();
  });

  it('still lets notes and tags of a linked holding change', async () => {
    holdingsModel.getHoldingBySymbol.mockResolvedValue(fromPlaid);
    const res = await handler(event('PUT', { notes: 'long term', tags: ['core'] }));
    expect(res.statusCode).toBe(200);
    expect(holdingsModel.updateHolding).toHaveBeenCalledWith(USER, 1, { notes: 'long term', tags: ['core'] });
  });

  it('accepts the edit form sending the unchanged values back with new notes', async () => {
    holdingsModel.getHoldingBySymbol.mockResolvedValue(fromPlaid);
    const res = await handler(event('PUT', { shares: 10, averagePurchasePrice: 5, currentPrice: 6, broker: 'plaid', notes: 'keep' }));
    expect(res.statusCode).toBe(200);
    // Only the note is written: the source's own fields are left to the source.
    expect(holdingsModel.updateHolding).toHaveBeenCalledWith(USER, 1, { notes: 'keep' });
  });

  it('changes units of a holding typed in by hand', async () => {
    holdingsModel.getHoldingBySymbol.mockResolvedValue(typedIn);
    const res = await handler(event('PUT', { shares: 20 }));
    expect(res.statusCode).toBe(200);
    expect(holdingsModel.updateHolding).toHaveBeenCalledWith(USER, 1, { shares: 20 });
  });
});

describe('DELETE /portfolio/{symbol}', () => {
  it('deletes a typed-in holding', async () => {
    holdingsModel.getHoldingBySymbol.mockResolvedValue(typedIn);
    const res = await handler(event('DELETE'));
    expect(res.statusCode).toBe(200);
    expect(holdingsModel.getHoldingBySymbol).toHaveBeenCalledWith(USER, 'ABC', { typedInOnly: true });
    expect(holdingsModel.deleteHoldingBySymbol).toHaveBeenCalledWith(USER, 'ABC');
  });

  it('refuses when the symbol only exists as a linked or statement holding', async () => {
    holdingsModel.getHoldingBySymbol.mockImplementation(async (_u, _s, options) => (options?.typedInOnly ? null : fromStatement));
    const res = await handler(event('DELETE'));
    expect(res.statusCode).toBe(409);
    expect(holdingsModel.deleteHoldingBySymbol).not.toHaveBeenCalled();
  });

  it('says not found when there is no such holding', async () => {
    holdingsModel.getHoldingBySymbol.mockResolvedValue(null);
    const res = await handler(event('DELETE'));
    expect(res.statusCode).toBe(404);
    expect(holdingsModel.deleteHoldingBySymbol).not.toHaveBeenCalled();
  });
});

describe('POST /portfolio', () => {
  it("refuses a typed-in holding that would add to a connection's row", async () => {
    holdingsModel.createHolding.mockResolvedValue(null);
    const res = await handler(event('POST', { symbol: 'ABC', shares: 1, averagePurchasePrice: 5, currency: 'CAD', broker: 'kite' }, null));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain('already comes from a connection');
  });
});
