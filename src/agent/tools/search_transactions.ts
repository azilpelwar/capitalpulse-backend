/**
 * search_transactions — tsvector + pgvector, reciprocal rank fusion, top 20.
 * Scoped to the authorizer user. Descriptions are untrusted data.
 *
 * The vector arm keeps rows within {@link MAX_COSINE_DISTANCE}. With the
 * coffee fixtures, "coffee" is about 0.011 from TIM HORTONS and 0.030 from
 * STARBUCKS, and 1.0 from rent/grocery one-hots. 0.55 sits in that gap.
 */
import { z } from 'zod';
import { aiHiddenSources, visibleToAiSql } from '../aiSources.js';
import { getEmbedder, vectorLiteral } from '../kb/embed.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { roundDisplay } from './shared/footnotes.js';
import { convertAmountSql } from './shared/fx.js';
import { withReadOnlyTx } from './shared/readOnly.js';

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Max cosine distance (`<=>`) for the vector arm.
 * Coffee fixtures (deterministic embedder): TIM HORTONS ≈ 0.011, STARBUCKS ≈ 0.030,
 * rent and groceries = 1. Those unrelated merchants are the rows a nearest-20
 * search was returning. 0.55 keeps the coffee cluster and drops them.
 */
export const MAX_COSINE_DISTANCE = 0.55;

const SEARCH_ROW_LIMIT = 20;

export const FOOTNOTE_SEARCH_FX_UNAVAILABLE =
  'Converted total omitted: FX rate unavailable.' as const;

export const searchTransactionsInput = z
  .object({
    query: z.string().trim().min(1).max(500),
    from: ISO_DATE.optional(),
    to: ISO_DATE.optional(),
  })
  .strict();

type SearchRow = {
  id: string;
  date: string;
  description: string | null;
  amount: number;
  currency: string;
};

type CurrencyTotal = {
  currency: string;
  total: number;
  count: number;
};

type AggregateRow = {
  matched_count: number;
  missing_fx: number;
  total_display: string | number | null;
  totals: Array<{ currency: string; total: string | number; count: number }> | null;
  rows: Array<{
    id: string;
    date: string;
    description: string | null;
    amount: string | number;
    currency: string;
  }> | null;
};

const EMPTY_MESSAGE = 'No transactions matched that search.';

export const searchTransactionsTool: ToolDefinition<typeof searchTransactionsInput> = {
  name: 'search_transactions',
  label: TOOL_LABELS.search_transactions,
  input: searchTransactionsInput,
  handler: async (input, ctx: ToolContext) => {
    const embedding = await getEmbedder()(input.query);
    const converted = convertAmountSql(
      'bt.amount',
      'ba.currency',
      '$7::text',
      'bt.transaction_date',
    );
    return withReadOnlyTx(ctx.db, async (db) => {
      const result = await db.query(
        `WITH fts AS (
           SELECT id,
                  row_number() OVER (
                    ORDER BY ts_rank(description_tsv, plainto_tsquery('simple', $2)) DESC, id
                  ) AS rnk
             FROM bank_transactions
            WHERE user_id = $1
              AND description_tsv @@ plainto_tsquery('simple', $2)
              AND ($4::date IS NULL OR transaction_date >= $4::date)
              AND ($5::date IS NULL OR transaction_date <= $5::date)
              AND ${visibleToAiSql('source', '$9')}
         ),
         vec AS (
           SELECT id,
                  row_number() OVER (
                    ORDER BY description_embedding <=> $3::vector, id
                  ) AS rnk
             FROM bank_transactions
            WHERE user_id = $1
              AND description_embedding IS NOT NULL
              AND (description_embedding <=> $3::vector) <= $6::float8
              AND ($4::date IS NULL OR transaction_date >= $4::date)
              AND ($5::date IS NULL OR transaction_date <= $5::date)
              AND ${visibleToAiSql('source', '$9')}
         ),
         fused AS (
           SELECT COALESCE(fts.id, vec.id) AS id,
                  COALESCE(1.0 / (60 + fts.rnk), 0) + COALESCE(1.0 / (60 + vec.rnk), 0) AS score
             FROM fts
             FULL OUTER JOIN vec ON vec.id = fts.id
         ),
         matched AS (
           SELECT bt.id,
                  bt.transaction_date::text AS date,
                  bt.description,
                  bt.amount,
                  ba.currency,
                  fused.score,
                  ${converted} AS amount_display
             FROM fused
             JOIN bank_transactions bt
               ON bt.id = fused.id AND bt.user_id = $1
              AND COALESCE(bt.is_duplicate, false) = false
             JOIN bank_accounts ba
               ON ba.id = bt.bank_account_id
              AND ba.user_id = $1
         )
         SELECT
           (SELECT COUNT(*)::int FROM matched) AS matched_count,
           (SELECT COUNT(*)::int FROM matched WHERE amount_display IS NULL) AS missing_fx,
           (SELECT SUM(amount_display)::text FROM matched) AS total_display,
           (
             SELECT COALESCE(json_agg(totals_row ORDER BY totals_row.currency), '[]'::json)
               FROM (
                 SELECT currency,
                        SUM(amount)::text AS total,
                        COUNT(*)::int AS count
                   FROM matched
                  GROUP BY currency
               ) totals_row
           ) AS totals,
           (
             SELECT COALESCE(
                      json_agg(
                        json_build_object(
                          'id', id,
                          'date', date,
                          'description', description,
                          'amount', amount,
                          'currency', currency
                        )
                        ORDER BY score DESC, id
                      ),
                      '[]'::json
                    )
               FROM (
                 SELECT id,
                        date,
                        description,
                        amount::float8 AS amount,
                        currency,
                        score
                   FROM matched
                  ORDER BY score DESC, id
                  LIMIT $8::int
               ) limited
           ) AS rows`,
        [
          ctx.userId,
          input.query,
          vectorLiteral(embedding),
          input.from ?? null,
          input.to ?? null,
          MAX_COSINE_DISTANCE,
          ctx.displayCurrency,
          SEARCH_ROW_LIMIT + 1,
          aiHiddenSources(),
        ],
      );

      const aggregate = result.rows[0] as AggregateRow | undefined;
      const matchedCount = aggregate?.matched_count ?? 0;
      const fetched = aggregate?.rows ?? [];
      const truncated = matchedCount > SEARCH_ROW_LIMIT;
      const rows: SearchRow[] = (truncated ? fetched.slice(0, SEARCH_ROW_LIMIT) : fetched).map(
        (row) => ({
          id: String(row.id),
          date: String(row.date),
          description: row.description == null ? null : String(row.description),
          amount: Number(row.amount),
          currency: String(row.currency),
        }),
      );
      const totalsByCurrency: CurrencyTotal[] = (aggregate?.totals ?? []).map((row) => ({
        currency: String(row.currency),
        total: roundDisplay(row.total),
        count: Number(row.count),
      }));
      const missingFx = (aggregate?.missing_fx ?? 0) > 0;

      if (rows.length === 0) {
        return {
          rows,
          totalsByCurrency,
          message: EMPTY_MESSAGE,
        };
      }

      return {
        rows,
        totalsByCurrency,
        ...(truncated ? { truncated: true as const } : {}),
        ...(missingFx
          ? { footnotes: [FOOTNOTE_SEARCH_FX_UNAVAILABLE] }
          : { totalInDisplayCurrency: roundDisplay(aggregate?.total_display) }),
      };
    });
  },
};
