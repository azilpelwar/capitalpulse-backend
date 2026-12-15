# Card spending

Daily credit-card spend for the Spending page and the home-screen widget. Card
spend is stored in `bank_accounts` / `bank_transactions`, so the chat agent's
`get_transactions` and `search_transactions` tools see it too.

Code: `src/agent/spending/` (logic), `src/agent/handlers/spending*.ts` and
`widgetTokens.ts` (Lambda entry points), `src/functions/plaid-integration/index.js`
(Plaid Link for `purpose: 'spending'`). Migration: `007_card_spending.sql`.

## Data flow

```
Plaid Link (purpose 'spending')            Gmail (existing connections only)
  products ['transactions'], credit cards    from:(rbc.com OR mbna.ca) newer_than:7d
        │                                     includeSpamTrash, flag-gated
        ▼                                            │
  plaid_items (products, transactions_cursor)        ▼
        │  /transactions/sync, cursor loop    emailParsers.ts (deterministic,
        ▼                                      sender allow-list, never an LLM)
  bank_accounts  (plaid_account_id, last4 = mask)    │
  bank_transactions source='plaid'                   ▼
        external_id = transaction_id          bank_accounts per institution+last4
        pending, merchant_name, spend_kind    bank_transactions source='email'
        category, category_source                   external_id = Gmail message id
        │                                            │
        └────────────── dedupe.ts ───────────────────┘
          email row = duplicate when a Plaid row has the same card last4,
          direction and amount within ±3 days (one-to-one). Plaid wins.
                              │
                              ▼
            summary.ts → GET /spending/summary, GET /spending/widget
```

- **Sign.** Plaid amount > 0 is money out of the card (spend), < 0 is money in.
  Rows keep the table's convention: `amount` positive, `transaction_type`
  `debit` / `credit`. `spend_kind` says what it is: `purchase`, `refund`,
  `payment` (to the card) or `other` (transfers etc.). Only `purchase` and
  `refund` count; legacy rows have `spend_kind` NULL and never count.
- **Category.** User override (`merchant_categories`) → Plaid
  `personal_finance_category` → keyword rules → `other`. Overrides are keyed by
  a normalized merchant key (`normalizeMerchantKey`). A row the user
  re-categorized keeps its category when Plaid later modifies it.
- **Currency.** The summary's currency is the most common currency among the
  user's card accounts (CAD by default). Other currencies are reported only in
  `otherCurrencies`; nothing is converted or added across currencies.
- **Time zone.** `?tz=` (IANA, default `America/Toronto`) decides today, the
  7-day week and the month. Transactions carry a calendar date.
- **Pending** Plaid rows count toward today; Plaid removes them when they post.

## Endpoints

| Route | Auth | Notes |
| --- | --- | --- |
| `GET /spending/summary?tz=` | clerkAuthorizer | `SpendingSummary` (see `src/agent/spending/summary.ts`) |
| `PUT /spending/merchant-category` | clerkAuthorizer | `{merchant, category}` → `{updated}`; re-labels the caller's matching rows |
| `POST /spending/widget-tokens` | clerkAuthorizer | `{label}` → `{id, token, label, createdAt}`; token shown once, max 10 active |
| `GET /spending/widget-tokens` | clerkAuthorizer | `{tokens:[{id,label,createdAt,lastUsedAt}]}` (no hashes) |
| `DELETE /spending/widget-tokens/{id}` | clerkAuthorizer | `{revoked:true}`; another user's id → 404 |
| `GET /spending/widget?tz=` | **`X-Widget-Token`** | Same `SpendingSummary`; 404 unless `SPENDING_WIDGET_ENABLED=true` |
| `POST /plaid {action:'create_link_token', purpose:'spending'}` | clerkAuthorizer | `{link_token, expiration}` |
| `POST /plaid {action:'exchange_token', public_token, purpose:'spending'}` | clerkAuthorizer | `{success, message, item_id, institution}`; runs an initial sync, never fails on it |
| `POST /plaid {action:'sync_transactions'}` | clerkAuthorizer | `{added, modified, removed}` for the caller's items |

Without `purpose`, `create_link_token` / `exchange_token` behave exactly as
before (investments). `sync_all` skips items whose `products` lack
`investments`; `disconnect` also deactivates that item's spending cards.

The JS `/plaid` handler loads the compiled sync code from
`dist/spending/plaidRouter.js`, so `yarn build` must run before
`serverless offline` / deploy (`yarn deploy:dev` already does).

## Widget token: a flagged exception to the clerkAuthorizer rule

`GET /spending/widget` has **no Clerk authorizer**, which AGENTS.md otherwise
requires. A home-screen widget cannot hold a Clerk session, so it sends a
long-lived `X-Widget-Token`:

- 32 random bytes, base64url. Only `sha256(token)` hex is stored
  (`widget_tokens.token_hash`); the plain token is returned once at creation.
- Revocable per token; `last_used_at` is updated on each use.
- Read-only: returns one user's summary (merchant names and amounts), nothing
  else. Missing / bad / revoked token → 401 with a generic message.
- Off by default (`SPENDING_WIDGET_ENABLED` defaults to `'false'`): every
  request, including OPTIONS, gets 404.
- Not rate-limited beyond API Gateway defaults. Consider a usage plan or WAF
  rule before enabling.

Turning it on is the owner's decision.

## Environment flags

| Variable | Default | Effect |
| --- | --- | --- |
| `SPENDING_WIDGET_ENABLED` | `'false'` | `'true'` enables `GET /spending/widget` |
| `SPENDING_EMAIL_SYNC_ENABLED` | `'false'` | `'true'` makes `spendingSync` read card-alert emails |
| `PLAID_CLIENT_ID` / `PLAID_SECRET` / `PLAID_ENV` | existing | Also passed to `spendingSync` |

The `spendingSync` schedule (`rate(2 hours)`) is `enabled: false` in
`serverless.yml`.

`GMAIL_OAUTH_ENABLED` is unchanged: new Gmail connections stay paused. Email
sync only reads mailboxes that are already connected.

## Email alerts

- Senders: only addresses whose domain is `rbc.com` or `mbna.ca` (or a
  subdomain). This is a filter, not authentication — a From header can be
  forged — so parsed rows are display-only spend data.
- RBC: subjects "You made a purchase." (purchase), "You received a credit."
  (refund), "Payment Made" (payment, excluded from spend). Fields
  `Account: ****1111`, `Purchase Amount` / `Credit Amount`, `Transaction Date`,
  `Transaction Description`.
- MBNA: subject "MBNA - Transaction Alert", body "A purchase of $X from M was
  made at … on YYYY-MM-DD through your MBNA credit card ending in NNNN". The
  "UTC" time label is really local Eastern time; only the date is used.
- HTML bodies are stripped; input is capped at 20,000 characters; anything that
  doesn't match returns null. Email text is never sent to a model.
- Only last4 is stored; the raw email body is not stored.

## Plaid production notes

- The **Transactions** product must be enabled for the Plaid client in the
  Plaid Dashboard (production access is per product). Link asks for 90 days of
  history (`transactions.days_requested`); this can't be raised later for an
  existing item.
- Plaid refreshes transactions roughly 1–4 times a day depending on the
  institution, so a 2-hour schedule is plenty. A sync right after Link often
  returns nothing yet; the next scheduled run picks it up.
- Items that need re-authentication get `status = 'login_required'` (from
  `ITEM_LOGIN_REQUIRED` / `PENDING_EXPIRATION`) and show that in
  `sources[].status`. Re-linking (Link update mode) is not built yet.
- `SYNC_UPDATES_AVAILABLE` webhooks are not wired up; polling only.

## Applying migration 007

`007_card_spending.sql` is idempotent (`IF NOT EXISTS` everywhere) and only
adds nullable / defaulted columns, two tables and indexes. It is listed in
`src/database/migrations/README.md`; CI applies it twice on a disposable
Postgres. On the dev database (owner only):

```bash
psql "$DATABASE_URL_DEV" -v ON_ERROR_STOP=1 -f src/database/migrations/007_card_spending.sql
```

Then fill in the "Date applied to dev" column. Never run `schema.sql` against a
real database.

## What the owner must do to switch it on

1. Review the PR, then apply migration 007 to dev and record the date.
2. Enable the Transactions product for the Plaid client (production).
3. Deploy (`yarn deploy:dev` builds `dist/` first).
4. Connect a card from the frontend (Link with `purpose: 'spending'`).
5. Optional: set the `spendingSync` schedule to `enabled: true` and redeploy.
6. Optional: `SPENDING_EMAIL_SYNC_ENABLED=true` for RBC / MBNA alert emails
   (needs an existing Gmail connection).
7. Optional, needs your explicit approval as a security exception:
   `SPENDING_WIDGET_ENABLED=true` for the widget endpoint.

## Known limits

- The chat agent's transaction tools do not filter `is_duplicate` email rows or
  `spend_kind`, so card payments and email duplicates show there as ordinary
  transactions.
- Plaid transactions are assumed to be in the account's currency (Plaid reports
  card transactions that way); `bank_transactions` has no currency column.
- `recent` and `byCard` show primary-currency cards only, because those fields
  carry no currency.
- `lastTransactionAt` is the calendar date (`YYYY-MM-DD`) of the newest spend
  row, not a timestamp.
