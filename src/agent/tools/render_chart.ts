/**
 * render_chart — build a ChartPayload via the shared builder.
 * Returns a compact model-facing summary plus the full `chart` for M3 streaming.
 * Chart series are NOT downsampled to 50 (frontend-only).
 */
import { z } from 'zod';
import {
  ChartGroupBySchema,
  ChartKindSchema,
  ChartRangeSchema,
  SpendingPeriodPresetSchema,
} from '../contract.js';
import { MAX_MONTHS, MIN_MONTHS } from '../spending/monthly.js';
import {
  BENCHMARK_INDEX_BY_CURRENCY,
  buildChart,
  chartPointCount,
} from '../charts/buildChart.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';

export const renderChartInput = z
  .object({
    kind: ChartKindSchema,
    range: ChartRangeSchema.optional(),
    symbol: z.string().min(1).optional(),
    groupBy: ChartGroupBySchema.optional(),
    /** Spending charts. */
    period: SpendingPeriodPresetSchema.optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    months: z.number().int().min(MIN_MONTHS).max(MAX_MONTHS).optional(),
    category: z.string().min(1).max(60).optional(),
    merchant: z.string().min(1).max(100).optional(),
  })
  .strict();

export type RenderChartInput = z.infer<typeof renderChartInput>;

async function handleRenderChart(
  input: RenderChartInput,
  ctx: ToolContext,
): Promise<unknown> {
  const result = await buildChart(input, {
    userId: ctx.userId,
    displayCurrency: ctx.displayCurrency,
    db: ctx.db,
    timezone: ctx.timezone,
    now: ctx.now,
  });

  if (!result.ok) {
    return { error: result.error };
  }

  const { chart } = result;
  return {
    chartId: chart.chartId,
    kind: chart.kind,
    title: chart.title,
    asOf: chart.asOf,
    pointCount: chartPointCount(chart),
    ...(chart.kind === 'net_worth_vs_benchmark'
      ? { benchmark: BENCHMARK_INDEX_BY_CURRENCY }
      : {}),
    /** Full payload for the M3 stream `chart` event — omit series when feeding the model. */
    chart,
  };
}

export const renderChartTool: ToolDefinition<typeof renderChartInput> = {
  name: 'render_chart',
  label: TOOL_LABELS.render_chart,
  input: renderChartInput,
  handler: handleRenderChart,
};
