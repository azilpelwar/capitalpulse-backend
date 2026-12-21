export type Market = 'US' | 'CA' | 'IN';

export type PriceSource = 'nse_bhavcopy' | 'bse_bhavcopy' | 'tiingo' | 'alphavantage' | 'yahoo';

export type ProviderId = 'tiingo' | 'alphavantage' | 'yahoo' | 'nse' | 'bse';

export interface SecurityRef {
  id: number;
  market: Market;
  symbol: string;
  exchange: string | null;
  isin: string | null;
  currency: string;
  symbolOverrides: Record<string, string>;
}

export interface PricedSecurity extends SecurityRef {
  firstPriceDate: string | null;
}

export interface BhavRow {
  priceDate: string;
  isin: string;
  ticker: string;
  series: string;
  /** Exchange's instrument name (FinInstrmNm), e.g. "FEDERAL BANK LTD". */
  name?: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  prevClose: number | null;
  volume: number | null;
}

export interface DailyBar {
  priceDate: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  volume: number | null;
  prevClose: number | null;
}

export interface YahooChart {
  currency: string | null;
  exchangeTimezoneName: string | null;
  bars: DailyBar[];
}

export interface FxObservation {
  base: string;
  quote: string;
  rateDate: string;
  rate: number;
}

export type AlphaVantageResult =
  | { ok: true; bars: DailyBar[] }
  | { ok: false; kind: 'rate_limit' | 'error'; message: string };

export type HoldingMap =
  | {
      skip: false;
      market: Market;
      symbol: string;
      exchange: string | null;
      isin: string | null;
      currency: string;
    }
  | { skip: true; reason: string; cash?: boolean };

export interface PriceBar extends DailyBar {
  securityId: number;
  source: PriceSource;
}

export interface JobStats {
  securitiesTotal: number;
  newSecurities: number;
  newSecuritiesBackfilled: number;
  pricedBySource: Record<PriceSource, number>;
  rowsUpserted: number;
  fxRows: number;
  providerCalls: {
    nse: number;
    bse: number;
    tiingo: number;
    alphavantage: number;
    yahoo: number;
    frankfurter: number;
  };
  failed: { market: string; symbol: string; error: string }[];
  skippedUnsupported: number;
  durationMs: number;
}

export interface RunOptions {
  days?: number;
  market?: Market;
  symbols?: string[];
  fxOnly: boolean;
  pricesOnly: boolean;
  dryRun: boolean;
}
