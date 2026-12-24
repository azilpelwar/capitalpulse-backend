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
