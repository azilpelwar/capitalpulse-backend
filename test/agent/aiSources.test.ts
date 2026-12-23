/**
 * AI_HIDDEN_SOURCES: which transaction sources no model may see, and what
 * the chat spending loader and the AI insights do with it. The SQL side
 * (get_transactions, search_transactions) is in test/tools.
 */
import { aiHiddenSources, userHasHiddenRows, visibleToAiSql } from '../../src/agent/aiSources';
import { parseFactPack, type FactPack } from '../../src/agent/insights/smart';
import { smartInsights } from '../../src/agent/insights/smartService';
import type { BedrockClient } from '../../src/agent/loop/types';
import { hideAiSources } from '../../src/agent/spending/chatSpending';
import type { SpendData, SpendRow } from '../../src/agent/spending/rows';
import type { ToolDb } from '../../src/agent/tools/registry';

const env = (value?: string) => ({ ...(value === undefined ? {} : { AI_HIDDEN_SOURCES: value }) }) as NodeJS.ProcessEnv;

describe('aiHiddenSources', () => {
  it('hides nothing by default', () => {
    expect(aiHiddenSources(env())).toEqual([]);
    expect(aiHiddenSources(env(''))).toEqual([]);
    expect(aiHiddenSources(env(' , '))).toEqual([]);
  });

  it('takes any source name, trimmed, lower-cased, once', () => {
    expect(aiHiddenSources(env(' Gmail,some_new-feed2 ,gmail'))).toEqual(['gmail', 'some_new-feed2']);
  });

  it('drops anything that is not a plain name', () => {
    expect(aiHiddenSources(env("gmail'; DROP TABLE x;--,ok"))).toEqual(['ok']);
  });

  it('builds a condition that also keeps rows with no source', () => {
    expect(visibleToAiSql('bt.source', '$4')).toBe("COALESCE(bt.source, '') <> ALL($4::text[])");
  });
});

function row(id: string, source: string): SpendRow {
  return {
    id,
    date: '2026-12-01',
    amount: 10,
    kind: 'purchase',
    category: null,
    merchant: 'Shop',
    accountId: 'a1',
    pending: false,
    source: source as SpendRow['source'],
    isDuplicate: false,
    createdAt: null,
  };
}

describe('hideAiSources', () => {
  const data: SpendData = {
    accounts: [],
    rows: [row('1', 'plaid'), row('2', 'gmail'), row('3', 'statement')],
    customCategories: [],
    earliestDate: null,
  };

  it('returns the data untouched when nothing is hidden', () => {
    expect(hideAiSources(data, [])).toBe(data);
  });

  it('drops the rows of hidden sources only', () => {
    expect(hideAiSources(data, ['gmail']).rows.map((r) => r.id)).toEqual(['1', '3']);
    expect(data.rows).toHaveLength(3);
  });
});

function pack(topic: string): FactPack {
  const parsed = parseFactPack({
    page: 'some_page',
    topic,
    currency: 'cad',
    items: [
      { id: 'a', kind: 'k', flagged: true, note: 'One', values: [{ label: 'x', type: 'count', value: 1 }] },
      { id: 'b', kind: 'k', flagged: false, note: 'Two', values: [{ label: 'y', type: 'count', value: 2 }] },
    ],
  });
  if (typeof parsed === 'string') throw new Error(parsed);
  return parsed;
}

describe('AI insights with a hidden source', () => {
  function setup(hasHiddenRows: boolean) {
    const queries: string[] = [];
    const db: ToolDb = {
      query: async (sql: string, values: unknown[] = []) => {
        queries.push(sql);
        if (sql.includes('FROM bank_transactions')) {
          expect(values).toEqual(['u1', ['gmail']]);
          return { rows: hasHiddenRows ? [{}] : [] };
        }
        if (sql.includes('SELECT facts_hash')) return { rows: [] };
        if (sql.includes('FROM ai_insight_runs')) return { rows: [{ user_day: 0, user_month: 0, global_day: 0 }] };
        if (sql.includes('FROM messages')) return { rows: [{ user_day: 0, user_month: 0, global_day: 0, user_recent: 0 }] };
        return { rows: [] };
      },
    };
    let calls = 0;
    const client = {
      complete: async () => {
        calls += 1;
        return { text: JSON.stringify({ insights: [] }), inputTokens: 1, outputTokens: 1 };
      },
    } as unknown as BedrockClient;
    return { db, bedrock: () => client, queries, calls: () => calls };
  }

  it('asks the database nothing extra when no source is hidden', async () => {
    const s = setup(true);
    await smartInsights({ ...s, env: env() }, 'u1', pack('spending'));
    expect(s.queries.some((q) => q.includes('FROM bank_transactions'))).toBe(false);
    expect(s.calls()).toBe(1);
  });

  it('writes no insights from transaction facts for a user with hidden rows', async () => {
    const s = setup(true);
    expect(await smartInsights({ ...s, env: env('gmail') }, 'u1', pack('spending'))).toEqual({
      status: 'none',
      reason: 'sources_hidden',
      generatedAt: null,
      insights: [],
    });
    expect(await smartInsights({ ...s, env: env('gmail') }, 'u1', pack('general'), { savedOnly: true })).toMatchObject({
      reason: 'sources_hidden',
    });
    expect(s.calls()).toBe(0);
  });

  it('still writes them for a user with no hidden rows, and for investment facts', async () => {
    const none = setup(false);
    await smartInsights({ ...none, env: env('gmail') }, 'u1', pack('spending'));
    expect(none.calls()).toBe(1);

    const invest = setup(true);
    await smartInsights({ ...invest, env: env('gmail') }, 'u1', pack('investments'));
    expect(invest.calls()).toBe(1);
    expect(invest.queries.some((q) => q.includes('FROM bank_transactions'))).toBe(false);
  });

  it('userHasHiddenRows skips the query with nothing hidden', async () => {
    const s = setup(true);
    expect(await userHasHiddenRows(s.db, 'u1', [])).toBe(false);
    expect(s.queries).toEqual([]);
  });
});
