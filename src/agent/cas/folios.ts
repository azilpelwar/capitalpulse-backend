/**
 * Which stored folio rows count today.
 *
 * One folio can reach us several times: CDSL prints "12345678/0", CAMS prints
 * "12345678 / 0", some statements print only "12345678", and an old statement
 * can be imported after a newer one. mf_folios keeps a row per written form,
 * so before holdings are built every row that is not the newest word on its
 * folio is set to 0 units. Different folios always add up.
 */
import type { SpendingDb } from '../spending/db.js';

type FolioRow = { folio: string; isin: string; units: string; as_of: string };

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
 * Set the units of superseded rows to 0:
 *   - an older or repeated row of a folio another row already covers;
 *   - a folio last seen before the newest complete statement that does not
 *     list it, so it was fully redeemed by then. Only a depository statement
 *     is complete: a CAMS / KFintech one (it has a cas_type) can be for
 *     chosen fund houses only.
 * Uses what is stored, not the order statements arrived in. Returns how many
 * rows were set to 0.
 */
export async function settleFolios(db: SpendingDb, userId: string): Promise<number> {
  const stored = (await db.query(
    `SELECT folio, isin, units::text, as_of::text FROM mf_folios WHERE user_id = $1`,
    [userId],
  )).rows as FolioRow[];
  if (stored.length === 0) return 0;

  const complete = (await db.query(
    `SELECT p.folio, p.isin, p.as_of::text AS as_of
       FROM cas_positions p
      WHERE p.user_id = $1 AND p.account_key = 'mf-folios' AND p.folio IS NOT NULL AND p.isin IS NOT NULL
        AND p.import_id = (
          SELECT q.import_id FROM cas_positions q JOIN cas_imports i ON i.id = q.import_id
           WHERE q.user_id = $1 AND q.account_key = 'mf-folios' AND i.cas_type IS NULL
           ORDER BY q.as_of DESC, i.created_at DESC, q.import_id LIMIT 1)`,
    [userId],
  )).rows as Array<{ folio: string; isin: string; as_of: string }>;

  const keyOf = folioKeys([...stored, ...complete]);
  const listed = new Set(complete.map(keyOf));
  const completeAsOf = complete[0]?.as_of ?? null;

  // Newest first; on the same date a row with units wins over one already set to 0.
  const order = [...stored].sort((a, b) =>
    b.as_of.localeCompare(a.as_of) || Number(Number(b.units) > 0) - Number(Number(a.units) > 0) || a.folio.localeCompare(b.folio));
  const seen = new Set<string>();
  const superseded: FolioRow[] = [];
  for (const row of order) {
    const key = keyOf(row);
    const repeat = seen.has(key);
    seen.add(key);
    const redeemed = completeAsOf != null && row.as_of < completeAsOf && !listed.has(key);
    if ((repeat || redeemed) && Number(row.units) > 0) superseded.push(row);
  }
  if (superseded.length === 0) return 0;
  await db.query(
    `UPDATE mf_folios f SET units = 0, value = 0, updated_at = now()
       FROM unnest($2::text[], $3::text[]) AS s(folio, isin)
      WHERE f.user_id = $1 AND f.folio = s.folio AND f.isin = s.isin`,
    [userId, superseded.map((r) => r.folio), superseded.map((r) => r.isin)],
  );
  return superseded.length;
}
