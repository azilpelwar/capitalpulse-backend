# Card spending

Daily credit-card spend for the Spending page and the home-screen widget. Card
spend is stored in `bank_accounts` / `bank_transactions`, so the chat agent's
`get_transactions` and `search_transactions` tools see it too.

The chat answers spending questions ("Why is Dining up?") with `get_spending`
and `get_spending_trend`, and draws the `spending_by_category`,
`spending_by_merchant` and `spending_trend` charts. All of them go through
`spending/chatSpending.ts`, which filters the loaded rows by category and/or
merchant and then runs the Spending page's own builders (`periods.ts`,
`monthly.ts`), so chat and page cannot disagree. A category is matched by key
or name against the built-in list plus `user_categories`
(`spending/categoryLookup.ts`); a new category needs no code change.

Code: `src/agent/spending/` (logic), `src/agent/handlers/spending*.ts` and
`widgetTokens.ts` (Lambda entry points), `src/functions/plaid-integration/index.js`
(Plaid Link for `purpose: 'spending'`). Migration: `007_card_spending.sql`.

## Data flow

Plaid Transactions is the main source of card spend. Banks Plaid can't link
(RBC, Indian banks) come in through Gmail bank alerts and imported statements
(docs/GMAIL.md). Rows from different sources are deduped (plaid > statement >
gmail); duplicates are flagged `is_duplicate` and left out of totals.

```
Plaid Link (purpose 'spending')
  products ['transactions'], credit cards + chequing/savings
        │
        ▼
  plaid_items (products, transactions_cursor)
        │  /transactions/sync, cursor loop
        ▼
  bank_accounts  (plaid_account_id, last4 = mask)
  bank_transactions source='plaid'
        external_id = transaction_id
        pending, merchant_name, spend_kind
        category, category_source
        │
        ▼
  summary.ts → GET /spending/summary, GET /spending/widget
```

- **Sign.** Plaid amount > 0 is money out of the card (spend), < 0 is money in.
  Rows keep the table's convention: `amount` positive, `transaction_type`
  `debit` / `credit`. `spend_kind` says what it is: `purchase`, `refund`,
  `payment` (to the card) or `other` (transfers etc.). Only `purchase` and
  `refund` count; legacy rows have `spend_kind` NULL and never count.
- Chequing and savings accounts (same link, `account_type` `checking` /
  `savings`): debit purchases, bills and mortgage/car/student loan payments
  count as spend. Transfers (`TRANSFER_IN` / `TRANSFER_OUT`) and credit card
  payments (`LOAN_PAYMENTS_CREDIT_CARD_PAYMENT`, or a loan payment with no
  detail) are `other`, so a card's purchases are never counted a second time
  when the card is paid. Money in is `other` (income, deposits) unless Plaid
  gives it a spend category, which makes it a `refund`.
- **Money in, read from the bank's text** (`creditKind`, statementKind.ts). Pay, benefits, interest and
  government payments (also a tax refund or a carbon rebate) are income. A fee or a purchase given back is a
  refund. A transfer (e-transfer, wire, NEFT, UPI) counts as a transfer, not as income, unless a business sent
  it; that, and a cash or cheque deposit, is `unsure` and asked about. The user's answer always wins. Stored
  rows follow after a deploy and once a day (`spendingRules`).
- **Money out over a bank rail** (NEFT, RTGS, a wire) is spending when the line names who got it, like an
  e-transfer to a person, and asked about when it names nobody,
  or only a bank. Sweeps, term deposits and fund redemptions are the user's own investments, in both directions.
- **Answers are about names.** A line that names nobody is answered alone. Older answers stored under such text
  (`WIRE TRANSFER`) are removed: one that fits a single row becomes that row's answer, the rows of the others
  are read from their text and asked about again.
- **An alert and its charge at another amount** (`nearAlerts`, reconcile.ts): with names that agree, a charge up
  to 4% away, or up to 20% (at most 25) higher, is the same purchase, and so are two charges that add up to the
  alert. When only the amounts are close it is asked about.
- **Payments to people.** An unpaired e-transfer (or Zelle, UPI P2P...) to
  someone else is a `purchase`, from any source, named without its changing
  reference code ("E-transfer EXAMPLE PERSON"). One that was cancelled or
  returned is a `refund`. One naming the user, or matched to an own account, is
  not counted.
- **Payee choices** (`payee_rules`, migrations 024 and 025). The user can mark a
  payee per direction: `leave_out` (own account elsewhere, own money brought
  in, a card payment), `count`, or `refund` for a deposit that gives back
  spending. Payee `*` sets whether payments to people count at all.
  Applied at the end of every reconcile (`spending/payees.ts`), so it
  covers past and later rows. Rows paired with their other half are not
  touched. `GET /spending/categories` lists what counts nowhere in `leftOut`.
- **Matches** (`spending/reconcile.ts`, `spending/matches.ts`). A card payment or
  own-account move is linked when the wording, a bank name or a reference
  supports it. When only amount and dates agree, in any language, it is linked
  if the amount is unlikely to repeat by chance (5+ significant digits, not a
  .99 price) and fits one way; otherwise it is a suggestion.
  `GET /spending/matches` returns `suggested` and `matched` (duplicates, dropped
  alerts, card payments, transfers). `PUT /spending/matches {a, b, decision}`
  saves `same` or `separate` in `match_decisions` (migration 025). `separate` undoes a
  match for good; `same` teaches later rows with the same wording and account.
  A bank line can name the card by a short form of its name (the first letters
  of its words, `nameInitials`). Wording that was linked to a card once, by the
  user or by an amount the app was sure of, links later payments worded the
  same way. A payment to a known card with no other half (that month's card
  statement is not imported) is an unpaired `transfer` when the card has
  purchases in the two months before it, so those purchases are not counted a
  second time; with nothing imported before it, the payment stays the only
  trace of that spending and counts.
- **Own investments** (`spending/ownMoney.ts`). On a bank account, a line that
  names investing (the keywords of the investment kinds in `account_kinds`) or
  a broker (`institutions` rows in the `brokers` group, also when the bank cuts
  the name short) is `other` in both directions: a contribution is not
  spending and a withdrawal is not income. Fees, debit card purchases and
  money that is earned (pension, dividend, payroll) still count. A new word or
  broker is a row, not a deploy. Every broker on the Add connection list is
  recognised by its name and `aliases`, so the two can't drift apart; a short
  code (IBKR) counts as a whole word. Brokers the user linked or holds shares
  at count too, listed or not. The rule runs on every reconcile, for alert and
  statement rows alike; a payee choice by the user wins. The fee for a transfer or a wire is spending.
- **Category.** User override (`merchant_categories`) → Plaid
  `personal_finance_category` → what the line says it is (`moneyOutCategory`: a
  bank's charge, cash taken out, money sent to a person) → learned (the category Plaid gave the same
  merchant on another of the user's Plaid accounts, `category_source =
  'learned'`) → database keyword rules (`category_keyword_rules`: the user's
  own, then global rows with `user_id` NULL) → built-in keyword rules
  (`CATEGORY_RULES`) → `other`. Overrides and learned entries also match any
  longer merchant name that starts with the same words ("UNCLE JACKS" covers
  "UNCLE JACKS TORONTO"; single words under 4 letters match exactly). To fix a
  whole class of merchants without a deploy, insert a keyword rule (normalized
  upper-case words, optional trailing `*` stem) and press Re-run. No AI: Gmail-derived
  merchant text only meets our own rules. Stored rows follow new
  rules by themselves (`spendingRules`, after a deploy and daily). A category
  picked for single rows (`category_source = 'user'`) is never changed by a run,
  and moves to the statement line that replaces an alert. Overrides are keyed by a normalized
  merchant key (`normalizeMerchantKey`). A row the user re-categorized keeps
  its category when Plaid later modifies it.
- **Custom categories.** Users add their own (`user_categories`, migration
  019, max 50). Keys are `c_` + a slug of the label (`c_car_parking`), never a
  built-in key. The summary lists them in `customCategories` so clients can
  label them. Deleting one drops its merchant overrides and sends its rows back
  through the automatic rules.
- **Re-run.** `POST /spending/recategorize` re-resolves rows whose category
  came from a rule, learning or nothing. User-set and Plaid rows are never
  touched. Run it once after rules change (the Spending page has a button).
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
| `PUT /spending/merchant-category` | clerkAuthorizer | `{merchant, category}` → `{updated}`; re-labels the caller's matching rows. `category` is built-in or one of the caller's custom keys |
| `PUT /spending/merchant-category` | clerkAuthorizer | `{merchant, direction, treatAs}` → `{updated}`; `treatAs` is `count`, `leave_out`, `refund` or `investment` |
| `GET /spending/transactions` | clerkAuthorizer | every transaction with how it counts and why; `view=attention` for the ones only the user can settle (docs/UI_REDESIGN_API.md) |
| `PUT /spending/transactions` | clerkAuthorizer | `{transactionId, treatAs, applyTo}` → `{appliedTo}`; saves how one transaction, or everything from its payee, counts |
| `GET /spending/categories` | clerkAuthorizer | `{builtIn: string[], custom: [{key, label}]}` |
| `POST /spending/categories` | clerkAuthorizer | `{label}` → 201 `{key, label}`; 409 when the name exists (or is a built-in) |
| `DELETE /spending/categories/{key}` | clerkAuthorizer | `{deleted: true, moved}`; another user's key → 404 |
| `POST /spending/recategorize` | clerkAuthorizer | `{updated}`; re-runs automatic categories on the caller's rows |
| `POST /spending/widget-tokens` | clerkAuthorizer | `{label}` → `{id, token, label, createdAt}`; token shown once, max 10 active |
| `GET /spending/widget-tokens` | clerkAuthorizer | `{enabled, tokens:[{id,label,createdAt,lastUsedAt}]}` (no hashes); `enabled` is false while `GET /spending/widget` is switched off |
| `DELETE /spending/widget-tokens/{id}` | clerkAuthorizer | `{revoked:true}`; another user's id → 404 |
| `GET /spending/widget?tz=` | **`X-Widget-Token`** | `SpendingSummary` without income and card details (`moneyIn` absent, `byCard` empty, `cardLabel` blank); 404 unless `SPENDING_WIDGET_ENABLED=true` |
| `GET /spending/account-kinds` | clerkAuthorizer | `{kinds:[{kind,label,treatment,keywords}]}` from `account_kinds` |
| `POST /spending/imports` | clerkAuthorizer | 201 `{id}`: a new statement import (docs/GMAIL.md, "Import batches") |
| `GET /spending/imports` | clerkAuthorizer | `{imports, coverage}`: every import, and per account the dates covered and the gaps |
| `GET /spending/imports/{id}` | clerkAuthorizer | files, accounts found, open questions, `preview` / `result` |
| `POST /spending/imports/{id}/files` | clerkAuthorizer | `{fileName, format:'csv', accounts}` or `{fileName, format:'pdf', dataBase64, password?}` → 201 `{fileId}`; 422 `PDF_PASSWORD` / `PDF_PASSWORD_WRONG` |
| `DELETE /spending/imports/{id}/files/{fileId}` | clerkAuthorizer | `{removed:true}` while the import is not saved |
| `PUT /spending/imports/{id}/accounts` | clerkAuthorizer | `{partIds, kind?, bankName?, last4?, currency?, targetAccountId?, skipped?}` → `{saved:true}` |
| `POST /spending/imports/{id}/preview`, `/apply` | clerkAuthorizer | 202; the worker fills `preview` / `result` |
| `POST /spending/imports/{id}/undo` | clerkAuthorizer | `{undone:true}`; 409 unless the import is saved |
| `PUT /spending/accounts/{id}/kind` | clerkAuthorizer | `{kind}` → `{saved:true}`; recounts the account's statement rows |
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
| `PLAID_CLIENT_ID` / `PLAID_SECRET` / `PLAID_ENV` | existing | Also passed to `spendingSync` |

The `spendingSync` schedule (`rate(2 hours)`) is `enabled: false` in
`serverless.yml`.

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
6. Optional, needs your explicit approval as a security exception:
   `SPENDING_WIDGET_ENABLED=true` for the widget endpoint.

## Balance check across statements

`checkBalances` (statements.ts) proves a PDF's rows with `opening + rows = closing`. The two balances come from the model, which can swap them or give one the wrong sign. `settledByNeighbours` (balanceChain.ts) clears such a failure only when another reading of the two printed figures adds up with the rows as read, no adjacent statement disagrees, and an adjacent statement confirms a figure the reading changed (a closing balance is the next opening balance). Adjacent statements come from the same import and from applied imports (`statement_import_parts.opening_balance`, `closing_balance`, migration 037). A statement with no settled neighbour stays flagged. The review lists every flagged file with its difference (`accounts[].unbalanced`).

## Refunds and recurring charges

The recurring detector takes each refund out of one charge before it looks for series (`takeOutRefunds`, recurring.ts): same account, shared name words ("NAME" and "NAME REBATE"), at least the refund's amount, from 62 days before the refund to 3 days after it. Read time only; stored rows are unchanged.

## How each transaction counts

`countsAs.ts` says, when rows are read, how each one counts and why: `spending`,
`refund`, `income`, `transfer`, `investment` or `unsure`. `spend_kind` stays what
the totals are built from; this splits its catch-all kinds into names a person
would use. `unsure` is not in any total: it is a transfer with no other half and
no name, or a payment to a card that is not among the user's accounts.

The user's own answer wins: one transaction (`bank_transactions.user_treat_as`,
migration 038) first, then the payee (`payee_rules`), then the defaults.

`spendingRules` applies the current rules to rows already stored, for every user:
after `yarn deploy:dev` and once a day. So a better default reaches old
transactions with no action from anyone.

`exclude=<account ids>` on the page's endpoints leaves accounts out of that one
answer. It is a view: nothing is stored, no other page or feed uses it. How a row
counts is settled over all accounts first, so a transfer to a left-out account
stays a transfer.

Foreign amounts are converted at the rate of their own day (the nearest earlier
one, at most five days old). Without a rate a row stays in its own currency, out
of the totals, and the answer says how many there are.

## Known limits

- The chat agent's transaction tools do not filter on `spend_kind`, so card
  payments show there as ordinary transactions.
- Plaid transactions are assumed to be in the account's currency (Plaid reports
  card transactions that way); `bank_transactions` has no currency column.
- `recent` and `byCard` show primary-currency cards only, because those fields
  carry no currency.
- `lastTransactionAt` is the calendar date (`YYYY-MM-DD`) of the newest spend
  row, not a timestamp.

## AI usage limit for statement reading

Reading a PDF statement and suggesting CSV columns call a model. Their cost is
recorded per user in `ai_usage` (migration 031) and limited separately from the
Ask AI budget (`src/agent/usage/aiUsage.ts`).

| Setting (backend `.env`, then deploy) | Default | Meaning |
| --- | --- | --- |
| `AI_CAP_STATEMENTS_DAILY_USD` | 12 | USD of statement reading per user per UTC day |
| `AI_CAP_STATEMENTS_MONTHLY_USD` | 15 | USD per user per calendar month (UTC) |

These are environment variables on the `spendingStatements` function. Nothing in
the app can change them. At the limit a PDF in an import stays queued and is
read after the reset (`paused_until`); the old single-PDF route and
`map-columns` answer 429 `USAGE_LIMIT`. Before migration 031 is applied nothing
is recorded and nothing is refused.

What a user has spent:

```sql
SELECT user_id, date_trunc('day', created_at) AS day, count(*) AS calls, sum(cost_usd) AS usd
  FROM ai_usage WHERE feature = 'statements' GROUP BY 1, 2 ORDER BY 2 DESC;
```

Any other feature that calls a model outside chat should call `checkFeatureCap`
before and `recordAiUsage` after, with its own feature label; it gets the
default limits (5 a day, 15 a month) until `AI_CAP_<FEATURE>_*` is set.
