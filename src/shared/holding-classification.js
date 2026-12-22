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

/** The 11 standard sectors a user can pick for a holding (GICS names). */
const STANDARD_SECTORS = Object.freeze([
    'Communication Services',
    'Consumer Discretionary',
    'Consumer Staples',
    'Energy',
    'Financials',
    'Health Care',
    'Industrials',
    'Information Technology',
    'Materials',
    'Real Estate',
    'Utilities',
]);

/**
 * Key a user's sector choice is saved under (holding_sector_choices,
 * migration 022): the ISIN when the holding has one, else its symbol. A
 * statement re-import rebuilds holdings, and the ISIN is what stays the same.
 * @param {string} h - alias of the holdings table
 */
function holdingChoiceKeySql(h) {
    return `UPPER(COALESCE(NULLIF(${h}.isin, ''), ${h}.symbol))`;
}

/** The same key in JavaScript, for writes. */
function holdingChoiceKey(holding) {
    const isin = typeof holding.isin === 'string' ? holding.isin.trim() : '';
    return (isin || String(holding.symbol)).toUpperCase();
}

/**
 * The sector the user picked for this holding, or NULL.
 * @param {string} holdingAlias - alias of the holdings table
 */
function holdingSectorChoiceSql(holdingAlias) {
    const h = alias(holdingAlias);
    return `(SELECT hsc.sector FROM holding_sector_choices hsc `
        + `WHERE hsc.user_id = ${h}.user_id AND hsc.holding_key = ${holdingChoiceKeySql(h)})`;
}

/**
 * Sector label of a holding (never NULL): effective_sector() from migration
 * 003. Funds and ETFs are 'ETF / Fund'; a holding with no securities row, or
 * whose security has no sector yet, is 'Unclassified'.
 *
 * When no sector source covers a holding, these come next, in order:
 * - Statement-imported mutual funds (holdings.product = 'MF') never get a
 *   securities row, because the market-data job does not price them (their
 *   NAV comes from AMFI). They are 'ETF / Fund' whatever the scheme.
 * - The sector the user picked for it (holding_sector_choices).
 * - Bonds (product 'BOND', or a government ISIN) are 'Bonds'.
 * Product is read the same way holdingAssetTypeSql reads it.
 * @param {string} holdingAlias - alias of the holdings table
 */
function holdingSectorSql(holdingAlias) {
    const h = alias(holdingAlias);
    const sector = `effective_sector(${h}.security_id)`;
    return `CASE WHEN ${h}.security_id IS NULL AND ${h}.product = 'MF' THEN '${FUND_SECTOR}' `
        + `ELSE COALESCE(NULLIF(${sector}, '${UNCLASSIFIED_SECTOR}'), ${holdingSectorChoiceSql(h)}, `
        + `CASE WHEN ${h}.product = 'BOND' OR ${governmentIsinSql(h)} THEN '${BOND_SECTOR}' `
        + `ELSE '${UNCLASSIFIED_SECTOR}' END) END`;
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
    STANDARD_SECTORS,
    holdingChoiceKey,
    holdingSectorChoiceSql,
    ASSET_TYPES,
    holdingSectorSql,
    holdingSectorOrNullSql,
    holdingAssetTypeSql,
};
