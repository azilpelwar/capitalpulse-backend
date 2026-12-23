/**
 * Does what we read add up to what the statement prints?
 *
 * A depository statement prints each account's value on its summary page. When
 * the rows read do not add up to it, a row was missed or misread. The result
 * is stored on the import (cas_imports.total_check): the statement then proves
 * nothing about holdings it does not list, and the user is told.
 */
import type { SpendingDb } from '../spending/db.js';
import { accountKey } from './apply.js';
import type { ParsedAccount, ParsedCas } from './types.js';

export type TotalCheck = Record<string, { printed: number; read: number; ok: boolean }>;

/** Printed values are rounded per row, so allow one paisa a row and at least one rupee. */
function agrees(printed: number, read: number, rows: number): boolean {
  return Math.abs(printed - read) <= Math.max(1, rows * 0.01);
}

export function checkTotals(accounts: ParsedAccount[]): TotalCheck {
  const out: TotalCheck = {};
  accounts.forEach((a, index) => {
    if (a.reportedValue == null || a.reportedValue === '') return;
    const printed = Number(a.reportedValue);
    if (!Number.isFinite(printed)) return;
    const values = [...a.equities, ...a.mutualFunds, ...a.bonds].map((r) => Number(r.value ?? 0));
    const read = Math.round(values.reduce((sum, v) => sum + (Number.isFinite(v) ? v : 0), 0) * 100) / 100;
    out[accountKey(a, index)] = { printed, read, ok: agrees(printed, read, values.length) };
  });
  return out;
}

export async function saveTotalCheck(db: SpendingDb, importId: string, cas: Pick<ParsedCas, 'accounts'>): Promise<void> {
  await db.query(`UPDATE cas_imports SET total_check = $2::jsonb WHERE id = $1::uuid`, [importId, JSON.stringify(checkTotals(cas.accounts))]);
}
