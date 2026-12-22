/**
 * Usage caps (page 2). Checked before streaming from messages.cost_usd, plus
 * the cost of AI-written insights (ai_insight_runs.cost_usd, migration 032):
 * Ask AI and insights share one budget.
 * Daily reset is UTC midnight. Monthly reset is the 1st 00:00 UTC.
 */
import type { ToolDb } from '../tools/registry.js';
import {
  GLOBAL_DAILY_CAP_USD,
  USER_DAILY_CAP_USD,
  userMessagesPerMinute,
  USER_MONTHLY_CAP_USD,
} from './cost.js';

export type CapDecision =
  | { ok: true }
  | { ok: false; status: 429; code: 'USAGE_LIMIT'; resetAt: string }
  | { ok: false; status: 503; code: 'CHAT_DISABLED' };

function utcDayStart(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

function utcMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function nextUtcMidnight(now: Date): string {
  const start = utcDayStart(now);
  return new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString();
}

export function nextUtcMonth(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  ).toISOString();
}

function reached(sum: number, cap: number): boolean {
  return Math.round(sum * 1_000_000) >= Math.round(cap * 1_000_000);
}

type UsageRow = {
  user_day: string | number | null;
  user_month: string | number | null;
  global_day: string | number | null;
  user_recent: string | number | null;
};

function num(value: string | number | null): number {
  if (value == null) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

type InsightSpend = { userDay: number; userMonth: number; globalDay: number };

/**
 * What AI-written insights cost so far. Zero when migration 032 is not applied
 * (Postgres 42P01), so chat keeps working on a database without the table.
 */
async function insightSpend(
  db: ToolDb,
  userId: string,
  dayStart: Date,
  monthStart: Date,
): Promise<InsightSpend> {
  try {
    const result = await db.query(
      `SELECT
         COALESCE(SUM(cost_usd) FILTER (WHERE user_id = $1 AND created_at >= $2), 0) AS user_day,
         COALESCE(SUM(cost_usd) FILTER (WHERE user_id = $1), 0) AS user_month,
         COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $2), 0) AS global_day
       FROM ai_insight_runs
       WHERE created_at >= $3`,
      [userId, dayStart.toISOString(), monthStart.toISOString()],
    );
    const row = result.rows[0] as Partial<UsageRow> | undefined;
    return {
      userDay: num(row?.user_day ?? null),
      userMonth: num(row?.user_month ?? null),
      globalDay: num(row?.global_day ?? null),
    };
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '42P01') {
      return { userDay: 0, userMonth: 0, globalDay: 0 };
    }
    throw error;
  }
}

export async function checkUsageCaps(
  db: ToolDb,
  userId: string,
  now: Date,
  /** `countMessageBurst: false` skips the chat messages-per-minute guard (callers that are not a chat turn). */
  options: { countMessageBurst?: boolean } = {},
): Promise<CapDecision> {
  const dayStart = utcDayStart(now);
  const monthStart = utcMonthStart(now);
  const minuteAgo = new Date(now.getTime() - 60_000);
  // Spend is recorded after a turn, so the cost caps alone let a burst of
  // parallel messages through. The per-minute count of user messages closes that.
  // LEAST(...) keeps the scan inside this month even when the minute spans the 1st.
  const result = await db.query(
    `SELECT
       COALESCE(SUM(cost_usd) FILTER (WHERE user_id = $1 AND created_at >= $2), 0) AS user_day,
       COALESCE(SUM(cost_usd) FILTER (WHERE user_id = $1 AND created_at >= $3), 0) AS user_month,
       COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $2), 0) AS global_day,
       COUNT(*) FILTER (WHERE user_id = $1 AND role = 'user' AND created_at >= $4) AS user_recent
     FROM messages
     WHERE created_at >= LEAST($3::timestamptz, $4::timestamptz)`,
    [userId, dayStart.toISOString(), monthStart.toISOString(), minuteAgo.toISOString()],
  );
  const row = result.rows[0] as UsageRow | undefined;
  const insights = await insightSpend(db, userId, dayStart, monthStart);
  const userDay = num(row?.user_day ?? null) + insights.userDay;
  const userMonth = num(row?.user_month ?? null) + insights.userMonth;
  const globalDay = num(row?.global_day ?? null) + insights.globalDay;
  const userRecent = options.countMessageBurst === false ? 0 : num(row?.user_recent ?? null);

  if (reached(globalDay, GLOBAL_DAILY_CAP_USD)) {
    return { ok: false, status: 503, code: 'CHAT_DISABLED' };
  }
  if (userRecent >= userMessagesPerMinute()) {
    return {
      ok: false,
      status: 429,
      code: 'USAGE_LIMIT',
      resetAt: new Date(now.getTime() + 60_000).toISOString(),
    };
  }
  if (reached(userDay, USER_DAILY_CAP_USD)) {
    return {
      ok: false,
      status: 429,
      code: 'USAGE_LIMIT',
      resetAt: nextUtcMidnight(now),
    };
  }
  if (reached(userMonth, USER_MONTHLY_CAP_USD)) {
    return {
      ok: false,
      status: 429,
      code: 'USAGE_LIMIT',
      resetAt: nextUtcMonth(now),
    };
  }
  return { ok: true };
}
