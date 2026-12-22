/**
 * History windows must stay valid for Bedrock Converse: start on a user text
 * message, alternate roles, and keep toolUse / toolResult pairs intact.
 */
import type { ChatContentBlock, ChatMessage } from '../../src/agent/loop/types';
import { HISTORY_LIMIT } from '../../src/agent/loop/cost';
import {
  appendUserMessage,
  normalizeForConverse,
  prependSummary,
  rowsToMessages,
} from '../../src/agent/loop/converse';
import { insertMessage, loadHistory } from '../../src/agent/loop/store';
import type { ToolDb } from '../../src/agent/tools/registry';
import {
  closeToolsDb,
  ctxFor,
  getToolsClient,
  seedToolsDb,
  shouldRunToolsDb,
  TOOLS_USER,
} from '../tools/harness';

function text(value: string): ChatContentBlock {
  return { text: value };
}

function toolUse(toolUseId: string): ChatContentBlock {
  return {
    toolUse: {
      toolUseId,
      name: 'search_transactions',
      input: { query: 'coffee' },
    },
  };
}

function toolResult(toolUseId: string): ChatContentBlock {
  return {
    toolResult: {
      toolUseId,
      status: 'success',
      content: [{ json: { ok: true } }],
    },
  };
}

function user(content: ChatContentBlock[]): ChatMessage {
  return { role: 'user', content };
}

function assistant(content: ChatContentBlock[]): ChatMessage {
  return { role: 'assistant', content };
}

/** First message is user text, roles alternate, and every toolResult has its toolUse. */
function assertConverseShape(messages: ChatMessage[]): void {
  expect(messages.length).toBeGreaterThan(0);
  const first = messages[0];
  expect(first?.role).toBe('user');
  expect(first?.content.some((block) => 'text' in block)).toBe(true);

  for (let i = 1; i < messages.length; i += 1) {
    expect(messages[i]?.role).not.toBe(messages[i - 1]?.role);
  }

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== 'user') continue;
    const previous = messages[i - 1];
    for (const block of message.content) {
      if (!('toolResult' in block)) continue;
      expect(previous?.role).toBe('assistant');
      const useIds = new Set(
        (previous?.content ?? [])
          .filter((item) => 'toolUse' in item)
          .map((item) => item.toolUse.toolUseId),
      );
      expect(useIds.has(block.toolResult.toolUseId)).toBe(true);
    }
  }
}

function toolUseIds(messages: ChatMessage[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if ('toolUse' in block) ids.push(block.toolUse.toolUseId);
      if ('toolResult' in block) ids.push(block.toolResult.toolUseId);
    }
  }
  return ids;
}

type TurnSpec =
  | { kind: 'user'; text: string }
  | { kind: 'assistant-tools'; ids: string[] }
  | { kind: 'tool'; id: string }
  | { kind: 'assistant-text'; text: string };

function addTurn(spec: TurnSpec[], ids: string[], label: string): void {
  spec.push({ kind: 'user', text: `question ${label}` });
  spec.push({ kind: 'assistant-tools', ids });
  for (const id of ids) spec.push({ kind: 'tool', id });
  spec.push({ kind: 'assistant-text', text: `answer ${label}` });
}

function thirtyRowSpec(): TurnSpec[] {
  const spec: TurnSpec[] = [];
  addTurn(spec, ['t1'], '1');
  addTurn(spec, ['t2'], '2');
  addTurn(spec, ['t3'], '3');
  addTurn(spec, ['t4', 't5'], '4');
  addTurn(spec, ['t6', 't7'], '6');
  addTurn(spec, ['t8'], '8');
  addTurn(spec, ['t9'], '9');
  return spec;
}

function storedFromSpec(spec: TurnSpec[]): Array<{
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: ChatContentBlock[];
}> {
  return spec.map((row, index) => {
    const id = String(index + 1).padStart(4, '0');
    switch (row.kind) {
      case 'user':
        return { id, role: 'user', content: [text(row.text)] };
      case 'assistant-tools':
        return { id, role: 'assistant', content: row.ids.map((toolId) => toolUse(toolId)) };
      case 'tool':
        return { id, role: 'tool', content: [toolResult(row.id)] };
      case 'assistant-text':
        return { id, role: 'assistant', content: [text(row.text)] };
      default: {
        const exhaustive: never = row;
        throw new Error(`Unexpected row: ${String(exhaustive)}`);
      }
    }
  });
}

describe('normalizeForConverse', () => {
  it('drops a window that starts on a tool row', () => {
    const messages = normalizeForConverse([
      user([toolResult('cut')]),
      user([text('hello')]),
      assistant([toolUse('keep')]),
      user([toolResult('keep')]),
    ]);
    assertConverseShape(messages);
    expect(toolUseIds(messages)).toEqual(['keep', 'keep']);
    expect(messages[0]?.content).toEqual([text('hello')]);
  });

  it('drops a window that starts on an assistant toolUse', () => {
    const messages = normalizeForConverse([
      assistant([toolUse('cut')]),
      user([toolResult('cut')]),
      user([text('next question')]),
      assistant([text('ok')]),
    ]);
    assertConverseShape(messages);
    expect(toolUseIds(messages)).toEqual([]);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('drops an orphan toolResult and the toolUse it does not match', () => {
    const messages = normalizeForConverse([
      user([text('hi')]),
      assistant([text('calling'), toolUse('a')]),
      user([toolResult('missing')]),
      assistant([text('continuing')]),
      user([text('thanks')]),
    ]);
    assertConverseShape(messages);
    expect(toolUseIds(messages)).toEqual([]);
    // The emptied tool-result user is removed, then the two assistant texts merge.
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    const assistantText = messages[1]?.content
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(assistantText).toContain('calling');
    expect(assistantText).toContain('continuing');
  });

  it('merges a summary into a user message instead of sitting beside a toolResult', () => {
    const normalized = normalizeForConverse([
      user([toolResult('orphan')]),
      user([text('earlier question')]),
    ]);
    const withSummary = prependSummary(normalized, 'Talked about rent.');
    appendUserMessage(withSummary, [text('how much coffee?')]);
    assertConverseShape(withSummary);
    expect(withSummary).toHaveLength(1);
    expect(toolUseIds(withSummary)).toEqual([]);
    const combined = withSummary[0]?.content
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(combined).toContain('Summary of earlier messages:');
    expect(combined).toContain('Talked about rent.');
    expect(combined).toContain('earlier question');
    expect(combined).toContain('how much coffee?');
  });

  it('merges a confirm-outcome system row with the neighboring user rows', () => {
    const messages = prependSummary(
      normalizeForConverse(
        rowsToMessages([
          { id: '1', role: 'user', content: [text('save it')] },
          { id: '2', role: 'assistant', content: [text('Please confirm.')] },
          { id: '3', role: 'system', content: [text('Confirmed: Saved: INR')] },
          { id: '4', role: 'user', content: [text('what did you save?')] },
        ]),
      ),
      null,
    );
    appendUserMessage(messages, [text('and in CAD?')]);
    assertConverseShape(messages);
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    const tail = messages[2]?.content
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(tail).toContain('Confirmed: Saved: INR');
    expect(tail).toContain('what did you save?');
    expect(tail).toContain('and in CAD?');
  });

  it('normalizes the newest 20 rows of a 30-row multi-tool transcript', () => {
    const spec = thirtyRowSpec();
    expect(spec).toHaveLength(30);
    expect(spec[10]?.kind).toBe('tool');
    const window = storedFromSpec(spec).slice(-HISTORY_LIMIT);
    expect(window[0]?.role).toBe('tool');
    const messages = prependSummary(
      normalizeForConverse(rowsToMessages(window)),
      'Earlier turns covered spending.',
    );
    appendUserMessage(messages, [text('and this month?')]);
    assertConverseShape(messages);
    expect(toolUseIds(messages)).toEqual(
      expect.arrayContaining(['t4', 't5', 't6', 't7']),
    );
    expect(toolUseIds(messages)).not.toContain('t3');
  });
});

(shouldRunToolsDb ? describe : describe.skip)('loadHistory window of 20', () => {
  beforeAll(async () => {
    await seedToolsDb();
  });

  afterAll(async () => {
    await closeToolsDb();
  });

  it('normalizes a 30-row multi-tool conversation cut at 20 rows', async () => {
    expect(HISTORY_LIMIT).toBe(20);
    const spec = thirtyRowSpec();
    expect(spec).toHaveLength(30);
    expect(spec[10]?.kind).toBe('tool');

    const ctx = ctxFor('A');
    const db: ToolDb = {
      query: (queryText, values) => getToolsClient().query(queryText, values),
    };
    await getToolsClient().query(
      `DELETE FROM messages WHERE conversation_id = $1::uuid AND user_id = $2`,
      [ctx.conversationId, TOOLS_USER.A],
    );

    for (const row of storedFromSpec(spec)) {
      await insertMessage(db, {
        conversationId: ctx.conversationId,
        userId: TOOLS_USER.A,
        role: row.role,
        content: row.content,
      });
    }

    const loaded = await loadHistory(
      db,
      TOOLS_USER.A,
      ctx.conversationId,
      HISTORY_LIMIT,
    );
    expect(loaded).toHaveLength(20);
    expect(loaded[0]?.role).toBe('tool');

    const messages = prependSummary(
      normalizeForConverse(rowsToMessages(loaded)),
      'Earlier turns covered spending.',
    );
    appendUserMessage(messages, [text('and this month?')]);
    assertConverseShape(messages);
    expect(toolUseIds(messages)).toEqual(
      expect.arrayContaining(['t4', 't5', 't6', 't7']),
    );
    expect(toolUseIds(messages)).not.toContain('t3');
  });

  it('keeps message order when ids gain a digit', async () => {
    const ctx = ctxFor('A');
    const client = getToolsClient();
    const db: ToolDb = { query: (queryText, values) => client.query(queryText, values) };
    await client.query(`DELETE FROM messages WHERE conversation_id = $1::uuid`, [ctx.conversationId]);
    // Start three below the next power of ten, so ids run like 998, 999, 1000, 1001.
    await client.query(
      `SELECT setval(seq, (10 ^ length((nextval(seq) + 10)::text))::bigint - 3)
         FROM (SELECT pg_get_serial_sequence('messages', 'id')::regclass AS seq) s`,
    );
    const sent = ['one', 'two', 'three', 'four'];
    for (const value of sent) {
      await insertMessage(db, {
        conversationId: ctx.conversationId,
        userId: TOOLS_USER.A,
        role: 'user',
        content: [text(value)],
      });
    }
    const loaded = await loadHistory(db, TOOLS_USER.A, ctx.conversationId, HISTORY_LIMIT);
    expect(loaded.map((row) => (row.content as Array<{ text: string }>)[0]!.text)).toEqual(sent);
  });
});
