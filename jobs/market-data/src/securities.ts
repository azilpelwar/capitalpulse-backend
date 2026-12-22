import type { DbPool, Queryable } from './db.js';
import { log } from './logger.js';
import type { SectorClassificationUpdate } from './sectors/types.js';
import { isUnsupportedInstrument, mapHolding } from './symbols.js';
import type { JobStats, Market, PricedSecurity } from './types.js';

export const BENCHMARKS: Array<{
  market: Market;
  symbol: string;
  exchange: string;
  currency: string;
  name: string;
}> = [
  { market: 'US', symbol: 'SPY', exchange: 'NYSE', currency: 'USD', name: 'SPDR S&P 500 ETF' },
  { market: 'CA', symbol: 'XIU', exchange: 'TSX', currency: 'CAD', name: 'iShares Core S&P/TSX 60' },
  { market: 'IN', symbol: 'NIFTYBEES', exchange: 'NSE', currency: 'INR', name: 'Nippon India ETF Nifty BeES' },
];

/** Transactions this recent keep their (possibly sold) security priced. */
const TRANSACTION_PRICE_DAYS = 400;

interface TransactionSymbolRow {
  symbol: string;
  currency: string;
  isin: string | null;
  security_name: string | null;
}

/** investment_transactions arrives with backend migration 010; the job must run before and after it. */
async function hasTransactionsTable(pool: DbPool): Promise<boolean> {
  const result = await pool.query<{ t: string | null }>(
    "SELECT to_regclass('public.investment_transactions')::text AS t",
  );
  return result.rows[0]?.t != null;
}

/** Symbols of recent Plaid trades not linked to a security yet. */
async function unmappedTransactionSymbols(pool: DbPool): Promise<TransactionSymbolRow[]> {
  if (!(await hasTransactionsTable(pool))) {
    return [];
  }
  const result = await pool.query<TransactionSymbolRow>(
    `SELECT DISTINCT ON (symbol, currency) symbol, currency, isin, security_name
     FROM investment_transactions
     WHERE security_id IS NULL AND symbol IS NOT NULL AND currency IS NOT NULL
       AND quantity <> 0 AND trade_date >= current_date - ${TRANSACTION_PRICE_DAYS}
     ORDER BY symbol, currency, trade_date DESC`,
  );
  return result.rows;
}

interface HoldingRow {
  id: number;
  symbol: string;
  currency: string;
  exchange: string | null;
  company_name: string | null;
  isin: string | null;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err != null && 'code' in err && err.code === '23505';
}

async function insertSecurity(
  pool: DbPool,
  row: {
    market: Market;
    symbol: string;
    exchange: string | null;
    isin: string | null;
    currency: string;
    name: string | null;
  },
  dryRun: boolean,
  nextDryId: () => number,
): Promise<{ id: number; inserted: boolean }> {
  if (dryRun) {
    const existing = await pool.query<{ id: number }>(
      'SELECT id FROM securities WHERE market = $1 AND symbol = $2',
      [row.market, row.symbol],
    );
    if (existing.rows[0]) {
      return { id: existing.rows[0].id, inserted: false };
    }
    return { id: nextDryId(), inserted: true };
  }

  const write = async (isin: string | null) =>
    pool.query<{ id: number; inserted: boolean }>(
      `INSERT INTO securities (market, symbol, exchange, isin, currency, name)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (market, symbol) DO UPDATE SET
         exchange = COALESCE(securities.exchange, EXCLUDED.exchange),
         name = COALESCE(securities.name, EXCLUDED.name),
         updated_at = now()
       RETURNING id, (xmax = 0) AS inserted`,
      [row.market, row.symbol, row.exchange, isin, row.currency, row.name],
    );

  try {
    const result = await write(row.isin);
    const saved = result.rows[0];
    if (!saved) {
      throw new Error(`securities upsert returned no row for ${row.market}:${row.symbol}`);
    }
    if (row.isin && saved.inserted === false) {
      const filled = await pool.query(
        `UPDATE securities
         SET isin = $1, updated_at = now()
         WHERE id = $2
           AND isin IS NULL
           AND NOT EXISTS (SELECT 1 FROM securities other WHERE other.isin = $1 AND other.id <> $2)`,
        [row.isin, saved.id],
      );
      if ((filled.rowCount ?? 0) === 0) {
        const current = await pool.query<{ isin: string | null }>(
          'SELECT isin FROM securities WHERE id = $1',
          [saved.id],
        );
        if (current.rows[0]?.isin == null) {
          log('warn', {
            event: 'isin_conflict',
            market: row.market,
            symbol: row.symbol,
            message: 'kept existing isin because uq_securities_isin would be violated',
          });
        }
      }
    }
    return { id: saved.id, inserted: saved.inserted };
  } catch (err) {
    if (!isUniqueViolation(err) || !row.isin) {
      throw err;
    }
    log('warn', {
      event: 'isin_conflict',
      market: row.market,
      symbol: row.symbol,
      message: 'insert retried without isin',
    });
    const result = await write(null);
    const saved = result.rows[0];
    if (!saved) {
      throw err;
    }
    return { id: saved.id, inserted: saved.inserted };
  }
}

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/**
 * A statement import that knows only the ISIN stores it as the symbol (India
 * CAS). When a security with that ISIN is already listed under its ticker in
 * the same market, use that one, so the holding shares its sector, price and
 * logo instead of getting a second row that has no ISIN (uq_securities_isin)
 * and can never be classified.
 */
async function useListedSymbol<T extends { market: Market; symbol: string; exchange: string | null; isin: string | null }>(
  pool: DbPool,
  mapped: T,
): Promise<T> {
  if (!ISIN.test(mapped.symbol)) {
    return mapped;
  }
  const isin = mapped.isin ?? mapped.symbol;
  const listed = await pool.query<{ symbol: string; exchange: string | null }>(
    `SELECT symbol, exchange FROM securities
     WHERE isin = $1 AND market = $2 AND symbol <> $3
     ORDER BY id LIMIT 1`,
    [isin, mapped.market, mapped.symbol],
  );
  const hit = listed.rows[0];
  if (!hit) {
    return mapped;
  }
  return { ...mapped, symbol: hit.symbol, exchange: hit.exchange ?? mapped.exchange, isin };
}

export async function syncSecurities(
  pool: DbPool,
  stats: JobStats,
  dryRun: boolean,
): Promise<PricedSecurity[]> {
  for (const benchmark of BENCHMARKS) {
    await insertSecurity(pool, { ...benchmark, isin: null }, dryRun, () => 0);
  }

  const holdings = await pool.query<HoldingRow>(
    `SELECT id, symbol, currency, exchange, company_name, isin
     FROM holdings
     WHERE shares > 0`,
  );

  const seen = new Set<string>();
  const planned = new Map<string, PricedSecurity>();
  let dryId = -1;
  const nextDryId = (): number => {
    const id = dryId;
    dryId -= 1;
    return id;
  };
  /** Find or create the security for one symbol; 0 when it cannot be priced. */
  const resolve = async (
    row: { symbol: string; currency: string; exchange: string | null; isin: string | null; name: string | null },
    logContext: Record<string, unknown>,
  ): Promise<number> => {
    const holdingMap = mapHolding({
      symbol: row.symbol,
      currency: row.currency,
      exchange: row.exchange,
      isin: row.isin,
    });
    if (holdingMap.skip) {
      log(holdingMap.cash ? 'info' : 'warn', { event: 'holding_skipped', ...logContext, message: holdingMap.reason });
      return 0;
    }
    const mapped = await useListedSymbol(pool, holdingMap);
    const key = `${mapped.market}:${mapped.symbol}`;
    let securityId: number;
    if (!seen.has(key)) {
      const saved = await insertSecurity(
        pool,
        {
          market: mapped.market,
          symbol: mapped.symbol,
          exchange: mapped.exchange,
          isin: mapped.isin,
          currency: mapped.currency,
          name: row.name,
        },
        dryRun,
        nextDryId,
      );
      securityId = saved.id;
      if (saved.inserted) {
        stats.newSecurities += 1;
      }
      if (isUnsupportedInstrument(mapped.market, mapped.symbol)) {
        stats.skippedUnsupported += 1;
        if (!dryRun && securityId > 0) {
          await pool.query(
            `UPDATE securities
             SET is_active = false, last_price_error = 'unsupported instrument', updated_at = now()
             WHERE id = $1`,
            [securityId],
          );
        }
      }
      let firstPriceDate: string | null = null;
      let symbolOverrides: Record<string, string> = {};
      if (securityId > 0) {
        const current = await pool.query<{
          symbol_overrides: Record<string, string> | null;
          first_price_date: string | null;
        }>(
          'SELECT symbol_overrides, first_price_date::text FROM securities WHERE id = $1',
          [securityId],
        );
        firstPriceDate = current.rows[0]?.first_price_date ?? null;
        symbolOverrides = current.rows[0]?.symbol_overrides ?? {};
      }
      planned.set(key, {
        id: securityId,
        market: mapped.market,
        symbol: mapped.symbol,
        exchange: mapped.exchange,
        isin: mapped.isin,
        currency: mapped.currency,
        symbolOverrides,
        firstPriceDate,
      });
      seen.add(key);
    } else if (!dryRun) {
      const existing = await pool.query<{ id: number }>(
        'SELECT id FROM securities WHERE market = $1 AND symbol = $2',
        [mapped.market, mapped.symbol],
      );
      securityId = existing.rows[0]?.id ?? 0;
    } else {
      securityId = 0;
    }
    return securityId;
  };

  for (const holding of holdings.rows) {
    const securityId = await resolve(
      {
        symbol: holding.symbol,
        currency: holding.currency,
        exchange: holding.exchange,
        isin: holding.isin,
        name: holding.company_name,
      },
      { holdingId: holding.id },
    );
    if (!dryRun && securityId > 0) {
      await pool.query('UPDATE holdings SET security_id = $1 WHERE id = $2', [
        securityId,
        holding.id,
      ]);
    }
  }

  // Positions sold since: net worth history needs their past prices too.
  for (const tx of await unmappedTransactionSymbols(pool)) {
    const securityId = await resolve(
      { symbol: tx.symbol, currency: tx.currency, exchange: null, isin: tx.isin, name: tx.security_name },
      { transactionSymbol: tx.symbol },
    );
    if (!dryRun && securityId > 0) {
      await pool.query(
        `UPDATE investment_transactions SET security_id = $1, updated_at = now()
         WHERE security_id IS NULL AND symbol = $2 AND currency = $3`,
        [securityId, tx.symbol, tx.currency],
      );
    }
  }

  const txTable = (await hasTransactionsTable(pool)) ? 'true' : 'false';
  const active = await pool.query<{
    id: number;
    market: Market;
    symbol: string;
    exchange: string | null;
    isin: string | null;
    currency: string;
    symbol_overrides: Record<string, string> | null;
    first_price_date: string | null;
  }>(
    `SELECT s.id, s.market, s.symbol, s.exchange, s.isin, s.currency, s.symbol_overrides, s.first_price_date::text
     FROM securities s
     WHERE s.is_active
       AND (
         EXISTS (
           SELECT 1 FROM holdings h WHERE h.security_id = s.id AND h.shares > 0
         )
         OR (${txTable} AND EXISTS (
           SELECT 1 FROM investment_transactions t
           WHERE t.security_id = s.id AND t.trade_date >= current_date - ${TRANSACTION_PRICE_DAYS}
         ))
         OR (s.market, s.symbol) IN (('US', 'SPY'), ('CA', 'XIU'), ('IN', 'NIFTYBEES'))
       )`,
  );

  if (dryRun) {
    const rows = [...planned.values()].filter((security) => !isUnsupportedInstrument(security.market, security.symbol));
    stats.securitiesTotal = rows.length;
    return rows;
  }

  stats.securitiesTotal = active.rowCount ?? active.rows.length;
  return active.rows.map((row) => ({
    id: row.id,
    market: row.market,
    symbol: row.symbol,
    exchange: row.exchange,
    isin: row.isin,
    currency: row.currency,
    symbolOverrides: row.symbol_overrides ?? {},
    firstPriceDate: row.first_price_date,
  }));
}

/**
 * Upsert sector classification columns for one security.
 * Never writes sector_override or asset_type_override (manual; never overwritten).
 * Returns false in dry-run (no write) or when the row is missing.
 */
export async function applySectorClassification(
  db: Queryable,
  update: SectorClassificationUpdate,
  dryRun: boolean,
): Promise<boolean> {
  if (dryRun) {
    const existing = await db.query<{ id: number }>(
      'SELECT id FROM securities WHERE id = $1',
      [update.securityId],
    );
    return existing.rows.length > 0;
  }

  // sector_override and asset_type_override are intentionally absent from SET.
  // Rule 1 (override set): only stamp classification metadata; leave asset_type/sector alone.
  const result = update.skipAssetTypeWrite
    ? await db.query(
        `UPDATE securities
         SET classification_source = $1,
             name = CASE WHEN name_source = 'manual' THEN name ELSE COALESCE($3::text, name) END,
             name_source = CASE WHEN name_source = 'manual' OR $3::text IS NULL THEN name_source ELSE 'nse_list' END,
             classified_at = now(),
             updated_at = now()
         WHERE id = $2`,
        [update.classificationSource, update.securityId, update.officialName ?? null],
      )
    : await db.query(
        `UPDATE securities
         SET asset_type = $1,
             sector = $2,
             industry = $3,
             country = COALESCE($4, country),
             classification_source = $5,
             name = CASE WHEN name_source = 'manual' THEN name ELSE COALESCE($7::text, name) END,
             name_source = CASE WHEN name_source = 'manual' OR $7::text IS NULL THEN name_source ELSE 'nse_list' END,
             classified_at = now(),
             updated_at = now()
         WHERE id = $6`,
        [
          update.assetType,
          update.sector,
          update.industry,
          update.country,
          update.classificationSource,
          update.securityId,
          update.officialName ?? null,
        ],
      );
  return (result.rowCount ?? 0) > 0;
}
