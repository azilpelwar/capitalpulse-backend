import { DEFAULT_CHAT_MODEL_ID } from '../../../src/agent/loop/cost';
import {
  checkFeatureCap,
  DEFAULT_FEATURE_DAILY_CAP_USD,
  featureCaps,
  recordAiUsage,
} from '../../../src/agent/usage/aiUsage';

const now = new Date('2026-12-22T15:00:00.000Z');

function dbWith(day: number, month: number) {
  const calls: { text: string; values: unknown[] }[] = [];
  return {
    calls,
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return { rows: [{ day: String(day), month: String(month) }] };
    },
  };
}

describe('AI usage outside chat', () => {
  afterEach(() => {
    delete process.env.AI_CAP_STATEMENTS_DAILY_USD;
    delete process.env.AI_CAP_STATEMENTS_MONTHLY_USD;
  });

  it('gives a feature nobody configured the default limits', () => {
    expect(featureCaps('some_new_feature').dailyUsd).toBe(DEFAULT_FEATURE_DAILY_CAP_USD);
  });

  it('reads per-feature limits from the environment', () => {
    process.env.AI_CAP_STATEMENTS_DAILY_USD = '2';
    process.env.AI_CAP_STATEMENTS_MONTHLY_USD = 'junk';
    expect(featureCaps('statements').dailyUsd).toBe(2);
    expect(featureCaps('statements').monthlyUsd).toBe(15);
  });

  it('lets the call through under the limits, scoped to the user and feature', async () => {
    const db = dbWith(1, 2);
    expect(await checkFeatureCap(db, 'u1', 'statements', now)).toEqual({ ok: true });
    expect(db.calls[0].values?.slice(0, 2)).toEqual(['u1', 'statements']);
  });

  it('stops at the daily limit until UTC midnight', async () => {
    expect(await checkFeatureCap(dbWith(5, 5), 'u1', 'statements', now)).toEqual({
      ok: false,
      code: 'USAGE_LIMIT',
      period: 'day',
      resetAt: '2026-12-23T00:00:00.000Z',
    });
  });

  it('stops at the monthly limit until the 1st', async () => {
    const decision = await checkFeatureCap(dbWith(0, 15), 'u1', 'statements', now);
    expect(decision).toMatchObject({ ok: false, period: 'month', resetAt: '2027-01-01T00:00:00.000Z' });
  });

  it('lets the call through and skips the record before migration 031', async () => {
    const db = {
      query: async () => {
        throw Object.assign(new Error('relation "ai_usage" does not exist'), { code: '42P01' });
      },
    };
    expect(await checkFeatureCap(db, 'u1', 'statements', now)).toEqual({ ok: true });
    await expect(
      recordAiUsage(db, { userId: 'u1', feature: 'statements', modelId: DEFAULT_CHAT_MODEL_ID, inputTokens: 1000 }),
    ).resolves.toBe(0.002);
  });

  it('records tokens and the priced cost', async () => {
    const db = dbWith(0, 0);
    const cost = await recordAiUsage(db, {
      userId: 'u1',
      feature: 'statements',
      modelId: DEFAULT_CHAT_MODEL_ID,
      inputTokens: 10_000,
      outputTokens: 16_000,
    });
    expect(cost).toBe(0.18);
    expect(db.calls[0].values).toEqual(['u1', 'statements', DEFAULT_CHAT_MODEL_ID, 10_000, 16_000, 0.18]);
  });

  it('refuses a label that is not a plain feature name', async () => {
    await expect(checkFeatureCap(dbWith(0, 0), 'u1', 'Bad Label!', now)).rejects.toThrow();
  });
});

describe('statement reading limit', () => {
  // Imported lazily so the handler module's AWS clients are not built for the tests above.
  const load = () => import('../../../src/agent/handlers/spendingStatements');

  it('lets a file be read under the limit and makes it wait at the limit', async () => {
    const { statementReadGate } = await load();
    const clock = () => now;
    expect(await statementReadGate(dbWith(1, 1) as never, clock)('u1')).toEqual({ ok: true });
    expect(await statementReadGate(dbWith(5, 5) as never, clock)('u1')).toEqual({
      ok: false,
      resetAt: '2026-12-23T00:00:00.000Z',
    });
  });

  it('records a statement read against its owner under the statements feature', async () => {
    const { statementUsageSink } = await load();
    const db = dbWith(0, 0);
    await statementUsageSink(db as never, 'u1')({ modelId: DEFAULT_CHAT_MODEL_ID, inputTokens: 2000, outputTokens: 1000 });
    expect(db.calls[0].text).toContain('INSERT INTO ai_usage');
    expect(db.calls[0].values.slice(0, 2)).toEqual(['u1', 'statements']);
    expect(db.calls[0].values[5]).toBe(0.014);
  });
});
