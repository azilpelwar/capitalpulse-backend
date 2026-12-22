/**
 * Zod-validated tool registry for the chat agent.
 *
 * Tools are registered by sibling M2 issues (#33–#35). This module ships with
 * an empty registry; tests register a dummy tool locally.
 *
 * `ToolContext` is built by the caller from the authorizer — never from model
 * input. Handlers must be stateless and safe to run in parallel.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { DisplayCurrency } from '../contract.js';

/** Minimal DB surface used by tool handlers (Pool or Client). */
export type ToolDb = {
  query: (
    queryText: string,
    values?: unknown[],
  ) => Promise<{ rows: unknown[] }>;
};

/**
 * Auth-derived context injected into every handler.
 * Never accept these fields from model tool input.
 */
export type ToolContext = {
  userId: string;
  conversationId: string;
  displayCurrency: DisplayCurrency;
  /** Read tools use this. In production it is the read-only DB role. */
  db: ToolDb;
  /**
   * Read-write connection for the propose_* tools, which insert a
   * pending_actions row. Falls back to `db` when not set (tests, local).
   */
  writeDb?: ToolDb;
  /**
   * The user's IANA time zone, as their browser reported it (already
   * validated). Decides what "today" and "this month" mean for spending.
   * Not set: the spending default (America/Toronto).
   */
  timezone?: string;
  /** Clock for tools that depend on "today". Tests set it; production leaves it out. */
  now?: () => Date;
};

export type ToolDefinition<I extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  /** Page-3 UI progress label (see `labels.ts`). */
  label: string;
  /** Zod input schema; must be `.strict()` so unknown keys (e.g. userId) fail. */
  input: I;
  handler: (input: z.infer<I>, ctx: ToolContext) => Promise<unknown>;
};

export type BedrockToolSpec = {
  toolSpec: {
    name: string;
    description: string;
    inputSchema: { json: Record<string, unknown> };
  };
};

export type ToolErrorCode = 'UNKNOWN_TOOL' | 'INVALID_INPUT' | 'TOOL_FAILED';

export type ToolErrorResult = {
  error: {
    code: ToolErrorCode;
    message: string;
  };
};

export const TOOL_FAILED_MESSAGE = 'Data is temporarily unavailable.' as const;

/** Default wall-clock budget for a single tool handler (ms). */
export const TOOL_HANDLER_TIMEOUT_MS = 8_000;

/** Matches userId / user_id (any casing) — forbidden on tool input schemas. */
const USER_ID_KEY_RE = /^user_?id$/i;

const tools = new Map<string, ToolDefinition>();

/**
 * Unwrap optional / nullable / default / effects wrappers to the inner schema.
 */
function unwrapZod(schema: z.ZodTypeAny): z.ZodTypeAny {
  let cur: z.ZodTypeAny = schema;
  for (;;) {
    if (
      cur instanceof z.ZodOptional ||
      cur instanceof z.ZodNullable ||
      cur instanceof z.ZodDefault
    ) {
      cur = cur._def.innerType as z.ZodTypeAny;
      continue;
    }
    if (cur instanceof z.ZodEffects) {
      cur = cur._def.schema as z.ZodTypeAny;
      continue;
    }
    break;
  }
  return cur;
}

function assertObjectStrictAndNoUserId(
  toolName: string,
  obj: z.ZodObject<z.ZodRawShape>,
  path: string,
  seen: Set<z.ZodTypeAny>,
): void {
  const unknownKeys = obj._def.unknownKeys;
  if (unknownKeys !== 'strict') {
    throw new Error(
      `Tool "${toolName}": ${path} must use .strict() (unknownKeys=${String(unknownKeys)})`,
    );
  }

  for (const [key, field] of Object.entries(obj.shape)) {
    if (USER_ID_KEY_RE.test(key)) {
      throw new Error(
        `Tool "${toolName}": ${path} must not declare "${key}" (user identity comes from ToolContext)`,
      );
    }
    walkToolSchema(toolName, field as z.ZodTypeAny, `${path}.${key}`, seen);
  }
}

/**
 * Recurse through composite zod types. Nested ZodObjects must be `.strict()`
 * and must not declare userId. Unsupported composites are rejected with a
 * clear registration error (union / record / tuple / intersection / lazy /
 * pipeline / discriminatedUnion are traversed when they wrap objects).
 */
function walkToolSchema(
  toolName: string,
  schema: z.ZodTypeAny,
  path: string,
  seen: Set<z.ZodTypeAny>,
): void {
  const inner = unwrapZod(schema);
  if (seen.has(inner)) {
    return;
  }
  seen.add(inner);

  if (inner instanceof z.ZodObject) {
    assertObjectStrictAndNoUserId(toolName, inner, path, seen);
    return;
  }
  if (inner instanceof z.ZodArray) {
    walkToolSchema(toolName, inner._def.type as z.ZodTypeAny, `${path}[]`, seen);
    return;
  }
  if (inner instanceof z.ZodUnion || inner instanceof z.ZodDiscriminatedUnion) {
    const options = inner._def.options as z.ZodTypeAny[];
    options.forEach((opt, i) => {
      walkToolSchema(toolName, opt, `${path}|${i}`, seen);
    });
    return;
  }
  if (inner instanceof z.ZodIntersection) {
    walkToolSchema(
      toolName,
      inner._def.left as z.ZodTypeAny,
      `${path}&left`,
      seen,
    );
    walkToolSchema(
      toolName,
      inner._def.right as z.ZodTypeAny,
      `${path}&right`,
      seen,
    );
    return;
  }
  if (inner instanceof z.ZodTuple) {
    const items = inner._def.items as z.ZodTypeAny[];
    items.forEach((item, i) => {
      walkToolSchema(toolName, item, `${path}[${i}]`, seen);
    });
    return;
  }
  if (inner instanceof z.ZodRecord) {
    const valueType = inner._def.valueType as z.ZodTypeAny;
    walkToolSchema(toolName, valueType, `${path}.value`, seen);
    return;
  }
  if (inner instanceof z.ZodLazy) {
    walkToolSchema(
      toolName,
      inner._def.getter() as z.ZodTypeAny,
      `${path}.lazy`,
      seen,
    );
    return;
  }
  // ZodPipeline from `.pipe()` — detect via typeName (class may vary by zod minor).
  if (inner._def.typeName === 'ZodPipeline') {
    const def = inner._def as { in: z.ZodTypeAny; out: z.ZodTypeAny };
    walkToolSchema(toolName, def.in, `${path}.in`, seen);
    walkToolSchema(toolName, def.out, `${path}.out`, seen);
    return;
  }
}

/**
 * Enforce registry invariants on a tool's zod input (recursively):
 * - top-level must be a ZodObject
 * - every ZodObject (nested, array element, union member, …) must be `.strict()`
 * - no object may declare a `userId` / `user_id` field
 * - composite schemas (union, record, tuple, intersection, lazy, pipeline)
 *   are traversed so nested objects still get checked
 */
export function assertStrictToolInput(
  toolName: string,
  input: z.ZodTypeAny,
): void {
  const root = unwrapZod(input);
  if (!(root instanceof z.ZodObject)) {
    throw new Error(
      `Tool "${toolName}": input must be a zod object (got ${root._def.typeName})`,
    );
  }
  assertObjectStrictAndNoUserId(toolName, root, 'input', new Set());
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('TOOL_HANDLER_TIMEOUT'));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Register a tool. Throws if a tool with the same name is already registered,
 * if the input schema is not a `.strict()` ZodObject (including nested
 * objects), or if any object shape includes a userId/user_id key.
 */
export function registerTool<I extends z.ZodTypeAny>(
  tool: ToolDefinition<I>,
): void {
  if (tools.has(tool.name)) {
    throw new Error(`Tool already registered: ${tool.name}`);
  }
  assertStrictToolInput(tool.name, tool.input);
  tools.set(tool.name, tool as unknown as ToolDefinition);
}

/** Remove all registered tools (test helper). */
export function clearTools(): void {
  tools.clear();
}

/** Snapshot of currently registered tools (test helper). */
export function listTools(): readonly ToolDefinition[] {
  return [...tools.values()];
}

/**
 * Map registered tools to Bedrock Converse `toolConfig.tools` entries.
 * Uses `zod-to-json-schema` with `$refStrategy: 'none'` so the schema is a
 * plain object (Bedrock requires top-level `type: "object"`).
 */
export function toBedrockToolSpecs(): BedrockToolSpec[] {
  return [...tools.values()].map((tool) => {
    const jsonSchema = zodToJsonSchema(tool.input, {
      $refStrategy: 'none',
      target: 'jsonSchema7',
    }) as Record<string, unknown>;

    // Bedrock does not need the draft meta-schema URI.
    const { $schema: _schema, ...json } = jsonSchema;

    return {
      toolSpec: {
        name: tool.name,
        description: tool.label,
        inputSchema: { json },
      },
    };
  });
}

export type RunToolOptions = {
  /** Override {@link TOOL_HANDLER_TIMEOUT_MS} (tests may use a short budget). */
  handlerTimeoutMs?: number;
};

/**
 * Look up a tool, validate input, run the handler.
 * Never throws: failures become structured `{ error: { code, message } }`.
 * Handlers that exceed the timeout return TOOL_FAILED (generic message).
 */
export async function runTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext,
  options?: RunToolOptions,
): Promise<unknown> {
  const tool = tools.get(name);
  if (!tool) {
    return {
      error: {
        code: 'UNKNOWN_TOOL',
        message: `Unknown tool: ${name}`,
      },
    } satisfies ToolErrorResult;
  }

  const parsed = tool.input.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      error: {
        code: 'INVALID_INPUT',
        message: parsed.error.issues
          .map((issue) => {
            const path =
              issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
            return `${path}${issue.message}`;
          })
          .join('; '),
      },
    } satisfies ToolErrorResult;
  }

  const timeoutMs = options?.handlerTimeoutMs ?? TOOL_HANDLER_TIMEOUT_MS;

  try {
    return await withTimeout(tool.handler(parsed.data, ctx), timeoutMs);
  } catch {
    // Never leak SQL, stack traces, or driver text to the model.
    return {
      error: {
        code: 'TOOL_FAILED',
        message: TOOL_FAILED_MESSAGE,
      },
    } satisfies ToolErrorResult;
  }
}
