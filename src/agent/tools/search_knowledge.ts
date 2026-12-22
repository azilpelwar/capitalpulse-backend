/**
 * search_knowledge — the closest help-library sections, each with the
 * article's support status and whether its feature is switched on.
 *
 * Guardrail in code, not only in the prompt: a section below MIN_SIMILARITY is
 * dropped, and "nothing found" comes back as an explicit instruction, so an
 * unrelated article is never offered as the answer.
 *
 * The support summary (supported, partly, not supported) comes back with every
 * search, not only when it ranks: "where do I set a budget" is closest to the
 * Spending articles, and one line in a long list never scores well.
 */
import { z } from 'zod';
import { FEATURES, isFeatureKey, isFeatureOn } from '../features.js';
import { getEmbedder, vectorLiteral } from '../kb/embed.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { withReadOnlyTx } from './shared/readOnly.js';

const TOP_K = 5;

/**
 * Lowest cosine similarity that counts as a match. Deliberately low: it only
 * removes sections with nothing to do with the question. A short question
 * against a long section scores low even when related: the first live search
 * logged a top score of 0.167. `kb_search` log lines show real scores.
 */
export const MIN_SIMILARITY = 0.1;

/** The article whose sections are the support summary. */
export const SUPPORT_SUMMARY_SLUG = 'supported-assets';

export const NO_ARTICLE_MESSAGE =
  'No help article covers this. If the question is about how CapitalPulse works or what it supports, answer from supportSummary, or say the help library does not cover it. Do not guess.';

export const searchKnowledgeInput = z
  .object({
    query: z.string().trim().min(1).max(500),
  })
  .strict();

type Row = { title: string; status: string; feature: string | null; content: string; similarity: number | string };

export const searchKnowledgeTool: ToolDefinition<typeof searchKnowledgeInput> = {
  name: 'search_knowledge',
  label: TOOL_LABELS.search_knowledge,
  input: searchKnowledgeInput,
  handler: async (input, ctx: ToolContext) => {
    const embedding = await getEmbedder()(input.query);
    const { rows, supportSummary } = await withReadOnlyTx(ctx.db, async (db) => {
      const result = await db.query(
        `SELECT d.title, d.status, d.feature, c.content, 1 - (c.embedding <=> $1::vector) AS similarity
           FROM kb_chunks c
           JOIN kb_documents d ON d.id = c.document_id
          WHERE c.embedding IS NOT NULL
            AND d.slug <> $2
          ORDER BY c.embedding <=> $1::vector
          LIMIT ${TOP_K}`,
        [vectorLiteral(embedding), SUPPORT_SUMMARY_SLUG],
      );
      const summary = await db.query(
        `SELECT c.content
           FROM kb_chunks c
           JOIN kb_documents d ON d.id = c.document_id
          WHERE d.slug = $1
          ORDER BY c.chunk_index`,
        [SUPPORT_SUMMARY_SLUG],
      );
      return {
        rows: result.rows as Row[],
        supportSummary: (summary.rows as Array<{ content: string }>).map((row) => row.content).join('\n\n'),
      };
    });
    const matches = rows.filter((row) => Number(row.similarity) >= MIN_SIMILARITY);
    // Scores only: the question itself is the user's private text.
    console.log('kb_search', {
      top: rows.length > 0 ? Number(Number(rows[0]!.similarity).toFixed(3)) : null,
      returned: matches.length,
    });
    if (matches.length === 0) return { chunks: [], message: NO_ARTICLE_MESSAGE, supportSummary };
    return {
      chunks: matches.map((row) => ({
        title: row.title,
        status: row.status,
        content: row.content,
        ...(isFeatureKey(row.feature) && !isFeatureOn(row.feature)
          ? {
              switchedOff: `${FEATURES[row.feature].name} is not switched on in CapitalPulse right now, so these steps will not work yet.`,
            }
          : {}),
      })),
      supportSummary,
    };
  },
};
