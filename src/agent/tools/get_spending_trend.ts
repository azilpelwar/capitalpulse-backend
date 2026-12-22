/**
 * get_spending_trend — card spending month by month, optionally for one
 * category and/or merchant. Same loader as GET /spending/monthly
 * (spending/monthly.ts): the newest month is the current, unfinished one and
 * the monthly average covers finished months only.
 */
import { z } from 'zod';
import { categoryLabelFor } from '../spending/categoryLookup.js';
import { loadChatSpendingMonthly } from '../spending/chatSpending.js';
import { MAX_MONTHS, MIN_MONTHS } from '../spending/monthly.js';
import { localDate } from '../spending/summary.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { toolResult } from './result.js';
import { withReadOnlyTx } from './shared/readOnly.js';

export const TREND_DEFAULT_MONTHS = 6;
const MAX_TREND_CATEGORIES = 20;

export const getSpendingTrendInput = z
  .object({
    months: z.number().int().min(MIN_MONTHS).max(MAX_MONTHS).optional(),
    category: z.string().min(1).max(60).optional(),
    merchant: z.string().min(1).max(100).optional(),
  })
  .strict();

export type GetSpendingTrendInput = z.infer<typeof getSpendingTrendInput>;

export async function getSpendingTrendHandler(
  input: GetSpendingTrendInput,
  ctx: ToolContext,
): Promise<unknown> {
  return withReadOnlyTx(ctx.db, async (db) => {
    const loaded = await loadChatSpendingMonthly(
      db,
      ctx.userId,
      input.months ?? TREND_DEFAULT_MONTHS,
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

    const { monthly: m, filter } = loaded;
    const last = m.months.length - 1;
    const counts = m.months.map((_, i) => m.categories.reduce((sum, c) => sum + (c.counts[i] ?? 0), 0));
    const rows = m.months.map((month, i) => ({
      month,
      total: m.totals[i] ?? 0,
      purchases: counts[i] ?? 0,
      ...(i === last ? { monthToDate: true } : {}),
    }));
    const asOf = localDate(new Date(m.generatedAt), m.timezone);

    return {
      ...toolResult(rows, { asOf, currency: m.currency }),
      ...(filter.category || filter.merchant
        ? {
            filter: {
              ...(filter.category ? { category: filter.category.label } : {}),
              ...(filter.merchant ? { merchant: filter.merchant } : {}),
            },
          }
        : {}),
      monthlyAverage: m.monthlyAverage,
      averagedMonths: m.averagedMonths,
      averageNote:
        m.monthlyAverage === null
          ? 'No finished month of history yet, so there is no monthly average.'
          : 'monthlyAverage covers finished months only; the newest month is month to date.',
      categories: m.categories.slice(0, MAX_TREND_CATEGORIES).map((c) => ({
        category: categoryLabelFor(c.category, m.customCategories),
        totals: c.totals,
        monthlyAverage: c.monthlyAverage,
      })),
      ...(rows.every((r) => r.purchases === 0) ? { message: 'No card spending found for these months and filter.' } : {}),
    };
  });
}

export const getSpendingTrendTool: ToolDefinition<typeof getSpendingTrendInput> = {
  name: 'get_spending_trend',
  label: TOOL_LABELS.get_spending_trend,
  input: getSpendingTrendInput,
  handler: getSpendingTrendHandler,
};
