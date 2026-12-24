/**
 * Parse one statement PDF for one user and record the outcome on its
 * cas_imports row. Shared by the Gmail import and uploads.
 */
import type { SpendingPool } from '../spending/db.js';
import { applyParsedCas } from './apply.js';
import { passwordCandidates, type IndiaIdentity } from './identity.js';
import type { CasParser } from './parserClient.js';
import { saveTotalCheck } from './totals.js';
import type { CasSource } from './types.js';

/** Base64 of the PDF plus passwords must fit Lambda's 6 MB invoke payload. CAS PDFs are usually under 1 MB. */
export const MAX_CAS_PDF_BYTES = 4_000_000;

export type ImportStatus = 'imported' | 'history' | 'not_mine' | 'wrong_password' | 'not_cas' | 'failed';

export async function processCasPdf(
  pool: SpendingPool,
  parser: CasParser,
  args: {
    importId: string;
    identity: IndiaIdentity;
    pdf: Buffer;
    source: CasSource;
    uploadPassword?: string | null;
    today: string;
  },
): Promise<ImportStatus> {
  const { importId, identity, pdf, source } = args;
  const setStatus = (status: ImportStatus, extra: { error?: string | null } = {}) =>
    pool.query(
      `UPDATE cas_imports SET status = $2, error_code = $3, pdf = NULL, upload_password_encrypted = NULL, updated_at = now()
        WHERE id = $1::uuid`,
      [importId, status, extra.error ?? null],
    );

  if (pdf.length === 0 || pdf.length > MAX_CAS_PDF_BYTES || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    await setStatus('not_cas', { error: 'NOT_A_PDF' });
    return 'not_cas';
  }

  const candidates = passwordCandidates(identity, source, args.uploadPassword);
  let result;
  try {
    result = await parser({ pdf, passwords: candidates.map((c) => c.value), pan: identity.pan });
  } catch (error) {
    console.error('cas parser call failed', { name: (error as Error)?.name });
    await setStatus('failed', { error: 'PARSER_UNAVAILABLE' });
    return 'failed';
  }

  if (!result.ok) {
    // A depository CAS that opens with neither the user's PAN nor PAN + DOB
    // belongs to another investor who shares the inbox (an HUF, a spouse).
    const status: ImportStatus =
      result.error === 'wrong_password'
        ? source === 'depository'
          ? 'not_mine'
          : 'wrong_password'
        : result.error === 'not_cas'
          ? 'not_cas'
          : 'failed';
    await setStatus(status, { error: result.error.toUpperCase().slice(0, 40) });
    return status;
  }

  await pool.query(
    `UPDATE cas_imports
        SET issuer = $2, cas_type = $3, period_from = $4::date, period_to = $5::date, password_used = $6,
            warnings = $7, skipped_other_investor = $8, updated_at = now()
      WHERE id = $1::uuid`,
    [
      importId,
      String(result.issuer).slice(0, 10),
      result.casType ? String(result.casType).slice(0, 10) : null,
      /^\d{4}-\d{2}-\d{2}$/.test(result.periodFrom ?? '') ? result.periodFrom : null,
      /^\d{4}-\d{2}-\d{2}$/.test(result.periodTo ?? '') ? result.periodTo : null,
      candidates[result.passwordIndex]?.label ?? null,
      result.warnings,
      result.skippedOtherInvestor,
    ],
  );

  if (result.accounts.length === 0 && result.folios.length === 0) {
    await setStatus(result.skippedOtherInvestor > 0 ? 'not_mine' : 'imported');
    return result.skippedOtherInvestor > 0 ? 'not_mine' : 'imported';
  }

  // Before applying: what a statement leaves out counts only when its totals add up.
  await saveTotalCheck(pool, importId, result);

  try {
    const applied = await applyParsedCas(pool, identity.userId, importId, result, args.today);
    await pool.query(
      `UPDATE cas_imports SET status = $2, accounts_count = $3, positions_count = $4, error_code = NULL,
              pdf = NULL, upload_password_encrypted = NULL, updated_at = now()
        WHERE id = $1::uuid`,
      [importId, applied.status, applied.accounts, applied.positions],
    );
    return applied.status;
  } catch (error) {
    console.error('cas apply failed', { name: (error as Error)?.name });
    await setStatus('failed', { error: 'APPLY_FAILED' });
    return 'failed';
  }
}
