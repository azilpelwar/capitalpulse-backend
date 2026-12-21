# Sector sources

Snapshots land in S3 as:

```text
s3://$SECTOR_SNAPSHOT_BUCKET/sector-sources/<source>/<YYYY-MM>.<ext>
```

`SECTOR_SNAPSHOT_BUCKET` is the CloudFormation bucket
`capitalpulse-market-data-${AWS::AccountId}` (see `infrastructure/market-data-jobs.yml`).
Classification (`--classify`) **always** reads the latest snapshot per source; it never hits live URLs.

## Sources

| Source id | Kind | URL / notes | Status |
|-----------|------|-------------|--------|
| `nse` | Stock list (NSE Nifty Total Market CSV) | `https://www.niftyindices.com/IndexConstituent/ind_niftytotalmarket_list.csv` | OK (mark laptop fetch only after checkpoint 1b if AWS fails but laptop works) |
| `tmx` | Stock list (TMX listed issuers xlsx → CSV) | Discovered from `TMX_SOURCE` (see below). Equities rows (Sector ≠ ETP). | OK — discovery |
| `tmx_etp` | ETF list (same TMX workbook) | Same discovery; rows with Sector = `ETP`. Feeds asset-type rule 5. No separate ETP spreadsheet on the directory page. | OK — discovery |
| `nasdaq` | Stock list (Nasdaq stock screener) | `https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true` (JSON normalized to CSV on fetch) | OK |
| `nasdaq_etf` | ETF list (Nasdaq ETF screener) | `https://api.nasdaq.com/api/screener/etf?tableonly=true&limit=25&offset=0&download=true` (JSON normalized to CSV). Feeds asset-type rule 5. | OK |

### US fallback: SEC EDGAR

`api.nasdaq.com` does not answer from AWS (every run timed out in Dec 2026). When the `nasdaq` or `nasdaq_etf` download fails, `fetch-sources` builds those two snapshots from SEC EDGAR instead (`src/sectors/sec-edgar.ts`):

- `https://www.sec.gov/files/company_tickers.json` (ticker → CIK) and `company_tickers_mf.json` (fund/ETF tickers → `nasdaq_etf`).
- `https://data.sec.gov/submissions/CIK##########.json` per held US symbol for its SIC code, turned into a Nasdaq-style label (`sicToSectorLabel`) so `sector_map` applies unchanged. `sector_symbol_map` (migration 014) corrects cases where SIC and GICS differ.
- Only US symbols already in `securities` are looked up, so a US security added mid-month is classified at the next monthly run.
- S3 metadata `us-origin: sec_edgar` marks these snapshots. SEC asks for a User-Agent with a contact address: `SEC_EDGAR_USER_AGENT` (default `CapitalPulse privacy@capitalpulse.app`).

If an ETF list (`tmx_etp` / `nasdaq_etf`) is missing, **rule 5 is skipped** for that provider (documented in the classify PR).

Unmapped sector labels (e.g. NSE `Services` / `Diversified` / `Consumer Services` / `Textiles`, Nasdaq `Miscellaneous` / empty) stay **`Unclassified`** and are logged for Ankur to map — they are never guessed.

Alpha Vantage and Yahoo are **not** used for sectors.

## TMX discovery (`TMX_SOURCE`)

Config lives in `src/sectors/tmx-source.ts` as one constant:

```ts
TMX_SOURCE = {
  directoryPageUrl: 'https://www.tsx.com/en/listings/current-market-statistics',
  linkPattern: /href=["']((?:https?:\/\/(?:www\.)?tsx\.com)?\/en\/resource\/571(?:\/[^"'#?\s]*)?)["']/i,
}
```

- **Default fetch:** GET the directory page → match `linkPattern` → download the xlsx → validate → write CSV snapshots for `tmx` and `tmx_etp`.
- **No env-var URL.** `SECTOR_SOURCE_TMX_URL` / `SECTOR_SOURCE_TMX_ETP_URL` are removed.
- **Validation (before any S3 write):** sheet name matching `/^TSX Issuers /i` must exist; required headers `Exchange`, `Name`, `Root Ticker`, `Sector` must be present; sheet must have ≥ 1,000 data rows. On failure: save nothing, log a clear error, keep the previous snapshot.
- **Manual fallback:** `yarn classify:fetch -- --source tmx --file <path.xlsx>` (same validation; writes the same S3 key; records origin `manual` in S3 object metadata `tmx-origin`).
- **Stale warning:** discovered TMX snapshots warn at **45 days**; manual `--file` snapshots warn at **100 days**. Other sources stay at 45 days.
- **Checkpoint 1b:** Ankur tests discovery from AWS and from his laptop.

Spreadsheet parsing uses `exceljs` — needed to read TMX’s `.xlsx` listed-issuers workbook (headers are not on row 0). Chosen over the last npm `xlsx@0.18.5` (CVE-2023-30533 / CVE-2024-22363).

## Commands

From **repo root** — script `classify:fetch` is defined in the root `package.json`
(not in `jobs/market-data/package.json`, which only has `build` / `test` / `typecheck`):

```bash
yarn classify:fetch -- --dry-run
yarn classify:fetch

# TMX manual fallback (same validation + S3 path)
yarn classify:fetch -- --source tmx --file /path/to/listed-issuers.xlsx
yarn classify:fetch -- --source tmx_etp --file /path/to/listed-issuers.xlsx
```

From `jobs/market-data` after `npm run build` (equivalent CLI):

```bash
node dist/index.js fetch-sources --dry-run
node dist/index.js fetch-sources
node dist/index.js fetch-sources --source tmx --file ./listed.xlsx
node dist/index.js classify --dry-run --mode all
node dist/index.js classify --mode unclassified
```

Required env: `SECTOR_SNAPSHOT_BUCKET`, plus the usual `DB_*` vars (see `README.md`).

CI tests use HTML/xlsx fixtures only — they never call TMX or any external URL.
