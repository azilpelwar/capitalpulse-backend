# Market data job

Nightly sync and historical backfill for securities, prices, and FX rates.

`sync` and `backfill` write only these tables and columns:

- `securities`
- `security_prices`
- `fx_rates`
- `job_runs`
- `holdings.security_id`
- `investment_transactions.security_id` (backend migration 009; skipped while the table does not exist)

`sync` also prices securities that only appear in Plaid investment transactions from the last 400 days (positions sold since), so net worth history can value them.

`portfolio-snapshot` writes only:

- `holdings.current_price`, `holdings.current_value`, `holdings.pnl`, `holdings.day_change`, `holdings.day_change_percent`, `holdings.updated_at`
- `holding_snapshots`
- `portfolio_snapshots`
- `job_runs`

## Environment

Every setting is read from the environment. Do not put secrets in the image or in this repo.

| Variable | Required |
| --- | --- |
| `DB_HOST` | yes |
| `DB_PORT` | yes |
| `DB_NAME` | yes |
| `DB_USER` | yes |
| `DB_PASSWORD` | yes |
| `DB_SSL` | yes |
| `TIINGO_API_KEY` | `sync` and `backfill` only |
| `ALPHA_VANTAGE_API_KEY` | `sync` and `backfill` only |
| `LOG_LEVEL` | no |
| `DRY_RUN` | no |
| `DB_APPLICATION_NAME` | no, default `capitalpulse-market-data` |

The job connects as the same database user as the app. `DB_APPLICATION_NAME` is sent as the Postgres `application_name`. `portfolio-snapshot` always sets `application_name` to `capitalpulse-portfolio-snapshot`.

## Local Postgres

Apply these files, in order, to a local database. Paths are from the backend repository root:

1. `src/database/schema.sql`
2. `src/database/migrations/market_data_migration.sql`

Never apply `schema.sql` to a live database. It drops tables.

## Commands

From `jobs/market-data`, after `npm run build`:

```bash
node dist/index.js sync
```

```bash
node dist/index.js backfill --days 365 [--market IN|US|CA] [--symbols INFY,AAPL] [--fx-only] [--prices-only]
```

Both price commands accept `--dry-run`. That fetches and parses, and writes nothing.

```bash
node dist/index.js portfolio-snapshot [--force] [--dry-run]
```

`portfolio-snapshot` refreshes holding prices from the latest closes and writes `holding_snapshots` and `portfolio_snapshots` for today in `America/Toronto`. It refuses to run unless today's `market_data_sync` row succeeded or finished partial, unless `--force` is set. `--dry-run` runs the writes in a transaction and rolls them back.

Exit codes:

- `0` — succeeded, partial, or the advisory lock was already held
- `1` — failed

## Docker

From `jobs/market-data`:

```bash
docker buildx build --platform linux/arm64 -t capitalpulse-market-data .
```

```bash
docker run --env-file .env capitalpulse-market-data sync
```

The image entrypoint is `node dist/index.js`. The default command is `sync`. `.env` is supplied at run time and is not copied into the image.

## Troubleshooting

A new Indian stock whose Yahoo backfill failed can be backfilled from NSE:

```bash
node dist/index.js backfill --days 365 --market IN --symbols SYMBOL
```
