/** Shared footnote strings for read tools (page 5). */
export const FOOTNOTE_COST_BASIS_UNAVAILABLE = 'cost basis unavailable' as const;

export const FOOTNOTE_NET_WORTH_SHARE_COUNTS =
  'Net worth before 2026-10-17 assumes today\'s share counts.' as const;

/** Holding row had a price but FX conversion returned null (N3). */
export const FOOTNOTE_FX_UNAVAILABLE =
  'Some holdings omitted converted value: FX rate unavailable.' as const;

/** Sector allocation has an Unclassified slice (no sector data for those securities yet). */
export const FOOTNOTE_SECTOR_UNCLASSIFIED =
  'Unclassified: no sector data for some holdings. New holdings get one after the next sector job, or you can set one on the Holdings page.' as const;

/** Per-currency index names for `net_worth_vs_benchmark` (M10 / page 5). */
export const FOOTNOTE_BENCHMARK_INDEX =
  'Benchmark: SPY (S&P 500) for USD, XIU (S&P/TSX 60) for CAD, NIFTYBEES (Nifty 50) for INR.' as const;

export const BENCHMARK_INDEX_BY_CURRENCY = {
  USD: { symbol: 'SPY', name: 'S&P 500' },
  CAD: { symbol: 'XIU', name: 'S&P/TSX 60' },
  INR: { symbol: 'NIFTYBEES', name: 'Nifty 50' },
} as const;

export const NET_WORTH_SHARE_COUNT_CUTOFF = '2026-10-17' as const;

/** Footnote when portfolio and benchmark series do not share the same first date. */
export function footnoteBenchmarkHistoryStarts(date: string): string {
  return `Benchmark history starts ${date}.`;
}

/** Round a numeric SQL/pg value for display (2 decimal places). */
export function roundDisplay(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    return 0;
  }
  return Math.round(n * 100) / 100;
}

/** Round or null (for optional gain fields). */
export function roundDisplayOrNull(value: unknown): number | null {
  if (value == null) {
    return null;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    return null;
  }
  return Math.round(n * 100) / 100;
}

/** ISO date from a pg date/timestamp/string. */
export function toIsoDate(value: unknown): string | null {
  if (value == null || value === '') {
    return null;
  }
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
    return match ? match[1]! : null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return null;
}
