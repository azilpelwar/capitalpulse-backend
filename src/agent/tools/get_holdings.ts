/**
 * get_holdings — per-holding rows with FX conversion, filters, and sortBy.
 */
import { z } from 'zod';
import { DisplayCurrencySchema } from '../contract.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { toolResult } from './result.js';
import { holdingCostKnownSql, holdingSectorSql } from './shared/classification.js';
import { resolveDisplayCurrency } from './shared/currency.js';
import { convertAmountSql } from './shared/fx.js';
import { todayUtc } from './shared/dates.js';
import {
  FOOTNOTE_COST_BASIS_UNAVAILABLE,
  FOOTNOTE_FX_UNAVAILABLE,
  roundDisplayOrNull,
  toIsoDate,
} from './shared/footnotes.js';
import { withReadOnlyTx } from './shared/readOnly.js';
import { resolveSymbol } from './shared/symbols.js';

const SortBySchema = z.enum(['value', 'gain', 'gainPct', 'dayChange']);

export const getHoldingsInput = z
  .object({
    currency: DisplayCurrencySchema.optional(),
    accountId: z.union([z.string(), z.number()]).optional(),
    nativeCurrency: DisplayCurrencySchema.optional(),
    symbol: z.string().min(1).optional(),
    sector: z.string().min(1).optional(),
    sortBy: SortBySchema.optional(),
    limit: z.number().int().positive().max(50).optional(),
  })
  .strict();

export type GetHoldingsInput = z.infer<typeof getHoldingsInput>;

type HoldingSqlRow = {
  symbol: string;
  name: string | null;
  quantity: string;
  price: string | null;
  native_currency: string;
  value_native: string | null;
  value_converted: string | null;
  cost_basis_native: string | null;
  cost_basis_converted: string | null;
  gain_converted: string | null;
  gain_pct: string | null;
  day_change_converted: string | null;
  sector: string;
  as_of: string | Date | null;
  cost_unavailable: boolean;
  missing_price: boolean;
};

const EMPTY_MESSAGE = 'No holdings found for this account.';

async function handleGetHoldings(
  input: GetHoldingsInput,
  ctx: ToolContext,
): Promise<unknown> {
  const currency = resolveDisplayCurrency(input.currency, ctx);

  return withReadOnlyTx(ctx.db, async (db) => {
    let securityIdFilter: number | null = null;
    if (input.symbol !== undefined) {
      const resolved = await resolveSymbol(db, input.symbol);
      if (!resolved.ok) {
        return { error: resolved.error };
      }
      securityIdFilter = resolved.security.securityId;
    }

    const today = todayUtc();
    const asOfAnchor = await db.query(
      `SELECT COALESCE(
         (SELECT MAX(price_date)::text FROM security_prices),
         (SELECT MAX(rate_date)::text FROM fx_rates),
         $1::text
       ) AS d`,
      [today],
    );
    const fxAnchor = String(
      (asOfAnchor.rows[0] as { d: string } | undefined)?.d ?? today,
    );

    const valueConverted = convertAmountSql(
      'h.shares * h.current_price',
      'h.currency',
      '$2::text',
      'COALESCE(sp.price_date, $3::date)',
    );
    const costConverted = convertAmountSql(
      'h.shares * h.average_price',
      'h.currency',
      '$2::text',
      'COALESCE(sp.price_date, $3::date)',
    );
    const dayChangeConverted = convertAmountSql(
      'h.shares * (sp.close - sp.prev_close)',
      'h.currency',
      '$2::text',
      'COALESCE(sp.price_date, $3::date)',
    );

    // Unknown cost is stored as average_price 0 (the writers set it; it is
    // never guessed here from cost equal to price).
    const costKnown = holdingCostKnownSql('h');

    const params: unknown[] = [ctx.userId, currency, fxAnchor];
    const filters: string[] = ['h.user_id = $1', 'h.shares > 0'];

    if (input.nativeCurrency !== undefined) {
      params.push(input.nativeCurrency);
      filters.push(`h.currency = $${params.length}`);
    }
    if (securityIdFilter != null) {
      params.push(securityIdFilter);
      filters.push(`h.security_id = $${params.length}`);
    }
    if (input.sector !== undefined) {
      params.push(input.sector);
      filters.push(`${holdingSectorSql('h')} = $${params.length}`);
    }
    if (input.accountId !== undefined) {
      params.push(String(input.accountId));
      filters.push(
        `(h.plaid_account_id::text = $${params.length} OR h.broker_account_id = $${params.length})`,
      );
    }

    const sortBy = input.sortBy ?? 'value';
    let orderBy: string;
    switch (sortBy) {
      case 'value':
        orderBy = 'value_converted DESC NULLS LAST';
        break;
      case 'gain':
        orderBy = 'gain_converted DESC NULLS LAST';
        break;
      case 'gainPct':
        orderBy = 'gain_pct DESC NULLS LAST';
        break;
      case 'dayChange':
        orderBy = 'day_change_converted DESC NULLS LAST';
        break;
      default: {
        const _exhaustive: never = sortBy;
        throw new Error(`Unknown sortBy: ${String(_exhaustive)}`);
      }
    }

    // Fetch one extra row so we can set `truncated: true` when the limit cuts.
    const limit = input.limit ?? 50;
    params.push(limit + 1);
    const limitParam = `$${params.length}`;

    const result = await db.query(
      `SELECT * FROM (
         SELECT
           h.symbol,
           COALESCE(h.company_name, s.name) AS name,
           h.shares AS quantity,
           h.current_price AS price,
           h.currency AS native_currency,
           CASE WHEN h.current_price IS NULL THEN NULL
                ELSE h.shares * h.current_price END AS value_native,
           CASE WHEN h.current_price IS NULL THEN NULL
                ELSE ${valueConverted} END AS value_converted,
           CASE WHEN ${costKnown} THEN h.shares * h.average_price END AS cost_basis_native,
           CASE WHEN ${costKnown} THEN ${costConverted} END AS cost_basis_converted,
           CASE
             WHEN h.current_price IS NULL THEN NULL
             WHEN NOT ${costKnown} THEN NULL
             ELSE (${valueConverted}) - (${costConverted})
           END AS gain_converted,
           CASE
             WHEN h.current_price IS NULL THEN NULL
             WHEN NOT ${costKnown} THEN NULL
             ELSE (
               ((${valueConverted}) - (${costConverted}))
               / NULLIF(${costConverted}, 0)
             ) * 100
           END AS gain_pct,
           CASE WHEN sp.close IS NOT NULL AND sp.prev_close IS NOT NULL
                THEN ${dayChangeConverted}
                ELSE NULL END AS day_change_converted,
           ${holdingSectorSql('h')} AS sector,
           sp.price_date AS as_of,
           (NOT ${costKnown}) AS cost_unavailable,
           (h.current_price IS NULL) AS missing_price
         FROM holdings h
         LEFT JOIN securities s ON s.id = h.security_id
         LEFT JOIN LATERAL (
           SELECT p.close, p.prev_close, p.price_date
             FROM security_prices p
            WHERE h.security_id IS NOT NULL
              AND p.security_id = h.security_id
            ORDER BY p.price_date DESC
            LIMIT 1
         ) sp ON true
         WHERE ${filters.join(' AND ')}
       ) holdings_rows
       ORDER BY ${orderBy}, symbol ASC
       LIMIT ${limitParam}`,
      params,
    );

    const fetched = result.rows as HoldingSqlRow[];
    const truncated = fetched.length > limit;
    const sqlRows = truncated ? fetched.slice(0, limit) : fetched;
    const footnotes = new Set<string>();
    const missingPrices: Array<{ symbol: string; currency: string }> = [];
    let asOf: string | null = null;

    const rows = sqlRows.map((row) => {
      if (row.missing_price) {
        missingPrices.push({
          symbol: row.symbol,
          currency: row.native_currency,
        });
      }
      if (row.cost_unavailable) {
        footnotes.add(FOOTNOTE_COST_BASIS_UNAVAILABLE);
      }
      // Price present but FX conversion null (N3).
      if (!row.missing_price && row.value_converted == null) {
        footnotes.add(FOOTNOTE_FX_UNAVAILABLE);
      }
      const rowAsOf = toIsoDate(row.as_of);
      if (rowAsOf && (asOf == null || rowAsOf > asOf)) {
        asOf = rowAsOf;
      }

      return {
        symbol: row.symbol,
        name: row.name,
        quantity: Number(row.quantity),
        price: roundDisplayOrNull(row.price),
        nativeCurrency: row.native_currency,
        valueNative: roundDisplayOrNull(row.value_native),
        valueConverted: roundDisplayOrNull(row.value_converted),
        costBasis: roundDisplayOrNull(row.cost_basis_converted),
        unrealizedGain: row.cost_unavailable
          ? null
          : roundDisplayOrNull(row.gain_converted),
        unrealizedGainPct: row.cost_unavailable
          ? null
          : roundDisplayOrNull(row.gain_pct),
        dayChange: roundDisplayOrNull(row.day_change_converted),
        sector: row.sector,
      };
    });

    if (asOf == null) {
      asOf = fxAnchor;
    }

    if (rows.length === 0) {
      return {
        ...toolResult([], { asOf, currency }),
        missingPrices: [],
        message: EMPTY_MESSAGE,
      };
    }

    const payload = {
      ...toolResult(rows, { asOf, currency }),
      missingPrices,
      ...(footnotes.size > 0 ? { footnotes: [...footnotes] } : {}),
    };
    if (truncated) {
      payload.truncated = true;
    }
    return payload;
  });
}

export const getHoldingsTool: ToolDefinition<typeof getHoldingsInput> = {
  name: 'get_holdings',
  label: TOOL_LABELS.get_holdings,
  input: getHoldingsInput,
  handler: handleGetHoldings,
};
