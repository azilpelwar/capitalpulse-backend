/**
 * Which stored folio rows count today.
 *
 * One folio can reach us several times: CDSL prints "12345678/0", CAMS prints
 * "12345678 / 0", some statements print only "12345678", and an old statement
 * can be imported after a newer one. mf_folios keeps a row per written form,
 * so before holdings are built the stored rows are settled against each other.
 * Different folios always add up.
 */
import type { SpendingDb } from '../spending/db.js';

type FolioRow = { folio: string; isin: string; units: string; as_of: string; unconfirmed: boolean };

/** "12345678 / 0", "12345678/0" and "12345678" -> base "12345678", no suffix. */
export function folioParts(written: string): { base: string; suffix: string } {
  const [base = '', ...rest] = written.toUpperCase().split('/').map((p) => p.replace(/[^A-Z0-9]/g, ''));
  const suffix = rest.join('/');
  return { base, suffix: /^0*$/.test(suffix) ? '' : suffix };
}

/**
 * A key per written folio, the same for two forms of one folio. A form with
 * no suffix is the suffixed folio of the same fund and base number when there
 * is exactly one; two different suffixes stay two folios.
 */
export function folioKeys(rows: Array<{ folio: string; isin: string }>): (row: { folio: string; isin: string }) => string {
  const suffixes = new Map<string, Set<string>>();
  for (const r of rows) {
    const { base, suffix } = folioParts(r.folio);
    const id = `${r.isin}|${base}`;
    if (!suffixes.has(id)) suffixes.set(id, new Set());
    if (suffix) suffixes.get(id)?.add(suffix);
  }
  return (r) => {
    const { base, suffix } = folioParts(r.folio);
    const id = `${r.isin}|${base}`;
    const known = suffixes.get(id);
    return `${id}|${suffix || (known?.size === 1 ? [...known][0] : '')}`;
  };
}

/**
 * Decide, from what is stored and not from the order statements arrived in,
 * which folio rows count. A row goes to 0 units only with proof:
 *   - another row of the same folio is newer (or the same row, written differently);
 *   - a transaction dated after it closes the folio at 0 units;
 *   - a newer complete statement does not list it. Only a depository statement
 *     is complete (a CAMS / KFintech one, which has a cas_type, can be for
 *     chosen fund houses), and only when its rows add up to the total printed
 *     on it (cas_imports.total_check), so a badly read statement removes nothing.
 * A row that a newer statement leaves out without such proof stays counted and
 * is marked unconfirmed. Returns how many rows changed.
 */
export async function settleFolios(db: SpendingDb, userId: string): Promise<number> {
  const stored = (await db.query(
    `SELECT folio, isin, units::text, as_of::text, unconfirmed FROM mf_folios WHERE user_id = $1`,
    [userId],
  )).rows as FolioRow[];
  if (stored.length === 0) return 0;

  // Every statement with folios: its date, whether it proves absence, and what it lists.
  const listedRows = (await db.query(
    `SELECT p.import_id::text AS id, p.as_of::text AS as_of, p.folio, p.isin,
            (i.cas_type IS NULL AND COALESCE(i.total_check -> 'mf-folios' ->> 'ok', 'false') = 'true') AS complete
       FROM cas_positions p JOIN cas_imports i ON i.id = p.import_id
      WHERE p.user_id = $1 AND p.account_key = 'mf-folios' AND p.folio IS NOT NULL AND p.isin IS NOT NULL`,
    [userId],
  )).rows as Array<{ id: string; as_of: string; folio: string; isin: string; complete: boolean }>;
  const closed = (await db.query(
    `SELECT DISTINCT ON (folio, isin) folio, isin, txn_date::text AS d, balance::text AS balance
       FROM mf_transactions WHERE user_id = $1 AND balance IS NOT NULL
      ORDER BY folio, isin, txn_date DESC, id DESC`,
    [userId],
  )).rows as Array<{ folio: string; isin: string; d: string; balance: string }>;

  const keyOf = folioKeys([...stored, ...listedRows, ...closed]);
  const statements = new Map<string, { asOf: string; complete: boolean; keys: Set<string> }>();
  for (const r of listedRows) {
    let st = statements.get(r.id);
    if (!st) statements.set(r.id, (st = { asOf: r.as_of, complete: r.complete, keys: new Set() }));
    st.keys.add(keyOf(r));
  }
  const lastBalance = new Map<string, { d: string; zero: boolean }>();
  for (const t of closed) {
    const key = keyOf(t);
    const known = lastBalance.get(key);
    if (!known || t.d > known.d) lastBalance.set(key, { d: t.d, zero: Number(t.balance) === 0 });
  }

  // Newest first; on the same date a row with units wins over one already set to 0.
  const order = [...stored].sort((a, b) =>
    b.as_of.localeCompare(a.as_of) || Number(Number(b.units) > 0) - Number(Number(a.units) > 0) || a.folio.localeCompare(b.folio));
  const seen = new Set<string>();
  const changed: Array<FolioRow & { zero: boolean; flag: boolean }> = [];
  for (const row of order) {
    const key = keyOf(row);
    const repeat = seen.has(key);
    seen.add(key);
    if (!(Number(row.units) > 0)) continue;
    const leftOut = [...statements.values()].filter((s) => s.asOf > row.as_of && !s.keys.has(key));
    const last = lastBalance.get(key);
    const zero = repeat || (last != null && last.zero && last.d > row.as_of) || leftOut.some((s) => s.complete);
    const flag = !zero && leftOut.length > 0;
    if (zero || flag !== row.unconfirmed) changed.push({ ...row, zero, flag });
  }
  if (changed.length === 0) return 0;
  await db.query(
    `UPDATE mf_folios f
        SET units = CASE WHEN s.zero THEN 0 ELSE f.units END, value = CASE WHEN s.zero THEN 0 ELSE f.value END,
            unconfirmed = s.flag, updated_at = now()
       FROM unnest($2::text[], $3::text[], $4::boolean[], $5::boolean[]) AS s(folio, isin, zero, flag)
      WHERE f.user_id = $1 AND f.folio = s.folio AND f.isin = s.isin`,
    [userId, changed.map((r) => r.folio), changed.map((r) => r.isin), changed.map((r) => r.zero), changed.map((r) => r.flag)],
  );
  return changed.length;
}
