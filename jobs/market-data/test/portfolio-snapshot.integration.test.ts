import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../src/db.js';
import { daysWithoutFx } from '../src/fx.js';
import { shiftDays, todayToronto } from '../src/dates.js';
import { runPortfolioSnapshot } from '../src/snapshot/run.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function dbIdentity(file: string): { host: string; name: string } | null {
  if (!existsSync(file)) {
    return null;
  }
  const text = readFileSync(file, 'utf8');
  const host = text.match(/^DB_HOST=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
  const name = text.match(/^DB_NAME=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
  if (!host || !name) {
    return null;
  }
  return { host, name };
}

function assertThrowaway(url: string): void {
  const parsed = new URL(url);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error('TEST_DATABASE_URL must point at localhost');
  }
  const name = parsed.pathname.replace(/^\//, '');
  for (const file of [
    path.join(backendRoot, '.env'),
    path.join(backendRoot, 'jobs/market-data/.env'),
  ]) {
    const live = dbIdentity(file);
    if (live && live.name === name) {
      throw new Error('TEST_DATABASE_URL matches the application database; refusing to apply schema.sql');
    }
  }
}

function applyEnv(url: string): void {
  const parsed = new URL(url);
  process.env.DB_HOST = parsed.hostname;
  process.env.DB_PORT = parsed.port || '5432';
  process.env.DB_NAME = parsed.pathname.replace(/^\//, '');
  process.env.DB_USER = decodeURIComponent(parsed.username);
  process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
  process.env.DB_SSL = 'false';
  delete process.env.TIINGO_API_KEY;
  delete process.env.ALPHA_VANTAGE_API_KEY;
  delete process.env.DB_APPLICATION_NAME;
}

async function execFile(client: pg.Client, relativePath: string): Promise<void> {
  const sql = readFileSync(path.join(backendRoot, relativePath), 'utf8');
  await client.query(sql);
}

describeDb('portfolio-snapshot integration', () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  const today = todayToronto();

  beforeAll(async () => {
    if (!databaseUrl) {
      return;
    }
    assertThrowaway(databaseUrl);
    applyEnv(databaseUrl);
    await client.connect();
    await client.query(`
      DROP VIEW IF EXISTS latest_security_prices CASCADE;
      DROP TABLE IF EXISTS portfolio_snapshots CASCADE;
      DROP TABLE IF EXISTS holding_snapshots CASCADE;
      DROP TABLE IF EXISTS job_runs CASCADE;
      DROP TABLE IF EXISTS security_prices CASCADE;
      DROP TABLE IF EXISTS fx_rates CASCADE;
      DROP TABLE IF EXISTS securities CASCADE;
    `);
    await execFile(client, 'src/database/schema.sql');
    await execFile(client, 'src/database/migrations/market_data_migration.sql');
    await execFile(client, 'src/database/migrations/035_account_reported_totals.sql');
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    await client.query(`
      TRUNCATE TABLE
        portfolio_snapshots,
        holding_snapshots,
        job_runs,
        security_prices,
        holdings,
        securities,
        users
      RESTART IDENTITY CASCADE
    `);
    await seed(client, today);
  });

  it("keeps a holding's own newer price over a close that stopped updating", async () => {
    // OLD's close is 10 days old. Its source priced it 2 days ago at 55.
    await client.query(
      `UPDATE holdings SET current_price = 55, current_value = 220, price_as_of = $1::date WHERE symbol = 'OLD'`,
      [shiftDays(today, -2)],
    );
    // AAPL's source price is older than today's close: the close wins.
    await client.query(`UPDATE holdings SET price_as_of = $1::date WHERE symbol = 'AAPL'`, [shiftDays(today, -2)]);
    await runPortfolioSnapshot({ force: false, dryRun: false });

    const rows = await client.query<{ symbol: string; current_price: string; price_as_of: string }>(
      `SELECT symbol, current_price::text, price_as_of::text FROM holdings WHERE symbol IN ('OLD', 'AAPL') ORDER BY symbol`,
    );
    expect(rows.rows).toEqual([
      { symbol: 'AAPL', current_price: '110.00', price_as_of: today },
      { symbol: 'OLD', current_price: '55.00', price_as_of: shiftDays(today, -2) },
    ]);
    const snap = await client.query<{ price: string; price_date: string }>(
      `SELECT price::text, price_date::text FROM holding_snapshots WHERE symbol = 'OLD'`,
    );
    expect(snap.rows[0]).toEqual({ price: '55.000000', price_date: shiftDays(today, -2) });
  });

  it('refreshes priced holdings and writes native-currency snapshots', async () => {
    const code = await runPortfolioSnapshot({ force: false, dryRun: false });
    expect(code).toBe(0);

    const holdings = await client.query<{
      symbol: string;
      current_price: string;
      current_value: string;
      pnl: string;
      day_change: string;
      day_change_percent: string;
    }>(`
      SELECT symbol, current_price::text, current_value::text, pnl::text,
             day_change::text, day_change_percent::text
      FROM holdings
      ORDER BY symbol
    `);
    const bySymbol = new Map(holdings.rows.map((row) => [row.symbol, row]));
    expect(bySymbol.get('AAPL')).toMatchObject({
      current_price: '110.00',
      current_value: '1100.00',
      pnl: '100.00',
      day_change: '100.00',
      day_change_percent: '10.0000',
    });
    expect(bySymbol.get('SHOP')).toMatchObject({
      current_price: '20.00',
      current_value: '100.00',
      pnl: '-400.00',
      day_change: '20.00',
      day_change_percent: '25.0000',
    });
    expect(bySymbol.get('INFY')).toMatchObject({
      current_price: '300.00',
      current_value: '600.00',
      pnl: '400.00',
      day_change: '100.00',
      day_change_percent: '20.0000',
    });
    expect(bySymbol.get('OLD')).toMatchObject({
      current_price: '40.00',
      current_value: '160.00',
      pnl: '80.00',
      day_change: '0.00',
      day_change_percent: '0.0000',
    });
    expect(bySymbol.get('MIS')).toMatchObject({ current_price: '9.50', current_value: '1.00' });
    expect(bySymbol.get('NFLX180201C00355000')).toMatchObject({ current_price: '2.00', current_value: '1.00' });
    expect(bySymbol.get('XYZ')).toMatchObject({ current_price: '4.00', current_value: '1.00' });
    expect(bySymbol.get('NOPRICE')).toMatchObject({ current_price: '7.00', current_value: '1.00' });

    const holdingSnaps = await client.query<{ symbol: string; price: string | null; price_date: string | null }>(
      `SELECT symbol, price::text, price_date::text FROM holding_snapshots WHERE snapshot_date = $1 ORDER BY symbol`,
      [today],
    );
    expect(holdingSnaps.rows).toHaveLength(8);
    const snaps = new Map(holdingSnaps.rows.map((row) => [row.symbol, row]));
    expect(snaps.get('AAPL')).toMatchObject({ price: '110.000000', price_date: today });
    expect(snaps.get('INFY')?.price_date).toBe(shiftDays(today, -3));
    expect(snaps.get('OLD')?.price_date).toBe(shiftDays(today, -10));
    expect(snaps.get('XYZ')).toMatchObject({ price: '4.000000', price_date: null });
    expect(snaps.get('NOPRICE')).toMatchObject({ price: '7.000000', price_date: null });
    expect(snaps.get('MIS')).toMatchObject({ price: '9.500000', price_date: null });
    expect(snaps.get('NFLX180201C00355000')).toMatchObject({ price: '2.000000', price_date: null });

    const portfolios = await client.query<{
      currency: string;
      market_value: string;
      cost_basis: string;
      holdings_count: number;
      unpriced_count: number;
    }>(
      `SELECT currency, market_value::text, cost_basis::text, holdings_count, unpriced_count
       FROM portfolio_snapshots WHERE snapshot_date = $1 ORDER BY currency`,
      [today],
    );
    expect(portfolios.rows).toEqual([
      { currency: 'CAD', market_value: '160.5000', cost_basis: '562.0000', holdings_count: 3, unpriced_count: 2 },
      { currency: 'INR', market_value: '600.0000', cost_basis: '200.0000', holdings_count: 1, unpriced_count: 0 },
      { currency: 'USD', market_value: '1304.0000', cost_basis: '1124.0000', holdings_count: 4, unpriced_count: 2 },
    ]);

    const run = await client.query<{ status: string; error: string | null; stats: { byStatus: Record<string, number> } }>(
      `SELECT status, error, stats FROM job_runs WHERE job_name = 'portfolio_snapshot' ORDER BY id DESC LIMIT 1`,
    );
    expect(run.rows[0]?.status).toBe('partial');
    expect(run.rows[0]?.error).toBeNull();
    expect(run.rows[0]?.stats.byStatus).toEqual({
      priced: 3,
      stale: 1,
      unsupported: 1,
      no_security: 1,
      no_price: 1,
      currency_mismatch: 1,
    });
  });

  it('replaces the same day and drops a deleted holding', async () => {
    expect(await runPortfolioSnapshot({ force: false, dryRun: false })).toBe(0);
    const first = await snapshotRows(client, today);
    expect(await runPortfolioSnapshot({ force: false, dryRun: false })).toBe(0);
    const second = await snapshotRows(client, today);
    expect(second.holdings.map(withoutCreated)).toEqual(first.holdings.map(withoutCreated));
    expect(second.portfolios.map(withoutCreated)).toEqual(first.portfolios.map(withoutCreated));
    expect(second.holdings).toHaveLength(first.holdings.length);

    await client.query(`DELETE FROM holdings WHERE symbol = 'XYZ'`);
    expect(await runPortfolioSnapshot({ force: false, dryRun: false })).toBe(0);
    const third = await snapshotRows(client, today);
    expect(third.holdings.map((row) => row.symbol)).not.toContain('XYZ');
    expect(third.holdings).toHaveLength(7);
    const cad = third.portfolios.find((row) => row.currency === 'CAD');
    expect(cad).toMatchObject({ holdings_count: 2, unpriced_count: 1, market_value: '128.5000' });
  });

  it('leaves the database unchanged on dry-run', async () => {
    expect(await runPortfolioSnapshot({ force: false, dryRun: false })).toBe(0);
    const before = await fingerprint(client);
    expect(await runPortfolioSnapshot({ force: false, dryRun: true })).toBe(0);
    expect(await fingerprint(client)).toEqual(before);
  });

  it('fails the gate without today sync and skips it when forced', async () => {
    await client.query(`DELETE FROM job_runs WHERE job_name = 'market_data_sync'`);
    const before = await fingerprint(client);
    expect(await runPortfolioSnapshot({ force: false, dryRun: false })).toBe(1);
    const failed = await client.query<{ status: string; error: string | null }>(
      `SELECT status, error FROM job_runs WHERE job_name = 'portfolio_snapshot'`,
    );
    expect(failed.rows).toEqual([{ status: 'failed', error: 'market data sync has not succeeded today' }]);
    const holdings = await client.query(`SELECT current_price::text FROM holdings WHERE symbol = 'AAPL'`);
    expect(holdings.rows[0]).toEqual({ current_price: '1.00' });
    const snaps = await client.query(`SELECT count(*)::int AS n FROM holding_snapshots`);
    expect(snaps.rows[0]).toEqual({ n: 0 });

    expect(await runPortfolioSnapshot({ force: true, dryRun: false })).toBe(0);
    const forced = await client.query<{ status: string }>(
      `SELECT status FROM job_runs WHERE job_name = 'portfolio_snapshot' ORDER BY id DESC LIMIT 1`,
    );
    expect(forced.rows[0]?.status).toBe('partial');
    const written = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM holding_snapshots`);
    expect(written.rows[0]?.n).toBe(8);
    expect(before.holdingSnapshots).toBe(0);
  });

  it('finds the days of imported transactions that have no usable rate', async () => {
    await execFile(client, 'src/database/migrations/007_card_spending.sql');
    const at = async (day: string) => {
      await client.query(`INSERT INTO users (user_id, email) VALUES ('fx-user', 'fx@example.invalid') ON CONFLICT DO NOTHING`);
      await client.query(
        `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, currency, source) VALUES ('fx-acc', 'fx-user', 'Example Bank', 'savings', 'INR', 'statement') ON CONFLICT DO NOTHING`,
      );
      await client.query(
        `INSERT INTO bank_transactions (id, user_id, bank_account_id, transaction_date, amount, transaction_type, description, category, spend_kind)
         VALUES ($1::text, 'fx-user', 'fx-acc', $2, 10, 'debit', 'SAMPLE', 'other', 'purchase')`,
        [`fx-${day}`, day],
      );
    };
    const rate = (day: string, quote: string) =>
      client.query(`INSERT INTO fx_rates (base, quote, rate_date, rate, source) VALUES ('USD', $2, $1, 80, 'fx-test') ON CONFLICT DO NOTHING`, [day, quote]);
    const pool = createPool({ ...process.env, DB_PORT: Number(process.env.DB_PORT), DB_SSL: false } as never);
    try {
      expect(await daysWithoutFx(pool, ['INR'], '2024-06-30')).toBeNull();
      await at('2024-01-10');
      await at('2024-02-10');
      await at('2024-03-10');
      await rate('2024-01-05', 'INR');
      expect(await daysWithoutFx(pool, ['INR'], '2024-06-30')).toEqual({ from: '2024-02-10', to: '2024-03-10' });
      await rate('2024-02-09', 'INR');
      // One currency is enough to need the day, and a rate 6 days old is too old.
      await rate('2024-03-04', 'INR');
      expect(await daysWithoutFx(pool, ['INR'], '2024-06-30')).toEqual({ from: '2024-03-10', to: '2024-03-10' });
      await rate('2024-03-10', 'INR');
      expect(await daysWithoutFx(pool, ['INR'], '2024-06-30')).toBeNull();
      expect(await daysWithoutFx(pool, ['CAD', 'INR'], '2024-06-30')).toEqual({ from: '2024-01-10', to: '2024-03-10' });
    } finally {
      await pool.end();
      await client.query(`DELETE FROM fx_rates WHERE source = 'fx-test'`);
    }
  });

  it('succeeds when every holding is priced or unsupported', async () => {
    await client.query(`DELETE FROM holdings WHERE symbol IN ('OLD', 'MIS', 'XYZ', 'NOPRICE')`);
    expect(await runPortfolioSnapshot({ force: false, dryRun: false })).toBe(0);
    const run = await client.query<{ status: string }>(
      `SELECT status FROM job_runs WHERE job_name = 'portfolio_snapshot' ORDER BY id DESC LIMIT 1`,
    );
    expect(run.rows[0]?.status).toBe('succeeded');
  });
});

interface SeedHolding {
  symbol: string;
  currency: string;
  shares: number;
  currentPrice: number;
  invested: number;
  security: string | null;
}

async function seed(client: pg.Client, today: string): Promise<void> {
  await client.query(
    `INSERT INTO users (user_id, email) VALUES ('user-snapshot', 'snapshot@example.com')`,
  );
  const securities: { symbol: string; market: string; currency: string; active: boolean }[] = [
    { symbol: 'AAPL', market: 'US', currency: 'USD', active: true },
    { symbol: 'SHOP', market: 'CA', currency: 'CAD', active: true },
    { symbol: 'INFY', market: 'IN', currency: 'INR', active: true },
    { symbol: 'OLD', market: 'US', currency: 'USD', active: true },
    { symbol: 'MIS', market: 'US', currency: 'USD', active: true },
    { symbol: 'NFLX180201C00355000', market: 'US', currency: 'USD', active: false },
    { symbol: 'NOPRICE', market: 'US', currency: 'USD', active: true },
  ];
  const ids = new Map<string, number>();
  for (const security of securities) {
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO securities (market, symbol, currency, is_active)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [security.market, security.symbol, security.currency, security.active],
    );
    const id = inserted.rows[0]?.id;
    if (id == null) {
      throw new Error(`failed to insert ${security.symbol}`);
    }
    ids.set(security.symbol, id);
  }

  const prices: { symbol: string; date: string; close: number; prev: number }[] = [
    { symbol: 'AAPL', date: shiftDays(today, -1), close: 100, prev: 90 },
    { symbol: 'AAPL', date: today, close: 110, prev: 100 },
    { symbol: 'SHOP', date: shiftDays(today, -1), close: 16, prev: 15 },
    { symbol: 'SHOP', date: today, close: 20, prev: 16 },
    { symbol: 'INFY', date: shiftDays(today, -3), close: 300, prev: 250 },
    { symbol: 'OLD', date: shiftDays(today, -10), close: 40, prev: 30 },
    { symbol: 'MIS', date: today, close: 15, prev: 14 },
    { symbol: 'NFLX180201C00355000', date: today, close: 3, prev: 2 },
  ];
  for (const price of prices) {
    await client.query(
      `INSERT INTO security_prices (security_id, price_date, close, prev_close, source)
       VALUES ($1, $2, $3, $4, 'tiingo')`,
      [ids.get(price.symbol), price.date, price.close, price.prev],
    );
  }

  const holdings: SeedHolding[] = [
    { symbol: 'AAPL', currency: 'USD', shares: 10, currentPrice: 1, invested: 1000, security: 'AAPL' },
    { symbol: 'SHOP', currency: 'CAD', shares: 5, currentPrice: 1, invested: 500, security: 'SHOP' },
    { symbol: 'INFY', currency: 'INR', shares: 2, currentPrice: 1, invested: 200, security: 'INFY' },
    { symbol: 'OLD', currency: 'USD', shares: 4, currentPrice: 1, invested: 80, security: 'OLD' },
    { symbol: 'MIS', currency: 'CAD', shares: 3, currentPrice: 9.5, invested: 30, security: 'MIS' },
    { symbol: 'NFLX180201C00355000', currency: 'USD', shares: 1, currentPrice: 2, invested: 2, security: 'NFLX180201C00355000' },
    { symbol: 'XYZ', currency: 'CAD', shares: 8, currentPrice: 4, invested: 32, security: null },
    { symbol: 'NOPRICE', currency: 'USD', shares: 6, currentPrice: 7, invested: 42, security: 'NOPRICE' },
  ];
  for (const holding of holdings) {
    await client.query(
      `INSERT INTO holdings (
         user_id, symbol, shares, average_price, current_price, currency,
         total_invested, current_value, security_id, broker_source
       ) VALUES ('user-snapshot', $1, $2, $3, $3, $4, $5, 1, $6, 'manual')`,
      [
        holding.symbol,
        holding.shares,
        holding.currentPrice,
        holding.currency,
        holding.invested,
        holding.security ? ids.get(holding.security) : null,
      ],
    );
  }

  await client.query(
    `INSERT INTO job_runs (job_name, run_date, status, finished_at)
     VALUES ('market_data_sync', $1, 'succeeded', now())`,
    [today],
  );
}

interface SnapRow {
  symbol?: string;
  currency?: string;
  created_at: string;
  [key: string]: unknown;
}

async function snapshotRows(client: pg.Client, today: string): Promise<{ holdings: SnapRow[]; portfolios: SnapRow[] }> {
  const holdings = await client.query<SnapRow>(
    `SELECT symbol, price::text, price_date::text, market_value::text, cost_basis::text, shares::text, created_at::text
     FROM holding_snapshots WHERE snapshot_date = $1 ORDER BY symbol`,
    [today],
  );
  const portfolios = await client.query<SnapRow>(
    `SELECT currency, market_value::text, cost_basis::text, holdings_count, unpriced_count, created_at::text
     FROM portfolio_snapshots WHERE snapshot_date = $1 ORDER BY currency`,
    [today],
  );
  return { holdings: holdings.rows, portfolios: portfolios.rows };
}

function withoutCreated(row: SnapRow): Omit<SnapRow, 'created_at'> {
  const { created_at: _created, ...rest } = row;
  return rest;
}

async function fingerprint(client: pg.Client): Promise<{
  holdings: unknown[];
  holdingSnapshots: number;
  portfolioSnapshots: number;
  jobRuns: unknown[];
}> {
  const holdings = await client.query(
    `SELECT symbol, current_price::text, current_value::text, pnl::text, day_change::text, day_change_percent::text
     FROM holdings ORDER BY symbol`,
  );
  const holdingSnapshots = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM holding_snapshots`);
  const portfolioSnapshots = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM portfolio_snapshots`);
  const jobRuns = await client.query(
    `SELECT job_name, status, error, stats::text FROM job_runs ORDER BY id`,
  );
  return {
    holdings: holdings.rows,
    holdingSnapshots: holdingSnapshots.rows[0]?.n ?? 0,
    portfolioSnapshots: portfolioSnapshots.rows[0]?.n ?? 0,
    jobRuns: jobRuns.rows,
  };
}
