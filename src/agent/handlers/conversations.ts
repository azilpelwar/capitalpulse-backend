/**
 * Conversation list, messages, rename, and soft delete (page 3, M6).
 * userId comes only from the authorizer. Another user's id is 404.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import {
  ChartPayloadSchema,
  PageContextSchema,
  type ChartPayload,
  type PageContext,
} from '../contract.js';
import { getAgentPool } from '../db.js';
import { TOOL_LABELS, type ToolName } from '../tools/labels.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
  'Access-Control-Allow-Methods': 'GET,PATCH,DELETE,OPTIONS',
};

const TitleSchema = z.string().trim().min(1).max(80);
const PAGE = 20;

type ToolTrace = { name: string; label: string; status: 'ok' | 'error' };

type ProjectedMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  charts: ChartPayload[];
  toolTrace: ToolTrace[];
  /** User messages only: what the user had open when they asked. */
  context?: PageContext;
  pendingAction?: {
    pendingActionId: string;
    actionType: string;
    summary: string;
    expiresAt: string;
  };
  createdAt: string;
};

function requestId(event: APIGatewayProxyEvent): string {
  return event.requestContext?.requestId ?? 'unknown';
}

function json(status: number, body: unknown): APIGatewayProxyResult {
  return {
    statusCode: status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function empty(status: number): APIGatewayProxyResult {
  return { statusCode: status, headers: CORS, body: '' };
}

function notFound(event: APIGatewayProxyEvent): APIGatewayProxyResult {
  return json(404, {
    error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' },
    requestId: requestId(event),
  });
}

function badInput(event: APIGatewayProxyEvent, message: string): APIGatewayProxyResult {
  return json(400, {
    error: { code: 'INVALID_INPUT', message },
    requestId: requestId(event),
  });
}

function labelFor(name: string): string {
  if (name in TOOL_LABELS) return TOOL_LABELS[name as ToolName];
  if (name.startsWith('propose_')) return 'Preparing a change for you to confirm';
  return 'Running a tool';
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const rec = block as Record<string, unknown>;
      return typeof rec.text === 'string' ? rec.text : '';
    })
    .filter((part) => part.length > 0)
    .join('');
}

/** The stored page context of a user message, validated again on the way out. */
function contextOf(content: unknown): PageContext | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    const raw = (block as { pageContext?: unknown } | null)?.pageContext;
    if (!raw) continue;
    const parsed = PageContextSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }
  return undefined;
}

function toolUses(content: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(content)) return names;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const toolUse = (block as { toolUse?: { toolUseId?: string; name?: string } }).toolUse;
    if (toolUse?.toolUseId && toolUse.name) names.set(toolUse.toolUseId, toolUse.name);
  }
  return names;
}

function foldTool(
  content: unknown,
  names: Map<string, string>,
  target: ProjectedMessage,
): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const toolResult = (
      block as {
        toolResult?: {
          toolUseId?: string;
          status?: string;
          content?: Array<{ json?: unknown }>;
        };
      }
    ).toolResult;
    if (!toolResult?.toolUseId) continue;
    const name = names.get(toolResult.toolUseId) ?? 'unknown';
    target.toolTrace.push({
      name,
      label: labelFor(name),
      status: toolResult.status === 'error' ? 'error' : 'ok',
    });
    for (const item of toolResult.content ?? []) {
      const chart = (item.json as { chart?: unknown } | undefined)?.chart;
      const parsed = ChartPayloadSchema.safeParse(chart);
      if (parsed.success) target.charts.push(parsed.data);
    }
  }
}

export function projectMessages(
  rows: Array<{ id: string; role: string; content: unknown; created_at: Date | string }>,
  pending: {
    id: string;
    action_type: string;
    payload: { symbol?: string; text?: string };
    expires_at: Date | string;
  } | null,
): ProjectedMessage[] {
  const items: ProjectedMessage[] = [];
  let names = new Map<string, string>();
  for (const row of rows) {
    if (row.role === 'system') continue;
    const createdAt =
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString();
    if (row.role === 'user') {
      const context = contextOf(row.content);
      items.push({
        id: row.id,
        role: 'user',
        text: textOf(row.content),
        charts: [],
        toolTrace: [],
        ...(context ? { context } : {}),
        createdAt,
      });
      continue;
    }
    if (row.role === 'assistant') {
      names = toolUses(row.content);
      items.push({
        id: row.id,
        role: 'assistant',
        text: textOf(row.content),
        charts: [],
        toolTrace: [],
        createdAt,
      });
      continue;
    }
    if (row.role === 'tool') {
      const last = [...items].reverse().find((item) => item.role === 'assistant');
      if (last) foldTool(row.content, names, last);
    }
  }
  if (pending) {
    const last = [...items].reverse().find((item) => item.role === 'assistant');
    if (last) {
      const symbol = pending.payload.symbol ?? 'that security';
      const summary =
        pending.action_type === 'remove_from_watchlist'
          ? `Remove ${symbol} from your watchlist?`
          : pending.action_type === 'save_memory'
            ? 'Save this preference?'
            : pending.action_type === 'forget_memory'
              ? 'Forget this preference?'
              : `Add ${symbol} to your watchlist?`;
      const expiresAt =
        pending.expires_at instanceof Date
          ? pending.expires_at.toISOString()
          : new Date(pending.expires_at).toISOString();
      last.pendingAction = {
        pendingActionId: pending.id,
        actionType: pending.action_type,
        summary,
        expiresAt,
      };
    }
  }
  return items;
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(`${updatedAt}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(raw: string): { updatedAt: string; id: string } | null {
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    const splitAt = decoded.lastIndexOf('|');
    if (splitAt <= 0) return null;
    const updatedAt = decoded.slice(0, splitAt);
    const id = decoded.slice(splitAt + 1);
    if (!z.string().uuid().safeParse(id).success) return null;
    if (Number.isNaN(Date.parse(updatedAt))) return null;
    return { updatedAt, id };
  } catch {
    return null;
  }
}

export async function handleConversations(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return empty(204);
  const userId = getAuthorizerUserId(event);
  if (!userId) {
    return json(401, {
      error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      requestId: requestId(event),
    });
  }
  const resource = event.resource;
  const method = event.httpMethod.toUpperCase();
  const db = getAgentPool();
  try {
    if (method === 'GET' && resource === '/conversations') {
      return await listConversations(event, db, userId);
    }
    if (method === 'GET' && resource === '/conversations/{id}/messages') {
      return await listMessages(event, db, userId);
    }
    if (method === 'PATCH' && resource === '/conversations/{id}') {
      return await renameConversation(event, db, userId);
    }
    if (method === 'DELETE' && resource === '/conversations/{id}') {
      return await deleteConversation(event, db, userId);
    }
    return json(404, {
      error: { code: 'NOT_FOUND', message: 'Not found' },
      requestId: requestId(event),
    });
  } catch {
    return json(500, {
      error: { code: 'INTERNAL', message: 'Something went wrong.' },
      requestId: requestId(event),
    });
  }
}

async function listConversations(
  event: APIGatewayProxyEvent,
  db: ReturnType<typeof getAgentPool>,
  userId: string,
): Promise<APIGatewayProxyResult> {
  const rawCursor = event.queryStringParameters?.cursor;
  let cursor: { updatedAt: string; id: string } | null = null;
  if (rawCursor) {
    cursor = decodeCursor(rawCursor);
    if (!cursor) return badInput(event, 'Invalid cursor');
  }
  const result = await db.query(
    `SELECT id::text AS id, COALESCE(title, '') AS title, updated_at
       FROM conversations
      WHERE user_id = $1
        AND deleted_at IS NULL
        AND (
          $2::timestamptz IS NULL
          OR (updated_at, id) < ($2::timestamptz, $3::uuid)
        )
      ORDER BY updated_at DESC, id DESC
      LIMIT $4`,
    [userId, cursor?.updatedAt ?? null, cursor?.id ?? null, PAGE + 1],
  );
  const rows = result.rows as Array<{ id: string; title: string; updated_at: Date }>;
  const page = rows.slice(0, PAGE);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > PAGE && last
      ? encodeCursor(new Date(last.updated_at).toISOString(), last.id)
      : null;
  return json(200, {
    items: page.map((row) => ({
      id: row.id,
      title: row.title,
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    nextCursor,
  });
}

async function listMessages(
  event: APIGatewayProxyEvent,
  db: ReturnType<typeof getAgentPool>,
  userId: string,
): Promise<APIGatewayProxyResult> {
  const id = event.pathParameters?.id;
  if (!id || !z.string().uuid().safeParse(id).success) return notFound(event);
  const owned = await db.query(
    `SELECT 1 FROM conversations
      WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL`,
    [id, userId],
  );
  if (owned.rows.length === 0) return notFound(event);
  const messages = await db.query(
    `SELECT id::text AS id, role, content, created_at
       FROM messages
      WHERE conversation_id = $1::uuid AND user_id = $2
      ORDER BY messages.id ASC`,
    [id, userId],
  );
  const pending = await db.query(
    `SELECT id::text AS id, action_type, payload, expires_at
       FROM pending_actions
      WHERE conversation_id = $1::uuid
        AND user_id = $2
        AND status = 'pending'
        AND expires_at > now()
      ORDER BY created_at DESC
      LIMIT 1`,
    [id, userId],
  );
  const pendingRow = (pending.rows[0] as {
    id: string;
    action_type: string;
    payload: { symbol?: string; text?: string };
    expires_at: Date;
  } | undefined) ?? null;
  return json(200, {
    messages: projectMessages(
      messages.rows as Array<{ id: string; role: string; content: unknown; created_at: Date }>,
      pendingRow,
    ),
  });
}

async function renameConversation(
  event: APIGatewayProxyEvent,
  db: ReturnType<typeof getAgentPool>,
  userId: string,
): Promise<APIGatewayProxyResult> {
  const id = event.pathParameters?.id;
  if (!id || !z.string().uuid().safeParse(id).success) return notFound(event);
  let body: unknown;
  try {
    body = JSON.parse(event.body ?? '');
  } catch {
    return badInput(event, 'Invalid JSON');
  }
  const parsed = z.object({ title: TitleSchema }).strict().safeParse(body);
  if (!parsed.success) return badInput(event, 'Title must be 1–80 characters');
  const updated = await db.query(
    `UPDATE conversations
        SET title = $3, updated_at = now()
      WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL
      RETURNING id`,
    [id, userId, parsed.data.title],
  );
  if (updated.rows.length === 0) return notFound(event);
  return empty(204);
}

async function deleteConversation(
  event: APIGatewayProxyEvent,
  db: ReturnType<typeof getAgentPool>,
  userId: string,
): Promise<APIGatewayProxyResult> {
  const id = event.pathParameters?.id;
  if (!id || !z.string().uuid().safeParse(id).success) return notFound(event);
  const updated = await db.query(
    `UPDATE conversations
        SET deleted_at = now(), updated_at = now()
      WHERE id = $1::uuid AND user_id = $2 AND deleted_at IS NULL
      RETURNING id`,
    [id, userId],
  );
  if (updated.rows.length === 0) return notFound(event);
  return empty(204);
}

export const handler = handleConversations;
