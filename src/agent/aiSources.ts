/**
 * Sources of transaction rows that no model may see.
 *
 * `AI_HIDDEN_SOURCES` is a comma-separated list of `bank_transactions.source`
 * values (for example `gmail`). It is empty by default, so nothing is hidden.
 * With a source listed:
 *   - Ask AI (get_transactions, search_transactions, get_spending,
 *     get_spending_trend and the spending charts) leaves its rows out;
 *   - AI-written insights are not made for pages whose facts can hold its
 *     rows (the page keeps its rule insights);
 *   - `yarn kb:backfill-transactions` builds no search-index entry for its rows and
 *     clears the entries it made earlier.
 * The pages themselves are not changed: they still show every row.
 *
 * Any source name works, also one added later: nothing here lists them.
 */
import type { ToolDb } from './tools/registry.js';

const SOURCE_RE = /^[a-z0-9_-]{1,40}$/;

export function aiHiddenSources(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  for (const part of (env.AI_HIDDEN_SOURCES ?? '').split(',')) {
    const source = part.trim().toLowerCase();
    if (SOURCE_RE.test(source)) seen.add(source);
  }
  return [...seen].sort();
}

/**
 * SQL condition that keeps a row when its source is not hidden. `param` is
 * the placeholder of a text[] holding {@link aiHiddenSources}; an empty array
 * keeps every row.
 */
export function visibleToAiSql(column: string, param: string): string {
  return `COALESCE(${column}, '') <> ALL(${param}::text[])`;
}

/** True when the user has any row from a hidden source. */
export async function userHasHiddenRows(
  db: Pick<ToolDb, 'query'>,
  userId: string,
  hidden: readonly string[],
): Promise<boolean> {
  if (hidden.length === 0) return false;
  const found = await db.query(
    `SELECT 1 FROM bank_transactions WHERE user_id = $1 AND source = ANY($2::text[]) LIMIT 1`,
    [userId, hidden],
  );
  return found.rows.length > 0;
}
