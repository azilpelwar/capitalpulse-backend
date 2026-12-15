/**
 * Minimal DB surface for the spending module, so sync and summary code can be
 * driven by a pg Pool, a pg PoolClient, or a test client.
 */
import { randomUUID } from 'node:crypto';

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
