/**
 * search_knowledge — the closest help-library sections, each with the
 * article's support status and whether its feature is switched on.
 *
 * Guardrail in code, not only in the prompt: a section below MIN_SIMILARITY is
 * dropped, and "nothing found" comes back as an explicit instruction, so an
 * unrelated article is never offered as the answer.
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
 * removes sections with nothing to do with the question. `kb_search` log lines
 * show real scores for tuning it.
 */
export const MIN_SIMILARITY = 0.15;

export const NO_ARTICLE_MESSAGE =
  'No help article covers this. If the question is about how CapitalPulse works or what it supports, say the help library does not cover it and do not guess.';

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
    const rows = await withReadOnlyTx(ctx.db, async (db) => {
      const result = await db.query(
        `SELECT d.title, d.status, d.feature, c.content, 1 - (c.embedding <=> $1::vector) AS similarity
           FROM kb_chunks c
           JOIN kb_documents d ON d.id = c.document_id
          WHERE c.embedding IS NOT NULL
          ORDER BY c.embedding <=> $1::vector
          LIMIT ${TOP_K}`,
        [vectorLiteral(embedding)],
      );
      return result.rows as Row[];
    });
    const matches = rows.filter((row) => Number(row.similarity) >= MIN_SIMILARITY);
    // Scores only: the question itself is the user's private text.
    console.log('kb_search', {
      top: rows.length > 0 ? Number(Number(rows[0]!.similarity).toFixed(3)) : null,
      returned: matches.length,
    });
    if (matches.length === 0) return { chunks: [], message: NO_ARTICLE_MESSAGE };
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
    };
  },
};
