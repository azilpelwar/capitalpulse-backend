/**
 * Accuracy checks: can the figures on screen be trusted, and if not, why.
 *
 * Every check reads only what the app already stores and compares it with
 * evidence from the source (what the institution reports, the date of the
 * last statement or sync, the market's newest price). Nothing here asks the
 * user to confirm what they hold, and nothing is specific to one bank, broker,
 * fund or currency. docs/ACCURACY.md lists the checks and their limits.
 *
 * A check that cannot run (for example its table is not migrated yet) is
 * reported in `notChecked`, never dropped silently.
 */

const db = require('../connection');
const { fxRateSql, DEFAULT_DISPLAY_CURRENCY } = require('./fx-sql');
const {
    currentHoldingsSql,
    holdingCostKnownSql,
    holdingSecurityKeySql,
    displaySymbol,
} = require('../../shared/holding-classification');

/** A stored value may differ from units x price by rounding only. */
const VALUE_TOLERANCE_RATIO = 0.01;
/** Two sources "hold the same position" when their units agree this closely. */
const SAME_UNITS_RATIO = 0.005;
/** A market price older than this many calendar days is not today's value. */
const STALE_PRICE_DAYS = 5;
/** A connection that refreshes daily is behind after this many days. */
const STALE_CONNECTION_DAYS = 3;
/** Statements arrive monthly; one more than a cycle and a half old is behind. */
const STALE_STATEMENT_DAYS = 45;
/** The app's sum for an account may differ from the institution's by a day of price moves. */
const ACCOUNT_TOTAL_TOLERANCE_RATIO = 0.03;
/** A reported total is compared only while it is this fresh. */
const REPORTED_TOTAL_MAX_AGE_DAYS = 3;
/** At most this many examples per issue. */
const MAX_ITEMS = 8;

const SEVERITY_ORDER = { high: 0, medium: 1, info: 2 };

const CURRENT = `${currentHoldingsSql('$1')} AS h`;
const TO_DISPLAY = fxRateSql('h.currency', '$2::text', 'CURRENT_DATE');
/** Where a holding comes from, as people name it. */
const SOURCE_LABEL = `COALESCE(NULLIF(btrim(h.institution_name), ''), NULLIF(btrim(h.broker_source), ''), 'Unknown source')`;

function num(value) {
    if (value == null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function round2(value) {
    const n = num(value);
    return n == null ? null : Math.round(n * 100) / 100;
}

function isoDay(value) {
    if (value == null) return null;
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
    }
    return String(value).slice(0, 10);
}

function holdingLabel(row) {
    return displaySymbol(row.symbol, row.company_name);
}

/** Sum of converted amounts; null when none could be converted. */
function total(rows, key) {
    let sum = 0;
    let any = false;
    for (const row of rows) {
        const n = num(row[key]);
        if (n == null) continue;
        sum += n;
        any = true;
    }
    return any ? round2(sum) : null;
}

function issue(code, severity, title, detail, rows, extra = {}) {
    return {
        code,
        severity,
        title,
        detail,
        count: extra.count != null ? extra.count : rows.length,
        amount: extra.amount !== undefined ? extra.amount : null,
        currency: extra.currency !== undefined ? extra.currency : null,
        items: rows.slice(0, MAX_ITEMS).map(extra.item || ((r) => ({ label: String(r.label || '') }))),
    };
}

// ---------------------------------------------------------------------------
// Checks. Each takes (userId, currency) and returns an issue or null.
// ---------------------------------------------------------------------------

/** Stored value is not units x price: the total and Ask AI disagree. */
async function valueMismatch(userId, currency) {
    const rows = await db.queryRows(
        `SELECT h.symbol, h.company_name, h.currency, ${SOURCE_LABEL} AS source,
                h.current_value, (h.shares * h.current_price) AS computed,
                abs(h.current_value - h.shares * h.current_price) * ${TO_DISPLAY} AS diff_display
           FROM ${CURRENT}
          WHERE h.current_value IS NOT NULL AND COALESCE(h.current_price, 0) > 0
            AND abs(h.current_value - h.shares * h.current_price)
                > GREATEST(1, ${VALUE_TOLERANCE_RATIO} * abs(h.shares * h.current_price))
          ORDER BY abs(h.current_value - h.shares * h.current_price) * COALESCE(${TO_DISPLAY}, 0) DESC, h.symbol`,
        [userId, currency]
    );
    if (rows.length === 0) return null;
    return issue(
        'value_mismatch', 'high',
        'Value does not match units and price',
        'For these holdings the stored value is not units times price, so at least one of the three is wrong and the total is off by about the amount shown.',
        rows,
        {
            amount: total(rows, 'diff_display'), currency,
            item: (r) => ({
                // Amounts travel as numbers, never inside text, so the app can
                // format them and mask them when amounts are hidden.
                label: holdingLabel(r), source: r.source,
                stored: round2(r.current_value), computed: round2(r.computed), currency: r.currency,
            }),
        }
    );
}

/** The same security with the same units from two sources is one position counted twice. */
async function sameSecurityTwoSources(userId, currency) {
    const rows = await db.queryRows(
        `WITH cur AS (
             SELECT ${holdingSecurityKeySql('h')} AS security_key, h.currency, ${SOURCE_LABEL} AS source,
                    min(h.symbol) AS symbol, min(h.company_name) AS company_name,
                    sum(h.shares) AS units, sum(COALESCE(h.current_value, 0)) AS value,
                    sum(COALESCE(h.current_value, 0) * ${TO_DISPLAY}) AS value_display
               FROM ${CURRENT}
              GROUP BY 1, 2, 3
         )
         SELECT a.symbol, a.company_name, a.currency, a.source AS source_a, b.source AS source_b,
                a.units, LEAST(a.value, b.value) AS value, LEAST(a.value_display, b.value_display) AS value_display
           FROM cur a
           JOIN cur b ON b.security_key = a.security_key AND b.currency = a.currency AND b.source > a.source
          WHERE abs(a.units - b.units) <= ${SAME_UNITS_RATIO} * GREATEST(abs(a.units), abs(b.units))
          ORDER BY LEAST(a.value_display, b.value_display) DESC NULLS LAST, a.symbol`,
        [userId, currency]
    );
    if (rows.length === 0) return null;
    return issue(
        'counted_twice', 'high',
        'Same position from two sources',
        'These holdings arrive from two sources with the same number of units, which is how one position looks when it is counted twice. The amount shown is the extra count.',
        rows,
        {
            amount: total(rows, 'value_display'), currency,
            item: (r) => ({
                label: holdingLabel(r), source: `${r.source_a} and ${r.source_b}`,
                detail: `${Number(r.units)} units in each`, amount: round2(r.value), currency: r.currency,
            }),
        }
    );
}

/** No price at all: the holding adds nothing, or only its cost, to the total. */
async function noPrice(userId) {
    const rows = await db.queryRows(
        `SELECT h.symbol, h.company_name, h.currency, ${SOURCE_LABEL} AS source, h.shares
           FROM ${CURRENT}
          WHERE COALESCE(h.current_price, 0) <= 0 OR h.current_value IS NULL
          ORDER BY h.symbol`,
        [userId]
    );
    if (rows.length === 0) return null;
    return issue(
        'no_price', 'high',
        'Holdings with no price',
        'These holdings have no price, so they are missing from the total.',
        rows,
        { item: (r) => ({ label: holdingLabel(r), source: r.source, detail: `${Number(r.shares)} units` }) }
    );
}

/** Market price older than the limit: the value shown is not today's. */
async function stalePrice(userId, currency) {
    const rows = await db.queryRows(
        `SELECT h.symbol, h.company_name, h.currency, ${SOURCE_LABEL} AS source,
                lp.price_date, h.current_value, h.current_value * ${TO_DISPLAY} AS value_display
           FROM ${CURRENT}
           JOIN securities s ON s.id = h.security_id AND s.is_active
           LEFT JOIN latest_security_prices lp ON lp.security_id = h.security_id
          WHERE lp.price_date IS NULL OR lp.price_date < CURRENT_DATE - ${STALE_PRICE_DAYS}
          ORDER BY h.current_value * COALESCE(${TO_DISPLAY}, 0) DESC NULLS LAST, h.symbol`,
        [userId, currency]
    );
    if (rows.length === 0) return null;
    return issue(
        'stale_price', 'medium',
        'Prices that have stopped updating',
        `The market price of these holdings is more than ${STALE_PRICE_DAYS} days old or was never fetched, so their value is the last one known, not today's.`,
        rows,
        {
            amount: total(rows, 'value_display'), currency,
            item: (r) => ({
                label: holdingLabel(r), source: r.source,
                detail: r.price_date ? `last price ${isoDay(r.price_date)}` : 'no market price yet',
                amount: round2(r.current_value), currency: r.currency,
            }),
        }
    );
}

/** A currency with no recent rate cannot be added to a total in another currency. */
async function missingRate(userId, currency) {
    const rows = await db.queryRows(
        `WITH held AS (
             SELECT h.currency, sum(COALESCE(h.current_value, 0)) AS amount, count(*)::int AS n
               FROM ${CURRENT} GROUP BY 1
             UNION ALL
             SELECT ba.currency, sum(ba.current_balance), count(*)::int
               FROM bank_accounts ba
              WHERE ba.user_id = $1 AND ba.is_active AND ba.current_balance IS NOT NULL
              GROUP BY 1
         )
         SELECT h.currency, sum(h.amount) AS amount, sum(h.n)::int AS n
           FROM held h
          WHERE h.currency IS NOT NULL AND ${TO_DISPLAY} IS NULL
          GROUP BY 1 ORDER BY 1`,
        [userId, currency]
    );
    if (rows.length === 0) return null;
    return issue(
        'missing_rate', 'high',
        'No exchange rate',
        `There is no recent exchange rate to ${currency} for these currencies, so their amounts are left out of totals in ${currency}.`,
        rows,
        {
            count: rows.reduce((sum, r) => sum + (r.n || 0), 0),
            item: (r) => ({ label: r.currency, amount: round2(r.amount), currency: r.currency }),
        }
    );
}

/** Connections that failed, need a sign-in, or have not refreshed lately. */
async function connectionsBehind(userId) {
    const rows = await db.queryRows(
        `SELECT pi.institution_name AS label, COALESCE(pi.status, 'active') AS status,
                pi.last_sync AS last_ok, pi.status = 'login_required' AS needs_login,
                COALESCE(pi.status, 'active') <> 'active' AS failed
           FROM plaid_items pi
          WHERE pi.user_id = $1
            AND (pi.products IS NULL OR 'investments' = ANY(pi.products))
            AND (COALESCE(pi.status, 'active') <> 'active'
                 OR pi.last_sync IS NULL OR pi.last_sync < now() - interval '${STALE_CONNECTION_DAYS} days')
         UNION ALL
         SELECT initcap(bc.broker_type), CASE WHEN bc.last_error_code IS NULL THEN 'active' ELSE 'error' END,
                bc.last_sync_at, false, bc.last_error_code IS NOT NULL
           FROM broker_connections bc
          WHERE bc.user_id = $1 AND bc.connected
            AND EXISTS (SELECT 1 FROM holdings h WHERE h.user_id = $1 AND h.broker_source = bc.broker_type AND h.shares > 0)
            AND (bc.last_error_code IS NOT NULL
                 OR bc.last_sync_at IS NULL OR bc.last_sync_at < now() - interval '${STALE_CONNECTION_DAYS} days')
          ORDER BY 3 ASC NULLS FIRST, 1`,
        [userId]
    );
    if (rows.length === 0) return null;
    const failed = rows.some((r) => r.failed);
    return issue(
        'connection_behind', failed ? 'high' : 'medium',
        'Connections that are behind',
        'Holdings and cash from these connections are as old as their last successful update. Trades, deposits and withdrawals since then are not in the figures.',
        rows,
        {
            item: (r) => ({
                label: r.label,
                detail: `${r.needs_login ? 'needs a new sign-in, ' : r.failed ? 'last update failed, ' : ''}${r.last_ok ? `last updated ${isoDay(r.last_ok)}` : 'never updated'}`,
            }),
        }
    );
}

/** Statement-fed accounts whose newest statement is old: units are as of that date. */
async function statementsBehind(userId) {
    const rows = await db.queryRows(
        `SELECT trim(COALESCE(NULLIF(a.broker_name, ''), NULLIF(a.depository, ''), a.kind)
                     || CASE WHEN a.client_id IS NULL THEN '' ELSE ' ..' || right(a.client_id, 2) END) AS label,
                a.last_statement_date
           FROM india_demat_accounts a
          WHERE a.user_id = $1 AND a.covered_by = 'cas'
            AND a.last_statement_date IS NOT NULL
            AND a.last_statement_date < CURRENT_DATE - ${STALE_STATEMENT_DAYS}
          ORDER BY a.last_statement_date, 1`,
        [userId]
    );
    if (rows.length === 0) return null;
    return issue(
        'statement_behind', 'medium',
        'Accounts read from an old statement',
        `The newest statement for these accounts is more than ${STALE_STATEMENT_DAYS} days old. Prices are current, but units are as of the statement, so anything bought or sold since is not reflected.`,
        rows,
        { item: (r) => ({ label: r.label, detail: `statement of ${isoDay(r.last_statement_date)}` }) }
    );
}

/** Accounts the app knows about but has no balance for: not in net worth. */
async function accountsWithoutBalance(userId) {
    const rows = await db.queryRows(
        `SELECT ba.bank_name, ba.account_type, ba.account_number_last4, ba.currency
           FROM bank_accounts ba
          WHERE ba.user_id = $1 AND ba.is_active AND ba.current_balance IS NULL
          ORDER BY ba.bank_name, ba.account_type, ba.account_number_last4`,
        [userId]
    );
    if (rows.length === 0) return null;
    return issue(
        'no_balance', 'info',
        'Accounts not in net worth',
        'The app sees transactions for these accounts but no balance, so their cash or card debt is not part of net worth.',
        rows,
        {
            item: (r) => ({
                label: `${r.bank_name} ${String(r.account_type || '').replace(/_/g, ' ')}${r.account_number_last4 ? ` ..${String(r.account_number_last4).slice(-2)}` : ''}`.trim(),
                currency: r.currency,
            }),
        }
    );
}

/** Cost unknown: gain and return leave these holdings out. */
async function costUnknown(userId, currency) {
    const row = await db.queryOne(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE NOT ${holdingCostKnownSql('h')})::int AS unknown,
                sum(h.current_value * ${TO_DISPLAY}) FILTER (WHERE NOT ${holdingCostKnownSql('h')}) AS value_display
           FROM ${CURRENT}`,
        [userId, currency]
    );
    if (!row || !row.unknown) return null;
    return {
        code: 'cost_unknown', severity: 'info',
        title: 'Gain covers part of the portfolio',
        detail: `The cost of ${row.unknown} of ${row.total} holdings is unknown, so gain and return are worked out on the other ${row.total - row.unknown} only.`,
        count: row.unknown, amount: round2(row.value_display), currency, items: [],
    };
}

/** Rows the totals skip because their units are zero or negative (short positions). */
async function notCounted(userId) {
    const rows = await db.queryRows(
        `SELECT h.symbol, h.company_name, ${SOURCE_LABEL} AS source, h.shares
           FROM holdings h
          WHERE h.user_id = $1 AND h.shares < 0
          ORDER BY h.symbol`,
        [userId]
    );
    if (rows.length === 0) return null;
    return issue(
        'not_counted', 'medium',
        'Positions left out of totals',
        'These positions have negative units (sold short or owed). Totals count only what is held, so what is owed is not subtracted.',
        rows,
        { item: (r) => ({ label: holdingLabel(r), source: r.source, detail: `${Number(r.shares)} units` }) }
    );
}

/** The app's sum per account against what the institution says the account is worth. */
async function accountTotals(userId) {
    const rows = await db.queryRows(
        `WITH ours AS (
             SELECT h.plaid_account_id::text AS account_ref, rt.currency AS to_currency,
                    sum(h.current_value * ${fxRateSql('h.currency', 'rt.currency', 'CURRENT_DATE')}) AS value,
                    count(*) FILTER (WHERE ${fxRateSql('h.currency', 'rt.currency', 'CURRENT_DATE')} IS NULL)::int AS unconverted
               FROM ${CURRENT}
               JOIN account_reported_totals rt
                 ON rt.user_id = $1 AND rt.source = 'plaid' AND rt.account_ref = h.plaid_account_id::text
              WHERE h.broker_source = 'plaid'
              GROUP BY 1, 2
         )
         SELECT rt.label, rt.currency, rt.reported_value, rt.reported_at, COALESCE(o.value, 0) AS our_value
           FROM account_reported_totals rt
           LEFT JOIN ours o ON o.account_ref = rt.account_ref
          WHERE rt.user_id = $1 AND rt.source = 'plaid' AND rt.currency IS NOT NULL
            AND rt.reported_at > now() - interval '${REPORTED_TOTAL_MAX_AGE_DAYS} days'
            AND COALESCE(o.unconverted, 0) = 0
            AND abs(rt.reported_value - COALESCE(o.value, 0))
                > GREATEST(1, ${ACCOUNT_TOTAL_TOLERANCE_RATIO} * abs(rt.reported_value))
          ORDER BY abs(rt.reported_value - COALESCE(o.value, 0)) DESC, rt.label`,
        [userId]
    );
    if (rows.length === 0) return null;
    return issue(
        'account_total', 'high',
        'Account totals that do not match',
        'For these accounts the holdings in the app do not add up to what the institution reports. A holding may be missing, counted twice or priced wrongly.',
        rows,
        {
            item: (r) => ({
                label: r.label || 'Account',
                reported: round2(r.reported_value), counted: round2(r.our_value),
                amount: round2(Number(r.reported_value) - Number(r.our_value)), currency: r.currency,
            }),
        }
    );
}

const CHECKS = [
    ['value_mismatch', valueMismatch],
    ['counted_twice', sameSecurityTwoSources],
    ['no_price', noPrice],
    ['account_total', accountTotals],
    ['missing_rate', missingRate],
    ['connection_behind', connectionsBehind],
    ['stale_price', stalePrice],
    ['statement_behind', statementsBehind],
    ['not_counted', notCounted],
    ['no_balance', accountsWithoutBalance],
    ['cost_unknown', costUnknown],
];

/**
 * Run every check for one user.
 * @param {string} userId
 * @param {string} [currency] display currency for the amounts
 * @returns {Promise<{status: 'ok'|'attention'|'unchecked', issues: object[], notChecked: string[]}>}
 */
async function getAccuracyChecks(userId, currency = DEFAULT_DISPLAY_CURRENCY) {
    const results = await Promise.all(CHECKS.map(async ([code, run]) => {
        try {
            return { code, found: await run(userId, currency) };
        } catch (error) {
            console.error('Accuracy check did not run', { code, name: error?.name, pg: error?.code });
            return { code, failed: true };
        }
    }));
    const issues = results.filter((r) => r.found).map((r) => r.found)
        .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
    const notChecked = results.filter((r) => r.failed).map((r) => r.code);
    const needsAttention = issues.some((i) => i.severity !== 'info');
    return {
        status: needsAttention ? 'attention' : notChecked.length === CHECKS.length ? 'unchecked' : 'ok',
        issues,
        notChecked,
    };
}

module.exports = {
    getAccuracyChecks,
    STALE_PRICE_DAYS,
    STALE_CONNECTION_DAYS,
    STALE_STATEMENT_DAYS,
    ACCOUNT_TOTAL_TOLERANCE_RATIO,
};
