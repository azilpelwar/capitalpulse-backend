/**
 * Sector and asset type of a holding, as SQL expressions.
 *
 * One implementation for every reader: the chat tools (get_holdings,
 * get_portfolio_summary, allocation charts) and GET /portfolio build their
 * queries from these, so a holding is classified the same way everywhere.
 *
 * Arguments are SQL aliases written by the caller, never user input.
 */

/** Label effective_sector() gives a holding it cannot classify. */
const UNCLASSIFIED_SECTOR = 'Unclassified';

/** Every key holdingAssetTypeSql can return (it returns NULL when unknown). */
const ASSET_TYPES = Object.freeze(['stock', 'etf', 'mutual_fund', 'bond', 'other']);

const ALIAS = /^[a-z_][a-z0-9_]*$/i;

function alias(name) {
    if (typeof name !== 'string' || !ALIAS.test(name)) {
        throw new Error(`Invalid SQL alias: ${String(name)}`);
    }
    return name;
}

/** Sector label of every fund and ETF (the one effective_sector() uses). */
const FUND_SECTOR = 'ETF / Fund';

/** Sector label of bonds and government securities, which have no industry. */
const BOND_SECTOR = 'Bonds';

/**
 * Government securities by ISIN: India gives central and state government
 * issues a digit after "IN" (IN0... G-Secs, SGBs, T-bills; IN1-IN3... state
 * loans). Companies are INE and mutual funds INF.
 * @param {string} h - alias of the holdings table
 */
function governmentIsinSql(h) {
    return `${h}.isin ~ '^IN[0-9]'`;
}

/**
 * Sector label of a holding (never NULL): effective_sector() from migration
 * 003. Funds and ETFs are 'ETF / Fund'; a holding with no securities row, or
 * whose security has no sector yet, is 'Unclassified'.
 *
 * Two kinds of holding have no industry to look up, so they get a fixed label
 * instead of 'Unclassified':
 * - Statement-imported mutual funds (holdings.product = 'MF') never get a
 *   securities row, because the market-data job does not price them (their
 *   NAV comes from AMFI). They are 'ETF / Fund' whatever the scheme.
 * - Bonds (product 'BOND', or a government ISIN) are 'Bonds' unless their
 *   security already has a sector.
 * Both read product the same way holdingAssetTypeSql does.
 * @param {string} holdingAlias - alias of the holdings table
 */
function holdingSectorSql(holdingAlias) {
    const h = alias(holdingAlias);
    const sector = `effective_sector(${h}.security_id)`;
    return `CASE WHEN ${h}.security_id IS NULL AND ${h}.product = 'MF' THEN '${FUND_SECTOR}' `
        + `WHEN (${h}.product = 'BOND' OR ${governmentIsinSql(h)}) AND ${sector} = '${UNCLASSIFIED_SECTOR}' `
        + `THEN '${BOND_SECTOR}' `
        + `ELSE ${sector} END`;
}

/**
 * The same sector, NULL instead of 'Unclassified' (for APIs where the client
 * words the unknown case itself).
 * @param {string} holdingAlias - alias of the holdings table
 */
function holdingSectorOrNullSql(holdingAlias) {
    return `NULLIF(${holdingSectorSql(holdingAlias)}, '${UNCLASSIFIED_SECTOR}')`;
}

/**
 * Asset type key of a holding, NULL when nothing stored says what it is.
 *
 * The linked security's type (asset_type_override, else asset_type: the same
 * pair effective_sector() reads) decides first. When there is no securities
 * row, or it says nothing more specific than OTHER, the kind the statement
 * import stored on the holding (holdings.product: MF / BOND / EQ) is used.
 * A government ISIN is a bond too. Other product values are a broker's
 * order product, not an asset type.
 * @param {string} holdingAlias - alias of the holdings table
 * @param {string} securityAlias - alias of securities LEFT JOINed on holdings.security_id
 */
function holdingAssetTypeSql(holdingAlias, securityAlias) {
    const h = alias(holdingAlias);
    const s = alias(securityAlias);
    const type = `COALESCE(${s}.asset_type_override, ${s}.asset_type)`;
    return `CASE
        WHEN ${type} = 'EQUITY' THEN 'stock'
        WHEN ${type} = 'ETF' THEN 'etf'
        WHEN ${type} = 'FUND' THEN 'mutual_fund'
        WHEN ${h}.product = 'MF' THEN 'mutual_fund'
        WHEN ${h}.product = 'BOND' THEN 'bond'
        WHEN ${governmentIsinSql(h)} THEN 'bond'
        WHEN ${h}.product = 'EQ' THEN 'stock'
        WHEN ${type} = 'OTHER' THEN 'other'
        ELSE NULL
    END`;
}

module.exports = {
    UNCLASSIFIED_SECTOR,
    FUND_SECTOR,
    BOND_SECTOR,
    ASSET_TYPES,
    holdingSectorSql,
    holdingSectorOrNullSql,
    holdingAssetTypeSql,
};
