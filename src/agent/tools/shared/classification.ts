/**
 * Typed access to src/shared/holding-classification.js (one implementation,
 * shared with GET /portfolio in src/functions/portfolio-api).
 */
import { loadShared } from '../../secrets.js';

type ClassificationModule = {
  UNCLASSIFIED_SECTOR: string;
  ASSET_TYPES: readonly string[];
  holdingSectorSql: (holdingAlias: string) => string;
  holdingSectorOrNullSql: (holdingAlias: string) => string;
  holdingAssetTypeSql: (holdingAlias: string, securityAlias: string) => string;
  holdingAccountTypeSql: (holdingAlias: string, plaidAccountAlias: string) => string;
  holdingCostKnownSql: (holdingAlias: string) => string;
  mergeAccountTypes: (types: Array<string | null | undefined>) => string | null;
  isSyntheticSymbol: (symbol: string | null | undefined) => boolean;
  displaySymbol: (symbol: string | null | undefined, name: string | null | undefined) => string;
  ACCOUNT_TYPE_DEMAT: string;
  ACCOUNT_TYPE_MF_FOLIO: string;
};

let loaded: ClassificationModule | null = null;

function load(): ClassificationModule {
  if (!loaded) {
    loaded = loadShared<ClassificationModule>('holding-classification.js');
  }
  return loaded;
}

/** Sector label of a holding as SQL (never NULL; 'Unclassified' when unknown). */
export const holdingSectorSql: ClassificationModule['holdingSectorSql'] = (
  holdingAlias,
) => load().holdingSectorSql(holdingAlias);

/** Asset type key of a holding as SQL (NULL when unknown). */
export const holdingAssetTypeSql: ClassificationModule['holdingAssetTypeSql'] = (
  holdingAlias,
  securityAlias,
) => load().holdingAssetTypeSql(holdingAlias, securityAlias);

export const unclassifiedSector = (): string => load().UNCLASSIFIED_SECTOR;

/** Account type key of a holding as SQL (NULL when unknown; migration 022). */
export const holdingAccountTypeSql: ClassificationModule['holdingAccountTypeSql'] = (
  holdingAlias,
  plaidAccountAlias,
) => load().holdingAccountTypeSql(holdingAlias, plaidAccountAlias);

/** True when a holding's cost is known, as SQL (unknown = average_price 0). */
export const holdingCostKnownSql: ClassificationModule['holdingCostKnownSql'] = (
  holdingAlias,
) => load().holdingCostKnownSql(holdingAlias);

export const mergeAccountTypes: ClassificationModule['mergeAccountTypes'] = (types) =>
  load().mergeAccountTypes(types);

export const isSyntheticSymbol: ClassificationModule['isSyntheticSymbol'] = (symbol) =>
  load().isSyntheticSymbol(symbol);

export const displaySymbol: ClassificationModule['displaySymbol'] = (symbol, name) =>
  load().displaySymbol(symbol, name);

export const accountTypeDemat = (): string => load().ACCOUNT_TYPE_DEMAT;
export const accountTypeMfFolio = (): string => load().ACCOUNT_TYPE_MF_FOLIO;

/** What the chat tools and charts call holdings with no known account type. */
export const OTHER_ACCOUNTS_LABEL = 'Other accounts';

/**
 * Account type of a holding as words for the model and chart legends (never
 * NULL): the key with spaces ("mutual fund folio", "tfsa", "manual"), or
 * 'Other accounts' when nothing stored says what kind of account it is.
 */
export const holdingAccountTypeLabelSql = (holdingAlias: string, plaidAccountAlias: string): string =>
  `COALESCE(replace(${load().holdingAccountTypeSql(holdingAlias, plaidAccountAlias)}, '_', ' '), '${OTHER_ACCOUNTS_LABEL}')`;
