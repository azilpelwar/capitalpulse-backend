/**
 * Write a parsed CAS into the database and rebuild the user's 'cas' holdings.
 *
 * Accounts:
 *   - each demat account is keyed by DP ID + client ID;
 *   - all mutual fund folios held in statement form (from a depository CAS's
 *     "Mutual Fund Folios" section or a CAMS / KFintech CAS) share one key,
 *     'mf-folios', and their latest units live in mf_folios.
 *
 * An older statement than the newest already imported for an account is kept
 * as history (cas_positions) and does not change current holdings.
 *
 * A demat account a broker connection already covers (Kite) is never written
 * to holdings. A new demat account whose shares mostly match the user's Kite
 * holdings waits for the user to confirm ('pending'); others import at once.
 * The broker is never inferred from the account number.
 */
import { withTransaction, type SpendingDb, type SpendingPool } from '../spending/db.js';
import { accountTypeDemat, accountTypeMfFolio, mergeAccountTypes } from '../tools/shared/classification.js';
import { settleFolios } from './folios.js';
import type { ParsedAccount, ParsedCas, ParsedFolioScheme } from './types.js';

export const MF_FOLIOS_KEY = 'mf-folios';
/** A demat account with at least this share of its shares (by ISIN) in Kite is probably the Kite account. */
export const KITE_MATCH_SHARE = 0.5;

/** Words that are a company's legal form, not its name. */
const LEGAL_FORM_WORDS = new Set(['PRIVATE', 'PVT', 'LIMITED', 'LTD', 'LLP', 'INC', 'CORP', 'CORPORATION', 'COMPANY', 'CO', 'AND', 'THE', 'OF', 'INDIA']);

/**
 * A broker name as printed on the statement, or null when only its tail
 * survived ("PRIVATE LIMITED": the name wrapped onto two lines in the PDF and
 * the first line was lost). A name made of legal-form words only names nobody.
 */
export function usableBrokerName(name: string | null | undefined): string | null {
  const trimmed = (name ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  const words = trimmed.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  return words.some((w) => !LEGAL_FORM_WORDS.has(w)) ? trimmed : null;
}

/**
 * For each demat account: the share (0 to 1) of the shares in its newest
 * statement, by ISIN, that the user's Kite holdings also hold. Accounts with
 * no shares, or none in Kite, are left out.
 */
export async function kiteOverlapByAccount(db: SpendingDb, userId: string): Promise<Map<string, number>> {
  const r = await db.query(
    `SELECT a.account_key, count(DISTINCT p.isin)::int AS total,
            count(DISTINCT p.isin) FILTER (WHERE EXISTS (
              SELECT 1 FROM holdings h
               WHERE h.user_id = a.user_id AND h.broker_source = 'kite' AND h.shares > 0 AND h.isin = p.isin))::int AS in_kite
       FROM india_demat_accounts a
       JOIN cas_positions p ON p.user_id = a.user_id AND p.import_id = a.last_import_id
                           AND p.account_key = a.account_key AND p.units > 0 AND p.kind = 'EQ' AND p.isin IS NOT NULL
      WHERE a.user_id = $1 AND a.kind = 'demat'
      GROUP BY a.account_key`,
    [userId],
  );
  const out = new Map<string, number>();
  for (const row of r.rows as Array<{ account_key: string; total: number; in_kite: number }>) {
    if (row.total > 0 && row.in_kite > 0) out.set(row.account_key, row.in_kite / row.total);
  }
  return out;
}

type Position = {
  accountKey: string;
  kind: 'EQ' | 'MF' | 'BOND';
  isin: string | null;
  name: string | null;
  symbol: string | null;
  exchange: string | null;
  amfi: string | null;
  folio: string | null;
  units: number;
  price: number | null;
  value: number | null;
  cost: number | null;
};

function num(v: string | null | undefined): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isoOrNull(v: string | null | undefined): string | null {
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

export function accountKey(a: Pick<ParsedAccount, 'kind' | 'dpId' | 'clientId' | 'depository'>, index: number): string {
  if (a.kind === 'mf_folios') return MF_FOLIOS_KEY;
  const id = `${a.dpId ?? ''}${a.clientId ?? ''}`.replace(/[^A-Za-z0-9]/g, '');
  return (id || `${a.depository ?? 'demat'}-${index}`).slice(0, 40);
}

function accountPositions(key: string, a: ParsedAccount): Position[] {
  const out: Position[] = [];
  for (const e of a.equities) {
    const units = num(e.units);
    if (units == null) continue;
    out.push({ accountKey: key, kind: 'EQ', isin: e.isin, name: e.name, symbol: e.symbol, exchange: e.exchange, amfi: null, folio: null, units, price: num(e.price), value: num(e.value), cost: null });
  }
  for (const m of a.mutualFunds) {
    const units = num(m.units);
    if (units == null) continue;
    out.push({ accountKey: key, kind: 'MF', isin: m.isin, name: m.name, symbol: null, exchange: null, amfi: m.amfi, folio: m.folio, units, price: num(m.nav), value: num(m.value), cost: num(m.cost) });
  }
  for (const b of a.bonds) {
    const units = num(b.units);
    if (units == null) continue;
    out.push({ accountKey: key, kind: 'BOND', isin: b.isin, name: b.name, symbol: null, exchange: null, amfi: null, folio: null, units, price: num(b.price), value: num(b.value), cost: null });
  }
  return out;
}

function folioPositions(folios: ParsedFolioScheme[]): Position[] {
  const out: Position[] = [];
  for (const f of folios) {
    const units = num(f.units);
    if (units == null || !f.isin || !f.folio) continue;
    out.push({ accountKey: MF_FOLIOS_KEY, kind: 'MF', isin: f.isin, name: f.name, symbol: null, exchange: null, amfi: f.amfi, folio: f.folio, units, price: num(f.nav), value: num(f.value), cost: num(f.cost) });
  }
  return out;
}

/** Share of a demat account's shares (by ISIN) that the user's Kite holdings also hold. */
async function kiteOverlap(db: SpendingDb, userId: string, isins: string[]): Promise<number> {
  if (isins.length === 0) return 0;
  const r = await db.query(
    `SELECT DISTINCT isin FROM holdings
      WHERE user_id = $1 AND broker_source = 'kite' AND isin = ANY($2::text[])`,
    [userId, isins],
  );
  return r.rows.length / new Set(isins).size;
}

type AccountRow = { coveredBy: 'cas' | 'kite' | 'pending'; lastStatementDate: string | null };

async function upsertAccount(
  db: SpendingDb,
  userId: string,
  key: string,
  a: Pick<ParsedAccount, 'kind' | 'depository' | 'dpId' | 'clientId' | 'brokerName'>,
  equityIsins: string[],
): Promise<AccountRow> {
  const existing = await db.query(
    `SELECT covered_by, last_statement_date::text AS d FROM india_demat_accounts WHERE user_id = $1 AND account_key = $2`,
    [userId, key],
  );
  const row = existing.rows[0] as { covered_by: AccountRow['coveredBy']; d: string | null } | undefined;
  if (row) {
    // A statement that prints the broker's name in full replaces a missing or cut-off one.
    const name = a.kind === 'demat' ? usableBrokerName(a.brokerName) : null;
    if (name) {
      await db.query(
        `UPDATE india_demat_accounts SET broker_name = $3, updated_at = now()
          WHERE user_id = $1 AND account_key = $2 AND kind = 'demat'
            AND (broker_name IS NULL OR (length(broker_name) < length($3) AND right(upper($3), length(broker_name)) = upper(broker_name)))`,
        [userId, key, name.slice(0, 200)],
      );
    }
    return { coveredBy: row.covered_by, lastStatementDate: row.d };
  }

  let coveredBy: AccountRow['coveredBy'] = 'cas';
  let suggested: string | null = null;
  if (a.kind === 'demat' && (await kiteOverlap(db, userId, equityIsins)) >= KITE_MATCH_SHARE) {
    coveredBy = 'pending';
    suggested = 'kite';
  }
  await db.query(
    `INSERT INTO india_demat_accounts (user_id, account_key, kind, depository, dp_id, client_id, broker_name, covered_by, suggested)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (user_id, account_key) DO NOTHING`,
    [
      userId,
      key,
      a.kind,
      a.depository,
      a.dpId?.slice(0, 16) ?? null,
      a.clientId?.slice(0, 16) ?? null,
      (a.kind === 'mf_folios' ? 'Mutual fund folios' : a.brokerName)?.slice(0, 200) ?? null,
      coveredBy,
      suggested,
    ],
  );
  return { coveredBy, lastStatementDate: null };
}

async function insertPositions(db: SpendingDb, userId: string, importId: string, asOf: string, positions: Position[]): Promise<void> {
  for (const p of positions) {
    await db.query(
      `INSERT INTO cas_positions
         (import_id, user_id, account_key, as_of, kind, isin, name, symbol, exchange, amfi_code, folio, units, price, value, cost)
       VALUES ($1::uuid, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        importId,
        userId,
        p.accountKey,
        asOf,
        p.kind,
        p.isin?.slice(0, 12) ?? null,
        p.name?.slice(0, 300) ?? null,
        p.symbol?.slice(0, 50) ?? null,
        p.exchange?.slice(0, 10) ?? null,
        p.amfi?.slice(0, 10) ?? null,
        p.folio?.slice(0, 40) ?? null,
        p.units,
        p.price,
        p.value,
        p.cost,
      ],
    );
  }
}

/** Newest-wins upsert of folio units; returns nothing. */
async function upsertFolios(
  db: SpendingDb,
  userId: string,
  importId: string,
  asOf: string,
  rows: Array<{ folio: string; isin: string; amc: string | null; scheme: string | null; amfi: string | null; units: number; nav: number | null; navDate: string | null; cost: number | null; value: number | null }>,
): Promise<void> {
  for (const r of rows) {
    await db.query(
      `INSERT INTO mf_folios (user_id, folio, isin, amc, scheme, amfi_code, units, nav, nav_date, cost, value, as_of, import_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12::date, $13::uuid)
       ON CONFLICT (user_id, folio, isin) DO UPDATE
          SET amc = COALESCE(EXCLUDED.amc, mf_folios.amc),
              scheme = COALESCE(EXCLUDED.scheme, mf_folios.scheme),
              amfi_code = COALESCE(EXCLUDED.amfi_code, mf_folios.amfi_code),
              units = EXCLUDED.units,
              nav = COALESCE(EXCLUDED.nav, mf_folios.nav),
              nav_date = COALESCE(EXCLUDED.nav_date, mf_folios.nav_date),
              cost = COALESCE(EXCLUDED.cost, mf_folios.cost),
              value = EXCLUDED.value,
              as_of = EXCLUDED.as_of,
              import_id = EXCLUDED.import_id,
              updated_at = now()
        WHERE mf_folios.as_of <= EXCLUDED.as_of`,
      [userId, r.folio.slice(0, 40), r.isin.slice(0, 12), r.amc?.slice(0, 200) ?? null, r.scheme?.slice(0, 300) ?? null, r.amfi?.slice(0, 10) ?? null, r.units, r.nav, r.navDate, r.cost, r.value, asOf, importId],
    );
  }
}

async function insertTransactions(db: SpendingDb, userId: string, importId: string, folios: ParsedFolioScheme[]): Promise<number> {
  let inserted = 0;
  for (const f of folios) {
    if (!f.isin || !f.folio) continue;
    for (const t of f.transactions) {
      const date = isoOrNull(t.date);
      if (!date) continue;
      const r = await db.query(
        `INSERT INTO mf_transactions (user_id, folio, isin, txn_date, txn_type, description, amount, units, nav, balance, import_id)
         VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11::uuid)
         ON CONFLICT (user_id, folio, isin, txn_date, txn_type, COALESCE(units, 0), COALESCE(amount, 0), COALESCE(balance, 0))
         DO NOTHING RETURNING id`,
        [userId, f.folio.slice(0, 40), f.isin.slice(0, 12), date, t.type.slice(0, 24), t.description.slice(0, 300), num(t.amount), num(t.units), num(t.nav), num(t.balance), importId],
      );
      inserted += r.rows.length;
    }
  }
  return inserted;
}

async function markCurrent(db: SpendingDb, userId: string, key: string, asOf: string, importId: string): Promise<void> {
  await db.query(
    `UPDATE india_demat_accounts
        SET last_statement_date = $3::date, last_import_id = $4::uuid, updated_at = now()
      WHERE user_id = $1 AND account_key = $2`,
    [userId, key, asOf, importId],
  );
}

async function portfolioIdFor(db: SpendingDb, userId: string): Promise<number> {
  const p = await db.query(`SELECT id FROM portfolios WHERE user_id = $1 ORDER BY created_at ASC LIMIT 1`, [userId]);
  const id = (p.rows[0] as { id: number } | undefined)?.id;
  if (id != null) return id;
  const created = await db.query(
    `INSERT INTO portfolios (user_id, name, description) VALUES ($1, 'My Portfolio', 'Default portfolio') RETURNING id`,
    [userId],
  );
  return (created.rows[0] as { id: number }).id;
}

/**
 * Symbol of a statement position. A share has its ticker when the statement
 * or the exchange list knows it. Everything else gets an internal code, not a
 * ticker: `MF:<AMFI code or ISIN>` for a fund, `BOND:<ISIN>` for a bond, and
 * the bare ISIN for a share with no ticker yet. isSyntheticSymbol in
 * src/shared/holding-classification.js recognises exactly these shapes, and
 * GET /portfolio shows the name instead (`displaySymbol`).
 */
export function holdingSymbol(p: { kind: string; isin: string | null; symbol: string | null; exchange: string | null; amfi: string | null }): string {
  if (p.kind === 'EQ') {
    if (p.symbol) return `${p.symbol}${(p.exchange ?? '').toUpperCase() === 'BSE' ? '.BO' : '.NS'}`.slice(0, 50);
    return (p.isin ?? 'UNKNOWN').slice(0, 50);
  }
  if (p.kind === 'MF') return `MF:${p.amfi || p.isin || 'UNKNOWN'}`.slice(0, 50);
  return `BOND:${p.isin ?? 'UNKNOWN'}`.slice(0, 50);
}

/**
 * Display name for a CAS position. Mutual fund names carry the RTA scheme code
 * ("ACG1G - HDFC Flexi Cap Fund - Direct Growth"), which is dropped.
 */
export function cleanCasName(kind: string, name: string | null): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  const cleaned = kind === 'MF' ? trimmed.replace(/^[A-Z0-9]{2,10}\s+-\s+/, '') : trimmed;
  return cleaned || null;
}

function mask(clientId: string | null): string {
  return clientId ? ` ••${clientId.slice(-4)}` : '';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A statement's price is as old as the statement. Where a newer market close
 * (shares) or fund NAV is already stored, value the holding at that, so an
 * import after the nightly price job never puts back an old price.
 */
async function applyKnownPrices(db: SpendingDb, userId: string, held: Array<{ symbol: string; asOf: string | null }>): Promise<void> {
  const args = [userId, held.map((h) => h.symbol), held.map((h) => h.asOf)];
  await db.query(
    `UPDATE holdings h
        SET current_price = lp.close,
            current_value = round(h.shares * lp.close, 2),
            pnl = round(h.shares * lp.close, 2) - h.total_invested,
            day_change = CASE WHEN lp.prev_close IS NOT NULL THEN h.shares * (lp.close - lp.prev_close) ELSE 0 END,
            day_change_percent = CASE WHEN lp.prev_close > 0 THEN (lp.close - lp.prev_close) / lp.prev_close * 100 ELSE 0 END
       FROM unnest($2::text[], $3::date[]) AS st(symbol, as_of), securities s, latest_security_prices lp
      WHERE h.user_id = $1 AND h.broker_source = 'cas' AND h.symbol = st.symbol
        AND s.id = h.security_id AND s.is_active AND s.currency = h.currency
        AND lp.security_id = s.id AND (st.as_of IS NULL OR lp.price_date >= st.as_of)`,
    args,
  );
  await db.query(
    `UPDATE holdings h
        SET current_price = n.nav,
            current_value = round(h.shares * n.nav, 2),
            pnl = round(h.shares * n.nav, 2) - h.total_invested
       FROM unnest($2::text[], $3::date[]) AS st(symbol, as_of),
            (SELECT DISTINCT ON (isin) isin, nav_date, nav FROM mf_nav_history ORDER BY isin, nav_date DESC) n
      WHERE h.user_id = $1 AND h.broker_source = 'cas' AND h.product = 'MF' AND h.symbol = st.symbol
        AND n.isin = h.isin AND (st.as_of IS NULL OR n.nav_date >= st.as_of)`,
    args,
  );
}

/**
 * Replace the user's 'cas' holdings from the newest statement of every account
 * CAS covers. holdings allows one row per (user, symbol, source), so a share or
 * scheme held in two accounts or folios becomes one row with the units added
 * up; the notes say where it is held.
 */
export async function rebuildCasHoldings(db: SpendingDb, userId: string): Promise<number> {
  await settleFolios(db, userId);
  await db.query(`DELETE FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [userId]);
  const accounts = await db.query(
    `SELECT account_key, kind, last_import_id::text AS import_id, last_statement_date::text AS as_of, broker_name, client_id, depository
       FROM india_demat_accounts WHERE user_id = $1 AND covered_by = 'cas' ORDER BY kind DESC, id`,
    [userId],
  );

  type Row = { kind: string; isin: string | null; name: string | null; symbol: string | null; exchange: string | null; amfi: string | null; units: string; price: string | null; value: string | null; cost: string | null; folio: string | null; as_of: string | null; statement_date: string | null; unconfirmed: boolean };
  type Agg = {
    symbol: string; kind: string; isin: string | null; name: string | null; exchange: string | null;
    units: number; value: number; cost: number | null; price: number | null;
    accountKey: string; accountName: string; institution: string; places: Set<string>; folios: Set<string>;
    accountTypes: Set<string>;
    /** Date of the newest price among its lots. */
    asOf: string | null;
    /** Oldest statement behind it: the units are only known to be right as of then. */
    statementDate: string | null;
    unconfirmed: boolean;
  };
  const bySymbol = new Map<string, Agg>();

  for (const a of accounts.rows as Array<{ account_key: string; kind: string; import_id: string | null; as_of: string | null; broker_name: string | null; client_id: string | null; depository: string | null }>) {
    let rows: Row[] = [];
    if (a.kind === 'mf_folios') {
      const r = await db.query(
        `SELECT 'MF' AS kind, isin, scheme AS name, NULL AS symbol, NULL AS exchange, amfi_code AS amfi,
                units::text, nav::text AS price, value::text, cost::text, folio, COALESCE(nav_date, as_of)::text AS as_of, as_of::text AS statement_date, unconfirmed
           FROM mf_folios WHERE user_id = $1 AND units > 0 ORDER BY scheme, folio`,
        [userId],
      );
      rows = r.rows as Row[];
    } else if (a.import_id) {
      const r = await db.query(
        `SELECT kind, isin, name, symbol, exchange, amfi_code AS amfi, units::text, price::text, value::text, cost::text, folio, as_of::text, as_of::text AS statement_date, false AS unconfirmed
           FROM cas_positions WHERE import_id = $1::uuid AND user_id = $2 AND account_key = $3 AND units > 0 ORDER BY id`,
        [a.import_id, userId, a.account_key],
      );
      rows = r.rows as Row[];
    }
    const accountName = a.kind === 'mf_folios' ? 'Mutual fund folios' : `${usableBrokerName(a.broker_name) ?? 'Demat account'}${mask(a.client_id)}`.slice(0, 255);
    const institution = a.kind === 'mf_folios' ? 'CAS (mutual funds)' : `CAS (${a.depository ?? 'demat'})`;
    // The kind of account the statement lists the position under.
    const accountType = a.kind === 'mf_folios' ? accountTypeMfFolio() : accountTypeDemat();

    for (const r of rows) {
      const units = Number(r.units);
      if (!(units > 0)) continue;
      const price = r.price != null ? Number(r.price) : null;
      const value = r.value != null ? Number(r.value) : price != null ? units * price : 0;
      // A statement with no cost for a lot (every share and bond; some fund
      // lots) leaves the cost unknown. A cost of 0 is "not reported" too.
      const rawCost = r.cost != null ? Number(r.cost) : null;
      const cost = rawCost != null && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : null;
      const symbol = holdingSymbol(r);
      const agg = bySymbol.get(symbol);
      if (!agg) {
        bySymbol.set(symbol, {
          symbol, kind: r.kind, isin: r.isin, name: r.name, exchange: r.exchange,
          units, value, cost, price,
          accountKey: a.account_key, accountName, institution,
          places: new Set([accountName]), folios: new Set(r.folio ? [r.folio] : []),
          accountTypes: new Set([accountType]),
          asOf: r.as_of ?? a.as_of,
          statementDate: r.statement_date, unconfirmed: r.unconfirmed,
        });
        continue;
      }
      agg.units += units;
      agg.value += value;
      // Cost is only known when every lot reports it.
      agg.cost = agg.cost != null && cost != null ? agg.cost + cost : null;
      // Two lots priced on different days: the newer price is the holding's price.
      const asOf = r.as_of ?? a.as_of;
      if (price != null && (agg.price == null || (asOf ?? '') > (agg.asOf ?? ''))) agg.price = price;
      if ((asOf ?? '') > (agg.asOf ?? '')) agg.asOf = asOf;
      if (r.statement_date && (!agg.statementDate || r.statement_date < agg.statementDate)) agg.statementDate = r.statement_date;
      agg.unconfirmed = agg.unconfirmed || r.unconfirmed;
      agg.places.add(accountName);
      agg.accountTypes.add(accountType);
      if (r.folio) agg.folios.add(r.folio);
    }
  }
  if (bySymbol.size === 0) return 0;

  const portfolioId = await portfolioIdFor(db, userId);
  for (const h of bySymbol.values()) {
    const price = h.price ?? (h.units > 0 ? h.value / h.units : 0);
    // One figure everywhere: the value is units at the holding's price. Lots read from
    // statements of different dates would otherwise add up to a value no price explains.
    const value = h.price != null ? round2(h.units * h.price) : round2(h.value);
    // Unknown cost is stored as average_price 0 with total_invested and pnl
    // NULL (the convention of plaid-integration/cost-basis.js; average_price
    // is NOT NULL). It is never filled in with the current price: that reads
    // as a gain of exactly zero.
    const costKnown = h.cost != null && h.units > 0;
    const avg = costKnown ? (h.cost as number) / h.units : 0;
    const invested = costKnown ? (h.cost as number) : null;
    const several = h.places.size > 1;
    const notes = [
      h.folios.size ? `Folio ${[...h.folios].join(', ')}` : null,
      several ? `Held in ${[...h.places].join('; ')}` : null,
    ].filter(Boolean).join('. ');
    // Keep the link to securities (logo, official name) across re-imports;
    // otherwise it is gone until the next weekday market-data sync.
    let securityId: number | null = null;
    if (h.kind === 'EQ' && h.isin) {
      const sec = await db.query(`SELECT id FROM securities WHERE isin = $1 LIMIT 1`, [h.isin]);
      securityId = (sec.rows[0] as { id: number } | undefined)?.id ?? null;
    }
    await db.query(
      `INSERT INTO holdings
         (user_id, portfolio_id, symbol, company_name, shares, average_price, current_price, currency,
          broker_source, broker_account_id, isin, exchange, product, account_name, institution_name,
          total_invested, current_value, pnl, notes, security_id, account_type,
          statement_date, unconfirmed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'INR', 'cas', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::date, $21)`,
      [
        userId,
        portfolioId,
        h.symbol,
        cleanCasName(h.kind, h.name)?.slice(0, 255) ?? null,
        h.units,
        round2(avg),
        round2(price),
        several ? 'multiple' : h.accountKey,
        h.isin,
        h.kind === 'EQ' ? (h.exchange ?? 'NSE') : null,
        h.kind,
        several ? 'Several CAS accounts' : h.accountName,
        h.institution,
        invested != null ? round2(invested) : null,
        value,
        invested != null ? round2(value - invested) : null,
        notes ? notes.slice(0, 1000) : null,
        securityId,
        mergeAccountTypes([...h.accountTypes]),
        h.statementDate,
        h.unconfirmed,
      ],
    );
  }
  await applyKnownPrices(db, userId, [...bySymbol.values()]);
  return bySymbol.size;
}

export type ApplyResult = { status: 'imported' | 'history'; accounts: number; positions: number; transactions: number };

/** Apply one parsed statement for `userId` inside a transaction. */
export async function applyParsedCas(pool: SpendingPool, userId: string, importId: string, cas: ParsedCas, today: string): Promise<ApplyResult> {
  const asOf = isoOrNull(cas.periodTo) ?? today;
  return withTransaction(pool, async (db) => {
    const touched = new Set<string>();
    let current = false;
    let positions = 0;
    let transactions = 0;

    for (const [index, a] of cas.accounts.entries()) {
      const key = accountKey(a, index);
      const pos = accountPositions(key, a);
      positions += pos.length;
      const row = await upsertAccount(db, userId, key, a, a.equities.map((e) => e.isin));
      await insertPositions(db, userId, importId, asOf, pos);
      const isCurrent = row.lastStatementDate == null || asOf >= row.lastStatementDate;
      if (a.kind === 'mf_folios') {
        const rows = pos
          .filter((p) => p.isin && p.folio)
          .map((p) => ({ folio: p.folio as string, isin: p.isin as string, amc: null, scheme: p.name, amfi: p.amfi, units: p.units, nav: p.price, navDate: null, cost: p.cost, value: p.value }));
        await upsertFolios(db, userId, importId, asOf, rows);
      }
      if (isCurrent) {
        await markCurrent(db, userId, key, asOf, importId);
        current = true;
      }
      touched.add(key);
    }

    if (cas.folios.length > 0) {
      const pos = folioPositions(cas.folios);
      positions += pos.length;
      const row = await upsertAccount(db, userId, MF_FOLIOS_KEY, { kind: 'mf_folios', depository: null, dpId: null, clientId: null, brokerName: null }, []);
      await insertPositions(db, userId, importId, asOf, pos);
      const byKey = new Map(cas.folios.filter((f) => f.isin && f.folio).map((f) => [`${f.folio}|${f.isin}`, f]));
      const rows = pos.map((p) => {
        const f = byKey.get(`${p.folio}|${p.isin}`);
        return { folio: p.folio as string, isin: p.isin as string, amc: f?.amc ?? null, scheme: p.name, amfi: p.amfi, units: p.units, nav: p.price, navDate: isoOrNull(f?.valuationDate), cost: p.cost, value: p.value };
      });
      await upsertFolios(db, userId, importId, asOf, rows);
      transactions = await insertTransactions(db, userId, importId, cas.folios);
      const isCurrent = row.lastStatementDate == null || asOf >= row.lastStatementDate;
      if (isCurrent) {
        await markCurrent(db, userId, MF_FOLIOS_KEY, asOf, importId);
        current = true;
      }
      touched.add(MF_FOLIOS_KEY);
    }

    await rebuildCasHoldings(db, userId);
    return { status: current ? 'imported' : 'history', accounts: touched.size, positions, transactions };
  });
}
