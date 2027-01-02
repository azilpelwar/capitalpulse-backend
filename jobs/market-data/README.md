# Market data job

Nightly sync and historical backfill for securities, prices, and FX rates.

`sync` and `backfill` write only these tables and columns:

- `securities`
- `security_prices`
- `fx_rates` (every run also fills the days of older bank transactions that have no rate yet, so an imported statement needs no backfill)
- `job_runs`
- `holdings.security_id`
- `investment_transactions.security_id` (backend migration 010; skipped while the table does not exist)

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
| `LOGO_DEV_SECRET_KEY` | `logos` only (Logo.dev secret key, `sk_…`) |
| `LOGO_BUCKET` | `logos` only |
| `LOGO_PUBLIC_BASE_URL` | `logos` only, `https://…` that serves the bucket |
| `LOGO_RUN_LIMIT` | no, default 40 securities per run |
| `LOGO_MONTHLY_CALL_BUDGET` | no, default 200 Logo.dev lookups per month |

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

```bash
node dist/index.js logos [--dry-run] [--limit N]
```

`logos` gives each active security a company logo. It asks Logo.dev's REST API (`GET /v2/brands/logo`) by ticker with the exchange suffix (`ZMMK.TO`, `INFY.NS`, `AAPL.NE` then `AAPL`), or by ISIN first for Indian securities. It downloads the signed URL as a 128px PNG, writes it to `s3://$LOGO_BUCKET/logos/<security id>-<hash>.png`, and sets `securities.logo_url`. Securities in someone's holdings go first. A miss is retried after 60 days, a found logo is re-checked after 180 days (download skipped when the etag is unchanged), and rows with `logo_source = 'manual'` are never touched. Every lookup, 404s included, costs a Logo.dev credit, so lookups are counted in `job_runs.stats.apiCalls` and capped per calendar month. Out of credits or rate limited ends the run as `partial`; a rejected key fails it. `--dry-run` only logs what it would look up.

Indian stocks also fall back to a Logo.dev `name` lookup with the company name (skipped when the name is a depository description such as "AFTER SUB DIVISION"). Mutual funds have no ticker: they show their fund house's logo from `mf_amcs` (migration 018). The backend's daily AMFI NAV job records each held scheme's fund house (`mf_schemes`) and adds any house it hasn't seen to `mf_amcs`, so new AMCs need no change. The job looks each house up by `domain` when one is known (seeded for the largest), else by its AMFI name.

Indian company names: `sync` stores the exchange's instrument name (`FinInstrmNm` in the NSE/BSE bhavcopy) for every Indian security it prices, so any traded stock, new listings included, gets a proper name (`securities.name_source = 'bhavcopy'`). `classify` replaces it with NSE's mixed-case company-list name where it has one (`'nse_list'`). `'manual'` names are never touched. The API shows this name for Indian shares in place of a statement's depository description.

To set a logo by hand: `UPDATE securities SET logo_url = 'https://…', logo_source = 'manual' WHERE …`.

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
