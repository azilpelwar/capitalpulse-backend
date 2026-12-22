/**
 * Spending charts for `render_chart` and `GET /chart`.
 *
 * - spending_by_category: one bar per category for a period.
 * - spending_by_merchant: the top merchants for a period, optionally inside
 *   one category.
 * - spending_trend: one bar per month, optionally for one category/merchant.
 *
 * All three read through spending/chatSpending.ts, the same loaders as the
 * Spending page and the get_spending tools, so a chart, the assistant's text
 * and the page agree. Categories are whatever the user has (built-in or their
 * own); nothing here lists them.
 *
 * Spending is never converted between currencies, so each chart has one
 * series keyed by the user's spending currency.
 */
import { randomUUID } from 'node:crypto';
import {
  ChartPayloadSchema,
  DisplayCurrencySchema,
  type ChartPayload,
  type ChartPoint,
  type ChartQuery,
  type DisplayCurrency,
  type SpendingChartKind,
} from '../contract.js';
import { categoryLabelFor } from '../spending/categoryLookup.js';
import {
  loadChatSpendingMonthly,
  loadChatSpendingPeriod,
  type ChatSpendingError,
  type ResolvedSpendFilter,
} from '../spending/chatSpending.js';
import type { PeriodPreset, SpendingPeriod } from '../spending/periods.js';
import { localDate } from '../spending/summary.js';
import type { ToolDb } from '../tools/registry.js';
import { withReadOnlyTx } from '../tools/shared/readOnly.js';

export const SPENDING_CHART_MAX_BARS = 12;
export const SPENDING_TREND_DEFAULT_MONTHS = 6;

export type SpendingChartContext = {
  userId: string;
  displayCurrency: DisplayCurrency;
  db: ToolDb;
  timezone?: string | undefined;
  now?: (() => Date) | undefined;
};

export type SpendingChartResult =
  | { ok: true; chart: ChartPayload }
  | { ok: false; status: 400; error: { code: string; message: string; options?: unknown } };

const PERIOD_WORDS: Record<Exclude<PeriodPreset, 'custom'>, string> = {
  this_month: 'this month',
  last_month: 'last month',
  last_30_days: 'last 30 days',
  last_90_days: 'last 90 days',
  year_to_date: 'this year so far',
};

function periodWords(p: SpendingPeriod): string {
  return p.preset === 'custom' ? `${p.period.from} to ${p.period.to}` : PERIOD_WORDS[p.preset];
}

/** '2026-12' -> 'December 2026'. */
function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return month;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function fail(error: ChatSpendingError): SpendingChartResult {
  return {
    ok: false,
    status: 400,
    error: {
      code: error.code,
      message: error.message,
      ...(error.options ? { options: error.options } : {}),
    },
  };
}

function subject(filter: ResolvedSpendFilter, fallback: string): string {
  if (filter.category && filter.merchant) return `${filter.category.label} at "${filter.merchant}"`;
  if (filter.category) return filter.category.label;
  if (filter.merchant) return `Spending at "${filter.merchant}"`;
  return fallback;
}

function filterParams(filter: ResolvedSpendFilter): { category?: string; merchant?: string } {
  return {
    ...(filter.category ? { category: filter.category.key } : {}),
    ...(filter.merchant ? { merchant: filter.merchant } : {}),
  };
}

function finalize(
  ctx: SpendingChartContext,
  currency: string,
  partial: Pick<ChartPayload, 'kind' | 'title' | 'params' | 'asOf' | 'footnotes'> & { points: ChartPoint[] },
): ChartPayload {
  const asDisplay = DisplayCurrencySchema.safeParse(currency);
  return ChartPayloadSchema.parse({
    chartId: randomUUID(),
    kind: partial.kind,
    type: 'bar',
    title: partial.title,
    range: null,
    rangeOptions: [],
    params: partial.params,
    defaultCurrency: asDisplay.success ? asDisplay.data : ctx.displayCurrency,
    series: { [currency]: partial.points },
    valueFormat: 'currency',
    asOf: partial.asOf,
    footnotes: partial.footnotes,
  });
}

function periodFootnotes(p: SpendingPeriod): string[] {
  const notes: string[] = [];
  if (p.totals.count === 0) notes.push('No card spending found for this period.');
  if (p.previous && p.previous.coverage !== 'none') {
    notes.push(
      `Compared with ${p.previous.from} to ${p.previous.to}.` +
        (p.previous.coverage === 'partial' ? ' Your history covers only part of that period.' : ''),
    );
  }
  if (p.otherCurrencies.some((o) => o.spend !== 0)) {
    notes.push(
      `Shows ${p.currency} only. Not included: ${p.otherCurrencies
        .filter((o) => o.spend !== 0)
        .map((o) => o.currency)
        .join(', ')}.`,
    );
  }
  return notes;
}

function periodParams(p: SpendingPeriod): ChartPayload['params'] {
  return p.preset === 'custom'
    ? { period: 'custom', from: p.period.from, to: p.period.to }
    : { period: p.preset };
}

function withPrevious(x: string, total: number, previous: number | null): ChartPoint {
  return previous === null ? { x, y: total } : { x, y: total, b: previous };
}

export async function buildSpendingChart(
  kind: SpendingChartKind,
  input: ChartQuery,
  ctx: SpendingChartContext,
): Promise<SpendingChartResult> {
  const now = ctx.now?.() ?? new Date();
  const filterInput = { category: input.category, merchant: input.merchant };

  return withReadOnlyTx(ctx.db, async (db) => {
    if (kind === 'spending_trend') {
      const months = input.months ?? SPENDING_TREND_DEFAULT_MONTHS;
      const loaded = await loadChatSpendingMonthly(db, ctx.userId, months, filterInput, now, ctx.timezone);
      if (!loaded.ok) return fail(loaded);
      const { monthly: m, filter } = loaded;
      const points = m.months.map((month, i) => ({ x: month, y: m.totals[i] ?? 0 }));
      const footnotes = [`${monthName(m.months[m.months.length - 1] ?? '')} is month to date.`];
      if (points.every((point) => point.y === 0)) footnotes.unshift('No card spending found for these months.');
      return {
        ok: true,
        chart: finalize(ctx, m.currency, {
          kind,
          title: `${subject(filter, 'Spending')} by month`,
          params: { months, ...filterParams(filter) },
          asOf: localDate(new Date(m.generatedAt), m.timezone),
          footnotes,
          points,
        }),
      };
    }

    const loaded = await loadChatSpendingPeriod(
      db,
      ctx.userId,
      { preset: input.period, from: input.from, to: input.to },
      filterInput,
      now,
      ctx.timezone,
    );
    if (!loaded.ok) return fail(loaded);
    const { period: p, filter } = loaded;
    const footnotes = periodFootnotes(p);

    let points: ChartPoint[];
    let title: string;
    if (kind === 'spending_by_category') {
      const bars = p.byCategory.filter((c) => c.total !== 0 || (c.previousTotal ?? 0) !== 0);
      points = bars
        .slice(0, SPENDING_CHART_MAX_BARS)
        .map((c) => withPrevious(categoryLabelFor(c.category, p.customCategories), c.total, c.previousTotal));
      if (bars.length > points.length) {
        footnotes.push(`Shows the ${points.length} largest of ${bars.length} categories.`);
      }
      title = `${subject(filter, 'Spending')} by category, ${periodWords(p)}`;
    } else {
      points = p.byMerchant
        .slice(0, SPENDING_CHART_MAX_BARS)
        .map((merchant) => withPrevious(merchant.merchant, merchant.total, merchant.previousTotal));
      if (p.byMerchant.length > points.length) {
        footnotes.push(`Shows the ${points.length} largest of ${p.byMerchant.length} merchants.`);
      }
      title = `${subject(filter, 'Spending')} by merchant, ${periodWords(p)}`;
    }

    return {
      ok: true,
      chart: finalize(ctx, p.currency, {
        kind,
        title,
        params: { ...periodParams(p), ...filterParams(filter) },
        asOf: p.period.to,
        footnotes,
        points,
      }),
    };
  });
}
