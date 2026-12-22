/**
 * Statement import (docs/GMAIL.md, "Statement import"). Clerk authorizer on
 * every HTTP route; every query scoped by userId.
 *
 *   GET  /spending/accounts                 -> {accounts:[...]}  spending accounts to import into, each with a review of its statement rows
 *   POST /spending/statements/pdf   {fileName, dataBase64}  -> 202 {jobId}
 *   GET  /spending/statements/pdf/{id}       -> {status, statement?, error?}
 *   POST /spending/statements/import {account, rows}         -> {imported, skipped, duplicatesFlagged, accountId}
 *   GET  /spending/statements/mappings       -> {mappings:[{formatKey, bankName, mapping}]}
 *   PUT  /spending/statements/mappings {formatKey, bankName, mapping} -> {saved:true}
 *   POST /spending/statements/map-columns {headers, shapes} -> {mapping}  (masked shapes only, see csvMapping.ts)
 *
 *   Import batches (spending/imports.ts): many files, shown before saving, undoable.
 *   GET    /spending/account-kinds              -> {kinds:[{kind, label, treatment, keywords}]}
 *   GET    /spending/imports                    -> {imports:[...], coverage:[...]}
 *   POST   /spending/imports                    -> 201 {id}
 *   GET    /spending/imports/{id}               -> the import: files, accounts found, questions, preview / result
 *   POST   /spending/imports/{id}/files         {fileName, format:'csv', accounts:[...]} | {fileName, format:'pdf', dataBase64, password?} -> 201 {fileId}
 *   DELETE /spending/imports/{id}/files/{fileId} -> {removed:true}
 *   PUT    /spending/imports/{id}/accounts      {partIds, kind?, bankName?, last4?, currency?, targetAccountId?, skipped?} -> {saved:true}
 *   POST   /spending/imports/{id}/preview       -> 202 (the worker fills `preview`)
 *   POST   /spending/imports/{id}/apply         -> 202 (the worker fills `result`)
 *   POST   /spending/imports/{id}/undo          -> {undone:true}
 *   PUT    /spending/accounts/{id}/kind         {kind} -> {saved:true}
 *
 *   GET  /spending/matches                   -> {suggested, matched}  (spending/matches.ts)
 *   PUT  /spending/matches {a, b, decision}   -> {saved:true}  decision: 'same' | 'separate'
 *
 * Reading a PDF takes longer than API Gateway's 29 s, so POST .../pdf stores
 * the file as a job and invokes this same Lambda asynchronously
 * ({statementJobId}); the browser polls the job. The PDF bytes are deleted
 * when the job ends. CSV files are parsed in the browser and sent as rows.
 */
import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ToolInputSchema,
} from '@aws-sdk/client-bedrock-runtime';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { getAgentPool } from '../db.js';
import { DEFAULT_CHAT_MODEL_ID } from '../loop/cost.js';
import { checkFeatureCap, recordAiUsage, STATEMENTS_FEATURE } from '../usage/aiUsage.js';
import type { SpendingPool } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json } from '../spending/http.js';
import {
  importStatementRows,
  parseModelStatement,
  pdfLooksEncrypted,
  reviewStatements,
  STATEMENT_SYSTEM_PROMPT,
  STATEMENT_TOOL_NAME,
  legacyPdfStatement,
  MAX_STATEMENT_ROWS,
  statementToolSchema,
  validateRows,
  type PdfStatement,
  type StatementAccountInput,
  type StatementModel,
} from '../spending/statements.js';
import {
  MAPPING_SYSTEM_PROMPT,
  MAPPING_TOOL_NAME,
  MAPPING_TOOL_SCHEMA,
  MapColumnsSchema,
  mappingPrompt,
  parseModelMapping,
  SaveMappingSchema,
  type MappingModel,
} from '../spending/csvMapping.js';
import { decideMatch, listMatches } from '../spending/matches.js';
import { loadAccountKinds, type AccountKind } from '../spending/accountKinds.js';
import {
  addCsvFile,
  addPdfFile,
  answerParts,
  applyImport,
  changeAccountKind,
  coverage,
  createImport,
  getImport,
  isUuid,
  listImports,
  previewImport,
  readPdfFile,
  removeFile,
  resumePausedFiles,
  startImportJob,
  undoImport,
  type DetectedAccount,
  type ReadGate,
} from '../spending/imports.js';
import { lambdaPdfUnlocker, type PdfUnlocker } from '../spending/pdfUnlock.js';
import { getAuthorizerUserId } from './auth.js';

const CORS = corsHeaders('GET,POST,PUT,DELETE,OPTIONS');
/** Base64 of the PDF must fit Lambda's 6 MB request limit (Bedrock allows 4.5 MB). */
export const MAX_PDF_BYTES = 4_200_000;
const MAX_BODY_CHARS = 5_900_000;

export type StatementsDeps = {
  db?: SpendingPool;
  /** Start async processing of a job (default: async Lambda self-invoke). */
  startJob?: (jobId: string) => Promise<void>;
  /** Start any async work of this function (default: async Lambda self-invoke). */
  startWork?: (event: AsyncJobEvent) => Promise<void>;
  unlockPdf?: PdfUnlocker;
  model?: StatementModel;
  mappingModel?: MappingModel;
};

function parseBody(event: APIGatewayProxyEvent): Record<string, unknown> | null {
  if (!event.body || event.body.length > MAX_BODY_CHARS) return null;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const AccountSchema = z.union([
  z.object({ accountId: z.string().min(1).max(50) }).strict(),
  z
    .object({
      bankName: z.string().trim().min(1).max(100),
      accountType: z.string().min(1).max(40),
      last4: z.string().regex(/^\d{4}$/).nullable(),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .strict(),
]);

const MatchSchema = z
  .object({
    a: z.string().min(1).max(50),
    b: z.string().min(1).max(50).nullable(),
    decision: z.enum(['same', 'separate']),
  })
  .strict();

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const DetectedSchema = z
  .object({
    bankName: z.string().trim().max(100).nullable().optional(),
    kind: z.string().max(40).nullable().optional(),
    kindStated: z.boolean().optional(),
    kindText: z.string().max(100).nullable().optional(),
    last4: z.string().regex(/^\d{4}$/).nullable().optional(),
    currency: z.string().regex(/^[A-Za-z]{3}$/).nullable().optional(),
    periodFrom: isoDay.nullable().optional(),
    periodTo: isoDay.nullable().optional(),
    rows: z.array(z.unknown()).min(1).max(MAX_STATEMENT_ROWS),
  })
  .strict();

const AnswerSchema = z
  .object({
    partIds: z.array(z.string().uuid()).min(1).max(200),
    kind: z.string().min(1).max(40).optional(),
    bankName: z.string().trim().min(1).max(100).optional(),
    last4: z.string().regex(/^\d{4}$/).nullable().optional(),
    currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
    targetAccountId: z.string().min(1).max(50).nullable().optional(),
    skipped: z.boolean().optional(),
  })
  .strict();

async function selfInvoke(payload: AsyncJobEvent): Promise<void> {
  const fn = process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!fn) throw new Error('not on Lambda');
  const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
  const client = new LambdaClient({});
  await client.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(payload)) }));
}

async function defaultStartJob(jobId: string): Promise<void> {
  const fn = process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!fn) throw new Error('not on Lambda');
  const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
  const client = new LambdaClient({});
  await client.send(
    new InvokeCommand({
      FunctionName: fn,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ statementJobId: jobId })),
    }),
  );
}

/** The statement has more transactions than one read can return. */
export class StatementTooLongError extends Error {
  override name = 'StatementTooLongError';
}

/** Told what each model call used, so its cost can be recorded for the user. */
type UsageSink = (used: { modelId: string; inputTokens: number; outputTokens: number }) => Promise<void>;

/** Records statement-reading model calls against one user (src/agent/usage/aiUsage.ts). */
export function statementUsageSink(db: SpendingPool, userId: string): UsageSink {
  return async (used) => {
    await recordAiUsage(db, { userId, feature: STATEMENTS_FEATURE, ...used });
  };
}

/**
 * Asked before each PDF of an import is read: has this user reached the
 * statement-reading limit? A refused file waits (readPdfFile) until resetAt.
 */
export function statementReadGate(db: SpendingPool, now: () => Date = () => new Date()): ReadGate {
  return async (userId) => {
    const decision = await checkFeatureCap(db, userId, STATEMENTS_FEATURE, now());
    return decision.ok ? { ok: true } : { ok: false, resetAt: decision.resetAt };
  };
}

function bedrockModel(onUsage?: UsageSink): StatementModel {
  const client = new BedrockRuntimeClient({ region: process.env.REGION || process.env.AWS_REGION || 'us-east-1' });
  const modelId = process.env.STATEMENT_MODEL_ID?.trim() || DEFAULT_CHAT_MODEL_ID;
  return async (pdf, kinds) => {
    const response = await client.send(
      new ConverseCommand({
        modelId,
        system: [{ text: STATEMENT_SYSTEM_PROMPT }],
        messages: [
          {
            role: 'user',
            content: [
              { document: { format: 'pdf', name: 'statement', source: { bytes: pdf } } },
              { text: 'Extract every account and every transaction from this statement.' },
            ],
          },
        ],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: STATEMENT_TOOL_NAME,
                description: 'Record each account on the statement and every transaction.',
                inputSchema: { json: statementToolSchema(kinds) } as unknown as ToolInputSchema,
              },
            },
          ],
          toolChoice: { tool: { name: STATEMENT_TOOL_NAME } },
        },
        inferenceConfig: { maxTokens: 16_000, temperature: 0 },
      }),
    );
    // Recorded first: a cut-off answer was still paid for.
    await onUsage?.({
      modelId,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    });
    // A cut-off answer would silently drop the last transactions.
    if (response.stopReason === 'max_tokens') throw new StatementTooLongError();
    for (const block of response.output?.message?.content ?? []) {
      if ('toolUse' in block && block.toolUse?.name === STATEMENT_TOOL_NAME) return block.toolUse.input;
    }
    return null;
  };
}

function bedrockMappingModel(onUsage?: UsageSink): MappingModel {
  const client = new BedrockRuntimeClient({ region: process.env.REGION || process.env.AWS_REGION || 'us-east-1' });
  const modelId = process.env.STATEMENT_MODEL_ID?.trim() || DEFAULT_CHAT_MODEL_ID;
  return async (prompt) => {
    const response = await client.send(
      new ConverseCommand({
        modelId,
        system: [{ text: MAPPING_SYSTEM_PROMPT }],
        messages: [{ role: 'user', content: [{ text: prompt }] }],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: MAPPING_TOOL_NAME,
                description: 'Record which column holds which field.',
                inputSchema: { json: MAPPING_TOOL_SCHEMA } as unknown as ToolInputSchema,
              },
            },
          ],
          toolChoice: { tool: { name: MAPPING_TOOL_NAME } },
        },
        inferenceConfig: { maxTokens: 500, temperature: 0 },
      }),
    );
    await onUsage?.({
      modelId,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    });
    for (const block of response.output?.message?.content ?? []) {
      if ('toolUse' in block && block.toolUse?.name === MAPPING_TOOL_NAME) return block.toolUse.input;
    }
    return null;
  };
}

/** Async worker: read one queued PDF job. */
export async function processStatementJob(
  db: SpendingPool,
  jobId: string,
  model: StatementModel = bedrockModel(),
): Promise<void> {
  const claimed = await db.query(
    `UPDATE statement_jobs SET status = 'running', updated_at = now()
      WHERE id = $1::uuid AND status = 'queued'
      RETURNING pdf`,
    [jobId],
  );
  const row = claimed.rows[0] as { pdf: Buffer | null } | undefined;
  if (!row?.pdf) return;
  try {
    const kinds = await loadAccountKinds(db);
    const parsed = parseModelStatement(await model(Buffer.from(row.pdf), kinds), kinds);
    const statement = parsed ? legacyPdfStatement(parsed) : null;
    if (!statement) {
      await db.query(
        `UPDATE statement_jobs SET status = 'error', error_code = 'NO_TRANSACTIONS', pdf = NULL, updated_at = now() WHERE id = $1::uuid`,
        [jobId],
      );
      return;
    }
    await db.query(
      `UPDATE statement_jobs SET status = 'done', result = $2::jsonb, pdf = NULL, updated_at = now() WHERE id = $1::uuid`,
      [jobId, JSON.stringify(statement)],
    );
  } catch (error) {
    console.error('statement job failed', { jobId, name: (error as Error)?.name });
    await db.query(
      `UPDATE statement_jobs SET status = 'error', error_code = $2, pdf = NULL, updated_at = now() WHERE id = $1::uuid`,
      [jobId, error instanceof StatementTooLongError ? 'TOO_LONG' : 'READ_FAILED'],
    );
  }
}

/** Reads a PDF for an import file, turning a cut-off answer into its own error. */
function pdfReader(model: StatementModel) {
  return async (pdf: Buffer, kinds: readonly AccountKind[]): Promise<{ statement: PdfStatement | null; errorCode?: string }> => {
    try {
      return { statement: parseModelStatement(await model(pdf, kinds), kinds) };
    } catch (error) {
      if (error instanceof StatementTooLongError) return { statement: null, errorCode: 'TOO_LONG' };
      throw error;
    }
  };
}

const LIMIT_MESSAGE = 'You have reached the statement reading limit for now. Try again later.';

const ERROR_MESSAGES: Record<string, string> = {
  NO_TRANSACTIONS: 'No transactions were found in this PDF.',
  READ_FAILED: 'The PDF could not be read. Try a CSV export instead.',
  TOO_LONG: 'This PDF has too many transactions to read at once. Upload one statement period at a time, or use a CSV export.',
  START_FAILED: 'The PDF could not be queued. Try again.',
};

export async function handleStatements(
  event: APIGatewayProxyEvent,
  deps: StatementsDeps = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  const userId = getAuthorizerUserId(event);
  if (!userId) return json(CORS, 401, errorBody(event, 'UNAUTHORIZED', 'Unauthorized'));
  const route = `${event.httpMethod} ${event.resource ?? ''}`;

  try {
    const db = deps.db ?? getAgentPool();

    if (route === 'GET /spending/accounts') {
      const result = await db.query(
        `SELECT id, bank_name, account_type, account_number_last4, currency, source,
                source_metadata->>'accountName' AS account_name
           FROM bank_accounts
          WHERE user_id = $1 AND is_active = true AND source_metadata->>'feature' = 'spending'
          ORDER BY bank_name, account_number_last4`,
        [userId],
      );
      const reviews = await reviewStatements(db, userId);
      return json(CORS, 200, {
        accounts: (result.rows as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          institution: String(r.bank_name),
          name: r.account_name == null ? null : String(r.account_name),
          accountType: String(r.account_type),
          last4: r.account_number_last4 == null ? null : String(r.account_number_last4),
          currency: String(r.currency),
          source: String(r.source),
          statement: reviews.get(String(r.id)) ?? null,
        })),
      });
    }

    const importId = event.pathParameters?.id ?? '';
    const startWork = deps.startWork ?? selfInvoke;

    if (route === 'GET /spending/account-kinds') {
      const kinds = await loadAccountKinds(db);
      return json(CORS, 200, { kinds: kinds.map(({ kind, label, treatment, keywords }) => ({ kind, label, treatment, keywords })) });
    }

    if (route === 'GET /spending/imports') {
      return json(CORS, 200, { imports: await listImports(db, userId), coverage: await coverage(db, userId) });
    }

    if (route === 'POST /spending/imports') return json(CORS, 201, { id: await createImport(db, userId) });

    if (route.startsWith('GET /spending/imports/') || route.startsWith('POST /spending/imports/') ||
        route.startsWith('PUT /spending/imports/') || route.startsWith('DELETE /spending/imports/')) {
      if (!isUuid(importId)) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid import id'));
    }

    if (route === 'GET /spending/imports/{id}') {
      // Files that waited for a usage limit are started again once the wait is over.
      for (const fileId of await resumePausedFiles(db, userId, importId)) {
        await startWork({ statementFileId: fileId }).catch(() => undefined);
      }
      const view = await getImport(db, userId, importId);
      return view ? json(CORS, 200, view) : json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Import not found'));
    }

    if (route === 'POST /spending/imports/{id}/files') {
      const body = parseBody(event);
      const fileName = typeof body?.fileName === 'string' ? body.fileName.slice(0, 200) : 'statement';
      const refused = (code: string) =>
        code === 'NOT_FOUND'
          ? json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Import not found'))
          : code === 'TOO_MANY_FILES'
            ? json(CORS, 409, errorBody(event, 'TOO_MANY_FILES', 'This import is full. Import these files, then start another.'))
            : json(CORS, 409, errorBody(event, 'NOT_EDITABLE', 'This import is already saved. Start a new one.'));
      if (body?.format === 'csv') {
        const parsed = z.array(DetectedSchema).min(1).max(50).safeParse(body.accounts);
        if (!parsed.success) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Send the accounts found in the file, each with its rows'));
        const accounts: DetectedAccount[] = [];
        for (const a of parsed.data) {
          const rows = validateRows(a.rows);
          if (!rows.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', rows.message));
          accounts.push({
            bankName: a.bankName || null,
            kind: a.kind ?? null,
            kindStated: a.kindStated === true,
            kindText: a.kindText ?? null,
            last4: a.last4 ?? null,
            currency: a.currency ? a.currency.toUpperCase() : null,
            periodFrom: a.periodFrom && a.periodTo ? a.periodFrom : null,
            periodTo: a.periodFrom && a.periodTo ? a.periodTo : null,
            balanceCheck: null,
            balanceDifference: null,
            rows: rows.rows,
          });
        }
        const added = await addCsvFile(db, userId, importId, fileName, accounts);
        return added.ok ? json(CORS, 201, { fileId: added.fileId }) : refused(added.code);
      }
      if (body?.format === 'pdf') {
        let pdf = Buffer.from(typeof body.dataBase64 === 'string' ? body.dataBase64 : '', 'base64');
        if (pdf.length === 0 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
          return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Upload a PDF file'));
        }
        if (pdf.length > MAX_PDF_BYTES) return json(CORS, 413, errorBody(event, 'PDF_TOO_LARGE', 'PDF must be 4 MB or smaller'));
        if (pdfLooksEncrypted(pdf)) {
          const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
          if (!password) return json(CORS, 422, errorBody(event, 'PDF_PASSWORD', 'This PDF is password-protected. Enter its password.'));
          const unlocked = await (deps.unlockPdf ?? lambdaPdfUnlocker())(pdf, password);
          if (!unlocked.ok) {
            return unlocked.error === 'wrong_password'
              ? json(CORS, 422, errorBody(event, 'PDF_PASSWORD_WRONG', 'That password did not open the PDF.'))
              : json(CORS, 422, errorBody(event, 'PDF_UNLOCK_FAILED', 'This PDF could not be unlocked. Save an unlocked copy and upload that.'));
          }
          pdf = unlocked.pdf;
        }
        const added = await addPdfFile(db, userId, importId, fileName, pdf);
        if (!added.ok) return refused(added.code);
        try {
          await startWork({ statementFileId: added.fileId });
        } catch {
          await db.query(
            `UPDATE statement_import_files SET status = 'error', error_code = 'START_FAILED', pdf = NULL WHERE id = $1::uuid`,
            [added.fileId],
          );
        }
        return json(CORS, 201, { fileId: added.fileId });
      }
      return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'format must be csv or pdf'));
    }

    if (route === 'DELETE /spending/imports/{id}/files/{fileId}') {
      const fileId = event.pathParameters?.fileId ?? '';
      if (!isUuid(fileId)) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid file id'));
      const removed = await removeFile(db, userId, importId, fileId);
      return removed ? json(CORS, 200, { removed: true }) : json(CORS, 404, errorBody(event, 'NOT_FOUND', 'File not found'));
    }

    if (route === 'PUT /spending/imports/{id}/accounts') {
      const parsed = AnswerSchema.safeParse(parseBody(event));
      if (!parsed.success) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {partIds} and what to change'));
      const { partIds, ...rest } = parsed.data;
      const answer = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
      const saved = await answerParts(db, userId, importId, partIds, answer);
      if (saved === 'ok') return json(CORS, 200, { saved: true });
      if (saved === 'NOT_FOUND') return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Import not found'));
      if (saved === 'NOT_EDITABLE') return json(CORS, 409, errorBody(event, 'NOT_EDITABLE', 'This import is already saved.'));
      return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'That kind of account or account is not known'));
    }

    if (route === 'POST /spending/imports/{id}/preview' || route === 'POST /spending/imports/{id}/apply') {
      const action = route.endsWith('/apply') ? 'apply' : 'preview';
      const started = await startImportJob(db, userId, importId, action);
      if (started === 'NOT_FOUND') return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Import not found'));
      if (started === 'NOT_EDITABLE') return json(CORS, 409, errorBody(event, 'NOT_EDITABLE', 'This import is already saved.'));
      if (started === 'STILL_READING') return json(CORS, 409, errorBody(event, 'STILL_READING', 'Some files are still being read.'));
      if (started === 'PAUSED_FILES') {
        return json(CORS, 409, errorBody(event, 'PAUSED_FILES', 'Some files are waiting to be read. Remove them to import the rest now, or come back when they have been read.'));
      }
      try {
        await startWork({ importJob: { id: importId, userId, action } });
      } catch {
        await db.query(
          `UPDATE statement_imports SET status = 'draft', error_code = 'START_FAILED' WHERE id = $1::uuid AND user_id = $2`,
          [importId, userId],
        );
        return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
      }
      return json(CORS, 202, { started: true });
    }

    if (route === 'POST /spending/imports/{id}/undo') {
      const undone = await undoImport(db, userId, importId);
      if (undone === 'NOT_FOUND') return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Import not found'));
      if (undone === 'NOT_APPLIED') return json(CORS, 409, errorBody(event, 'NOT_APPLIED', 'Only a saved import can be undone.'));
      return json(CORS, 200, { undone: true });
    }

    if (route === 'PUT /spending/accounts/{id}/kind') {
      const kind = parseBody(event)?.kind;
      if (typeof kind !== 'string' || !importId) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {kind}'));
      const changed = await changeAccountKind(db, userId, importId, kind);
      if (changed === 'NOT_FOUND') return json(CORS, 404, errorBody(event, 'ACCOUNT_NOT_FOUND', 'Account not found'));
      if (changed === 'INVALID') return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'That kind of account cannot hold imported transactions'));
      return json(CORS, 200, { saved: true });
    }

    if (route === 'GET /spending/matches') return json(CORS, 200, await listMatches(db, userId));

    if (route === 'PUT /spending/matches') {
      const parsed = MatchSchema.safeParse(parseBody(event));
      if (!parsed.success) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {a, b, decision}'));
      const saved = await decideMatch(db, userId, parsed.data.a, parsed.data.b, parsed.data.decision);
      if (!saved) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'That match no longer exists'));
      return json(CORS, 200, { saved: true });
    }

    if (route === 'GET /spending/statements/mappings') {
      const r = await db.query(
        `SELECT format_key, bank_name, mapping FROM statement_mappings WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100`,
        [userId],
      );
      return json(CORS, 200, {
        mappings: (r.rows as Array<Record<string, unknown>>).map((m) => ({
          formatKey: String(m.format_key),
          bankName: String(m.bank_name),
          mapping: m.mapping,
        })),
      });
    }

    if (route === 'PUT /spending/statements/mappings') {
      const parsed = SaveMappingSchema.safeParse(parseBody(event));
      if (!parsed.success) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Expected {formatKey, bankName, mapping}'));
      await db.query(
        `INSERT INTO statement_mappings (user_id, format_key, bank_name, mapping)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (user_id, format_key)
         DO UPDATE SET bank_name = EXCLUDED.bank_name, mapping = EXCLUDED.mapping, updated_at = now()`,
        [userId, parsed.data.formatKey, parsed.data.bankName, JSON.stringify(parsed.data.mapping)],
      );
      return json(CORS, 200, { saved: true });
    }

    if (route === 'POST /spending/statements/map-columns') {
      const parsed = MapColumnsSchema.safeParse(parseBody(event));
      if (!parsed.success) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Send header names and column shapes only'));
      }
      const limit = await checkFeatureCap(db, userId, STATEMENTS_FEATURE);
      if (!limit.ok) return json(CORS, 429, errorBody(event, 'USAGE_LIMIT', LIMIT_MESSAGE));
      const raw = await (deps.mappingModel ?? bedrockMappingModel(statementUsageSink(db, userId)))(mappingPrompt(parsed.data));
      const mapping = parseModelMapping(raw, parsed.data.headers.length);
      if (!mapping) return json(CORS, 422, errorBody(event, 'NO_MAPPING', 'Could not work out the columns. Pick them yourself.'));
      return json(CORS, 200, { mapping });
    }

    if (route === 'POST /spending/statements/pdf') {
      const body = parseBody(event);
      const data = typeof body?.dataBase64 === 'string' ? body.dataBase64 : '';
      const fileName = typeof body?.fileName === 'string' ? body.fileName.slice(0, 200) : 'statement.pdf';
      const pdf = Buffer.from(data, 'base64');
      if (pdf.length === 0 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Upload a PDF file'));
      }
      if (pdf.length > MAX_PDF_BYTES) {
        return json(CORS, 413, errorBody(event, 'PDF_TOO_LARGE', 'PDF must be 4 MB or smaller'));
      }
      if (pdfLooksEncrypted(pdf)) {
        return json(CORS, 422, errorBody(event, 'PDF_PASSWORD', 'This PDF is password-protected. Open it, save or print an unlocked copy, and upload that.'));
      }
      const limit = await checkFeatureCap(db, userId, STATEMENTS_FEATURE);
      if (!limit.ok) return json(CORS, 429, errorBody(event, 'USAGE_LIMIT', LIMIT_MESSAGE));
      await db.query(`DELETE FROM statement_jobs WHERE created_at < now() - interval '7 days'`);
      const created = await db.query(
        `INSERT INTO statement_jobs (user_id, file_name, pdf) VALUES ($1, $2, $3) RETURNING id::text AS id`,
        [userId, fileName, pdf],
      );
      const jobId = String((created.rows[0] as { id: string }).id);
      try {
        await (deps.startJob ?? defaultStartJob)(jobId);
      } catch {
        await db.query(
          `UPDATE statement_jobs SET status = 'error', error_code = 'START_FAILED', pdf = NULL WHERE id = $1::uuid`,
          [jobId],
        );
        return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
      }
      return json(CORS, 202, { jobId });
    }

    if (route === 'GET /spending/statements/pdf/{id}') {
      const id = event.pathParameters?.id ?? '';
      if (!z.string().uuid().safeParse(id).success) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Invalid job id'));
      }
      const r = await db.query(
        `SELECT status, result, error_code FROM statement_jobs WHERE id = $1::uuid AND user_id = $2`,
        [id, userId],
      );
      const row = r.rows[0] as { status: string; result: unknown; error_code: string | null } | undefined;
      if (!row) return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Job not found'));
      return json(CORS, 200, {
        status: row.status,
        statement: row.status === 'done' ? row.result : null,
        error: row.error_code ? (ERROR_MESSAGES[row.error_code] ?? ERROR_MESSAGES.READ_FAILED) : null,
      });
    }

    if (route === 'POST /spending/statements/import') {
      const body = parseBody(event);
      const account = AccountSchema.safeParse(body?.account);
      if (!account.success) {
        return json(CORS, 400, errorBody(event, 'INVALID_INPUT', 'Choose an account, or give bank name, type, last 4 and currency'));
      }
      const rows = validateRows(body?.rows);
      if (!rows.ok) return json(CORS, 400, errorBody(event, 'INVALID_INPUT', rows.message));
      const result = await importStatementRows(db, userId, account.data as StatementAccountInput, rows.rows);
      if (!result) return json(CORS, 404, errorBody(event, 'ACCOUNT_NOT_FOUND', 'Account not found'));
      return json(CORS, 200, result);
    }

    return json(CORS, 404, errorBody(event, 'NOT_FOUND', 'Unknown route'));
  } catch (error) {
    console.error('statements handler failed', {
      requestId: event.requestContext?.requestId,
      route,
      name: (error as Error)?.name,
    });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

/** Who owns a queued row, so the model call can be recorded against them. */
async function ownerOf(db: SpendingPool, table: 'statement_jobs' | 'statement_import_files', id: string): Promise<string | null> {
  if (!isUuid(id)) return null;
  const r = await db.query(`SELECT user_id FROM ${table} WHERE id = $1::uuid`, [id]);
  return (r.rows[0] as { user_id: string } | undefined)?.user_id ?? null;
}

/** The Bedrock reader, recording what it uses when the owner is known. */
function recordingModel(db: SpendingPool, userId: string | null): StatementModel {
  return bedrockModel(userId ? statementUsageSink(db, userId) : undefined);
}

type AsyncJobEvent = {
  statementJobId?: unknown;
  statementFileId?: unknown;
  importJob?: { id: string; userId: string; action: 'preview' | 'apply' };
};

export const handler = async (event: APIGatewayProxyEvent | AsyncJobEvent) => {
  const jobId = (event as AsyncJobEvent).statementJobId;
  if (typeof jobId === 'string') {
    const db = getAgentPool();
    await processStatementJob(db, jobId, recordingModel(db, await ownerOf(db, 'statement_jobs', jobId)));
    return { ok: true };
  }
  const async = event as AsyncJobEvent;
  if (typeof async.statementFileId === 'string') {
    const db = getAgentPool();
    const owner = await ownerOf(db, 'statement_import_files', async.statementFileId);
    await readPdfFile(db, async.statementFileId, pdfReader(recordingModel(db, owner)), statementReadGate(db));
    return { ok: true };
  }
  if (async.importJob && isUuid(async.importJob.id) && typeof async.importJob.userId === 'string') {
    const { id, userId, action } = async.importJob;
    await (action === 'apply' ? applyImport : previewImport)(getAgentPool(), userId, id);
    return { ok: true };
  }
  return handleStatements(event as APIGatewayProxyEvent);
};
