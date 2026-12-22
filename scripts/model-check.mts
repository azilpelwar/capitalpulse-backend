/**
 * Does a model work with this app? Run before switching to a new model, and
 * after a switch (docs/AI_MODELS.md).
 *
 *   yarn model:check                         # the models configured now
 *   yarn model:check us.anthropic.claude-x   # a candidate, before switching
 *
 * It calls real Bedrock with your AWS credentials, through the same code the
 * app uses, and costs a few cents. Each check exercises one thing the app
 * depends on. Exit code 1 if any check fails.
 */
import { buildSystemPrompt, buildUserText, checkModelOutput, numberPack, type FactPack } from '../src/agent/insights/smart.ts';
import { INSIGHTS_TIMEOUT_MS } from '../src/agent/insights/smartService.ts';
import { createRealClient, extractWithTool } from '../src/agent/loop/bedrock.ts';
import { costUsd } from '../src/agent/loop/cost.ts';
import { applyEvent, emptyLive, toolRequests, withReasoning } from '../src/agent/loop/turn.ts';
import type { ChatMessage } from '../src/agent/loop/types.ts';
import { ROLE_DEFAULTS, modelFor, modelKey, modelTraits, priceFor, PRICES } from '../src/agent/models.ts';

type Usage = { inputTokens: number; outputTokens: number };
type Check = { name: string; run: (modelId: string) => Promise<Usage> };

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** A one-page PDF with three statement lines, built here so no file is needed. */
function samplePdf(): Uint8Array {
  const lines = [
    'Sample Bank Visa statement  Account ending 4321  Period 2026-11-01 to 2026-11-30',
    '2026-11-03  GROCERY MART TORONTO      54.20',
    '2026-11-09  CITY TRANSIT              3.35',
    '2026-11-21  PAYMENT THANK YOU       -100.00',
  ];
  const text = lines
    .map((line, i) => `BT /F1 10 Tf 40 ${740 - i * 18} Td (${line}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

const PRICE_TOOL = {
  toolSpec: {
    name: 'get_price',
    description: 'Latest price of one stock symbol.',
    inputSchema: {
      json: {
        type: 'object',
        properties: { symbol: { type: 'string' } },
        required: ['symbol'],
        additionalProperties: false,
      },
    },
  },
};

const SAMPLE_PACK: FactPack = {
  page: 'spending',
  topic: 'spending',
  currency: 'CAD',
  items: [
    {
      id: 'category_high:dining',
      kind: 'category_high',
      note: 'Dining is above its usual level',
      flagged: true,
      values: [
        { label: 'spent last 30 days', type: 'money', value: 412.5, currency: 'CAD' },
        { label: 'above usual', type: 'percent', value: 38 },
      ],
    },
    {
      id: 'merchant:sample-cafe',
      kind: 'merchant_total',
      note: 'Largest dining merchant',
      flagged: false,
      values: [
        { label: 'merchant', type: 'text', value: 'Sample Cafe' },
        { label: 'spent last 30 days', type: 'money', value: 180.25, currency: 'CAD' },
        { label: 'visits', type: 'count', value: 14 },
      ],
    },
  ],
};

const checks: Check[] = [
  {
    name: 'page insights: passes the app checks inside the time limit',
    async run(modelId) {
      const numbered = numberPack(SAMPLE_PACK);
      const started = Date.now();
      const out = await createRealClient().complete({
        modelId,
        system: buildSystemPrompt(SAMPLE_PACK.topic),
        userText: buildUserText(SAMPLE_PACK, numbered),
        maxTokens: ROLE_DEFAULTS.insights.maxTokens,
        effort: ROLE_DEFAULTS.insights.effort,
        signal: AbortSignal.timeout(INSIGHTS_TIMEOUT_MS),
      });
      const checked = checkModelOutput(out.text, SAMPLE_PACK, numbered);
      expect(checked.insights.length > 0, `no insight passed the checks: ${JSON.stringify(checked.dropped)}`);
      console.log(`      ${checked.insights.length} insight(s) in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      return out;
    },
  },
  {
    name: 'plain answer (conversation summaries)',
    async run(modelId) {
      const out = await createRealClient().complete({
        modelId,
        system: 'Reply with one short sentence.',
        userText: 'Say that the model check reached you.',
        maxTokens: ROLE_DEFAULTS.summary.maxTokens,
        signal: new AbortController().signal,
      });
      expect(out.text.trim().length > 0, 'the reply had no text');
      return out;
    },
  },
  {
    name: 'streamed chat with a tool call, then the tool result sent back (Ask AI)',
    async run(modelId) {
      const client = createRealClient();
      const signal = new AbortController().signal;
      const base = {
        modelId,
        system: 'You answer questions about stocks. Use the get_price tool for any price.',
        temperature: 0.2,
        maxTokens: ROLE_DEFAULTS.chat.maxTokens,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tools: [PRICE_TOOL] as any,
      };
      const messages: ChatMessage[] = [
        { role: 'user', content: [{ text: 'What is the price of SHOP? Reason about it step by step first.' }] },
      ];

      const first = emptyLive();
      for await (const event of client.converse({ ...base, messages }, signal)) {
        applyEvent(first, event, () => undefined);
      }
      expect(first.stopReason === 'tool_use', `expected a tool call, got stop reason ${first.stopReason}`);
      const requests = toolRequests(first);
      expect(requests.length > 0 && !requests[0]!.invalid, 'the tool call input was not valid JSON');

      const stored = requests.map((req) => ({
        toolUse: { toolUseId: req.toolUseId, name: req.name, input: req.input },
      }));
      messages.push({ role: 'assistant', content: withReasoning(first, requests, stored) });
      messages.push({
        role: 'user',
        content: requests.map((req) => ({
          toolResult: {
            toolUseId: req.toolUseId,
            status: 'success' as const,
            content: [{ json: { symbol: 'SHOP', price: 123.45, currency: 'CAD' } }],
          },
        })),
      });

      const second = emptyLive();
      for await (const event of client.converse({ ...base, messages }, signal)) {
        applyEvent(second, event, () => undefined);
      }
      expect(second.stopReason === 'end_turn', `second call stopped with ${second.stopReason}`);
      expect(second.texts.join('').includes('123.45'), 'the answer did not use the tool result');
      console.log(`      thinking blocks returned and sent back: ${first.reasoning.size}`);
      return {
        inputTokens: first.inputTokens + second.inputTokens,
        outputTokens: first.outputTokens + second.outputTokens,
      };
    },
  },
  {
    name: 'structured answer through a tool (CSV column mapping)',
    async run(modelId) {
      const out = await extractWithTool({
        modelId,
        system: 'You map spreadsheet columns to fields.',
        content: [{ text: 'Headers: "Posted", "Details", "Debit". Which header is the date?' }],
        tool: {
          name: 'record_mapping',
          description: 'Record which column holds the date.',
          schema: {
            type: 'object',
            properties: { date: { type: 'string' } },
            required: ['date'],
            additionalProperties: false,
          },
        },
        maxTokens: 4096,
        effort: 'low',
      });
      const input = out.input as { date?: unknown } | null;
      expect(input && input.date === 'Posted', `expected {date: "Posted"}, got ${JSON.stringify(out.input)}`);
      return out;
    },
  },
  {
    name: 'reading a PDF through a tool (statement import)',
    async run(modelId) {
      const out = await extractWithTool({
        modelId,
        system: 'You read card statements.',
        content: [
          { document: { format: 'pdf', name: 'statement', source: { bytes: samplePdf() } } },
          { text: 'Extract every transaction from this statement.' },
        ],
        tool: {
          name: 'record_statement',
          description: 'Record every transaction.',
          schema: {
            type: 'object',
            properties: {
              transactions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    date: { type: 'string' },
                    description: { type: 'string' },
                    amount: { type: 'number' },
                  },
                  required: ['date', 'description', 'amount'],
                  additionalProperties: false,
                },
              },
            },
            required: ['transactions'],
            additionalProperties: false,
          },
        },
        maxTokens: 8192,
        effort: ROLE_DEFAULTS.statement.effort,
      });
      const input = out.input as { transactions?: Array<{ amount?: number }> } | null;
      expect(out.stopReason !== 'max_tokens', 'the answer was cut off');
      expect(input?.transactions?.length === 3, `expected 3 transactions, got ${JSON.stringify(out.input)}`);
      expect(
        input.transactions.some((row) => Math.abs(Number(row.amount)) === 54.2),
        'the 54.20 line was not read',
      );
      return out;
    },
  },
];

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
const models =
  requested.length > 0
    ? requested
    : [...new Set([modelFor('chat'), modelFor('statement'), modelFor('summary'), modelFor('insights')])];

let failed = 0;
for (const modelId of models) {
  const key = modelKey(modelId);
  const traits = modelTraits(modelId);
  console.log(`\n${modelId}`);
  console.log(
    `  request shape: ${traits.sampling ? 'temperature sent' : 'no temperature'}, ${
      traits.forcedToolChoice ? 'forced tool choice' : 'tool choice auto'
    }, ${traits.effort ? 'effort sent' : 'no effort'}`,
  );
  if (!key || !(key in PRICES)) {
    const price = priceFor(modelId);
    console.log(
      `  WARN no price entry: budgets will count it at ${price.inputPerMillion}/${price.outputPerMillion} USD per million tokens. Add it to src/agent/models.ts or MODEL_PRICES_JSON.`,
    );
  }
  let cost = 0;
  for (const check of checks) {
    try {
      const usage = await check.run(modelId);
      cost += costUsd(modelId, usage.inputTokens, usage.outputTokens);
      console.log(`  PASS ${check.name} (${usage.inputTokens} in, ${usage.outputTokens} out)`);
    } catch (err) {
      failed += 1;
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.log(`  FAIL ${check.name}\n      ${detail}`);
    }
  }
  console.log(`  cost of this run by the app's price table: $${cost.toFixed(4)}`);
}

console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) failed. Do not switch to this model yet.`);
process.exit(failed === 0 ? 0 : 1);
