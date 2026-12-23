/**
 * Fill description_embedding for rows that do not have one.
 * Uses Bedrock Titan unless EMBED_FAKE=1. Does not call Bedrock from tests.
 *
 * Rows of a source hidden from AI (AI_HIDDEN_SOURCES, src/agent/aiSources.ts)
 * get no embedding, and embeddings made for them earlier are cleared.
 */
import { aiHiddenSources, visibleToAiSql } from '../src/agent/aiSources.ts';
import { closeAgentPool, getAgentPool } from '../src/agent/db.ts';
import {
  deterministicEmbedding,
  getEmbedder,
  setEmbedderForTests,
  vectorLiteral,
} from '../src/agent/kb/embed.ts';

if (process.env.EMBED_FAKE === '1') {
  setEmbedderForTests(async (text) => deterministicEmbedding(text));
}

const db = getAgentPool();
const embed = getEmbedder();
const hidden = aiHiddenSources();
const cleared = hidden.length
  ? await db.query(
      `UPDATE bank_transactions SET description_embedding = NULL
        WHERE source = ANY($1::text[]) AND description_embedding IS NOT NULL
        RETURNING id`,
      [hidden],
    )
  : { rows: [] };
const pending = await db.query(
  `SELECT id, COALESCE(description, '') AS description
     FROM bank_transactions
    WHERE description_embedding IS NULL
      AND ${visibleToAiSql('source', '$1')}
    ORDER BY id
    LIMIT 500`,
  [hidden],
);
let updated = 0;
for (const row of pending.rows as Array<{ id: string; description: string }>) {
  const embedding = await embed(row.description);
  await db.query(
    `UPDATE bank_transactions SET description_embedding = $2::vector WHERE id = $1`,
    [row.id, vectorLiteral(embedding)],
  );
  updated += 1;
}
console.log(JSON.stringify({ updated, cleared: cleared.rows.length }));
await closeAgentPool();
