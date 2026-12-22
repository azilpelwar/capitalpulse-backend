/**
 * Fills mf_nav_history backwards for about a year, from AMFI's public NAV
 * history download (one file per date, every scheme):
 *   https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=19-Dec-2026
 *
 * The daily job (nav.ts) records one NAV per fund per day from the day it
 * first runs. This gives a fund held today the year before that, and does the
 * same for a fund bought later, with no manual step: every run looks at the
 * funds held now and picks up where each one stopped.
 *
 * - Only ADDS rows: `ON CONFLICT DO NOTHING`. A NAV already stored (by the
 *   daily job or an earlier backfill) is never changed.
 * - Dates asked for: every weekday of the last 90 days (the daily lines), and
 *   one day a week before that (the one-year line is weekly): Friday, or the
 *   day before when that Friday has no NAVs (a holiday).
 * - Resumable: mf_nav_backfill keeps, per fund, the oldest date asked for. A
 *   run stops at its date or time budget and the next run continues.
 * - A failed download stops the run without moving any marker, so nothing is
 *   skipped.
 */
import type { SpendingDb } from '../spending/db.js';
import { parseAmfiDate } from './nav.js';

export const AMFI_NAV_HISTORY_URL = 'https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx';

/** How far back a fund's history is filled. The longest line the web draws is a year. */
export const BACKFILL_DAYS = 372;
/** Inside this many days every weekday is fetched; before it, one day a week. */
export const DAILY_ZONE_DAYS = 92;

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ISIN_RE = /^IN[A-Z0-9]{9}[0-9]$/;

const toIso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const fromIso = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
const weekday = (iso: string): number => new Date(fromIso(iso)).getUTCDay();
const addDays = (iso: string, days: number): string => toIso(fromIso(iso) + days * DAY_MS);

/** "2026-12-19" -> "19-Dec-2026", the form AMFI's download takes. */
export function amfiDateParam(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${day}-${MONTH_NAMES[Number(month) - 1]}-${year}`;
}

/**
 * Parse one day of AMFI's history download. Lines are
 * `Scheme Code;Scheme Name;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Net Asset Value;Repurchase Price;Sale Price;Date`
 * (the scheme name comes BEFORE the ISINs here, unlike NAVAll.txt). Headings,
 * blank lines, "N.A." NAVs and rows of another date are skipped.
 * Returns ISIN -> NAV for `date`; an empty map for a day with no NAVs (AMFI
 * answers a holiday with an HTML page).
 */
export function parseNavHistoryFile(text: string, date: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split(';');
    if (cols.length < 8 || !/^\d+$/.test(cols[0].trim())) continue;
    const nav = Number(cols[4].trim());
    if (!Number.isFinite(nav) || nav <= 0 || parseAmfiDate(cols[7]) !== date) continue;
    for (const raw of [cols[2], cols[3]]) {
      const isin = raw.trim().toUpperCase();
      if (ISIN_RE.test(isin)) out.set(isin, nav);
    }
  }
  return out;
}

/** One day of NAVs. Throws on anything that is neither NAV rows nor AMFI's "no data" page. */
export async function fetchNavHistoryDay(date: string, fetchFn: typeof fetch = fetch): Promise<Map<string, number>> {
  const res = await fetchFn(`${AMFI_NAV_HISTORY_URL}?frmdt=${amfiDateParam(date)}`, { headers: { Accept: 'text/plain' } });
  if (!res.ok) throw new Error(`amfi nav history http ${res.status}`);
  const text = await res.text();
  if (/^\s*Scheme Code;/i.test(text)) return parseNavHistoryFile(text, date);
  // A date with no NAVs (weekend, holiday) is answered with an HTML page.
  if (/<html/i.test(text)) return new Map();
  throw new Error('amfi nav history: unexpected response');
}

/**
 * The next date to ask for, walking backwards from `before` (exclusive), or
 * null when the walk has passed `oldest`.
 * `weekHasData`: weeks (by their Monday) that already gave a weekly point.
 */
export function nextBackfillDate(before: string, today: string, oldest: string, weekHasData: (monday: string) => boolean): string | null {
  const dailyFrom = addDays(today, -DAILY_ZONE_DAYS);
  for (let date = addDays(before, -1); date >= oldest; date = addDays(date, -1)) {
    const day = weekday(date);
    if (day === 0 || day === 6) continue;
    if (date >= dailyFrom) return date;
    // Weekly zone: Friday first, then earlier days only while the week has no point yet.
    if (!weekHasData(mondayOf(date))) return date;
  }
  return null;
}

export function mondayOf(iso: string): string {
  return addDays(iso, -((weekday(iso) + 6) % 7));
}

export type NavBackfillResult = {
  /** Funds held that still had history to fill when the run started. */
  funds: number;
  /** Dates asked of AMFI in this run. */
  dates: number;
  /** Rows added to mf_nav_history. */
  added: number;
  /** False when the run stopped at its budget or on a failed download: the next run continues. */
  complete: boolean;
  skipped?: 'not_migrated';
};

export type NavBackfillOptions = {
  fetchDay?: (date: string) => Promise<Map<string, number>>;
  now?: () => number;
  /** Most dates to ask for in one run. */
  maxDates?: number;
  /** Stop starting new downloads after this long. */
  maxMs?: number;
  /** Pause between downloads, to be a polite client. */
  pauseMs?: number;
};

/**
 * Fill the missing history of every fund held now. Safe to run any number of
 * times; does nothing once every held fund is covered.
 */
export async function backfillNavHistory(db: SpendingDb, options: NavBackfillOptions = {}): Promise<NavBackfillResult> {
  const now = options.now ?? Date.now;
  const fetchDay = options.fetchDay ?? ((date: string) => fetchNavHistoryDay(date));
  const maxDates = options.maxDates ?? 150;
  const maxMs = options.maxMs ?? 8 * 60 * 1000;
  const pauseMs = options.pauseMs ?? 250;
  const startedAt = now();
  const today = toIso(startedAt);
  const oldest = addDays(today, -BACKFILL_DAYS);

  let rows: Array<{ isin: string; covered_from: string | null }>;
  try {
    const held = await db.query(
      `WITH held AS (
         SELECT DISTINCT UPPER(isin) AS isin FROM mf_folios WHERE isin IS NOT NULL AND units > 0
         UNION
         SELECT DISTINCT UPPER(isin) FROM holdings
          WHERE product = 'MF' AND NULLIF(isin, '') IS NOT NULL AND shares > 0
       )
       SELECT held.isin, b.covered_from::text AS covered_from
         FROM held LEFT JOIN mf_nav_backfill b ON b.isin = held.isin`,
    );
    rows = held.rows as Array<{ isin: string; covered_from: string | null }>;
  } catch (err) {
    // Migration 029 not applied yet: the daily job carries on without a backfill.
    if ((err as { code?: string } | null)?.code === '42P01') return { funds: 0, dates: 0, added: 0, complete: false, skipped: 'not_migrated' };
    throw err;
  }

  // Per fund: the oldest date already asked for. A fund never asked about starts from today.
  const cursor = new Map<string, string>();
  for (const row of rows) {
    if (!ISIN_RE.test(row.isin)) continue;
    const from = row.covered_from ?? today;
    if (from > oldest) cursor.set(row.isin, from);
  }
  const result: NavBackfillResult = { funds: cursor.size, dates: 0, added: 0, complete: cursor.size === 0 };
  if (cursor.size === 0) return result;

  // Weekly zone: a week is done for a fund set once one of its days gave NAVs.
  // Tracked per run, per "front" of funds that share a cursor.
  const weeksWithData = new Set<string>();
  let front = [...cursor.values()].sort().pop() as string;

  while (true) {
    const date = nextBackfillDate(front, today, oldest, (monday) => weeksWithData.has(monday));
    if (date === null) {
      // Walked past the oldest date: every remaining fund is covered.
      await saveCursors(db, [...cursor.keys()], oldest);
      result.complete = true;
      return result;
    }
    if (result.dates >= maxDates || now() - startedAt >= maxMs) return result;

    const wanted = [...cursor.entries()].filter(([, from]) => from > date).map(([isin]) => isin);
    let navs: Map<string, number>;
    try {
      if (result.dates > 0 && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      navs = await fetchDay(date);
    } catch (err) {
      console.error('mf nav backfill stopped', { date, name: err instanceof Error ? err.name : 'unknown' });
      return result;
    }
    result.dates += 1;
    if (navs.size > 0) weeksWithData.add(mondayOf(date));

    const found = wanted.filter((isin) => navs.has(isin));
    if (found.length > 0) {
      const added = await db.query(
        `INSERT INTO mf_nav_history (isin, nav_date, nav)
         SELECT n.isin, $3::date, n.nav
           FROM unnest($1::text[], $2::numeric[]) AS n(isin, nav)
         ON CONFLICT (isin, nav_date) DO NOTHING
         RETURNING 1`,
        [found, found.map((isin) => navs.get(isin) as number), date],
      );
      result.added += added.rows.length;
    }
    await saveCursors(db, wanted, date);
    for (const isin of wanted) cursor.set(isin, date);
    front = date;
  }
}

async function saveCursors(db: SpendingDb, isins: string[], date: string): Promise<void> {
  if (isins.length === 0) return;
  await db.query(
    `INSERT INTO mf_nav_backfill (isin, covered_from)
     SELECT i, $2::date FROM unnest($1::text[]) AS i
     ON CONFLICT (isin) DO UPDATE
        SET covered_from = LEAST(mf_nav_backfill.covered_from, EXCLUDED.covered_from), updated_at = now()`,
    [isins, date],
  );
}
