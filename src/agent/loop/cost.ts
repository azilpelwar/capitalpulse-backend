/**
 * Chat limits and cost tracking. Model ids and prices live in ../models.ts;
 * the names below are kept so existing imports keep working.
 */
import { ROLE_DEFAULTS, modelFor, priceFor } from '../models.js';

/** The chat model when CHAT_MODEL_ID is not set. */
export const DEFAULT_CHAT_MODEL_ID = ROLE_DEFAULTS.chat.modelId;

/** The small model the router uses when ROUTER_ENABLED is on. */
export const HAIKU_MODEL_ID = ROLE_DEFAULTS.routerLight.modelId;

/** Room for the answer plus the model's thinking, which counts as output. */
export const MAX_OUTPUT_TOKENS = ROLE_DEFAULTS.chat.maxTokens;
/** Sent only to models that still accept temperature (Claude 4.x and older). */
export const TEMPERATURE = 0.2;

/** Max tool invocations in one user turn. The 9th is a TOOL_LIMIT tool error. */
export const MAX_TOOL_CALLS = 8;

export const TURN_TIMEOUT_MS = 90_000;
export const HEARTBEAT_MS = 15_000;
export const THROTTLE_RETRY_MS = 1_000;

/** Defaults of the shared Ask AI + insights budget; see chatCaps(). */
export const USER_DAILY_CAP_USD = 0.5;
export const USER_MONTHLY_CAP_USD = 5;
export const GLOBAL_DAILY_CAP_USD = 5;

/** A USD limit from the environment. Empty, negative or not a number: the default. */
export function capFromEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Limits of the budget Ask AI and AI insights share, in USD. The all-users
 * limit also applies to each user, so raise it too when a daily limit goes above it.
 */
export function chatCaps(): { userDailyUsd: number; userMonthlyUsd: number; allUsersDailyUsd: number } {
  return {
    userDailyUsd: capFromEnv('AI_CAP_CHAT_DAILY_USD', USER_DAILY_CAP_USD),
    userMonthlyUsd: capFromEnv('AI_CAP_CHAT_MONTHLY_USD', USER_MONTHLY_CAP_USD),
    allUsersDailyUsd: capFromEnv('AI_CAP_ALL_USERS_DAILY_USD', GLOBAL_DAILY_CAP_USD),
  };
}

/** Max chat messages one user can send in a rolling minute (burst guard). */
export const USER_MESSAGES_PER_MINUTE = 6;

/** Per-minute limit; CHAT_MESSAGES_PER_MINUTE overrides it (tests raise it). */
export function userMessagesPerMinute(): number {
  const n = Number(process.env.CHAT_MESSAGES_PER_MINUTE);
  return Number.isFinite(n) && n > 0 ? n : USER_MESSAGES_PER_MINUTE;
}

export const HISTORY_LIMIT = 20;

export function chatModelId(): string {
  return modelFor('chat');
}

export function pricesForModel(
  modelId: string,
  inputTokens = 0,
): {
  inputPerMillion: number;
  outputPerMillion: number;
} {
  const price = priceFor(modelId);
  const long = price.longContext;
  if (long && inputTokens > long.aboveInputTokens) {
    return { inputPerMillion: long.inputPerMillion, outputPerMillion: long.outputPerMillion };
  }
  return { inputPerMillion: price.inputPerMillion, outputPerMillion: price.outputPerMillion };
}

/** Round to 6 decimal places to match messages.cost_usd numeric(10,6). */
export function costUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const prices = pricesForModel(modelId, inputTokens);
  const raw =
    (inputTokens * prices.inputPerMillion +
      outputTokens * prices.outputPerMillion) /
    1_000_000;
  return Math.round(raw * 1_000_000) / 1_000_000;
}
