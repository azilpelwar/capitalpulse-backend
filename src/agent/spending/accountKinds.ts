/**
 * Kinds of account a statement can belong to, and how each one counts.
 *
 * A kind (chequing, mortgage, ...) is data: a row in `account_kinds` with a
 * label, the words that name it on statements, and one of a few treatments.
 * A new kind is a new row, not a code change. The treatments are the code:
 *
 *   bank         spending and income; moves between own accounts are transfers
 *   card         purchases are spending; payments are transfers
 *   credit_line  interest and what is paid straight from it are spending;
 *                money moved to own accounts and repayments are not
 *   loan         the statement adds nothing: the payment already counts once,
 *                when it leaves the account that pays it
 *   investment   holdings, never spending; not imported as transactions
 *   none         not a statement (payslip, tax slip, receipt): not imported
 *
 * BUILT_IN_KINDS is what migrations 030 and 038 seed, and what is used when the table
 * can't be read. Rows in the table win.
 */
import type { SpendingDb } from './db.js';

export type Treatment = 'bank' | 'card' | 'credit_line' | 'loan' | 'investment' | 'none';
export const TREATMENTS: readonly Treatment[] = ['bank', 'card', 'credit_line', 'loan', 'investment', 'none'];

export type AccountKind = {
  kind: string;
  label: string;
  treatment: Treatment;
  /** Lower-case words or phrases that name this kind on a statement. */
  keywords: string[];
  sortOrder: number;
};

export const BUILT_IN_KINDS: readonly AccountKind[] = [
  { kind: 'checking', label: 'Chequing', treatment: 'bank', keywords: ['chequing', 'checking', 'current account', 'everyday account'], sortOrder: 10 },
  { kind: 'savings', label: 'Savings', treatment: 'bank', keywords: ['savings', 'saving'], sortOrder: 20 },
  { kind: 'credit_card', label: 'Credit card', treatment: 'card', keywords: ['credit card', 'visa', 'mastercard', 'amex', 'american express', 'store card', 'charge card'], sortOrder: 30 },
  { kind: 'line_of_credit', label: 'Line of credit', treatment: 'credit_line', keywords: ['line of credit', 'credit line', 'home equity', 'heloc', 'overdraft protection'], sortOrder: 40 },
  { kind: 'prepaid', label: 'Prepaid card or wallet', treatment: 'bank', keywords: ['prepaid', 'wallet', 'paypal'], sortOrder: 50 },
  { kind: 'mortgage', label: 'Mortgage', treatment: 'loan', keywords: ['mortgage'], sortOrder: 60 },
  { kind: 'loan', label: 'Loan', treatment: 'loan', keywords: ['loan', 'auto finance', 'car finance', 'lease'], sortOrder: 70 },
  { kind: 'bnpl', label: 'Buy now, pay later', treatment: 'loan', keywords: ['pay later', 'instalment plan', 'installment plan', 'pay in 4'], sortOrder: 80 },
  { kind: 'investment', label: 'Investment', treatment: 'investment', keywords: ['investment', 'investing', 'brokerage', 'securities', 'mutual fund', 'self-directed', 'demat', 'portfolio', 'tfsa', 'tax free savings', 'rrsp', 'retirement savings', 'rrif', 'resp', 'education savings', 'fhsa', 'first home savings', 'gic', 'term deposit', 'retirement', 'pension', '401k', 'ira', 'isa', 'mf utilities', 'mf utility', 'systematic investment', 'sip', 'nps trust', 'indian clearing corp', 'indian clearing corporation', 'iccl', 'nse clearing', 'nsccl', 'bse star mf'], sortOrder: 90 },
  { kind: 'not_statement', label: 'Not a statement', treatment: 'none', keywords: ['payslip', 'pay stub', 'pay statement', 'tax slip', 'receipt', 'invoice'], sortOrder: 100 },
];

const isTreatment = (v: unknown): v is Treatment => TREATMENTS.includes(v as Treatment);

/** Kinds from the table, sorted; the built-in list when the table is empty or missing. */
export async function loadAccountKinds(db: SpendingDb): Promise<AccountKind[]> {
  let rows: Array<Record<string, unknown>> = [];
  try {
    const r = await db.query(
      `SELECT kind, label, treatment, keywords, sort_order FROM account_kinds WHERE is_active = true ORDER BY sort_order, kind`,
    );
    rows = r.rows as Array<Record<string, unknown>>;
  } catch {
    rows = [];
  }
  const kinds = rows.flatMap((r): AccountKind[] =>
    typeof r.kind === 'string' && isTreatment(r.treatment)
      ? [
          {
            kind: r.kind,
            label: String(r.label ?? r.kind),
            treatment: r.treatment,
            keywords: Array.isArray(r.keywords) ? r.keywords.map((k) => String(k).toLowerCase()).filter(Boolean) : [],
            sortOrder: Number(r.sort_order ?? 100),
          },
        ]
      : [],
  );
  return kinds.length > 0 ? kinds : [...BUILT_IN_KINDS];
}

/**
 * How a stored account type counts. An unknown type is treated as a loan,
 * which counts nothing, so a kind this version doesn't know is never
 * counted as spending by guesswork.
 */
export function treatmentOf(kind: string | null | undefined, kinds: readonly AccountKind[] = BUILT_IN_KINDS): Treatment {
  return kinds.find((k) => k.kind === kind)?.treatment ?? 'loan';
}

/** A card or a credit line: its balance is owed, and paying it is a transfer. */
export function isOwedAccount(kind: string | null | undefined, kinds: readonly AccountKind[] = BUILT_IN_KINDS): boolean {
  const t = treatmentOf(kind, kinds);
  return t === 'card' || t === 'credit_line';
}

export function isKnownKind(kind: unknown, kinds: readonly AccountKind[]): kind is string {
  return typeof kind === 'string' && kinds.some((k) => k.kind === kind);
}

/**
 * The kind a piece of statement text names ("Credit Line", "Visa Infinite",
 * "Savings Account"), or null. The longest matching phrase wins, so "credit
 * line" beats nothing and "line of credit" is never read as a card. Text that
 * names two different kinds equally well is not decided.
 */
export function kindFromText(text: string | null | undefined, kinds: readonly AccountKind[] = BUILT_IN_KINDS): string | null {
  const hay = ` ${String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  if (hay.trim() === '') return null;
  let best: { kind: string; length: number } | null = null;
  let tie = false;
  for (const k of kinds) {
    for (const word of k.keywords) {
      const needle = ` ${word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
      if (needle.trim() === '' || !hay.includes(needle)) continue;
      if (!best || needle.length > best.length) {
        best = { kind: k.kind, length: needle.length };
        tie = false;
      } else if (needle.length === best.length && k.kind !== best.kind) {
        tie = true;
      }
    }
  }
  return best && !tie ? best.kind : null;
}

const INTEREST = /\b(INTEREST|INTERET|INT CHARGE|FINANCE CHARGE)\b/i;
const MOVE = /\b(TRANSFER|TFR|TRF|XFER|VIREMENT|ADVANCE|PAYMENT|PAIEMENT|PYMT|PMT)\b/i;

/**
 * A guess from the rows alone, shown as the suggested answer when nothing
 * names the kind. Never applied without the user: a line of credit and a
 * card look alike line by line.
 */
export function suggestKindFromRows(
  rows: ReadonlyArray<{ description: string; direction: 'debit' | 'credit' }>,
): string | null {
  const debits = rows.filter((r) => r.direction === 'debit');
  if (debits.length < 3) return null;
  const interest = debits.filter((r) => INTEREST.test(r.description)).length;
  const bought = debits.filter((r) => !INTEREST.test(r.description) && !MOVE.test(r.description)).length;
  if (interest > 0 && bought * 5 <= debits.length) return 'line_of_credit';
  return null;
}
