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
