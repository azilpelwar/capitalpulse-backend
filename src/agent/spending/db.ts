/**
 * Minimal DB surface for the spending module, so sync and summary code can be
 * driven by a pg Pool, a pg PoolClient, or a test client.
 */
import { randomUUID } from 'node:crypto';
import { isCategoryKey, isRuleKeyword, isSpendingCategory, normalizeMerchantKey, type KeywordRule } from './categories.js';

export type SpendingDb = {
  query: (queryText: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
};

/** A pool that can hand out a dedicated client for a transaction. */
export type SpendingPool = SpendingDb & {
  connect?: () => Promise<SpendingDb & { release: () => void }>;
};

/**
 * Run `fn` inside BEGIN/COMMIT on a dedicated client when the pool offers
 * one; otherwise on `db` itself (a single test client is already dedicated).
 */
export async function withTransaction<T>(
  pool: SpendingPool,
  fn: (db: SpendingDb) => Promise<T>,
): Promise<T> {
  const client = pool.connect ? await pool.connect() : null;
  const db: SpendingDb = client ?? pool;
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      // ignore rollback failure; the original error matters
    }
    throw error;
  } finally {
    client?.release();
  }
}

/** bank_accounts.id / bank_transactions.id are VARCHAR(50). */
export function newAccountId(): string {
  return `ba_${randomUUID()}`;
}

export function newTransactionId(): string {
  return `bt_${randomUUID()}`;
}

/** Load a user's merchant overrides as normalized key -> category. */
export async function loadMerchantOverrides(
  db: SpendingDb,
  userId: string,
): Promise<Map<string, string>> {
  const result = await db.query(
    `SELECT merchant_key, category FROM merchant_categories WHERE user_id = $1`,
    [userId],
  );
  const map = new Map<string, string>();
  for (const row of result.rows as Array<{ merchant_key: string; category: string }>) {
    map.set(String(row.merchant_key), String(row.category));
  }
  return map;
}

/**
 * What Plaid said about each merchant on the user's Plaid-linked accounts:
 * normalized merchant key -> the most common category Plaid gave it ('other'
 * left out). Lets an RBC alert email for a merchant also seen on a Plaid card
 * take Plaid's category. Bounded to the newest 5,000 Plaid rows.
 */
export async function loadLearnedCategories(
  db: SpendingDb,
  userId: string,
): Promise<Map<string, string>> {
  const result = await db.query(
    `SELECT COALESCE(merchant_name, description, '') AS merchant, category
       FROM bank_transactions
      WHERE user_id = $1
        AND source = 'plaid'
        AND category_source = 'plaid'
        AND category IS NOT NULL
        AND category <> 'other'
      ORDER BY transaction_date DESC
      LIMIT 5000`,
    [userId],
  );
  const counts = new Map<string, Map<string, number>>();
  for (const row of result.rows as Array<{ merchant: string; category: string }>) {
    const key = normalizeMerchantKey(String(row.merchant ?? ''));
    const category = String(row.category);
    if (!key || !isSpendingCategory(category)) continue;
    const perKey = counts.get(key) ?? new Map<string, number>();
    perKey.set(category, (perKey.get(category) ?? 0) + 1);
    counts.set(key, perKey);
  }
  const learned = new Map<string, string>();
  for (const [key, perKey] of counts) {
    const best = [...perKey.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (best) learned.set(key, best[0]);
  }
  return learned;
}

/** Everything resolveCategory needs for one user besides Plaid's own category. */
export type CategoryContext = {
  overrides: ReadonlyMap<string, string>;
  learned?: ReadonlyMap<string, string>;
  keywordRules?: ReadonlyArray<KeywordRule>;
};

/**
 * Keyword rules from category_keyword_rules: the user's own first, then
 * everyone's (user_id NULL); higher priority first, then oldest. A custom key
 * is only kept on the user's own rows.
 */
export async function loadKeywordRules(db: SpendingDb, userId: string): Promise<KeywordRule[]> {
  const result = await db.query(
    `SELECT keyword, category, user_id IS NULL AS global
       FROM category_keyword_rules
      WHERE user_id = $1 OR user_id IS NULL
      ORDER BY (user_id IS NULL), priority DESC, id
      LIMIT 2000`,
    [userId],
  );
  return (result.rows as Array<{ keyword: string; category: string; global: boolean }>)
    .filter((r) => isRuleKeyword(String(r.keyword)))
    .filter((r) => (r.global ? isSpendingCategory(String(r.category)) : isCategoryKey(String(r.category))))
    .map((r) => ({ keyword: String(r.keyword), category: String(r.category) }));
}

export async function loadCategoryContext(db: SpendingDb, userId: string): Promise<CategoryContext> {
  const overrides = await loadMerchantOverrides(db, userId);
  const learned = await loadLearnedCategories(db, userId);
  const keywordRules = await loadKeywordRules(db, userId);
  return { overrides, learned, keywordRules };
}

export type CustomCategory = { key: string; label: string };

/** A user's own categories, oldest first. */
/** The currency settled for this user's spending totals, or null (primaryCurrency then goes by the accounts). */
export async function loadPinnedCurrency(db: SpendingDb, userId: string): Promise<string | null> {
  const r = await db.query(`SELECT spending_currency FROM users WHERE user_id = $1`, [userId]);
  const value = (r.rows[0] as { spending_currency?: unknown } | undefined)?.spending_currency;
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null;
}

export async function loadCustomCategories(db: SpendingDb, userId: string): Promise<CustomCategory[]> {
  const result = await db.query(
    `SELECT key, label FROM user_categories WHERE user_id = $1 ORDER BY created_at, id`,
    [userId],
  );
  return (result.rows as Array<{ key: string; label: string }>)
    .filter((r) => isCategoryKey(String(r.key)))
    .map((r) => ({ key: String(r.key), label: String(r.label) }));
}

export function toIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** DATE column -> 'YYYY-MM-DD' (pg returns Date objects for DATE by default). */
export function toDateString(value: unknown): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}
