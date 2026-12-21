import type {
  AssetType,
  AssetTypeRuleSource,
  ParsedSectorRow,
  SectorSource,
} from './types.js';

/** The 11 GICS-style standard sectors (excludes Unclassified). */
export const STANDARD_SECTORS = [
  'Information Technology',
  'Health Care',
  'Financials',
  'Consumer Discretionary',
  'Consumer Staples',
  'Industrials',
  'Energy',
  'Materials',
  'Utilities',
  'Real Estate',
  'Communication Services',
] as const;

export type StandardSector = (typeof STANDARD_SECTORS)[number];

export interface SecurityForClassify {
  id: number;
  market: 'US' | 'CA' | 'IN';
  symbol: string;
  exchange: string | null;
  isin: string | null;
  name: string | null;
  asset_type: AssetType | null;
  asset_type_override: AssetType | null;
  sector: string | null;
  sector_override: string | null;
  industry: string | null;
  country: string | null;
  classification_source: string | null;
  classified_at: Date | string | null;
}

export interface SnapshotIndexes {
  /** stock list rows by source */
  stockBySource: Map<SectorSource, Map<string, ParsedSectorRow>>;
  /** ETF list symbols by source (uppercased) */
  etfSymbols: Map<SectorSource, Set<string>>;
  /** NSE/TMX/Nasdaq stock match by ISIN */
  byIsin: Map<string, { source: SectorSource; row: ParsedSectorRow }>;
}

export interface AssetTypeDecision {
  assetType: AssetType;
  rule: AssetTypeRuleSource;
  /** Sector label to store when EQUITY from a stock list; null for ETF/FUND/OTHER. */
  sector: string | null;
  industry: string | null;
  country: string | null;
  stockSource?: SectorSource;
}

function marketKey(market: string, symbol: string): string {
  return `${market}:${symbol.toUpperCase()}`;
}

/**
 * Rule 2: broker-provided type if already stored.
 * M1: no broker security-type column exists on securities/holdings today
 * (Plaid sync stores account_type only). Always skip; documented in PR.
 */
export function brokerAssetType(_security: SecurityForClassify): AssetType | null {
  return null;
}

/**
 * Rule 3: India by ISIN prefix.
 * INF… → ETF if it has an NSE/BSE trading symbol, else FUND; INE… → EQUITY.
 */
export function indiaIsinAssetType(security: SecurityForClassify): AssetType | null {
  const isin = security.isin?.toUpperCase();
  if (!isin || security.market !== 'IN') {
    return null;
  }
  if (isin.startsWith('INE')) {
    return 'EQUITY';
  }
  if (isin.startsWith('INF')) {
    const exchange = (security.exchange ?? '').toUpperCase();
    const hasTradingSymbol =
      Boolean(security.symbol) && (exchange === 'NSE' || exchange === 'BSE' || exchange === '');
    // Empty exchange still counts: we have a symbol on the IN market.
    return hasTradingSymbol ? 'ETF' : 'FUND';
  }
  return null;
}

/** Name heuristics — suggestions only; never assign a type. */
export function nameTypeSuggestion(name: string | null): string | null {
  if (!name) {
    return null;
  }
  if (/ETF/i.test(name)) {
    return 'ETF';
  }
  if (/BEES/i.test(name)) {
    return 'BEES';
  }
  if (/\bFund\b/i.test(name)) {
    return 'FUND';
  }
  return null;
}

/**
 * Apply asset-type rules 1–6 in order. Returns the first match.
 * Rule 5 is skipped automatically when etfSymbols has no entries for that provider.
 */
export function decideAssetType(
  security: SecurityForClassify,
  indexes: SnapshotIndexes,
  mapSector: (source: SectorSource, rawLabel: string, symbol?: string) => string | null,
): AssetTypeDecision {
  // 1. asset_type_override
  if (security.asset_type_override) {
    return {
      assetType: security.asset_type_override,
      rule: 'rule:1:asset_type_override',
      sector: null,
      industry: null,
      country: null,
    };
  }

  // 2. broker-provided (skipped in M1 — nothing stored)
  const broker = brokerAssetType(security);
  if (broker) {
    return {
      assetType: broker,
      rule: 'rule:2:broker',
      sector: null,
      industry: null,
      country: null,
    };
  }

  // 3. India ISIN
  const byIsin = indiaIsinAssetType(security);
  if (byIsin) {
    let sector: string | null = null;
    let industry: string | null = null;
    let country: string | null = security.country;
    if (byIsin === 'EQUITY' && security.isin) {
      const hit = indexes.byIsin.get(security.isin.toUpperCase());
      if (hit) {
        const label = (hit.row.rawLabel ?? '').trim();
        // Unmapped / empty → Unclassified (never guess).
        sector = label
          ? mapSector(hit.source, label, hit.row.symbol) ?? 'Unclassified'
          : 'Unclassified';
        industry = hit.row.industry ?? null;
        country = hit.row.country ?? country ?? 'IN';
      }
    }
    return {
      assetType: byIsin,
      rule: 'rule:3:isin_india',
      // EQUITY with no snapshot ISIN hit → Unclassified (still rule 3, never OTHER).
      sector: byIsin === 'EQUITY' ? (sector ?? 'Unclassified') : null,
      industry: byIsin === 'EQUITY' ? industry : null,
      country,
    };
  }

  // 4. approved stock list → EQUITY with sector
  const stockOrder: SectorSource[] = ['nse', 'tmx', 'nasdaq'];
  for (const source of stockOrder) {
    const table = indexes.stockBySource.get(source);
    if (!table) {
      continue;
    }
    const market =
      source === 'nse' ? 'IN' : source === 'tmx' ? 'CA' : 'US';
    if (security.market !== market) {
      continue;
    }
    let row = table.get(marketKey(market, security.symbol));
    if (!row && security.isin) {
      const hit = indexes.byIsin.get(security.isin.toUpperCase());
      if (hit?.source === source) {
        row = hit.row;
      }
    }
    // Canadian Depositary Receipts: TSX labels them "CDR", and Cboe Canada CDRs
    // are not in the TSX list at all. Most trade under the US ticker, so take
    // the sector of the US share from the Nasdaq list.
    if (source === 'tmx' && (!row || (row.rawLabel ?? '').trim() === 'CDR')) {
      const usRow = indexes.stockBySource.get('nasdaq')?.get(marketKey('US', security.symbol));
      if (usRow) {
        const usLabel = (usRow.rawLabel ?? '').trim();
        return {
          assetType: 'EQUITY',
          rule: 'rule:4:stock_list:nasdaq',
          sector: usLabel
            ? mapSector('nasdaq', usLabel, usRow.symbol) ?? 'Unclassified'
            : 'Unclassified',
          industry: usRow.industry ?? null,
          country: usRow.country ?? security.country,
          stockSource: 'tmx',
        };
      }
    }
    if (!row) {
      continue;
    }
    const label = (row.rawLabel ?? '').trim();
    // TSX closed-end funds are funds, not operating companies.
    if (source === 'tmx' && label === 'Closed-End Funds') {
      return {
        assetType: 'FUND',
        rule: 'rule:4:stock_list:tmx',
        sector: null,
        industry: null,
        country: row.country ?? security.country,
        stockSource: source,
      };
    }
    // Unmapped or empty label → Unclassified (never guess a GICS sector).
    const mapped = label
      ? mapSector(source, label, row.symbol) ?? 'Unclassified'
      : 'Unclassified';
    const rule: AssetTypeRuleSource =
      source === 'nse'
        ? 'rule:4:stock_list:nse'
        : source === 'tmx'
          ? 'rule:4:stock_list:tmx'
          : 'rule:4:stock_list:nasdaq';
    return {
      assetType: 'EQUITY',
      rule,
      sector: mapped,
      industry: row.industry ?? null,
      country: row.country ?? security.country,
      stockSource: source,
    };
  }

  // 5. ETF lists (skip provider if snapshot missing / empty)
  for (const source of ['nasdaq_etf', 'tmx_etp'] as const) {
    const symbols = indexes.etfSymbols.get(source);
    if (!symbols || symbols.size === 0) {
      continue;
    }
    const market = source === 'tmx_etp' ? 'CA' : 'US';
    if (security.market !== market) {
      continue;
    }
    if (!symbols.has(security.symbol.toUpperCase())) {
      continue;
    }
    return {
      assetType: 'ETF',
      rule: source === 'tmx_etp' ? 'rule:5:etf_list:tmx_etp' : 'rule:5:etf_list:nasdaq_etf',
      sector: null,
      industry: null,
      country: market === 'CA' ? 'CA' : 'US',
    };
  }

  // 6. otherwise OTHER
  return {
    assetType: 'OTHER',
    rule: 'rule:6:other',
    sector: 'Unclassified',
    industry: null,
    country: security.country,
  };
}

function isRealSector(sector: string | null | undefined): boolean {
  return sector != null && (STANDARD_SECTORS as readonly string[]).includes(sector);
}

/**
 * True when the security appears on the market's stock-list snapshot
 * (symbol match, or ISIN match attributed to that source).
 * Used only to choose the skip reason string — not to gate classification.
 */
export function isInStockSnapshot(
  security: SecurityForClassify,
  indexes: SnapshotIndexes,
  stockSource: SectorSource,
): boolean {
  const table = indexes.stockBySource.get(stockSource);
  if (!table) {
    return false;
  }
  const market =
    stockSource === 'nse' ? 'IN' : stockSource === 'tmx' ? 'CA' : 'US';
  if (table.has(marketKey(market, security.symbol))) {
    return true;
  }
  if (security.isin) {
    const hit = indexes.byIsin.get(security.isin.toUpperCase());
    if (hit?.source === stockSource) {
      return true;
    }
  }
  return false;
}

/**
 * True when applying `decision` would downgrade an already-classified row.
 * Lead ruling (ii): never downgrade, but don't freeze — upgrades and moves to
 * ETF/FUND still apply. Rows stored as `rule:6:other` are never "kept".
 * Rule 1 / rule 2 decisions never count as downgrades (sector is null by
 * shape; rule 1's apply path does not write asset_type/sector).
 *
 * Downgrade when:
 * (a) new asset_type is OTHER and stored asset_type is non-null and not OTHER, or
 * (b) stored sector is a real (11) sector, new sector is NULL/'Unclassified',
 *     and new asset_type is EQUITY or OTHER.
 */
export function isDowngrade(
  stored: Pick<
    SecurityForClassify,
    'classified_at' | 'asset_type' | 'sector' | 'classification_source'
  >,
  decision: AssetTypeDecision,
): boolean {
  if (stored.classified_at == null) {
    return false;
  }
  if (stored.classification_source === 'rule:6:other') {
    return false;
  }
  // Override / broker decisions never downgrade — stamp normally.
  if (decision.rule === 'rule:1:asset_type_override' || decision.rule === 'rule:2:broker') {
    return false;
  }
  if (
    decision.assetType === 'OTHER' &&
    stored.asset_type != null &&
    stored.asset_type !== 'OTHER'
  ) {
    return true;
  }
  if (
    isRealSector(stored.sector) &&
    (decision.sector == null || decision.sector === 'Unclassified') &&
    (decision.assetType === 'EQUITY' || decision.assetType === 'OTHER')
  ) {
    return true;
  }
  return false;
}

export function buildSnapshotIndexes(
  stockRows: Array<{ source: SectorSource; rows: ParsedSectorRow[] }>,
  etfRows: Array<{ source: SectorSource; rows: ParsedSectorRow[] }>,
): SnapshotIndexes {
  const stockBySource = new Map<SectorSource, Map<string, ParsedSectorRow>>();
  const byIsin = new Map<string, { source: SectorSource; row: ParsedSectorRow }>();
  for (const { source, rows } of stockRows) {
    const market = source === 'nse' ? 'IN' : source === 'tmx' ? 'CA' : 'US';
    const table = new Map<string, ParsedSectorRow>();
    for (const row of rows) {
      table.set(marketKey(market, row.symbol), row);
      if (row.isin) {
        byIsin.set(row.isin.toUpperCase(), { source, row });
      }
    }
    stockBySource.set(source, table);
  }

  const etfSymbols = new Map<SectorSource, Set<string>>();
  for (const { source, rows } of etfRows) {
    etfSymbols.set(source, new Set(rows.map((r) => r.symbol.toUpperCase())));
  }

  return { stockBySource, etfSymbols, byIsin };
}
