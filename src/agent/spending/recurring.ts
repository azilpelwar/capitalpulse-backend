/**
 * Recurring charges and spending insight flags (GET /spending/recurring).
 *
 * Everything here is rule-based arithmetic over the user's own transactions.
 * No model is called and no merchant, bank or service is named in code: a
 * series is "the same normalized merchant, charged on a regular cadence, for a
 * similar amount". The endpoint returns structured facts; the client writes
 * the sentences (and can mask amounts).
 *
 * `detectRecurring` and `buildInsights` are pure.
 *
 * Ids are derived from the facts so they do not change between calls:
 *   series  rec_<sha256(idKey|currency|cadence|ordinal)[0..16]>
 *   flag    <kind>:<series id or scope>:<date or month of the fact>
 * `ordinal` is 0 unless one merchant has several series on the same cadence;
 * those are numbered by first charge date.
 *
 * Charges are grouped by the read-time merchant group (merchantGroup.ts), so
 * one merchant written several ways is one series. `idKey` is NOT that group
 * key: it is the older per-description key (`legacyMerchantKey`) most of the
 * series' charges carry, so an id stored before grouping was widened (a
 * dismissal, a "not a subscription" mark, a cancel plan) still names the same
 * series. The ids the other spellings would have had are kept as aliases and
 * are honoured for stored marks and plans.
 */
import { createHash } from 'node:crypto';
import type { SpendingDb } from './db.js';
import { legacyMerchantKey, merchantGroup } from './merchantGroup.js';
import { addMonths, daysBetween, merchantGroupKey } from './periods.js';
import {
  fromCents,
  loadSpendData,
  type AccountFilter,
  toCategoryKey,
  toCents,
  type CustomCategoryRef,
  type SpendData,
  type SpendRow,
} from './rows.js';
import {
  addDays,
  cardLabel,
  DEFAULT_TIMEZONE,
  isValidTimeZone,
  localDate,
  primaryCurrency,
  type SummaryAccount,
} from './summary.js';

export const CADENCES = ['weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'] as const;
export type Cadence = (typeof CADENCES)[number];

type CadenceSpec = {
  cadence: Cadence;
  /** Accepted gap between two charges, in days (drift tolerant). */
  min: number;
  max: number;
  nominal: number;
  perYear: number;
  minCharges: number;
  /** Days after the expected date before the series counts as lapsed. */
  grace: number;
};

const SPECS: readonly CadenceSpec[] = [
  { cadence: 'weekly', min: 5, max: 9, nominal: 7, perYear: 52, minCharges: 4, grace: 5 },
  { cadence: 'biweekly', min: 12, max: 16, nominal: 14, perYear: 26, minCharges: 4, grace: 6 },
  { cadence: 'monthly', min: 26, max: 35, nominal: 30, perYear: 12, minCharges: 3, grace: 8 },
  { cadence: 'quarterly', min: 80, max: 102, nominal: 91, perYear: 4, minCharges: 3, grace: 14 },
  { cadence: 'yearly', min: 350, max: 380, nominal: 365, perYear: 1, minCharges: 2, grace: 21 },
];

/** Two charges alone make a series only this close to the cadence's length. */
const PAIR_DRIFT_DAYS = 10;
/** A monthly bill that moves must still come within this of 30 days. */
const VARIABLE_GAP_DRIFT_DAYS = 4;
/** A bill that moves stays within this band around its median. */
const VARIABLE_MIN_RATIO = 0.4;
const VARIABLE_MAX_RATIO = 2.5;

/** A run of this many charges is a pattern even when its amounts swing. */
const LONG_RUN = 6;
/** A monthly payment somebody makes by hand lands within this many days of its usual day. */
const HAND_PAID_DRIFT_DAYS = 9;
/** A monthly bill with changing amounts lands within this many days of it. */
const BILL_DRIFT_DAYS = 5;

function specOf(cadence: Cadence): CadenceSpec {
  return SPECS.find((s) => s.cadence === cadence) as CadenceSpec;
}

/** How far back charges are read (two yearly renewals plus drift). */
export const RECURRING_LOOKBACK_DAYS = 760;
export const UPCOMING_DAYS = 14;
const RECENT_CHARGES = 6;
const DUPLICATE_WINDOW_DAYS = 3;
const DUPLICATE_LOOKBACK_DAYS = 35;
const CATEGORY_WINDOW_DAYS = 30;
const CATEGORY_HIGH_RATIO = 1.4;
const BILL_ABOVE_RATIO = 1.25;

export const FLAG_KINDS = [
  'price_increase',
  'bill_above_usual',
  'duplicate_charge',
  'renewal_due',
  'fx_fee',
  'category_high',
  'new_recurring',
  'charged_after_cancel_plan',
] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];

export type Charge = {
  id: string;
  date: string;
  amount: number;
  accountId: string;
  pending: boolean;
  category: string;
  merchant: string;
  /** Key of this description before grouping was widened (series ids are built on it). */
  legacyKey?: string;
};

export type RecurringSeries = {
  id: string;
  merchantKey: string;
  merchant: string;
  category: string;
  currency: string;
  cadence: Cadence;
  /** fixed = the same price each time (a price change keeps it fixed); variable = a bill that moves. */
  amountType: 'fixed' | 'variable';
  typicalAmount: number;
  monthlyEquivalent: number;
  yearlyCost: number;
  firstChargeDate: string;
  chargeCount: number;
  lastCharge: { id: string; date: string; amount: number };
  expectedNextDate: string;
  /** lapsed = the expected charge did not arrive (only returned with a cancel plan). */
  status: 'active' | 'lapsed';
  cardLabel: string;
  /** Newest first, at most 6. */
  recentCharges: { id: string; date: string; amount: number; pending: boolean }[];
  plannedCancel: { plannedAt: string } | null;
};

export type UpcomingCharge = {
  seriesId: string;
  merchant: string;
  category: string;
  cadence: Cadence;
  expectedDate: string;
  daysUntil: number;
  amount: number;
  currency: string;
  plannedCancel: boolean;
};

export type FlagFacts =
  | { kind: 'price_increase'; oldAmount: number; newAmount: number; since: string; increase: number; increasePercent: number; yearlyImpact: number; cadence: Cadence }
  | { kind: 'bill_above_usual'; amount: number; usualAmount: number; date: string; percentAbove: number; cadence: Cadence }
  | { kind: 'duplicate_charge'; amount: number; dates: string[]; transactionIds: string[]; cardLabel: string }
  | { kind: 'renewal_due'; expectedDate: string; daysUntil: number; amount: number; cadence: Cadence }
  | { kind: 'fx_fee'; month: string; total: number; count: number; transactionIds: string[] }
  | { kind: 'category_high'; category: string; amount: number; averageAmount: number; percentAbove: number; windowDays: number; from: string; to: string }
  | { kind: 'new_recurring'; firstChargeDate: string; amount: number; cadence: Cadence; yearlyCost: number }
  | { kind: 'charged_after_cancel_plan'; plannedAt: string; lastChargeDate: string; lastChargeAmount: number; chargesSincePlan: number; totalSincePlan: number; yearlyCost: number | null };

export type InsightFlag = {
  /** Stable for the same underlying fact; the app stores dismissals by it. */
  id: string;
  kind: FlagKind;
  /** The date the fact is about (used for ordering, newest first). */
  date: string;
  currency: string;
  seriesId: string | null;
  merchantKey: string | null;
  merchant: string | null;
  category: string | null;
  facts: FlagFacts;
  dismissed: boolean;
};

export type SavingsSummary = {
  currency: string;
  /** Yearly cost of the flagged recurring items (each series counted once). */
  yearly: number;
  /** One-off amounts flagged (possible duplicates, a bill above usual, fees). */
  oneOff: number;
  /** Yearly cost of active series the user plans to cancel. */
  plannedCancelYearly: number;
  flaggedSeries: number;
  otherCurrencies: { currency: string; yearly: number; oneOff: number; plannedCancelYearly: number }[];
};

export type CancelPlan = {
  seriesId: string;
  merchantKey: string;
  currency: string;
  cadence: string;
  amount: number;
  plannedAt: string;
};

export interface RecurringResponse {
  currency: string;
  generatedAt: string;
  timezone: string;
  /** Charges are read from this date on. */
  since: string;
  recurring: RecurringSeries[];
  upcoming: UpcomingCharge[];
  flags: InsightFlag[];
  savings: SavingsSummary;
  /**
   * Series the user marked "not a subscription" (`not_subscription:<series id>`
   * in the dismissed insight preferences). They are left out of `recurring`,
   * `upcoming`, `flags` and `savings`; listed here so the app can offer
   * "Show again".
   */
  hidden: RecurringSeries[];
  /** Rule kinds the user muted; their flags are left out unless include=all. */
  muted: string[];
  customCategories: CustomCategoryRef[];
}

function hash(value: string, length = 16): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

export function seriesId(merchantKey: string, currency: string, cadence: Cadence, ordinal: number): string {
  return `rec_${hash(`${merchantKey}|${currency}|${cadence}|${ordinal}`)}`;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Two amounts are the same price (rounding and small tax differences allowed). */
function samePrice(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(0.02 * Math.min(a, b), 0.05);
}

function gap(from: string, to: string): number {
  return daysBetween(from, to) - 1;
}

/**
 * The cadence a list of ascending dates follows, or null. Every gap must be
 * one cycle (within the drift band) or, rarely, two (a skipped charge).
 */
export function fitCadence(dates: readonly string[]): Cadence | null {
  if (dates.length < 2) return null;
  const gaps: number[] = [];
  for (let i = 1; i < dates.length; i += 1) gaps.push(gap(dates[i - 1] as string, dates[i] as string));
  for (const spec of SPECS) {
    if (dates.length < spec.minCharges) continue;
    let fits = 0;
    let skips = 0;
    for (const g of gaps) {
      if (g >= spec.min && g <= spec.max) fits += 1;
      else if (g >= 2 * spec.min && g <= 2 * spec.max) skips += 1;
    }
    const bad = gaps.length - fits - skips;
    if (bad <= Math.floor(gaps.length * 0.1) && fits >= Math.max(spec.minCharges - 1, Math.ceil(gaps.length * 0.6))) {
      return spec.cadence;
    }
  }
  return null;
}

/**
 * One charge a month whatever the day: each lies within `drift` days of a
 * line of equal months. Two charges in one month don't fit, and one month in
 * ten may be missing. Rent sent by hand moves around more than a gap between
 * two charges allows.
 */
export function fitsMonths(dates: readonly string[], drift: number, minCharges: number): boolean {
  if (dates.length < minCharges) return false;
  const month = 365.25 / 12;
  const days = dates.map((d) => gap(dates[0] as string, d));
  for (let start = -drift; start <= drift; start += 1) {
    const at = days.map((d) => Math.round((d - start) / month));
    const steps = at.slice(1).map((n, i) => n - (at[i] as number));
    if (steps.some((s) => s !== 1 && s !== 2) || steps.filter((s) => s === 2).length > Math.floor(steps.length / 10)) continue;
    if (days.every((d, i) => Math.abs(d - start - (at[i] as number) * month) <= drift)) return true;
  }
  return false;
}

/** fitCadence, or a monthly charge whose day moves: at one price, or a bill over a long run. */
function rhythm(charges: readonly Charge[]): Cadence | null {
  const dates = charges.map((c) => c.date);
  const exact = fitCadence(dates);
  if (exact) return exact;
  const steady = charges.slice(1).filter((c, i) => samePrice(c.amount, (charges[i] as Charge).amount)).length >= (charges.length - 1) * 0.75;
  if (steady && fitsMonths(dates, HAND_PAID_DRIFT_DAYS, 4)) return 'monthly';
  return fitsMonths(dates, BILL_DRIFT_DAYS, LONG_RUN) ? 'monthly' : null;
}

/** One charge per (date, amount): a double charge must not break the rhythm. */
function distinctCharges(charges: readonly Charge[]): Charge[] {
  const seen = new Set<string>();
  const out: Charge[] = [];
  for (const c of charges) {
    const key = `${c.date}|${toCents(c.amount)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function amountType(charges: readonly Charge[], cadence: Cadence): 'fixed' | 'variable' | null {
  const amounts = charges.map((c) => c.amount);
  let changes = 0;
  for (let i = 1; i < amounts.length; i += 1) {
    if (!samePrice(amounts[i - 1] as number, amounts[i] as number)) changes += 1;
  }
  const transitions = amounts.length - 1;
  if (changes <= Math.max(1, Math.floor(transitions * 0.25)) && changes < transitions) return 'fixed';
  // A habit every week or two with a different amount each time is shopping, not a bill.
  if (cadence === 'weekly' || cadence === 'biweekly') return null;
  const mid = median(amounts);
  // A long run may swing more: heating costs a multiple in winter.
  const wide = amounts.length >= LONG_RUN ? 2 : 1;
  return amounts.every((a) => a >= (mid * VARIABLE_MIN_RATIO) / wide && a <= mid * VARIABLE_MAX_RATIO * wide) ? 'variable' : null;
}

/**
 * A rhythm in the dates is not enough: somebody who eats at the same place
 * now and then produces gaps that fit a cadence by chance, most easily a long
 * one (two visits about a year apart "fit" yearly). A series must also look
 * like a charge somebody else schedules. All rules are arithmetic on the
 * merchant's own charges; no merchant or category is named.
 *
 *  - A pair of charges (only a yearly series can be that short) must be the
 *    same price and land on the same date a year on, within PAIR_DRIFT_DAYS.
 *  - A bill that moves (variable) needs one charge more than a fixed price
 *    does, and every gap close to the cadence's own length: bills come on a
 *    schedule, visits do not.
 *  - A quarterly or yearly series must not be outnumbered by the merchant's
 *    other charges: a few same-priced visits among many irregular ones are
 *    visits. (Weekly and monthly series keep the many same-priced charges in
 *    a row they already need, so a subscription inside a shop still counts.)
 */
function plausible(series: RawSeries, merchantCharges: readonly Charge[]): boolean {
  const spec = specOf(series.cadence);
  const charges = series.charges;
  const gaps: number[] = [];
  for (let i = 1; i < charges.length; i += 1) gaps.push(gap((charges[i - 1] as Charge).date, (charges[i] as Charge).date));
  const longCadence = spec.perYear <= 4;

  if (charges.length === 2) {
    const [a, b] = charges as [Charge, Charge];
    if (!samePrice(a.amount, b.amount)) return false;
    if (Math.abs((gaps[0] as number) - spec.nominal) > PAIR_DRIFT_DAYS) return false;
  }

  if (series.amountType === 'variable') {
    if (charges.length < spec.minCharges + 1) return false;
    const tolerance = longCadence ? PAIR_DRIFT_DAYS : VARIABLE_GAP_DRIFT_DAYS;
    // A gap of two cycles is a skipped bill (fitCadence allows a few).
    const regular = gaps.every(
      (g) => Math.abs(g - spec.nominal) <= tolerance || Math.abs(g - 2 * spec.nominal) <= 2 * tolerance,
    );
    const monthly = series.cadence === 'monthly' && fitsMonths(charges.map((c) => c.date), BILL_DRIFT_DAYS, LONG_RUN);
    if (!regular && !monthly) return false;
  }

  if (longCadence) {
    const inSeries = new Set(charges.map((c) => c.id));
    const others = merchantCharges.filter((c) => !inSeries.has(c.id)).length;
    if (others >= charges.length) return false;
  }
  return true;
}

type RawSeries = { cadence: Cadence; amountType: 'fixed' | 'variable'; charges: Charge[] };

/** Split one merchant's charges (ascending) into recurring series. */
export function detectMerchantSeries(all: readonly Charge[]): RawSeries[] {
  const charges = distinctCharges(all);
  if (charges.length < 2) return [];

  // 1. The whole merchant is one series (the usual case).
  const whole = rhythm(charges);
  if (whole) {
    const type = amountType(charges, whole);
    if (type) {
      const series: RawSeries = { cadence: whole, amountType: type, charges };
      if (plausible(series, charges)) return [series];
    }
  }

  // 2. Mixed merchant: look for same-price groups that keep a rhythm.
  const byAmount = [...charges].sort((a, b) => a.amount - b.amount || (a.date < b.date ? -1 : 1));
  const clusters: Charge[][] = [];
  for (const c of byAmount) {
    const last = clusters[clusters.length - 1];
    if (last && samePrice(last[0]?.amount ?? 0, c.amount)) last.push(c);
    else clusters.push([c]);
  }
  let seeds: RawSeries[] = [];
  const used = new Set<string>();
  for (const cluster of clusters) {
    const sorted = [...cluster].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const cadence = rhythm(sorted);
    if (!cadence) continue;
    seeds.push({ cadence, amountType: 'fixed', charges: sorted });
    for (const c of sorted) used.add(c.id);
  }
  if (seeds.length === 0) return [];
  seeds.sort((a, b) => ((a.charges[0]?.date ?? '') < (b.charges[0]?.date ?? '') ? -1 : 1));

  // A price change splits one subscription into two price groups: join them.
  const merged: RawSeries[] = [];
  for (const seed of seeds) {
    const prev = merged.find((m) => {
      const spec = specOf(m.cadence);
      const g = gap(m.charges[m.charges.length - 1]?.date ?? '', seed.charges[0]?.date ?? '');
      return m.cadence === seed.cadence && g >= spec.min && g <= spec.max;
    });
    if (prev) prev.charges.push(...seed.charges);
    else merged.push({ ...seed, charges: [...seed.charges] });
  }
  seeds = merged;

  // The newest charge may already be at a new price: follow the rhythm forward.
  const loose = charges.filter((c) => !used.has(c.id));
  for (const seed of seeds) {
    const spec = specOf(seed.cadence);
    for (;;) {
      const last = seed.charges[seed.charges.length - 1] as Charge;
      const next = loose.find((c) => {
        if (used.has(c.id)) return false;
        const g = gap(last.date, c.date);
        return g >= spec.min && g <= spec.max && c.amount >= last.amount * 0.6 && c.amount <= last.amount * 1.6;
      });
      if (!next) break;
      used.add(next.id);
      seed.charges.push(next);
    }
  }
  return seeds.filter((seed) => plausible(seed, charges));
}

function nextDate(date: string, cadence: Cadence): string {
  if (cadence === 'weekly') return addDays(date, 7);
  if (cadence === 'biweekly') return addDays(date, 14);
  if (cadence === 'monthly') return addMonths(date, 1);
  if (cadence === 'quarterly') return addMonths(date, 3);
  return addMonths(date, 12);
}

function mostCommon(values: readonly string[]): string {
  const counts = new Map<string, number>();
  let best = values[values.length - 1] ?? '';
  let bestCount = 0;
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const v = values[i] as string;
    const n = (counts.get(v) ?? 0) + 1;
    counts.set(v, n);
    if (n > bestCount) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}

type DetectedSeries = RecurringSeries & {
  charges: Charge[];
  /** Ids this series would have had under its charges' other spellings. */
  aliasIds: string[];
};

/** Prefix of the dismissed-insight key that hides one series. */
export const NOT_SUBSCRIPTION_PREFIX = 'not_subscription:';

/** The older key most of these charges carry (ties: the first alphabetically), and the rest. */
function idKeys(charges: readonly Charge[], fallback: string): { main: string; others: string[] } {
  const counts = new Map<string, number>();
  for (const c of charges) {
    const k = c.legacyKey ?? fallback;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k]) => k);
  return { main: ranked[0] ?? fallback, others: ranked.slice(1) };
}

export type DetectInput = {
  rows: readonly SpendRow[];
  accounts: readonly SummaryAccount[];
  customCategories: readonly CustomCategoryRef[];
};

type Grouped = { merchantKey: string; currency: string; charges: Charge[]; names: Map<string, string> };

function groupPurchases(input: DetectInput): Grouped[] {
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const customKeys = new Set(input.customCategories.map((c) => c.key));
  const groups = new Map<string, Grouped>();
  for (const r of input.rows) {
    const account = accountById.get(r.accountId);
    if (!account || r.isDuplicate || r.kind !== 'purchase' || !(r.amount > 0)) continue;
    const { key: merchantKey, display } = merchantGroup(r.merchant);
    const currency = account.currency.toUpperCase();
    const key = `${merchantKey}|${currency}`;
    const group = groups.get(key) ?? { merchantKey, currency, charges: [], names: new Map<string, string>() };
    group.names.set(r.id, display);
    group.charges.push({
      id: r.id,
      date: r.date,
      amount: round2(r.amount),
      accountId: r.accountId,
      pending: r.pending,
      category: toCategoryKey(r.category, customKeys),
      merchant: r.merchant,
      legacyKey: legacyMerchantKey(r.merchant),
    });
    groups.set(key, group);
  }
  joinLongerNames(groups);
  takeOutRefunds(input, [...groups.values()]);
  for (const g of groups.values()) {
    g.charges.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  }
  return [...groups.values()].filter((g) => g.charges.length > 0);
}

/**
 * A bank can add a city or a branch to a name it wrote without one before:
 * "EXAMPLE TELECOM" and once "EXAMPLE TELECOM SPRINGFIELD". A name with one or
 * two charges that only makes a known one longer joins it when its charges
 * carry the other's rhythm on.
 */
function joinLongerNames(groups: Map<string, Grouped>): void {
  const byDate = (list: readonly Charge[]) => [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  for (const [key, few] of [...groups]) {
    if (few.charges.length > 2) continue;
    const words = few.merchantKey.split(' ');
    for (let n = words.length - 1; n >= 1; n -= 1) {
      const known = groups.get(`${words.slice(0, n).join(' ')}|${few.currency}`);
      if (!known || known.charges.length < 3) continue;
      const ids = new Set(few.charges.map((c) => c.id));
      const fits = detectMerchantSeries(byDate([...known.charges, ...few.charges])).some((s) => s.charges.filter((c) => ids.has(c.id)).length === ids.size && s.charges.length > ids.size + 1);
      if (!fits) continue;
      known.charges.push(...few.charges);
      for (const [id, name] of few.names) known.names.set(id, name);
      groups.delete(key);
      break;
    }
  }
}

/** A refund belongs to a charge made up to this long before it... */
const REFUND_WINDOW_DAYS = 62;
/** ...or a few days after it: some banks post the rebate first. */
const REFUND_EARLY_DAYS = 3;

/** "NAME" and "NAME REBATE", or the same name twice: every word of one is in the other. */
function sameMerchantWords(a: string, b: string): boolean {
  const [wa, wb] = [a.split(' ').filter(Boolean), b.split(' ').filter(Boolean)];
  if (wa.length === 0 || wb.length === 0) return false;
  const [few, many] = wa.length <= wb.length ? [wa, new Set(wb)] : [wb, new Set(wa)];
  return few.every((w) => many.has(w));
}

/**
 * Takes money that came back out of the charge it came back for, so a fee the
 * bank rebates or a subscription that was refunded is not counted as a cost.
 * A refund goes to one charge on the same account, of at least its amount,
 * whose name it shares, close in time: the same amount first, then the nearest
 * day. A charge given back in full is dropped; one given back in part keeps
 * what was really paid. Stored rows are not touched.
 */
function takeOutRefunds(input: DetectInput, groups: Grouped[]): void {
  const left = new Map<Charge, number>();
  const byAccount = new Map<string, Array<{ charge: Charge; key: string }>>();
  for (const g of groups) {
    for (const charge of g.charges) {
      left.set(charge, toCents(charge.amount));
      byAccount.set(charge.accountId, [...(byAccount.get(charge.accountId) ?? []), { charge, key: g.merchantKey }]);
    }
  }
  const refunds = input.rows
    .filter((r) => !r.isDuplicate && r.kind === 'refund' && r.amount < 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  for (const r of refunds) {
    const back = toCents(-r.amount);
    const key = merchantGroup(r.merchant).key;
    let best: { charge: Charge; exact: boolean; days: number } | null = null;
    for (const { charge, key: chargeKey } of byAccount.get(r.accountId) ?? []) {
      const remaining = left.get(charge) ?? 0;
      const days = gap(charge.date, r.date);
      if (remaining < back || back === 0 || days > REFUND_WINDOW_DAYS || days < -REFUND_EARLY_DAYS) continue;
      if (!sameMerchantWords(chargeKey, key)) continue;
      const found = { charge, exact: remaining === back, days: Math.abs(days) };
      if (!best || (found.exact && !best.exact) || (found.exact === best.exact && found.days < best.days)) best = found;
    }
    if (best) left.set(best.charge, (left.get(best.charge) ?? 0) - back);
  }
  for (const g of groups) {
    g.charges = g.charges.filter((c) => (left.get(c) ?? 0) > 0);
    for (const c of g.charges) c.amount = fromCents(left.get(c) ?? 0);
  }
}

/** Every recurring series found, including lapsed ones. Pure. */
export function detectRecurring(input: DetectInput, today: string): DetectedSeries[] {
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const out: DetectedSeries[] = [];
  for (const group of groupPurchases(input)) {
    const past = group.charges.filter((c) => c.date <= today);
    const raw = detectMerchantSeries(past);
    const ordinals = new Map<Cadence, number>();
    raw.sort((a, b) => {
      const fa = a.charges[0] as Charge;
      const fb = b.charges[0] as Charge;
      return fa.date < fb.date ? -1 : fa.date > fb.date ? 1 : fa.amount - fb.amount;
    });
    for (const s of raw) {
      const spec = specOf(s.cadence);
      const ordinal = ordinals.get(s.cadence) ?? 0;
      ordinals.set(s.cadence, ordinal + 1);
      const charges = s.charges;
      const last = charges[charges.length - 1] as Charge;
      const first = charges[0] as Charge;
      const typical =
        s.amountType === 'fixed' ? last.amount : round2(median(charges.slice(-RECENT_CHARGES).map((c) => c.amount)));
      const expectedNextDate = nextDate(last.date, s.cadence);
      const keys = idKeys(charges, group.merchantKey);
      out.push({
        id: seriesId(keys.main, group.currency, s.cadence, ordinal),
        aliasIds: keys.others.map((k) => seriesId(k, group.currency, s.cadence, ordinal)),
        merchantKey: group.merchantKey,
        merchant: mostCommon(charges.map((c) => group.names.get(c.id) ?? c.merchant)) || group.merchantKey,
        category: mostCommon(charges.map((c) => c.category)),
        currency: group.currency,
        cadence: s.cadence,
        amountType: s.amountType,
        typicalAmount: typical,
        monthlyEquivalent: round2((typical * spec.perYear) / 12),
        yearlyCost: round2(typical * spec.perYear),
        firstChargeDate: first.date,
        chargeCount: charges.length,
        lastCharge: { id: last.id, date: last.date, amount: last.amount },
        expectedNextDate,
        status: today <= addDays(expectedNextDate, spec.grace) ? 'active' : 'lapsed',
        cardLabel: cardLabel(accountById.get(last.accountId)),
        recentCharges: charges
          .slice(-RECENT_CHARGES)
          .reverse()
          .map((c) => ({ id: c.id, date: c.date, amount: c.amount, pending: c.pending })),
        plannedCancel: null,
        charges,
      });
    }
  }
  return out;
}

function priceChange(series: DetectedSeries): { oldAmount: number; newAmount: number; since: string } | null {
  if (series.amountType !== 'fixed') return null;
  const c = series.charges;
  for (let i = c.length - 1; i >= 1; i -= 1) {
    const now = c[i] as Charge;
    const before = c[i - 1] as Charge;
    if (!samePrice(before.amount, now.amount)) {
      return { oldAmount: before.amount, newAmount: (c[c.length - 1] as Charge).amount, since: now.date };
    }
  }
  return null;
}

const FX_FEE_WORDS = ['FOREIGN', 'FX', 'CURRENCY CONVERSION', 'CONVERSION FEE', 'FOREX'];

function looksLikeFxFee(merchantKey: string): boolean {
  const padded = ` ${merchantKey} `;
  return FX_FEE_WORDS.some((w) => padded.includes(` ${w} `));
}

export type InsightOptions = {
  plans?: readonly CancelPlan[];
  dismissed?: ReadonlySet<string>;
  muted?: ReadonlySet<string>;
  /** Return muted and dismissed flags too (marked), and lapsed series. */
  includeAll?: boolean;
};

function sub(a: string, days: number): string {
  return addDays(a, -days);
}

/** Pure: series, upcoming charges, flags and the savings summary. */
export function buildInsights(
  data: SpendData,
  now: Date,
  tz: string,
  options: InsightOptions = {},
): RecurringResponse {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const today = localDate(now, timezone);
  const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
  const accountById = new Map(data.accounts.map((a) => [a.id, a]));
  const plans = options.plans ?? [];
  const dismissed = options.dismissed ?? new Set<string>();
  const muted = options.muted ?? new Set<string>();

  const detected = detectRecurring(data, today);
  const planById = new Map(plans.map((p) => [p.seriesId, p]));
  /** The series a stored id names: its own id, or one a spelling of it had before. */
  const seriesOfId = (id: string) => detected.find((s) => s.id === id) ?? detected.find((s) => s.aliasIds.includes(id));
  const marked = (s: DetectedSeries) =>
    [s.id, ...s.aliasIds].some((id) => dismissed.has(`${NOT_SUBSCRIPTION_PREFIX}${id}`));
  for (const s of detected) {
    const plan = planById.get(s.id) ?? s.aliasIds.map((id) => planById.get(id)).find((p) => p !== undefined);
    if (plan) s.plannedCancel = { plannedAt: plan.plannedAt };
  }
  // "Not a subscription": out of every list and total below, listed in `hidden`.
  const hiddenSeries = detected.filter(
    (s) => marked(s) && (s.status === 'active' || s.plannedCancel !== null || options.includeAll === true),
  );
  const hiddenIds = new Set(detected.filter(marked).flatMap((s) => [s.id, ...s.aliasIds]));
  // Lapsed series are only interesting while a cancel plan points at them.
  const visible = detected.filter(
    (s) => !hiddenIds.has(s.id) && (s.status === 'active' || s.plannedCancel !== null || options.includeAll === true),
  );

  const flags: InsightFlag[] = [];
  const push = (flag: Omit<InsightFlag, 'dismissed'>) => {
    if (flag.seriesId !== null && hiddenIds.has(flag.seriesId)) return;
    flags.push({ ...flag, dismissed: dismissed.has(flag.id) });
  };
  const ofSeries = (s: DetectedSeries) => ({
    currency: s.currency,
    seriesId: s.id,
    merchantKey: s.merchantKey,
    merchant: s.merchant,
    category: s.category,
  });

  for (const s of detected) {
    if (s.status !== 'active') continue;
    const spec = specOf(s.cadence);

    const change = priceChange(s);
    if (change && change.newAmount > change.oldAmount && change.since >= sub(today, Math.max(120, spec.nominal + 45))) {
      const increase = round2(change.newAmount - change.oldAmount);
      push({
        id: `price_increase:${s.id}:${change.since}`,
        kind: 'price_increase',
        date: change.since,
        ...ofSeries(s),
        facts: {
          kind: 'price_increase',
          oldAmount: change.oldAmount,
          newAmount: change.newAmount,
          since: change.since,
          increase,
          increasePercent: round2((increase / change.oldAmount) * 100),
          yearlyImpact: round2(increase * spec.perYear),
          cadence: s.cadence,
        },
      });
    }

    if (s.amountType === 'variable' && s.charges.length >= 4 && s.lastCharge.date >= sub(today, 45)) {
      const usual = round2(median(s.charges.slice(-(RECENT_CHARGES + 1), -1).map((c) => c.amount)));
      if (usual > 0 && s.lastCharge.amount >= usual * BILL_ABOVE_RATIO) {
        push({
          id: `bill_above_usual:${s.id}:${s.lastCharge.date}`,
          kind: 'bill_above_usual',
          date: s.lastCharge.date,
          ...ofSeries(s),
          facts: {
            kind: 'bill_above_usual',
            amount: s.lastCharge.amount,
            usualAmount: usual,
            date: s.lastCharge.date,
            percentAbove: round2(((s.lastCharge.amount - usual) / usual) * 100),
            cadence: s.cadence,
          },
        });
      }
    }

    const days = gap(today, s.expectedNextDate);
    if ((s.cadence === 'quarterly' || s.cadence === 'yearly') && days >= 0 && days <= UPCOMING_DAYS) {
      push({
        id: `renewal_due:${s.id}:${s.expectedNextDate}`,
        kind: 'renewal_due',
        date: s.expectedNextDate,
        ...ofSeries(s),
        facts: { kind: 'renewal_due', expectedDate: s.expectedNextDate, daysUntil: days, amount: s.typicalAmount, cadence: s.cadence },
      });
    }

    // New: only just long enough to be recognised, and the user's history
    // reaches back before it (otherwise everything looks new).
    const extra = s.cadence === 'yearly' || s.cadence === 'quarterly' ? 0 : 1;
    // A price change or a missed month can restart a series the user has had for long.
    const hadBefore = data.rows.some((r) => !r.isDuplicate && r.kind === 'purchase' && r.date < sub(s.firstChargeDate, 1) && r.date >= sub(s.firstChargeDate, 3 * spec.nominal) && merchantGroup(r.merchant).key === s.merchantKey);
    const startedRecently = s.chargeCount <= spec.minCharges + extra && !hadBefore;
    const historyBefore = data.earliestDate !== null && data.earliestDate <= sub(s.firstChargeDate, spec.nominal);
    if (startedRecently && historyBefore) {
      push({
        id: `new_recurring:${s.id}:${s.firstChargeDate}`,
        kind: 'new_recurring',
        date: s.firstChargeDate,
        ...ofSeries(s),
        facts: { kind: 'new_recurring', firstChargeDate: s.firstChargeDate, amount: s.typicalAmount, cadence: s.cadence, yearlyCost: s.yearlyCost },
      });
    }
  }

  // Charged after the user planned to cancel.
  const groups = groupPurchases(data);
  for (const plan of plans) {
    const plannedDate = localDate(new Date(plan.plannedAt), timezone);
    const series = seriesOfId(plan.seriesId);
    // A stored plan carries the key of its day: the group key, or the older per-description key.
    const pool = series
      ? series.charges
      : (
          groups.find(
            (g) =>
              g.currency === plan.currency &&
              (g.merchantKey === plan.merchantKey || g.charges.some((c) => c.legacyKey === plan.merchantKey)),
          )?.charges ?? []
        ).filter(
          (c) => c.amount >= plan.amount * 0.6 && c.amount <= plan.amount * 1.6,
        );
    const after = pool.filter((c) => c.date > plannedDate && c.date <= today);
    if (after.length === 0) continue;
    const last = after[after.length - 1] as Charge;
    push({
      id: `charged_after_cancel_plan:${plan.seriesId}:${last.date}`,
      kind: 'charged_after_cancel_plan',
      date: last.date,
      currency: plan.currency,
      seriesId: series?.id ?? plan.seriesId,
      merchantKey: plan.merchantKey,
      merchant: series?.merchant ?? last.merchant,
      category: series?.category ?? last.category,
      facts: {
        kind: 'charged_after_cancel_plan',
        plannedAt: plannedDate,
        lastChargeDate: last.date,
        lastChargeAmount: last.amount,
        chargesSincePlan: after.length,
        totalSincePlan: fromCents(after.reduce((sum, c) => sum + toCents(c.amount), 0)),
        yearlyCost: series ? series.yearlyCost : null,
      },
    });
  }

  // Possible duplicates: same merchant, card and amount within a few days.
  const refunds = data.rows.filter((r) => !r.isDuplicate && r.kind === 'refund');
  for (const g of groups) {
    const recent = g.charges.filter((c) => c.date >= sub(today, DUPLICATE_LOOKBACK_DAYS) && c.date <= today);
    const buckets = new Map<string, Charge[]>();
    for (const c of recent) {
      const key = `${c.accountId}|${toCents(c.amount)}`;
      buckets.set(key, [...(buckets.get(key) ?? []), c]);
    }
    for (const bucket of buckets.values()) {
      for (let i = 0; i < bucket.length; i += 1) {
        const first = bucket[i] as Charge;
        const cluster = [first];
        while (i + 1 < bucket.length && gap(first.date, (bucket[i + 1] as Charge).date) <= DUPLICATE_WINDOW_DAYS) {
          i += 1;
          cluster.push(bucket[i] as Charge);
        }
        if (cluster.length < 2) continue;
        // A pending row next to its posted twin is one charge, not two.
        if (cluster.some((c) => c.pending) && !cluster.every((c) => c.pending)) continue;
        // The same amount at this merchant again and again is a habit (a fare, a coffee).
        const habit = g.charges.filter(
          (c) => toCents(c.amount) === toCents(first.amount) && c.date < first.date && c.date >= sub(first.date, 90),
        ).length;
        if (habit >= 3) continue;
        const refunded = refunds.some(
          (r) =>
            r.date >= first.date &&
            toCents(Math.abs(r.amount)) === toCents(first.amount) &&
            merchantGroupKey(r.merchant) === g.merchantKey,
        );
        if (refunded) continue;
        push({
          id: `duplicate_charge:${hash(`${first.legacyKey ?? g.merchantKey}|${g.currency}`, 12)}:${first.date}:${toCents(first.amount)}`,
          kind: 'duplicate_charge',
          date: (cluster[cluster.length - 1] as Charge).date,
          currency: g.currency,
          seriesId: null,
          merchantKey: g.merchantKey,
          merchant: first.merchant,
          category: first.category,
          facts: {
            kind: 'duplicate_charge',
            amount: first.amount,
            dates: cluster.map((c) => c.date),
            transactionIds: cluster.map((c) => c.id),
            cardLabel: cardLabel(accountById.get(first.accountId)),
          },
        });
      }
    }
  }

  // Foreign transaction / conversion fees, per month they were charged in.
  const fxByMonth = new Map<string, { currency: string; month: string; charges: Charge[] }>();
  for (const g of groups) {
    if (!looksLikeFxFee(g.merchantKey)) continue;
    for (const c of g.charges) {
      if (c.category !== 'fees' || c.date < sub(today, 45) || c.date > today) continue;
      const month = c.date.slice(0, 7);
      const key = `${g.currency}|${month}`;
      const agg = fxByMonth.get(key) ?? { currency: g.currency, month, charges: [] };
      agg.charges.push(c);
      fxByMonth.set(key, agg);
    }
  }
  for (const agg of fxByMonth.values()) {
    const latest = agg.charges.reduce((max, c) => (c.date > max ? c.date : max), '');
    push({
      id: `fx_fee:${agg.currency}:${agg.month}`,
      kind: 'fx_fee',
      date: latest,
      currency: agg.currency,
      seriesId: null,
      merchantKey: null,
      merchant: null,
      category: 'fees',
      facts: {
        kind: 'fx_fee',
        month: agg.month,
        total: fromCents(agg.charges.reduce((sum, c) => sum + toCents(c.amount), 0)),
        count: agg.charges.length,
        transactionIds: agg.charges.slice(-10).map((c) => c.id),
      },
    });
  }

  // A category well above the user's own trailing average (primary currency).
  const windowStart = (k: number) => sub(today, CATEGORY_WINDOW_DAYS * (k + 1) - 1);
  const windowEnd = (k: number) => sub(today, CATEGORY_WINDOW_DAYS * k);
  if (data.earliestDate !== null && data.earliestDate <= windowStart(3)) {
    const customKeys = new Set(data.customCategories.map((c) => c.key));
    const sums = new Map<string, number[]>();
    const totals = [0, 0, 0, 0];
    for (const r of data.rows) {
      const account = accountById.get(r.accountId);
      if (!account || account.currency.toUpperCase() !== currency) continue;
      if (r.isDuplicate || (r.kind !== 'purchase' && r.kind !== 'refund')) continue;
      for (let k = 0; k < 4; k += 1) {
        if (r.date < windowStart(k) || r.date > windowEnd(k)) continue;
        const category = toCategoryKey(r.category, customKeys);
        const list = sums.get(category) ?? [0, 0, 0, 0];
        list[k] = (list[k] ?? 0) + toCents(r.amount);
        sums.set(category, list);
        totals[k] = (totals[k] ?? 0) + toCents(r.amount);
      }
    }
    const usualTotal = ((totals[1] ?? 0) + (totals[2] ?? 0) + (totals[3] ?? 0)) / 3;
    for (const [category, list] of sums.entries()) {
      const current = list[0] ?? 0;
      const past = [list[1] ?? 0, list[2] ?? 0, list[3] ?? 0];
      const average = (past[0] + past[1] + past[2]) / 3;
      if (past.filter((p) => p > 0).length < 2 || average <= 0) continue;
      if (current < average * CATEGORY_HIGH_RATIO || current - average < usualTotal * 0.05) continue;
      push({
        id: `category_high:${category}:${today.slice(0, 7)}`,
        kind: 'category_high',
        date: today,
        currency,
        seriesId: null,
        merchantKey: null,
        merchant: null,
        category,
        facts: {
          kind: 'category_high',
          category,
          amount: fromCents(current),
          averageAmount: fromCents(average),
          percentAbove: round2(((current - average) / average) * 100),
          windowDays: CATEGORY_WINDOW_DAYS,
          from: windowStart(0),
          to: today,
        },
      });
    }
  }

  const shown = options.includeAll === true ? flags : flags.filter((f) => !f.dismissed && !muted.has(f.kind));
  shown.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.id < b.id ? -1 : 1));

  const upcoming: UpcomingCharge[] = [];
  for (const s of visible) {
    if (s.status !== 'active') continue;
    let expected = s.expectedNextDate;
    for (let n = 0; n < 4; n += 1) {
      const days = gap(today, expected);
      if (days > UPCOMING_DAYS) break;
      if (days >= 0) {
        upcoming.push({
          seriesId: s.id,
          merchant: s.merchant,
          category: s.category,
          cadence: s.cadence,
          expectedDate: expected,
          daysUntil: days,
          amount: s.typicalAmount,
          currency: s.currency,
          plannedCancel: s.plannedCancel !== null,
        });
      }
      expected = nextDate(expected, s.cadence);
    }
  }
  upcoming.sort((a, b) => (a.expectedDate !== b.expectedDate ? (a.expectedDate < b.expectedDate ? -1 : 1) : a.seriesId < b.seriesId ? -1 : 1));

  // Savings: flags that count (not dismissed, not muted), each series once.
  const counted = flags.filter((f) => !f.dismissed && !muted.has(f.kind));
  const perCurrency = new Map<string, { yearlyBySeries: Map<string, number>; oneOff: number; planned: number }>();
  const bucket = (c: string) => {
    const b = perCurrency.get(c) ?? { yearlyBySeries: new Map<string, number>(), oneOff: 0, planned: 0 };
    perCurrency.set(c, b);
    return b;
  };
  for (const f of counted) {
    const b = bucket(f.currency);
    const yearly = (amount: number) => {
      const key = f.seriesId ?? f.id;
      b.yearlyBySeries.set(key, Math.max(b.yearlyBySeries.get(key) ?? 0, toCents(amount)));
    };
    switch (f.facts.kind) {
      case 'price_increase':
        yearly(f.facts.yearlyImpact);
        break;
      case 'new_recurring':
        yearly(f.facts.yearlyCost);
        break;
      case 'charged_after_cancel_plan':
        if (f.facts.yearlyCost !== null) yearly(f.facts.yearlyCost);
        else b.oneOff += toCents(f.facts.lastChargeAmount);
        break;
      case 'renewal_due':
        yearly(f.facts.amount * specOf(f.facts.cadence).perYear);
        break;
      case 'duplicate_charge':
        b.oneOff += toCents(f.facts.amount) * (f.facts.dates.length - 1);
        break;
      case 'bill_above_usual':
        b.oneOff += toCents(f.facts.amount - f.facts.usualAmount);
        break;
      case 'fx_fee':
        b.oneOff += toCents(f.facts.total);
        break;
      case 'category_high':
        break;
    }
  }
  for (const s of detected) {
    if (hiddenIds.has(s.id)) continue;
    if (s.status === 'active' && s.plannedCancel !== null) bucket(s.currency).planned += toCents(s.yearlyCost);
  }
  const savingsOf = (c: string) => {
    const b = perCurrency.get(c);
    const yearlyCents = b ? [...b.yearlyBySeries.values()].reduce((sum, v) => sum + v, 0) : 0;
    return {
      currency: c,
      yearly: fromCents(yearlyCents),
      oneOff: fromCents(b?.oneOff ?? 0),
      plannedCancelYearly: fromCents(b?.planned ?? 0),
      flaggedSeries: b ? [...b.yearlyBySeries.keys()].filter((k) => k.startsWith('rec_')).length : 0,
    };
  };
  const main = savingsOf(currency);
  const savings: SavingsSummary = {
    ...main,
    otherCurrencies: [...perCurrency.keys()]
      .filter((c) => c !== currency)
      .sort()
      .map((c) => {
        const s = savingsOf(c);
        return { currency: s.currency, yearly: s.yearly, oneOff: s.oneOff, plannedCancelYearly: s.plannedCancelYearly };
      }),
  };

  const publicSeries = (list: readonly DetectedSeries[]): RecurringSeries[] =>
    list
      .map((s) => {
        const { charges: _charges, aliasIds: _aliasIds, ...rest } = s;
        void _charges;
        void _aliasIds;
        return rest;
      })
      .sort((a, b) => b.yearlyCost - a.yearlyCost || (a.id < b.id ? -1 : 1));
  const recurring = publicSeries(visible);

  return {
    currency,
    generatedAt: now.toISOString(),
    timezone,
    since: sub(today, RECURRING_LOOKBACK_DAYS),
    recurring,
    upcoming,
    flags: shown,
    savings,
    hidden: publicSeries(hiddenSeries),
    muted: [...muted].sort(),
    customCategories: [...data.customCategories],
  };
}

export async function loadCancelPlans(db: SpendingDb, userId: string): Promise<CancelPlan[]> {
  const result = await db.query(
    `SELECT series_id, merchant_key, currency, cadence, amount, planned_at
       FROM recurring_cancel_plans WHERE user_id = $1 ORDER BY planned_at, series_id`,
    [userId],
  );
  return (result.rows as Array<Record<string, unknown>>).map((r) => ({
    seriesId: String(r.series_id),
    merchantKey: String(r.merchant_key),
    currency: String(r.currency),
    cadence: String(r.cadence),
    amount: Number(r.amount),
    plannedAt: (r.planned_at instanceof Date ? r.planned_at : new Date(String(r.planned_at))).toISOString(),
  }));
}

/** dismissed ids and muted kinds, as sets (insight_preferences). */
export async function loadInsightPreferenceSets(
  db: SpendingDb,
  userId: string,
): Promise<{ dismissed: Set<string>; muted: Set<string> }> {
  const result = await db.query(`SELECT kind, key FROM insight_preferences WHERE user_id = $1`, [userId]);
  const dismissed = new Set<string>();
  const muted = new Set<string>();
  for (const r of result.rows as Array<{ kind: string; key: string }>) {
    (r.kind === 'muted' ? muted : dismissed).add(String(r.key));
  }
  return { dismissed, muted };
}

/** Load one user's rows, plans and preferences and build the answer. */
export async function loadRecurring(
  db: SpendingDb,
  userId: string,
  now: Date,
  tz: string,
  includeAll = false,
  exclude?: AccountFilter,
): Promise<RecurringResponse> {
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const today = localDate(now, timezone);
  const data = await loadSpendData(db, userId, addDays(today, -RECURRING_LOOKBACK_DAYS), today, { convert: false, exclude });
  const plans = await loadCancelPlans(db, userId);
  const prefs = await loadInsightPreferenceSets(db, userId);
  return buildInsights(data, now, timezone, { plans, ...prefs, includeAll });
}

export type CancelPlanResult =
  | { ok: true; seriesId: string; plannedCancel: { plannedAt: string } | null }
  | { ok: false; code: 'NOT_FOUND' };

/**
 * Mark or unmark a series as "planned to cancel". Marking needs a series the
 * detector currently finds for this user; unmarking always succeeds.
 */
export async function setCancelPlan(
  db: SpendingDb,
  userId: string,
  id: string,
  planned: boolean,
  now: Date,
  tz: string,
): Promise<CancelPlanResult> {
  if (!planned) {
    await db.query(`DELETE FROM recurring_cancel_plans WHERE user_id = $1 AND series_id = $2`, [userId, id]);
    return { ok: true, seriesId: id, plannedCancel: null };
  }
  const timezone = isValidTimeZone(tz) ? tz : DEFAULT_TIMEZONE;
  const today = localDate(now, timezone);
  const data = await loadSpendData(db, userId, addDays(today, -RECURRING_LOOKBACK_DAYS), today, { convert: false });
  const all = detectRecurring(data, today);
  const series = all.find((s) => s.id === id) ?? all.find((s) => s.aliasIds.includes(id));
  if (!series) return { ok: false, code: 'NOT_FOUND' };
  const result = await db.query(
    `INSERT INTO recurring_cancel_plans (user_id, series_id, merchant_key, currency, cadence, amount, planned_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, series_id) DO UPDATE SET planned_at = recurring_cancel_plans.planned_at
     RETURNING planned_at`,
    [userId, id, series.merchantKey.slice(0, 100), series.currency, series.cadence, series.typicalAmount, now.toISOString()],
  );
  const plannedAt = (result.rows[0] as { planned_at: Date | string }).planned_at;
  return {
    ok: true,
    seriesId: id,
    plannedCancel: { plannedAt: (plannedAt instanceof Date ? plannedAt : new Date(String(plannedAt))).toISOString() },
  };
}
