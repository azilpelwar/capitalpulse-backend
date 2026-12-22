/**
 * One user turn: caps, history, ConverseStream, parallel tools, persistence.
 * The model never sees a chart payload — only chartId/kind/title/asOf/pointCount.
 */
import type { Writable } from 'node:stream';
import type {
  ApiError,
  ChartPayload,
  DisplayCurrency,
  StopReason,
  StreamEvent,
  PageContext,
} from '../contract.js';
import { ActionTypeSchema } from '../contract.js';
import { writeNdjsonLine } from '../ndjson.js';
import { loadUserMemories } from '../memory/load.js';
import {
  PROPOSE_TOOL_LABEL,
  TOOL_LABELS,
  type ToolName,
} from '../tools/labels.js';
import {
  runTool,
  toBedrockToolSpecs,
  type ToolDb,
} from '../tools/registry.js';
import { isThrottleError } from './bedrock.js';
import { checkUsageCaps } from './caps.js';
import { isToolError, splitChartForModel } from './chartStrip.js';
import { maybeSummarize } from './summary.js';
import {
  chatModelId,
  costUsd,
  HEARTBEAT_MS,
  HISTORY_LIMIT,
  MAX_OUTPUT_TOKENS,
  MAX_TOOL_CALLS,
  TEMPERATURE,
  THROTTLE_RETRY_MS,
  TURN_TIMEOUT_MS,
} from './cost.js';
import { hashUserId } from './hash.js';
import { buildSystemPrompt, TOOL_DESCRIPTIONS } from './prompt.js';
import { isHaikuModel, routerEnabled, selectChatModel, sonnetModelId } from './router.js';
import {
  appendUserMessage,
  normalizeForConverse,
  prependSummary,
  rowsToMessages,
} from './converse.js';
import {
  createConversation,
  findOwnedConversation,
  insertMessage,
  lastAssistantModelId,
  loadHistory,
} from './store.js';
import type {
  BedrockClient,
  ChatContentBlock,
  ConverseInput,
  MetricsClient,
  ModelCallTrace,
  ModelEvent,
  ToolTrace,
  TurnLog,
} from './types.js';

const CUT_SHORT_NOTE =
  '\n\n_(Answer was cut short. Ask me to continue.)_';
const CONTENT_FILTERED_NOTE = "*(I can't help with that one.)*";
const MODEL_ERROR_MESSAGE =
  'The assistant is temporarily unavailable. Please try again.';
const TIMEOUT_MESSAGE = 'This reply took too long and was stopped.';
const INTERNAL_MESSAGE = 'Something went wrong. Please try again.';
const TOOL_LIMIT_MESSAGE =
  'Tool call limit reached for this turn. Answer with the data you already have.';

export type ChatDeps = {
  db: ToolDb;
  /** Read-only connection for read tools. Defaults to `db`. */
  toolDb?: ToolDb;
  bedrock: BedrockClient;
  metrics: MetricsClient;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (line: TurnLog) => void;
  turnTimeoutMs: number;
  heartbeatMs: number;
  throttleRetryMs: number;
};

export function defaultTimingDeps(): Pick<
  ChatDeps,
  'now' | 'sleep' | 'log' | 'turnTimeoutMs' | 'heartbeatMs' | 'throttleRetryMs'
> {
  return {
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => {
      console.log(JSON.stringify(line));
    },
    turnTimeoutMs: TURN_TIMEOUT_MS,
    heartbeatMs: HEARTBEAT_MS,
    throttleRetryMs: THROTTLE_RETRY_MS,
  };
}

let timingOverride: Partial<ReturnType<typeof defaultTimingDeps>> | null = null;

/** Tests only. Pass null to restore production timing. */
export function setChatTimingForTests(
  value: Partial<ReturnType<typeof defaultTimingDeps>> | null,
): void {
  timingOverride = value;
}

export function resolveTiming(): ReturnType<typeof defaultTimingDeps> {
  return { ...defaultTimingDeps(), ...(timingOverride ?? {}) };
}

type ToolRequest = {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  invalid: boolean;
};

export type LiveResponse = {
  texts: string[];
  /** Text per content block, to rebuild the reply in the order it arrived. */
  textByIndex: Map<number, string>;
  /** Thinking blocks of this model call, by content block index. */
  reasoning: Map<number, { text: string; signature?: string; redacted?: Uint8Array }>;
  tools: Map<
    number,
    { toolUseId: string; name: string; json: string; closed: boolean }
  >;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
};

export async function runChatTurn(args: {
  responseStream: Writable;
  requestId: string;
  userId: string;
  message: string;
  conversationId?: string;
  displayCurrency: DisplayCurrency;
  /** What the user had open when they asked (already validated and bounded). */
  pageContext?: PageContext;
  /** The user's IANA time zone (already validated), for spending tools. */
  timezone?: string;
  deps: ChatDeps;
  openStream: (stream: Writable) => Writable;
  writeJsonError: (status: number, body: ApiError) => void;
}): Promise<void> {
  const { deps } = args;
  const started = deps.now().getTime();
  let modelId = chatModelId();
  const userIdHash = hashUserId(args.userId);
  let conversationId: string | null = args.conversationId ?? null;
  let stopReason: StopReason | null = null;
  let errorCode: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalCost = 0;
  const modelCalls: ModelCallTrace[] = [];
  const tools: ToolTrace[] = [];
  let logged = false;
  let openedStream = false;

  const finishLog = () => {
    if (logged) return;
    logged = true;
    deps.log({
      requestId: args.requestId,
      userIdHash,
      conversationId,
      modelId,
      inputTokens,
      outputTokens,
      costUsd: totalCost,
      latencyMs: Math.max(0, deps.now().getTime() - started),
      modelCalls,
      tools,
      stopReason,
      errorCode,
    });
  };

  try {
    const cap = await checkUsageCaps(deps.db, args.userId, deps.now());
    if (!cap.ok) {
      errorCode = cap.code;
      await deps.metrics.put('UsageLimitHits', 1);
      if (cap.status === 429) {
        args.writeJsonError(429, {
          error: {
            code: 'USAGE_LIMIT',
            message: 'Usage limit reached. Try again after the reset time.',
            resetAt: cap.resetAt,
          },
          requestId: args.requestId,
        });
      } else {
        args.writeJsonError(503, {
          error: {
            code: 'CHAT_DISABLED',
            message: 'Chat is temporarily unavailable.',
          },
          requestId: args.requestId,
        });
      }
      return;
    }

    if (args.conversationId) {
      const owned = await findOwnedConversation(
        deps.db,
        args.userId,
        args.conversationId,
      );
      if (!owned) {
        errorCode = 'CONVERSATION_NOT_FOUND';
        args.writeJsonError(404, {
          error: {
            code: 'CONVERSATION_NOT_FOUND',
            message: 'Conversation not found',
          },
          requestId: args.requestId,
        });
        return;
      }
      conversationId = args.conversationId;
    } else {
      conversationId = await createConversation(
        deps.db,
        args.userId,
        args.message.slice(0, 60),
      );
    }

    const httpStream = args.openStream(args.responseStream);
    openedStream = true;
    let seq = 0;
    let clientOpen = true;
    const emit = (event: StreamEvent) => {
      if (!clientOpen) return;
      try {
        if (httpStream.destroyed || httpStream.writableEnded) {
          clientOpen = false;
          return;
        }
        writeNdjsonLine(httpStream, event);
      } catch {
        clientOpen = false;
      }
    };
    httpStream.on('error', () => {
      clientOpen = false;
    });

    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const deadline = started + deps.turnTimeoutMs;
    const abort = new AbortController();
    let toolCallsUsed = 0;

    const timedOut = () => deps.now().getTime() >= deadline;

    try {
      try {
      const summarized = await maybeSummarize(
        deps.db,
        deps.bedrock,
        args.userId,
        conversationId,
        abort.signal,
      );
      inputTokens += summarized.inputTokens;
      outputTokens += summarized.outputTokens;
      totalCost += summarized.costUsd;
      const historyRows = await loadHistory(
        deps.db,
        args.userId,
        conversationId,
        HISTORY_LIMIT,
      );
      const messages = prependSummary(
        normalizeForConverse(rowsToMessages(historyRows)),
        summarized.summary,
      );
      const userContent: ChatContentBlock[] = [{ text: args.message }];
      const userMessageId = await insertMessage(deps.db, {
        conversationId,
        userId: args.userId,
        role: 'user',
        // Kept beside the text so the app can show "Asked on ..." after a reload.
        // It is never replayed to the model as part of the history.
        content: args.pageContext
          ? [...userContent, { pageContext: args.pageContext }]
          : userContent,
      });
      appendUserMessage(messages, userContent);

      if (routerEnabled()) {
        const previous = await lastAssistantModelId(
          deps.db,
          args.userId,
          conversationId,
        );
        modelId = selectChatModel({
          enabled: true,
          message: args.message,
          previousEscalated:
            previous != null && !isHaikuModel(previous),
        });
      }

      emit({
        type: 'meta',
        seq: seq++,
        conversationId,
        messageId: userMessageId,
        model: modelId,
      });
      heartbeat = setInterval(() => {
        emit({ type: 'heartbeat', seq: seq++ });
      }, deps.heartbeatMs);
      heartbeat.unref?.();

      const memories = await loadUserMemories(deps.db, args.userId);
      const system = buildSystemPrompt(args.displayCurrency, memories, args.pageContext);
      let round = 0;
      let escalatedForMaxTokens = false;
      const maxRounds = MAX_TOOL_CALLS + 2;

      while (round < maxRounds) {
        round += 1;
        if (routerEnabled() && round >= 3 && isHaikuModel(modelId)) {
          modelId = sonnetModelId();
        }
        if (timedOut()) {
          errorCode = 'TURN_TIMEOUT';
          stopReason = 'error';
          emit({
            type: 'error',
            seq: seq++,
            code: 'TURN_TIMEOUT',
            message: TIMEOUT_MESSAGE,
          });
          break;
        }

        const callStarted = deps.now().getTime();
        const input: ConverseInput = {
          modelId,
          system,
          messages,
          temperature: TEMPERATURE,
          maxTokens: MAX_OUTPUT_TOKENS,
          tools: toolSpecs(),
        };
        const live = await streamModel({
          deps,
          input,
          abort,
          deadline,
          emitText: (text) => {
            emit({ type: 'text_delta', seq: seq++, text });
          },
        });

        if (live === 'timeout') {
          abort.abort();
          errorCode = 'TURN_TIMEOUT';
          stopReason = 'error';
          emit({
            type: 'error',
            seq: seq++,
            code: 'TURN_TIMEOUT',
            message: TIMEOUT_MESSAGE,
          });
          break;
        }
        if (live === 'model_error') {
          errorCode = 'MODEL_ERROR';
          stopReason = 'error';
          emit({
            type: 'error',
            seq: seq++,
            code: 'MODEL_ERROR',
            message: MODEL_ERROR_MESSAGE,
          });
          break;
        }

        const callCost = costUsd(modelId, live.inputTokens, live.outputTokens);
        inputTokens += live.inputTokens;
        outputTokens += live.outputTokens;
        totalCost += callCost;
        modelCalls.push({
          latencyMs: Math.max(0, deps.now().getTime() - callStarted),
          inputTokens: live.inputTokens,
          outputTokens: live.outputTokens,
        });

        const mapped = mapStop(live.stopReason);
        if (mapped === 'max_tokens') {
          if (
            routerEnabled() &&
            isHaikuModel(modelId) &&
            !escalatedForMaxTokens
          ) {
            escalatedForMaxTokens = true;
            modelId = sonnetModelId();
            continue;
          }
          emit({ type: 'text_delta', seq: seq++, text: CUT_SHORT_NOTE });
          const content: ChatContentBlock[] = [
            { text: live.texts.join('') + CUT_SHORT_NOTE },
          ];
          await insertMessage(deps.db, {
            conversationId,
            userId: args.userId,
            role: 'assistant',
            content,
            modelId,
            inputTokens: live.inputTokens,
            outputTokens: live.outputTokens,
            costUsd: callCost,
            latencyMs: modelCalls[modelCalls.length - 1]?.latencyMs ?? 0,
          });
          stopReason = 'max_tokens';
          break;
        }
        if (mapped === 'content_filtered') {
          emit({ type: 'text_delta', seq: seq++, text: CONTENT_FILTERED_NOTE });
          await insertMessage(deps.db, {
            conversationId,
            userId: args.userId,
            role: 'assistant',
            content: [
              { text: live.texts.join('') + CONTENT_FILTERED_NOTE },
            ],
            modelId,
            inputTokens: live.inputTokens,
            outputTokens: live.outputTokens,
            costUsd: callCost,
            latencyMs: modelCalls[modelCalls.length - 1]?.latencyMs ?? 0,
          });
          stopReason = 'content_filtered';
          break;
        }
        if (mapped === 'error') {
          errorCode = 'MODEL_ERROR';
          stopReason = 'error';
          await insertMessage(deps.db, {
            conversationId,
            userId: args.userId,
            role: 'assistant',
            content: [{ text: live.texts.join('') }],
            modelId,
            inputTokens: live.inputTokens,
            outputTokens: live.outputTokens,
            costUsd: callCost,
            latencyMs: modelCalls[modelCalls.length - 1]?.latencyMs ?? 0,
          });
          emit({
            type: 'error',
            seq: seq++,
            code: 'MODEL_ERROR',
            message: MODEL_ERROR_MESSAGE,
          });
          break;
        }

        const requests = toolRequests(live);
        if (mapped !== 'tool_use' || requests.length === 0) {
          await insertMessage(deps.db, {
            conversationId,
            userId: args.userId,
            role: 'assistant',
            content: [{ text: live.texts.join('') }],
            modelId,
            inputTokens: live.inputTokens,
            outputTokens: live.outputTokens,
            costUsd: callCost,
            latencyMs: modelCalls[modelCalls.length - 1]?.latencyMs ?? 0,
          });
          stopReason = 'end_turn';
          break;
        }

        const assistantBlocks: ChatContentBlock[] = [];
        const text = live.texts.join('');
        if (text.length > 0) assistantBlocks.push({ text });
        for (const req of requests) {
          assistantBlocks.push({
            toolUse: {
              toolUseId: req.toolUseId,
              name: req.name,
              input: req.input,
            },
          });
        }
        await insertMessage(deps.db, {
          conversationId,
          userId: args.userId,
          role: 'assistant',
          content: assistantBlocks,
          modelId,
          inputTokens: live.inputTokens,
          outputTokens: live.outputTokens,
          costUsd: callCost,
          latencyMs: modelCalls[modelCalls.length - 1]?.latencyMs ?? 0,
        });
        // The stored row has no thinking blocks. The copy sent back with the
        // tool results must carry them, unchanged and in their original order.
        messages.push({
          role: 'assistant',
          content: withReasoning(live, requests, assistantBlocks),
        });

        const outcomes = await runTools({
          requests,
          toolCallsUsed,
          deps,
          userId: args.userId,
          conversationId,
          displayCurrency: args.displayCurrency,
          ...(args.timezone ? { timezone: args.timezone } : {}),
          emitStart: (req) => {
            emit({
              type: 'tool_start',
              seq: seq++,
              toolCallId: req.toolUseId,
              name: req.name,
              label: labelForName(req.name),
            });
          },
          emitEnd: (req, status, ms) => {
            emit({
              type: 'tool_end',
              seq: seq++,
              toolCallId: req.toolUseId,
              status,
              ms,
            });
          },
          emitChart: (chart: ChartPayload) => {
            emit({ type: 'chart', seq: seq++, chart });
          },
          emitPending: (pending) => {
            emit({ type: 'pending_action', seq: seq++, ...pending });
          },
          onTrace: (trace) => {
            tools.push(trace);
            if (trace.status === 'error') {
              void deps.metrics.put('ToolErrors', 1);
            }
          },
        });
        toolCallsUsed += requests.length;
        if (
          routerEnabled() &&
          outcomes.some((outcome) => outcome.status === 'error')
        ) {
          modelId = sonnetModelId();
        }

        const resultBlocks: ChatContentBlock[] = outcomes.map((outcome) => ({
          toolResult: {
            toolUseId: outcome.toolUseId,
            status: outcome.status,
            content: [{ json: outcome.forModel }],
          },
        }));
        for (const outcome of outcomes) {
          await insertMessage(deps.db, {
            conversationId,
            userId: args.userId,
            role: 'tool',
            content: [
              {
                toolResult: {
                  toolUseId: outcome.toolUseId,
                  status: outcome.status,
                  content: [{ json: outcome.stored ?? outcome.forModel }],
                },
              },
            ],
            latencyMs: outcome.ms,
          });
        }
        messages.push({ role: 'user', content: resultBlocks });

        if (timedOut()) {
          errorCode = 'TURN_TIMEOUT';
          stopReason = 'error';
          emit({
            type: 'error',
            seq: seq++,
            code: 'TURN_TIMEOUT',
            message: TIMEOUT_MESSAGE,
          });
          break;
        }
      }

      if (stopReason == null && errorCode == null) {
        stopReason = 'end_turn';
      }
      emit({
        type: 'usage',
        seq: seq++,
        inputTokens,
        outputTokens,
        costUsd: round6(totalCost),
      });
      emit({
        type: 'done',
        seq: seq++,
        stopReason: stopReason ?? 'error',
      });
      await deps.metrics.put('ChatTurns', 1);
      if (totalCost > 0) {
        await deps.metrics.put('ChatCostUSD', round6(totalCost));
      }
      } catch {
        errorCode = errorCode ?? 'INTERNAL';
        stopReason = 'error';
        emit({
          type: 'error',
          seq: seq++,
          code: 'INTERNAL',
          message: INTERNAL_MESSAGE,
        });
        emit({
          type: 'usage',
          seq: seq++,
          inputTokens,
          outputTokens,
          costUsd: round6(totalCost),
        });
        emit({
          type: 'done',
          seq: seq++,
          stopReason: 'error',
        });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      try {
        if (!httpStream.writableEnded && !httpStream.destroyed) {
          httpStream.end();
        }
      } catch {
        clientOpen = false;
      }
    }
  } catch {
    if (!openedStream && !logged && errorCode == null) {
      errorCode = 'INTERNAL';
      stopReason = 'error';
      args.writeJsonError(500, {
        error: { code: 'INTERNAL', message: INTERNAL_MESSAGE },
        requestId: args.requestId,
      });
    }
  } finally {
    finishLog();
  }
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function toolSpecs() {
  return toBedrockToolSpecs().map((spec) => {
    const description = TOOL_DESCRIPTIONS[spec.toolSpec.name];
    if (!description) return spec;
    return {
      toolSpec: {
        name: spec.toolSpec.name,
        description,
        inputSchema: spec.toolSpec.inputSchema,
      },
    };
  });
}

function labelForName(name: string): string {
  if (name in TOOL_LABELS) {
    return TOOL_LABELS[name as ToolName];
  }
  if (name.startsWith('propose_')) return PROPOSE_TOOL_LABEL;
  return 'Running a tool';
}

function mapStop(
  reason: string | null,
): 'end_turn' | 'max_tokens' | 'content_filtered' | 'tool_use' | 'error' {
  switch (reason) {
    case 'max_tokens':
      return 'max_tokens';
    case 'content_filtered':
    case 'guardrail_intervened':
    case 'refusal':
      return 'content_filtered';
    case 'tool_use':
      return 'tool_use';
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'model_error':
    case 'model_context_window_exceeded':
      return 'error';
    default:
      return reason == null ? 'end_turn' : 'error';
  }
}

/**
 * The assistant message to send back with tool results. When the model
 * returned thinking blocks, rebuild the message in the order the blocks
 * arrived, thinking included. Otherwise it is the stored message.
 */
export function withReasoning(
  live: LiveResponse,
  requests: ToolRequest[],
  stored: ChatContentBlock[],
): ChatContentBlock[] {
  if (live.reasoning.size === 0) return stored;
  const byId = new Map(requests.map((req) => [req.toolUseId, req]));
  const indexes = new Set<number>([
    ...live.reasoning.keys(),
    ...live.textByIndex.keys(),
    ...live.tools.keys(),
  ]);
  const blocks: ChatContentBlock[] = [];
  for (const index of [...indexes].sort((a, b) => a - b)) {
    const thought = live.reasoning.get(index);
    if (thought) {
      blocks.push({
        reasoningContent: thought.redacted
          ? { redactedContent: thought.redacted }
          : {
              reasoningText:
                thought.signature != null
                  ? { text: thought.text, signature: thought.signature }
                  : { text: thought.text },
            },
      });
      continue;
    }
    const text = live.textByIndex.get(index);
    if (text != null) {
      if (text.length > 0) blocks.push({ text });
      continue;
    }
    const tool = live.tools.get(index);
    const req = tool ? byId.get(tool.toolUseId) : undefined;
    if (req) {
      blocks.push({
        toolUse: { toolUseId: req.toolUseId, name: req.name, input: req.input },
      });
    }
  }
  return blocks;
}

export function toolRequests(live: LiveResponse): ToolRequest[] {
  const requests: ToolRequest[] = [];
  const indexes = [...live.tools.keys()].sort((a, b) => a - b);
  for (const index of indexes) {
    const tool = live.tools.get(index);
    if (!tool) continue;
    if (!tool.closed) {
      // Incomplete toolUse (max_tokens cuts this path before we get here
      // when stop is max_tokens). Drop it: do not run, do not emit.
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(tool.json.length > 0 ? tool.json : '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        requests.push({
          toolUseId: tool.toolUseId,
          name: tool.name,
          input: {},
          invalid: true,
        });
        continue;
      }
      requests.push({
        toolUseId: tool.toolUseId,
        name: tool.name,
        input: parsed as Record<string, unknown>,
        invalid: false,
      });
    } catch {
      requests.push({
        toolUseId: tool.toolUseId,
        name: tool.name,
        input: {},
        invalid: true,
      });
    }
  }
  return requests;
}

async function streamModel(args: {
  deps: ChatDeps;
  input: ConverseInput;
  abort: AbortController;
  deadline: number;
  emitText: (text: string) => void;
}): Promise<LiveResponse | 'timeout' | 'model_error'> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const live = emptyLive();
    let sawOutput = false;
    try {
      const iter = args.deps.bedrock
        .converse(args.input, args.abort.signal)
        [Symbol.asyncIterator]();
      let throttled = false;
      for (;;) {
        const ms = args.deadline - args.deps.now().getTime();
        if (ms <= 0) return 'timeout';
        const step = await raceNext(iter, ms);
        if (step === 'timeout') return 'timeout';
        if (step.done) break;
        const event = step.value;
        if (event.type === 'throttle') {
          throttled = true;
          break;
        }
        applyEvent(live, event, args.emitText);
        if (event.type === 'text' || event.type === 'tool_start') {
          sawOutput = true;
        }
      }
      if (!throttled) return live;
      if (sawOutput || attempt === 1) return 'model_error';
      await args.deps.sleep(args.deps.throttleRetryMs);
    } catch (err) {
      if (isThrottleError(err) && !sawOutput && attempt === 0) {
        await args.deps.sleep(args.deps.throttleRetryMs);
        continue;
      }
      return 'model_error';
    }
  }
  return 'model_error';
}

export function emptyLive(): LiveResponse {
  return {
    texts: [],
    textByIndex: new Map(),
    reasoning: new Map(),
    tools: new Map(),
    stopReason: null,
    inputTokens: 0,
    outputTokens: 0,
  };
}

export function applyEvent(
  live: LiveResponse,
  event: ModelEvent,
  emitText: (text: string) => void,
): void {
  switch (event.type) {
    case 'text':
      live.texts.push(event.text);
      live.textByIndex.set(event.index, (live.textByIndex.get(event.index) ?? '') + event.text);
      emitText(event.text);
      return;
    case 'reasoning': {
      const block = live.reasoning.get(event.index) ?? { text: '' };
      if (event.text) block.text += event.text;
      if (event.signature) block.signature = (block.signature ?? '') + event.signature;
      if (event.redacted) block.redacted = event.redacted;
      live.reasoning.set(event.index, block);
      return;
    }
    case 'tool_start':
      live.tools.set(event.index, {
        toolUseId: event.toolUseId,
        name: event.name,
        json: '',
        closed: false,
      });
      return;
    case 'tool_delta': {
      const tool = live.tools.get(event.index);
      if (tool) tool.json += event.input;
      return;
    }
    case 'tool_stop': {
      const tool = live.tools.get(event.index);
      if (tool) tool.closed = true;
      return;
    }
    case 'stop':
      live.stopReason = event.stopReason;
      return;
    case 'usage':
      live.inputTokens = event.inputTokens;
      live.outputTokens = event.outputTokens;
      return;
    case 'throttle':
      return;
    default: {
      const _never: never = event;
      void _never;
    }
  }
}

async function raceNext(
  iter: AsyncIterator<ModelEvent>,
  ms: number,
): Promise<IteratorResult<ModelEvent> | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([iter.next(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ToolOutcome = {
  toolUseId: string;
  status: 'success' | 'error';
  forModel: unknown;
  /** Persisted form. Charts stay here and are stripped again on history load. */
  stored?: unknown;
  ms: number;
};

async function runTools(args: {
  requests: ToolRequest[];
  toolCallsUsed: number;
  deps: ChatDeps;
  userId: string;
  conversationId: string;
  displayCurrency: DisplayCurrency;
  timezone?: string;
  emitStart: (req: ToolRequest) => void;
  emitEnd: (req: ToolRequest, status: 'ok' | 'error', ms: number) => void;
  emitChart: (chart: ChartPayload) => void;
  emitPending: (pending: {
    pendingActionId: string;
    actionType: 'add_to_watchlist' | 'remove_from_watchlist' | 'save_memory' | 'forget_memory';
    summary: string;
    expiresAt: string;
  }) => void;
  onTrace: (trace: ToolTrace) => void;
}): Promise<ToolOutcome[]> {
  const slots = args.requests.map((req, index) => {
    const ordinal = args.toolCallsUsed + index + 1;
    return { req, limited: ordinal > MAX_TOOL_CALLS };
  });

  const outcomes: ToolOutcome[] = new Array(slots.length);
  const parallel: Array<Promise<void>> = [];

  for (const slot of slots) {
    args.emitStart(slot.req);
  }

  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i]!;
    const index = i;
    if (slot.limited || slot.req.invalid) {
      const forModel = slot.req.invalid
        ? {
            error: {
              code: 'INVALID_INPUT',
              message: 'Tool input was not valid JSON.',
            },
          }
        : { error: { code: 'TOOL_LIMIT', message: TOOL_LIMIT_MESSAGE } };
      outcomes[index] = {
        toolUseId: slot.req.toolUseId,
        status: 'error',
        forModel,
        ms: 0,
      };
      args.emitEnd(slot.req, 'error', 0);
      args.onTrace({ name: slot.req.name, latencyMs: 0, status: 'error' });
      continue;
    }
    parallel.push(
      (async () => {
        const started = args.deps.now().getTime();
        const raw = await runTool(slot.req.name, slot.req.input, {
          userId: args.userId,
          conversationId: args.conversationId,
          displayCurrency: args.displayCurrency,
          db: args.deps.toolDb ?? args.deps.db,
          writeDb: args.deps.db,
          ...(args.timezone ? { timezone: args.timezone } : {}),
        });
        const ms = Math.max(0, args.deps.now().getTime() - started);
        const split = splitChartForModel(raw);
        if (split.chart) args.emitChart(split.chart);
        const pending = await lookupPending(
          args.deps.db,
          args.userId,
          split.forModel,
        );
        if (pending) args.emitPending(pending);
        const status = isToolError(split.forModel) ? 'error' : 'ok';
        outcomes[index] = {
          toolUseId: slot.req.toolUseId,
          status: status === 'error' ? 'error' : 'success',
          forModel: split.forModel,
          stored: raw,
          ms,
        };
        args.emitEnd(slot.req, status, ms);
        args.onTrace({
          name: slot.req.name,
          latencyMs: ms,
          status,
        });
      })(),
    );
  }

  await Promise.all(parallel);
  return outcomes;
}

async function lookupPending(
  db: ToolDb,
  userId: string,
  result: unknown,
): Promise<{
  pendingActionId: string;
  actionType: 'add_to_watchlist' | 'remove_from_watchlist' | 'save_memory' | 'forget_memory';
  summary: string;
  expiresAt: string;
} | null> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const rec = result as Record<string, unknown>;
  if (typeof rec.pendingActionId !== 'string' || typeof rec.summary !== 'string') {
    return null;
  }
  const found = await db.query(
    `SELECT action_type, expires_at
       FROM pending_actions
      WHERE id = $1::uuid
        AND user_id = $2`,
    [rec.pendingActionId, userId],
  );
  const row = found.rows[0] as
    | { action_type: string; expires_at: Date | string }
    | undefined;
  if (!row) return null;
  const action = ActionTypeSchema.safeParse(row.action_type);
  if (!action.success) return null;
  const expiresAt =
    row.expires_at instanceof Date
      ? row.expires_at.toISOString()
      : new Date(row.expires_at).toISOString();
  return {
    pendingActionId: rec.pendingActionId,
    actionType: action.data,
    summary: rec.summary,
    expiresAt,
  };
}
