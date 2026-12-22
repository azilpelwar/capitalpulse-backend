/**
 * Conversation and message persistence. Every query is parameterized and
 * scoped by user_id from the authorizer.
 */
import type { ToolDb } from '../tools/registry.js';
import type { ChatContentBlock } from './types.js';

export type StoredRow = {
  id: string;
  role: string;
  content: unknown;
};

export async function findOwnedConversation(
  db: ToolDb,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
       FROM conversations
      WHERE id = $1::uuid
        AND user_id = $2
        AND deleted_at IS NULL`,
    [conversationId, userId],
  );
  return result.rows.length > 0;
}

export async function createConversation(
  db: ToolDb,
  userId: string,
  title: string,
): Promise<string> {
  const result = await db.query(
    `INSERT INTO conversations (user_id, title)
     VALUES ($1, $2)
     RETURNING id::text AS id`,
    [userId, title],
  );
  const row = result.rows[0] as { id: string } | undefined;
  if (!row) {
    throw new Error('conversation insert returned no row');
  }
  return row.id;
}

export async function touchConversation(
  db: ToolDb,
  userId: string,
  conversationId: string,
): Promise<void> {
  await db.query(
    `UPDATE conversations
        SET updated_at = now()
      WHERE id = $1::uuid
        AND user_id = $2`,
    [conversationId, userId],
  );
}

export async function insertMessage(
  db: ToolDb,
  args: {
    conversationId: string;
    userId: string;
    role: 'user' | 'assistant' | 'tool' | 'system';
    content: unknown;
    modelId?: string;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    latencyMs?: number;
  },
): Promise<string> {
  const result = await db.query(
    `INSERT INTO messages (
       conversation_id, user_id, role, content, model_id,
       input_tokens, output_tokens, cost_usd, latency_ms
     )
     VALUES (
       $1::uuid, $2, $3, $4::jsonb, $5,
       $6, $7, $8, $9
     )
     RETURNING id::text AS id`,
    [
      args.conversationId,
      args.userId,
      args.role,
      JSON.stringify(args.content),
      args.modelId ?? null,
      args.inputTokens ?? null,
      args.outputTokens ?? null,
      args.costUsd ?? null,
      args.latencyMs ?? null,
    ],
  );
  const row = result.rows[0] as { id: string } | undefined;
  if (!row) {
    throw new Error('message insert returned no row');
  }
  await touchConversation(db, args.userId, args.conversationId);
  return row.id;
}

export async function loadHistory(
  db: ToolDb,
  userId: string,
  conversationId: string,
  limit: number,
): Promise<StoredRow[]> {
  // messages.id, not id: a bare id sorts by the text alias, so 1000 came before 999.
  const result = await db.query(
    `SELECT id::text AS id, role, content
       FROM messages
      WHERE conversation_id = $1::uuid
        AND user_id = $2
        AND NOT (role = 'system' AND content ? 'summaryCost')
      ORDER BY messages.id DESC
      LIMIT $3`,
    [conversationId, userId, limit],
  );
  const rows = result.rows as StoredRow[];
  return rows.reverse();
}

export async function lastAssistantModelId(
  db: ToolDb,
  userId: string,
  conversationId: string,
): Promise<string | null> {
  const result = await db.query(
    `SELECT model_id
       FROM messages
      WHERE conversation_id = $1::uuid
        AND user_id = $2
        AND role = 'assistant'
        AND model_id IS NOT NULL
      ORDER BY id DESC
      LIMIT 1`,
    [conversationId, userId],
  );
  const modelId = (result.rows[0] as { model_id: string | null } | undefined)?.model_id;
  return modelId && modelId.length > 0 ? modelId : null;
}

export function blocksFromContent(content: unknown): ChatContentBlock[] | null {
  if (!Array.isArray(content)) return null;
  const blocks: ChatContentBlock[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    // The page the user asked from, kept for the app's own display: not model content.
    if (rec.pageContext && typeof rec.pageContext === 'object') continue;
    if (typeof rec.text === 'string') {
      blocks.push({ text: rec.text });
      continue;
    }
    if (rec.toolUse && typeof rec.toolUse === 'object') {
      const toolUse = rec.toolUse as Record<string, unknown>;
      if (
        typeof toolUse.toolUseId !== 'string' ||
        typeof toolUse.name !== 'string' ||
        !toolUse.input ||
        typeof toolUse.input !== 'object'
      ) {
        return null;
      }
      blocks.push({
        toolUse: {
          toolUseId: toolUse.toolUseId,
          name: toolUse.name,
          input: toolUse.input as Record<string, unknown>,
        },
      });
      continue;
    }
    if (rec.toolResult && typeof rec.toolResult === 'object') {
      const toolResult = rec.toolResult as Record<string, unknown>;
      if (
        typeof toolResult.toolUseId !== 'string' ||
        (toolResult.status !== 'success' && toolResult.status !== 'error') ||
        !Array.isArray(toolResult.content)
      ) {
        return null;
      }
      blocks.push({
        toolResult: {
          toolUseId: toolResult.toolUseId,
          status: toolResult.status,
          content: toolResult.content as Array<{ json: unknown }>,
        },
      });
      continue;
    }
    return null;
  }
  return blocks;
}
