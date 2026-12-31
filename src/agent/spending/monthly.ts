/**
 * Month-by-month spending per category (GET /spending/monthly).
 * `buildSpendingMonthly` is pure.
 *
 * Same counting rules as periods.ts: only purchases and refunds that are not
 * duplicates count, in the primary currency (others converted, fxRows.ts), calendar dates in the caller's
 * time zone. The newest month is the current, unfinished one.
 *
 * `monthlyAverage` is the mean over finished months the user's history
 * reaches: the current month is left out, and so is every month before the
 * first full month of data. With no finished month it is null.
 */
import { addMonths } from './periods.js';
import type { SpendingDb } from './db.js';
import { fromCents, loadSpendData, toCategoryKey, toCents, type AccountFilter, type CustomCategoryRef, type SpendData } from './rows.js';
import { DEFAULT_TIMEZONE, isValidTimeZone, localDate, primaryCurrency } from './summary.js';

export const DEFAULT_MONTHS = 12;
export const MIN_MONTHS = 2;
export const MAX_MONTHS = 24;

export interface SpendingMonthly {
  currency: string;
  generatedAt: string;
  timezone: string;
  /** 'YYYY-MM', oldest first. The last entry is the current month. */
  months: string[];
  /** How many of `months` are finished and inside the user's history. */
  averagedMonths: number;
  /** All spend per month; same order as `months`. */
  totals: number[];
  /** Money in per month (never taken off `totals`); same order as `months`. */
  income: number[];
  monthlyAverage: number | null;
  /** Largest average first (then largest current month). */
  categories: {
    category: string;
    totals: number[];
    counts: number[];
    monthlyAverage: number | null;
  }[];
  customCategories: CustomCategoryRef[];
}

/** Parse the `months` query value. */
export function resolveMonths(raw: string | null | undefined): { ok: true; value: number } | { ok: false; message: string } {
  if (raw == null || raw === '') return { ok: true, value: DEFAULT_MONTHS };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_MONTHS || n > MAX_MONTHS) {
    return { ok: false, message: `months must be a whole number from ${MIN_MONTHS} to ${MAX_MONTHS}` };
  }
  return { ok: true, value: n };
}

/** First day of the oldest month a request for `months` months covers. */
export function monthlyStart(today: string, months: number): string {
  return addMonths(`${today.slice(0, 7)}-01`, -(months - 1));
}

/** Pure builder. `data.rows` must cover `monthlyStart(today, months)`..`today`. */
export function buildSpendingMonthly(
  data: SpendData,
  months: number,
  today: string,
  now: Date,
  tz: string,
): SpendingMonthly {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
  const accountById = new Map(data.accounts.map((a) => [a.id, a]));
  const customKeys = new Set(data.customCategories.map((c) => c.key));
  const start = monthlyStart(today, months);

  const monthKeys: string[] = [];
  for (let i = 0; i < months; i += 1) monthKeys.push(addMonths(start, i).slice(0, 7));
  const indexOf = new Map(monthKeys.map((m, i) => [m, i]));

  // Finished months that start on or after the first day of data. A month the
  // history only partly reaches would pull the average down, so it is left out.
  const averaged: number[] = [];
  for (let i = 0; i < months - 1; i += 1) {
    const first = `${monthKeys[i]}-01`;
    if (data.earliestDate !== null && data.earliestDate <= first) averaged.push(i);
  }

  const totalCents = new Array<number>(months).fill(0);
  const incomeCents = new Array<number>(months).fill(0);
  const byCategory = new Map<string, { cents: number[]; counts: number[] }>();
  for (const r of data.rows) {
    if (r.isDuplicate || (r.kind !== 'purchase' && r.kind !== 'refund' && r.kind !== 'income')) continue;
    if ((r.currency ?? accountById.get(r.accountId)?.currency ?? '').toUpperCase() !== currency) continue;
    const i = indexOf.get(r.date.slice(0, 7));
    if (i === undefined || r.date > today) continue;
    const cents = toCents(r.amount);
    if (r.kind === 'income') {
      incomeCents[i] = (incomeCents[i] ?? 0) + Math.abs(cents);
      continue;
    }
    totalCents[i] = (totalCents[i] ?? 0) + cents;
    const key = toCategoryKey(r.category, customKeys);
    let agg = byCategory.get(key);
    if (!agg) {
      agg = { cents: new Array<number>(months).fill(0), counts: new Array<number>(months).fill(0) };
      byCategory.set(key, agg);
    }
    agg.cents[i] = (agg.cents[i] ?? 0) + cents;
    agg.counts[i] = (agg.counts[i] ?? 0) + 1;
  }

  const average = (cents: readonly number[]): number | null => {
    if (averaged.length === 0) return null;
    let sum = 0;
    for (const i of averaged) sum += cents[i] ?? 0;
    return fromCents(sum / averaged.length);
  };

  const last = months - 1;
  const categories = [...byCategory.entries()]
    .map(([category, a]) => ({
      category,
      totals: a.cents.map(fromCents),
      counts: a.counts,
      monthlyAverage: average(a.cents),
    }))
    .sort(
      (a, b) =>
        (b.monthlyAverage ?? 0) - (a.monthlyAverage ?? 0) ||
        (b.totals[last] ?? 0) - (a.totals[last] ?? 0) ||
        a.category.localeCompare(b.category),
    );

  return {
    currency,
    generatedAt: now.toISOString(),
    timezone,
    months: monthKeys,
    averagedMonths: averaged.length,
    totals: totalCents.map(fromCents),
    income: incomeCents.map(fromCents),
    monthlyAverage: average(totalCents),
    categories,
    customCategories: [...data.customCategories],
  };
}

export type LoadMonthlyResult = { ok: true; value: SpendingMonthly } | { ok: false; message: string };

export async function loadSpendingMonthly(
  db: SpendingDb,
  userId: string,
  request: { months?: string | null | undefined },
  now: Date,
  tz: string,
  exclude?: AccountFilter,
): Promise<LoadMonthlyResult> {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const months = resolveMonths(request.months);
  if (!months.ok) return months;
  const today = localDate(now, timezone);
  const data = await loadSpendData(db, userId, monthlyStart(today, months.value), today, { exclude });
  return { ok: true, value: buildSpendingMonthly(data, months.value, today, now, timezone) };
}
