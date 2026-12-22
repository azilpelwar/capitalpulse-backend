/**
 * M3 agent loop with a mocked Bedrock client and the disposable tools DB.
 */
import { Writable } from 'node:stream';
import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import { z } from 'zod';
import { installFakeAwsLambda } from './awslambda-mock';
import type { StreamEvent } from '../../src/agent/contract';
import { setBedrockClientForTests } from '../../src/agent/loop/bedrock';
import { nextUtcMidnight, nextUtcMonth } from '../../src/agent/loop/caps';
import { hashUserId } from '../../src/agent/loop/hash';
import { setMetricsClientForTests } from '../../src/agent/loop/metrics';
import {
  setChatTimingForTests,
} from '../../src/agent/loop/turn';
import type {
  BedrockClient,
  ConverseInput,
  ModelEvent,
} from '../../src/agent/loop/types';
import { closeAgentPool } from '../../src/agent/db';
import { registerTool } from '../../src/agent/tools/registry';
import {
  closeToolsDb,
  ctxFor,
  getToolsClient,
  seedToolsDb,
  shouldRunToolsDb,
  TOOLS_USER,
} from '../tools/harness';

installFakeAwsLambda();
const { handleChatStream } = require('../../src/agent/handlers/chat') as typeof import('../../src/agent/handlers/chat');

if (process.env.CI === 'true' && !shouldRunToolsDb) {
  throw new Error('loop.test: CI=true but shouldRunToolsDb is false');
}

class ScriptedBedrock implements BedrockClient {
  readonly calls: ConverseInput[] = [];
  private readonly scripts: Array<ModelEvent[] | { throwName: string } | { hangMs: number }>;

  constructor(
    scripts: Array<ModelEvent[] | { throwName: string } | { hangMs: number }>,
  ) {
    this.scripts = [...scripts];
  }

  async *converse(
    input: ConverseInput,
    _signal: AbortSignal,
  ): AsyncIterable<ModelEvent> {
    this.calls.push(structuredClone(input));
    const script = this.scripts.shift();
    if (!script) return;
    if ('throwName' in script) {
      const err = new Error('bedrock');
      err.name = script.throwName;
      throw err;
    }
    if ('hangMs' in script) {
      await new Promise((resolve) => setTimeout(resolve, script.hangMs));
      return;
    }
    for (const event of script) {
      yield event;
    }
  }

  readonly summaries: string[] = [];

  async complete(input: {
    modelId: string;
    system: string;
    userText: string;
    maxTokens: number;
    signal: AbortSignal;
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
    this.summaries.push(input.userText);
    return {
      text: 'Summary mentions AAPL.',
      inputTokens: 40,
      outputTokens: 12,
    };
  }
}

function textTurn(text: string): ModelEvent[] {
  return [
    { type: 'text', index: 0, text },
    { type: 'stop', stopReason: 'end_turn' },
    { type: 'usage', inputTokens: 10, outputTokens: 5 },
  ];
}

function toolRound(
  calls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
  stop: string = 'tool_use',
): ModelEvent[] {
  const events: ModelEvent[] = [];
  calls.forEach((call, index) => {
    events.push({
      type: 'tool_start',
      index,
      toolUseId: call.id,
      name: call.name,
    });
    events.push({
      type: 'tool_delta',
      index,
      input: JSON.stringify(call.input),
    });
    events.push({ type: 'tool_stop', index });
  });
  events.push({ type: 'stop', stopReason: stop });
  events.push({ type: 'usage', inputTokens: 20, outputTokens: 8 });
  return events;
}

function makeEvent(body: unknown, userId: string): APIGatewayProxyEvent {
  return {
    body: JSON.stringify(body),
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/chat',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: '/chat',
    requestContext: {
      accountId: '123',
      apiId: 'api',
      authorizer: { userId },
      protocol: 'HTTP/1.1',
      httpMethod: 'POST',
      identity: {} as APIGatewayProxyEvent['requestContext']['identity'],
      path: '/chat',
      stage: 'dev',
      requestId: 'req-loop',
      requestTimeEpoch: Date.now(),
      resourceId: 'res',
      resourcePath: '/chat',
    },
  } as APIGatewayProxyEvent;
}

function makeContext(): Context {
  return {
    awsRequestId: 'aws-loop',
    callbackWaitsForEmptyEventLoop: false,
    functionName: 'chat',
    functionVersion: '$LATEST',
    invokedFunctionArn: 'arn:aws:lambda:us-east-1:123:function:chat',
    memoryLimitInMB: '512',
    logGroupName: '/aws/lambda/chat',
    logStreamName: 's',
    getRemainingTimeInMillis: () => 120_000,
    done: () => undefined,
    fail: () => undefined,
    succeed: () => undefined,
  };
}

function parseEvents(
  meta: { chunks: Buffer[] } | undefined,
): StreamEvent[] {
  const raw = Buffer.concat(meta?.chunks ?? []).toString('utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as StreamEvent);
}

const metrics: Array<{ name: string; value: number }> = [];
const logs: string[] = [];

(shouldRunToolsDb ? describe : describe.skip)('M3 chat loop', () => {
  let getLastMeta: () =>
    | { statusCode: number; headers?: Record<string, string>; chunks: Buffer[] }
    | undefined;

  beforeAll(async () => {
    await seedToolsDb();
    registerTool({
      name: 'slow_probe',
      label: 'Running a tool',
      input: z.object({ n: z.number() }).strict(),
      handler: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { n: input.n, asOf: '2026-10-15' };
      },
    });
    registerTool({
      name: 'boom_tool',
      label: 'Running a tool',
      input: z.object({}).strict(),
      handler: async () => {
        throw new Error('db down: secret detail');
      },
    });
  });

  afterAll(async () => {
    setBedrockClientForTests(null);
    setMetricsClientForTests(null);
    setChatTimingForTests(null);
    await closeToolsDb();
    await closeAgentPool();
  });

  beforeEach(() => {
    metrics.length = 0;
    logs.length = 0;
    const fake = installFakeAwsLambda();
    getLastMeta = fake.getLastMeta;
    setMetricsClientForTests({
      async put(name, value) {
        metrics.push({ name, value });
      },
    });
    setBedrockClientForTests(new ScriptedBedrock([textTurn('ok')]));
    setChatTimingForTests({
      log: (line) => {
        logs.push(JSON.stringify(line));
      },
      heartbeatMs: 60_000,
    });
  });

  afterEach(() => {
    setChatTimingForTests(null);
    setBedrockClientForTests(null);
  });

  async function chat(
    body: unknown,
    userId: string = TOOLS_USER.A,
  ): Promise<{ status: number; events: StreamEvent[]; raw: string }> {
    const stream = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    await handleChatStream(makeEvent(body, userId), stream, makeContext());
    const meta = getLastMeta();
    const raw = Buffer.concat(meta?.chunks ?? []).toString('utf8');
    const events =
      meta?.headers?.['Content-Type'] === 'application/json'
        ? []
        : parseEvents(meta);
    return { status: meta?.statusCode ?? 0, events, raw };
  }

  it('streams meta, text, usage, done with increasing seq and no user id [test]', async () => {
    setBedrockClientForTests(new ScriptedBedrock([textTurn('Hello there')]));
    const { status, events, raw } = await chat({ message: 'Hi' });
    expect(status).toBe(200);
    expect(events.map((e) => e.type)).toEqual([
      'meta',
      'text_delta',
      'usage',
      'done',
    ]);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
    expect(events[1]).toMatchObject({ type: 'text_delta', text: 'Hello there' });
    expect(events[3]).toMatchObject({ type: 'done', stopReason: 'end_turn' });
    expect(raw).not.toContain(TOOLS_USER.A);
    expect(logs.join('\n')).not.toContain(TOOLS_USER.A);
    expect(logs.join('\n')).toContain(hashUserId(TOOLS_USER.A));
    expect(metrics.some((m) => m.name === 'ChatTurns')).toBe(true);
  });

  it('runs a tool round-trip and strips chart from the model payload [test]', async () => {
    const bedrock = new ScriptedBedrock([
      toolRound([
        { id: 'c1', name: 'render_chart', input: { kind: 'net_worth' } },
      ]),
      textTurn('Here is the chart.'),
    ]);
    setBedrockClientForTests(bedrock);
    const { events } = await chat({ message: 'Plot my net worth' });
    expect(events.some((e) => e.type === 'tool_start' && e.label === 'Drawing a chart')).toBe(true);
    const chart = events.find((e) => e.type === 'chart');
    expect(chart && chart.type === 'chart' ? chart.chart.series.CAD?.length : 0).toBeGreaterThan(0);
    const follow = bedrock.calls[1];
    expect(follow).toBeDefined();
    const encoded = JSON.stringify(follow?.messages);
    expect(encoded).toContain('chartId');
    expect(encoded).toContain('pointCount');
    expect(encoded).not.toContain('"series"');
    expect(follow?.temperature).toBe(0.2);
    expect(follow?.maxTokens).toBe(8192);
    expect(follow?.system).not.toContain(TOOLS_USER.A);
  });

  it('limits the 9th tool call with TOOL_LIMIT and still answers [test]', async () => {
    const calls = Array.from({ length: 9 }, (_, i) => ({
      id: `t${i}`,
      name: 'slow_probe',
      input: { n: i },
    }));
    const bedrock = new ScriptedBedrock([
      toolRound(calls),
      textTurn('That is everything I can check.'),
    ]);
    setBedrockClientForTests(bedrock);
    const { events } = await chat({ message: 'Check nine things' });
    const ends = events.filter((e) => e.type === 'tool_end');
    expect(ends).toHaveLength(9);
    expect(ends.filter((e) => e.type === 'tool_end' && e.status === 'error')).toHaveLength(1);
    const second = JSON.stringify(bedrock.calls[1]?.messages);
    expect(second).toContain('TOOL_LIMIT');
    expect(events[events.length - 1]).toMatchObject({
      type: 'done',
      stopReason: 'end_turn',
    });
  });

  it('runs tools from one response in parallel [test]', async () => {
    const starts: number[] = [];
    registerTool({
      name: 'parallel_probe',
      label: 'Running a tool',
      input: z.object({ n: z.number() }).strict(),
      handler: async (input) => {
        starts.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { n: input.n };
      },
    });
    setBedrockClientForTests(
      new ScriptedBedrock([
        toolRound([
          { id: 'p1', name: 'parallel_probe', input: { n: 1 } },
          { id: 'p2', name: 'parallel_probe', input: { n: 2 } },
        ]),
        textTurn('both'),
      ]),
    );
    await chat({ message: 'two tools' });
    expect(starts).toHaveLength(2);
    expect(Math.abs(starts[0]! - starts[1]!)).toBeLessThan(50);
  });

  it('returns TURN_TIMEOUT and done error when the model hangs [test]', async () => {
    setChatTimingForTests({
      log: (line) => logs.push(JSON.stringify(line)),
      heartbeatMs: 60_000,
      turnTimeoutMs: 250,
    });
    setBedrockClientForTests(new ScriptedBedrock([{ hangMs: 2_000 }]));
    const { events } = await chat({ message: 'slow please' });
    expect(events.some((e) => e.type === 'error' && e.code === 'TURN_TIMEOUT')).toBe(true);
    expect(events[events.length - 1]).toMatchObject({
      type: 'done',
      stopReason: 'error',
    });
    expect(events.map((e) => e.seq)).toEqual(
      events.map((_, i) => i),
    );
  });

  it('emits a heartbeat while waiting on the model [test]', async () => {
    setChatTimingForTests({
      log: (line) => logs.push(JSON.stringify(line)),
      heartbeatMs: 20,
      turnTimeoutMs: 5_000,
    });
    const waiting = new ScriptedBedrock([]);
    waiting.converse = async function* (input) {
      waiting.calls.push(structuredClone(input));
      await new Promise((resolve) => setTimeout(resolve, 70));
      yield { type: 'text', index: 0, text: 'late' };
      yield { type: 'stop', stopReason: 'end_turn' };
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 };
    };
    setBedrockClientForTests(waiting);
    const { events } = await chat({ message: 'wait' });
    expect(events[0]?.type).toBe('meta');
    expect(events.some((e) => e.type === 'heartbeat')).toBe(true);
  });

  it('retries ThrottlingException once then succeeds [test]', async () => {
    const slept: number[] = [];
    setChatTimingForTests({
      log: (line) => logs.push(JSON.stringify(line)),
      heartbeatMs: 60_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    setBedrockClientForTests(
      new ScriptedBedrock([
        { throwName: 'ThrottlingException' },
        textTurn('after retry'),
      ]),
    );
    const { events } = await chat({ message: 'retry me' });
    expect(slept).toEqual([1000]);
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'after retry')).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ stopReason: 'end_turn' });
  });

  it('returns MODEL_ERROR when throttling persists [test]', async () => {
    const slept: number[] = [];
    setChatTimingForTests({
      log: (line) => logs.push(JSON.stringify(line)),
      heartbeatMs: 60_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    setBedrockClientForTests(
      new ScriptedBedrock([
        { throwName: 'ThrottlingException' },
        { throwName: 'ThrottlingException' },
      ]),
    );
    const { events } = await chat({ message: 'still throttled' });
    expect(slept).toEqual([1000]);
    expect(events.some((e) => e.type === 'error' && e.code === 'MODEL_ERROR')).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ stopReason: 'error' });
    expect(JSON.stringify(events)).not.toContain('ThrottlingException');
  });

  it('returns MODEL_ERROR when the stream fails mid-answer [test]', async () => {
    const failing = new ScriptedBedrock([]);
    failing.converse = async function* (input) {
      failing.calls.push(input);
      yield { type: 'text', index: 0, text: 'partial' };
      throw new Error('socket reset with account 123');
    };
    setBedrockClientForTests(failing);
    const { events, raw } = await chat({ message: 'break' });
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'partial')).toBe(true);
    expect(events.some((e) => e.type === 'error' && e.code === 'MODEL_ERROR')).toBe(true);
    expect(raw).not.toContain('socket reset');
  });

  it('sends the cut-short note on max_tokens and does not emit error [test]', async () => {
    setBedrockClientForTests(
      new ScriptedBedrock([
        [
          { type: 'text', index: 0, text: 'Half an answer' },
          { type: 'stop', stopReason: 'max_tokens' },
          { type: 'usage', inputTokens: 4, outputTokens: 2048 },
        ],
      ]),
    );
    const { events } = await chat({ message: 'long' });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const texts = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e.type === 'text_delta' ? e.text : ''))
      .join('');
    expect(texts).toContain('Half an answer');
    expect(texts).toContain('Answer was cut short');
    expect(events[events.length - 1]).toMatchObject({ stopReason: 'max_tokens' });
  });

  it('streams the refusal note on content_filtered [test]', async () => {
    setBedrockClientForTests(
      new ScriptedBedrock([
        [
          { type: 'stop', stopReason: 'content_filtered' },
          { type: 'usage', inputTokens: 2, outputTokens: 1 },
        ],
      ]),
    );
    const { events } = await chat({ message: 'something filtered' });
    const texts = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => (e.type === 'text_delta' ? e.text : ''))
      .join('');
    expect(texts).toContain("I can't help with that one.");
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events[events.length - 1]).toMatchObject({
      stopReason: 'content_filtered',
    });
  });

  it('drops a partial toolUse on max_tokens and does not run it [test]', async () => {
    setBedrockClientForTests(
      new ScriptedBedrock([
        [
          { type: 'text', index: 0, text: 'Looking' },
          {
            type: 'tool_start',
            index: 1,
            toolUseId: 'cut',
            name: 'get_holdings',
          },
          { type: 'tool_delta', index: 1, input: '{"sort' },
          { type: 'stop', stopReason: 'max_tokens' },
          { type: 'usage', inputTokens: 3, outputTokens: 10 },
        ],
      ]),
    );
    const { events } = await chat({ message: 'holdings' });
    expect(events.some((e) => e.type === 'tool_start')).toBe(false);
    expect(events[events.length - 1]).toMatchObject({ stopReason: 'max_tokens' });
    const client = getToolsClient();
    const saved = await client.query(
      `SELECT content::text AS content
         FROM messages
        WHERE user_id = $1 AND role = 'assistant'
        ORDER BY id DESC
        LIMIT 1`,
      [TOOLS_USER.A],
    );
    const content = String((saved.rows[0] as { content: string }).content);
    expect(content).not.toContain('toolUse');
    expect(content).toContain('Answer was cut short');
  });

  it('continues after an unknown tool and a thrown tool [test]', async () => {
    const bedrock = new ScriptedBedrock([
      toolRound([
        { id: 'u1', name: 'not_a_real_tool', input: {} },
        { id: 'u2', name: 'boom_tool', input: {} },
      ]),
      textTurn('The data is unavailable.'),
    ]);
    setBedrockClientForTests(bedrock);
    const { events, raw } = await chat({ message: 'try tools' });
    const second = JSON.stringify(bedrock.calls[1]?.messages);
    expect(second).toContain('UNKNOWN_TOOL');
    expect(second).toContain('Data is temporarily unavailable');
    expect(second).not.toContain('secret detail');
    expect(raw).not.toContain('secret detail');
    expect(events[events.length - 1]).toMatchObject({ stopReason: 'end_turn' });
    expect(metrics.some((m) => m.name === 'ToolErrors')).toBe(true);
  });

  it('404s another user conversation before streaming [test]', async () => {
    setBedrockClientForTests(new ScriptedBedrock([textTurn('nope')]));
    const other = ctxFor('B').conversationId;
    const { status, raw, events } = await chat({
      message: 'show me',
      conversationId: other,
    });
    expect(status).toBe(404);
    expect(events).toHaveLength(0);
    const body = JSON.parse(raw) as { error: { code: string } };
    expect(body.error.code).toBe('CONVERSATION_NOT_FOUND');
    expect(raw).not.toContain(TOOLS_USER.B);
  });

  it('returns 429 before streaming when the daily cap is reached [test]', async () => {
    const client = getToolsClient();
    await client.query(
      `INSERT INTO messages (conversation_id, user_id, role, content, cost_usd, created_at)
       SELECT id, user_id, 'assistant', '[]'::jsonb, 0.50, now()
         FROM conversations WHERE user_id = $1 LIMIT 1`,
      [TOOLS_USER.A],
    );
    try {
      setBedrockClientForTests(new ScriptedBedrock([textTurn('should not run')]));
      const { status, raw, events } = await chat({ message: 'again' });
      expect(status).toBe(429);
      expect(events).toHaveLength(0);
      const body = JSON.parse(raw) as {
        error: { code: string; resetAt?: string };
      };
      expect(body.error.code).toBe('USAGE_LIMIT');
      expect(body.error.resetAt).toBe(nextUtcMidnight(new Date()));
      expect(metrics.some((m) => m.name === 'UsageLimitHits')).toBe(true);
    } finally {
      await client.query(
        `DELETE FROM messages WHERE user_id = $1 AND cost_usd = 0.50`,
        [TOOLS_USER.A],
      );
    }
  });

  it('returns 429 for a burst of more than six messages in a minute [test]', async () => {
    const client = getToolsClient();
    await client.query(
      `INSERT INTO messages (conversation_id, user_id, role, content, created_at)
       SELECT c.id, c.user_id, 'user', '[{"text":"burst"}]'::jsonb, now()
         FROM (SELECT id, user_id FROM conversations WHERE user_id = $1 LIMIT 1) c,
              generate_series(1, 6)`,
      [TOOLS_USER.A],
    );
    const previousLimit = process.env.CHAT_MESSAGES_PER_MINUTE;
    process.env.CHAT_MESSAGES_PER_MINUTE = '6';
    try {
      setBedrockClientForTests(new ScriptedBedrock([textTurn('should not run')]));
      const before = Date.now();
      const { status, raw, events } = await chat({ message: 'one more' });
      expect(status).toBe(429);
      expect(events).toHaveLength(0);
      const body = JSON.parse(raw) as { error: { code: string; resetAt?: string } };
      expect(body.error.code).toBe('USAGE_LIMIT');
      const resetMs = Date.parse(body.error.resetAt ?? '');
      expect(resetMs - before).toBeGreaterThanOrEqual(55_000);
      expect(resetMs - before).toBeLessThanOrEqual(65_000);
    } finally {
      await client.query(
        `DELETE FROM messages WHERE user_id = $1 AND role = 'user' AND content::text LIKE '%burst%'`,
        [TOOLS_USER.A],
      );
      if (previousLimit === undefined) delete process.env.CHAT_MESSAGES_PER_MINUTE;
      else process.env.CHAT_MESSAGES_PER_MINUTE = previousLimit;
    }
  });

  it('resetAt is the 1st when only the monthly cap is hit [test]', async () => {
    const client = getToolsClient();
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    await client.query(
      `INSERT INTO messages (conversation_id, user_id, role, content, cost_usd, created_at)
       SELECT id, user_id, 'assistant', '[]'::jsonb, 5.00, $2::timestamptz
         FROM conversations WHERE user_id = $1 LIMIT 1`,
      // Start of the current UTC month (was a fixed October date, which broke in November).
      [TOOLS_USER.A, monthStart.toISOString()],
    );
    try {
      const { status, raw } = await chat({ message: 'month' });
      if (now.getUTCDate() === 1) {
        // On the 1st (UTC) every row this month is also today's spend, so $5 trips the
        // $5 global daily kill switch first. A "monthly cap only" case can't exist today.
        expect(status).toBe(503);
        expect((JSON.parse(raw) as { error: { code: string } }).error.code).toBe('CHAT_DISABLED');
        return;
      }
      expect(status).toBe(429);
      const body = JSON.parse(raw) as { error: { resetAt?: string } };
      expect(body.error.resetAt).toBe(nextUtcMonth(now));
    } finally {
      await client.query(
        `DELETE FROM messages WHERE user_id = $1 AND cost_usd = 5.00`,
        [TOOLS_USER.A],
      );
    }
  });

  it('returns 503 CHAT_DISABLED when the global daily cap is reached [test]', async () => {
    const client = getToolsClient();
    await client.query(
      `INSERT INTO messages (conversation_id, user_id, role, content, cost_usd, created_at)
       SELECT id, user_id, 'assistant', '[]'::jsonb, 5.00, now()
         FROM conversations WHERE user_id = $1 LIMIT 1`,
      [TOOLS_USER.B],
    );
    try {
      const { status, raw } = await chat({ message: 'hello' });
      expect(status).toBe(503);
      const body = JSON.parse(raw) as { error: { code: string } };
      expect(body.error.code).toBe('CHAT_DISABLED');
    } finally {
      await client.query(
        `DELETE FROM messages WHERE user_id = $1 AND cost_usd = 5.00`,
        [TOOLS_USER.B],
      );
    }
  });

  it('finishes a turn that crosses the cap, then the next turn is 429 [test]', async () => {
    const client = getToolsClient();
    await client.query(
      `INSERT INTO messages (conversation_id, user_id, role, content, cost_usd, created_at)
       SELECT id, user_id, 'assistant', '[]'::jsonb, 0.40, now()
         FROM conversations WHERE user_id = $1 LIMIT 1`,
      [TOOLS_USER.A],
    );
    try {
      setBedrockClientForTests(
        new ScriptedBedrock([
          [
            { type: 'text', index: 0, text: 'still allowed' },
            { type: 'stop', stopReason: 'end_turn' },
            { type: 'usage', inputTokens: 0, outputTokens: 14_000 },
          ],
        ]),
      );
      const first = await chat({ message: 'cross the cap' });
      expect(first.status).toBe(200);
      expect(first.events[first.events.length - 1]).toMatchObject({
        stopReason: 'end_turn',
      });
      const second = await chat({ message: 'now blocked' });
      expect(second.status).toBe(429);
    } finally {
      await client.query(
        `DELETE FROM messages
          WHERE user_id = $1
            AND cost_usd >= 0.20`,
        [TOOLS_USER.A],
      );
    }
  });

  it('persists the turn when the client disconnects [test]', async () => {
    setBedrockClientForTests(new ScriptedBedrock([textTurn('kept')]));
    const stream = new Writable({
      write(chunk, _enc, cb) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        if (text.includes('text_delta')) {
          cb(new Error('disconnect'));
          return;
        }
        cb();
      },
    });
    stream.on('error', () => undefined);
    await handleChatStream(
      makeEvent({ message: 'disconnect me' }, TOOLS_USER.A),
      stream,
      makeContext(),
    );
    const client = getToolsClient();
    const saved = await client.query(
      `SELECT role, content::text AS content, cost_usd
         FROM messages
        WHERE user_id = $1
          AND content::text LIKE '%disconnect me%'
           OR (user_id = $1 AND content::text LIKE '%kept%')
        ORDER BY id DESC
        LIMIT 5`,
      [TOOLS_USER.A],
    );
    const blob = JSON.stringify(saved.rows);
    expect(blob).toContain('disconnect me');
    expect(blob).toContain('kept');
  });

  it('does not write the watchlist when propose_add runs [test]', async () => {
    const client = getToolsClient();
    const before = await client.query(
      `SELECT count(*)::int AS n FROM watchlist WHERE user_id = $1`,
      [TOOLS_USER.A],
    );
    setBedrockClientForTests(
      new ScriptedBedrock([
        toolRound([
          {
            id: 'w1',
            name: 'propose_add_to_watchlist',
            input: { symbol: 'TINFY' },
          },
        ]),
        textTurn('Please confirm.'),
      ]),
    );
    const { events } = await chat({ message: 'Add TINFY to my watchlist' });
    const pending = events.find((e) => e.type === 'pending_action');
    expect(pending && pending.type === 'pending_action' ? pending.actionType : '').toBe(
      'add_to_watchlist',
    );
    const after = await client.query(
      `SELECT count(*)::int AS n FROM watchlist WHERE user_id = $1`,
      [TOOLS_USER.A],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('loads prior turns into the next model call [test]', async () => {
    const bedrock = new ScriptedBedrock([
      textTurn('TAAPL is flat.'),
      textTurn('Still TAAPL.'),
    ]);
    setBedrockClientForTests(bedrock);
    const first = await chat({ message: 'How is TAAPL doing?' });
    const meta = first.events.find((e) => e.type === 'meta');
    const conversationId =
      meta && meta.type === 'meta' ? meta.conversationId : '';
    await chat({ message: 'and in INR?', conversationId });
    const second = bedrock.calls[1];
    const encoded = JSON.stringify(second?.messages);
    expect(encoded).toContain('How is TAAPL doing?');
    expect(encoded).toContain('TAAPL is flat.');
    expect(encoded).toContain('and in INR?');
  });

  it('summarizes messages older than the last 20 and bills the summary model [test]', async () => {
    const client = getToolsClient();
    const created = await client.query(
      `INSERT INTO conversations (user_id, title)
       VALUES ($1, 'summary fixture')
       RETURNING id::text AS id`,
      [TOOLS_USER.A],
    );
    const conversationId = created.rows[0]!.id as string;
    try {
      for (let i = 0; i < 11; i += 1) {
        const userText = i === 0 ? 'How is AAPL doing?' : `filler-topic-${i}`;
        await client.query(
          `INSERT INTO messages (conversation_id, user_id, role, content)
           VALUES ($1::uuid, $2, 'user', $3::jsonb),
                  ($1::uuid, $2, 'assistant', $4::jsonb)`,
          [
            conversationId,
            TOOLS_USER.A,
            JSON.stringify([{ text: userText }]),
            JSON.stringify([{ text: `ack-${i}` }]),
          ],
        );
      }
      const bedrock = new ScriptedBedrock([textTurn('AAPL this month is flat.')]);
      setBedrockClientForTests(bedrock);
      const { status, events } = await chat(
        { message: 'Go back to the first stock I asked about.', conversationId },
      );
      expect(status).toBe(200);
      expect(events.some((event) => event.type === 'error')).toBe(false);
      expect(bedrock.summaries[0]).toContain('How is AAPL doing?');
      const encoded = JSON.stringify(bedrock.calls[0]?.messages);
      expect(encoded).toContain('Summary of earlier messages:');
      expect(encoded).toContain('Summary mentions AAPL.');
      expect(encoded).not.toContain('How is AAPL doing?');
      const saved = await client.query(
        `SELECT summary, summary_upto_message_id
           FROM conversations
          WHERE id = $1::uuid AND user_id = $2`,
        [conversationId, TOOLS_USER.A],
      );
      expect(saved.rows[0]?.summary).toBe('Summary mentions AAPL.');
      const cost = await client.query(
        `SELECT model_id, cost_usd::float AS cost_usd
           FROM messages
          WHERE conversation_id = $1::uuid
            AND role = 'system'
            AND content ? 'summaryCost'`,
        [conversationId],
      );
      expect(cost.rows[0]?.model_id).toBe('us.anthropic.claude-sonnet-5-6');
      expect(Number(cost.rows[0]?.cost_usd)).toBeGreaterThan(0);
    } finally {
      await client.query(`DELETE FROM conversations WHERE id = $1::uuid`, [
        conversationId,
      ]);
    }
  });

  it('puts saved memories in the system prompt and not the user id [test]', async () => {
    const client = getToolsClient();
    await client.query(
      `INSERT INTO user_memories (user_id, text) VALUES ($1, 'I prefer answers in INR.')`,
      [TOOLS_USER.A],
    );
    try {
      const bedrock = new ScriptedBedrock([textTurn('Your net worth is in INR.')]);
      setBedrockClientForTests(bedrock);
      const { status } = await chat({ message: "What's my net worth?" });
      expect(status).toBe(200);
      expect(bedrock.calls[0]?.system).toContain('I prefer answers in INR.');
      expect(bedrock.calls[0]?.system).not.toContain(TOOLS_USER.A);
    } finally {
      await client.query(`DELETE FROM user_memories WHERE user_id = $1`, [TOOLS_USER.A]);
    }
  });

  it('routes a plain question to Haiku and escalates on the third round [test]', async () => {
    process.env.ROUTER_ENABLED = 'true';
    registerTool({
      name: 'router_probe',
      label: 'Running a tool',
      input: z.object({}).strict(),
      handler: async () => ({ ok: true }),
    });
    try {
      const bedrock = new ScriptedBedrock([
        toolRound([{ id: 'r1', name: 'router_probe', input: {} }]),
        toolRound([{ id: 'r2', name: 'router_probe', input: {} }]),
        textTurn('done'),
      ]);
      setBedrockClientForTests(bedrock);
      const { status, events } = await chat({ message: "What's my net worth?" });
      expect(status).toBe(200);
      expect(events[0]).toMatchObject({ type: 'meta', model: expect.stringContaining('haiku') });
      expect(bedrock.calls[0]?.modelId).toContain('haiku');
      expect(bedrock.calls[1]?.modelId).toContain('haiku');
      expect(bedrock.calls[2]?.modelId).toContain('sonnet');
    } finally {
      delete process.env.ROUTER_ENABLED;
    }
  });

  it('sends thinking blocks back unchanged with the tool results and does not store or show them', async () => {
    registerTool({
      name: 'think_probe',
      label: 'Running a tool',
      input: z.object({}).strict(),
      handler: async () => ({ ok: true }),
    });
    const bedrock = new ScriptedBedrock([
      [
        { type: 'reasoning', index: 0, text: '' },
        { type: 'reasoning', index: 0, signature: 'sig-' },
        { type: 'reasoning', index: 0, signature: 'abc' },
        { type: 'text', index: 1, text: 'Checking.' },
        { type: 'tool_start', index: 2, toolUseId: 't1', name: 'think_probe' },
        { type: 'tool_delta', index: 2, input: '{}' },
        { type: 'tool_stop', index: 2 },
        { type: 'stop', stopReason: 'tool_use' },
        { type: 'usage', inputTokens: 10, outputTokens: 5 },
      ],
      textTurn('Done.'),
    ]);
    setBedrockClientForTests(bedrock);
    const { status, events } = await chat({ message: 'Hi' });
    expect(status).toBe(200);
    const sent = bedrock.calls[1]?.messages ?? [];
    const assistant = sent[sent.length - 2];
    expect(assistant?.role).toBe('assistant');
    expect(assistant?.content).toEqual([
      { reasoningContent: { reasoningText: { text: '', signature: 'sig-abc' } } },
      { text: 'Checking.' },
      { toolUse: { toolUseId: 't1', name: 'think_probe', input: {} } },
    ]);
    expect(JSON.stringify(events)).not.toContain('sig-abc');
    const stored = await getToolsClient().query(
      `SELECT count(*)::int AS n FROM messages WHERE content::text LIKE '%reasoningContent%'`,
    );
    expect(stored.rows[0]?.n).toBe(0);
  });

  it('escalates to Sonnet after a tool error when the router is on [test]', async () => {
    process.env.ROUTER_ENABLED = 'true';
    registerTool({
      name: 'router_boom',
      label: 'Running a tool',
      input: z.object({}).strict(),
      handler: async () => {
        throw new Error('boom');
      },
    });
    try {
      const bedrock = new ScriptedBedrock([
        toolRound([{ id: 'b1', name: 'router_boom', input: {} }]),
        textTurn('unavailable'),
      ]);
      setBedrockClientForTests(bedrock);
      const { status } = await chat({ message: 'Hi' });
      expect(status).toBe(200);
      expect(bedrock.calls[0]?.modelId).toContain('haiku');
      expect(bedrock.calls[1]?.modelId).toContain('sonnet');
    } finally {
      delete process.env.ROUTER_ENABLED;
    }
  });

  it('retries max_tokens on Sonnet once when the router is on [test]', async () => {
    process.env.ROUTER_ENABLED = 'true';
    try {
      const bedrock = new ScriptedBedrock([
        [
          { type: 'text', index: 0, text: 'Half' },
          { type: 'stop', stopReason: 'max_tokens' },
          { type: 'usage', inputTokens: 4, outputTokens: 8 },
        ],
        textTurn('Full answer'),
      ]);
      setBedrockClientForTests(bedrock);
      const { events } = await chat({ message: 'Hi' });
      expect(bedrock.calls[1]?.modelId).toContain('sonnet');
      const texts = events
        .filter((event) => event.type === 'text_delta')
        .map((event) => (event.type === 'text_delta' ? event.text : ''))
        .join('');
      expect(texts).toContain('Full answer');
      expect(texts).not.toContain('Answer was cut short');
      expect(events[events.length - 1]).toMatchObject({ stopReason: 'end_turn' });
    } finally {
      delete process.env.ROUTER_ENABLED;
    }
  });
});
