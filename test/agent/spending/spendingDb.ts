/**
 * Disposable-Postgres helper for spending tests (CI=true or RUN_DB_SMOKE=1,
 * same gate as the tools harness). Owns two synthetic users and deletes only
 * their rows.
 */
import { Client } from 'pg';
import type { SpendingDb } from '../../../src/agent/spending/db';

export const shouldRunSpendingDb =
  process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

export const SPEND_USER = { A: 'user_spend_a', B: 'user_spend_b' } as const;

let client: Client | null = null;

export async function openSpendingDb(): Promise<Client> {
  if (!client) {
    client = new Client({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      database: process.env.DB_NAME || 'portfolio_ai',
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
    });
    await client.connect();
  }
  await cleanSpendingDb();
  await client.query(
    `INSERT INTO users (user_id, first_name, last_name, email) VALUES
       ($1, 'Spend', 'Alpha', 'spend-a@example.test'),
       ($2, 'Spend', 'Beta', 'spend-b@example.test')
     ON CONFLICT (user_id) DO NOTHING`,
    [SPEND_USER.A, SPEND_USER.B],
  );
  return client;
}

export async function cleanSpendingDb(): Promise<void> {
  if (!client) return;
  const users = [SPEND_USER.A, SPEND_USER.B];
  await client.query(`DELETE FROM gmail_messages WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM gmail_review_rules WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM gmail_parse_templates WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM gmail_oauth_states WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM gmail_connections WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM statement_jobs WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM statement_imports WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM statement_mappings WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM bank_transactions WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM bank_accounts WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM merchant_categories WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM user_categories WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM category_keyword_rules WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM match_decisions WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM payee_rules WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM widget_tokens WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM capture_events WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM capture_tokens WHERE user_id = ANY($1::text[])`, [users]);
  await client.query(`DELETE FROM plaid_items WHERE user_id = ANY($1::text[])`, [users]);
}

export async function closeSpendingDb(): Promise<void> {
  if (!client) return;
  await cleanSpendingDb();
  await client.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
  await client.end();
  client = null;
}

/** The pg Client as a SpendingDb (no connect(): it is already dedicated). */
export function asDb(c: Client): SpendingDb {
  return { query: (text, values) => c.query(text, values) as Promise<{ rows: unknown[] }> };
}

/** Today's date in UTC, matching CURRENT_DATE in the CI container. */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

export async function insertPlaidItem(
  c: Client,
  userId: string,
  plaidItemId: string,
  products: string[] | null = ['transactions'],
): Promise<number> {
  const r = await c.query<{ id: number }>(
    `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, institution_id, access_token, status, products)
     VALUES ($1, $2, 'Example Bank', 'ins_example', 'access-sandbox-synthetic', 'active', $3::text[])
     RETURNING id`,
    [userId, plaidItemId, products],
  );
  return Number(r.rows[0]!.id);
}
