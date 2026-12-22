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

/**
 * Lower snake case machine key of a free-text label ("Mutual Fund" ->
 * mutual_fund, "TFSA" -> tfsa), NULL when nothing is left.
 * @param {string} expr - SQL text expression (written by the caller)
 */
function snakeKeySql(expr) {
    return `NULLIF(btrim(lower(regexp_replace(${expr}, '[^A-Za-z0-9]+', '_', 'g')), '_'), '')`;
}

/** The same rule in JS, for writers that store an account type. */
function snakeKey(value) {
    if (value == null) return null;
    const key = String(value).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
    return key || null;
}

/**
 * Account type key of a holding, NULL when nothing stored says what kind of
 * account it sits in (never a placeholder: the client words the unknown case).
 *
 * A Plaid holding has its account's type (plaid_accounts.account_type: tfsa,
 * rrsp, brokerage ...). Every other holding carries the type its writer stored
 * in holdings.account_type (migration 023): `demat` and `mutual_fund_folio`
 * from statement imports, the broker's own account type from a broker API,
 * `mixed` when one row adds up units held in accounts of different types, and
 * `manual` only for a holding the user typed in by hand.
 * @param {string} holdingAlias - alias of the holdings table
 * @param {string} plaidAccountAlias - alias of plaid_accounts LEFT JOINed on holdings.plaid_account_id
 */
function holdingAccountTypeSql(holdingAlias, plaidAccountAlias) {
    const h = alias(holdingAlias);
    const pa = alias(plaidAccountAlias);
    return `COALESCE(${snakeKeySql(`${pa}.account_type`)}, ${snakeKeySql(`${h}.account_type`)})`;
}

/** Account type values the writers in this repo store themselves. */
const ACCOUNT_TYPE_MANUAL = 'manual';
const ACCOUNT_TYPE_MIXED = 'mixed';
const ACCOUNT_TYPE_DEMAT = 'demat';
const ACCOUNT_TYPE_MF_FOLIO = 'mutual_fund_folio';

/**
 * One account type for a row that adds up several accounts: the type they all
 * share, `mixed` when they differ, null when none is known.
 * @param {Array<string|null|undefined>} types
 */
function mergeAccountTypes(types) {
    const keys = new Set((types || []).map(snakeKey).filter(Boolean));
    if (keys.size === 0) return null;
    return keys.size === 1 ? [...keys][0] : ACCOUNT_TYPE_MIXED;
}

/**
 * True when the cost of a holding is known. Unknown cost is stored as
 * average_price = 0 with total_invested and pnl NULL (average_price is NOT
 * NULL in the schema); see plaid-integration/cost-basis.js.
 * @param {string} holdingAlias - alias of the holdings table
 */
function holdingCostKnownSql(holdingAlias) {
    const h = alias(holdingAlias);
    return `(COALESCE(${h}.average_price, 0) > 0)`;
}

/**
 * Stable key of the security behind a holding, the same for that security in
 * every account: the linked securities row, else the ISIN, else the symbol.
 * @param {string} holdingAlias - alias of the holdings table
 */
function holdingSecurityKeySql(holdingAlias) {
    const h = alias(holdingAlias);
    return `CASE
        WHEN ${h}.security_id IS NOT NULL THEN 'sec_' || ${h}.security_id
        WHEN NULLIF(btrim(${h}.isin), '') IS NOT NULL THEN 'isin_' || upper(btrim(${h}.isin))
        ELSE 'sym_' || upper(btrim(${h}.symbol))
    END`;
}

/**
 * The rows GET /portfolio lists for one user, as a subquery: holdings with
 * shares > 0, the newest row per (symbol, Plaid account, source). Every
 * analytics count and total reads these rows, so the numbers add up.
 * @param {string} userParam - SQL placeholder of the user id ("$1")
 */
function currentHoldingsSql(userParam) {
    if (!/^\$\d+$/.test(userParam)) {
        throw new Error(`Invalid SQL placeholder: ${String(userParam)}`);
    }
    return `(
        SELECT DISTINCT ON (symbol, COALESCE(plaid_account_id, -1), broker_source) *
        FROM holdings
        WHERE user_id = ${userParam} AND shares > 0
        ORDER BY symbol, COALESCE(plaid_account_id, -1), broker_source, updated_at DESC, created_at DESC
    )`;
}

// ---------------------------------------------------------------------------
// Symbols
// ---------------------------------------------------------------------------

const ISIN_SHAPE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const SCHEME_PREFIX = /^([A-Z][A-Z0-9]*):(.*)$/;
const DISPLAY_SYMBOL_MAX = 28;

/**
 * True when a holding's symbol is an internal code, not a ticker a person
 * would recognise. Two shapes, both made by our own writers:
 *  - "<SCHEME>:<code>": the statement import names funds MF:<AMFI code or
 *    ISIN> and bonds BOND:<ISIN> (src/agent/cas/apply.ts holdingSymbol), and
 *    Plaid names cash CUR:<currency>. No exchange ticker contains a colon.
 *  - a bare ISIN: a statement share whose ticker is not known yet.
 * @param {string|null|undefined} symbol
 */
function isSyntheticSymbol(symbol) {
    const s = String(symbol == null ? '' : symbol).trim().toUpperCase();
    if (!s) return true;
    return SCHEME_PREFIX.test(s) || ISIN_SHAPE.test(s);
}

function shorten(text, max) {
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    const space = cut.lastIndexOf(' ');
    return `${(space >= Math.floor(max / 2) ? cut.slice(0, space) : cut).replace(/[\s\-,.&]+$/, '')}…`;
}

/**
 * Headline symbol of a holding for people: the ticker when it is one,
 * otherwise a short form of the name (up to the first " - " part, at most
 * DISPLAY_SYMBOL_MAX characters, cut at a word), otherwise the code without
 * its scheme prefix. Never empty.
 * @param {string|null|undefined} symbol
 * @param {string|null|undefined} name
 */
function displaySymbol(symbol, name) {
    const raw = String(symbol == null ? '' : symbol).trim();
    if (!isSyntheticSymbol(raw)) return raw;
    const clean = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
    if (clean) {
        const head = clean.split(/\s+-\s+/)[0].trim() || clean;
        return shorten(head, DISPLAY_SYMBOL_MAX);
    }
    const m = SCHEME_PREFIX.exec(raw.toUpperCase());
    return (m && m[2].trim()) || raw || 'Unknown';
}

module.exports = {
    UNCLASSIFIED_SECTOR,
    FUND_SECTOR,
    BOND_SECTOR,
    ASSET_TYPES,
    ACCOUNT_TYPE_MANUAL,
    ACCOUNT_TYPE_MIXED,
    ACCOUNT_TYPE_DEMAT,
    ACCOUNT_TYPE_MF_FOLIO,
    snakeKey,
    snakeKeySql,
    mergeAccountTypes,
    holdingAccountTypeSql,
    holdingCostKnownSql,
    holdingSecurityKeySql,
    currentHoldingsSql,
    isSyntheticSymbol,
    displaySymbol,
    holdingSectorSql,
    holdingSectorOrNullSql,
    holdingAssetTypeSql,
};
