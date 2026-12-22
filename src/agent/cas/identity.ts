/**
 * The user's PAN (one per CapitalPulse user), optional date of birth and the
 * CAMS mailback password, AES-256-GCM encrypted at rest with the same key as
 * Plaid and Gmail tokens (src/shared/token-crypto.js). docs/INDIA_CAS.md.
 *
 * Never log or return the PAN, DOB or password, except the CAMS password once,
 * right after it is generated, so the user can paste it into the CAMS form.
 */
import { randomInt } from 'node:crypto';
import type { SpendingDb } from '../spending/db.js';
import { decryptToken, encryptToken } from '../tokenCrypto.js';
import type { CasSource } from './types.js';

export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const HOLDS = ['mf', 'demat', 'both', 'unknown'] as const;
export type Holds = (typeof HOLDS)[number];

export type IndiaIdentity = {
  userId: string;
  pan: string;
  panLast4: string;
  /** YYYY-MM-DD */
  dob: string | null;
  camsPassword: string | null;
  holds: Holds;
  gmailBackfillDone: boolean;
};

export function normalizePan(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const pan = value.replace(/\s+/g, '').toUpperCase();
  return PAN_RE.test(pan) ? pan : null;
}

/** A real calendar date between 1900 and today, as YYYY-MM-DD. */
export function normalizeDob(value: unknown, now = new Date()): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  if (d.getUTCFullYear() < 1900 || d.getTime() > now.getTime()) return null;
  return value;
}

export function isHolds(value: unknown): value is Holds {
  return typeof value === 'string' && (HOLDS as readonly string[]).includes(value);
}

export async function loadIdentity(db: SpendingDb, userId: string): Promise<IndiaIdentity | null> {
  const result = await db.query(
    `SELECT user_id, pan_encrypted, pan_last4, dob_encrypted, cams_password_encrypted, holds, gmail_backfill_done
       FROM india_identities WHERE user_id = $1`,
    [userId],
  );
  const r = result.rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    userId,
    pan: await decryptToken(String(r.pan_encrypted)),
    panLast4: String(r.pan_last4),
    dob: r.dob_encrypted ? await decryptToken(String(r.dob_encrypted)) : null,
    camsPassword: r.cams_password_encrypted ? await decryptToken(String(r.cams_password_encrypted)) : null,
    holds: isHolds(r.holds) ? r.holds : 'unknown',
    gmailBackfillDone: r.gmail_backfill_done === true,
  };
}

/**
 * Remove everything CAS import stored for a user (identity optional), so a
 * changed PAN never mixes two people's data.
 */
export async function deleteCasData(db: SpendingDb, userId: string, opts: { keepIdentity?: boolean } = {}): Promise<void> {
  await db.query(`DELETE FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [userId]);
  await db.query(`DELETE FROM mf_transactions WHERE user_id = $1`, [userId]);
  await db.query(`DELETE FROM mf_folios WHERE user_id = $1`, [userId]);
  await db.query(`DELETE FROM india_demat_accounts WHERE user_id = $1`, [userId]);
  await db.query(`DELETE FROM cas_imports WHERE user_id = $1`, [userId]);
  if (!opts.keepIdentity) await db.query(`DELETE FROM india_identities WHERE user_id = $1`, [userId]);
}

/** Save PAN / DOB / holdings type. A different PAN than before resets all CAS data. */
export async function saveIdentity(
  db: SpendingDb,
  userId: string,
  input: { pan: string; dob?: string | null | undefined; holds?: Holds | undefined },
): Promise<{ panChanged: boolean }> {
  const existing = await loadIdentity(db, userId);
  const panChanged = existing != null && existing.pan !== input.pan;
  if (panChanged) {
    await deleteCasData(db, userId, { keepIdentity: true });
  }
  const dob = input.dob === undefined ? existing?.dob ?? null : input.dob;
  await db.query(
    `INSERT INTO india_identities (user_id, pan_encrypted, pan_last4, dob_encrypted, holds)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id) DO UPDATE
        SET pan_encrypted = EXCLUDED.pan_encrypted,
            pan_last4 = EXCLUDED.pan_last4,
            dob_encrypted = EXCLUDED.dob_encrypted,
            holds = EXCLUDED.holds,
            cams_password_encrypted = CASE WHEN $6 THEN NULL ELSE india_identities.cams_password_encrypted END,
            gmail_backfill_done = CASE WHEN $6 THEN false ELSE india_identities.gmail_backfill_done END,
            updated_at = now()`,
    [
      userId,
      await encryptToken(input.pan),
      input.pan.slice(-4),
      dob ? await encryptToken(dob) : null,
      input.holds ?? existing?.holds ?? 'unknown',
      panChanged,
    ],
  );
  if (!panChanged && existing) {
    // A statement that failed with the old details may open now.
    await db.query(
      `DELETE FROM cas_imports WHERE user_id = $1 AND source = 'gmail' AND status IN ('not_mine', 'wrong_password')`,
      [userId],
    );
  }
  return { panChanged };
}

const DIGITS = '23456789';
const LOWER = 'abcdefghjkmnpqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
/**
 * CAMS blocks paste, so the password is typed by hand: no look-alikes
 * (I/l/i/1, O/o/0). Specials only @ and #, the plainest of the ones CAMS allows.
 */
const GEN_SPECIALS = '@#';

/**
 * A password CAMS accepts: 8-15 characters, starts with a letter, at least one
 * capital, one digit and one of @ # $ * _ (camsonline.com form hint, Dec 2026).
 * Shape: capital, 3 lowercase, special, 2 digits, 3 lowercase/digits = 10 chars,
 * so it also has a lowercase letter and never ends in a special.
 */
export function generateCamsPassword(rand: (max: number) => number = randomInt): string {
  const pick = (set: string) => set[rand(set.length)] as string;
  const out = [pick(UPPER), pick(LOWER), pick(LOWER), pick(LOWER), pick(GEN_SPECIALS), pick(DIGITS), pick(DIGITS)];
  for (let i = 0; i < 3; i += 1) out.push(pick(LOWER + DIGITS));
  return out.join('');
}

export function isValidCamsPassword(p: string): boolean {
  return (
    p.length >= 8 &&
    p.length <= 15 &&
    /^[A-Za-z]/.test(p) &&
    /[A-Z]/.test(p) &&
    /[0-9]/.test(p) &&
    /[@#$*_]/.test(p) &&
    /^[A-Za-z0-9@#$*_]+$/.test(p)
  );
}

export async function setCamsPassword(db: SpendingDb, userId: string, password: string): Promise<void> {
  await db.query(
    `UPDATE india_identities SET cams_password_encrypted = $2, updated_at = now() WHERE user_id = $1`,
    [userId, await encryptToken(password)],
  );
  // CAMS / KFintech statements that did not open before may open with this password.
  await db.query(
    `DELETE FROM cas_imports WHERE user_id = $1 AND source = 'gmail' AND status = 'wrong_password'`,
    [userId],
  );
}

export type PasswordCandidate = { label: 'upload' | 'pan' | 'pan_dob' | 'cams'; value: string };

function ddmmyyyy(iso: string): string {
  return `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;
}

/**
 * Passwords to try, most likely first. Depository CAS (CDSL/NSDL): PAN in
 * capitals per both FAQs; some statements are reported to use PAN + DOB.
 * CAMS / KFintech: the password typed on their form.
 */
export function passwordCandidates(id: IndiaIdentity, source: CasSource, uploadPassword?: string | null): PasswordCandidate[] {
  const pan: PasswordCandidate = { label: 'pan', value: id.pan };
  const panDob: PasswordCandidate[] = id.dob ? [{ label: 'pan_dob', value: `${id.pan}${ddmmyyyy(id.dob)}` }] : [];
  const cams: PasswordCandidate[] = id.camsPassword ? [{ label: 'cams', value: id.camsPassword }] : [];
  const given: PasswordCandidate[] = uploadPassword ? [{ label: 'upload', value: uploadPassword }] : [];
  const ordered =
    source === 'depository'
      ? [pan, ...panDob]
      : source === 'rta'
        ? [...cams, pan, ...panDob]
        : [...given, pan, ...panDob, ...cams];
  const seen = new Set<string>();
  return ordered.filter((c) => (seen.has(c.value) ? false : (seen.add(c.value), true)));
}
