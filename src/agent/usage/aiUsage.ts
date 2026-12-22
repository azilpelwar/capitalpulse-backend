/**
 * AI cost of features other than chat (migration 031, table ai_usage).
 *
 * Chat records its cost on messages.cost_usd and is capped in loop/caps.ts.
 * Any other feature that calls a model does two things here:
 *   1. `checkFeatureCap` before the call: has this user reached the feature's limit?
 *   2. `recordAiUsage` after the call, with the tokens the model reported.
 *
 * `feature` is a free label. A feature nobody configured gets the default
 * limits, so a new AI feature is covered without a change in this file.
 * Limits per feature come from AI_CAP_<FEATURE>_DAILY_USD and
 * AI_CAP_<FEATURE>_MONTHLY_USD (feature upper-cased, other characters as `_`).
 * Resets follow chat: UTC midnight and the 1st of the month.
 */
import { nextUtcMidnight, nextUtcMonth } from '../loop/caps.js';
import { costUsd } from '../loop/cost.js';
import type { ToolDb } from '../tools/registry.js';

/** Feature label for statement reading (PDF read and CSV column suggestions). */
export const STATEMENTS_FEATURE = 'statements';

export const DEFAULT_FEATURE_DAILY_CAP_USD = 5;
export const DEFAULT_FEATURE_MONTHLY_CAP_USD = 15;

const FEATURE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export type FeatureCapDecision =
  | { ok: true }
  | { ok: false; code: 'USAGE_LIMIT'; period: 'day' | 'month'; resetAt: string };

function envKey(feature: string, period: 'DAILY' | 'MONTHLY'): string {
  return `AI_CAP_${feature.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${period}_USD`;
}

function capFromEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function featureCaps(feature: string): { dailyUsd: number; monthlyUsd: number } {
  return {
    dailyUsd: capFromEnv(envKey(feature, 'DAILY'), DEFAULT_FEATURE_DAILY_CAP_USD),
    monthlyUsd: capFromEnv(envKey(feature, 'MONTHLY'), DEFAULT_FEATURE_MONTHLY_CAP_USD),
  };
}

/** Postgres "relation does not exist": migration 031 is not applied yet. */
function tableMissing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42P01';
}

function assertFeature(feature: string): void {
  if (!FEATURE.test(feature)) throw new Error('AI usage feature label is not valid');
}

function reached(sum: number, cap: number): boolean {
  return Math.round(sum * 1_000_000) >= Math.round(cap * 1_000_000);
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Has this user reached the feature's daily or monthly limit? Call before the model. */
export async function checkFeatureCap(
  db: ToolDb,
  userId: string,
  feature: string,
  now: Date = new Date(),
): Promise<FeatureCapDecision> {
  assertFeature(feature);
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  let row: { day?: unknown; month?: unknown } | undefined;
  try {
    const result = await db.query(
      `SELECT
         COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $3), 0) AS day,
         COALESCE(SUM(cost_usd), 0) AS month
       FROM ai_usage
       WHERE user_id = $1 AND feature = $2 AND created_at >= $4`,
      [userId, feature, dayStart.toISOString(), monthStart.toISOString()],
    );
    row = result.rows[0] as typeof row;
  } catch (error) {
    if (tableMissing(error)) return { ok: true };
    throw error;
  }
  const caps = featureCaps(feature);
  if (reached(num(row?.day), caps.dailyUsd)) {
    return { ok: false, code: 'USAGE_LIMIT', period: 'day', resetAt: nextUtcMidnight(now) };
  }
  if (reached(num(row?.month), caps.monthlyUsd)) {
    return { ok: false, code: 'USAGE_LIMIT', period: 'month', resetAt: nextUtcMonth(now) };
  }
  return { ok: true };
}

/**
 * Record one model call. Never throws: a failed record must not fail the
 * feature that already paid for the call. Returns the cost it stored.
 */
export async function recordAiUsage(
  db: ToolDb,
  args: {
    userId: string;
    feature: string;
    modelId: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
  },
): Promise<number> {
  assertFeature(args.feature);
  const inputTokens = Math.max(0, Math.round(num(args.inputTokens)));
  const outputTokens = Math.max(0, Math.round(num(args.outputTokens)));
  const cost = costUsd(args.modelId, inputTokens, outputTokens);
  try {
    await db.query(
      `INSERT INTO ai_usage (user_id, feature, model_id, input_tokens, output_tokens, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [args.userId, args.feature, args.modelId.slice(0, 120), inputTokens, outputTokens, cost],
    );
  } catch (error) {
    if (!tableMissing(error)) console.error('ai_usage record failed', error);
  }
  return cost;
}
