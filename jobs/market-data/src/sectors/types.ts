import { z } from 'zod';
import type { TmxSnapshotOrigin } from './tmx-source.js';

/** Snapshot / sector_map source ids (stock lists + ETF lists). */
export const SectorSourceSchema = z.enum([
  'nse',
  'tmx',
  'tmx_etp',
  'nasdaq',
  'nasdaq_etf',
]);
export type SectorSource = z.infer<typeof SectorSourceSchema>;

export const STOCK_SOURCES = ['nse', 'tmx', 'nasdaq'] as const satisfies readonly SectorSource[];
export const ETF_SOURCES = ['tmx_etp', 'nasdaq_etf'] as const satisfies readonly SectorSource[];

export const AssetTypeSchema = z.enum(['EQUITY', 'ETF', 'FUND', 'OTHER']);
export type AssetType = z.infer<typeof AssetTypeSchema>;

export const ClassifyModeSchema = z.enum(['all', 'unclassified']);
export type ClassifyMode = z.infer<typeof ClassifyModeSchema>;

/**
 * One parsed row from a sector source file.
 * assetType is never assigned from name heuristics.
 */
export const ParsedSectorRowSchema = z.object({
  symbol: z.string().min(1),
  isin: z.string().min(1).optional(),
  name: z.string().optional(),
  rawLabel: z.string().optional(),
  industry: z.string().optional(),
  exchange: z.string().optional(),
  country: z.string().length(2).optional(),
});
export type ParsedSectorRow = z.infer<typeof ParsedSectorRowSchema>;

export class SourceLayoutError extends Error {
  readonly source: SectorSource;

  constructor(source: SectorSource, message: string) {
    super(`${source}: ${message}`);
    this.name = 'SourceLayoutError';
    this.source = source;
  }
}

/** classification_source tokens for asset-type rules 1–6. */
export type AssetTypeRuleSource =
  | 'rule:1:asset_type_override'
  | 'rule:2:broker'
  | 'rule:3:isin_india'
  | 'rule:4:stock_list:nse'
  | 'rule:4:stock_list:tmx'
  | 'rule:4:stock_list:nasdaq'
  | 'rule:5:etf_list:tmx_etp'
  | 'rule:5:etf_list:nasdaq_etf'
  | 'rule:6:other';

export interface SectorClassificationUpdate {
  securityId: number;
  sector: string | null;
  industry: string | null;
  country: string | null;
  assetType: AssetType;
  classificationSource: string;
  /** When true (rule 1), leave securities.asset_type unchanged. */
  skipAssetTypeWrite?: boolean;
  /** Exchange-published company name; replaces securities.name when set. */
  officialName?: string | null;
}

export interface FetchSourcesOptions {
  dryRun: boolean;
  /** When set with filePath, only that TMX source is written from a local spreadsheet. */
  source?: Extract<SectorSource, 'tmx' | 'tmx_etp'>;
  /** Local spreadsheet path for `yarn classify:fetch -- --source tmx --file <path>`. */
  filePath?: string;
}

export interface ClassifyOptions {
  dryRun: boolean;
  mode: ClassifyMode;
}

export interface SourceFetchResult {
  source: SectorSource;
  ok: boolean;
  wrote: boolean;
  bytes?: number;
  key?: string;
  previousKey?: string;
  previousAgeDays?: number | null;
  staleWarning?: boolean;
  error?: string;
  laptopFetch?: boolean;
  /** How the TMX snapshot was produced (discovered vs manual --file). */
  tmxOrigin?: TmxSnapshotOrigin;
}

/** Per-source classify summary (dry-run and apply). */
export interface SourceClassifyStats {
  source: SectorSource;
  status: 'ok' | 'failed' | 'missing';
  rowsParsed: number;
  matched: number;
  byRule: Record<string, number>;
  /** India ISIN rule-3 hits attributed to `nse` (0 for other sources). */
  indiaIsinMatches: number;
  skipped: number;
  skipReason?: string;
  unmappedLabels: string[];
  nameSuggestions: number;
}

export interface SkippedSecurity {
  id: number;
  market: string;
  symbol: string;
  source: SectorSource;
  reason: string;
}

export interface ClassifyReport {
  mode: ClassifyMode;
  dryRun: boolean;
  considered: number;
  updated: number;
  byRule: Record<string, number>;
  bySource: SourceClassifyStats[];
  skipped: SkippedSecurity[];
  unmappedLabels: string[];
  otherSecurities: Array<{ id: number; market: string; symbol: string }>;
  nameSuggestions: Array<{ id: number; market: string; symbol: string; name: string; hint: string }>;
  sourceErrors: string[];
}

/** Market → primary stock-list source (failed/missing ⇒ skip that market). */
export const MARKET_STOCK_SOURCE = {
  IN: 'nse',
  CA: 'tmx',
  US: 'nasdaq',
} as const satisfies Record<'IN' | 'CA' | 'US', SectorSource>;
