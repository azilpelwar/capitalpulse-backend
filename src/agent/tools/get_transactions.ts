/**
 * get_transactions — bank transactions only (no investment-transaction table).
 * Default window: last 30 days (UTC via {@link todayUtc}). Amounts stay native
 * with per-row `currency`.
 */
import { z } from 'zod';
import { aiHiddenSources, visibleToAiSql } from '../aiSources.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { TOOL_RESULT_ROW_CAP, toolResult } from './result.js';
import { addUtcDays, todayUtc } from './shared/dates.js';
import { withReadOnlyTx } from './shared/readOnly.js';

const ISO_DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO date YYYY-MM-DD');

export const getTransactionsInput = z
  .object({
    from: ISO_DATE.optional(),
    to: ISO_DATE.optional(),
    text: z.string().optional(),
    minAmount: z.number().finite().optional(),
    maxAmount: z.number().finite().optional(),
    accountId: z.string().min(1).optional(),
    limit: z.number().int().positive().max(TOOL_RESULT_ROW_CAP).optional(),
  })
  .strict();

export type GetTransactionsInput = z.infer<typeof getTransactionsInput>;

export type TransactionRow = {
  id: string;
  accountId: string;
  date: string;
  description: string | null;
  amount: number;
  currency: string;
  transactionType: string;
  category: string | null;
};

type TxQueryRow = {
  id: string;
  account_id: string;
  transaction_date: string;
  description: string | null;
  amount: string | number;
  currency: string;
  transaction_type: string;
  category: string | null;
};

const EMPTY_MESSAGE =
  'No transactions found for this account in the selected range.';

function resolveAsOf(rows: TransactionRow[], to: string): string {
  if (rows.length > 0) {
    return rows.reduce(
      (max, row) => (row.date > max ? row.date : max),
      rows[0]!.date,
    );
  }
  return to;
}

export async function getTransactionsHandler(
  input: GetTransactionsInput,
  ctx: ToolContext,
): Promise<unknown> {
  return withReadOnlyTx(ctx.db, async (db) => {
    const today = todayUtc();
    const from = input.from ?? addUtcDays(today, -30);
    const to = input.to ?? today;

    const params: unknown[] = [ctx.userId, from, to, aiHiddenSources()];
    let paramIndex = 5;

    let sql = `
      SELECT
        bt.id,
        bt.bank_account_id AS account_id,
        bt.transaction_date::text AS transaction_date,
        bt.description,
        bt.amount,
        ba.currency,
        bt.transaction_type,
        bt.category
      FROM bank_transactions bt
      INNER JOIN bank_accounts ba ON ba.id = bt.bank_account_id
      WHERE bt.user_id = $1
        AND bt.transaction_date >= $2::date
        AND bt.transaction_date <= $3::date
        AND COALESCE(bt.is_duplicate, false) = false
        AND ${visibleToAiSql('bt.source', '$4')}
    `;

    if (input.text !== undefined && input.text.length > 0) {
      sql += ` AND bt.description ILIKE $${paramIndex}`;
      params.push(`%${input.text}%`);
      paramIndex += 1;
    }
    if (input.minAmount !== undefined) {
      sql += ` AND bt.amount >= $${paramIndex}`;
      params.push(input.minAmount);
      paramIndex += 1;
    }
    if (input.maxAmount !== undefined) {
      sql += ` AND bt.amount <= $${paramIndex}`;
      params.push(input.maxAmount);
      paramIndex += 1;
    }
    if (input.accountId !== undefined) {
      sql += ` AND bt.bank_account_id = $${paramIndex}`;
      params.push(input.accountId);
      paramIndex += 1;
    }

    sql += ` ORDER BY bt.transaction_date DESC, bt.created_at DESC, bt.id DESC`;

    // Fetch limit+1 so we can set truncated when the limit cuts (same as holdings).
    const limit = input.limit ?? TOOL_RESULT_ROW_CAP;
    sql += ` LIMIT $${paramIndex}`;
    params.push(limit + 1);

    const result = await db.query(sql, params);
    const raw = result.rows as TxQueryRow[];
    const truncated = raw.length > limit;
    const capped = truncated ? raw.slice(0, limit) : raw;

    const rows: TransactionRow[] = capped.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      date: String(r.transaction_date),
      description: r.description == null ? null : String(r.description),
      amount: Number(r.amount),
      currency: String(r.currency),
      transactionType: String(r.transaction_type),
      category: r.category == null ? null : String(r.category),
    }));

    const asOf = resolveAsOf(rows, to);
    const payload = toolResult(rows, { asOf });
    if (truncated) {
      payload.truncated = true;
    }

    if (rows.length === 0) {
      return {
        ...payload,
        message: EMPTY_MESSAGE,
      };
    }

    return payload;
  });
}

export const getTransactionsTool: ToolDefinition<typeof getTransactionsInput> =
  {
    name: 'get_transactions',
    label: TOOL_LABELS.get_transactions,
    input: getTransactionsInput,
    handler: getTransactionsHandler,
  };
