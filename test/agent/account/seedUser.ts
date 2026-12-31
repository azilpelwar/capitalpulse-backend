/**
 * Seeds one row in every per-user table for the account export / deletion
 * tests (disposable CI Postgres only). Secret-looking values carry the marker
 * `SECRETMARK` so a test can assert none of them ever leaves the database.
 */
import type { Client } from 'pg';
import { encryptToken } from '../../../src/agent/tokenCrypto';

export const SECRET_MARK = 'SECRETMARK';

/** Every table that holds per-user rows as of migration 032. */
export const KNOWN_USER_TABLES = [
  'ai_usage',
  'account_balance_history',
  'account_reported_totals',
  'ai_insight_runs',
  'bank_accounts',
  'bank_transactions',
  'broker_connections',
  'capture_events',
  'capture_tokens',
  'cas_imports',
  'cas_positions',
  'category_keyword_rules',
  'conversations',
  'disconnected_connections',
  'gmail_connections',
  'gmail_messages',
  'gmail_oauth_states',
  'gmail_parse_templates',
  'gmail_review_rules',
  'holding_sector_choices',
  'holding_snapshots',
  'holdings',
  'india_demat_accounts',
  'india_identities',
  'insight_preferences',
  'investment_transactions',
  'match_decisions',
  'merchant_categories',
  'messages',
  'mf_folios',
  'mf_transactions',
  'payee_rules',
  'pending_actions',
  'plaid_items',
  'portfolio_snapshots',
  'portfolios',
  'recurring_cancel_plans',
  'statement_import_files',
  'statement_import_parts',
  'statement_imports',
  'statement_jobs',
  'statement_mappings',
  'user_categories',
  'user_memories',
  'users',
  'watchlist',
  'widget_tokens',
] as const;

export type SeededUser = {
  plaidAccessTokens: string[];
  googleRefreshToken: string;
  securityId: number;
};

export async function seedSecurity(c: Client, symbol: string): Promise<number> {
  await c.query(`DELETE FROM securities WHERE market = 'CA' AND symbol = $1`, [symbol]);
  const r = await c.query<{ id: number }>(
    `INSERT INTO securities (market, symbol, currency, name) VALUES ('CA', $1, 'CAD', 'Example Fund') RETURNING id`,
    [symbol],
  );
  return Number(r.rows[0]!.id);
}

/** `tag` keeps unique columns apart when two users are seeded. */
export async function seedFullUser(c: Client, userId: string, tag: string, securityId: number): Promise<SeededUser> {
  const q = (text: string, values: unknown[] = []) => c.query(text, values);
  const mark = (name: string) => `${SECRET_MARK}-${name}-${tag}`;
  const hash64 = (ch: string) => (ch + tag).padEnd(64, ch).slice(0, 64);

  await q(`INSERT INTO users (user_id, first_name, last_name, email) VALUES ($1, 'Sam', 'Example', $2)`, [userId, `${tag}@example.test`]);
  const portfolio = await q(`INSERT INTO portfolios (user_id, name) VALUES ($1, 'My Portfolio') RETURNING id`, [userId]);
  const portfolioId = portfolio.rows[0].id as number;

  const plaidAccessTokens = [mark('plaid-access-1'), mark('plaid-access-2')];
  const item = await q(
    `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, institution_id, access_token, status, products, transactions_cursor)
     VALUES ($1, $2, 'Example Brokerage', 'ins_example', $3, 'active', ARRAY['investments'], $4) RETURNING id`,
    [userId, `item-${tag}-1`, await encryptToken(plaidAccessTokens[0] as string), mark('cursor')],
  );
  const itemId = item.rows[0].id as number;
  // A legacy row whose token was stored before encryption.
  await q(
    `INSERT INTO plaid_items (user_id, plaid_item_id, institution_name, access_token, products)
     VALUES ($1, $2, 'Example Bank', $3, ARRAY['transactions'])`,
    [userId, `item-${tag}-2`, plaidAccessTokens[1]],
  );
  const account = await q(
    `INSERT INTO plaid_accounts (plaid_item_id, plaid_account_id, account_name, account_type, mask, currency)
     VALUES ($1, $2, 'TFSA', 'tfsa', '4321', 'CAD') RETURNING id`,
    [itemId, `acct-${tag}`],
  );
  const plaidAccountId = account.rows[0].id as number;

  const holding = await q(
    `INSERT INTO holdings (user_id, portfolio_id, symbol, company_name, shares, average_price, current_price, current_value, currency,
                           broker_source, plaid_account_id, security_id, instrument_token)
     VALUES ($1, $2, 'ZACC.TO', 'Example Fund', 10, 9, 12, 120, 'CAD', 'plaid', $3, $4, 'tok-instrument') RETURNING id`,
    [userId, portfolioId, plaidAccountId, securityId],
  );
  await q(`INSERT INTO watchlist (user_id, security_id) VALUES ($1, $2)`, [userId, securityId]);
  await q(
    `INSERT INTO investment_transactions (user_id, plaid_item_id, plaid_account_id, external_id, trade_date, type, symbol, quantity, price, amount, currency, security_id)
     VALUES ($1, $2, $3, $4, '2026-03-03', 'buy', 'ZACC.TO', 10, 9, 90, 'CAD', $5)`,
    [userId, itemId, plaidAccountId, `itx-${tag}`, securityId],
  );
  await q(
    `INSERT INTO holding_snapshots (snapshot_date, holding_id, user_id, security_id, symbol, currency, shares, price, market_value)
     VALUES ('2026-03-04', $1, $2, $3, 'ZACC.TO', 'CAD', 10, 12, 120)`,
    [holding.rows[0].id, userId, securityId],
  );
  await q(
    `INSERT INTO portfolio_snapshots (user_id, snapshot_date, currency, market_value, holdings_count) VALUES ($1, '2026-03-04', 'CAD', 120, 1)`,
    [userId],
  );

  await q(
    `INSERT INTO broker_connections (user_id, broker_type, connected, access_token_encrypted, refresh_token_encrypted, broker_user_name)
     VALUES ($1, 'kite', true, $2, $3, 'Sam E'), ($1, 'questrade', true, $2, $3, 'Sam E')`,
    [userId, mark('broker-access'), mark('broker-refresh')],
  );

  const googleRefreshToken = mark('google-refresh');
  await q(
    `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks)
     VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', ARRAY['example_bank'])`,
    [`gm_${tag}`, userId, `${tag}@mail.example.test`, await encryptToken(mark('google-access')), await encryptToken(googleRefreshToken)],
  );
  await q(
    `INSERT INTO gmail_oauth_states (state_hash, user_id, client_key, code_verifier, expires_at) VALUES ($1, $2, 'default', $3, now() + interval '10 minutes')`,
    [hash64('a'), userId, mark('pkce-verifier')],
  );
  await q(
    `INSERT INTO gmail_messages (user_id, message_id, sender, subject, status) VALUES ($1, $2, 'alerts@bank.example.test', 'You made a purchase', 'parsed')`,
    [userId, `msg-${tag}`],
  );
  await q(`INSERT INTO gmail_review_rules (user_id, sender, subject_key) VALUES ($1, 'alerts@bank.example.test', 'statement ready')`, [userId]);
  // What a saved mapping holds: where each field sits and the user's choices.
  await q(
    `INSERT INTO gmail_parse_templates (user_id, sender, subject_key, template) VALUES ($1, 'alerts@bank.example.test', 'you spent $# at a store', $2::jsonb)`,
    [
      userId,
      JSON.stringify({
        amount: { context: 'purchase of', nth: 0, index: 0 },
        date: null,
        card: { context: 'card ending in', nth: 0, index: 0 },
        merchant: { context: 'at', nth: 0, index: 0 },
        direction: 'debit',
        accountType: 'credit_card',
        kind: 'purchase',
      }),
    ],
  );
  await q(
    `INSERT INTO disconnected_connections (user_id, kind, ref, name, purpose) VALUES ($1, 'plaid', 'spending:ins_old', 'Old Bank', 'spending')`,
    [userId],
  );

  await q(
    `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, current_balance, source, source_metadata)
     VALUES ($1, $2, 'Example Bank', 'credit_card', '1111', 'CAD', 250.5, 'plaid', '{"feature":"spending"}')`,
    [`ba_acc_${tag}`, userId],
  );
  await q(
    `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type,
                                    category, source, external_id, spend_kind, raw_text)
     VALUES ($1, $2, $3, '2026-12-05', 'EXAMPLE GROCER 123', 'Example Grocer', 42.1, 'debit', 'groceries', 'plaid', $4, 'purchase', $5)`,
    [`bt_acc_${tag}`, `ba_acc_${tag}`, userId, `ext-${tag}`, mark('raw-email-text')],
  );
  await q(`INSERT INTO merchant_categories (user_id, merchant_key, category) VALUES ($1, 'EXAMPLE GROCER', 'groceries')`, [userId]);
  await q(`INSERT INTO user_categories (user_id, key, label) VALUES ($1, 'c_pets', 'Pets')`, [userId]);
  await q(`INSERT INTO category_keyword_rules (user_id, keyword, category, priority) VALUES ($1, 'EXAMPLE PET*', 'c_pets', 5)`, [userId]);
  await q(
    `INSERT INTO ai_usage (user_id, feature, model_id, input_tokens, output_tokens, cost_usd) VALUES ($1, 'statements', 'example-model', 1000, 500, 0.0105)`,
    [userId],
  );
  await q(
    `INSERT INTO ai_insight_runs (user_id, page, facts_hash, result, model_id, cost_usd) VALUES ($1, 'spending', 'example', '{"insights":[]}'::jsonb, 'example-model', 0.008)`,
    [userId],
  );
  await q(`INSERT INTO match_decisions (user_id, row_a, decision) VALUES ($1, 'bt_example', 'separate')`, [userId]);
  await q(
    `INSERT INTO account_reported_totals (user_id, source, account_ref, label, currency, reported_value) VALUES ($1, 'plaid', 'example-account', 'Example Broker TFSA', 'CAD', 1234.56)`,
    [userId],
  );
  await q(`INSERT INTO payee_rules (user_id, payee_key, direction, treat_as) VALUES ($1, 'EXAMPLE PERSON', 'debit', 'leave_out')`, [userId]);
  await q(`INSERT INTO widget_tokens (user_id, label, token_hash) VALUES ($1, 'Kitchen display', $2)`, [userId, hash64('b')]);
  await q(`INSERT INTO capture_tokens (user_id, label, token_hash) VALUES ($1, 'Phone', $2)`, [userId, hash64('c')]);
  await q(
    `INSERT INTO capture_events (user_id, kind, status, fingerprint, text) VALUES ($1, 'sms', 'unmatched', $2, 'Purchase of 12.00 at Example Cafe')`,
    [userId, hash64('d')],
  );
  await q(
    `INSERT INTO statement_jobs (user_id, status, file_name, pdf, result) VALUES ($1, 'done', 'statement.pdf', $2, '{"rows":[]}')`,
    [userId, Buffer.from(mark('pdf-bytes'))],
  );
  const imp = await q(`INSERT INTO statement_imports (user_id, status) VALUES ($1, 'draft') RETURNING id`, [userId]);
  const importId = String((imp.rows[0] as { id: string }).id);
  const impFile = await q(
    `INSERT INTO statement_import_files (import_id, user_id, file_name, format, status, pdf) VALUES ($1::uuid, $2, 'statement.pdf', 'pdf', 'read', $3) RETURNING id`,
    [importId, userId, Buffer.from(mark('import-pdf-bytes'))],
  );
  await q(
    `INSERT INTO statement_import_parts (import_id, file_id, user_id, bank_name, kind, period_from, period_to, row_count, rows)
     VALUES ($1::uuid, $2::uuid, $3, 'Example Bank', 'checking', '2026-11-01', '2026-11-30', 1, '[]')`,
    [importId, String((impFile.rows[0] as { id: string }).id), userId],
  );
  await q(
    `INSERT INTO statement_mappings (user_id, format_key, bank_name, mapping) VALUES ($1, 'fmt1', 'Example Bank', '{"date":0,"amount":2}')`,
    [userId],
  );

  await q(
    `INSERT INTO india_identities (user_id, pan_encrypted, pan_last4, dob_encrypted, cams_password_encrypted)
     VALUES ($1, $2, '123F', $3, $4)`,
    [userId, mark('pan'), mark('dob'), mark('cams-password')],
  );
  const cas = await q(
    `INSERT INTO cas_imports (user_id, source, file_hash, file_name, status, pdf, upload_password_encrypted)
     VALUES ($1, 'upload', $2, 'cas.pdf', 'imported', $3, $4) RETURNING id`,
    [userId, hash64('e'), Buffer.from(mark('cas-pdf')), mark('cas-upload-password')],
  );
  await q(
    `INSERT INTO india_demat_accounts (user_id, account_key, kind, broker_name, covered_by, last_import_id) VALUES ($1, 'mf-folios', 'mf_folios', 'Mutual fund folios', 'cas', $2)`,
    [userId, cas.rows[0].id],
  );
  await q(
    `INSERT INTO cas_positions (import_id, user_id, account_key, as_of, kind, isin, name, units, price, value)
     VALUES ($1, $2, 'mf-folios', '2026-11-30', 'MF', 'INF000000001', 'Example Growth Fund', 100.5, 19.9, 2000.4)`,
    [cas.rows[0].id, userId],
  );
  await q(
    `INSERT INTO mf_folios (user_id, folio, isin, scheme, units, nav, value, as_of, import_id) VALUES ($1, 'F1', 'INF000000001', 'Example Growth Fund', 100.5, 19.9, 2000.4, '2026-11-30', $2)`,
    [userId, cas.rows[0].id],
  );
  await q(
    `INSERT INTO mf_transactions (user_id, folio, isin, txn_date, txn_type, description, amount, units, nav)
     VALUES ($1, 'F1', 'INF000000001', '2026-10-01', 'PURCHASE', 'Systematic investment', 1000, 50.25, 19.9)`,
    [userId],
  );

  const conversation = await q(`INSERT INTO conversations (user_id, title) VALUES ($1, 'How is my portfolio doing?') RETURNING id`, [userId]);
  await q(
    `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', '[{"type":"text","text":"How is my portfolio doing?"}]')`,
    [conversation.rows[0].id, userId],
  );
  await q(
    `INSERT INTO pending_actions (user_id, conversation_id, action_type, payload, expires_at) VALUES ($1, $2, 'add_to_watchlist', '{"symbol":"ZACC.TO"}', now() + interval '1 hour')`,
    [userId, conversation.rows[0].id],
  );
  await q(`INSERT INTO user_memories (user_id, text) VALUES ($1, 'Prefers amounts in CAD')`, [userId]);

  await q(`INSERT INTO holding_sector_choices (user_id, holding_key, sector) VALUES ($1, 'INE000X01011', 'Industrials')`, [userId]);
  await q(`INSERT INTO insight_preferences (user_id, kind, key) VALUES ($1, 'muted', 'renewal_due'), ($1, 'dismissed', 'fx_fee:CAD:2026-12')`, [userId]);
  await q(
    `INSERT INTO recurring_cancel_plans (user_id, series_id, merchant_key, currency, cadence, amount) VALUES ($1, 'rec_0123456789abcdef', 'EXAMPLE STREAM', 'CAD', 'monthly', 14.99)`,
    [userId],
  );

  return { plaidAccessTokens, googleRefreshToken, securityId };
}
