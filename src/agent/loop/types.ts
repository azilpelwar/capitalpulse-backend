import type { Effort } from '../models.js';
import type { BedrockToolSpec } from '../tools/registry.js';

/**
 * A thinking block as Bedrock returned it. Sent back unchanged with the tool
 * results of the same turn, never stored and never shown.
 */
export type ReasoningBlock = {
  reasoningContent:
    | { reasoningText: { text: string; signature?: string } }
    | { redactedContent: Uint8Array };
};

export type ChatContentBlock =
  | { text: string }
  | ReasoningBlock
  | {
      toolUse: {
        toolUseId: string;
        name: string;
        input: Record<string, unknown>;
      };
    }
  | {
      toolResult: {
        toolUseId: string;
        status: 'success' | 'error';
        content: Array<{ json: unknown }>;
      };
    };

export type ChatMessage = {
  role: 'user' | 'assistant';
  content: ChatContentBlock[];
};

export type ConverseInput = {
  modelId: string;
  system: string;
  messages: ChatMessage[];
  /** Sent only to models that still accept it (models.ts modelTraits). */
  temperature: number;
  maxTokens: number;
  tools: BedrockToolSpec[];
};

export type ModelEvent =
  | { type: 'text'; index: number; text: string }
  | {
      type: 'reasoning';
      index: number;
      text?: string;
      signature?: string;
      redacted?: Uint8Array;
    }
  | { type: 'tool_start'; index: number; toolUseId: string; name: string }
  | { type: 'tool_delta'; index: number; input: string }
  | { type: 'tool_stop'; index: number }
  | { type: 'stop'; stopReason: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'throttle' };

export interface BedrockClient {
  converse(
    input: ConverseInput,
    signal: AbortSignal,
  ): AsyncIterable<ModelEvent>;
  /** One-shot text completion (conversation summaries, page insights). No tools. */
  complete(
    input: {
      modelId: string;
      system: string;
      userText: string;
      maxTokens: number;
      /** Defaults to the summary effort. */
      effort?: Effort;
      signal: AbortSignal;
    },
  ): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
}

export type MetricName =
  | 'ChatCostUSD'
  | 'ChatTurns'
  | 'UsageLimitHits'
  | 'ToolErrors';

export interface MetricsClient {
  put(name: MetricName, value: number): Promise<void>;
}

export type ToolTrace = {
  name: string;
  latencyMs: number;
  status: 'ok' | 'error';
};

export type ModelCallTrace = {
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
};

export type TurnLog = {
  requestId: string;
  userIdHash: string;
  conversationId: string | null;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  modelCalls: ModelCallTrace[];
  tools: ToolTrace[];
  stopReason: string | null;
  errorCode: string | null;
};
