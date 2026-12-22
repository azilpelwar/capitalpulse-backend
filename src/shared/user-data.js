/**
 * Everything a user owns, in one place: ending third-party links at the
 * source and deleting the user's rows.
 *
 * One implementation for both ways an account goes away:
 *   - the user deletes it themselves (POST /account/delete, src/agent/account)
 *   - Clerk reports `user.deleted` (src/functions/user-sync)
 *
 * Tables are discovered, not listed: every base table with a `user_id` column
 * is cleaned, so a table added by a later migration is covered with no change
 * here. Tables that hang off those without a `user_id` of their own
 * (plaid_accounts) go through their ON DELETE CASCADE foreign keys.
 *
 * Never log a token. Plaid's item id is logged when an item could not be
 * removed, so the owner can remove it in the Plaid dashboard.
 */

const { getSecrets } = require('./secrets');
const { decryptToken } = require('./token-crypto');

const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DEFAULT_TIMEOUT_MS = 8000;

function quoteIdent(name) {
    return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * Base tables in the current schema that have a `user_id` column, children
 * before the tables they reference, `users` last.
 * @param {{ query: Function }} db
 * @returns {Promise<string[]>}
 */
async function listUserTables(db) {
    const tables = await db.query(
        `SELECT c.table_name
           FROM information_schema.columns c
           JOIN information_schema.tables t
             ON t.table_schema = c.table_schema AND t.table_name = c.table_name
          WHERE c.table_schema = current_schema()
            AND c.column_name = 'user_id'
            AND t.table_type = 'BASE TABLE'
          ORDER BY c.table_name`
    );
    const names = tables.rows.map((r) => String(r.table_name));
    const set = new Set(names);

    const fks = await db.query(
        `SELECT child.relname AS child, parent.relname AS parent
           FROM pg_constraint con
           JOIN pg_class child ON child.oid = con.conrelid
           JOIN pg_class parent ON parent.oid = con.confrelid
           JOIN pg_namespace ns ON ns.oid = child.relnamespace
          WHERE con.contype = 'f' AND ns.nspname = current_schema()`
    );
    // parentsOf[child] = tables that must be deleted after `child`.
    const parentsOf = new Map(names.map((n) => [n, new Set()]));
    for (const row of fks.rows) {
        const child = String(row.child);
        const parent = String(row.parent);
        if (child !== parent && set.has(child) && set.has(parent)) parentsOf.get(child).add(parent);
    }

    const ordered = [];
    const remaining = new Set(names);
    while (remaining.size > 0) {
        // A table is ready once nothing still waiting references it.
        const ready = [...remaining].filter(
            (name) => ![...remaining].some((other) => other !== name && parentsOf.get(other).has(name))
        );
        // A cycle cannot be ordered; take what is left by name (cascades cope).
        const batch = ready.length > 0 ? ready : [...remaining];
        for (const name of batch.sort()) {
            ordered.push(name);
            remaining.delete(name);
        }
    }
    return [...ordered.filter((n) => n !== 'users'), ...ordered.filter((n) => n === 'users')];
}

/**
 * Delete every row of `userId`. Run inside a transaction: `db` must be one
 * client. Returns rows deleted per table (tables with none are left out).
 * @param {{ query: Function }} db
 * @param {string} userId
 */
async function deleteUserRows(db, userId) {
    const tables = await listUserTables(db);
    const deleted = {};
    let userDeleted = false;
    for (const table of tables) {
        const result = await db.query(`DELETE FROM ${quoteIdent(table)} WHERE user_id = $1`, [userId]);
        const count = typeof result.rowCount === 'number' ? result.rowCount : 0;
        if (table === 'users') userDeleted = count > 0;
        else if (count > 0) deleted[table] = count;
    }
    return { userDeleted, deleted };
}

/** Rows of `userId` still present, per table (for tests and checks). */
async function countUserRows(db, userId) {
    const remaining = {};
    for (const table of await listUserTables(db)) {
        const result = await db.query(`SELECT count(*)::int AS n FROM ${quoteIdent(table)} WHERE user_id = $1`, [userId]);
        if (result.rows[0].n > 0) remaining[table] = result.rows[0].n;
    }
    return remaining;
}

let plaidClient = null;

/** Plaid client from PLAID_CLIENT_ID / PLAID_ENV and the PLAID_SECRET secret, or null. */
async function defaultPlaidClient() {
    if (plaidClient) return plaidClient;
    const { PLAID_SECRET } = await getSecrets([], { optional: ['PLAID_SECRET'] });
    if (!PLAID_SECRET || !process.env.PLAID_CLIENT_ID) return null;
    const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid');
    plaidClient = new PlaidApi(
        new Configuration({
            basePath: PlaidEnvironments[process.env.PLAID_ENV || 'sandbox'],
            baseOptions: {
                headers: {
                    'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
                    'PLAID-SECRET': PLAID_SECRET,
                },
            },
        })
    );
    return plaidClient;
}

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorCode(error) {
    return (
        (error && error.response && error.response.data && error.response.data.error_code) ||
        (error && error.name) ||
        'Error'
    );
}

/**
 * End the user's links at the source, best effort: remove each Plaid item at
 * Plaid and revoke each Google (Gmail) grant. Never throws; a failure is
 * counted and logged so local deletion can still go ahead. Broker tokens
 * (Kite, Questrade) have no revoke call in this codebase: they are dropped
 * with the user's rows.
 *
 * @param {{ query: Function }} db
 * @param {string} userId
 * @param {{ plaid?: { itemRemove: Function } | null, fetch?: Function, decrypt?: Function, timeoutMs?: number }} [deps]
 * @returns {Promise<{ plaid: { removed: number, failed: number }, google: { revoked: number, failed: number } }>}
 */
async function revokeUserConnections(db, userId, deps = {}) {
    const decrypt = deps.decrypt || decryptToken;
    const fetchFn = deps.fetch || globalThis.fetch;
    const timeoutMs = deps.timeoutMs || DEFAULT_TIMEOUT_MS;
    const summary = { plaid: { removed: 0, failed: 0 }, google: { revoked: 0, failed: 0 } };

    const items = await db.query(`SELECT id, plaid_item_id, access_token FROM plaid_items WHERE user_id = $1`, [userId]);
    if (items.rows.length > 0) {
        let plaid = null;
        try {
            plaid = deps.plaid === undefined ? await defaultPlaidClient() : deps.plaid;
        } catch (error) {
            console.error('revoke connections: Plaid client unavailable', { name: errorCode(error) });
        }
        await Promise.all(
            items.rows.map(async (item) => {
                try {
                    if (!plaid) throw new Error('plaid_not_configured');
                    const accessToken = await decrypt(String(item.access_token));
                    await withTimeout(plaid.itemRemove({ access_token: accessToken }), timeoutMs);
                    summary.plaid.removed += 1;
                } catch (error) {
                    const code = errorCode(error);
                    // Already gone at Plaid: nothing left to end.
                    if (code === 'ITEM_NOT_FOUND') {
                        summary.plaid.removed += 1;
                        return;
                    }
                    summary.plaid.failed += 1;
                    console.error('revoke connections: Plaid item not removed (remove it in the Plaid dashboard)', {
                        plaidItemId: item.plaid_item_id,
                        code,
                    });
                }
            })
        );
    }

    const grants = await db.query(`SELECT refresh_token, access_token FROM gmail_connections WHERE user_id = $1`, [userId]);
    await Promise.all(
        grants.rows.map(async (grant) => {
            try {
                const stored = grant.refresh_token || grant.access_token;
                if (!stored) return;
                const token = await decrypt(String(stored));
                const res = await withTimeout(
                    fetchFn(GOOGLE_REVOKE_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: new URLSearchParams({ token }).toString(),
                    }),
                    timeoutMs
                );
                // 400 invalid_token: the grant was already revoked or has expired.
                if (res.ok || res.status === 400) summary.google.revoked += 1;
                else throw new Error(`http_${res.status}`);
            } catch (error) {
                summary.google.failed += 1;
                console.error('revoke connections: Google grant not revoked', { name: (error && error.message) || 'Error' });
            }
        })
    );

    return summary;
}

module.exports = {
    listUserTables,
    deleteUserRows,
    countUserRows,
    revokeUserConnections,
    GOOGLE_REVOKE_URL,
};
