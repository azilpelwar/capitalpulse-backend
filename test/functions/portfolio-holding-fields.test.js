/**
 * GET /portfolio row shape: sector, assetType, day change and account name.
 * No database: the row transform and the shared SQL builders only.
 */
jest.mock('../../src/database/connection', () => ({ getPool: jest.fn(), query: jest.fn(), queryOne: jest.fn(), queryRows: jest.fn() }));

const { _internals } = require('../../src/functions/portfolio-api/index');
const classification = require('../../src/shared/holding-classification');
const { transformHoldingToAPI } = _internals;

const baseRow = {
  user_id: 'user_x',
  symbol: 'EXAMPLE',
  shares: '10',
  average_price: '5.00',
  current_price: '6.00',
  total_invested: '50.00',
  current_value: '60.00',
  currency: 'USD',
  broker_source: 'manual',
  company_name: 'Example Co',
  tags: null,
};

describe('transformHoldingToAPI: sector and assetType', () => {
  it('passes the classified sector and asset type through', () => {
    const row = transformHoldingToAPI({ ...baseRow, sector: 'Financials', asset_type: 'stock' });
    expect(row.sector).toBe('Financials');
    expect(row.assetType).toBe('stock');
  });

  it('sends null (not a placeholder word) when unknown', () => {
    const row = transformHoldingToAPI({ ...baseRow, sector: null, asset_type: null });
    expect(row).toHaveProperty('sector', null);
    expect(row).toHaveProperty('assetType', null);
  });

  it('leaves both keys out for a row read without its security (write responses)', () => {
    const row = transformHoldingToAPI({ ...baseRow });
    expect(row).not.toHaveProperty('sector');
    expect(row).not.toHaveProperty('assetType');
  });

  it('keeps every existing field unchanged', () => {
    const before = transformHoldingToAPI({ ...baseRow });
    const after = transformHoldingToAPI({ ...baseRow, sector: 'Energy', asset_type: 'etf' });
    const { sector, assetType, ...rest } = after;
    expect(rest).toEqual(before);
    expect(sector).toBe('Energy');
    expect(assetType).toBe('etf');
  });
});

describe('transformHoldingToAPI: day change', () => {
  it('sends the stored per-holding day change as numbers', () => {
    const row = transformHoldingToAPI({ ...baseRow, day_change: '-12.50', day_change_percent: '-1.2500' });
    expect(row.dayChange).toBe(-12.5);
    expect(row.dayChangePercent).toBe(-1.25);
  });

  it('is null when nothing is stored; a stored zero (Postgres sends decimals as text) stays 0', () => {
    const missing = transformHoldingToAPI({ ...baseRow, day_change: null, day_change_percent: null });
    expect(missing.dayChange).toBeNull();
    expect(missing.dayChangePercent).toBeNull();
    const zero = transformHoldingToAPI({ ...baseRow, day_change: '0.00', day_change_percent: '0.0000' });
    expect(zero.dayChange).toBe(0);
    expect(zero.dayChangePercent).toBe(0);
    const numericZero = transformHoldingToAPI({ ...baseRow, day_change: 0, day_change_percent: 0 });
    expect(numericZero.dayChange).toBeNull();
    expect(numericZero.dayChangePercent).toBeNull();
  });
});

describe('transformHoldingToAPI: accountName', () => {
  it('is present for a Plaid holding whose account has a name', () => {
    const row = transformHoldingToAPI({
      ...baseRow, broker_source: 'plaid', account_name: 'Brokerage 1234', institution_name: 'Example Bank', plaid_account_id: 7,
    });
    expect(row.accountName).toBe('Brokerage 1234');
    expect(row.institutionName).toBe('Example Bank');
    expect(row.plaidAccountId).toBe(7);
  });

  it('is left out for a Plaid holding with no account name and for every other source', () => {
    expect(transformHoldingToAPI({ ...baseRow, broker_source: 'plaid', account_name: null })).not.toHaveProperty('accountName');
    expect(transformHoldingToAPI({ ...baseRow, broker_source: 'cas', account_name: 'Demat 5678' })).not.toHaveProperty('accountName');
    expect(transformHoldingToAPI({ ...baseRow, broker_source: 'manual' })).not.toHaveProperty('accountName');
  });
});

describe('holding-classification SQL builders', () => {
  it('builds the sector from effective_sector on the given alias', () => {
    const sql = classification.holdingSectorSql('h');
    expect(sql).toContain('effective_sector(h.security_id)');
    expect(sql).toContain("WHEN h.security_id IS NULL AND h.product = 'MF' THEN 'ETF / Fund'");
    expect(sql).toContain("h.product = 'BOND' OR h.isin ~ '^IN[0-9]'");
    expect(sql).toContain("THEN 'Bonds'");
    expect(sql).toContain(classification.holdingSectorChoiceSql('h'));
    // A list's sector comes first, then the user's pick, then Bonds.
    expect(sql.indexOf('effective_sector')).toBeLessThan(sql.indexOf('holding_sector_choices'));
    expect(sql.indexOf('holding_sector_choices')).toBeLessThan(sql.indexOf("'Bonds'"));
  });

  it('keys a sector pick by ISIN, else symbol', () => {
    expect(classification.holdingChoiceKey({ isin: ' ine1 ', symbol: 'X.NS' })).toBe('INE1');
    expect(classification.holdingChoiceKey({ isin: '', symbol: 'abc.ns' })).toBe('ABC.NS');
    expect(classification.holdingChoiceKey({ isin: null, symbol: 'ZZ' })).toBe('ZZ');
    expect(classification.STANDARD_SECTORS).toHaveLength(11);
    expect(classification.holdingSectorOrNullSql('x')).toBe(
      `NULLIF(${classification.holdingSectorSql('x')}, 'Unclassified')`,
    );
  });

  it('treats government ISINs as bonds', () => {
    expect(classification.holdingAssetTypeSql('h', 's')).toContain("WHEN h.isin ~ '^IN[0-9]' THEN 'bond'");
  });

  it('only returns the documented asset type keys', () => {
    const sql = classification.holdingAssetTypeSql('h', 'sec');
    const keys = [...sql.matchAll(/THEN '([a-z_]+)'/g)].map((m) => m[1]);
    expect([...new Set(keys)].sort()).toEqual([...classification.ASSET_TYPES].sort());
    expect(sql).toContain('ELSE NULL');
  });

  it('refuses anything that is not a plain SQL alias', () => {
    expect(() => classification.holdingSectorSql('h; DROP TABLE holdings')).toThrow('Invalid SQL alias');
    expect(() => classification.holdingAssetTypeSql('h', "s' OR '1'='1")).toThrow('Invalid SQL alias');
    expect(() => classification.holdingSectorSql(undefined)).toThrow('Invalid SQL alias');
  });
});
