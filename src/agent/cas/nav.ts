/**
 * Daily mutual fund prices from AMFI's public NAV file
 * (https://www.amfiindia.com/spages/NAVAll.txt, published every business day).
 *
 * Updates 'cas' MF holdings and mf_folios by ISIN. Statements set units; this
 * job only moves the price between statements.
 */
import type { SpendingDb } from '../spending/db.js';

export const AMFI_NAV_URL = 'https://www.amfiindia.com/spages/NAVAll.txt';

export type NavEntry = {
  amfiCode: string;
  isin: string;
  nav: number;
  date: string;
  /** AMFI scheme name, e.g. "HDFC Flexi Cap Fund - Growth Option - Direct Plan". */
  name?: string | undefined;
  /** Fund house heading the scheme is listed under, e.g. "HDFC Mutual Fund". */
  amc?: string | undefined;
};

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** "19-Dec-2026" -> "2026-12-19"; null when not a date. */
export function parseAmfiDate(value: string): string | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value.trim());
  const month = m ? MONTHS[m[2].toLowerCase()] : undefined;
  if (!m || !month) return null;
  return `${m[3]}-${month}-${m[1].padStart(2, '0')}`;
}

const ISIN_RE = /^IN[A-Z0-9]{9}[0-9]$/;

/**
 * Parse NAVAll.txt. Lines are
 * `Scheme Code;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date`;
 * section headings and blank lines are skipped, as are "N.A." NAVs and "-" ISINs.
 * One entry per ISIN (both ISIN columns map to the same NAV).
 */
export function parseNavFile(text: string): Map<string, NavEntry> {
  const out = new Map<string, NavEntry>();
  let amc: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split(';');
    // Fund house headings ("HDFC Mutual Fund") precede that house's schemes.
    if (cols.length === 1) {
      const heading = line.trim();
      if (/mutual fund$/i.test(heading)) amc = heading.slice(0, 200);
      continue;
    }
    if (cols.length < 6 || !/^\d+$/.test(cols[0].trim())) continue;
    const nav = Number(cols[4].trim());
    const date = parseAmfiDate(cols[5]);
    if (!Number.isFinite(nav) || nav <= 0 || !date) continue;
    for (const raw of [cols[1], cols[2]]) {
      const isin = raw.trim().toUpperCase();
      const name = cols[3].trim().slice(0, 255) || undefined;
      if (ISIN_RE.test(isin)) out.set(isin, { amfiCode: cols[0].trim(), isin, nav, date, name, amc });
    }
  }
  return out;
}

export async function fetchNavFile(fetchFn: typeof fetch = fetch): Promise<Map<string, NavEntry>> {
  const res = await fetchFn(AMFI_NAV_URL, { headers: { Accept: 'text/plain' } });
  if (!res.ok) throw new Error(`amfi nav http ${res.status}`);
  return parseNavFile(await res.text());
}

/** Apply NAVs to every user's 'cas' MF holdings and folios. Returns rows updated. */
export async function applyNavs(db: SpendingDb, navs: Map<string, NavEntry>): Promise<{ holdings: number; folios: number }> {
  const held = await db.query(
    `SELECT DISTINCT isin FROM mf_folios WHERE isin IS NOT NULL AND units > 0
     UNION
     SELECT DISTINCT isin FROM holdings WHERE broker_source = 'cas' AND product = 'MF' AND isin IS NOT NULL`,
  );
  const entries = (held.rows as Array<{ isin: string }>)
    .map((r) => navs.get(String(r.isin).toUpperCase()))
    .filter((e): e is NavEntry => e != null);
  if (entries.length === 0) return { holdings: 0, folios: 0 };

  const isins = entries.map((e) => e.isin);
  const values = entries.map((e) => e.nav);
  const dates = entries.map((e) => e.date);
  const names = entries.map((e) => e.name ?? null);
  const amcs = entries.map((e) => e.amc ?? null);
  const folios = await db.query(
    `UPDATE mf_folios f
        SET nav = n.nav, nav_date = n.d::date, value = round(f.units * n.nav, 2),
            amc = COALESCE(n.amc, f.amc), updated_at = now()
       FROM unnest($1::text[], $2::numeric[], $3::text[], $4::text[]) AS n(isin, nav, d, amc)
      WHERE f.isin = n.isin AND (f.nav_date IS NULL OR f.nav_date <= n.d::date)
      RETURNING 1`,
    [isins, values, dates, amcs],
  );
  const holdings = await db.query(
    `UPDATE holdings h
        SET current_price = n.nav,
            current_value = round(h.shares * n.nav, 2),
            pnl = round(h.shares * n.nav, 2) - COALESCE(h.total_invested, 0),
            -- AMFI's scheme name replaces the statement's (which carries an RTA code).
            company_name = COALESCE(n.name, h.company_name),
            updated_at = now()
       FROM unnest($1::text[], $2::numeric[], $3::text[]) AS n(isin, nav, name)
      WHERE h.broker_source = 'cas' AND h.product = 'MF' AND h.isin = n.isin
      RETURNING 1`,
    [isins, values, names],
  );
  return { holdings: holdings.rows.length, folios: folios.rows.length };
}
