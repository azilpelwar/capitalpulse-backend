/**
 * GET  /account/export  -> the caller's data as one JSON document
 * POST /account/delete  { confirm: 'DELETE', reason?, comment? }
 *        -> { deleted: true, identityDeleted, sources }
 *
 * Order and failure handling of deletion: src/agent/account/deleteAccount.ts.
 * userId comes only from the clerkAuthorizer context; a caller can only
 * export or delete their own account.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  deleteAccount,
  deleteClerkUser,
  parseDeleteRequest,
  type DeleteAccountDeps,
} from '../account/deleteAccount.js';
import { buildAccountExport, fitExport } from '../account/exportData.js';
import { getAgentPool } from '../db.js';
import { getSecrets } from '../secrets.js';
import type { SpendingPool } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json, parseJsonBody } from '../spending/http.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = {
  ...corsHeaders('GET,POST,OPTIONS'),
  'Access-Control-Expose-Headers': 'Content-Disposition',
};

export type AccountHandlerDeps = {
  db?: SpendingPool;
  now?: () => Date;
  /** Test seam: replaces the Clerk secret lookup and the outbound calls. */
  deletion?: () => Promise<DeleteAccountDeps | null>;
  maxExportBytes?: number;
};

/** Real dependencies; null when the Clerk secret is not configured. */
async function defaultDeletionDeps(): Promise<DeleteAccountDeps | null> {
  const secrets = await getSecrets([], { optional: ['CLERK_SECRET_KEY'] });
  const secretKey = secrets.CLERK_SECRET_KEY;
  if (!secretKey) return null;
  return { deleteIdentity: (userId) => deleteClerkUser(secretKey, userId) };
}

export async function handleAccount(
  event: APIGatewayProxyEvent,
  deps: AccountHandlerDeps = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const route = `${event.httpMethod} ${event.resource ?? event.path}`;
  const now = (deps.now ?? (() => new Date()))();

  try {
    if (route === 'GET /account/export') {
      const db = deps.db ?? getAgentPool();
      const doc = await buildAccountExport(db, userId, now);
      if (doc.profile === null) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Account not found'));
      const { body, fits } = fitExport(doc, deps.maxExportBytes);
      if (!fits) {
        console.error('account export too large', { requestId: event.requestContext?.requestId, bytes: Buffer.byteLength(body, 'utf8') });
        return json(CORS, 413, errorBody(event, 'EXPORT_TOO_LARGE', 'Your data is too large to export in one file. Please contact support.'));
      }
      return {
        statusCode: 200,
        headers: {
          ...CORS,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Content-Disposition': `attachment; filename="capitalpulse-export-${now.toISOString().slice(0, 10)}.json"`,
        },
        body,
      };
    }

    if (route === 'POST /account/delete') {
      const parsed = parseDeleteRequest(parseJsonBody(event));
      if (!parsed.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', parsed.message));
      const deletion = await (deps.deletion ?? defaultDeletionDeps)();
      if (!deletion) {
        console.error('account delete: CLERK_SECRET_KEY is not configured; nothing was deleted');
        return json(CORS, 503, errorBody(event, 'ACCOUNT_DELETE_UNAVAILABLE', 'Account deletion is not available right now. Nothing was deleted.'));
      }
      const result = await deleteAccount(deps.db ?? getAgentPool(), userId, parsed.value, deletion);
      console.log('account deleted', { requestId: event.requestContext?.requestId, identityDeleted: result.identityDeleted, sources: result.sources });
      return json(CORS, 200, result);
    }

    return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Unsupported request'));
  } catch (error) {
    console.error('account request failed', { requestId: event.requestContext?.requestId, name: (error as Error)?.name });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handleAccount(event);
