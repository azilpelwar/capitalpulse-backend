/**
 * Statement imports: any number of files dropped together, shown before
 * anything is saved, applied as one, and undoable as one.
 *
 *   draft      files are being added and read; questions may be open
 *   previewing the worker is working out what the import would do
 *   ready      `preview` holds that answer
 *   applying   the worker is saving it
 *   applied    saved; `result` holds what happened
 *   undone     taken back out
 *
 * A file holds one or more accounts ("parts"). Each part needs a bank, a
 * currency and a kind of account (accountKinds.ts). The kind is taken from the
 * statement when it says so, or from the account when it was imported before.
 * Otherwise the part is held and the user is asked: nothing is guessed. The
 * answer is stored on the account, so it is asked once.
 *
 * The preview is not an estimate. It runs the real import, matching included,
 * inside a transaction that is rolled back, and reports what it did.
 *
 * Only bank, card and credit line statements add transactions. A loan's own
 * statement adds nothing (the payment already counts once, where it leaves
 * the paying account), and investment statements are recognised and kept out
 * of spending.
 */
import {
  isKnownKind,
  kindFromText,
  loadAccountKinds,
  suggestKindFromRows,
  treatmentOf,
  type AccountKind,
  type Treatment,
} from './accountKinds.js';
import { normalizeMerchantKey } from './categories.js';
import type { SpendingDb, SpendingPool } from './db.js';
import { dayNumber, PAYMENT_DAY_GAP, reconcileUser, wordOverlap } from './reconcile.js';
import { settledByNeighbours, type ChainPart } from './balanceChain.js';
import { loadOwnMoneyHints } from './ownMoney.js';
import { statementSpendKind } from './statementKind.js';
import {
  dateRange,
  insertStatementRows,
  MAX_STATEMENT_ROWS,
  resolveAccount,
  type PdfStatement,
  type StatementAccountInput,
  type StatementRow,
} from './statements.js';

export const MAX_IMPORT_FILES = 60;
/** Treatments whose statements add transactions. */
const IMPORTED: readonly Treatment[] = ['bank', 'card', 'credit_line'];

export type ImportStatus = 'draft' | 'previewing' | 'ready' | 'applying' | 'applied' | 'undone';

/** One account found in a file, as the reader (browser for CSV, model for PDF) reports it. */
export type DetectedAccount = {
  bankName: string | null;
  /** A kind the file settles (a known bank export, a statement that names it). */
  kind: string | null;
  /** The file itself names the kind; false for a reader's inference. */
  kindStated: boolean;
  /** Words from the file that describe the account ("Credit Line", "Visa Infinite"). */
  kindText: string | null;
  last4: string | null;
  currency: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  balanceCheck: 'match' | 'mismatch' | 'unknown' | null;
  balanceDifference: number | null;
  /** The printed balances as read, when the reader gives them. */
  openingBalance?: number | null;
  closingBalance?: number | null;
  rows: StatementRow[];
};

const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export const isUuid = uuid;

/** Start an import. Old drafts and their rows are dropped after 7 days. */
export async function createImport(db: SpendingDb, userId: string): Promise<string> {
  await db.query(
    `DELETE FROM statement_imports
      WHERE user_id = $1 AND status IN ('draft', 'previewing', 'ready') AND updated_at < now() - interval '7 days'`,
    [userId],
  );
  const r = await db.query(`INSERT INTO statement_imports (user_id) VALUES ($1) RETURNING id::text AS id`, [userId]);
  return String((r.rows[0] as { id: string }).id);
}

type ImportRow = { id: string; status: ImportStatus };

async function loadImport(db: SpendingDb, userId: string, importId: string, lock = false): Promise<ImportRow | null> {
  const r = await db.query(
    `SELECT id::text AS id, status FROM statement_imports WHERE id = $1::uuid AND user_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [importId, userId],
  );
  const row = r.rows[0] as { id: string; status: string } | undefined;
  return row ? { id: row.id, status: row.status as ImportStatus } : null;
}

/** A change to a draft makes any preview stale. */
async function touchDraft(db: SpendingDb, importId: string): Promise<void> {
  await db.query(
    `UPDATE statement_imports SET status = 'draft', preview = NULL, error_code = NULL, updated_at = now()
      WHERE id = $1::uuid AND status IN ('draft', 'previewing', 'ready')`,
    [importId],
  );
}

const EDITABLE = new Set<ImportStatus>(['draft', 'previewing', 'ready']);

export type AddFileResult = { ok: true; fileId: string } | { ok: false; code: 'NOT_FOUND' | 'NOT_EDITABLE' | 'TOO_MANY_FILES' };

async function newFile(
  db: SpendingDb,
  userId: string,
  importId: string,
  fileName: string,
  format: 'csv' | 'pdf',
  pdf: Buffer | null,
): Promise<AddFileResult> {
  const imp = await loadImport(db, userId, importId);
  if (!imp) return { ok: false, code: 'NOT_FOUND' };
  if (!EDITABLE.has(imp.status)) return { ok: false, code: 'NOT_EDITABLE' };
  const count = await db.query(`SELECT count(*)::int AS n FROM statement_import_files WHERE import_id = $1::uuid`, [importId]);
  if (Number((count.rows[0] as { n: number }).n) >= MAX_IMPORT_FILES) return { ok: false, code: 'TOO_MANY_FILES' };
  const r = await db.query(
    `INSERT INTO statement_import_files (import_id, user_id, file_name, format, status, pdf)
     VALUES ($1::uuid, $2, $3, $4, $5, $6) RETURNING id::text AS id`,
    [importId, userId, fileName.slice(0, 200), format, pdf ? 'queued' : 'read', pdf],
  );
  await touchDraft(db, importId);
  return { ok: true, fileId: String((r.rows[0] as { id: string }).id) };
}

type KnownAccount = { id: string; bankName: string; kind: string | null; last4: string | null; currency: string };

async function loadSpendingAccounts(db: SpendingDb, userId: string): Promise<KnownAccount[]> {
  const r = await db.query(
    `SELECT id, bank_name, account_type, account_number_last4, currency
       FROM bank_accounts
      WHERE user_id = $1 AND is_active = true AND source_metadata->>'feature' = 'spending'
      ORDER BY created_at, id`,
    [userId],
  );
  return (r.rows as Array<Record<string, unknown>>).map((a) => ({
    id: String(a.id),
    bankName: String(a.bank_name ?? ''),
    kind: a.account_type == null ? null : String(a.account_type),
    last4: a.account_number_last4 == null ? null : String(a.account_number_last4),
    currency: String(a.currency ?? '').toUpperCase(),
  }));
}

/**
 * The account already in CapitalPulse that a detected account is: the same
 * last 4 digits and currency, and the same bank when more than one fits.
 * Without the digits nothing is assumed.
 */
export function matchKnownAccount(
  accounts: readonly KnownAccount[],
  found: { bankName: string | null; last4: string | null; currency: string | null },
): KnownAccount | null {
  if (!found.last4) return null;
  const same = accounts.filter((a) => a.last4 === found.last4 && (!found.currency || a.currency === found.currency));
  if (same.length <= 1) return same[0] ?? null;
  const named = same.filter((a) => found.bankName && wordOverlap(a.bankName, found.bankName).shared > 0);
  return named.length === 1 ? named[0]! : null;
}

/** Store the accounts found in a file, settling each one's kind where the file or the account does. */
async function addParts(
  db: SpendingDb,
  userId: string,
  importId: string,
  fileId: string,
  accounts: readonly DetectedAccount[],
): Promise<void> {
  const kinds = await loadAccountKinds(db);
  const known = await loadSpendingAccounts(db, userId);
  for (const a of accounts) {
    const match = matchKnownAccount(known, a);
    const stated = a.kindStated && isKnownKind(a.kind, kinds) ? a.kind : kindFromText(a.kindText, kinds);
    let kind: string | null = null;
    let source: string | null = null;
    if (match && isKnownKind(match.kind, kinds)) [kind, source] = [match.kind, 'remembered'];
    else if (stated) [kind, source] = [stated, 'file'];
    const suggestion = kind ? null : isKnownKind(a.kind, kinds) ? a.kind : suggestKindFromRows(a.rows);
    const range = a.rows.length > 0 ? dateRange(a.rows) : null;
    const printed = Boolean(a.periodFrom && a.periodTo);
    const from = a.periodFrom ?? range?.from ?? null;
    const to = a.periodTo ?? range?.to ?? null;
    if (!from || !to) continue;
    await db.query(
      `INSERT INTO statement_import_parts
         (import_id, file_id, user_id, bank_name, kind, kind_source, kind_suggestion, last4, currency,
          period_from, period_to, period_printed, balance_check, balance_difference, row_count, rows, target_account_id,
          opening_balance, closing_balance)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10::date, $11::date, $12, $13, $14, $15, $16::jsonb, $17, $18, $19)`,
      [
        importId,
        fileId,
        userId,
        (a.bankName ?? match?.bankName ?? null)?.slice(0, 100) ?? null,
        kind,
        source,
        suggestion,
        a.last4,
        a.currency ?? match?.currency ?? null,
        from,
        to,
        printed,
        a.balanceCheck,
        a.balanceDifference,
        a.rows.length,
        JSON.stringify(a.rows),
        match?.id ?? null,
        a.openingBalance ?? null,
        a.closingBalance ?? null,
      ],
    );
  }
}

/** A CSV the browser has already read into accounts and rows. */
export async function addCsvFile(
  db: SpendingDb,
  userId: string,
  importId: string,
  fileName: string,
  accounts: readonly DetectedAccount[],
): Promise<AddFileResult> {
  const file = await newFile(db, userId, importId, fileName, 'csv', null);
  if (file.ok) await addParts(db, userId, importId, file.fileId, accounts);
  return file;
}

/** A PDF, queued for the reader (readPdfFile). */
export function addPdfFile(db: SpendingDb, userId: string, importId: string, fileName: string, pdf: Buffer): Promise<AddFileResult> {
  return newFile(db, userId, importId, fileName, 'pdf', pdf);
}

export type PdfReader = (pdf: Buffer, kinds: readonly AccountKind[]) => Promise<{ statement: PdfStatement | null; errorCode?: string }>;

/**
 * Asked before a PDF is read: may this user's file be read now? A refusal
 * gives the time it may be tried again (ISO 8601).
 */
export type ReadGate = (userId: string) => Promise<{ ok: true } | { ok: false; resetAt: string }>;

/**
 * Worker: read one queued PDF into parts. Once the file is claimed, its
 * bytes are cleared whatever happens. A file the gate refuses is not claimed:
 * it stays queued with its bytes, marked paused until the time the gate gave.
 */
export async function readPdfFile(db: SpendingDb, fileId: string, read: PdfReader, gate?: ReadGate): Promise<void> {
  if (gate) {
    const owner = await db.query(`SELECT user_id FROM statement_import_files WHERE id = $1::uuid AND status = 'queued'`, [fileId]);
    const userId = (owner.rows[0] as { user_id: string } | undefined)?.user_id;
    if (!userId) return;
    const allowed = await gate(userId);
    if (!allowed.ok) {
      await db.query(
        `UPDATE statement_import_files SET paused_until = $2::timestamptz, updated_at = now() WHERE id = $1::uuid AND status = 'queued'`,
        [fileId, allowed.resetAt],
      );
      return;
    }
  }
  const claimed = await db.query(
    `UPDATE statement_import_files SET status = 'reading', paused_until = NULL, updated_at = now()
      WHERE id = $1::uuid AND status = 'queued'
      RETURNING pdf, user_id, import_id::text AS import_id`,
    [fileId],
  );
  const row = claimed.rows[0] as { pdf: Buffer | null; user_id: string; import_id: string } | undefined;
  if (!row?.pdf) return;
  const finish = (status: 'read' | 'error', code: string | null) =>
    db.query(
      `UPDATE statement_import_files SET status = $2, error_code = $3, pdf = NULL, updated_at = now() WHERE id = $1::uuid`,
      [fileId, status, code],
    );
  try {
    const kinds = await loadAccountKinds(db);
    const { statement, errorCode } = await read(Buffer.from(row.pdf), kinds);
    if (!statement) {
      await finish('error', errorCode ?? 'NO_TRANSACTIONS');
    } else if (statement.notStatement) {
      await finish('error', 'NOT_STATEMENT');
    } else {
      await addParts(
        db,
        row.user_id,
        row.import_id,
        fileId,
        statement.accounts.map((a) => ({
          bankName: a.bankName,
          kind: a.accountType,
          kindStated: a.kindStated,
          kindText: null,
          last4: a.last4,
          currency: a.currency,
          periodFrom: a.periodFrom,
          periodTo: a.periodTo,
          balanceCheck: a.check.status,
          balanceDifference: a.check.difference,
          openingBalance: a.openingBalance ?? null,
          closingBalance: a.closingBalance ?? null,
          rows: a.rows,
        })),
      );
      await finish('read', null);
    }
  } catch (error) {
    console.error('statement file read failed', { fileId, name: (error as Error)?.name });
    await finish('error', 'READ_FAILED');
  }
  await touchDraft(db, row.import_id);
}

/**
 * Paused files whose wait is over: cleared to plain queued and returned, so
 * the caller can start reading them again.
 */
export async function resumePausedFiles(db: SpendingDb, userId: string, importId: string): Promise<string[]> {
  const r = await db.query(
    `UPDATE statement_import_files SET paused_until = NULL, updated_at = now()
      WHERE import_id = $1::uuid AND user_id = $2 AND status = 'queued' AND paused_until IS NOT NULL AND paused_until <= now()
      RETURNING id::text AS id`,
    [importId, userId],
  );
  return (r.rows as Array<{ id: string }>).map((f) => f.id);
}

export async function removeFile(db: SpendingDb, userId: string, importId: string, fileId: string): Promise<boolean> {
  const imp = await loadImport(db, userId, importId);
  if (!imp || !EDITABLE.has(imp.status)) return false;
  const r = await db.query(
    `DELETE FROM statement_import_files WHERE id = $1::uuid AND import_id = $2::uuid AND user_id = $3 RETURNING id`,
    [fileId, importId, userId],
  );
  if (r.rows.length > 0) await touchDraft(db, importId);
  return r.rows.length > 0;
}

export type PartAnswer = {
  kind?: string;
  bankName?: string;
  last4?: string | null;
  currency?: string;
  /** An existing account to import into; null lets it be matched or created. */
  targetAccountId?: string | null;
  skipped?: boolean;
};

/** The user's answer for one account of the import (all the parts listed). */
export async function answerParts(
  db: SpendingDb,
  userId: string,
  importId: string,
  partIds: readonly string[],
  answer: PartAnswer,
): Promise<'ok' | 'NOT_FOUND' | 'NOT_EDITABLE' | 'INVALID'> {
  const imp = await loadImport(db, userId, importId);
  if (!imp) return 'NOT_FOUND';
  if (!EDITABLE.has(imp.status)) return 'NOT_EDITABLE';
  if (partIds.length === 0 || !partIds.every(uuid)) return 'INVALID';
  if (answer.kind !== undefined && !isKnownKind(answer.kind, await loadAccountKinds(db))) return 'INVALID';
  if (answer.targetAccountId) {
    const owned = (await loadSpendingAccounts(db, userId)).some((a) => a.id === answer.targetAccountId);
    if (!owned) return 'INVALID';
  }
  const sets: string[] = [];
  const values: unknown[] = [importId, userId, partIds];
  const set = (sql: string, value: unknown) => {
    values.push(value);
    sets.push(sql.replace('?', `$${values.length}`));
  };
  if (answer.kind !== undefined) {
    set('kind = ?', answer.kind);
    sets.push(`kind_source = 'user'`);
  }
  if (answer.bankName !== undefined) set('bank_name = ?', answer.bankName.trim().slice(0, 100));
  if (answer.last4 !== undefined) set('last4 = ?', answer.last4);
  if (answer.currency !== undefined) set('currency = ?', answer.currency.toUpperCase());
  if (answer.targetAccountId !== undefined) set('target_account_id = ?', answer.targetAccountId);
  if (answer.skipped !== undefined) set('skipped = ?', answer.skipped);
  if (sets.length === 0) return 'INVALID';
  const r = await db.query(
    `UPDATE statement_import_parts SET ${sets.join(', ')}
      WHERE import_id = $1::uuid AND user_id = $2 AND id = ANY($3::uuid[]) RETURNING id`,
    values,
  );
  if (r.rows.length === 0) return 'NOT_FOUND';
  await touchDraft(db, importId);
  return 'ok';
}

// ---------------------------------------------------------------------------
// The view: files, the accounts found, and what is still open
// ---------------------------------------------------------------------------

type PartRow = {
  id: string;
  fileId: string;
  bankName: string | null;
  kind: string | null;
  kindSource: string | null;
  kindSuggestion: string | null;
  last4: string | null;
  currency: string | null;
  from: string;
  to: string;
  printed: boolean;
  balanceCheck: string | null;
  balanceDifference: number | null;
  openingBalance: number | null;
  closingBalance: number | null;
  fileName: string;
  rowCount: number;
  targetAccountId: string | null;
  accountId: string | null;
  skipped: boolean;
  rows?: StatementRow[] | undefined;
};

async function loadParts(db: SpendingDb, userId: string, importId: string, withRows = false): Promise<PartRow[]> {
  const r = await db.query(
    `SELECT p.id::text AS id, p.file_id::text AS file_id, p.bank_name, p.kind, p.kind_source, p.kind_suggestion, p.last4, p.currency,
            p.period_from::text AS period_from, p.period_to::text AS period_to, p.period_printed, p.balance_check, p.balance_difference, f.file_name, p.row_count,
            p.opening_balance, p.closing_balance, p.target_account_id, p.account_id, p.skipped${withRows ? ', p.rows' : ''}
       FROM statement_import_parts p
       JOIN statement_import_files f ON f.id = p.file_id
      WHERE p.import_id = $1::uuid AND p.user_id = $2 AND f.status = 'read'
      ORDER BY p.period_from, p.created_at, p.id`,
    [importId, userId],
  );
  return (r.rows as Array<Record<string, unknown>>).map((p) => ({
    id: String(p.id),
    fileId: String(p.file_id),
    bankName: p.bank_name == null ? null : String(p.bank_name),
    kind: p.kind == null ? null : String(p.kind),
    kindSource: p.kind_source == null ? null : String(p.kind_source),
    kindSuggestion: p.kind_suggestion == null ? null : String(p.kind_suggestion),
    last4: p.last4 == null ? null : String(p.last4),
    currency: p.currency == null ? null : String(p.currency).toUpperCase(),
    from: String(p.period_from),
    to: String(p.period_to),
    printed: p.period_printed === true,
    balanceCheck: p.balance_check == null ? null : String(p.balance_check),
    balanceDifference: p.balance_difference == null ? null : Number(p.balance_difference),
    openingBalance: p.opening_balance == null ? null : Number(p.opening_balance),
    closingBalance: p.closing_balance == null ? null : Number(p.closing_balance),
    fileName: String(p.file_name ?? ''),
    rowCount: Number(p.row_count),
    targetAccountId: p.target_account_id == null ? null : String(p.target_account_id),
    accountId: p.account_id == null ? null : String(p.account_id),
    skipped: p.skipped === true,
    rows: withRows && Array.isArray(p.rows) ? (p.rows as StatementRow[]) : undefined,
  }));
}

/**
 * Parts that are one account: the same last 4 digits and currency, or, with
 * no digits, the same bank, currency and kind. A part with neither stands alone.
 */
/** A statement of an earlier import, as far as the balance chain needs it. */
type EarlierPart = ChainPart & Pick<PartRow, 'bankName' | 'kind' | 'last4' | 'currency'>;

/**
 * Statements already imported around this import's failed ones, with their
 * balances: the statement before a file settles its opening balance. A year
 * each way is loaded, because an earlier statement may itself be settled only
 * by the one before it.
 */
async function loadEarlierParts(db: SpendingDb, userId: string, importId: string): Promise<EarlierPart[]> {
  const r = await db.query(
    `SELECT p.id::text AS id, p.bank_name, p.kind, p.last4, p.currency, p.period_from::text AS period_from, p.period_to::text AS period_to,
            p.balance_check, p.balance_difference, p.opening_balance, p.closing_balance
       FROM statement_import_parts p
       JOIN statement_imports i ON i.id = p.import_id
      WHERE p.user_id = $2 AND p.import_id <> $1::uuid AND i.status = 'applied' AND NOT p.skipped
        AND p.opening_balance IS NOT NULL AND p.closing_balance IS NOT NULL
        AND EXISTS (SELECT 1 FROM statement_import_parts c
                     WHERE c.import_id = $1::uuid AND c.user_id = $2 AND c.balance_check = 'mismatch'
                       AND p.period_to >= c.period_from - 400 AND p.period_from <= c.period_to + 400)
      ORDER BY p.period_from, p.id
      LIMIT 500`,
    [importId, userId],
  );
  return (r.rows as Array<Record<string, unknown>>).map((p) => ({
    id: String(p.id),
    bankName: p.bank_name == null ? null : String(p.bank_name),
    kind: p.kind == null ? null : String(p.kind),
    last4: p.last4 == null ? null : String(p.last4),
    currency: p.currency == null ? null : String(p.currency).toUpperCase(),
    from: String(p.period_from),
    to: String(p.period_to),
    check: p.balance_check == null ? null : String(p.balance_check),
    difference: p.balance_difference == null ? null : Number(p.balance_difference),
    opening: Number(p.opening_balance),
    closing: Number(p.closing_balance),
  }));
}

export function groupKey(p: Pick<PartRow, 'id' | 'bankName' | 'kind' | 'last4' | 'currency'>): string {
  if (p.last4) return `n:${p.last4}:${p.currency ?? ''}`;
  const bank = normalizeMerchantKey(p.bankName ?? '');
  return bank ? `b:${bank}:${p.currency ?? ''}:${p.kind ?? ''}` : `p:${p.id}`;
}

export type Period = { from: string; to: string; printed?: boolean };
export type Gap = { from: string; to: string };

const isoDay = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);

/**
 * Stretches of days no statement covers, between the first and the last.
 * Works on dates, so a statement that runs from the 20th to the 19th is
 * handled like one that runs with the calendar month.
 *
 * A printed period is exact: the next must start within 3 days. A period
 * taken from the first and last row is not, because a quiet account has
 * nothing on its first and last days. Such a hole counts only when it is
 * longer than the account usually goes between transactions (`quietDays`,
 * at least 14 days).
 */
export function findGaps(periods: readonly Period[], quietDays = 0): Gap[] {
  const sorted = [...periods].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const gaps: Gap[] = [];
  let end: { day: number; printed: boolean } | null = null;
  for (const p of sorted) {
    const [from, to] = [dayNumber(p.from), dayNumber(p.to)];
    if (end !== null) {
      const hole = from - end.day - 1;
      const allowed = end.printed && p.printed ? 3 : Math.max(14, Math.min(60, quietDays));
      if (hole > allowed) gaps.push({ from: isoDay(end.day + 1), to: isoDay(from - 1) });
    }
    if (end === null || to > end.day) end = { day: to, printed: p.printed === true };
  }
  return gaps;
}

/** How long the account goes without a transaction: three times the usual step, or nearly the longest one. */
export function quietDaysOf(dates: readonly string[]): number {
  const days = [...new Set(dates)].map(dayNumber).sort((a, b) => a - b);
  if (days.length < 4) return 0;
  const steps = days.slice(1).map((d, i) => d - days[i]!).sort((a, b) => a - b);
  return Math.max(3 * steps[Math.floor(steps.length / 2)]!, steps[Math.floor((steps.length - 1) * 0.95)]!);
}

export type ImportAccountView = {
  key: string;
  partIds: string[];
  files: number;
  bankName: string | null;
  last4: string | null;
  currency: string | null;
  kind: string | null;
  /** 'file' | 'remembered' | 'user', or null while it is an open question. */
  kindSource: string | null;
  kindSuggestion: string | null;
  treatment: Treatment | null;
  rows: number;
  from: string;
  to: string;
  gaps: Gap[];
  balance: { match: number; mismatch: number; unknown: number };
  /**
   * The files that did not add up to their printed balance, oldest first, and
   * by how much: closing balance printed minus the one the rows give.
   */
  unbalanced: Array<{ fileName: string; from: string; to: string; difference: number | null }>;
  /** The account already in CapitalPulse these rows go to, when there is one. */
  targetAccountId: string | null;
  skipped: boolean;
  /** What must be answered before this account can be imported. */
  needs: Array<'kind' | 'bank' | 'currency'>;
  /** 'import', or why it adds nothing: its treatment, or 'skipped' / 'held'. */
  outcome: 'import' | 'held' | 'skipped' | 'loan' | 'investment' | 'none';
};

function accountViews(
  parts: readonly PartRow[],
  kinds: readonly AccountKind[],
  earlier: readonly EarlierPart[] = [],
): ImportAccountView[] {
  const groups = new Map<string, PartRow[]>();
  for (const p of parts) groups.set(groupKey(p), [...(groups.get(groupKey(p)) ?? []), p]);
  return [...groups.entries()].map(([key, list]) => {
    const first = list[0]!;
    // A check that failed on a misread balance, which the statements around it settle.
    const proven = settledByNeighbours([
      ...list.map((p) => ({
        id: p.id,
        from: p.from,
        to: p.to,
        check: p.balanceCheck,
        difference: p.balanceDifference,
        opening: p.openingBalance,
        closing: p.closingBalance,
      })),
      ...earlier.filter((e) => groupKey(e) === key),
    ]);
    const checkOf = (p: PartRow) => (proven.has(p.id) ? 'match' : p.balanceCheck);
    // One answer covers the group, so the parts agree; a part still open keeps the question open.
    const open = list.find((p) => !p.kind);
    const kind = open ? null : first.kind;
    const treatment = kind ? treatmentOf(kind, kinds) : null;
    const bankName = list.find((p) => p.bankName)?.bankName ?? null;
    const currency = list.find((p) => p.currency)?.currency ?? null;
    const skipped = list.every((p) => p.skipped);
    const needs: ImportAccountView['needs'] = [];
    if (!kind) needs.push('kind');
    if (!bankName && !first.targetAccountId) needs.push('bank');
    if (!currency) needs.push('currency');
    const imported = treatment !== null && IMPORTED.includes(treatment);
    return {
      key,
      partIds: list.map((p) => p.id),
      files: new Set(list.map((p) => p.fileId)).size,
      bankName,
      last4: first.last4,
      currency,
      kind,
      kindSource: open ? null : first.kindSource,
      kindSuggestion: (open ?? first).kindSuggestion,
      treatment,
      rows: list.reduce((n, p) => n + p.rowCount, 0),
      from: list.reduce((m, p) => (p.from < m ? p.from : m), first.from),
      to: list.reduce((m, p) => (p.to > m ? p.to : m), first.to),
      gaps: findGaps(list.map((p) => ({ from: p.from, to: p.to, printed: p.printed }))),
      balance: {
        match: list.filter((p) => checkOf(p) === 'match').length,
        mismatch: list.filter((p) => checkOf(p) === 'mismatch').length,
        unknown: list.filter((p) => checkOf(p) === 'unknown').length,
      },
      unbalanced: list
        .filter((p) => checkOf(p) === 'mismatch')
        .map((p) => ({ fileName: p.fileName, from: p.from, to: p.to, difference: p.balanceDifference })),
      targetAccountId: first.targetAccountId,
      skipped,
      needs: skipped || (treatment !== null && !imported) ? [] : needs,
      outcome: skipped ? 'skipped' : treatment !== null && !imported ? (treatment as 'loan' | 'investment' | 'none') : needs.length > 0 ? 'held' : 'import',
    };
  });
}

export type ImportFileView = {
  id: string;
  fileName: string;
  format: 'csv' | 'pdf';
  status: string;
  errorCode: string | null;
  /** Set on a queued PDF that waits for a usage limit to reset. */
  pausedUntil: string | null;
  accounts: number;
  rows: number;
};

export type ImportView = {
  id: string;
  status: ImportStatus;
  createdAt: string;
  appliedAt: string | null;
  undoneAt: string | null;
  errorCode: string | null;
  files: ImportFileView[];
  accounts: ImportAccountView[];
  /** Files still being read. */
  reading: number;
  /** Files waiting for a usage limit to reset; they are not being read. */
  paused: number;
  /** Accounts waiting for an answer. */
  questions: number;
  preview: ImportOutcome | null;
  result: ImportOutcome | null;
};

export async function getImport(db: SpendingDb, userId: string, importId: string): Promise<ImportView | null> {
  const r = await db.query(
    `SELECT id::text AS id, status, preview, result, error_code, created_at, applied_at, undone_at
       FROM statement_imports WHERE id = $1::uuid AND user_id = $2`,
    [importId, userId],
  );
  const row = r.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const files = await db.query(
    `SELECT f.id::text AS id, f.file_name, f.format, f.status, f.error_code, f.paused_until,
            count(p.id)::int AS accounts, COALESCE(sum(p.row_count), 0)::int AS rows
       FROM statement_import_files f
       LEFT JOIN statement_import_parts p ON p.file_id = f.id
      WHERE f.import_id = $1::uuid AND f.user_id = $2
      GROUP BY f.id ORDER BY f.created_at, f.id`,
    [importId, userId],
  );
  const fileViews = (files.rows as Array<Record<string, unknown>>).map((f): ImportFileView => ({
    id: String(f.id),
    fileName: String(f.file_name),
    format: f.format === 'pdf' ? 'pdf' : 'csv',
    status: String(f.status),
    errorCode: f.error_code == null ? null : String(f.error_code),
    pausedUntil: f.status === 'queued' && f.paused_until != null ? new Date(f.paused_until as string | Date).toISOString() : null,
    accounts: Number(f.accounts),
    rows: Number(f.rows),
  }));
  const accounts = accountViews(
    await loadParts(db, userId, importId),
    await loadAccountKinds(db),
    await loadEarlierParts(db, userId, importId),
  );
  const iso = (v: unknown) => (v == null ? null : new Date(v as string | Date).toISOString());
  return {
    id: String(row.id),
    status: row.status as ImportStatus,
    createdAt: iso(row.created_at)!,
    appliedAt: iso(row.applied_at),
    undoneAt: iso(row.undone_at),
    errorCode: row.error_code == null ? null : String(row.error_code),
    files: fileViews,
    accounts,
    reading: fileViews.filter((f) => (f.status === 'queued' || f.status === 'reading') && !f.pausedUntil).length,
    paused: fileViews.filter((f) => f.pausedUntil).length,
    questions: accounts.filter((a) => a.outcome === 'held').length,
    preview: (row.preview as ImportOutcome | null) ?? null,
    result: (row.result as ImportOutcome | null) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Preview and apply: the same code, rolled back or committed
// ---------------------------------------------------------------------------

type Tally = { count: number; amount: number };

export type AccountOutcome = {
  key: string;
  accountId: string;
  /** No account existed for it before this import. */
  created: boolean;
  rows: number;
  /** New transactions that count on their own. */
  added: number;
  /** Already in CapitalPulse: the same line imported before, or the same transaction from a link, an alert or another file. */
  known: number;
  spending: Tally;
  refunds: Tally;
  income: Tally;
  /** Money out that is not spending: transfers, card payments, money drawn from a credit line. */
  movedOut: Tally;
  /** Money in that is not income: transfers in, payments to a card or credit line. */
  movedIn: Tally;
  /** Of movedOut and movedIn, how many found their other half in another account. */
  paired: number;
};

export type ImportOutcome = { accounts: AccountOutcome[]; added: number; known: number; from: string | null; to: string | null };

type Change = { id: string; isDuplicate: boolean; duplicateOf: string | null; pairedWith: string | null; kind: string | null };
type Changes = { rows: Change[]; createdAccounts: string[]; accountKinds: Array<{ id: string; kind: string | null }>; from: string | null };

class RollBack extends Error {}

async function inTransaction<T>(pool: SpendingPool, commit: boolean, fn: (db: SpendingDb) => Promise<T>): Promise<T> {
  const client = pool.connect ? await pool.connect() : null;
  const db: SpendingDb = client ?? pool;
  let result: T | undefined;
  try {
    await db.query('BEGIN');
    result = await fn(db);
    if (!commit) throw new RollBack();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      // the original error matters
    }
    if (error instanceof RollBack) return result as T;
    throw error;
  } finally {
    client?.release();
  }
}

async function linkSnapshot(db: SpendingDb, userId: string, importId: string, from: string): Promise<Map<string, Change>> {
  const r = await db.query(
    `SELECT id, is_duplicate, duplicate_of, paired_with, spend_kind FROM bank_transactions
      WHERE user_id = $1 AND import_id IS DISTINCT FROM $2::uuid AND transaction_date >= ($3::date - ${PAYMENT_DAY_GAP + 1})`,
    [userId, importId, from],
  );
  return new Map(
    (r.rows as Array<Record<string, unknown>>).map((x) => [
      String(x.id),
      {
        id: String(x.id),
        isDuplicate: x.is_duplicate === true,
        duplicateOf: x.duplicate_of == null ? null : String(x.duplicate_of),
        pairedWith: x.paired_with == null ? null : String(x.paired_with),
        kind: x.spend_kind == null ? null : String(x.spend_kind),
      },
    ]),
  );
}

/** Do the import on `db` (inside a transaction). Returns what it did and what undo needs. */
async function runImport(db: SpendingDb, userId: string, importId: string): Promise<{ outcome: ImportOutcome; changes: Changes }> {
  const kinds = await loadAccountKinds(db);
  const parts = await loadParts(db, userId, importId, true);
  const views = accountViews(parts, kinds).filter((v) => v.outcome === 'import');
  const byId = new Map(parts.map((p) => [p.id, p]));
  const work = views.flatMap((v) => v.partIds.map((id) => ({ view: v, part: byId.get(id)! }))).filter((w) => (w.part.rows?.length ?? 0) > 0);
  const empty: ImportOutcome = { accounts: [], added: 0, known: 0, from: null, to: null };
  if (work.length === 0) return { outcome: empty, changes: { rows: [], createdAccounts: [], accountKinds: [], from: null } };

  const from = work.reduce((m, w) => (w.part.from < m ? w.part.from : m), dateRange(work[0]!.part.rows!).from);
  const firstRow = work.reduce((m, w) => { const d = dateRange(w.part.rows!).from; return d < m ? d : m; }, from);
  const before = await linkSnapshot(db, userId, importId, firstRow);
  const changes: Changes = { rows: [], createdAccounts: [], accountKinds: [], from: firstRow };
  const accountOf = new Map<string, { id: string; created: boolean; rows: number }>();

  for (const { view, part } of work) {
    const input: StatementAccountInput = part.targetAccountId
      ? { accountId: part.targetAccountId }
      : { bankName: view.bankName!, accountType: view.kind!, last4: view.last4, currency: view.currency! };
    const acc = await resolveAccount(db, userId, input);
    if (!acc) continue;
    if (acc.created && !changes.createdAccounts.includes(acc.id)) changes.createdAccounts.push(acc.id);
    // The answer is kept on the account, so the kind is asked once.
    if (!acc.created && acc.accountType !== view.kind && view.kindSource === 'user') {
      if (!changes.accountKinds.some((k) => k.id === acc.id)) changes.accountKinds.push({ id: acc.id, kind: acc.accountType });
      await db.query(`UPDATE bank_accounts SET account_type = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2`, [acc.id, userId, view.kind]);
    }
    await insertStatementRows(db, userId, { id: acc.id, accountType: view.kind! }, part.rows!.slice(0, MAX_STATEMENT_ROWS), { importId, kinds });
    await db.query(`UPDATE statement_import_parts SET account_id = $2 WHERE id = $1::uuid`, [part.id, acc.id]);
    const seen = accountOf.get(view.key);
    accountOf.set(view.key, { id: acc.id, created: (seen?.created ?? false) || acc.created, rows: (seen?.rows ?? 0) + part.rows!.length });
  }
  await reconcileUser(db, userId, firstRow);

  const after = await linkSnapshot(db, userId, importId, firstRow);
  for (const [id, was] of before) {
    const now = after.get(id);
    if (now && (now.isDuplicate !== was.isDuplicate || now.duplicateOf !== was.duplicateOf || now.pairedWith !== was.pairedWith || now.kind !== was.kind)) {
      changes.rows.push(was);
    }
  }

  const stats = await db.query(
    `SELECT bank_account_id AS account, spend_kind AS kind, transaction_type AS direction,
            (paired_with IS NOT NULL) AS paired, count(*)::int AS n, COALESCE(sum(amount), 0)::text AS total
       FROM bank_transactions
      WHERE user_id = $1 AND import_id = $2::uuid AND is_duplicate IS NOT TRUE
      GROUP BY 1, 2, 3, 4`,
    [userId, importId],
  );
  const accounts: AccountOutcome[] = [];
  for (const [key, acc] of accountOf) {
    const o: AccountOutcome = {
      key, accountId: acc.id, created: acc.created, rows: acc.rows, added: 0, known: 0,
      spending: { count: 0, amount: 0 }, refunds: { count: 0, amount: 0 }, income: { count: 0, amount: 0 },
      movedOut: { count: 0, amount: 0 }, movedIn: { count: 0, amount: 0 }, paired: 0,
    };
    for (const s of stats.rows as Array<Record<string, unknown>>) {
      if (String(s.account) !== acc.id) continue;
      const n = Number(s.n);
      const cents = Math.round(Number(s.total) * 100);
      o.added += n;
      const tally = s.kind === 'purchase' ? o.spending : s.kind === 'refund' ? o.refunds : s.kind === 'income' ? o.income : s.direction === 'credit' ? o.movedIn : o.movedOut;
      tally.count += n;
      tally.amount = Math.round(tally.amount * 100 + cents) / 100;
      if ((tally === o.movedIn || tally === o.movedOut) && s.paired === true) o.paired += n;
    }
    o.known = Math.max(0, o.rows - o.added);
    accounts.push(o);
  }
  const to = work.reduce((m, w) => (w.part.to > m ? w.part.to : m), work[0]!.part.to);
  return {
    outcome: { accounts, added: accounts.reduce((n, a) => n + a.added, 0), known: accounts.reduce((n, a) => n + a.known, 0), from, to },
    changes,
  };
}

/** Worker: work out what the import would do, and save nothing. */
export async function previewImport(pool: SpendingPool, userId: string, importId: string): Promise<void> {
  try {
    const { outcome } = await inTransaction(pool, false, (db) => runImport(db, userId, importId));
    await pool.query(
      `UPDATE statement_imports SET status = 'ready', preview = $3::jsonb, error_code = NULL, updated_at = now()
        WHERE id = $1::uuid AND user_id = $2 AND status = 'previewing'`,
      [importId, userId, JSON.stringify(outcome)],
    );
  } catch (error) {
    console.error('statement import preview failed', { importId, name: (error as Error)?.name });
    await pool.query(
      `UPDATE statement_imports SET status = 'draft', error_code = 'PREVIEW_FAILED', updated_at = now()
        WHERE id = $1::uuid AND user_id = $2 AND status = 'previewing'`,
      [importId, userId],
    );
  }
}

/** Worker: save the import. The rows of the parts are cleared once they are stored as transactions. */
export async function applyImport(pool: SpendingPool, userId: string, importId: string): Promise<void> {
  try {
    await inTransaction(pool, true, async (db) => {
      const { outcome, changes } = await runImport(db, userId, importId);
      await db.query(
        `UPDATE statement_imports
            SET status = 'applied', result = $3::jsonb, changes = $4::jsonb, preview = NULL, error_code = NULL,
                applied_at = now(), updated_at = now()
          WHERE id = $1::uuid AND user_id = $2 AND status = 'applying'`,
        [importId, userId, JSON.stringify(outcome), JSON.stringify(changes)],
      );
      await db.query(`UPDATE statement_import_parts SET rows = NULL WHERE import_id = $1::uuid AND account_id IS NOT NULL`, [importId]);
    });
  } catch (error) {
    console.error('statement import apply failed', { importId, name: (error as Error)?.name });
    await pool.query(
      `UPDATE statement_imports SET status = 'draft', error_code = 'APPLY_FAILED', updated_at = now()
        WHERE id = $1::uuid AND user_id = $2 AND status = 'applying'`,
      [importId, userId],
    );
  }
}

/**
 * Move a draft to 'previewing' or 'applying' so the worker can pick it up.
 * Applying needs every file read (none reading, none paused); open questions don't block it, because the
 * accounts they are about are simply left out.
 */
export async function startImportJob(
  db: SpendingDb,
  userId: string,
  importId: string,
  action: 'preview' | 'apply',
): Promise<'ok' | 'NOT_FOUND' | 'NOT_EDITABLE' | 'STILL_READING' | 'PAUSED_FILES'> {
  const view = await getImport(db, userId, importId);
  if (!view) return 'NOT_FOUND';
  if (!EDITABLE.has(view.status)) return 'NOT_EDITABLE';
  if (view.reading > 0) return 'STILL_READING';
  // A paused file would be lost by saving now: it is read later, or removed first.
  if (action === 'apply' && view.paused > 0) return 'PAUSED_FILES';
  await db.query(
    `UPDATE statement_imports SET status = $3, error_code = NULL, updated_at = now() WHERE id = $1::uuid AND user_id = $2`,
    [importId, userId, action === 'apply' ? 'applying' : 'previewing'],
  );
  return 'ok';
}

/**
 * Take an applied import back out: its transactions go, the matches it made
 * on other rows are put back as they were, an account it created and that is
 * now empty goes, and an account whose kind it changed gets the old kind.
 */
export async function undoImport(pool: SpendingPool, userId: string, importId: string): Promise<'ok' | 'NOT_FOUND' | 'NOT_APPLIED'> {
  return inTransaction(pool, true, async (db) => {
    const r = await db.query(
      `SELECT status, changes FROM statement_imports WHERE id = $1::uuid AND user_id = $2 FOR UPDATE`,
      [importId, userId],
    );
    const row = r.rows[0] as { status: string; changes: Changes | null } | undefined;
    if (!row) return 'NOT_FOUND';
    if (row.status !== 'applied') return 'NOT_APPLIED';
    const changes = row.changes ?? { rows: [], createdAccounts: [], accountKinds: [], from: null };
    for (const c of changes.rows) {
      // Only where the row still shows what this import did to it.
      await db.query(
        `UPDATE bank_transactions bt
            SET is_duplicate = $3, duplicate_of = $4, paired_with = $5, spend_kind = COALESCE($6, bt.spend_kind), updated_at = CURRENT_TIMESTAMP
          WHERE bt.user_id = $1 AND bt.id = $2
            AND (EXISTS (SELECT 1 FROM bank_transactions o
                          WHERE o.user_id = $1 AND o.import_id = $7::uuid AND o.id IN (bt.paired_with, bt.duplicate_of))
                 OR (bt.is_duplicate AND bt.duplicate_of IS NULL AND $3 = false))
            AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM bank_transactions o WHERE o.user_id = $1 AND o.id = $4))
            AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM bank_transactions o WHERE o.user_id = $1 AND o.id = $5))`,
        [userId, c.id, c.isDuplicate, c.duplicateOf, c.pairedWith, c.kind, importId],
      );
    }
    await db.query(`DELETE FROM bank_transactions WHERE user_id = $1 AND import_id = $2::uuid`, [userId, importId]);
    for (const k of changes.accountKinds) {
      await db.query(`UPDATE bank_accounts SET account_type = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2`, [k.id, userId, k.kind]);
    }
    if (changes.createdAccounts.length > 0) {
      await db.query(
        `DELETE FROM bank_accounts ba
          WHERE ba.user_id = $1 AND ba.id = ANY($2::text[]) AND ba.source = 'statement'
            AND NOT EXISTS (SELECT 1 FROM bank_transactions bt WHERE bt.bank_account_id = ba.id)`,
        [userId, changes.createdAccounts],
      );
    }
    await db.query(
      `UPDATE statement_imports SET status = 'undone', undone_at = now(), updated_at = now(), changes = NULL WHERE id = $1::uuid`,
      [importId],
    );
    // Rows this import had matched are free again, and may match something else.
    await reconcileUser(db, userId, changes.from ?? '1970-01-01');
    return 'ok';
  });
}

// ---------------------------------------------------------------------------
// After: what is imported, what is missing, and every import
// ---------------------------------------------------------------------------

export type AccountCoverage = {
  accountId: string;
  from: string;
  to: string;
  /** Statement periods plus, for a linked account, the days the link covers. */
  periods: Period[];
  gaps: Gap[];
  files: number;
  /** Newest transaction from anywhere, a bank email included. */
  latest?: string;
};

/** By account: the days its statements (and its link, if it has one) cover, and the holes. */
export async function coverage(db: SpendingDb, userId: string): Promise<AccountCoverage[]> {
  const parts = await db.query(
    `SELECT p.account_id, p.period_from::text AS from, p.period_to::text AS to, p.period_printed, p.file_id::text AS file_id
       FROM statement_import_parts p
       JOIN statement_imports i ON i.id = p.import_id
      WHERE p.user_id = $1 AND i.status = 'applied' AND p.account_id IS NOT NULL`,
    [userId],
  );
  const days = await db.query(
    `SELECT bank_account_id AS account_id, source, array_agg(DISTINCT transaction_date::text) AS dates
       FROM bank_transactions
      WHERE user_id = $1 AND source IN ('statement', 'plaid', 'gmail', 'shortcut') AND pending IS NOT TRUE
      GROUP BY 1, 2`,
    [userId],
  );
  const byAccount = new Map<string, { periods: Period[]; files: Set<string>; dates: string[]; latest: string }>();
  const slot = (id: string) => {
    if (!byAccount.has(id)) byAccount.set(id, { periods: [], files: new Set(), dates: [], latest: '' });
    return byAccount.get(id)!;
  };
  for (const p of parts.rows as Array<Record<string, unknown>>) {
    const s = slot(String(p.account_id));
    s.periods.push({ from: String(p.from), to: String(p.to), printed: p.period_printed === true });
    s.files.add(String(p.file_id));
  }
  const recorded = new Set(byAccount.keys());
  for (const d of days.rows as Array<Record<string, unknown>>) {
    const dates = ((d.dates as string[] | null) ?? []).sort();
    if (dates.length === 0) continue;
    const s = slot(String(d.account_id));
    if (dates[dates.length - 1]! > s.latest) s.latest = dates[dates.length - 1]!;
    if (d.source === 'statement') {
      s.dates = dates;
      // Rows imported before imports were recorded still count as covered.
      if (!recorded.has(String(d.account_id))) s.periods.push({ from: dates[0]!, to: dates[dates.length - 1]! });
    } else if (d.source === 'plaid') {
      // A link is complete from its first transaction on.
      s.periods.push({ from: dates[0]!, to: dates[dates.length - 1]!, printed: true });
    }
  }
  return [...byAccount.entries()]
    .filter(([, s]) => s.periods.length > 0)
    .map(([accountId, s]) => ({
      accountId,
      from: s.periods.reduce((m, p) => (p.from < m ? p.from : m), s.periods[0]!.from),
      to: s.periods.reduce((m, p) => (p.to > m ? p.to : m), s.periods[0]!.to),
      periods: s.periods.sort((a, b) => a.from.localeCompare(b.from)),
      gaps: findGaps(s.periods, quietDaysOf(s.dates)),
      files: s.files.size,
      ...(s.latest ? { latest: s.latest } : {}),
    }));
}

export type ImportSummary = {
  id: string;
  status: ImportStatus;
  createdAt: string;
  appliedAt: string | null;
  files: string[];
  added: number;
  known: number;
  accounts: number;
  /** Accounts of a draft that still wait for an answer. */
  questions: number;
};

/** Every import that still means something: applied ones, and drafts that hold files. */
export async function listImports(db: SpendingDb, userId: string): Promise<ImportSummary[]> {
  const r = await db.query(
    `SELECT i.id::text AS id, i.status, i.created_at, i.applied_at, i.result,
            COALESCE(array_agg(f.file_name ORDER BY f.created_at) FILTER (WHERE f.id IS NOT NULL), '{}') AS files
       FROM statement_imports i
       LEFT JOIN statement_import_files f ON f.import_id = i.id AND f.status <> 'error'
      WHERE i.user_id = $1 AND i.status <> 'undone'
      GROUP BY i.id
      ORDER BY COALESCE(i.applied_at, i.created_at) DESC
      LIMIT 100`,
    [userId],
  );
  const out: ImportSummary[] = [];
  for (const row of r.rows as Array<Record<string, unknown>>) {
    const files = (row.files as string[]) ?? [];
    if (files.length === 0) continue;
    const result = row.result as ImportOutcome | null;
    const draft = row.status !== 'applied';
    const questions = draft ? ((await getImport(db, userId, String(row.id)))?.questions ?? 0) : 0;
    out.push({
      id: String(row.id),
      status: row.status as ImportStatus,
      createdAt: new Date(row.created_at as string | Date).toISOString(),
      appliedAt: row.applied_at == null ? null : new Date(row.applied_at as string | Date).toISOString(),
      files,
      added: result?.added ?? 0,
      known: result?.known ?? 0,
      accounts: result?.accounts.length ?? 0,
      questions,
    });
  }
  return out;
}

/**
 * Change what kind of account this is. Its statement lines are counted again
 * under the new kind (lines the user matched or set by hand are left), and
 * matching runs again. Nothing is deleted.
 */
export async function changeAccountKind(pool: SpendingPool, userId: string, accountId: string, kind: string): Promise<'ok' | 'NOT_FOUND' | 'INVALID'> {
  return inTransaction(pool, true, async (db) => {
    const kinds = await loadAccountKinds(db);
    if (!isKnownKind(kind, kinds) || !IMPORTED.includes(treatmentOf(kind, kinds))) return 'INVALID';
    const acc = await db.query(
      `UPDATE bank_accounts SET account_type = $3, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND user_id = $2 AND source_metadata->>'feature' = 'spending' AND source = 'statement' RETURNING id`,
      [accountId, userId, kind],
    );
    if (acc.rows.length === 0) return 'NOT_FOUND';
    const rows = await db.query(
      `SELECT id, COALESCE(description, '') AS description, amount, transaction_type, spend_kind
         FROM bank_transactions
        WHERE user_id = $1 AND bank_account_id = $2 AND source = 'statement'
          AND paired_with IS NULL AND category_source IS DISTINCT FROM 'user'`,
      [userId, accountId],
    );
    const treatment = treatmentOf(kind, kinds);
    const ownMoney = await loadOwnMoneyHints(db, kinds, userId);
    for (const r of rows.rows as Array<Record<string, unknown>>) {
      const next = statementSpendKind(
        treatment,
        { description: String(r.description), amount: Number(r.amount), direction: r.transaction_type === 'credit' ? 'credit' : 'debit' },
        undefined,
        ownMoney,
      );
      if (next === r.spend_kind) continue;
      const spend = next === 'purchase' || next === 'refund';
      await db.query(
        `UPDATE bank_transactions
            SET spend_kind = $3, merchant_name = CASE WHEN $4 THEN COALESCE(merchant_name, left(description, 200)) ELSE merchant_name END,
                updated_at = CURRENT_TIMESTAMP
          WHERE user_id = $1 AND id = $2`,
        [userId, r.id, next, spend],
      );
    }
    await reconcileUser(db, userId, '1970-01-01');
    return 'ok';
  });
}
