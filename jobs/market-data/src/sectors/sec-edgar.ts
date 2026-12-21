/**
 * SEC EDGAR fallback for US sector lists.
 *
 * api.nasdaq.com does not answer requests from AWS (timed out on every run in
 * Dec 2026), so when the Nasdaq download fails we build the `nasdaq` and
 * `nasdaq_etf` snapshots from SEC EDGAR instead:
 *
 * - https://www.sec.gov/files/company_tickers.json      ticker → CIK (operating companies)
 * - https://www.sec.gov/files/company_tickers_mf.json   fund/ETF share-class tickers
 * - https://data.sec.gov/submissions/CIK##########.json SIC code per company
 *
 * Only US symbols already in `securities` are looked up (one request each), so
 * a run makes a few dozen requests, well under SEC's 10 requests/second limit.
 * SEC asks automated clients to send a User-Agent with a contact address.
 *
 * The SIC code is turned into the Nasdaq-style label that sector_map already
 * maps (Technology, Finance, Basic Materials, …), so classify needs no change.
 * SIC is coarser than GICS; sector_symbol_map (migration 014) corrects the
 * well-known cases.
 */
import type { Queryable } from '../db.js';
import { log, safeError } from '../logger.js';
import { readBodyCapped, type FetchTextFn } from './http.js';
import { DOWNLOAD_TIMEOUT_MS } from './tmx-source.js';

export const SEC_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
export const SEC_FUND_TICKERS_URL = 'https://www.sec.gov/files/company_tickers_mf.json';
export const secSubmissionsUrl = (cik: number): string =>
  `https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`;

/** Override with SEC_EDGAR_USER_AGENT. SEC requires an app name and a contact address. */
export const DEFAULT_SEC_USER_AGENT = 'CapitalPulse privacy@capitalpulse.app';

/** S3 object metadata key recording where a nasdaq / nasdaq_etf snapshot came from. */
export const US_ORIGIN_META_KEY = 'us-origin';

const REQUEST_GAP_MS = 150;

export function createSecFetch(env: NodeJS.ProcessEnv = process.env): FetchTextFn {
  const userAgent = env.SEC_EDGAR_USER_AGENT?.trim() || DEFAULT_SEC_USER_AGENT;
  return async (url: string) => {
    const response = await fetch(url, {
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }
    return (await readBodyCapped(response)).toString('utf8');
  };
}

type NasdaqLabel =
  | 'Technology'
  | 'Health Care'
  | 'Finance'
  | 'Consumer Discretionary'
  | 'Consumer Staples'
  | 'Industrials'
  | 'Energy'
  | 'Basic Materials'
  | 'Utilities'
  | 'Real Estate'
  | 'Telecommunications';

const inRange = (sic: number, lo: number, hi: number): boolean => sic >= lo && sic <= hi;

/**
 * SIC code → Nasdaq-style sector label (mapped to GICS by sector_map).
 * Returns null for codes with no sector (e.g. 9995 non-operating, 9999).
 */
export function sicToSectorLabel(sic: number): NasdaqLabel | null {
  if (!Number.isFinite(sic) || sic <= 0) return null;
  const major = Math.floor(sic / 100);

  if (major <= 9) return 'Consumer Staples'; // agriculture
  if (major === 10 || major === 14) return 'Basic Materials'; // metal / nonmetal mining
  if (major === 12 || major === 13) return 'Energy'; // coal, oil & gas
  if (major >= 15 && major <= 17) return 'Industrials'; // construction
  if (major === 20 || major === 21) return 'Consumer Staples'; // food, tobacco
  if (major === 22 || major === 23 || major === 25 || major === 31) return 'Consumer Discretionary';
  if (major === 24 || major === 26 || major === 30 || major === 32 || major === 33) {
    return 'Basic Materials';
  }
  if (major === 27) return 'Telecommunications'; // printing & publishing
  if (major === 28) {
    if (inRange(sic, 2833, 2836)) return 'Health Care'; // pharma, biotech
    if (inRange(sic, 2840, 2844)) return 'Consumer Staples'; // soap, cosmetics
    return 'Basic Materials';
  }
  if (major === 29) return 'Energy'; // refining
  if (major === 34) return 'Industrials';
  if (major === 35) return inRange(sic, 3570, 3579) ? 'Technology' : 'Industrials';
  if (major === 36) {
    if (inRange(sic, 3630, 3639) || sic === 3651) return 'Consumer Discretionary';
    if (inRange(sic, 3660, 3679)) return 'Technology'; // comms equipment, semiconductors
    return 'Industrials';
  }
  if (major === 37) {
    if (inRange(sic, 3710, 3716) || sic === 3751) return 'Consumer Discretionary'; // autos
    return 'Industrials'; // aerospace, ships, rail
  }
  if (major === 38) {
    if (inRange(sic, 3841, 3851) || sic === 3826) return 'Health Care';
    return 'Technology'; // instruments
  }
  if (major === 39) return 'Consumer Discretionary';
  if (major >= 40 && major <= 47) return 'Industrials'; // transportation
  if (major === 48) return 'Telecommunications';
  if (major === 49) {
    if (sic === 4922) return 'Energy'; // gas pipelines
    if (sic === 4953 || sic === 4955) return 'Industrials'; // waste
    return 'Utilities';
  }
  if (major === 50 || major === 51) {
    if (sic === 5122) return 'Health Care';
    if (inRange(sic, 5140, 5149)) return 'Consumer Staples';
    if (sic === 5171 || sic === 5172) return 'Energy';
    return 'Industrials';
  }
  if (major >= 52 && major <= 59) {
    if (major === 54 || sic === 5912 || sic === 5331) return 'Consumer Staples'; // grocery, drug, discount
    return 'Consumer Discretionary';
  }
  if (major >= 60 && major <= 67) {
    if (inRange(sic, 6500, 6553) || sic === 6798) return 'Real Estate';
    return 'Finance';
  }
  if (major === 70 || major === 72 || major === 75 || major === 79 || major === 82) {
    return 'Consumer Discretionary';
  }
  if (major === 73) {
    if (inRange(sic, 7370, 7379)) return 'Technology';
    if (inRange(sic, 7310, 7319)) return 'Telecommunications'; // advertising
    return 'Industrials';
  }
  if (major === 78) return 'Telecommunications'; // motion pictures
  if (major === 80) return 'Health Care';
  if (major === 87) return 'Industrials';
  return null;
}

type CompanyTickers = Record<string, { cik_str: number; ticker: string; title: string }>;
type FundTickers = { fields: string[]; data: Array<Array<string | number>> };

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** SEC uses '-' where exchanges use '.' or '/' (BRK-B vs BRK.B). */
const secTicker = (symbol: string): string => symbol.toUpperCase().replace(/[./]/g, '-');

export async function heldUsSymbols(db: Queryable): Promise<string[]> {
  const result = await db.query<{ symbol: string }>(
    `SELECT DISTINCT upper(symbol) AS symbol FROM securities WHERE market = 'US' ORDER BY 1`,
  );
  return result.rows.map((r) => r.symbol);
}

export interface EdgarSnapshots {
  /** Nasdaq-format CSV (symbol,name,sector,industry,country). */
  stocksCsv: string;
  /** Nasdaq ETF-format CSV (symbol,name). */
  fundsCsv: string;
  stockRows: number;
  fundRows: number;
  notFound: string[];
}

export async function buildEdgarSnapshots(input: {
  symbols: string[];
  fetchSec: FetchTextFn;
  sleep?: (ms: number) => Promise<void>;
}): Promise<EdgarSnapshots> {
  const sleep = input.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const companies = JSON.parse(await input.fetchSec(SEC_TICKERS_URL)) as CompanyTickers;
  const funds = JSON.parse(await input.fetchSec(SEC_FUND_TICKERS_URL)) as FundTickers;

  const cikByTicker = new Map<string, { cik: number; title: string }>();
  for (const row of Object.values(companies)) {
    cikByTicker.set(row.ticker.toUpperCase(), { cik: row.cik_str, title: row.title });
  }
  const symbolIdx = funds.fields.indexOf('symbol');
  const fundTickers = new Set(
    symbolIdx < 0 ? [] : funds.data.map((r) => String(r[symbolIdx] ?? '').toUpperCase()),
  );

  const stockLines = ['symbol,name,sector,industry,country'];
  const fundLines = ['symbol,name'];
  const notFound: string[] = [];

  for (const symbol of input.symbols) {
    const key = secTicker(symbol);
    if (fundTickers.has(key)) {
      fundLines.push(`${csvCell(symbol)},`);
      continue;
    }
    const company = cikByTicker.get(key);
    if (!company) {
      notFound.push(symbol);
      continue;
    }
    try {
      await sleep(REQUEST_GAP_MS);
      const sub = JSON.parse(await input.fetchSec(secSubmissionsUrl(company.cik))) as {
        sic?: string;
        sicDescription?: string;
      };
      const label = sicToSectorLabel(Number(sub.sic));
      stockLines.push(
        [symbol, company.title, label ?? '', sub.sicDescription ?? '', 'US'].map(csvCell).join(','),
      );
    } catch (err) {
      log('warn', { event: 'sec_edgar_submission_failed', symbol, message: safeError(err) });
      notFound.push(symbol);
    }
  }

  return {
    stocksCsv: `${stockLines.join('\n')}\n`,
    fundsCsv: `${fundLines.join('\n')}\n`,
    stockRows: stockLines.length - 1,
    fundRows: fundLines.length - 1,
    notFound,
  };
}
