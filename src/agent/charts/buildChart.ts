/**
 * Shared chart builder for `render_chart` and `GET /chart`.
 * Runs SQL via #33 helpers; series go to the frontend (no 50-point downsample).
 */
import { randomUUID } from 'node:crypto';
import {
  ChartPayloadSchema,
  DisplayCurrencySchema,
  type ChartGroupBy,
  type ChartKind,
  type ChartPayload,
  type ChartPoint,
  type ChartQuery,
  type ChartRange,
  type DisplayCurrency,
  isSpendingChartKind,
} from '../contract.js';
import { buildSpendingChart } from './spendingCharts.js';
import type { ToolDb } from '../tools/registry.js';
import {
  holdingAccountTypeLabelSql,
  holdingSectorSql,
  unclassifiedSector,
} from '../tools/shared/classification.js';
import { resolveDisplayCurrency } from '../tools/shared/currency.js';
import {
  BENCHMARK_INDEX_BY_CURRENCY,
  FOOTNOTE_BENCHMARK_INDEX,
  FOOTNOTE_FX_UNAVAILABLE,
  FOOTNOTE_NET_WORTH_SHARE_COUNTS,
  FOOTNOTE_SECTOR_UNCLASSIFIED,
  footnoteBenchmarkHistoryStarts,
  NET_WORTH_SHARE_COUNT_CUTOFF,
  roundDisplay,
  toIsoDate,
} from '../tools/shared/footnotes.js';
import { convertAmountSql, fxRateSql } from '../tools/shared/fx.js';
import {
  HISTORY_RANGE_VALUES,
  startDateForRange,
  type HistoryRange,
} from '../tools/shared/range.js';
import { withReadOnlyTx } from '../tools/shared/readOnly.js';
import {
  resolveSymbol,
  retryAsForSecurity,
  type ResolvedSecurity,
} from '../tools/shared/symbols.js';
import { buildNetWorthHistorySql } from '../tools/get_net_worth_history.js';
import { todayUtc } from '../tools/shared/dates.js';
import { collapseFxDropFootnotes } from './footnotes.js';
import { collapsePieSlices } from './pie.js';

const RANGE_OPTIONS = [...HISTORY_RANGE_VALUES] as ChartRange[];
const HOLDINGS_BAR_TOP_N = 10;
const DISPLAY_CURRENCIES = DisplayCurrencySchema.options;

export type ChartBuildContext = {
  userId: string;
  displayCurrency: DisplayCurrency;
  db: ToolDb;
  /** Spending charts only: the user's IANA time zone and a test clock. */
  timezone?: string | undefined;
  now?: (() => Date) | undefined;
};

export type ChartBuildError = {
  ok: false;
  error: {
    code: string;
    message: string;
    options?: unknown;
  };
  /** HTTP status for GET /chart (tool path ignores this). */
  status: 400 | 404;
};

export type ChartBuildOk = {
  ok: true;
  chart: ChartPayload;
};

export type ChartBuildResult = ChartBuildOk | ChartBuildError;

function chartTypeFor(kind: ChartKind): ChartPayload['type'] {
  switch (kind) {
    case 'allocation':
      return 'pie';
    case 'holdings_bar':
    case 'spending_by_category':
    case 'spending_by_merchant':
    case 'spending_trend':
      return 'bar';
    case 'net_worth':
    case 'holding_price':
    case 'holding_value':
    case 'fx_rate':
    case 'net_worth_vs_benchmark':
      return 'line';
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unknown chart kind: ${String(_exhaustive)}`);
    }
  }
}

function isTimeSeries(kind: ChartKind): boolean {
  switch (kind) {
    case 'net_worth':
    case 'holding_price':
    case 'holding_value':
    case 'fx_rate':
    case 'net_worth_vs_benchmark':
      return true;
    case 'allocation':
    case 'holdings_bar':
    case 'spending_by_category':
    case 'spending_by_merchant':
    case 'spending_trend':
      return false;
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unknown chart kind: ${String(_exhaustive)}`);
    }
  }
}

function emptySeries(
  keys: readonly string[],
): Record<string, ChartPoint[]> {
  const series: Record<string, ChartPoint[]> = {};
  for (const key of keys) {
    series[key] = [];
  }
  return series;
}

function parseFxPair(
  symbol: string,
):
  | { ok: true; base: DisplayCurrency; quote: DisplayCurrency }
  | { ok: false; message: string } {
  const parts = symbol.trim().toUpperCase().split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      ok: false,
      message: 'fx_rate symbol must be BASE/QUOTE (e.g. USD/INR)',
    };
  }
  const baseParsed = DisplayCurrencySchema.safeParse(parts[0]);
  const quoteParsed = DisplayCurrencySchema.safeParse(parts[1]);
  if (!baseParsed.success || !quoteParsed.success) {
    return {
      ok: false,
      message: 'fx_rate pair sides must each be USD, CAD, or INR',
    };
  }
  if (baseParsed.data === quoteParsed.data) {
    return {
      ok: false,
      message: 'fx_rate base and quote must differ',
    };
  }
  return { ok: true, base: baseParsed.data, quote: quoteParsed.data };
}

async function latestAsOf(db: ToolDb): Promise<string> {
  const today = todayUtc();
  const result = await db.query(
    `SELECT COALESCE(
       (SELECT MAX(price_date)::text FROM security_prices),
       (SELECT MAX(rate_date)::text FROM fx_rates),
       $1::text
     ) AS d`,
    [today],
  );
  return String((result.rows[0] as { d: string } | undefined)?.d ?? today);
}

/** Footnote for holdings with shares but no current_price (B4). */
async function missingPriceFootnote(
  db: ToolDb,
  userId: string,
): Promise<string | null> {
  const result = await db.query(
    `SELECT symbol
       FROM holdings
      WHERE user_id = $1
        AND shares > 0
        AND current_price IS NULL
      ORDER BY symbol ASC`,
    [userId],
  );
  const symbols = (result.rows as Array<{ symbol: string }>).map((r) => r.symbol);
  if (symbols.length === 0) {
    return null;
  }
  const noun = symbols.length === 1 ? 'holding' : 'holdings';
  return `Excluded ${symbols.length} ${noun} with no price yet: ${symbols.join(', ')}`;
}

/**
 * True when a priced lot cannot convert into `targetCurrency` (no rate or
 * lookback older than 5 days). Same treatment as a missing rate (B10 / N33).
 */
async function hasPricedFxUnavailable(
  db: ToolDb,
  userId: string,
  targetCurrency: string,
  asOf: string,
): Promise<boolean> {
  const valueConverted = convertAmountSql(
    'h.shares * h.current_price',
    'h.currency',
    '$2::text',
    'COALESCE(sp.price_date, $3::date)',
  );
  const result = await db.query(
    `SELECT 1
       FROM holdings h
       LEFT JOIN LATERAL (
         SELECT p.price_date
           FROM security_prices p
          WHERE h.security_id IS NOT NULL
            AND p.security_id = h.security_id
          ORDER BY p.price_date DESC
          LIMIT 1
       ) sp ON true
      WHERE h.user_id = $1
        AND h.shares > 0
        AND h.current_price IS NOT NULL
        AND (${valueConverted}) IS NULL
      LIMIT 1`,
    [userId, targetCurrency, asOf],
  );
  return result.rows.length > 0;
}

async function pushFxUnavailableFootnote(
  db: ToolDb,
  userId: string,
  currencies: readonly string[],
  asOf: string,
  footnotes: string[],
): Promise<void> {
  if (footnotes.includes(FOOTNOTE_FX_UNAVAILABLE)) {
    return;
  }
  for (const currency of currencies) {
    if (await hasPricedFxUnavailable(db, userId, currency, asOf)) {
      footnotes.push(FOOTNOTE_FX_UNAVAILABLE);
      return;
    }
  }
}

/**
 * Label for a holdings_bar / dual-listed slice. When the same bare symbol
 * appears more than once in the ranked set, use the retryAs exchange suffix.
 */
const FOOTNOTE_BENCHMARK_DEPOSITS =
  'Net worth change includes deposits and withdrawals; not a like-for-like return.';
const FOOTNOTE_BENCHMARK_MISSING = 'Benchmark prices are unavailable for this range.';

const BENCHMARK_BY_CURRENCY = {
  USD: { market: 'US', symbol: 'SPY' },
  CAD: { market: 'CA', symbol: 'XIU' },
  INR: { market: 'IN', symbol: 'NIFTYBEES' },
} as const;

export { BENCHMARK_INDEX_BY_CURRENCY };

function barLabelFor(
  row: {
    symbol: string;
    securityId: number | null;
    market: string | null;
    exchange: string | null;
    currency: string | null;
  },
  symbolCounts: Map<string, number>,
): string {
  if (
    row.securityId == null &&
    (symbolCounts.get(row.symbol) ?? 0) > 1
  ) {
    return `${row.symbol} (${row.currency ?? 'UNK'})`;
  }
  if (
    row.securityId != null &&
    row.market != null &&
    (symbolCounts.get(row.symbol) ?? 0) > 1
  ) {
    const security: ResolvedSecurity = {
      securityId: row.securityId,
      symbol: row.symbol,
      market: row.market,
      exchange: row.exchange,
      name: null,
      currency: row.currency ?? 'USD',
    };
    return retryAsForSecurity(security);
  }
  return row.symbol;
}

function resolveRange(
  kind: ChartKind,
  range: ChartRange | undefined,
): { range: ChartRange | null; rangeOptions: ChartRange[] } {
  if (!isTimeSeries(kind)) {
    return { range: null, rangeOptions: [] };
  }
  return {
    range: range ?? '1M',
    rangeOptions: RANGE_OPTIONS,
  };
}

function finalize(
  partial: Omit<ChartPayload, 'chartId'> & { chartId?: string },
): ChartPayload {
  const chart: ChartPayload = {
    chartId: partial.chartId ?? randomUUID(),
    kind: partial.kind,
    type: partial.type,
    title: partial.title,
    range: partial.range,
    rangeOptions: partial.rangeOptions,
    params: partial.params,
    defaultCurrency: partial.defaultCurrency,
    series: partial.series,
    valueFormat: partial.valueFormat,
    asOf: partial.asOf,
    footnotes: partial.footnotes,
  };
  return ChartPayloadSchema.parse(chart);
}

async function buildNetWorthChart(
  db: ToolDb,
  ctx: ChartBuildContext,
  range: ChartRange,
): Promise<ChartBuildResult> {
  const asOf = await latestAsOf(db);
  const startDate = startDateForRange(range as HistoryRange, asOf);
  const footnotes: string[] = [];
  const series = emptySeries(DISPLAY_CURRENCIES);

  for (const currency of DISPLAY_CURRENCIES) {
    const result = await db.query(buildNetWorthHistorySql(), [
      ctx.userId,
      startDate,
      currency,
    ]);
    const dropped: string[] = [];
    for (const row of result.rows as Array<{
      date: string | Date;
      value: string | null;
      missing_fx: string | number;
    }>) {
      const date = toIsoDate(row.date);
      if (!date) continue;
      if (Number(row.missing_fx) > 0 || row.value == null) {
        dropped.push(date);
        continue;
      }
      series[currency]!.push({
        x: date,
        y: roundDisplay(row.value),
      });
    }
    const collapsed = collapseFxDropFootnotes(dropped);
    if (collapsed && !footnotes.includes(collapsed)) {
      footnotes.push(collapsed);
    }
  }

  if (
    startDate < NET_WORTH_SHARE_COUNT_CUTOFF ||
    series.CAD!.some((p) => p.x < NET_WORTH_SHARE_COUNT_CUTOFF)
  ) {
    footnotes.push(FOOTNOTE_NET_WORTH_SHARE_COUNTS);
  }

  const defaultCurrency = resolveDisplayCurrency(undefined, ctx);

  if (DISPLAY_CURRENCIES.every((c) => series[c]!.length === 0)) {
    footnotes.push('No net worth history found for this account.');
  }

  return {
    ok: true,
    chart: finalize({
      kind: 'net_worth',
      type: 'line',
      title: 'Net worth',
      range,
      rangeOptions: RANGE_OPTIONS,
      params: {},
      defaultCurrency,
      series,
      valueFormat: 'currency',
      asOf,
      footnotes,
    }),
  };
}

async function benchmarkCloses(
  db: ToolDb,
  market: string,
  symbol: string,
  startDate: string,
): Promise<Array<{ date: string; close: number }>> {
  const result = await db.query(
    `SELECT sp.price_date::text AS date, sp.close::float AS close
       FROM security_prices sp
       JOIN securities s ON s.id = sp.security_id
      WHERE s.market = $1
        AND s.symbol = $2
        AND sp.price_date >= $3::date
      ORDER BY sp.price_date`,
    [market, symbol, startDate],
  );
  return result.rows.flatMap((row) => {
    const rec = row as { date: string; close: number };
    if (!rec.date || !Number.isFinite(rec.close) || rec.close <= 0) return [];
    return [{ date: rec.date, close: rec.close }];
  });
}

function percentFromStart(value: number, start: number): number | null {
  if (!Number.isFinite(value) || !Number.isFinite(start) || start === 0) return null;
  return Math.round(((value / start) - 1) * 10000) / 100;
}

async function buildNetWorthVsBenchmarkChart(
  db: ToolDb,
  ctx: ChartBuildContext,
  range: ChartRange,
): Promise<ChartBuildResult> {
  const asOf = await latestAsOf(db);
  const startDate = startDateForRange(range as HistoryRange, asOf);
  const footnotes = [FOOTNOTE_BENCHMARK_DEPOSITS, FOOTNOTE_BENCHMARK_INDEX];
  const series = emptySeries(DISPLAY_CURRENCIES);
  const fxDropped: string[] = [];
  const startMismatchNotes = new Set<string>();
  let missingBenchmark = false;

  for (const currency of DISPLAY_CURRENCIES) {
    const result = await db.query(buildNetWorthHistorySql(), [
      ctx.userId,
      startDate,
      currency,
    ]);
    const points: Array<{ x: string; value: number }> = [];
    for (const row of result.rows as Array<{
      date: string | Date;
      value: string | null;
      missing_fx: string | number;
    }>) {
      const date = toIsoDate(row.date);
      if (!date) continue;
      if (Number(row.missing_fx) > 0 || row.value == null) {
        fxDropped.push(date);
        continue;
      }
      points.push({ x: date, value: Number(row.value) });
    }
    if (points.length === 0) continue;

    const portfolioStart = points[0]!.x;
    const benchmark = BENCHMARK_BY_CURRENCY[currency];
    const closes = await benchmarkCloses(
      db,
      benchmark.market,
      benchmark.symbol,
      startDate,
    );
    if (closes.length === 0) {
      missingBenchmark = true;
      const first = points[0]!.value;
      for (const point of points) {
        const y = percentFromStart(point.value, first);
        if (y == null) continue;
        series[currency]!.push({ x: point.x, y });
      }
      continue;
    }

    const benchmarkStart = closes[0]!.date;
    const commonStartPoint = points.find((point) =>
      closes.some((bar) => bar.date <= point.x),
    );
    if (!commonStartPoint) {
      missingBenchmark = true;
      const first = points[0]!.value;
      for (const point of points) {
        const y = percentFromStart(point.value, first);
        if (y == null) continue;
        series[currency]!.push({ x: point.x, y });
      }
      continue;
    }

    const commonStart = commonStartPoint.x;
    const aligned = points.filter((point) => point.x >= commonStart);
    const startValue = aligned[0]!.value;
    const startClose = [...closes].reverse().find((bar) => bar.date <= commonStart)
      ?.close;
    if (startClose == null) {
      missingBenchmark = true;
      continue;
    }

    if (portfolioStart !== benchmarkStart) {
      startMismatchNotes.add(
        footnoteBenchmarkHistoryStarts(
          benchmarkStart > portfolioStart ? benchmarkStart : commonStart,
        ),
      );
    }

    for (const point of aligned) {
      const y = percentFromStart(point.value, startValue);
      if (y == null) continue;
      const close = [...closes].reverse().find((bar) => bar.date <= point.x)?.close;
      const b =
        close != null ? percentFromStart(close, startClose) : null;
      series[currency]!.push(
        b == null ? { x: point.x, y } : { x: point.x, y, b },
      );
    }
  }

  // Page 5 / #40 B10: never drop FX-missing dates silently.
  if (fxDropped.length > 0 && !footnotes.includes(FOOTNOTE_FX_UNAVAILABLE)) {
    footnotes.push(FOOTNOTE_FX_UNAVAILABLE);
  }
  const collapsedFx = collapseFxDropFootnotes([...new Set(fxDropped)].sort());
  if (collapsedFx && !footnotes.includes(collapsedFx)) {
    footnotes.push(collapsedFx);
  }

  if (
    startDate < NET_WORTH_SHARE_COUNT_CUTOFF ||
    DISPLAY_CURRENCIES.some((currency) =>
      series[currency]!.some((point) => point.x < NET_WORTH_SHARE_COUNT_CUTOFF),
    )
  ) {
    footnotes.push(FOOTNOTE_NET_WORTH_SHARE_COUNTS);
  }

  for (const note of startMismatchNotes) {
    footnotes.push(note);
  }
  if (missingBenchmark) footnotes.push(FOOTNOTE_BENCHMARK_MISSING);
  if (DISPLAY_CURRENCIES.every((currency) => series[currency]!.length === 0)) {
    footnotes.push('No net worth history found for this account.');
  }

  return {
    ok: true,
    chart: finalize({
      kind: 'net_worth_vs_benchmark',
      type: 'line',
      title: 'Net worth vs benchmark',
      range,
      rangeOptions: RANGE_OPTIONS,
      params: {},
      defaultCurrency: resolveDisplayCurrency(undefined, ctx),
      series,
      valueFormat: 'percent',
      asOf,
      footnotes,
    }),
  };
}

async function buildHoldingPriceChart(
  db: ToolDb,
  input: ChartQuery,
  range: ChartRange,
): Promise<ChartBuildResult> {
  if (!input.symbol) {
    return {
      ok: false,
      status: 400,
      error: {
        code: 'INVALID_INPUT',
        message: 'holding_price requires symbol',
      },
    };
  }
  const resolved = await resolveSymbol(db, input.symbol);
  if (!resolved.ok) {
    const status = resolved.error.code === 'UNKNOWN_SYMBOL' ? 404 : 400;
    return {
      ok: false,
      status,
      error: {
        code: resolved.error.code,
        message: resolved.error.message,
        ...(resolved.error.options
          ? { options: resolved.error.options }
          : {}),
      },
    };
  }

  const today = todayUtc();
  const asOfAnchor = await db.query(
    `SELECT COALESCE(
       (SELECT MAX(price_date)::text FROM security_prices WHERE security_id = $1),
       $2::text
     ) AS d`,
    [resolved.security.securityId, today],
  );
  const asOf = String(
    (asOfAnchor.rows[0] as { d: string } | undefined)?.d ?? today,
  );
  const startDate = startDateForRange(range as HistoryRange, asOf);
  const result = await db.query(
    `SELECT price_date, close
       FROM security_prices
      WHERE security_id = $1
        AND price_date >= $2::date
        AND price_date <= $3::date
      ORDER BY price_date ASC`,
    [resolved.security.securityId, startDate, asOf],
  );

  const native = resolved.security.currency;
  const points: ChartPoint[] = (
    result.rows as Array<{ price_date: string | Date; close: string }>
  ).map((row) => ({
    x: toIsoDate(row.price_date) ?? String(row.price_date),
    y: roundDisplay(row.close),
  }));

  const footnotes: string[] = [];
  if (points.length === 0) {
    footnotes.push('No price history found for this symbol in the requested range.');
  }

  const retrySymbol = input.symbol.includes('.')
    ? input.symbol.trim().toUpperCase()
    : resolved.security.symbol;

  return {
    ok: true,
    chart: finalize({
      kind: 'holding_price',
      type: 'line',
      title: `${resolved.security.symbol} price`,
      range,
      rangeOptions: RANGE_OPTIONS,
      params: { symbol: retrySymbol },
      defaultCurrency: DisplayCurrencySchema.parse(native),
      series: { [native]: points },
      valueFormat: 'currency',
      asOf,
      footnotes,
    }),
  };
}

async function buildHoldingValueChart(
  db: ToolDb,
  ctx: ChartBuildContext,
  input: ChartQuery,
  range: ChartRange,
): Promise<ChartBuildResult> {
  if (!input.symbol) {
    return {
      ok: false,
      status: 400,
      error: {
        code: 'INVALID_INPUT',
        message: 'holding_value requires symbol',
      },
    };
  }
  const resolved = await resolveSymbol(db, input.symbol);
  if (!resolved.ok) {
    const status = resolved.error.code === 'UNKNOWN_SYMBOL' ? 404 : 400;
    return {
      ok: false,
      status,
      error: {
        code: resolved.error.code,
        message: resolved.error.message,
        ...(resolved.error.options
          ? { options: resolved.error.options }
          : {}),
      },
    };
  }

  const asOf = await latestAsOf(db);
  const startDate = startDateForRange(range as HistoryRange, asOf);
  const series = emptySeries(DISPLAY_CURRENCIES);
  const footnotes: string[] = [];

  const qtyResult = await db.query(
    `SELECT COALESCE(SUM(shares), 0)::text AS qty
       FROM holdings
      WHERE user_id = $1
        AND security_id = $2
        AND shares > 0`,
    [ctx.userId, resolved.security.securityId],
  );
  const qty = Number((qtyResult.rows[0] as { qty: string }).qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    footnotes.push('No holdings found for this symbol.');
    const defaultCurrency = resolveDisplayCurrency(undefined, ctx);
    return {
      ok: true,
      chart: finalize({
        kind: 'holding_value',
        type: 'line',
        title: `${resolved.security.symbol} value`,
        range,
        rangeOptions: RANGE_OPTIONS,
        params: {
          symbol: input.symbol.includes('.')
            ? input.symbol.trim().toUpperCase()
            : resolved.security.symbol,
        },
        defaultCurrency,
        series,
        valueFormat: 'currency',
        asOf,
        footnotes,
      }),
    };
  }

  const native = resolved.security.currency;
  for (const currency of DISPLAY_CURRENCIES) {
    const valueExpr = convertAmountSql(
      `$4::numeric * sp.close`,
      '$5::text',
      '$3::text',
      'sp.price_date',
    );
    const result = await db.query(
      `SELECT sp.price_date AS d, ${valueExpr} AS value
         FROM security_prices sp
        WHERE sp.security_id = $1
          AND sp.price_date >= $2::date
          AND sp.price_date <= (SELECT MAX(price_date) FROM security_prices WHERE security_id = $1)
        ORDER BY sp.price_date ASC`,
      [resolved.security.securityId, startDate, currency, qty, native],
    );
    const dropped: string[] = [];
    for (const row of result.rows as Array<{
      d: string | Date;
      value: string | null;
    }>) {
      const date = toIsoDate(row.d);
      if (!date) continue;
      if (row.value == null) {
        dropped.push(date);
        continue;
      }
      series[currency]!.push({ x: date, y: roundDisplay(row.value) });
    }
    const collapsed = collapseFxDropFootnotes(dropped);
    if (collapsed && !footnotes.includes(collapsed)) {
      footnotes.push(collapsed);
    }
  }

  const defaultCurrency = resolveDisplayCurrency(undefined, ctx);

  return {
    ok: true,
    chart: finalize({
      kind: 'holding_value',
      type: 'line',
      title: `${resolved.security.symbol} value`,
      range,
      rangeOptions: RANGE_OPTIONS,
      params: {
        symbol: input.symbol.includes('.')
          ? input.symbol.trim().toUpperCase()
          : resolved.security.symbol,
      },
      defaultCurrency,
      series,
      valueFormat: 'currency',
      asOf,
      footnotes,
    }),
  };
}

/**
 * SQL group key: security_id when linked (N32).
 * Null security_id groups by (symbol, currency) so the same raw symbol
 * in two currencies stays two bars (N37).
 */
const HOLDING_GROUP_KEY_SQL =
  `CASE WHEN h.security_id IS NOT NULL THEN h.security_id::text ELSE 'sym:' || h.symbol || ':' || h.currency END`;

type HoldingGroupMeta = {
  groupKey: string;
  securityId: number | null;
  symbol: string;
  market: string | null;
  exchange: string | null;
  currency: string | null;
};

function labelsForHoldingGroups(rows: HoldingGroupMeta[]): Map<string, string> {
  const symbolCounts = new Map<string, number>();
  for (const row of rows) {
    symbolCounts.set(row.symbol, (symbolCounts.get(row.symbol) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const row of rows) {
    labels.set(row.groupKey, barLabelFor(row, symbolCounts));
  }
  return labels;
}

async function buildAllocationChart(
  db: ToolDb,
  ctx: ChartBuildContext,
  groupBy: ChartGroupBy,
): Promise<ChartBuildResult> {
  const asOf = await latestAsOf(db);
  const footnotes: string[] = [];
  const series = emptySeries(DISPLAY_CURRENCIES);

  if (groupBy === 'holding') {
    // N34: same security_id grouping + dual-listed labels as holdings_bar.
    for (const currency of DISPLAY_CURRENCIES) {
      const valueConverted = convertAmountSql(
        'h.shares * h.current_price',
        'h.currency',
        '$2::text',
        'COALESCE(sp.price_date, $3::date)',
      );
      const result = await db.query(
        `SELECT
           ${HOLDING_GROUP_KEY_SQL} AS group_key,
           MIN(h.security_id) AS security_id,
           MIN(h.symbol) AS symbol,
           MIN(s.market) AS market,
           MIN(s.exchange) AS exchange,
           MIN(COALESCE(s.currency, h.currency)) AS currency,
           SUM(CASE WHEN h.current_price IS NULL THEN NULL
                    ELSE ${valueConverted} END)::text AS value
         FROM holdings h
         LEFT JOIN securities s ON s.id = h.security_id
         LEFT JOIN LATERAL (
           SELECT p.price_date
             FROM security_prices p
            WHERE h.security_id IS NOT NULL
              AND p.security_id = h.security_id
            ORDER BY p.price_date DESC
            LIMIT 1
         ) sp ON true
        WHERE h.user_id = $1
          AND h.shares > 0
        GROUP BY ${HOLDING_GROUP_KEY_SQL}
       HAVING SUM(CASE WHEN h.current_price IS NULL THEN NULL
                       ELSE ${valueConverted} END) IS NOT NULL
        ORDER BY SUM(CASE WHEN h.current_price IS NULL THEN NULL
                          ELSE ${valueConverted} END) DESC,
                 MIN(h.symbol) ASC`,
        [ctx.userId, currency, asOf],
      );

      const metas: HoldingGroupMeta[] = (
        result.rows as Array<{
          group_key: string;
          security_id: string | number | null;
          symbol: string;
          market: string | null;
          exchange: string | null;
          currency: string | null;
          value: string;
        }>
      ).map((row) => ({
        groupKey: row.group_key,
        securityId:
          row.security_id == null || row.security_id === ''
            ? null
            : Number(row.security_id),
        symbol: row.symbol,
        market: row.market,
        exchange: row.exchange,
        currency: row.currency,
      }));
      const labels = labelsForHoldingGroups(metas);
      const slices = collapsePieSlices(
        (result.rows as Array<{ group_key: string; value: string }>).map(
          (row) => ({
            key: labels.get(row.group_key) ?? row.group_key,
            value: Number(row.value),
          }),
        ),
      );
      series[currency] = slices.map((s) => ({
        x: s.key,
        y: roundDisplay(s.value),
      }));
    }
  } else {
    const groupExpr = (() => {
      switch (groupBy) {
        case 'currency':
          return 'h.currency';
        case 'sector':
          return holdingSectorSql('h');
        case 'account_type':
          return holdingAccountTypeLabelSql('h', 'pa');
        default: {
          // `holding` is handled above; keep exhaustiveness.
          const _exhaustive: never = groupBy;
          throw new Error(`Unknown groupBy: ${String(_exhaustive)}`);
        }
      }
    })();

    for (const currency of DISPLAY_CURRENCIES) {
      const valueConverted = convertAmountSql(
        'h.shares * h.current_price',
        'h.currency',
        '$2::text',
        'COALESCE(sp.price_date, $3::date)',
      );
      const result = await db.query(
        `SELECT key, SUM(value_converted)::text AS value
           FROM (
             SELECT
               ${groupExpr} AS key,
               CASE WHEN h.current_price IS NULL THEN NULL
                    ELSE ${valueConverted} END AS value_converted
             FROM holdings h
             LEFT JOIN plaid_accounts pa ON pa.id = h.plaid_account_id
             LEFT JOIN LATERAL (
               SELECT p.close, p.prev_close, p.price_date
                 FROM security_prices p
                WHERE h.security_id IS NOT NULL
                  AND p.security_id = h.security_id
                ORDER BY p.price_date DESC
                LIMIT 1
             ) sp ON true
            WHERE h.user_id = $1
              AND h.shares > 0
           ) raw
          WHERE value_converted IS NOT NULL
          GROUP BY key
          ORDER BY SUM(value_converted) DESC, key ASC`,
        [ctx.userId, currency, asOf],
      );

      const slices = collapsePieSlices(
        (result.rows as Array<{ key: string; value: string }>).map((row) => ({
          key: String(row.key),
          value: Number(row.value),
        })),
      );
      series[currency] = slices.map((s) => ({
        x: s.key,
        y: roundDisplay(s.value),
      }));
    }
  }

  if (DISPLAY_CURRENCIES.every((c) => series[c]!.length === 0)) {
    footnotes.push('No holdings found for this account.');
  }
  // B10: priced lots with null FX in any display currency → footnote.
  await pushFxUnavailableFootnote(
    db,
    ctx.userId,
    DISPLAY_CURRENCIES,
    asOf,
    footnotes,
  );
  const missingPrice = await missingPriceFootnote(db, ctx.userId);
  if (missingPrice) {
    footnotes.push(missingPrice);
  }
  if (
    groupBy === 'sector' &&
    DISPLAY_CURRENCIES.some((c) => series[c]!.some((p) => p.x === unclassifiedSector()))
  ) {
    footnotes.push(FOOTNOTE_SECTOR_UNCLASSIFIED);
  }

  const defaultCurrency = resolveDisplayCurrency(undefined, ctx);

  const titleByGroup: Record<ChartGroupBy, string> = {
    currency: 'Allocation by currency',
    sector: 'Allocation by sector',
    account_type: 'Allocation by account type',
    holding: 'Allocation by holding',
  };

  return {
    ok: true,
    chart: finalize({
      kind: 'allocation',
      type: 'pie',
      title: titleByGroup[groupBy],
      range: null,
      rangeOptions: [],
      params: { groupBy },
      defaultCurrency,
      series,
      valueFormat: 'currency',
      asOf,
      footnotes,
    }),
  };
}

type RankedHoldingBar = {
  groupKey: string;
  securityId: number | null;
  symbol: string;
  market: string | null;
  exchange: string | null;
  currency: string | null;
  label: string;
};

async function buildHoldingsBarChart(
  db: ToolDb,
  ctx: ChartBuildContext,
): Promise<ChartBuildResult> {
  const asOf = await latestAsOf(db);
  // GET /chart has no displayCurrency — ranks in CAD (Lead). Tool uses ctx.
  const defaultCurrency = resolveDisplayCurrency(undefined, ctx);
  const footnotes: string[] = [];
  const series = emptySeries(DISPLAY_CURRENCIES);

  // Rank by display-currency value. Group by security_id only (N32) — use
  // MIN(symbol/…) so lots that share a security_id never double-count.
  const rankValue = convertAmountSql(
    'h.shares * h.current_price',
    'h.currency',
    '$2::text',
    'COALESCE(sp.price_date, $3::date)',
  );
  const ranked = await db.query(
    `SELECT group_key, security_id, symbol, market, exchange, currency, value_converted
       FROM (
         SELECT
           ${HOLDING_GROUP_KEY_SQL} AS group_key,
           MIN(h.security_id) AS security_id,
           MIN(h.symbol) AS symbol,
           MIN(s.market) AS market,
           MIN(s.exchange) AS exchange,
           MIN(COALESCE(s.currency, h.currency)) AS currency,
           SUM(CASE WHEN h.current_price IS NULL THEN NULL
                    ELSE ${rankValue} END) AS value_converted
         FROM holdings h
         LEFT JOIN securities s ON s.id = h.security_id
         LEFT JOIN LATERAL (
           SELECT p.price_date
             FROM security_prices p
            WHERE h.security_id IS NOT NULL
              AND p.security_id = h.security_id
            ORDER BY p.price_date DESC
            LIMIT 1
         ) sp ON true
        WHERE h.user_id = $1
          AND h.shares > 0
        GROUP BY ${HOLDING_GROUP_KEY_SQL}
       ) t
      WHERE value_converted IS NOT NULL
      ORDER BY value_converted DESC, symbol ASC, group_key ASC
      LIMIT ${HOLDINGS_BAR_TOP_N}`,
    [ctx.userId, defaultCurrency, asOf],
  );

  const rawRows = ranked.rows as Array<{
    group_key: string;
    security_id: string | number | null;
    symbol: string;
    market: string | null;
    exchange: string | null;
    currency: string | null;
  }>;

  const metas: HoldingGroupMeta[] = rawRows.map((row) => ({
    groupKey: row.group_key,
    securityId:
      row.security_id == null || row.security_id === ''
        ? null
        : Number(row.security_id),
    symbol: row.symbol,
    market: row.market,
    exchange: row.exchange,
    currency: row.currency,
  }));
  const labels = labelsForHoldingGroups(metas);

  const bars: RankedHoldingBar[] = metas.map((meta) => ({
    ...meta,
    label: labels.get(meta.groupKey) ?? meta.symbol,
  }));

  // B10: priced lot with null FX in the ranking currency (EUR / stale rate).
  await pushFxUnavailableFootnote(
    db,
    ctx.userId,
    [defaultCurrency],
    asOf,
    footnotes,
  );
  const missingPrice = await missingPriceFootnote(db, ctx.userId);
  if (missingPrice) {
    footnotes.push(missingPrice);
  }

  if (bars.length === 0) {
    footnotes.push('No holdings found for this account.');
  } else {
    const groupKeys = bars.map((b) => b.groupKey);
    let droppedFx = false;
    for (const currency of DISPLAY_CURRENCIES) {
      const valueConverted = convertAmountSql(
        'h.shares * h.current_price',
        'h.currency',
        '$2::text',
        'COALESCE(sp.price_date, $3::date)',
      );
      const result = await db.query(
        `SELECT ${HOLDING_GROUP_KEY_SQL} AS group_key,
                SUM(CASE WHEN h.current_price IS NULL THEN NULL
                         ELSE ${valueConverted} END)::text AS value
           FROM holdings h
           LEFT JOIN LATERAL (
             SELECT p.price_date
               FROM security_prices p
              WHERE h.security_id IS NOT NULL
                AND p.security_id = h.security_id
              ORDER BY p.price_date DESC
              LIMIT 1
           ) sp ON true
          WHERE h.user_id = $1
            AND h.shares > 0
            AND ${HOLDING_GROUP_KEY_SQL} = ANY($4::text[])
          GROUP BY ${HOLDING_GROUP_KEY_SQL}`,
        [ctx.userId, currency, asOf, groupKeys],
      );
      const byKey = new Map(
        (result.rows as Array<{ group_key: string; value: string | null }>).map(
          (r) => [r.group_key, r.value == null ? null : Number(r.value)],
        ),
      );
      // N33: never coerce missing FX to 0 — omit the bar and footnote (page 5).
      const points: ChartPoint[] = [];
      for (const bar of bars) {
        const raw = byKey.get(bar.groupKey);
        if (raw == null || !Number.isFinite(raw)) {
          droppedFx = true;
          continue;
        }
        points.push({ x: bar.label, y: roundDisplay(raw) });
      }
      series[currency] = points;
    }
    if (droppedFx && !footnotes.includes(FOOTNOTE_FX_UNAVAILABLE)) {
      footnotes.push(FOOTNOTE_FX_UNAVAILABLE);
    }
  }

  return {
    ok: true,
    chart: finalize({
      kind: 'holdings_bar',
      type: 'bar',
      title: 'Top holdings by value',
      range: null,
      rangeOptions: [],
      params: {},
      defaultCurrency,
      series,
      valueFormat: 'currency',
      asOf,
      footnotes,
    }),
  };
}

async function buildFxRateChart(
  db: ToolDb,
  input: ChartQuery,
  range: ChartRange,
): Promise<ChartBuildResult> {
  if (!input.symbol) {
    return {
      ok: false,
      status: 400,
      error: {
        code: 'INVALID_INPUT',
        message: 'fx_rate requires symbol as BASE/QUOTE (e.g. USD/INR)',
      },
    };
  }
  const pair = parseFxPair(input.symbol);
  if (!pair.ok) {
    return {
      ok: false,
      status: 400,
      error: { code: 'INVALID_INPUT', message: pair.message },
    };
  }

  const asOf = await latestAsOf(db);
  const startDate = startDateForRange(range as HistoryRange, asOf);
  const rateExpr = fxRateSql('$1::text', '$2::text', 'd::date');
  const result = await db.query(
    `SELECT d::date AS rate_date, ${rateExpr} AS rate
       FROM generate_series($3::date, $4::date, INTERVAL '1 day') AS d
      WHERE EXTRACT(ISODOW FROM d) < 6
      ORDER BY d`,
    [pair.base, pair.quote, startDate, asOf],
  );

  const points: ChartPoint[] = [];
  const dropped: string[] = [];
  for (const row of result.rows as Array<{
    rate_date: string | Date;
    rate: string | null;
  }>) {
    const date = toIsoDate(row.rate_date);
    if (!date) continue;
    if (row.rate == null) {
      dropped.push(date);
      continue;
    }
    points.push({ x: date, y: Number(row.rate) });
  }

  const footnotes: string[] = [];
  const collapsed = collapseFxDropFootnotes(dropped);
  if (collapsed) footnotes.push(collapsed);
  if (points.length === 0) {
    footnotes.push('No FX rates found for the requested pair and range.');
  }

  const resolvedPair = `${pair.base}/${pair.quote}`;
  return {
    ok: true,
    chart: finalize({
      kind: 'fx_rate',
      type: 'line',
      title: `${resolvedPair} rate`,
      range,
      rangeOptions: RANGE_OPTIONS,
      params: { symbol: resolvedPair },
      defaultCurrency: pair.quote,
      series: { [pair.quote]: points },
      valueFormat: 'currency',
      asOf,
      footnotes,
    }),
  };
}

/**
 * Build a ChartPayload for the given query. Always runs inside READ ONLY + timeout.
 */
export async function buildChart(
  input: ChartQuery,
  ctx: ChartBuildContext,
): Promise<ChartBuildResult> {
  // Spending charts have their own loaders (and their own read-only transaction).
  if (isSpendingChartKind(input.kind)) {
    return buildSpendingChart(input.kind, input, ctx);
  }
  return withReadOnlyTx(ctx.db, async (db) => {
    const kind = input.kind;
    const { range } = resolveRange(kind, input.range);

    switch (kind) {
      case 'net_worth':
        return buildNetWorthChart(db, ctx, range!);
      case 'net_worth_vs_benchmark':
        return buildNetWorthVsBenchmarkChart(db, ctx, range!);
      case 'holding_price':
        return buildHoldingPriceChart(db, input, range!);
      case 'holding_value':
        return buildHoldingValueChart(db, ctx, input, range!);
      case 'allocation': {
        if (!input.groupBy) {
          return {
            ok: false,
            status: 400,
            error: {
              code: 'INVALID_INPUT',
              message:
                'allocation requires groupBy (currency|sector|account_type|holding)',
            },
          };
        }
        return buildAllocationChart(db, ctx, input.groupBy);
      }
      case 'holdings_bar':
        return buildHoldingsBarChart(db, ctx);
      case 'fx_rate':
        return buildFxRateChart(db, input, range!);
      case 'spending_by_category':
      case 'spending_by_merchant':
      case 'spending_trend':
        // Handled above; kept so the switch stays exhaustive.
        return buildSpendingChart(kind, input, ctx);
      default: {
        const _exhaustive: never = kind;
        return {
          ok: false,
          status: 400,
          error: {
            code: 'INVALID_INPUT',
            message: `Unknown chart kind: ${String(_exhaustive)}`,
          },
        };
      }
    }
  });
}

/** Point count across all series keys (for the model-facing compact result). */
export function chartPointCount(chart: ChartPayload): number {
  let max = 0;
  for (const points of Object.values(chart.series)) {
    if (points.length > max) max = points.length;
  }
  return max;
}
