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

describe('symbols a person can read', () => {
  const { isSyntheticSymbol, displaySymbol } = classification;

  it('tickers are not synthetic, whatever their suffix or punctuation', () => {
    for (const s of ['EXAMPLE', 'EXMPL.NS', 'EXMPL.TO', 'BRK.B', 'EX-UN.TO', 'M&M.NS', '500325.BO', 'A']) {
      expect(isSyntheticSymbol(s)).toBe(false);
      expect(displaySymbol(s, 'Some Long Company Name Ltd')).toBe(s);
    }
  });

  it('any <SCHEME>:<code> symbol and any bare ISIN is synthetic (a rule, not a list)', () => {
    for (const s of ['MF:100001', 'MF:INF000A01011', 'BOND:INE000A07011', 'CUR:CAD', 'XYZ9:ANYTHING', 'INE000A01011', 'US0000000001', 'mf:100001', '']) {
      expect(isSyntheticSymbol(s)).toBe(true);
    }
    expect(isSyntheticSymbol(null)).toBe(true);
  });

  it('shows a short form of the name: the part before " - ", cut at a word', () => {
    expect(displaySymbol('MF:100001', 'Example Flexi Cap Fund - Direct Plan - Growth')).toBe('Example Flexi Cap Fund');
    expect(displaySymbol('MF:100002', '  Example   Hyphen-Named Fund  ')).toBe('Example Hyphen-Named Fund');
    const long = displaySymbol('MF:100003', 'Example Emerging Opportunities And Special Situations Fund');
    expect(long.length).toBeLessThanOrEqual(28);
    expect(long).toBe('Example Emerging…');
    expect(displaySymbol('BOND:INE000A07011', 'Example Infra 8.1% 2031')).toBe('Example Infra 8.1% 2031');
    expect(displaySymbol('INE000A01011', 'Example Industries Ltd')).toBe('Example Industries Ltd');
  });

  it('falls back to the code without its prefix, and is never empty', () => {
    expect(displaySymbol('MF:100001', null)).toBe('100001');
    expect(displaySymbol('BOND:INE000A07011', '   ')).toBe('INE000A07011');
    expect(displaySymbol('INE000A01011', undefined)).toBe('INE000A01011');
    expect(displaySymbol('', null)).toBe('Unknown');
  });
});

describe('transformHoldingToAPI: review fixes', () => {
  it('names, display symbol and keys', () => {
    const fund = transformHoldingToAPI({ ...baseRow, symbol: 'MF:100001', company_name: null, fund_name: 'Example Value Fund - Growth', isin: 'inf000a01011' });
    expect(fund).toMatchObject({
      symbol: 'MF:100001', displaySymbol: 'Example Value Fund', symbolIsSynthetic: true,
      name: 'Example Value Fund - Growth', companyName: 'Example Value Fund - Growth',
      priceKey: null, securityKey: 'isin_INF000A01011',
    });
    const stock = transformHoldingToAPI({ ...baseRow, security_id: 42 });
    expect(stock).toMatchObject({ displaySymbol: 'EXAMPLE', symbolIsSynthetic: false, name: 'Example Co', priceKey: 'sec_42', securityKey: 'sec_42' });
    expect(transformHoldingToAPI({ ...baseRow }).securityKey).toBe('sym_EXAMPLE');
  });

  it('unknown cost (average_price 0) is null with costKnown false; a known cost equal to the price is a real zero', () => {
    const unknown = transformHoldingToAPI({ ...baseRow, average_price: '0.00', total_invested: null, pnl: null });
    expect(unknown).toMatchObject({ costKnown: false, averagePurchasePrice: null, totalInvested: null, pnl: null, pnlPercent: null, currentValue: 60 });
    // Even if a stale total_invested or pnl is still stored, it is not reported.
    const stale = transformHoldingToAPI({ ...baseRow, average_price: '0.00', total_invested: '0.00', pnl: '60.00' });
    expect(stale).toMatchObject({ costKnown: false, totalInvested: null, pnl: null, pnlPercent: null });

    const flat = transformHoldingToAPI({ ...baseRow, average_price: '6.00', total_invested: '60.00', pnl: '0.00' });
    expect(flat).toMatchObject({ costKnown: true, averagePurchasePrice: 6, totalInvested: 60, pnl: 0, pnlPercent: 0 });
    const gain = transformHoldingToAPI({ ...baseRow, pnl: '10.00' });
    expect(gain).toMatchObject({ costKnown: true, averagePurchasePrice: 5, totalInvested: 50, pnl: 10, pnlPercent: 20 });
    // pnl not stored yet: derived from value and cost.
    expect(transformHoldingToAPI({ ...baseRow })).toMatchObject({ pnl: 10, pnlPercent: 20 });
  });

  it('accountType is the computed key, else the stored column, else null', () => {
    expect(transformHoldingToAPI({ ...baseRow, account_type_key: 'tfsa', account_type: null }).accountType).toBe('tfsa');
    expect(transformHoldingToAPI({ ...baseRow, account_type_key: null, account_type: 'ignored' }).accountType).toBeNull();
    expect(transformHoldingToAPI({ ...baseRow, account_type: 'manual' }).accountType).toBe('manual');
    expect(transformHoldingToAPI({ ...baseRow }).accountType).toBeNull();
  });
});

describe('calculatePortfolioSummary', () => {
  const { calculatePortfolioSummary } = _internals;

  it('counts positions and distinct securities, and keeps unknown cost out of invested and gain', () => {
    const rows = [
      transformHoldingToAPI({ ...baseRow, security_id: 1, broker_source: 'plaid' }),
      transformHoldingToAPI({ ...baseRow, security_id: 1, broker_source: 'manual' }),
      transformHoldingToAPI({ ...baseRow, symbol: 'OTHER', average_price: '0', total_invested: null, pnl: null, current_value: '40.00' }),
    ];
    const summary = calculatePortfolioSummary(rows);
    expect(summary).toMatchObject({ totalHoldings: 3, positionsCount: 3, securitiesCount: 2, costUnknownCount: 1 });
    expect(summary.currencies.USD).toMatchObject({
      totalValue: 160, totalInvested: 100, unrealizedGainLoss: 20, gainLossPercentage: 20, costKnownValue: 120, costUnknownCount: 1,
    });
    expect(calculatePortfolioSummary([])).toMatchObject({ totalHoldings: 0, positionsCount: 0, securitiesCount: 0, costUnknownCount: 0 });
  });
});

describe('account type helpers', () => {
  it('snake-cases any label and merges several accounts into one type', () => {
    expect(classification.snakeKey('TFSA')).toBe('tfsa');
    expect(classification.snakeKey(' Mutual Fund-Folio ')).toBe('mutual_fund_folio');
    expect(classification.snakeKey('401(k)')).toBe('401_k');
    expect(classification.snakeKey('  ')).toBeNull();
    expect(classification.mergeAccountTypes(['TFSA', 'tfsa'])).toBe('tfsa');
    expect(classification.mergeAccountTypes(['TFSA', 'Margin'])).toBe('mixed');
    expect(classification.mergeAccountTypes([null, ''])).toBeNull();
  });

  it('SQL builders reject anything but an alias or a placeholder', () => {
    expect(() => classification.holdingAccountTypeSql('h; DROP', 'pa')).toThrow();
    expect(() => classification.holdingCostKnownSql('h h')).toThrow();
    expect(() => classification.holdingSecurityKeySql("h'")).toThrow();
    expect(() => classification.currentHoldingsSql('$1; DROP')).toThrow();
    expect(classification.holdingAccountTypeSql('h', 'pa')).not.toMatch(/Manual/);
    expect(classification.currentHoldingsSql('$1')).toMatch(/shares > 0/);
  });

  it('sparkline days: 7 to 90, default 30', () => {
    const { parseSparklineDays } = _internals;
    expect(parseSparklineDays(undefined)).toBe(30);
    expect(parseSparklineDays('')).toBe(30);
    expect(parseSparklineDays('7')).toBe(7);
    expect(parseSparklineDays('90')).toBe(90);
    expect(parseSparklineDays('365')).toBe(365);
    expect(parseSparklineDays('731')).toBe(731);
    for (const bad of ['6', '732', '-30', '30.0', '3e1', 'thirty', ' 30']) expect(parseSparklineDays(bad)).toBeNull();
  });
});
