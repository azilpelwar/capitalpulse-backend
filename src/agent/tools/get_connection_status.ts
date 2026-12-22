/**
 * get_connection_status — the signed-in user's own links and whether each one
 * needs something, plus which optional features are switched on. Answers "why
 * is my data old" and "what do I still have to set up" from live state.
 *
 * Never returns tokens, email addresses, PAN digits, account numbers or raw
 * provider error codes.
 */
import { z } from 'zod';
import { questradeStatus } from '../brokers/questrade.js';
import { FEATURES, isFeatureOn, type FeatureKey } from '../features.js';
import { casStatus } from '../handlers/cas.js';
import { loadGmailStatus } from '../handlers/gmail.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDb, ToolDefinition } from './registry.js';
import { withReadOnlyTx } from './shared/readOnly.js';

export const getConnectionStatusInput = z.object({}).strict();

export type ConnectionLine = {
  name: string;
  via: string;
  feeds: 'investments' | 'spending';
  status: string;
  lastUpdated: string | null;
  whatToDo?: string;
};

const iso = (value: unknown): string | null => (value == null ? null : new Date(value as string | Date).toISOString());

const CAS_ACTIONS: Record<string, string> = {
  confirm_accounts: 'Answer whether Kite already covers each demat account.',
  wrong_password: "A statement couldn't be opened with the saved PAN or password. Correct them, or upload the PDF again.",
  no_statements_found: 'No statement was found in Gmail. Request one, or upload the PDF.',
  statements_stale: 'The last statement is old. Request a new one, or upload it.',
};

async function plaidLines(db: ToolDb, userId: string): Promise<ConnectionLine[]> {
  const result = await db.query(
    `SELECT institution_name, status, last_sync,
            COALESCE('transactions' = ANY(products), false) AS spending
       FROM plaid_items WHERE user_id = $1 ORDER BY institution_name, id`,
    [userId],
  );
  return (result.rows as Array<Record<string, unknown>>).map((row) => {
    const spending = row.spending === true;
    const status = String(row.status ?? 'active');
    const line: ConnectionLine = {
      name: String(row.institution_name ?? 'Linked institution'),
      via: 'Plaid',
      feeds: spending ? 'spending' : 'investments',
      status: status === 'login_required' ? 'Sign-in needed' : status === 'active' ? 'Connected' : 'Needs attention',
      lastUpdated: iso(row.last_sync),
    };
    if (status === 'login_required') {
      line.whatToDo = 'Disconnect it on Connections, then add it again.';
    } else if (status === 'active') {
      line.whatToDo = `Press ${spending ? 'Sync transactions' : 'Sync holdings'} on Connections to refresh it.`;
    } else {
      line.whatToDo = 'Try syncing it again. If it keeps failing, disconnect it and add it again.';
    }
    return line;
  });
}

async function kiteLine(db: ToolDb, userId: string): Promise<ConnectionLine[]> {
  const result = await db.query(
    `SELECT connected, last_sync_at FROM broker_connections WHERE user_id = $1 AND broker_type = 'kite'`,
    [userId],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return [];
  return [
    {
      name: 'Zerodha',
      via: 'Kite',
      feeds: 'investments',
      status: row.connected === true ? 'Connected' : 'Disconnected',
      lastUpdated: iso(row.last_sync_at),
      whatToDo: 'Zerodha ends the sign-in every morning (India time). Reconnect on Connections to bring in new trades.',
    },
  ];
}

export async function getConnectionStatusHandler(
  _input: z.infer<typeof getConnectionStatusInput>,
  ctx: ToolContext,
): Promise<unknown> {
  return withReadOnlyTx(ctx.db, async (db) => {
    const connections = [...(await plaidLines(db, ctx.userId)), ...(await kiteLine(db, ctx.userId))];

    const questrade = await questradeStatus(db, ctx.userId);
    if (questrade.connected || questrade.needsReconnect || questrade.disconnectedAt) {
      connections.push({
        name: 'Questrade',
        via: "Questrade's own API",
        feeds: 'investments',
        status: questrade.needsReconnect ? 'Reconnect needed' : questrade.connected ? 'Connected' : 'Disconnected',
        lastUpdated: questrade.lastSyncAt,
        ...(questrade.needsReconnect ? { whatToDo: 'Generate a new token at Questrade and connect again.' } : {}),
      });
    }

    const gmail = await loadGmailStatus(db, ctx.userId);
    if (gmail.connected) {
      const todo = [
        gmail.status === 'reconnect' ? 'Reconnect Gmail on Connections.' : '',
        gmail.needsSender.length > 0 ? 'Some banks still need their alert sender: use Find in my Gmail.' : '',
        gmail.backfill.status === 'running' || gmail.backfill.status === 'pending'
          ? 'Past emails are still being read in the background.'
          : '',
      ].filter(Boolean);
      connections.push({
        name: 'Gmail bank alerts',
        via: 'Gmail',
        feeds: 'spending',
        status:
          gmail.status === 'reconnect' ? 'Reconnect needed' : gmail.status === 'error' ? 'Last check failed' : 'Connected',
        lastUpdated: gmail.lastSuccessAt,
        ...(todo.length > 0 ? { whatToDo: todo.join(' ') } : {}),
      });
    }

    const cas = await casStatus(db, ctx.userId);
    if (cas.identity) {
      const todo = cas.attention.map((code) => CAS_ACTIONS[code]).filter(Boolean);
      connections.push({
        name: 'India investments',
        via: 'CAS statements',
        feeds: 'investments',
        status: todo.length > 0 ? 'Needs attention' : 'Connected',
        lastUpdated: cas.lastStatementDate,
        ...(todo.length > 0 ? { whatToDo: todo.join(' ') } : {}),
      });
    }

    const phones = await db.query(
      `SELECT count(*)::int AS n, max(last_used_at) AS last_used
         FROM capture_tokens WHERE user_id = $1 AND revoked_at IS NULL`,
      [ctx.userId],
    );
    const phone = phones.rows[0] as { n: number; last_used: unknown } | undefined;
    if (phone && phone.n > 0) {
      connections.push({
        name: phone.n === 1 ? 'iPhone capture' : `iPhone capture (${phone.n} phones)`,
        via: 'Apple Shortcut',
        feeds: 'spending',
        status: phone.last_used ? 'Connected' : 'Set up not finished',
        lastUpdated: iso(phone.last_used),
        ...(phone.last_used ? {} : { whatToDo: 'Run the shortcut once on the iPhone to finish the check.' }),
      });
    }

    const features = (Object.keys(FEATURES) as FeatureKey[]).map((key) => ({
      feature: FEATURES[key].name,
      switchedOn: isFeatureOn(key),
    }));
    return {
      connections,
      ...(connections.length === 0 ? { message: 'Nothing is connected yet.' } : {}),
      optionalFeatures: features,
    };
  });
}

export const getConnectionStatusTool: ToolDefinition<typeof getConnectionStatusInput> = {
  name: 'get_connection_status',
  label: TOOL_LABELS.get_connection_status,
  input: getConnectionStatusInput,
  handler: getConnectionStatusHandler,
};
