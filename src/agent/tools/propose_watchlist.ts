/**
 * propose_add_to_watchlist / propose_remove_from_watchlist.
 *
 * M2: insert exactly one pending_actions row. Never writes to watchlist.
 * Confirm / already_exists / not_found are M3.
 *
 * Lead: symbol only (no securityId input). AMBIGUOUS options carry `retryAs`
 * from resolveSymbol (e.g. TSHOP.TO).
 */
import { z } from 'zod';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { resolveSymbol } from './shared/symbols.js';

export const proposeAddToWatchlistInput = z
  .object({
    symbol: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();

export const proposeRemoveFromWatchlistInput = z
  .object({
    symbol: z.string().min(1),
  })
  .strict();

export type ProposeAddToWatchlistInput = z.infer<
  typeof proposeAddToWatchlistInput
>;
export type ProposeRemoveFromWatchlistInput = z.infer<
  typeof proposeRemoveFromWatchlistInput
>;

type PendingInsertRow = {
  id: string;
};

type WatchlistActionType = 'add_to_watchlist' | 'remove_from_watchlist';

function summaryFor(
  actionType: WatchlistActionType,
  symbol: string,
): string {
  switch (actionType) {
    case 'add_to_watchlist':
      return `Add ${symbol} to your watchlist`;
    case 'remove_from_watchlist':
      return `Remove ${symbol} from your watchlist`;
    default: {
      const _exhaustive: never = actionType;
      throw new Error(`Unhandled action_type: ${String(_exhaustive)}`);
    }
  }
}

async function insertPendingWatchlistAction(
  ctx: ToolContext,
  actionType: WatchlistActionType,
  symbolInput: string,
  note: string | null,
): Promise<unknown> {
  const resolved = await resolveSymbol(ctx.db, symbolInput);
  if (!resolved.ok) {
    return { error: resolved.error };
  }

  const { security } = resolved;
  const payload = {
    security_id: security.securityId,
    symbol: security.symbol,
    note,
  };

  const result = await (ctx.writeDb ?? ctx.db).query(
    `
    INSERT INTO pending_actions (
      user_id,
      conversation_id,
      action_type,
      payload,
      status,
      expires_at
    )
    VALUES (
      $1,
      $2::uuid,
      $3,
      $4::jsonb,
      'pending',
      now() + interval '10 minutes'
    )
    RETURNING id::text AS id
    `,
    [ctx.userId, ctx.conversationId, actionType, JSON.stringify(payload)],
  );

  const row = result.rows[0] as PendingInsertRow | undefined;
  if (!row) {
    throw new Error('pending_actions insert returned no row');
  }

  return {
    pendingActionId: row.id,
    summary: summaryFor(actionType, security.symbol),
  };
}

export async function proposeAddToWatchlistHandler(
  input: ProposeAddToWatchlistInput,
  ctx: ToolContext,
): Promise<unknown> {
  return insertPendingWatchlistAction(
    ctx,
    'add_to_watchlist',
    input.symbol,
    input.note ?? null,
  );
}

export async function proposeRemoveFromWatchlistHandler(
  input: ProposeRemoveFromWatchlistInput,
  ctx: ToolContext,
): Promise<unknown> {
  return insertPendingWatchlistAction(
    ctx,
    'remove_from_watchlist',
    input.symbol,
    null,
  );
}

export const proposeAddToWatchlistTool: ToolDefinition<
  typeof proposeAddToWatchlistInput
> = {
  name: 'propose_add_to_watchlist',
  label: TOOL_LABELS.propose_add_to_watchlist,
  input: proposeAddToWatchlistInput,
  handler: proposeAddToWatchlistHandler,
};

export const proposeRemoveFromWatchlistTool: ToolDefinition<
  typeof proposeRemoveFromWatchlistInput
> = {
  name: 'propose_remove_from_watchlist',
  label: TOOL_LABELS.propose_remove_from_watchlist,
  input: proposeRemoveFromWatchlistInput,
  handler: proposeRemoveFromWatchlistHandler,
};
