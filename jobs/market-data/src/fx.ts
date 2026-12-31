import type { DbPool } from './db.js';
import type { FxObservation } from './types.js';

export async function upsertFx(pool: DbPool, rows: FxObservation[], dryRun: boolean): Promise<number> {
  const usable = rows.filter((row) => row.rate > 0);
  if (dryRun || usable.length === 0) {
    return usable.length;
  }
  let written = 0;
  for (let offset = 0; offset < usable.length; offset += 500) {
    const batch = usable.slice(offset, offset + 500);
    const values: unknown[] = [];
    const tuples = batch.map((row, index) => {
      const base = index * 5;
      values.push(row.base, row.quote, row.rateDate, row.rate, 'frankfurter');
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
    });
    const result = await pool.query(
      `INSERT INTO fx_rates (base, quote, rate_date, rate, source)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (base, quote, rate_date) DO UPDATE SET
         rate = EXCLUDED.rate,
         source = EXCLUDED.source,
         fetched_at = now()`,
      values,
    );
    written += result.rowCount ?? 0;
  }
  return written;
}

/** Every currency a holding or a cash account is kept in. */
export async function heldCurrencies(pool: DbPool): Promise<string[]> {
  const result = await pool.query<{ currency: string }>(
    `SELECT DISTINCT upper(btrim(currency)) AS currency FROM holdings WHERE shares > 0 AND currency IS NOT NULL
     UNION
     SELECT DISTINCT upper(btrim(currency)) FROM bank_accounts WHERE is_active AND currency IS NOT NULL`,
  );
  return result.rows.map((row) => row.currency);
}

/**
 * First and last day of a bank transaction that has no usable rate, or null.
 * Statements can reach further back than the nightly window, so the sync fills
 * these days without anyone running a backfill. A rate up to 5 days old is
 * usable, the same rule the app converts with (src/agent/tools/shared/fx.ts).
 */
export async function daysWithoutFx(pool: DbPool, quotes: readonly string[], today: string): Promise<{ from: string; to: string } | null> {
  const result = await pool.query<{ first: string | null; last: string | null }>(
    `SELECT min(d.day)::text AS first, max(d.day)::text AS last
       FROM (SELECT DISTINCT transaction_date AS day FROM bank_transactions
              WHERE spend_kind IS NOT NULL AND transaction_date BETWEEN DATE '1999-01-10' AND $2::date) d
      CROSS JOIN unnest($1::text[]) AS q(quote)
      WHERE NOT EXISTS (SELECT 1 FROM fx_rates r
                         WHERE r.base = 'USD' AND r.quote = q.quote
                           AND r.rate_date BETWEEN d.day - 5 AND d.day)`,
    [quotes, today],
  );
  const row = result.rows[0];
  return row?.first && row.last ? { from: row.first, to: row.last } : null;
}
