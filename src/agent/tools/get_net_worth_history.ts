/**
 * get_net_worth_history — port of analytics.getNetWorthHistory to TypeScript
 * with per-day FX via the shared 5-day fx_rates helper. JS model is untouched.
 */
import { z } from 'zod';
import { DisplayCurrencySchema } from '../contract.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { toolResult } from './result.js';
import { resolveDisplayCurrency } from './shared/currency.js';
import { todayUtc } from './shared/dates.js';
import { downsampleSeries } from './shared/downsample.js';
import { collapseFxDropFootnotes } from '../charts/footnotes.js';
import {
  FOOTNOTE_NET_WORTH_SHARE_COUNTS,
  NET_WORTH_SHARE_COUNT_CUTOFF,
  roundDisplay,
  toIsoDate,
} from './shared/footnotes.js';
import { fxRateSql } from './shared/fx.js';
import {
  HISTORY_RANGE_VALUES,
  startDateForRange,
  type HistoryRange,
} from './shared/range.js';
import { withReadOnlyTx } from './shared/readOnly.js';

export const getNetWorthHistoryInput = z
  .object({
    range: z.enum(HISTORY_RANGE_VALUES),
    currency: DisplayCurrencySchema.optional(),
  })
  .strict();

export type GetNetWorthHistoryInput = z.infer<typeof getNetWorthHistoryInput>;

type NetWorthSqlRow = {
  date: string | Date;
  value: string | null;
  estimated: boolean | string;
  missing_fx: string | number;
};

const EMPTY_MESSAGE = 'No net worth history found for this account.';

/**
 * Positions over time: shares today minus Plaid transactions after each day;
 * holdings with no price series carried at their stored value; nightly
 * snapshots on their days. Rules are documented on the JS copy.
 * Identical copy of NET_WORTH_POSITIONS_SQL in src/database/models/analytics.js
 * (the agent's tsconfig cannot import it); a test checks they match.
 */
export const NET_WORTH_POSITIONS_SQL = `
held AS (
  SELECT h.id AS holding_id, h.plaid_account_id AS acct, h.security_id,
         COALESCE(h.broker_source, '') AS src, h.currency, h.shares, h.symbol, h.isin,
         COALESCE(h.current_value, h.shares * h.current_price) AS carried,
         (s.id IS NOT NULL AND s.is_active AND s.currency = h.currency
          AND EXISTS (SELECT 1 FROM security_prices p WHERE p.security_id = s.id)) AS priced
  FROM holdings h
  LEFT JOIN securities s ON s.id = h.security_id
  WHERE h.user_id = $1 AND h.shares > 0
),
cur AS (
  SELECT acct, security_id, currency, SUM(shares) AS shares, array_agg(DISTINCT src) AS srcs
  FROM held
  WHERE priced
  GROUP BY acct, security_id, currency
),
flat AS (
  SELECT acct, security_id, src, currency, carried AS value
  FROM held
  WHERE NOT priced AND carried IS NOT NULL
),
tx AS (
  SELECT t.plaid_account_id AS acct,
         COALESCE(t.security_id, hh.security_id) AS security_id,
         t.trade_date, t.quantity
  FROM investment_transactions t
  LEFT JOIN LATERAL (
    SELECT h.security_id FROM holdings h
    WHERE h.user_id = t.user_id AND h.broker_source = 'plaid'
      AND h.plaid_account_id = t.plaid_account_id AND h.symbol = t.symbol
      AND h.security_id IS NOT NULL
    LIMIT 1
  ) hh ON true
  WHERE t.user_id = $1 AND t.quantity <> 0 AND t.trade_date > $2::date
),
keys AS (
  SELECT acct, security_id, currency, srcs FROM cur
  UNION
  SELECT tx.acct, tx.security_id, s.currency, NULL::text[]
  FROM tx JOIN securities s ON s.id = tx.security_id
  WHERE s.is_active
    AND NOT EXISTS (SELECT 1 FROM cur c WHERE c.acct = tx.acct AND c.security_id = tx.security_id)
    AND NOT EXISTS (SELECT 1 FROM flat f WHERE f.acct = tx.acct AND f.security_id = tx.security_id)
),
cov AS (
  SELECT pa.id AS acct, pi.investment_tx_since AS since
  FROM plaid_accounts pa
  JOIN plaid_items pi ON pi.id = pa.plaid_item_id
  WHERE pi.user_id = $1 AND pi.investment_tx_since IS NOT NULL
),
snap AS (
  SELECT snapshot_date AS d, currency, market_value AS value
  FROM portfolio_snapshots
  WHERE user_id = $1 AND snapshot_date >= $2::date
),
known AS (
  SELECT DISTINCT hs.snapshot_date AS d, hs.plaid_account_id AS acct, COALESCE(hs.broker_source, '') AS src
  FROM holding_snapshots hs
  WHERE hs.user_id = $1 AND hs.snapshot_date >= $2::date
),
days AS (
  SELECT DISTINCT sp.price_date AS d
  FROM security_prices sp
  WHERE sp.security_id IN (SELECT security_id FROM keys)
    AND sp.price_date >= $2::date
  UNION
  SELECT d FROM snap
  UNION
  SELECT g::date
  FROM generate_series($2::date, CURRENT_DATE, interval '1 day') g
  WHERE EXTRACT(ISODOW FROM g) < 6
    AND NOT EXISTS (SELECT 1 FROM keys)
    AND EXISTS (SELECT 1 FROM flat)
),
pos AS (
  SELECT days.d, k.acct, k.srcs, k.security_id, k.currency,
         GREATEST(COALESCE(c.shares, 0) - COALESCE((
           SELECT SUM(tx.quantity) FROM tx
           WHERE tx.acct = k.acct AND tx.security_id = k.security_id AND tx.trade_date > days.d
         ), 0), 0) AS shares,
         (cov.since IS NULL OR days.d < cov.since) AS estimated
  FROM days
  CROSS JOIN keys k
  LEFT JOIN cur c ON c.acct IS NOT DISTINCT FROM k.acct AND c.security_id = k.security_id
  LEFT JOIN cov ON cov.acct = k.acct
),
val AS (
  SELECT pos.d, pos.acct, pos.srcs, pos.currency,
         pos.shares * COALESCE(px.before, px.after) AS value,
         (pos.estimated OR px.before IS NULL) AS estimated
  FROM pos
  CROSS JOIN LATERAL (
    SELECT (SELECT p.close FROM security_prices p
             WHERE p.security_id = pos.security_id AND p.price_date <= pos.d
             ORDER BY p.price_date DESC LIMIT 1) AS before,
           (SELECT p.close FROM security_prices p
             WHERE p.security_id = pos.security_id AND p.price_date > pos.d
             ORDER BY p.price_date ASC LIMIT 1) AS after
  ) px
  WHERE pos.shares > 0 AND COALESCE(px.before, px.after) IS NOT NULL
  UNION ALL
  SELECT days.d, f.acct, ARRAY[f.src], f.currency, f.value, true
  FROM days CROSS JOIN flat f
),
est AS (
  SELECT d, currency, SUM(value) AS value, bool_or(estimated) AS estimated
  FROM val
  GROUP BY d, currency
),
late AS (
  SELECT v.d, v.currency, SUM(v.value) AS value
  FROM val v
  WHERE v.d IN (SELECT d FROM snap)
    AND EXISTS (SELECT 1 FROM known k WHERE k.d = v.d)
    AND NOT EXISTS (
      SELECT 1 FROM known k
      WHERE k.d = v.d
        AND CASE WHEN v.acct IS NOT NULL THEN k.acct = v.acct
                 ELSE k.acct IS NULL AND k.src = ANY(v.srcs) END
    )
  GROUP BY v.d, v.currency
),
proof AS (
  SELECT src, isin, MIN(d) AS since, array_remove(array_agg(DISTINCT amfi), NULL) AS amfi
  FROM (
    SELECT 'cas' AS src, isin, as_of AS d, amfi_code AS amfi
    FROM cas_positions WHERE user_id = $1 AND isin IS NOT NULL AND units > 0
    UNION ALL
    SELECT 'cas', isin, txn_date, NULL
    FROM mf_transactions WHERE user_id = $1 AND (balance > 0 OR (balance IS NULL AND units > 0))
  ) e
  GROUP BY src, isin
),
missed AS (
  SELECT sd.d, h.currency,
         SUM(COALESCE(CASE WHEN h.priced THEN h.shares * COALESCE(
           (SELECT p.close FROM security_prices p
             WHERE p.security_id = h.security_id AND p.price_date <= sd.d
             ORDER BY p.price_date DESC LIMIT 1),
           (SELECT p.close FROM security_prices p
             WHERE p.security_id = h.security_id AND p.price_date > sd.d
             ORDER BY p.price_date ASC LIMIT 1)) END, h.carried)) AS value
  FROM (SELECT DISTINCT d FROM snap) sd
  JOIN held h ON h.acct IS NULL
  JOIN proof ON proof.src = h.src AND proof.isin = h.isin AND proof.since <= sd.d
  WHERE EXISTS (SELECT 1 FROM known k WHERE k.d = sd.d AND k.acct IS NULL AND k.src = h.src)
    AND NOT EXISTS (
      SELECT 1 FROM holding_snapshots hs
      WHERE hs.user_id = $1 AND hs.snapshot_date = sd.d AND hs.plaid_account_id IS NULL
        AND COALESCE(hs.broker_source, '') = h.src
        AND (hs.security_id = h.security_id
             OR hs.symbol IN (h.symbol, h.isin, 'MF:' || h.isin, 'BOND:' || h.isin)
             OR hs.symbol IN (SELECT 'MF:' || code FROM unnest(proof.amfi) AS code))
    )
  GROUP BY sd.d, h.currency
),
nw AS (
  SELECT d, currency, value, CASE WHEN estimated THEN 'estimated' ELSE 'rebuilt' END AS kind
  FROM est
  WHERE d NOT IN (SELECT d FROM snap)
  UNION ALL
  SELECT d, currency, value, 'actual' FROM snap
  UNION ALL
  SELECT d, currency, value, 'estimated' FROM late
  UNION ALL
  SELECT d, currency, value, 'estimated' FROM missed WHERE value IS NOT NULL
)`;

/**
 * Core SQL port of analytics.getNetWorthHistory, with FX via fxRateSql
 * (same-currency=1, ≤5-day lookback, else NULL → dropped).
 */
export function buildNetWorthHistorySql(): string {
  // Rate from holding currency → target on day d (NULL when unavailable).
  // Cast $3: Postgres cannot infer types inside the CASE/subquery tree.
  const rateToTarget = fxRateSql('m.currency', '$3::text', 'm.d');

  return `
WITH ${NET_WORTH_POSITIONS_SQL.trim()},
merged AS (
  SELECT d, currency, value, (kind = 'estimated') AS estimated FROM nw
),
converted AS (
  SELECT m.d, m.estimated, m.currency, m.value,
         ${rateToTarget} AS fx_rate
  FROM merged m
)
SELECT d AS date,
       SUM(value * fx_rate) AS value,
       bool_or(estimated) AS estimated,
       count(*) FILTER (WHERE fx_rate IS NULL) AS missing_fx
FROM converted
GROUP BY d
ORDER BY d
`;
}

async function handleGetNetWorthHistory(
  input: GetNetWorthHistoryInput,
  ctx: ToolContext,
): Promise<unknown> {
  const currency = resolveDisplayCurrency(input.currency, ctx);

  return withReadOnlyTx(ctx.db, async (db) => {
    const today = todayUtc();
    const asOfAnchor = await db.query(
      `SELECT COALESCE(
         (SELECT MAX(sp.price_date)::text
            FROM security_prices sp
            JOIN holdings h ON h.security_id = sp.security_id
           WHERE h.user_id = $1 AND h.shares > 0),
         (SELECT MAX(snapshot_date)::text
            FROM portfolio_snapshots WHERE user_id = $1),
         $2::text
       ) AS d`,
      [ctx.userId, today],
    );
    const asOf = String(
      (asOfAnchor.rows[0] as { d: string } | undefined)?.d ?? today,
    );

    const range = input.range as HistoryRange;
    const startDate = startDateForRange(range, asOf);

    const result = await db.query(buildNetWorthHistorySql(), [
      ctx.userId,
      startDate,
      currency,
    ]);

    const footnotes: string[] = [];
    const droppedFxDates: string[] = [];
    const points: Array<{ date: string; value: number; estimated: boolean }> =
      [];

    for (const row of result.rows as NetWorthSqlRow[]) {
      const date = toIsoDate(row.date);
      if (!date) continue;
      const missingFx = Number(row.missing_fx) || 0;
      if (missingFx > 0 || row.value == null) {
        droppedFxDates.push(date);
        continue;
      }
      const value = Number(row.value);
      if (!Number.isFinite(value)) {
        continue;
      }
      const estimated =
        row.estimated === true ||
        row.estimated === 't' ||
        row.estimated === 'true';
      points.push({ date, value: roundDisplay(value), estimated });
    }

    const collapsed = collapseFxDropFootnotes(droppedFxDates);
    if (collapsed) {
      footnotes.push(collapsed);
    }

    if (
      points.some((p) => p.date < NET_WORTH_SHARE_COUNT_CUTOFF) ||
      startDate < NET_WORTH_SHARE_COUNT_CUTOFF
    ) {
      footnotes.push(FOOTNOTE_NET_WORTH_SHARE_COUNTS);
    }

    if (points.length === 0) {
      return {
        ...toolResult([], { asOf, currency }),
        range,
        message: EMPTY_MESSAGE,
        ...(footnotes.length > 0 ? { footnotes } : {}),
      };
    }

    const { points: sampledPoints, sampled } = downsampleSeries(points);
    return {
      ...toolResult(sampledPoints, { asOf, currency }),
      range,
      ...(sampled ? { sampled: true as const } : {}),
      ...(footnotes.length > 0 ? { footnotes: [...new Set(footnotes)] } : {}),
    };
  });
}

export const getNetWorthHistoryTool: ToolDefinition<
  typeof getNetWorthHistoryInput
> = {
  name: 'get_net_worth_history',
  label: TOOL_LABELS.get_net_worth_history,
  input: getNetWorthHistoryInput,
  handler: handleGetNetWorthHistory,
};
