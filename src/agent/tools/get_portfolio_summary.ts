/**
 * get_portfolio_summary — total, day change, allocations (currency / account
 * type / effective_sector), all converted in SQL via fx_rates.
 */
import { z } from 'zod';
import { DisplayCurrencySchema } from '../contract.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { toolResult } from './result.js';
import { holdingAccountTypeLabelSql, holdingSectorSql, unclassifiedSector } from './shared/classification.js';
import { resolveDisplayCurrency } from './shared/currency.js';
import { convertAmountSql } from './shared/fx.js';
import { todayUtc } from './shared/dates.js';
import {
  FOOTNOTE_SECTOR_UNCLASSIFIED,
  roundDisplay,
  toIsoDate,
} from './shared/footnotes.js';
import { withReadOnlyTx } from './shared/readOnly.js';

export const getPortfolioSummaryInput = z
  .object({
    currency: DisplayCurrencySchema.optional(),
  })
  .strict();

export type GetPortfolioSummaryInput = z.infer<typeof getPortfolioSummaryInput>;

type AllocationRow = { key: string; value: number };

type SummaryRow = {
  symbol: string;
  native_currency: string;
  value_converted: string | null;
  day_change_converted: string | null;
  account_type: string;
  sector: string;
  as_of: string | Date | null;
  missing_price: boolean;
};

const EMPTY_MESSAGE = 'No holdings found for this account.';

async function handleGetPortfolioSummary(
  input: GetPortfolioSummaryInput,
  ctx: ToolContext,
): Promise<unknown> {
  const currency = resolveDisplayCurrency(input.currency, ctx);

  return withReadOnlyTx(ctx.db, async (db) => {
    const valueConverted = convertAmountSql(
      'h.shares * h.current_price',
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

    // Anchor FX for unpriced-by-table rows (null security_id) to latest
    // fixture/market as-of; fall back to shared UTC today.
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

    const result = await db.query(
      `SELECT
          h.symbol,
          h.currency AS native_currency,
          CASE WHEN h.current_price IS NULL THEN NULL
               ELSE ${valueConverted} END AS value_converted,
          CASE WHEN sp.close IS NOT NULL AND sp.prev_close IS NOT NULL
               THEN ${dayChangeConverted}
               ELSE NULL END AS day_change_converted,
          ${holdingAccountTypeLabelSql('h', 'pa')} AS account_type,
          ${holdingSectorSql('h')} AS sector,
          sp.price_date AS as_of,
          (h.current_price IS NULL) AS missing_price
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
          AND h.shares > 0`,
      [ctx.userId, currency, fxAnchor],
    );

    const rows = result.rows as SummaryRow[];
    if (rows.length === 0) {
      return {
        ...toolResult([], { asOf: fxAnchor, currency }),
        total: 0,
        dayChange: 0,
        allocationByCurrency: [] as AllocationRow[],
        allocationByAccountType: [] as AllocationRow[],
        allocationBySector: [] as AllocationRow[],
        missingPrices: [] as Array<{ symbol: string; currency: string }>,
        message: EMPTY_MESSAGE,
      };
    }

    const missingPrices: Array<{ symbol: string; currency: string }> = [];
    const byCurrency = new Map<string, number>();
    const byAccountType = new Map<string, number>();
    const bySector = new Map<string, number>();
    let total = 0;
    let dayChange = 0;
    let asOf: string | null = null;
    const footnotes: string[] = [];

    for (const row of rows) {
      if (row.missing_price || row.value_converted == null) {
        missingPrices.push({
          symbol: row.symbol,
          currency: row.native_currency,
        });
        if (!row.missing_price && row.value_converted == null) {
          footnotes.push(`Dropped ${row.symbol}: FX rate unavailable.`);
        }
        continue;
      }

      const value = Number(row.value_converted);
      if (!Number.isFinite(value)) {
        missingPrices.push({
          symbol: row.symbol,
          currency: row.native_currency,
        });
        footnotes.push(`Dropped ${row.symbol}: FX rate unavailable.`);
        continue;
      }

      total += value;
      byCurrency.set(
        row.native_currency,
        (byCurrency.get(row.native_currency) ?? 0) + value,
      );
      byAccountType.set(
        row.account_type,
        (byAccountType.get(row.account_type) ?? 0) + value,
      );
      bySector.set(row.sector, (bySector.get(row.sector) ?? 0) + value);

      if (row.day_change_converted != null) {
        const dc = Number(row.day_change_converted);
        if (Number.isFinite(dc)) {
          dayChange += dc;
        }
      }

      const rowAsOf = toIsoDate(row.as_of);
      if (rowAsOf && (asOf == null || rowAsOf > asOf)) {
        asOf = rowAsOf;
      }
    }

    if (asOf == null) {
      asOf = fxAnchor;
    }
    if (bySector.has(unclassifiedSector())) {
      footnotes.push(FOOTNOTE_SECTOR_UNCLASSIFIED);
    }

    const toAlloc = (map: Map<string, number>): AllocationRow[] =>
      [...map.entries()]
        .map(([key, value]) => ({ key, value: roundDisplay(value) }))
        .sort((a, b) => b.value - a.value);

    return {
      ...toolResult(
        [
          {
            total: roundDisplay(total),
            dayChange: roundDisplay(dayChange),
          },
        ],
        { asOf, currency },
      ),
      total: roundDisplay(total),
      dayChange: roundDisplay(dayChange),
      allocationByCurrency: toAlloc(byCurrency),
      allocationByAccountType: toAlloc(byAccountType),
      allocationBySector: toAlloc(bySector),
      missingPrices,
      ...(footnotes.length > 0 ? { footnotes } : {}),
    };
  });
}

export const getPortfolioSummaryTool: ToolDefinition<
  typeof getPortfolioSummaryInput
> = {
  name: 'get_portfolio_summary',
  label: TOOL_LABELS.get_portfolio_summary,
  input: getPortfolioSummaryInput,
  handler: handleGetPortfolioSummary,
};
