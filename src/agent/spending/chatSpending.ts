/**
 * Spending for the chat (the get_spending and get_spending_trend tools and
 * the spending charts). It reuses the loaders behind the Spending page, so
 * the chat and the page always agree: same counting rules, same periods,
 * same comparison ranges, same categories.
 *
 * The only thing added here is a filter: one category and/or part of a
 * merchant name. The filter is applied to the loaded rows before the page's
 * own builders run, so every total, comparison and list they produce is for
 * the filtered rows.
 */
import { aiHiddenSources } from '../aiSources.js';
import { findCategory, type CategoryOption } from './categoryLookup.js';
import type { SpendingDb } from './db.js';
import { merchantGroup } from './merchantGroup.js';
import { buildSpendingMonthly, monthlyStart, type SpendingMonthly } from './monthly.js';
import { buildSpendingPeriod, resolvePeriod, type PeriodRequest, type SpendingPeriod } from './periods.js';
import { loadSpendData, toCategoryKey, type CustomCategoryRef, type SpendData } from './rows.js';
import { DEFAULT_TIMEZONE, isValidTimeZone, localDate } from './summary.js';

export type SpendFilterInput = {
  /** A category key or name, as the user or the model wrote it. */
  category?: string | undefined;
  /** Part of a merchant name. */
  merchant?: string | undefined;
};

export type ResolvedSpendFilter = {
  category: CategoryOption | null;
  merchant: string | null;
};

export type ChatSpendingError = {
  ok: false;
  code: 'INVALID_INPUT' | 'UNKNOWN_CATEGORY';
  message: string;
  /** The categories that exist, when the category was not found. */
  options?: CategoryOption[];
};

function resolveFilter(
  input: SpendFilterInput,
  custom: readonly CustomCategoryRef[],
): { ok: true; value: ResolvedSpendFilter } | ChatSpendingError {
  let category: CategoryOption | null = null;
  if (input.category !== undefined && input.category.trim() !== '') {
    const found = findCategory(input.category, custom);
    if (!found.ok) {
      return {
        ok: false,
        code: 'UNKNOWN_CATEGORY',
        message: 'No category matches that name. Pick one of the options, or ask the user which they mean.',
        options: found.options,
      };
    }
    category = { key: found.key, label: found.label };
  }
  const merchant = input.merchant?.trim() ? input.merchant.trim().slice(0, 100) : null;
  return { ok: true, value: { category, merchant } };
}

/**
 * Keep only the rows the filter describes. With no filter the data is
 * returned as is. A filtered result has no money-in rows: they have no
 * category, so they are not part of a category or merchant question.
 */
export function filterSpendData(data: SpendData, filter: ResolvedSpendFilter): SpendData {
  if (!filter.category && !filter.merchant) return data;
  const customKeys = new Set(data.customCategories.map((c) => c.key));
  const needle = filter.merchant?.toLowerCase() ?? null;
  const rows = data.rows.filter((r) => {
    if (r.kind !== 'purchase' && r.kind !== 'refund') return false;
    if (filter.category && toCategoryKey(r.category, customKeys) !== filter.category.key) return false;
    if (needle !== null) {
      const name = r.merchant.toLowerCase();
      if (!name.includes(needle) && !merchantGroup(r.merchant).display.toLowerCase().includes(needle)) return false;
    }
    return true;
  });
  return { ...data, rows };
}

/**
 * Drop the rows of sources no model may see (`AI_HIDDEN_SOURCES`, see
 * aiSources.ts). A row from another source that was marked a duplicate of a
 * hidden row stays a duplicate, so it is not counted either.
 */
export function hideAiSources(data: SpendData, hidden: readonly string[] = aiHiddenSources()): SpendData {
  if (hidden.length === 0) return data;
  return { ...data, rows: data.rows.filter((r) => !hidden.includes(r.source)) };
}

export type ChatSpendingPeriod = {
  ok: true;
  filter: ResolvedSpendFilter;
  period: SpendingPeriod;
};

/** A period (with its comparison) for the filtered rows. */
export async function loadChatSpendingPeriod(
  db: SpendingDb,
  userId: string,
  request: PeriodRequest,
  filterInput: SpendFilterInput,
  now: Date,
  tz: string | undefined,
): Promise<ChatSpendingPeriod | ChatSpendingError> {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const resolved = resolvePeriod(request, localDate(now, timezone));
  if (!resolved.ok) return { ok: false, code: 'INVALID_INPUT', message: resolved.message };
  const { period, previous } = resolved.value;
  const data = hideAiSources(await loadSpendData(db, userId, previous ? previous.from : period.from, period.to));
  const filter = resolveFilter(filterInput, data.customCategories);
  if (!filter.ok) return filter;
  return {
    ok: true,
    filter: filter.value,
    period: buildSpendingPeriod(filterSpendData(data, filter.value), resolved.value, now, timezone),
  };
}

export type ChatSpendingMonthly = {
  ok: true;
  filter: ResolvedSpendFilter;
  monthly: SpendingMonthly;
};

/** Month-by-month totals for the filtered rows. `months` is already validated. */
export async function loadChatSpendingMonthly(
  db: SpendingDb,
  userId: string,
  months: number,
  filterInput: SpendFilterInput,
  now: Date,
  tz: string | undefined,
): Promise<ChatSpendingMonthly | ChatSpendingError> {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const today = localDate(now, timezone);
  const data = hideAiSources(await loadSpendData(db, userId, monthlyStart(today, months), today));
  const filter = resolveFilter(filterInput, data.customCategories);
  if (!filter.ok) return filter;
  return {
    ok: true,
    filter: filter.value,
    monthly: buildSpendingMonthly(filterSpendData(data, filter.value), months, today, now, timezone),
  };
}
