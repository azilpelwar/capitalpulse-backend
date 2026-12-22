/**
 * get_spending — card spending for a period, with the previous comparable
 * period, optionally narrowed to one category and/or merchant.
 *
 * It answers "how much did I spend on X", "where did it go" and "why is X
 * up": the totals, the change, the merchants behind it and the purchases
 * themselves all come from the same loader as the Spending page
 * (spending/periods.ts), so the numbers match what the user sees there.
 *
 * Amounts are in the user's spending currency (`currency`); spending in
 * another currency is listed apart and never added in. Merchant names are
 * untrusted text.
 */
import { z } from 'zod';
import { categoryLabelFor } from '../spending/categoryLookup.js';
import { loadChatSpendingPeriod } from '../spending/chatSpending.js';
import { PERIOD_PRESETS, type SpendingPeriod } from '../spending/periods.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { TOOL_RESULT_ROW_CAP, toolResult } from './result.js';
import { withReadOnlyTx } from './shared/readOnly.js';

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO date YYYY-MM-DD');

const DEFAULT_PURCHASES = 20;
const MAX_MERCHANTS = 15;
const MAX_INCREASES = 5;

export const getSpendingInput = z
  .object({
    period: z.enum(PERIOD_PRESETS).optional(),
    from: ISO_DATE.optional(),
    to: ISO_DATE.optional(),
    category: z.string().min(1).max(60).optional(),
    merchant: z.string().min(1).max(100).optional(),
    sort: z.enum(['newest', 'largest']).optional(),
    limit: z.number().int().positive().max(TOOL_RESULT_ROW_CAP).optional(),
  })
  .strict();

export type GetSpendingInput = z.infer<typeof getSpendingInput>;

export type SpendingPurchaseRow = {
  date: string;
  merchant: string;
  /** > 0 is spend, < 0 is a refund. */
  amount: number;
  category: string;
  card: string;
  pending: boolean;
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function changeOf(total: number, previous: number | null): number | null {
  return previous === null ? null : round2(total - previous);
}

export async function getSpendingHandler(
  input: GetSpendingInput,
  ctx: ToolContext,
): Promise<unknown> {
  return withReadOnlyTx(ctx.db, async (db) => {
    const loaded = await loadChatSpendingPeriod(
      db,
      ctx.userId,
      { preset: input.period, from: input.from, to: input.to },
      { category: input.category, merchant: input.merchant },
      ctx.now?.() ?? new Date(),
      ctx.timezone,
    );
    if (!loaded.ok) {
      return {
        error: {
          code: loaded.code,
          message: loaded.message,
          ...(loaded.options ? { options: loaded.options } : {}),
        },
      };
    }

    const { period: p, filter } = loaded;
    const custom = p.customCategories;
    const label = (key: string) => categoryLabelFor(key, custom);

    const merchantRow = (m: SpendingPeriod['byMerchant'][number]) => ({
      merchant: m.merchant,
      category: label(m.category),
      total: m.total,
      purchases: m.count,
      previousTotal: m.previousTotal,
      change: changeOf(m.total, m.previousTotal),
    });

    const ordered =
      input.sort === 'largest'
        ? [...p.transactions].sort((a, b) => b.amount - a.amount)
        : p.transactions;
    const limit = input.limit ?? DEFAULT_PURCHASES;
    const rows: SpendingPurchaseRow[] = ordered.slice(0, limit).map((t) => ({
      date: t.date,
      merchant: t.merchant,
      amount: t.amount,
      category: label(t.category),
      card: t.cardLabel,
      pending: t.pending,
    }));

    const payload = toolResult(rows, { asOf: p.period.to, currency: p.currency });
    if (p.transactions.length > rows.length) payload.truncated = true;

    const increases = p.byMerchant
      .filter((m) => m.previousTotal !== null && m.total - m.previousTotal > 0)
      .sort((a, b) => b.total - (b.previousTotal ?? 0) - (a.total - (a.previousTotal ?? 0)))
      .slice(0, MAX_INCREASES)
      .map(merchantRow);

    return {
      ...payload,
      period: { from: p.period.from, to: p.period.to },
      comparedWith: p.previous
        ? { from: p.previous.from, to: p.previous.to, coverage: p.previous.coverage }
        : null,
      ...(filter.category || filter.merchant
        ? {
            filter: {
              ...(filter.category ? { category: filter.category.label } : {}),
              ...(filter.merchant ? { merchant: filter.merchant } : {}),
            },
          }
        : {}),
      totals: {
        spend: p.totals.spend,
        purchases: p.totals.count,
        refunds: p.totals.refunds,
        previousSpend: p.previousTotals ? p.previousTotals.spend : null,
        previousPurchases: p.previousTotals ? p.previousTotals.count : null,
        change: changeOf(p.totals.spend, p.previousTotals ? p.previousTotals.spend : null),
      },
      categories: p.byCategory.map((c) => ({
        category: label(c.category),
        total: c.total,
        purchases: c.count,
        previousTotal: c.previousTotal,
        change: changeOf(c.total, c.previousTotal),
      })),
      merchants: p.byMerchant.slice(0, MAX_MERCHANTS).map(merchantRow),
      biggestIncreases: increases,
      purchaseCount: p.transactions.length,
      ...(p.otherCurrencies.length > 0
        ? {
            otherCurrencies: p.otherCurrencies.map((o) => ({ currency: o.currency, spend: o.spend })),
            note: `Totals are ${p.currency} only. Spending in other currencies is listed apart and not added in.`,
          }
        : {}),
      ...(p.totals.count === 0 ? { message: 'No card spending found for this period and filter.' } : {}),
    };
  });
}

export const getSpendingTool: ToolDefinition<typeof getSpendingInput> = {
  name: 'get_spending',
  label: TOOL_LABELS.get_spending,
  input: getSpendingInput,
  handler: getSpendingHandler,
};
