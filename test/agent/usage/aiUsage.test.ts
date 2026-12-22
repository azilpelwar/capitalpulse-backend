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
    delete process.env.AI_CAP_STATEMENT_PDF_DAILY_USD;
    delete process.env.AI_CAP_STATEMENT_PDF_MONTHLY_USD;
  });

  it('gives a feature nobody configured the default limits', () => {
    expect(featureCaps('some_new_feature').dailyUsd).toBe(DEFAULT_FEATURE_DAILY_CAP_USD);
  });

  it('reads per-feature limits from the environment', () => {
    process.env.AI_CAP_STATEMENT_PDF_DAILY_USD = '2';
    process.env.AI_CAP_STATEMENT_PDF_MONTHLY_USD = 'junk';
    expect(featureCaps('statement-pdf').dailyUsd).toBe(2);
    expect(featureCaps('statement-pdf').monthlyUsd).toBe(15);
  });

  it('lets the call through under the limits, scoped to the user and feature', async () => {
    const db = dbWith(1, 2);
    expect(await checkFeatureCap(db, 'u1', 'statement-pdf', now)).toEqual({ ok: true });
    expect(db.calls[0].values?.slice(0, 2)).toEqual(['u1', 'statement-pdf']);
  });

  it('stops at the daily limit until UTC midnight', async () => {
    expect(await checkFeatureCap(dbWith(5, 5), 'u1', 'statement-pdf', now)).toEqual({
      ok: false,
      code: 'USAGE_LIMIT',
      period: 'day',
      resetAt: '2026-12-23T00:00:00.000Z',
    });
  });

  it('stops at the monthly limit until the 1st', async () => {
    const decision = await checkFeatureCap(dbWith(0, 15), 'u1', 'statement-pdf', now);
    expect(decision).toMatchObject({ ok: false, period: 'month', resetAt: '2027-01-01T00:00:00.000Z' });
  });

  it('lets the call through and skips the record before migration 031', async () => {
    const db = {
      query: async () => {
        throw Object.assign(new Error('relation "ai_usage" does not exist'), { code: '42P01' });
      },
    };
    expect(await checkFeatureCap(db, 'u1', 'statement-pdf', now)).toEqual({ ok: true });
    await expect(
      recordAiUsage(db, { userId: 'u1', feature: 'statement-pdf', modelId: DEFAULT_CHAT_MODEL_ID, inputTokens: 1000 }),
    ).resolves.toBe(0.003);
  });

  it('records tokens and the priced cost', async () => {
    const db = dbWith(0, 0);
    const cost = await recordAiUsage(db, {
      userId: 'u1',
      feature: 'statement-pdf',
      modelId: DEFAULT_CHAT_MODEL_ID,
      inputTokens: 10_000,
      outputTokens: 16_000,
    });
    expect(cost).toBe(0.27);
    expect(db.calls[0].values).toEqual(['u1', 'statement-pdf', DEFAULT_CHAT_MODEL_ID, 10_000, 16_000, 0.27]);
  });

  it('refuses a label that is not a plain feature name', async () => {
    await expect(checkFeatureCap(dbWith(0, 0), 'u1', 'Bad Label!', now)).rejects.toThrow();
  });
});
