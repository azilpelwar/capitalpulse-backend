/**
 * Chat API contract types published for frontend copy.
 * Shapes that are published here must match Notion page 3 exactly.
 *
 * Publishes the page-3 request, error envelope, ActionType, ChartPayload,
 * stream events, and POST /chat/confirm bodies.
 *
 * Source of truth: Notion page 3 — API Contract.
 */
import { z } from 'zod';
import { MAX_MONTHS, MIN_MONTHS } from './spending/monthly.js';
import { PERIOD_PRESETS } from './spending/periods.js';

/** Increasing integer on every streamed event. */
export const SeqSchema = z.number().int().nonnegative();

/**
 * pending_actions.action_type / pending_action.actionType (page 3, decided 2026-10-19).
 * Proposing tool name without the `propose_` prefix.
 */
export const ActionTypeSchema = z.enum([
  'add_to_watchlist',
  'remove_from_watchlist',
  'save_memory',
  'forget_memory',
]);
export type ActionType = z.infer<typeof ActionTypeSchema>;

/**
 * done.stopReason values (page 3, decided 2026-10-19, frontend #11):
 * `end_turn` | `max_tokens` | `content_filtered` | `error`.
 *
 * - `end_turn` — normal finish (Bedrock `end_turn` / `stop_sequence`; also when
 *   the tool limit was hit and the model answered with what it had).
 * - `max_tokens` — answer cut short; backend already streamed the cut-short note.
 * - `content_filtered` — Bedrock `content_filtered` / `guardrail_intervened`.
 * - `error` — turn ended after a stream `error` event.
 *
 * `tool_use` never appears in `done` (the agent loop continues). A client Stop
 * or dropped connection produces no `done` event.
 */
export const StopReasonSchema = z.enum([
  'end_turn',
  'max_tokens',
  'content_filtered',
  'error',
]);
export type StopReason = z.infer<typeof StopReasonSchema>;

export const TextDeltaEventSchema = z.object({
  type: z.literal('text_delta'),
  seq: SeqSchema,
  text: z.string(),
});
export type TextDeltaEvent = z.infer<typeof TextDeltaEventSchema>;

export const DoneEventSchema = z.object({
  type: z.literal('done'),
  seq: SeqSchema,
  stopReason: StopReasonSchema,
});
export type DoneEvent = z.infer<typeof DoneEventSchema>;

/**
 * Stream `error.code` values (page 3). Open string on the event itself;
 * this list is the reference, same pattern as `ApiErrorCodeSchema`.
 * `TOOL_LIMIT` is also returned as a tool-result error so the model can
 * answer with what it has (page 2); it is not only a terminal stream error.
 */
export const StreamErrorCodeSchema = z.enum([
  'TURN_TIMEOUT',
  'MODEL_ERROR',
  'TOOL_LIMIT',
  'INTERNAL',
]);
export type StreamErrorCode = z.infer<typeof StreamErrorCodeSchema>;

export const DisplayCurrencySchema = z.enum(['USD', 'CAD', 'INR']);
export type DisplayCurrency = z.infer<typeof DisplayCurrencySchema>;

/**
 * POST /chat request body (page 3).
 * message is trimmed; empty/whitespace-only and length over 4000 → INVALID_INPUT
 * before streaming (page 5).
 */
/** Collapse whitespace and drop characters that could pass for markup or a new prompt section. */
const contextText = (max: number) =>
  z
    .string()
    .transform((value) =>
      value
        .replace(/[\u0000-\u001f\u007f`<>{}\[\]#*|\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max),
    )
    .pipe(z.string().min(1));

/**
 * What the user had open when they asked, as the app describes it: the page
 * and a few labelled facts (tab, period, filters, the selected item). Labels
 * only, never amounts. It is untrusted text typed by nobody: the prompt
 * presents it as a description, and the model looks numbers up with tools.
 */
export const PageContextSchema = z.object({
  page: z.enum(['overview', 'holdings', 'spending', 'connections', 'settings', 'other']),
  items: z
    .array(z.object({ label: contextText(24), value: contextText(80) }))
    .max(8)
    .default([]),
});
export type PageContext = z.infer<typeof PageContextSchema>;

export const ChatRequestSchema = z.object({
  conversationId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(4000),
  displayCurrency: DisplayCurrencySchema.optional(),
  /** Optional. A context that does not fit the schema is dropped; it never fails the request. */
  context: PageContextSchema.optional().catch(undefined),
  /**
   * Optional IANA time zone of the user's device, so "today" and "this month"
   * in spending answers match the Spending page. Checked by the handler; an
   * unusable value is dropped and never fails the request.
   */
  timezone: z.string().min(1).max(64).optional().catch(undefined),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

/**
 * Known non-stream API error codes (page 3) for reference only.
 * Not enforced on `ApiErrorSchema.error.code` (that stays `z.string()`).
 * Narrowing the envelope to this union needs its own contract-change issue.
 * Stream event codes (`TURN_TIMEOUT`, `MODEL_ERROR`, …) are separate.
 */
export const ApiErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'UNAUTHORIZED',
  'CONVERSATION_NOT_FOUND',
  'USAGE_LIMIT',
  'CHAT_DISABLED',
  'ACTION_NOT_FOUND',
  'ACTION_EXPIRED',
  'ACTION_ALREADY_DECIDED',
  'UNKNOWN_SYMBOL',
  'AMBIGUOUS_SYMBOL',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

/**
 * Confirm outcome on POST /chat/confirm (page 3).
 * `refused` and `limit_reached` added 2026-10-28 (contract change approved by Ankur).
 */
export const ConfirmOutcomeSchema = z.enum([
  'added',
  'removed',
  'already_exists',
  'not_found',
  'saved',
  'forgotten',
  'refused',
  'limit_reached',
]);
export type ConfirmOutcome = z.infer<typeof ConfirmOutcomeSchema>;

/** Confirm/cancel outcome payload on POST /chat/confirm (page 3). */
export const ConfirmResultSchema = z.object({
  outcome: ConfirmOutcomeSchema,
  summary: z.string(),
});
export type ConfirmResult = z.infer<typeof ConfirmResultSchema>;

/**
 * Non-stream error envelope (page 3).
 *
 * Optional fields (same pattern as `resetAt` for `USAGE_LIMIT`):
 * - `resetAt` — only for `USAGE_LIMIT`
 * - `decision` / `result` — only for `ACTION_ALREADY_DECIDED` (backend #26)
 *
 * Repeat decisions on POST /chat/confirm (page 3, decided 2026-10-19):
 * - Same decision again → **200** with the stored `{ status, result }` body
 *   (idempotent; no side effect runs twice).
 * - Opposite decision → **409** `ACTION_ALREADY_DECIDED` with `decision` and
 *   `result` (`result` is `null` when the original decision was `cancelled`).
 *
 * Handler implementation is M3; this file only publishes the types.
 */
export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    resetAt: z.string().optional(),
    decision: z.enum(['confirmed', 'cancelled']).optional(),
    result: ConfirmResultSchema.nullable().optional(),
  }),
  requestId: z.string(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/** Chart kinds (page 3). */
export const ChartKindSchema = z.enum([
  'net_worth',
  'holding_price',
  'holding_value',
  'allocation',
  'holdings_bar',
  'fx_rate',
  'net_worth_vs_benchmark',
  'spending_by_category',
  'spending_by_merchant',
  'spending_trend',
]);
export type ChartKind = z.infer<typeof ChartKindSchema>;

/** Kinds built from card spending. They take period / months / category, not range. */
export const SPENDING_CHART_KINDS = [
  'spending_by_category',
  'spending_by_merchant',
  'spending_trend',
] as const satisfies readonly ChartKind[];
export type SpendingChartKind = (typeof SPENDING_CHART_KINDS)[number];

export function isSpendingChartKind(kind: ChartKind): kind is SpendingChartKind {
  return (SPENDING_CHART_KINDS as readonly ChartKind[]).includes(kind);
}

/** Same presets as GET /spending/period. */
export const SpendingPeriodPresetSchema = z.enum(PERIOD_PRESETS);

const ChartIsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A category key or name. Resolved on the server against the user's own list. */
const ChartCategorySchema = z.string().min(1).max(60);
const ChartMerchantSchema = z.string().min(1).max(100);

export const ChartTypeSchema = z.enum(['line', 'bar', 'pie']);
export type ChartType = z.infer<typeof ChartTypeSchema>;

export const ChartRangeSchema = z.enum(['1W', '1M', '3M', '6M', '1Y']);
export type ChartRange = z.infer<typeof ChartRangeSchema>;

export const ChartGroupBySchema = z.enum([
  'currency',
  'sector',
  'account_type',
  'holding',
]);
export type ChartGroupBy = z.infer<typeof ChartGroupBySchema>;

export const ChartPointSchema = z.object({
  x: z.string(),
  y: z.number(),
  /**
   * Comparison value for the same x. `net_worth_vs_benchmark`: benchmark %.
   * `spending_by_category` / `spending_by_merchant`: the previous period's
   * amount, present only when the user's history reaches that period.
   */
  b: z.number().optional(),
});
export type ChartPoint = z.infer<typeof ChartPointSchema>;

/**
 * ChartPayload (page 3). Series usually has USD/CAD/INR keys; `holding_price`
 * and `fx_rate` have a single native/quote key (currency dropdown hidden).
 */
export const ChartPayloadSchema = z.object({
  chartId: z.string(),
  kind: ChartKindSchema,
  type: ChartTypeSchema,
  title: z.string(),
  range: ChartRangeSchema.nullable(),
  rangeOptions: z.array(ChartRangeSchema),
  params: z.object({
    symbol: z.string().optional(),
    groupBy: ChartGroupBySchema.optional(),
    /** Spending charts: what to send to GET /chart to build the same chart again. */
    period: SpendingPeriodPresetSchema.optional(),
    from: ChartIsoDateSchema.optional(),
    to: ChartIsoDateSchema.optional(),
    months: z.number().int().optional(),
    /** Category key (built-in or the user's own). */
    category: z.string().optional(),
    merchant: z.string().optional(),
  }),
  /**
   * Spending charts have one series, keyed by the user's spending currency,
   * which need not be a display currency; `defaultCurrency` is then the
   * display currency and clients fall back to the only series key.
   */
  defaultCurrency: DisplayCurrencySchema,
  series: z.record(z.string(), z.array(ChartPointSchema)),
  valueFormat: z.enum(['currency', 'percent']),
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  footnotes: z.array(z.string()),
});
export type ChartPayload = z.infer<typeof ChartPayloadSchema>;

/** GET /chart query (page 3). */
export const ChartQuerySchema = z
  .object({
    kind: ChartKindSchema,
    range: ChartRangeSchema.optional(),
    symbol: z.string().min(1).optional(),
    groupBy: ChartGroupBySchema.optional(),
    period: SpendingPeriodPresetSchema.optional(),
    from: ChartIsoDateSchema.optional(),
    to: ChartIsoDateSchema.optional(),
    /** Query strings arrive as text, so this is coerced. */
    months: z.coerce.number().int().min(MIN_MONTHS).max(MAX_MONTHS).optional(),
    category: ChartCategorySchema.optional(),
    merchant: ChartMerchantSchema.optional(),
  })
  .strict();
export type ChartQuery = z.infer<typeof ChartQuerySchema>;

/** GET /chart success body. */
export const ChartResponseSchema = z.object({
  chart: ChartPayloadSchema,
});
export type ChartResponse = z.infer<typeof ChartResponseSchema>;

export const MetaEventSchema = z.object({
  type: z.literal('meta'),
  seq: SeqSchema,
  conversationId: z.string().uuid(),
  messageId: z.string(),
  model: z.string(),
});
export type MetaEvent = z.infer<typeof MetaEventSchema>;

export const ToolStartEventSchema = z.object({
  type: z.literal('tool_start'),
  seq: SeqSchema,
  toolCallId: z.string(),
  name: z.string(),
  label: z.string(),
});
export type ToolStartEvent = z.infer<typeof ToolStartEventSchema>;

export const ToolEndEventSchema = z.object({
  type: z.literal('tool_end'),
  seq: SeqSchema,
  toolCallId: z.string(),
  status: z.enum(['ok', 'error']),
  ms: z.number().int().nonnegative(),
});
export type ToolEndEvent = z.infer<typeof ToolEndEventSchema>;

export const ChartEventSchema = z.object({
  type: z.literal('chart'),
  seq: SeqSchema,
  chart: ChartPayloadSchema,
});
export type ChartEvent = z.infer<typeof ChartEventSchema>;

export const PendingActionEventSchema = z.object({
  type: z.literal('pending_action'),
  seq: SeqSchema,
  pendingActionId: z.string().uuid(),
  actionType: ActionTypeSchema,
  summary: z.string(),
  expiresAt: z.string(),
});
export type PendingActionEvent = z.infer<typeof PendingActionEventSchema>;

export const HeartbeatEventSchema = z.object({
  type: z.literal('heartbeat'),
  seq: SeqSchema,
});
export type HeartbeatEvent = z.infer<typeof HeartbeatEventSchema>;

export const UsageEventSchema = z.object({
  type: z.literal('usage'),
  seq: SeqSchema,
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type UsageEvent = z.infer<typeof UsageEventSchema>;

export const ErrorEventSchema = z.object({
  type: z.literal('error'),
  seq: SeqSchema,
  code: z.string(),
  message: z.string(),
});
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

/** Page-3 NDJSON events. `seq` increases by 1 on every event. */
export const StreamEventSchema = z.discriminatedUnion('type', [
  MetaEventSchema,
  TextDeltaEventSchema,
  ToolStartEventSchema,
  ToolEndEventSchema,
  ChartEventSchema,
  PendingActionEventSchema,
  HeartbeatEventSchema,
  UsageEventSchema,
  ErrorEventSchema,
  DoneEventSchema,
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;

/** POST /chat/confirm body (page 3). */
export const ConfirmRequestSchema = z
  .object({
    pendingActionId: z.string().uuid(),
    decision: z.enum(['confirm', 'cancel']),
  })
  .strict();
export type ConfirmRequest = z.infer<typeof ConfirmRequestSchema>;

export const ConfirmStatusSchema = z.enum(['confirmed', 'cancelled']);
export type ConfirmStatus = z.infer<typeof ConfirmStatusSchema>;

/**
 * 200 body. `result` is null when the decision was cancel (page 3 #26).
 * A repeat of the same decision returns this object unchanged.
 */
export const ConfirmResponseSchema = z.object({
  status: ConfirmStatusSchema,
  result: ConfirmResultSchema.nullable(),
});
export type ConfirmResponse = z.infer<typeof ConfirmResponseSchema>;
