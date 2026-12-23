/**
 * When the model is asked to write a page's insights, and what it costs.
 *
 * The newest run of a (user, page) is kept for a day (`maxAgeHours`, 24).
 * Before the day is over a new run is made only when all of these hold:
 *   - something real changed: the facts that do not move with prices alone
 *     are different (`changeHash`: a purchase, a statement, a holding added,
 *     removed or resized);
 *   - the last run is at least `minHoursBetweenRuns` old (2);
 *   - fewer than `maxRunsPerDay` runs (3) were made for that page today (UTC).
 * After the day is over, any change in the facts (prices included) is enough.
 * The same facts are never sent twice.
 *
 * A run also needs the feature to be on and the user and the app to be inside
 * the AI budget, and the facts to hold no rows of a source that is hidden from
 * AI (`AI_HIDDEN_SOURCES`, ../aiSources.ts). In every other case the stored run (or nothing) comes back
 * and the page keeps its rule-based insights for whatever it does not cover.
 *
 * `savedOnly` never calls a model: it returns what is stored and says in
 * `refreshDue` whether a normal call would write new insights, so a page can
 * show the saved ones at once and fetch new ones in the background.
 *
 * Every run stores its cost on `ai_insight_runs.cost_usd`; `checkUsageCaps`
 * adds those rows to the user's chat spend, so insights and Ask AI share one
 * budget.
 */
import { aiHiddenSources, userHasHiddenRows } from '../aiSources.js';
import { checkUsageCaps } from '../loop/caps.js';
import { costUsd } from '../loop/cost.js';
import type { BedrockClient } from '../loop/types.js';
import { ROLE_DEFAULTS, modelFor } from '../models.js';
import type { ToolDb } from '../tools/registry.js';
import {
  buildSystemPrompt,
  buildUserText,
  checkModelOutput,
  changeHash,
  factsHash,
  numberPack,
  type FactPack,
  type SmartInsight,
} from './smart.js';

/** Shortest time between two runs of one user and page. */
export const DEFAULT_MIN_HOURS_BETWEEN_RUNS = 2;
/** How long a run is kept when nothing real changed. */
export const DEFAULT_MAX_AGE_HOURS = 24;
/** Most runs for one user and page in a UTC day. */
export const DEFAULT_MAX_RUNS_PER_DAY = 3;
/** Fewer facts than this and there is nothing to connect: the rules are enough. */
export const MIN_ITEMS_FOR_AI = 2;
/** API Gateway gives up at 29 s; stop before that so the page gets an answer. */
export const INSIGHTS_TIMEOUT_MS = 24_000;

export type SmartStatus =
  /** Insights written for exactly these facts. */
  | 'ready'
  /** Insights written earlier (see `generatedAt`) for slightly different facts. */
  | 'stale'
  /** Nothing to show: the page uses its rules. `reason` says why. */
  | 'none';

export type SmartReason = 'off' | 'budget' | 'few_facts' | 'model_failed' | 'not_set_up' | 'sources_hidden';

export type SmartResponse = {
  status: SmartStatus;
  reason?: SmartReason;
  generatedAt: string | null;
  insights: SmartInsight[];
  /** Only on a `savedOnly` call: a normal call would write new insights now. */
  refreshDue?: boolean;
};

export function insightsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AI_INSIGHTS_MODE !== 'off';
}

export function insightsModelId(env: NodeJS.ProcessEnv = process.env): string {
  return modelFor('insights', env);
}

function envNumber(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function minHoursBetweenRuns(env: NodeJS.ProcessEnv = process.env): number {
  return envNumber(env.AI_INSIGHTS_MIN_HOURS, DEFAULT_MIN_HOURS_BETWEEN_RUNS);
}

export function maxAgeHours(env: NodeJS.ProcessEnv = process.env): number {
  return envNumber(env.AI_INSIGHTS_MAX_AGE_HOURS, DEFAULT_MAX_AGE_HOURS);
}

export function maxRunsPerDay(env: NodeJS.ProcessEnv = process.env): number {
  return envNumber(env.AI_INSIGHTS_MAX_RUNS_PER_DAY, DEFAULT_MAX_RUNS_PER_DAY);
}

/** Postgres "relation does not exist": migration 032 is not applied yet. */
export function tableMissing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42P01';
}

/** facts_hash of a call that timed out: counted in the budget, never served to a page. */
const TIMED_OUT = 'timed_out';

type RunRow = {
  facts_hash: string;
  change_hash: string | null;
  result: unknown;
  created_at: string | Date;
  runs_today: string | number | null;
};

function storedInsights(result: unknown): SmartInsight[] {
  const list = (result as { insights?: unknown } | null)?.insights;
  return Array.isArray(list) ? (list as SmartInsight[]) : [];
}

export async function smartInsights(
  deps: { db: ToolDb; bedrock: () => BedrockClient; now?: Date; env?: NodeJS.ProcessEnv },
  userId: string,
  pack: FactPack,
  options: { savedOnly?: boolean } = {},
): Promise<SmartResponse> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const none = (reason: SmartReason): SmartResponse => ({ status: 'none', reason, generatedAt: null, insights: [] });
  if (!insightsEnabled(env)) return none('off');
  // The page worked the facts out from every row, so the server cannot take a
  // hidden source's rows back out of them. Investment facts hold no
  // transaction rows; for every other topic, a user with rows from a hidden
  // source gets no AI insights (stored ones included) and keeps the rules.
  if (pack.topic !== 'investments' && (await userHasHiddenRows(deps.db, userId, aiHiddenSources(env)))) {
    return none('sources_hidden');
  }

  let last: RunRow | undefined;
  try {
    const found = await deps.db.query(
      `SELECT facts_hash, change_hash, result, created_at,
              (SELECT COUNT(*) FROM ai_insight_runs t
                WHERE t.user_id = $1 AND t.page = $2 AND t.created_at >= $3) AS runs_today
         FROM ai_insight_runs
        WHERE user_id = $1 AND page = $2 AND facts_hash <> '${TIMED_OUT}'
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [userId, pack.page, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()],
    );
    last = found.rows[0] as RunRow | undefined;
  } catch (error) {
    if (tableMissing(error)) return none('not_set_up');
    throw error;
  }

  const hash = factsHash(pack);
  const stored = (status: SmartStatus, reason?: SmartReason): SmartResponse => ({
    status,
    ...(reason ? { reason } : {}),
    generatedAt: new Date(last!.created_at).toISOString(),
    insights: storedInsights(last!.result),
  });
  if (last && last.facts_hash === hash) return stored('ready');

  if (pack.items.length < MIN_ITEMS_FOR_AI) return last ? stored('stale', 'few_facts') : none('few_facts');
  const change = changeHash(pack);
  if (last) {
    const ageHours = (now.getTime() - new Date(last.created_at).getTime()) / 3_600_000;
    if (ageHours < maxAgeHours(env)) {
      // Inside its day: only a real change, not too soon, not too often.
      const realChange = last.change_hash !== change;
      const tooSoon = ageHours < minHoursBetweenRuns(env);
      const tooMany = Number(last.runs_today ?? 0) >= maxRunsPerDay(env);
      if (!realChange || tooSoon || tooMany) return stored('stale');
    }
  }
  const caps = await checkUsageCaps(deps.db, userId, now, { countMessageBurst: false });
  if (!caps.ok) return last ? stored('stale', 'budget') : none('budget');
  if (options.savedOnly) {
    return last
      ? { ...stored('stale'), refreshDue: true }
      : { status: 'none', generatedAt: null, insights: [], refreshDue: true };
  }

  const modelId = insightsModelId(env);
  const numbered = numberPack(pack);
  const system = buildSystemPrompt(pack.topic);
  const userText = buildUserText(pack, numbered);
  const { maxTokens, effort } = ROLE_DEFAULTS.insights;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INSIGHTS_TIMEOUT_MS);
  let completed: { text: string; inputTokens: number; outputTokens: number };
  try {
    completed = await deps.bedrock().complete({
      modelId,
      system,
      userText,
      maxTokens,
      effort,
      signal: controller.signal,
    });
  } catch (error) {
    console.error('smart insights model call failed', { page: pack.page, name: (error as Error)?.name });
    if (controller.signal.aborted) {
      // Bedrock may bill a call we gave up on, and reports no tokens for it.
      // Count the most it can have cost, so retries always end at the budget.
      const inputTokens = Math.ceil((system.length + userText.length) / 3);
      await deps.db.query(
        `INSERT INTO ai_insight_runs (user_id, page, facts_hash, result, model_id, input_tokens, output_tokens, cost_usd, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)`,
        [userId, pack.page, TIMED_OUT, JSON.stringify({ insights: [] }), modelId.slice(0, 120), inputTokens, maxTokens, costUsd(modelId, inputTokens, maxTokens), now.toISOString()],
      );
    }
    return last ? stored('stale', 'model_failed') : none('model_failed');
  } finally {
    clearTimeout(timer);
  }

  const checked = checkModelOutput(completed.text, pack, numbered);
  const cost = costUsd(modelId, completed.inputTokens, completed.outputTokens);
  console.log('smart insights run', {
    page: pack.page,
    items: pack.items.length,
    kept: checked.insights.length,
    dropped: checked.dropped,
    inputTokens: completed.inputTokens,
    outputTokens: completed.outputTokens,
    costUsd: cost,
  });
  // Stored even when nothing passed the checks: the call was paid for, and the
  // row stops the same facts from being sent again.
  await deps.db.query(
    `INSERT INTO ai_insight_runs (user_id, page, facts_hash, change_hash, result, model_id, input_tokens, output_tokens, cost_usd, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)`,
    [
      userId,
      pack.page,
      hash,
      change,
      JSON.stringify({ insights: checked.insights }),
      modelId.slice(0, 120),
      completed.inputTokens,
      completed.outputTokens,
      cost,
      now.toISOString(),
    ],
  );
  // Keep a short history per page: enough for the budget sums of this month.
  await deps.db.query(
    `DELETE FROM ai_insight_runs
      WHERE user_id = $1 AND page = $2 AND created_at < $3::timestamptz - interval '62 days'`,
    [userId, pack.page, now.toISOString()],
  );
  return { status: 'ready', generatedAt: now.toISOString(), insights: checked.insights };
}
