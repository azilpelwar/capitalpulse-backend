/**
 * The one place that names AI models (docs/AI_MODELS.md).
 *
 * - Which model each feature uses (ROLE_DEFAULTS, each with an env override).
 * - What a model costs (PRICES, MODEL_PRICES_JSON override).
 * - What a model accepts in a request (modelTraits), worked out from its
 *   generation, so a model that is not listed here still gets a valid request.
 *
 * Bedrock has no "latest" alias: an id always names one model version. To move
 * to a new model, run `yarn model:check <new id>` and then change the id here
 * or in the env variable. No other file names a Claude model.
 */

export type ModelRole = 'chat' | 'statement' | 'summary' | 'insights' | 'routerLight';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const SONNET = 'us.anthropic.claude-sonnet-5-6';
const HAIKU = 'us.anthropic.claude-haiku-5-5';

/** Default model, env override, effort and output-token limit per feature. */
export const ROLE_DEFAULTS: Record<
  ModelRole,
  { modelId: string; env: string; effort: Effort; maxTokens: number }
> = {
  /** Ask AI chat. */
  chat: { modelId: SONNET, env: 'CHAT_MODEL_ID', effort: 'medium', maxTokens: 8192 },
  /** PDF statement reading and CSV column mapping. Falls back to the chat model. */
  statement: { modelId: SONNET, env: 'STATEMENT_MODEL_ID', effort: 'medium', maxTokens: 24_000 },
  /** Summary of the older part of a long conversation. Falls back to the chat model. */
  summary: { modelId: SONNET, env: 'SUMMARY_MODEL_ID', effort: 'low', maxTokens: 4096 },
  /**
   * AI-written page insights. Falls back to the chat model. Low effort: the
   * answer has to arrive inside API Gateway's 29 s.
   */
  insights: { modelId: SONNET, env: 'INSIGHTS_MODEL_ID', effort: 'low', maxTokens: 4096 },
  /** Small model for plain questions. Only used when ROUTER_ENABLED is on. */
  routerLight: { modelId: HAIKU, env: 'ROUTER_LIGHT_MODEL_ID', effort: 'low', maxTokens: 8192 },
};

/** Output-token limit for the CSV column mapper (a short answer plus thinking). */
export const MAPPING_MAX_TOKENS = 4096;

function envValue(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env[name]?.trim();
  return value && value.length > 0 ? value : null;
}

/** The model a feature uses now: its env variable, else the chat model's, else the default. */
export function modelFor(role: ModelRole, env: NodeJS.ProcessEnv = process.env): string {
  const own = envValue(ROLE_DEFAULTS[role].env, env);
  if (own) return own;
  if (role === 'statement' || role === 'summary' || role === 'insights') return modelFor('chat', env);
  return ROLE_DEFAULTS[role].modelId;
}

export type ParsedModel = { family: string; major: number; minor: number | null };

/**
 * Family and version from any Claude id: with or without a region prefix
 * ("us.", "global."), "anthropic.", a date or a ":0" suffix. null if the id is
 * not a Claude id this pattern knows.
 */
export function parseModelId(modelId: string): ParsedModel | null {
  const id = modelId.toLowerCase();
  const current = /claude-([a-z]+)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/.exec(id);
  if (current) {
    return {
      family: current[1]!,
      major: Number(current[2]),
      minor: current[3] != null ? Number(current[3]) : null,
    };
  }
  // Older naming: claude-3-haiku-20240307, claude-3-5-sonnet-...
  const old = /claude-(\d{1,2})(?:-(\d{1,2}))?-([a-z]+)/.exec(id);
  if (old) {
    return {
      family: old[3]!,
      major: Number(old[1]),
      minor: old[2] != null ? Number(old[2]) : null,
    };
  }
  return null;
}

/** "sonnet-5-6", "haiku-4-5", "sonnet-5". The key used in the price table. */
export function modelKey(modelId: string): string | null {
  const parsed = parseModelId(modelId);
  if (!parsed) return null;
  return parsed.minor == null
    ? `${parsed.family}-${parsed.major}`
    : `${parsed.family}-${parsed.major}-${parsed.minor}`;
}

export type ModelTraits = {
  /** Accepts temperature. Claude 5 and later reject it. */
  sampling: boolean;
  /** Accepts a forced tool choice. Claude 5.5 and later accept only auto. */
  forcedToolChoice: boolean;
  /** Takes output_config.effort. */
  effort: boolean;
};

const LEGACY_TRAITS: ModelTraits = { sampling: true, forcedToolChoice: true, effort: false };
const CURRENT_TRAITS: ModelTraits = { sampling: false, forcedToolChoice: false, effort: true };

/**
 * What a model accepts. Claude 4.x and older keep the old request shape.
 * Everything else, including ids this code has never seen, gets the current
 * shape, because that is what new models require.
 */
export function modelTraits(modelId: string): ModelTraits {
  const parsed = parseModelId(modelId);
  if (parsed && parsed.major < 5) return LEGACY_TRAITS;
  return CURRENT_TRAITS;
}

export type ModelPrice = {
  inputPerMillion: number;
  outputPerMillion: number;
  /** Higher rates for a request whose input is above the threshold. */
  longContext?: { aboveInputTokens: number; inputPerMillion: number; outputPerMillion: number };
};

/**
 * USD per million tokens, Anthropic list prices (checked 2026-12-22). Bedrock
 * bills through AWS Marketplace; if its rate differs, set MODEL_PRICES_JSON.
 */
export const PRICES: Record<string, ModelPrice> = {
  'opus-5-6': { inputPerMillion: 4, outputPerMillion: 20 },
  'opus-5-5': { inputPerMillion: 4, outputPerMillion: 20 },
  'sonnet-5-6': { inputPerMillion: 2, outputPerMillion: 10 },
  'sonnet-5-5': { inputPerMillion: 2, outputPerMillion: 10 },
  'sonnet-5': { inputPerMillion: 2, outputPerMillion: 10 },
  'sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15 },
  'haiku-5-5': {
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    longContext: { aboveInputTokens: 100_000, inputPerMillion: 0.5, outputPerMillion: 2.5 },
  },
  'haiku-4-5': { inputPerMillion: 1, outputPerMillion: 5 },
};

function isPrice(value: unknown): value is { input: number; output: number } {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.input === 'number' && v.input >= 0 && typeof v.output === 'number' && v.output >= 0
  );
}

/** MODEL_PRICES_JSON, e.g. {"sonnet-6": {"input": 2, "output": 10}}. Keys: a model key or a full id. */
function priceOverrides(): Record<string, ModelPrice> {
  const raw = envValue('MODEL_PRICES_JSON');
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, ModelPrice> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isPrice(value)) {
        out[key.toLowerCase()] = { inputPerMillion: value.input, outputPerMillion: value.output };
      }
    }
    return out;
  } catch {
    console.error('MODEL_PRICES_JSON is not valid JSON; ignoring it');
    return {};
  }
}

const warned = new Set<string>();

function highest(prices: ModelPrice[]): ModelPrice {
  return prices.reduce((top, price) =>
    price.outputPerMillion > top.outputPerMillion ? price : top,
  );
}

/**
 * Price of a model. A model with no price entry is charged at the highest
 * known price of its family (else of any model), so a missing entry can make a
 * budget run out early but never lets spending go uncounted or undercounted
 * by a cheaper model's rate.
 */
export function priceFor(modelId: string): ModelPrice {
  const overrides = priceOverrides();
  const key = modelKey(modelId);
  const exact =
    overrides[modelId.toLowerCase()] ?? (key ? (overrides[key] ?? PRICES[key]) : undefined);
  if (exact) return exact;

  const family = parseModelId(modelId)?.family;
  const sameFamily = family
    ? Object.entries(PRICES)
        .filter(([name]) => name.startsWith(`${family}-`))
        .map(([, price]) => price)
    : [];
  const fallback = highest(sameFamily.length > 0 ? sameFamily : Object.values(PRICES));
  if (!warned.has(modelId)) {
    warned.add(modelId);
    console.warn(
      `No price for model ${modelId}; using ${fallback.inputPerMillion}/${fallback.outputPerMillion} USD per million tokens. Add it to src/agent/models.ts or MODEL_PRICES_JSON.`,
    );
  }
  return fallback;
}

/**
 * The model-specific part of a Bedrock Converse request: temperature only
 * where the model takes it, effort only where the model takes it.
 */
export function converseOptions(args: {
  modelId: string;
  maxTokens: number;
  effort: Effort;
  /** Used only by models that still accept temperature. */
  temperature?: number;
}): {
  inferenceConfig: { maxTokens: number; temperature?: number };
  additionalModelRequestFields?: { output_config: { effort: Effort } };
} {
  const traits = modelTraits(args.modelId);
  const inferenceConfig: { maxTokens: number; temperature?: number } = {
    maxTokens: args.maxTokens,
  };
  if (traits.sampling && args.temperature != null) {
    inferenceConfig.temperature = args.temperature;
  }
  return traits.effort
    ? { inferenceConfig, additionalModelRequestFields: { output_config: { effort: args.effort } } }
    : { inferenceConfig };
}
