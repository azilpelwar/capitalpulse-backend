/**
 * Export everything a user owns as one JSON document (GET /account/export).
 *
 * Tables are discovered from the schema (every base table with a `user_id`
 * column, plus the Plaid accounts under the user's connections), so a table
 * added by a later migration is exported with no change here: it lands under
 * its mapped section, or under `other` until it is mapped.
 *
 * Credentials never leave: a column is left out when its name looks like a
 * token, secret, password, hash, cursor or encrypted value, or when its type
 * is binary or a search vector. `test/agent/account/export.test.ts` asserts
 * this against a fully seeded user.
 *
 * Rows keep their database column names; values are JSON as Postgres writes
 * them (dates 'YYYY-MM-DD', timestamps ISO 8601, amounts as numbers).
 */
import type { SpendingDb } from '../spending/db.js';
import { listUserTables } from './userData.js';

export const EXPORT_FORMAT = 'capitalpulse.account-export';
export const EXPORT_VERSION = 1;
/** Lambda answers are capped at 6 MB; stay well under it. */
export const MAX_EXPORT_BYTES = 5_000_000;

export type ExportRow = Record<string, unknown>;

/** Column names that hold (or point at) a credential, or bulky derived data. */
export const SENSITIVE_COLUMN_RE =
  /(token|secret|password|passwd|credential|encrypted|hash|fingerprint|verifier|cursor|api_?key|client_key|private|embedding|raw_text)/i;

/** Column types never exported: file bytes and search vectors. */
const SKIPPED_TYPES = new Set(['bytea', 'vector', 'tsvector']);

/** Short-lived OAuth state: nothing in it belongs in an export. */
const SKIPPED_TABLES = new Set(['gmail_oauth_states']);

export function isExportableColumn(name: string, udtName: string): boolean {
  return !SENSITIVE_COLUMN_RE.test(name) && !SKIPPED_TYPES.has(udtName.toLowerCase());
}

/** Where each table goes in the document. Unlisted tables go to `other.<table>`. */
const SECTIONS: Record<string, readonly [string, string?]> = {
  plaid_items: ['connections', 'plaid'],
  gmail_connections: ['connections', 'gmail'],
  broker_connections: ['connections', 'brokers'],
  disconnected_connections: ['connections', 'disconnected'],
  india_demat_accounts: ['connections', 'indiaAccounts'],
  india_identities: ['connections', 'indiaIdentity'],
  widget_tokens: ['connections', 'widgetLinks'],
  capture_tokens: ['connections', 'captureLinks'],
  plaid_accounts: ['accounts', 'investment'],
  bank_accounts: ['accounts', 'bank'],
  account_reported_totals: ['accounts', 'reportedTotals'],
  account_balance_history: ['history', 'accountBalances'],
  portfolios: ['portfolios'],
  holdings: ['holdings'],
  watchlist: ['watchlist'],
  investment_transactions: ['transactions', 'investment'],
  mf_transactions: ['transactions', 'mutualFund'],
  bank_transactions: ['transactions', 'spending'],
  merchant_categories: ['categories', 'merchantOverrides'],
  user_categories: ['categories', 'custom'],
  category_keyword_rules: ['categories', 'keywordRules'],
  payee_rules: ['categories', 'payeeRules'],
  match_decisions: ['transactions', 'matchDecisions'],
  user_memories: ['memories'],
  conversations: ['chat', 'conversations'],
  messages: ['chat', 'messages'],
  pending_actions: ['chat', 'pendingActions'],
  insight_preferences: ['settings', 'insightPreferences'],
  holding_sector_choices: ['settings', 'sectorChoices'],
  recurring_cancel_plans: ['settings', 'recurringCancelPlans'],
  statement_mappings: ['settings', 'statementMappings'],
  gmail_review_rules: ['settings', 'emailReviewRules'],
  gmail_parse_templates: ['settings', 'emailParseTemplates'],
  portfolio_snapshots: ['history', 'portfolioSnapshots'],
  holding_snapshots: ['history', 'holdingSnapshots'],
  ai_usage: ['history', 'aiUsage'],
  ai_insight_runs: ['history', 'aiInsightRuns'],
  cas_imports: ['imports', 'statements'],
  cas_positions: ['imports', 'positions'],
  mf_folios: ['imports', 'mutualFundFolios'],
  statement_jobs: ['imports', 'statementJobs'],
  statement_imports: ['imports', 'statementImports'],
  statement_import_files: ['imports', 'statementImportFiles'],
  statement_import_parts: ['imports', 'statementImportParts'],
  gmail_messages: ['imports', 'emailAlerts'],
  capture_events: ['imports', 'captureEvents'],
};

/** Bulky, derived or review-only sections dropped (in this order) when the document is too large. */
const OPTIONAL_SECTIONS: readonly string[] = [
  'history.holdingSnapshots',
  'imports.emailAlerts',
  'imports.captureEvents',
  'imports.statementJobs',
  'imports.statementImportParts',
  'imports.positions',
  'chat.messages',
];

export interface AccountExport {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  generatedAt: string;
  profile: ExportRow | null;
  connections: {
    plaid: ExportRow[];
    gmail: ExportRow[];
    brokers: ExportRow[];
    disconnected: ExportRow[];
    indiaAccounts: ExportRow[];
    indiaIdentity: ExportRow[];
    widgetLinks: ExportRow[];
    captureLinks: ExportRow[];
  };
  accounts: { investment: ExportRow[]; bank: ExportRow[]; reportedTotals: ExportRow[] };
  portfolios: ExportRow[];
  holdings: ExportRow[];
  watchlist: ExportRow[];
  transactions: { investment: ExportRow[]; mutualFund: ExportRow[]; spending: ExportRow[]; matchDecisions: ExportRow[] };
  categories: { merchantOverrides: ExportRow[]; custom: ExportRow[]; keywordRules: ExportRow[]; payeeRules: ExportRow[] };
  memories: ExportRow[];
  chat: { conversations: ExportRow[]; messages: ExportRow[]; pendingActions: ExportRow[] };
  settings: {
    insightPreferences: ExportRow[];
    recurringCancelPlans: ExportRow[];
    statementMappings: ExportRow[];
    emailReviewRules: ExportRow[];
    /** Saved field mappings for bank alert emails: where each field sits, never email text or values. */
    emailParseTemplates: ExportRow[];
  };
  history: { portfolioSnapshots: ExportRow[]; holdingSnapshots: ExportRow[]; aiUsage: ExportRow[]; aiInsightRuns: ExportRow[] };
  imports: {
    statements: ExportRow[];
    positions: ExportRow[];
    mutualFundFolios: ExportRow[];
    statementJobs: ExportRow[];
    /** Statement import batches, their files (never the file bytes) and the accounts found in them. */
    statementImports: ExportRow[];
    statementImportFiles: ExportRow[];
    statementImportParts: ExportRow[];
    emailAlerts: ExportRow[];
    captureEvents: ExportRow[];
  };
  /** Securities the rows above refer to by `security_id`. */
  securities: ExportRow[];
  /** Tables added after this document was last mapped, by table name. */
  other: Record<string, ExportRow[]>;
  /** Sections left out because the document would be too large, e.g. 'chat.messages'. */
  omitted: string[];
}

function emptyExport(generatedAt: string): AccountExport {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    generatedAt,
    profile: null,
    connections: { plaid: [], gmail: [], brokers: [], disconnected: [], indiaAccounts: [], indiaIdentity: [], widgetLinks: [], captureLinks: [] },
    accounts: { investment: [], bank: [], reportedTotals: [] },
    portfolios: [],
    holdings: [],
    watchlist: [],
    transactions: { investment: [], mutualFund: [], spending: [], matchDecisions: [] },
    categories: { merchantOverrides: [], custom: [], keywordRules: [], payeeRules: [] },
    memories: [],
    chat: { conversations: [], messages: [], pendingActions: [] },
    settings: { insightPreferences: [], recurringCancelPlans: [], statementMappings: [], emailReviewRules: [], emailParseTemplates: [] },
    history: { portfolioSnapshots: [], holdingSnapshots: [], aiUsage: [], aiInsightRuns: [] },
    imports: { statements: [], positions: [], mutualFundFolios: [], statementJobs: [], statementImports: [], statementImportFiles: [], statementImportParts: [], emailAlerts: [], captureEvents: [] },
    securities: [],
    other: {},
    omitted: [],
  };
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function exportableColumns(db: SpendingDb, table: string): Promise<string[]> {
  const result = await db.query(
    `SELECT column_name, udt_name
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
  return (result.rows as Array<{ column_name: string; udt_name: string }>)
    .filter((c) => isExportableColumn(String(c.column_name), String(c.udt_name)))
    .map((c) => String(c.column_name));
}

async function selectRows(db: SpendingDb, table: string, where: string, userId: string): Promise<ExportRow[]> {
  const columns = await exportableColumns(db, table);
  if (columns.length === 0) return [];
  const list = columns.map((c) => `t.${quoteIdent(c)}`).join(', ');
  const result = await db.query(
    `SELECT to_jsonb(x) AS row FROM (SELECT ${list} FROM ${quoteIdent(table)} t WHERE ${where} ORDER BY 1) x`,
    [userId],
  );
  return (result.rows as Array<{ row: ExportRow }>).map((r) => r.row);
}

function place(doc: AccountExport, table: string, rows: ExportRow[]): void {
  const path = SECTIONS[table];
  if (!path) {
    doc.other[table] = rows;
    return;
  }
  const [section, key] = path;
  const target = doc as unknown as Record<string, unknown>;
  if (key === undefined) target[section] = rows;
  else (target[section] as Record<string, ExportRow[]>)[key] = rows;
}

/** Drop optional sections, largest concern first, until the document fits. */
export function fitExport(doc: AccountExport, maxBytes: number = MAX_EXPORT_BYTES): { body: string; fits: boolean } {
  let body = JSON.stringify(doc);
  for (const path of OPTIONAL_SECTIONS) {
    if (Buffer.byteLength(body, 'utf8') <= maxBytes) break;
    const [section, key] = path.split('.') as [string, string];
    const holder = (doc as unknown as Record<string, Record<string, ExportRow[]>>)[section];
    if (!holder || !holder[key] || holder[key].length === 0) continue;
    holder[key] = [];
    doc.omitted.push(path);
    body = JSON.stringify(doc);
  }
  return { body, fits: Buffer.byteLength(body, 'utf8') <= maxBytes };
}

/** Build the export for one user. Every query is scoped to `userId`. */
export async function buildAccountExport(db: SpendingDb, userId: string, now: Date): Promise<AccountExport> {
  const doc = emptyExport(now.toISOString());
  const securityIds = new Set<number>();

  for (const table of await listUserTables(db)) {
    if (SKIPPED_TABLES.has(table)) continue;
    const rows = await selectRows(db, table, 't.user_id = $1', userId);
    for (const row of rows) {
      if (typeof row.security_id === 'number') securityIds.add(row.security_id);
    }
    if (table === 'users') doc.profile = rows[0] ?? null;
    else place(doc, table, rows);
  }

  // Accounts under the user's Plaid connections have no user_id of their own.
  doc.accounts.investment = await selectRows(
    db,
    'plaid_accounts',
    't.plaid_item_id IN (SELECT id FROM plaid_items WHERE user_id = $1)',
    userId,
  );

  if (securityIds.size > 0) {
    const result = await db.query(
      `SELECT to_jsonb(x) AS row
         FROM (SELECT id, market, symbol, exchange, isin, currency, name
                 FROM securities WHERE id = ANY($1::int[]) ORDER BY id) x`,
      [[...securityIds]],
    );
    doc.securities = (result.rows as Array<{ row: ExportRow }>).map((r) => r.row);
  }
  return doc;
}
