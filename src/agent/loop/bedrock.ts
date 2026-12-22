/**
 * Bedrock ConverseStream adapter. Tests inject a fake via setBedrockClientForTests.
 * NODE_ENV=test refuses the real client so a missing stub cannot call AWS.
 */
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ContentBlock,
  type ConverseStreamOutput,
  type Message,
  type Tool,
  type ToolInputSchema,
} from '@aws-sdk/client-bedrock-runtime';
import { ROLE_DEFAULTS, converseOptions, modelTraits, type Effort } from '../models.js';
import { isHaikuModel } from './router.js';
import type { BedrockClient, ConverseInput, ModelEvent } from './types.js';

let override: BedrockClient | null = null;
let sdk: BedrockRuntimeClient | null = null;

export function setBedrockClientForTests(client: BedrockClient | null): void {
  override = client;
}

export function isThrottleError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String(err.name) : '';
  return name === 'ThrottlingException' || name === 'Throttling';
}

function sdkClient(): BedrockRuntimeClient {
  if (!sdk) {
    sdk = new BedrockRuntimeClient({
      region: process.env.REGION || process.env.AWS_REGION || 'us-east-1',
    });
  }
  return sdk;
}

function mapStreamEvent(event: ConverseStreamOutput): ModelEvent | null {
  if (event.throttlingException) {
    return { type: 'throttle' };
  }
  if (
    event.modelStreamErrorException ||
    event.internalServerException ||
    event.serviceUnavailableException ||
    event.validationException
  ) {
    return { type: 'stop', stopReason: 'model_error' };
  }
  const delta = event.contentBlockDelta;
  if (delta?.delta && 'text' in delta.delta && typeof delta.delta.text === 'string') {
    return {
      type: 'text',
      index: delta.contentBlockIndex ?? 0,
      text: delta.delta.text,
    };
  }
  if (delta?.delta && 'reasoningContent' in delta.delta && delta.delta.reasoningContent) {
    const thought = delta.delta.reasoningContent;
    const index = delta.contentBlockIndex ?? 0;
    if ('redactedContent' in thought && thought.redactedContent) {
      return { type: 'reasoning', index, redacted: thought.redactedContent };
    }
    if ('signature' in thought && typeof thought.signature === 'string') {
      return { type: 'reasoning', index, signature: thought.signature };
    }
    return {
      type: 'reasoning',
      index,
      text: 'text' in thought && typeof thought.text === 'string' ? thought.text : '',
    };
  }
  if (
    delta?.delta &&
    'toolUse' in delta.delta &&
    delta.delta.toolUse &&
    typeof delta.delta.toolUse.input === 'string'
  ) {
    return {
      type: 'tool_delta',
      index: delta.contentBlockIndex ?? 0,
      input: delta.delta.toolUse.input,
    };
  }
  const start = event.contentBlockStart;
  if (start?.start && 'toolUse' in start.start && start.start.toolUse) {
    return {
      type: 'tool_start',
      index: start.contentBlockIndex ?? 0,
      toolUseId: start.start.toolUse.toolUseId ?? '',
      name: start.start.toolUse.name ?? '',
    };
  }
  if (event.contentBlockStop) {
    return {
      type: 'tool_stop',
      index: event.contentBlockStop.contentBlockIndex ?? 0,
    };
  }
  if (event.messageStop?.stopReason) {
    return { type: 'stop', stopReason: event.messageStop.stopReason };
  }
  if (event.metadata?.usage) {
    return {
      type: 'usage',
      inputTokens: event.metadata.usage.inputTokens ?? 0,
      outputTokens: event.metadata.usage.outputTokens ?? 0,
    };
  }
  return null;
}

/** Chat effort: the small router model's own level, else the chat level. */
function effortFor(modelId: string): Effort {
  return isHaikuModel(modelId) ? ROLE_DEFAULTS.routerLight.effort : ROLE_DEFAULTS.chat.effort;
}

/**
 * One tool, one call: ask the model to fill a tool's schema and return the
 * input it gave, or null if it did not call the tool. Used for extraction
 * (statement reading, CSV column mapping). Models that accept a forced tool
 * choice get one; the others are told in the prompt and choose it themselves.
 */
export async function extractWithTool(args: {
  modelId: string;
  system: string;
  content: ContentBlock[];
  tool: { name: string; description: string; schema: unknown };
  maxTokens: number;
  effort: Effort;
  client?: BedrockRuntimeClient;
}): Promise<{
  input: unknown;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}> {
  const forced = modelTraits(args.modelId).forcedToolChoice;
  const response = await (args.client ?? sdkClient()).send(
    new ConverseCommand({
      modelId: args.modelId,
      system: [
        {
          text: forced
            ? args.system
            : `${args.system}\n\nAnswer only by calling the ${args.tool.name} tool, exactly once.`,
        },
      ],
      messages: [{ role: 'user', content: args.content }],
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: args.tool.name,
              description: args.tool.description,
              inputSchema: { json: args.tool.schema } as unknown as ToolInputSchema,
            },
          },
        ],
        toolChoice: forced ? { tool: { name: args.tool.name } } : { auto: {} },
      },
      ...converseOptions({
        modelId: args.modelId,
        maxTokens: args.maxTokens,
        temperature: 0,
        effort: args.effort,
      }),
    }),
  );
  let input: unknown = null;
  for (const block of response.output?.message?.content ?? []) {
    if ('toolUse' in block && block.toolUse?.name === args.tool.name) {
      input = block.toolUse.input ?? null;
      break;
    }
  }
  return {
    input,
    stopReason: response.stopReason ?? null,
    inputTokens: response.usage?.inputTokens ?? 0,
    outputTokens: response.usage?.outputTokens ?? 0,
  };
}

export function createRealClient(): BedrockClient {
  return {
    async *converse(input: ConverseInput, signal: AbortSignal) {
      const command = new ConverseStreamCommand({
        modelId: input.modelId,
        system: [{ text: input.system }],
        messages: input.messages.map((message) => ({
          role: message.role,
          content: message.content,
        })) as Message[],
        ...converseOptions({
          modelId: input.modelId,
          maxTokens: input.maxTokens,
          temperature: input.temperature,
          effort: effortFor(input.modelId),
        }),
        toolConfig: { tools: input.tools as Tool[] },
      });
      let response;
      try {
        response = await sdkClient().send(command, { abortSignal: signal });
      } catch (err) {
        if (isThrottleError(err)) {
          yield { type: 'throttle' };
          return;
        }
        throw err;
      }
      if (!response.stream) return;
      for await (const event of response.stream) {
        if (signal.aborted) return;
        const mapped = mapStreamEvent(event);
        if (mapped) yield mapped;
      }
    },
    async complete(input) {
      const response = await sdkClient().send(
        new ConverseCommand({
          modelId: input.modelId,
          system: [{ text: input.system }],
          messages: [
            { role: 'user', content: [{ text: input.userText }] },
          ],
          ...converseOptions({
            modelId: input.modelId,
            maxTokens: input.maxTokens,
            temperature: 0.2,
            effort: input.effort ?? ROLE_DEFAULTS.summary.effort,
          }),
        }),
        { abortSignal: input.signal },
      );
      const text = (response.output?.message?.content ?? [])
        .map((block) => ('text' in block ? block.text ?? '' : ''))
        .join('');
      return {
        text,
        inputTokens: response.usage?.inputTokens ?? 0,
        outputTokens: response.usage?.outputTokens ?? 0,
      };
    },
  };
}

export function getBedrockClient(): BedrockClient {
  if (override) return override;
  if (process.env.NODE_ENV === 'test') {
    throw new Error('Bedrock client is not stubbed in tests');
  }
  return createRealClient();
}
