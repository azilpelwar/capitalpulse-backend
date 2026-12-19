/**
 * propose_save_memory / propose_forget_memory.
 * Inserts one pending_actions row. Never writes user_memories.
 */
import { z } from 'zod';
import { MEMORY_MAX_CHARS, MEMORY_MAX_PER_USER, memoryRefusal } from '../memory/policy.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';

const textField = z.string().trim().min(1).max(MEMORY_MAX_CHARS);

export const proposeSaveMemoryInput = z.object({ text: textField }).strict();
export const proposeForgetMemoryInput = z.object({ text: textField }).strict();

export type ProposeSaveMemoryInput = z.infer<typeof proposeSaveMemoryInput>;
export type ProposeForgetMemoryInput = z.infer<typeof proposeForgetMemoryInput>;

type PendingInsertRow = { id: string };

function toolError(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

async function insertPending(
  ctx: ToolContext,
  actionType: 'save_memory' | 'forget_memory',
  payload: { text: string; memory_id?: string },
  summary: string,
): Promise<{ pendingActionId: string; summary: string }> {
  const result = await (ctx.writeDb ?? ctx.db).query(
    `INSERT INTO pending_actions (
       user_id, conversation_id, action_type, payload, status, expires_at
     )
     VALUES ($1, $2::uuid, $3, $4::jsonb, 'pending', now() + interval '10 minutes')
     RETURNING id::text AS id`,
    [ctx.userId, ctx.conversationId, actionType, JSON.stringify(payload)],
  );
  const row = result.rows[0] as PendingInsertRow | undefined;
  if (!row) {
    throw new Error('pending_actions insert returned no row');
  }
  return { pendingActionId: row.id, summary };
}

export async function proposeSaveMemoryHandler(
  input: ProposeSaveMemoryInput,
  ctx: ToolContext,
): Promise<unknown> {
  const refusal = memoryRefusal(input.text);
  if (refusal) {
    return toolError('MEMORY_NOT_ALLOWED', refusal);
  }
  const count = await ctx.db.query(
    `SELECT count(*)::int AS n FROM user_memories WHERE user_id = $1`,
    [ctx.userId],
  );
  const n = (count.rows[0] as { n: number } | undefined)?.n ?? 0;
  if (n >= MEMORY_MAX_PER_USER) {
    return toolError(
      'MEMORY_LIMIT',
      'You already have 30 saved memories. Forget one before saving another.',
    );
  }
  return insertPending(
    ctx,
    'save_memory',
    { text: input.text },
    `Remember: ${input.text}`,
  );
}

export async function proposeForgetMemoryHandler(
  input: ProposeForgetMemoryInput,
  ctx: ToolContext,
): Promise<unknown> {
  const found = await ctx.db.query(
    `SELECT id::text AS id
       FROM user_memories
      WHERE user_id = $1
        AND text = $2
      ORDER BY created_at DESC
      LIMIT 1`,
    [ctx.userId, input.text],
  );
  const row = found.rows[0] as { id: string } | undefined;
  if (!row) {
    return toolError('MEMORY_NOT_FOUND', 'No saved memory matches that text.');
  }
  return insertPending(
    ctx,
    'forget_memory',
    { text: input.text, memory_id: row.id },
    `Forget: ${input.text}`,
  );
}

export const proposeSaveMemoryTool: ToolDefinition<typeof proposeSaveMemoryInput> = {
  name: 'propose_save_memory',
  label: TOOL_LABELS.propose_save_memory,
  input: proposeSaveMemoryInput,
  handler: proposeSaveMemoryHandler,
};

export const proposeForgetMemoryTool: ToolDefinition<typeof proposeForgetMemoryInput> = {
  name: 'propose_forget_memory',
  label: TOOL_LABELS.propose_forget_memory,
  input: proposeForgetMemoryInput,
  handler: proposeForgetMemoryHandler,
};
