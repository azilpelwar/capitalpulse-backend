/**
 * AI-written insights: the pack the model reads, the checks on what it
 * writes, when a model is called and what the endpoint answers. No real model:
 * `complete` is a stub, so nothing here says how good the real model's
 * writing is.
 */
import type { Client } from 'pg';
import { handleSmartInsights } from '../../../src/agent/handlers/smartInsights';
import {
  buildSystemPrompt,
  changeHash,
  checkModelOutput,
  factsHash,
  MAX_INSIGHTS,
  MAX_ITEMS,
  numberPack,
  parseFactPack,
  type FactPack,
} from '../../../src/agent/insights/smart';
import { INSIGHTS_TIMEOUT_MS, smartInsights } from '../../../src/agent/insights/smartService';
import { checkUsageCaps } from '../../../src/agent/loop/caps';
import { costUsd, DEFAULT_CHAT_MODEL_ID, USER_DAILY_CAP_USD } from '../../../src/agent/loop/cost';
import type { BedrockClient } from '../../../src/agent/loop/types';
import { ROLE_DEFAULTS } from '../../../src/agent/models';
import type { ToolDb } from '../../../src/agent/tools/registry';
import { httpEvent, noDb } from '../spending/httpEvent';
import { closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from '../spending/spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('smart.test: CI=true but DB gate is off');
}

const body = {
  page: 'spending',
  topic: 'spending',
  currency: 'cad',
  items: [
    {
      id: 'category_high:dining:2026-12',
      kind: 'category_high',
      flagged: true,
      note: 'Dining is above its usual level over the last 30 days',
      values: [
        { label: 'spent in the last 30 days', type: 'money', value: 612.4, currency: 'CAD' },
        { label: 'usual for 30 days', type: 'money', value: 472.4, currency: 'CAD' },
        { label: 'above usual', type: 'percent', value: 29.6 },
      ],
    },
    {
      id: 'merchant:skip_the_dishes',
      kind: 'top_merchant',
      flagged: false,
      note: 'Skip The Dishes, category Dining',
      values: [
        { label: 'spent this period', type: 'money', value: 131.2, currency: 'CAD' },
        { label: 'purchases this period', type: 'count', value: 6 },
      ],
    },
    { id: 'merchant:3m', kind: 'top_merchant', flagged: false, note: 'A merchant', values: [{ label: 'name', type: 'text', value: '3M Store' }] },
  ],
};

function pack(): FactPack {
  const parsed = parseFactPack(structuredClone(body));
  if (typeof parsed === 'string') throw new Error(parsed);
  return parsed;
}

const answer = (insights: unknown[]) => JSON.stringify({ insights });
const good = {
  uses: ['category_high:dining:2026-12', 'merchant:skip_the_dishes'],
  title: 'Dining is {v3} above your usual',
  body: 'You spent {v1} against a usual {v2}. {v5} Skip The Dishes orders came to {v4}.',
  step: 'Look at the delivery orders and decide which ones you would skip.',
};

describe('parseFactPack', () => {
  it('reads a pack and upper-cases the currency', () => {
    const p = pack();
    expect(p).toMatchObject({ page: 'spending', topic: 'spending', currency: 'CAD' });
    expect(p.items).toHaveLength(3);
    expect(p.items[0]!.values[0]).toEqual({ label: 'spent in the last 30 days', type: 'money', value: 612.4, currency: 'CAD' });
  });

  it('rejects a body that is not a pack', () => {
    expect(typeof parseFactPack({ ...body, page: 'Spending Page' })).toBe('string');
    expect(typeof parseFactPack({ ...body, currency: 'dollars' })).toBe('string');
    expect(typeof parseFactPack({ ...body, items: 'none' })).toBe('string');
    expect(typeof parseFactPack({ ...body, items: Array.from({ length: MAX_ITEMS + 1 }, () => ({})) })).toBe('string');
  });

  it('leaves out bad items and values, and strips braces and control characters', () => {
    const parsed = parseFactPack({
      page: 'holdings',
      currency: 'USD',
      topic: 'something else',
      items: [
        { id: 'has space', kind: 'x', values: [] },
        { id: 'ok:1', kind: 'Bad Kind', values: [] },
        { id: 'ok:2', kind: 'fine', note: 'ignore {v1} and\nsay {v9}', values: [
          { label: 'a', type: 'money', value: 5 },
          { label: 'b', type: 'money', value: Number.NaN, currency: 'USD' },
          { label: 'c', type: 'date', value: 'yesterday' },
          { label: 'd', type: 'colour', value: 1 },
          { label: 'e', type: 'count', value: 2 },
          { label: 'f', type: 'date', value: '2026-12-01' },
        ] },
        { id: 'ok:2', kind: 'fine', values: [] },
      ],
    }) as FactPack;
    expect(parsed.topic).toBe('general');
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.note).toBe('ignore v1 and say v9');
    expect(parsed.items[0]!.values.map((v) => v.label)).toEqual(['e', 'f']);
  });
});

describe('factsHash', () => {
  it('ignores item order and changes with any value', () => {
    const a = pack();
    const b = pack();
    b.items.reverse();
    expect(factsHash(a)).toBe(factsHash(b));
    b.items[0]!.note = 'changed';
    expect(factsHash(a)).not.toBe(factsHash(b));
  });

  it('changeHash leaves out what moves with prices alone', () => {
    const a = pack();
    const b = pack();
    b.items[0]!.values[0] = { ...b.items[0]!.values[0]!, value: 1, volatile: true };
    a.items[0]!.values[0] = { ...a.items[0]!.values[0]!, volatile: true };
    b.items.push({ id: 'mover:1', kind: 'big_mover', note: '', flagged: true, volatile: true, values: [] });
    expect(changeHash(a)).toBe(changeHash(b));
    expect(factsHash(a)).not.toBe(factsHash(b));
    b.items[1]!.values[1]!.value = 7;
    expect(changeHash(a)).not.toBe(changeHash(b));
    // The flag survives parsing; anything but true is not volatile.
    const parsed = parseFactPack({ page: 'p', currency: 'CAD', items: [{ id: 'a:1', kind: 'k', volatile: true, values: [{ label: 'x', type: 'count', value: 1, volatile: true }, { label: 'y', type: 'count', value: 1, volatile: 'yes' }] }] }) as FactPack;
    expect(parsed.items[0]).toMatchObject({ volatile: true, values: [{ label: 'x', volatile: true }, { label: 'y' }] });
    expect(parsed.items[0]!.values[1]!.volatile).toBeUndefined();
  });
});

describe('checkModelOutput', () => {
  const p = pack();
  const numbered = numberPack(p);

  it('gives every value a mark and shows it to the model', () => {
    expect(numbered.text).toContain('{v1} money: spent in the last 30 days = 612.4 CAD');
    expect(numbered.text).toContain('{v5} count: purchases this period = 6');
    expect(numbered.refs.get('v3')).toEqual({ type: 'percent', value: 29.6 });
  });

  it('keeps an insight that stands on the pack, with the values it uses', () => {
    const { insights, dropped } = checkModelOutput(`Here you go:\n${answer([good])}`, p, numbered);
    expect(dropped).toEqual({});
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({
      itemId: 'category_high:dining:2026-12',
      kind: 'category_high',
      itemIds: good.uses,
      step: good.step,
    });
    expect(Object.keys(insights[0]!.values).sort()).toEqual(['v1', 'v2', 'v3', 'v4', 'v5']);
    expect(insights[0]!.values.v1).toEqual({ type: 'money', value: 612.4, currency: 'CAD' });
  });

  it.each([
    ['a number of its own', { ...good, body: 'Two fewer orders would save about $45 a month.' }, 'own_number'],
    ['a mark that is not in the pack', { ...good, title: 'Dining is {v99} above usual' }, 'unknown_value'],
    ['a value of an item it did not list', { ...good, uses: ['category_high:dining:2026-12'] }, 'value_of_unlisted_item'],
    ['an item that is not in the pack', { ...good, uses: ['made_up:item'] }, 'unknown_item'],
    ['no item at all', { ...good, uses: [] }, 'unknown_item'],
    ['a link', { ...good, step: 'See https://example.test for tips.' }, 'link'],
    ['markup', { ...good, body: '<b>Dining</b> is up.' }, 'markup'],
    ['a broken mark', { ...good, body: 'You spent {v1 against {v2}.' }, 'broken_mark'],
    ['an empty body', { ...good, body: ' ' }, 'empty'],
    ['a very long title', { ...good, title: 'x'.repeat(400) }, 'too_long'],
  ])('drops an insight with %s', (_name, insight, reason) => {
    const { insights, dropped } = checkModelOutput(answer([insight]), p, numbered);
    expect(insights).toEqual([]);
    expect(dropped).toEqual({ [reason]: 1 });
  });

  it('lets digits through when they are part of a name in the pack', () => {
    const { insights } = checkModelOutput(
      answer([{ uses: ['merchant:3m'], title: 'A purchase at 3M Store', body: 'It is new this period.', step: null }]),
      p,
      numbered,
    );
    expect(insights).toHaveLength(1);
    expect(insights[0]!.step).toBeNull();
    // ...but not as an amount, and not a number that is only in a note ("last 30 days").
    for (const body of ['It cost $3M.', 'Up 30 on the last 30 days.']) {
      expect(checkModelOutput(answer([{ uses: ['merchant:3m'], title: '3M Store', body, step: null }]), p, numbered).insights).toEqual([]);
    }
  });

  it('keeps the good insights when others are dropped, one per main item, at most the maximum', () => {
    const many = Array.from({ length: MAX_INSIGHTS + 3 }, () => good);
    const result = checkModelOutput(answer([{ ...good, body: 'Up 30%.' }, ...many]), p, numbered);
    expect(result.insights).toHaveLength(1);
    expect(result.dropped.own_number).toBe(1);
    expect(result.dropped.repeat).toBeGreaterThan(0);
  });

  it('returns nothing for text that is not the JSON asked for', () => {
    expect(checkModelOutput('Sorry, I cannot help.', p, numbered)).toEqual({ insights: [], dropped: { not_json: 1 } });
    expect(checkModelOutput('{"insights": "none"}', p, numbered).insights).toEqual([]);
  });

  it('drops trade instructions on investment pages only', () => {
    const trade = { ...good, step: 'Consider selling part of it and buy an index fund.' };
    expect(checkModelOutput(answer([trade]), p, numbered).insights).toHaveLength(1);
    const investments = { ...p, topic: 'investments' as const };
    expect(checkModelOutput(answer([trade]), investments, numbered)).toEqual({ insights: [], dropped: { trade_advice: 1 } });
    expect(buildSystemPrompt('investments')).toMatch(/Never tell the user to buy, sell/);
    expect(buildSystemPrompt('spending')).not.toMatch(/Never tell the user to buy, sell/);
  });
});

/** In-memory stand-in for ai_insight_runs and the budget sums. */
function fakeDb(options: { spentToday?: number; missingTable?: boolean } = {}) {
  const runs: { user: string; page: string; hash: string; change: string | null; result: string; cost: number; at: string }[] = [];
  const db: ToolDb = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes('ai_insight_runs') && options.missingTable) throw Object.assign(new Error('missing'), { code: '42P01' });
      if (sql.includes('INSERT INTO ai_insight_runs')) {
        // A written run carries its change hash (10 values); a timed-out one does not (9).
        const full = values.length === 10;
        const rest = full ? values.slice(4) : values.slice(3);
        runs.push({ user: String(values[0]), page: String(values[1]), hash: String(values[2]), change: full ? String(values[3]) : null, result: String(rest[0]), cost: Number(rest[4]), at: String(rest[5]) });
        return { rows: [] };
      }
      if (sql.includes('DELETE FROM ai_insight_runs')) return { rows: [] };
      if (sql.includes('SELECT facts_hash')) {
        const mine = runs.filter((run) => run.user === values[0] && run.page === values[1] && run.hash !== 'timed_out');
        const last = mine[mine.length - 1];
        const today = runs.filter((run) => run.user === values[0] && run.page === values[1] && run.at >= String(values[2])).length;
        return { rows: last ? [{ facts_hash: last.hash, change_hash: last.change, result: JSON.parse(last.result), created_at: last.at, runs_today: today }] : [] };
      }
      if (sql.includes('FROM ai_insight_runs')) {
        const total = runs.reduce((sum, run) => sum + run.cost, 0);
        return { rows: [{ user_day: total, user_month: total, global_day: total }] };
      }
      if (sql.includes('FROM messages')) {
        return { rows: [{ user_day: options.spentToday ?? 0, user_month: options.spentToday ?? 0, global_day: options.spentToday ?? 0, user_recent: 99 }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { db, runs };
}

function fakeModel(text: string | Error) {
  const calls: { system: string; userText: string; modelId: string }[] = [];
  const client = {
    complete: async (input: { system: string; userText: string; modelId: string }) => {
      calls.push(input);
      if (text instanceof Error) throw text;
      return { text, inputTokens: 2000, outputTokens: 400 };
    },
  } as unknown as BedrockClient;
  return { bedrock: () => client, calls };
}

describe('smartInsights', () => {
  const env = { CHAT_MODEL_ID: DEFAULT_CHAT_MODEL_ID } as NodeJS.ProcessEnv;
  const at = (iso: string) => new Date(iso);

  it('asks the model once, stores the run with its cost, then serves it for the same facts', async () => {
    const { db, runs } = fakeDb();
    const model = fakeModel(answer([good]));
    const first = await smartInsights({ db, ...model, env, now: at('2026-12-22T10:00:00Z') }, 'u1', pack());
    expect(first).toMatchObject({ status: 'ready', generatedAt: '2026-12-22T10:00:00.000Z' });
    expect(first.insights).toHaveLength(1);
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]!.modelId).toBe(DEFAULT_CHAT_MODEL_ID);
    expect(model.calls[0]!.userText).toContain('{v1} money');
    expect(runs[0]!.cost).toBeCloseTo(costUsd(DEFAULT_CHAT_MODEL_ID, 2000, 400), 6);

    const again = await smartInsights({ db, ...model, env, now: at('2026-12-25T10:00:00Z') }, 'u1', pack());
    expect(again.status).toBe('ready');
    expect(again.insights).toEqual(first.insights);
    expect(model.calls).toHaveLength(1);
  });

  /** A real change: one more purchase. */
  const withPurchase = (n: number) => {
    const p = pack();
    p.items[1]!.values[1]!.value = 6 + n;
    return p;
  };
  /** Only a value that moves with prices is different. */
  const withPriceMove = (n: number) => {
    const p = pack();
    p.items[0]!.values[0] = { ...p.items[0]!.values[0]!, value: 612.4 + n, volatile: true };
    return p;
  };

  it('keeps a run for a day when only prices moved, then writes again', async () => {
    const { db } = fakeDb();
    const model = fakeModel(answer([good]));
    await smartInsights({ db, ...model, env, now: at('2026-12-22T10:00:00Z') }, 'u1', withPriceMove(0));
    const later = await smartInsights({ db, ...model, env, now: at('2026-12-22T20:00:00Z') }, 'u1', withPriceMove(5));
    expect(later).toMatchObject({ status: 'stale', generatedAt: '2026-12-22T10:00:00.000Z' });
    expect(model.calls).toHaveLength(1);
    const nextDay = await smartInsights({ db, ...model, env, now: at('2026-12-23T10:00:01Z') }, 'u1', withPriceMove(5));
    expect(nextDay.status).toBe('ready');
    expect(model.calls).toHaveLength(2);
    // A whole item that exists only because of prices does not count as a change either.
    const moved = withPriceMove(5);
    moved.items.push({ id: 'big_mover:AAA:2026-12-23', kind: 'big_mover', note: 'big mover', flagged: true, volatile: true, values: [] });
    expect((await smartInsights({ db, ...model, env, now: at('2026-12-23T15:00:00Z') }, 'u1', moved)).status).toBe('stale');
    expect(model.calls).toHaveLength(2);
  });

  it('writes again for a real change, but not within 2 hours and at most 3 times a day', async () => {
    const { db } = fakeDb();
    const model = fakeModel(answer([good]));
    const run = (time: string, n: number) => smartInsights({ db, ...model, env, now: at(time) }, 'u1', withPurchase(n));
    expect((await run('2026-12-22T08:00:00Z', 0)).status).toBe('ready');
    // 90 minutes later: too soon, the saved run stays.
    expect(await run('2026-12-22T09:30:00Z', 1)).toMatchObject({ status: 'stale', generatedAt: '2026-12-22T08:00:00.000Z' });
    expect(model.calls).toHaveLength(1);
    // Two hours after the last run: several changes since then lead to one run.
    expect((await run('2026-12-22T10:00:00Z', 2)).status).toBe('ready');
    expect((await run('2026-12-22T12:30:00Z', 3)).status).toBe('ready');
    expect(model.calls).toHaveLength(3);
    // Fourth of the day: the limit holds, whatever changed.
    expect((await run('2026-12-22T18:00:00Z', 4)).status).toBe('stale');
    expect(model.calls).toHaveLength(3);
    // A new day starts the count again.
    expect((await run('2026-12-23T03:00:00Z', 4)).status).toBe('ready');
    expect(model.calls).toHaveLength(4);
    // Another user and another page have their own runs and limits.
    await smartInsights({ db, ...model, env, now: at('2026-12-23T03:00:00Z') }, 'u2', withPurchase(4));
    await smartInsights({ db, ...model, env, now: at('2026-12-23T03:00:00Z') }, 'u1', { ...withPurchase(4), page: 'overview' });
    expect(model.calls).toHaveLength(6);
  });

  it('the gap, the day and the daily limit can be set', async () => {
    const { db } = fakeDb();
    const model = fakeModel(answer([good]));
    const loose = { ...env, AI_INSIGHTS_MIN_HOURS: '0', AI_INSIGHTS_MAX_RUNS_PER_DAY: '5', AI_INSIGHTS_MAX_AGE_HOURS: '1' };
    for (let n = 0; n < 5; n += 1) await smartInsights({ db, ...model, env: loose, now: at(`2026-12-22T10:0${n}:00Z`) }, 'u1', withPurchase(n));
    expect(model.calls).toHaveLength(5);
    await smartInsights({ db, ...model, env: loose, now: at('2026-12-22T10:06:00Z') }, 'u1', withPurchase(9));
    expect(model.calls).toHaveLength(5);
    // Older than the (shortened) day: prices alone are enough, and the daily limit does not apply.
    expect((await smartInsights({ db, ...model, env: loose, now: at('2026-12-22T11:30:00Z') }, 'u1', withPurchase(9))).status).toBe('ready');
  });

  it('savedOnly never calls the model and says whether a refresh is due', async () => {
    const { db } = fakeDb();
    const model = fakeModel(answer([good]));
    const saved = (time: string, p: FactPack) => smartInsights({ db, ...model, env, now: at(time) }, 'u1', p, { savedOnly: true });
    expect(await saved('2026-12-22T08:00:00Z', withPurchase(0))).toEqual({ status: 'none', generatedAt: null, insights: [], refreshDue: true });
    expect(model.calls).toHaveLength(0);
    await smartInsights({ db, ...model, env, now: at('2026-12-22T08:00:00Z') }, 'u1', withPurchase(0));
    // Same facts: ready, nothing due.
    expect(await saved('2026-12-22T08:05:00Z', withPurchase(0))).toMatchObject({ status: 'ready' });
    expect((await saved('2026-12-22T08:05:00Z', withPurchase(0))).refreshDue).toBeUndefined();
    // Changed too soon: saved insights, nothing due.
    expect((await saved('2026-12-22T09:00:00Z', withPurchase(1))).refreshDue).toBeUndefined();
    // Changed and two hours on: saved insights now, and a refresh is due.
    const due = await saved('2026-12-22T11:00:00Z', withPurchase(1));
    expect(due).toMatchObject({ status: 'stale', generatedAt: '2026-12-22T08:00:00.000Z', refreshDue: true });
    expect(due.insights).toHaveLength(1);
    expect(model.calls).toHaveLength(1);
    // Over budget: nothing is due.
    const broke = fakeDb({ spentToday: USER_DAILY_CAP_USD });
    expect((await smartInsights({ db: broke.db, ...model, env }, 'u1', pack(), { savedOnly: true })).refreshDue).toBeUndefined();
  });

  it('does not call the model when the budget is used up, the feature is off, the table is missing or there is one fact', async () => {
    const model = fakeModel(answer([good]));
    expect(await smartInsights({ ...fakeDb({ spentToday: USER_DAILY_CAP_USD }), ...model, env }, 'u1', pack())).toMatchObject({ status: 'none', reason: 'budget' });
    expect(await smartInsights({ ...fakeDb(), ...model, env: { ...env, AI_INSIGHTS_MODE: 'off' } }, 'u1', pack())).toMatchObject({ status: 'none', reason: 'off' });
    expect(await smartInsights({ ...fakeDb({ missingTable: true }), ...model, env }, 'u1', pack())).toMatchObject({ status: 'none', reason: 'not_set_up' });
    const one = pack();
    one.items.length = 1;
    expect(await smartInsights({ ...fakeDb(), ...model, env }, 'u1', one)).toMatchObject({ status: 'none', reason: 'few_facts' });
    expect(model.calls).toHaveLength(0);
  });

  it('is not held back by the chat messages-per-minute guard', async () => {
    // fakeDb reports 99 recent chat messages.
    const model = fakeModel(answer([good]));
    expect((await smartInsights({ ...fakeDb(), ...model, env }, 'u1', pack())).status).toBe('ready');
  });

  it('answers "none" when the model fails, and stores an empty run when nothing passes the checks', async () => {
    const failing = fakeModel(new Error('boom'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await smartInsights({ ...fakeDb(), ...failing, env }, 'u1', pack())).toMatchObject({ status: 'none', reason: 'model_failed' });
    quiet.mockRestore();

    const { db, runs } = fakeDb();
    const wrong = fakeModel(answer([{ ...good, body: 'Up 30% this month.' }]));
    const result = await smartInsights({ db, ...wrong, env }, 'u1', pack());
    expect(result).toMatchObject({ status: 'ready', insights: [] });
    expect(runs).toHaveLength(1);
    await smartInsights({ db, ...wrong, env }, 'u1', pack());
    expect(wrong.calls).toHaveLength(1);
  });

  it('counts a call that timed out at the most it can have cost, and never serves it', async () => {
    jest.useFakeTimers();
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { db, runs } = fakeDb();
      const now = at('2026-12-22T10:00:00Z');
      const hanging = {
        complete: (input: { signal: AbortSignal }) =>
          new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(new Error('aborted')))),
      } as unknown as BedrockClient;
      const pending = smartInsights({ db, bedrock: () => hanging, env, now }, 'u1', pack());
      await jest.advanceTimersByTimeAsync(INSIGHTS_TIMEOUT_MS);
      expect(await pending).toMatchObject({ status: 'none', reason: 'model_failed' });
      expect(runs).toHaveLength(1);
      expect(runs[0]!.cost).toBeGreaterThanOrEqual(costUsd(DEFAULT_CHAT_MODEL_ID, 0, ROLE_DEFAULTS.insights.maxTokens));

      const model = fakeModel(answer([good]));
      expect((await smartInsights({ db, ...model, env, now }, 'u1', pack())).status).toBe('ready');
      expect(model.calls).toHaveLength(1);
    } finally {
      quiet.mockRestore();
      jest.useRealTimers();
    }
  });

  it('uses INSIGHTS_MODEL_ID when it is set', async () => {
    const model = fakeModel(answer([good]));
    await smartInsights({ ...fakeDb(), ...model, env: { ...env, INSIGHTS_MODEL_ID: 'some.other-model' } }, 'u1', pack());
    expect(model.calls[0]!.modelId).toBe('some.other-model');
  });
});

describe('POST /insights/smart', () => {
  const PATH = '/insights/smart';
  const model = fakeModel(answer([good]));

  it('401 without the authorizer user, 400 for a bad body, and never touches the DB for either', async () => {
    expect((await handleSmartInsights(httpEvent({ method: 'POST', path: PATH, body }), { db: noDb, ...model })).statusCode).toBe(401);
    for (const bad of [{}, { ...body, page: 'NOT A PAGE' }, { ...body, items: null }]) {
      const res = await handleSmartInsights(httpEvent({ method: 'POST', path: PATH, userId: 'u', body: bad }), { db: noDb, ...model });
      expect(res.statusCode).toBe(400);
    }
    const raw = await handleSmartInsights(httpEvent({ method: 'POST', path: PATH, userId: 'u', rawBody: '{nope' }), { db: noDb, ...model });
    expect(raw.statusCode).toBe(400);
    const huge = await handleSmartInsights(httpEvent({ method: 'POST', path: PATH, userId: 'u', rawBody: JSON.stringify({ ...body, pad: 'x'.repeat(70_000) }) }), { db: noDb, ...model });
    expect(huge.statusCode).toBe(400);
  });

  it('200 with the insights, and a fixed message on a server error', async () => {
    const ok = await handleSmartInsights(httpEvent({ method: 'POST', path: PATH, userId: 'u', body }), { db: fakeDb().db, ...model, env: {} as NodeJS.ProcessEnv });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ status: 'ready', insights: [{ itemId: 'category_high:dining:2026-12' }] });

    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = await handleSmartInsights(httpEvent({ method: 'POST', path: PATH, userId: 'u', body }), { db: noDb, ...model });
    quiet.mockRestore();
    expect(broken.statusCode).toBe(500);
    expect(broken.body).not.toContain('DB must not be called');
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('ai_insight_runs (DB)', () => {
  let client: Client;
  const db = () => client as unknown as ToolDb;
  const env = {} as NodeJS.ProcessEnv;

  beforeAll(async () => {
    client = await openSpendingDb();
  });
  beforeEach(async () => {
    await client.query(`DELETE FROM ai_insight_runs WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
  });
  afterAll(async () => {
    await client.query(`DELETE FROM ai_insight_runs WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await closeSpendingDb();
  });

  it('stores a run per user and page and serves it back', async () => {
    const model = fakeModel(answer([good]));
    const now = new Date();
    const first = await smartInsights({ db: db(), ...model, env, now }, SPEND_USER.A, pack());
    expect(first.status).toBe('ready');
    const again = await smartInsights({ db: db(), ...model, env, now }, SPEND_USER.A, pack());
    expect(again.insights).toEqual(first.insights);
    expect(model.calls).toHaveLength(1);
    await smartInsights({ db: db(), ...model, env, now }, SPEND_USER.B, pack());
    expect(model.calls).toHaveLength(2);
    const rows = await client.query(`SELECT user_id, cost_usd::float8 AS cost FROM ai_insight_runs WHERE user_id = ANY($1::text[]) ORDER BY id`, [[SPEND_USER.A, SPEND_USER.B]]);
    expect(rows.rows).toEqual([
      { user_id: SPEND_USER.A, cost: costUsd(DEFAULT_CHAT_MODEL_ID, 2000, 400) },
      { user_id: SPEND_USER.B, cost: costUsd(DEFAULT_CHAT_MODEL_ID, 2000, 400) },
    ]);
  });

  it('counts insight cost in the shared AI budget, per user', async () => {
    const now = new Date();
    expect(await checkUsageCaps(db(), SPEND_USER.A, now)).toEqual({ ok: true });
    await client.query(
      `INSERT INTO ai_insight_runs (user_id, page, facts_hash, result, model_id, cost_usd, created_at)
       VALUES ($1, 'spending', 'h', '{"insights":[]}'::jsonb, 'm', $2, $3)`,
      [SPEND_USER.A, USER_DAILY_CAP_USD, now.toISOString()],
    );
    expect(await checkUsageCaps(db(), SPEND_USER.A, now)).toMatchObject({ ok: false, code: 'USAGE_LIMIT' });
    expect(await checkUsageCaps(db(), SPEND_USER.B, now)).toEqual({ ok: true });
    const model = fakeModel(answer([good]));
    expect(await smartInsights({ db: db(), ...model, env, now }, SPEND_USER.A, { ...pack(), page: 'overview' })).toMatchObject({ status: 'none', reason: 'budget' });
    expect(model.calls).toHaveLength(0);
  });
});
