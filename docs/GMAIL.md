# Gmail bank alerts: a second spending source

Plaid stays the main source. Gmail covers banks Plaid can't link (RBC fails on
its 2-step verification; Indian banks aren't on Plaid). The user picks which
banks to track, and CapitalPulse reads only alert emails from those banks'
sender addresses.

Research and decisions (Google limits, verification, AI-tool rules):
Claude Doc "Gmail as a spending source: Google limits and build plan".

## How it works

| Piece | Where |
| --- | --- |
| Bank list (senders, parser key) | `institutions` table (migration 012), read by `src/agent/spending/gmail/banks.ts`. docs/INSTITUTIONS.md |
| Email to text (MIME, HTML, entities) | `src/agent/spending/gmail/mime.ts` |
| Rule-based parsers (`rbc_v1`, `mbna_v1`, `sbi_v1`, `axis_v1`, `hdfc_v1`). No LLM reads email | `src/agent/spending/gmail/parsers.ts` |
| Gmail REST client (fetch, retries on 429/5xx) | `src/agent/spending/gmail/api.ts` |
| OAuth state + PKCE, per-connection OAuth client | `src/agent/spending/gmail/oauth.ts` |
| Sync, backfill, account rows | `src/agent/spending/gmail/sync.ts` |
| Cross-source dedupe (plaid > statement > gmail > iPhone), payment/transfer pairing | `src/agent/spending/reconcile.ts` |
| CSV column mapping (saved per format, masked-shape fallback) | `src/agent/spending/csvMapping.ts` |
| iPhone capture (Apple Pay taps, bank texts) | `src/agent/spending/capture.ts`, `docs/IPHONE_CAPTURE.md` |
| Statement import (CSV rows, PDF read by Bedrock) | `src/agent/spending/statements.ts` |
| HTTP: `/gmail/*` | `src/agent/handlers/gmail.ts` |
| HTTP: `/spending/accounts`, `/spending/statements/*` | `src/agent/handlers/spendingStatements.ts` |
| Schedule (every 10 min, off by default) | `src/agent/handlers/gmailSync.ts`, `gmailSync` in `serverless.yml` |
| Tables | migrations `011_gmail_spending.sql`, `012_institutions.sql` |

- **Search:** `from:(sender1 OR sender2) after:<epoch>` with
  `includeSpamTrash=true` (some alerts get filtered or trashed). Incremental
  runs look back 2 days before the last seen email; `gmail_messages` stops
  any email being fetched or stored twice.
- **Backfill:** up to 24 months, resumable page by page, paced at about 80
  messages a minute. A busy inbox takes a few hours spread over the 10-minute
  runs. It is best effort: deleted alerts are gone, which is why statements
  can be imported.
- **Spend rules:** card purchases count, refunds offset, card payments are
  excluded. Each row has a `spend_kind`:
  `purchase` / `refund` (spend), `payment` (card side of a card payment),
  `transfer` (between your own accounts, or the bank side of a card payment),
  `income` (money in, shown as "Money in", never offsets spend) and `other`
  (shown, not counted: a withdrawal with no merchant).
  Indian references: UPI P2M / POS / ECOM debits are purchases; a debit paying
  a card (BillDesk, NBSM, "credit card") is a transfer; NEFT / IMPS
  debits are `other`; every credit starts as `income`.
- **Pairing** (reconcile.ts, after dedupe), in this order, each row used once:
  - Card payments: a card `payment` credit and a bank debit of the same amount
    and currency within 5 days (the card can post a payment before a weekend
    and the bank after it). A debit that names the card's bank wins, then a
    transfer line, then any line worded as a payment. A debit card
    purchase never pairs.
  - Own-account transfers: a bank debit and credit on different own accounts,
    same amount and currency. A shared reference number (3+ digits) wins, up to
    5 days apart; otherwise within 1 day.
  - An `income` credit whose reference names the user (a token starting with
    `users.first_name`, e.g. `IMPS/P2A/.../JOHNSMI`) is a transfer on its own.

  `paired_with` links the halves. Pairs are never counted. A bank-side payment
  to a card with no imported file keeps counting as spending when it is worded
  as a bill payment, and stops counting once the card's file is imported. If a
  paired or duplicated-against row is deleted, the statement row left behind
  goes back to its own kind on the next reconcile.
- **Money in:** `GET /spending/summary` returns `moneyIn` (this month's
  `income` rows, primary currency, plus other currencies). The public kiosk /
  widget feed leaves it out.
- **Review list:** emails from a tracked sender that no parser reads. Before
  an email lands there it is checked against the bank's ignore phrases
  (`institutions.gmail_ignore_subjects`, plain case-insensitive text) and the
  user's saved rules (`gmail_review_rules`). `GET /gmail/review` returns
  `groups`: one row per sender + subject pattern (numbers replaced by `#`),
  with a count, the newest subject and a suggestion (`ignore` for OTP / KYC /
  maintenance-type wording, else `check`). `POST /gmail/review/groups/ignore
  {sender, subjectKey, remember}` clears a whole group: `remember: true` saves
  a rule so future emails like it are ignored; `false` dismisses these only.
- **Re-reading old emails:** `PARSE_REVISION` in parsers.ts. Review-list
  emails stored under an older revision are fetched again (newest first, up to
  200 a run, inside the run's time budget) and parsed with the current
  parsers. Bump it whenever a parser learns a new layout.
- **Unknown layouts:** add a parser from a real (redacted) sample and bump
  `PARSE_REVISION`. ICICI has no parser yet.
  Revision 3 (Dec 21): RBC's older purchase layout (amount only in the table,
  no card number, so the row has no last 4), Axis credit card alerts (label and
  sentence layouts), SBI KYC/nominee/contact notices ignored.
- **Keeping up with format changes (no AI):** there is no shared, maintained
  catalogue of bank alert formats, and banks change templates without notice.
  So reading is layered, cheapest and most certain first:
  1. the bank's own parser (`rbc_v1`, `axis_v1`...);
  2. the user's **saved mapping** for this sender + subject pattern
     (`gmail_parse_templates`, migration 020);
  3. a **strict generic read** for any bank (`generic.ts`): only when the email
     has one direction word, exactly one transaction amount (balances, limits,
     dues excluded) and one masked card/account number. Otherwise review.
  In review, `GET /gmail/review/{id}/preview` fetches the email from Gmail
  (shown to the signed-in user, never stored or logged) with every candidate
  amount, date, card number and merchant. The user picks which is which and
  what it is (`POST /gmail/review/{id}/map`); the mapping stores only where
  each field sits (the 3 words before it, digits folded to `#`, and its
  position) and the choices, never values. The group is re-read at once; any
  left over is re-read on the next sync. New banks and changed layouts need no
  code change.
- **Drift alert:** a sender that used to be read and, in the last 14 days, has
  2+ emails in review and more unread than read shows in `GET /gmail/status`
  `drift` (the web app shows a banner) and is logged as `gmail parse drift`
  (bank id and counts only) on each sync.
- **Open in Gmail:** review groups carry `latestId`; the web app links to
  `https://mail.google.com/mail/?authuser=<connected address>#all/<id>`. Email
  bodies are still never stored.
- **Dedupe:** same amount, direction, currency, compatible last 4, dates
  within 3 days. The lower-priority row stays, flagged `is_duplicate`, with
  `duplicate_of` set. Spend totals and chat tools skip duplicates. Refund
  alerts match the Plaid/statement credit the same way.
- **Holds that change:** once Plaid (posted rows) or an imported statement
  covers a card (same last 4 and currency) for a date range, an alert or tap
  in that range that matched nothing is flagged `is_duplicate` with
  `duplicate_of` NULL ("superseded"). This removes reversed or re-priced
  pre-authorisations (hotel, fuel, tips). The last 3 days of a range are left
  alone. Plaid syncs and statement imports both run this.
- **Two files of one account** (a PDF and a CSV, or overlapping downloads):
  identical lines are skipped by id. Other lines are matched one to one with
  stored rows dated inside the new file's range: same amount and direction,
  within 3 days, similar wording. Rows of one file never match each other, so
  real repeat purchases stay. The second copy is stored as a duplicate, so the
  user can see the match and undo it (`GET /spending/matches`).
- **PDF balance check:** the read returns the printed opening and closing
  balance, and `statement.check` says whether the rows add up to them. A PDF
  with more transactions than one read can return fails with `TOO_LONG`
  instead of losing rows.
- **Statement review:** each account in `GET /spending/accounts` has
  `statement`: dates covered, months with no rows, refunds, paired rows, and
  money sent out with no other half (not counted as spending).
- **Import batches** (`src/agent/spending/imports.ts`, migration 030): the
  web app sends any number of files to one `statement_imports` row. A CSV is
  parsed in the browser and arrives as accounts with rows; a PDF is read by
  the model in an async self-invocation, one file per invocation, so one bad
  file fails alone. `POST .../preview` runs the real import inside a
  transaction that is rolled back and stores what it would do; `POST
  .../apply` commits the same run. Every added row carries
  `bank_transactions.import_id`, and the links the run changed on other rows
  are stored in `statement_imports.changes`, so `POST .../undo` deletes the
  rows, restores those links, removes accounts the import created and
  reconciles again. At most 60 files per import. Drafts older than 7 days are
  deleted when the user starts another.
- **Paused files:** `readPdfFile` takes an optional gate that is asked before
  a PDF is read. A refused file is not claimed: it stays `queued` with its
  bytes and `paused_until`. Preview still works; apply answers 409
  `PAUSED_FILES` until the file is read or removed. `GET
  /spending/imports/{id}` starts files whose wait is over again. No gate is
  wired by default.
- **Account kinds are data** (`account_kinds`, `accountKinds.ts`): each kind
  has a label, the words that name it on a statement, and a treatment
  (`bank`, `card`, `credit_line`, `loan`, `investment`, `none`). Only the
  treatments are code. A new kind is a new row. A kind nobody settled is
  asked, never guessed; the answer is kept on the account. Statements with
  treatment `loan`, `investment` or `none` are recognised and add nothing.
  A line of credit counts interest, fees and direct payments as spending;
  draws to the user's own accounts and repayments are transfers.
- **Coverage** (`GET /spending/imports`): per account, the statement periods
  and the gaps between them, by date, so a cycle that runs from the 20th to
  the 19th is handled. Printed periods must follow within 3 days; periods
  taken from the first and last row allow for how quiet the account is.
- **Locked PDFs:** the password is sent with the upload, used once by the
  Python `casParser` Lambda (`action: 'unlock'`, pypdfium2) to save an
  unlocked copy, and never stored or logged.
- **Dates and currency of an alert:** a numeric date is read in the order that
  puts it near the day the email arrived. An amount can carry any ISO currency.
  With no currency in the text, the user's own main currency is used
  (`homeCurrency` in `spending/money.ts`).
- **CSV statements:** the browser finds the table (separator, lines above it,
  column names or none), the decimal mark, and the order of day and month from
  every date; when no date settles that order the user is asked. The bank is
  the one the file names, else the one the user picked; when they disagree, or
  a known layout is shared by banks, it is asked. Known banks are mapped in the browser with fixed rules.
  Other formats: rules guess, the user confirms, and the confirmed mapping is
  saved per format (`/spending/statements/mappings`). Only if the rules fail
  can the browser call `/spending/statements/map-columns`, which sends the
  model header names plus a masked shape per column from a fixed list (never
  values; header cells with 4+ digits are refused).
- **Refunds with no alert** only appear once Plaid or a statement has them.
- **Quota:** a 10-minute poll costs a few hundred units a run against
  Google's 6,000 per user per minute. No daily cap applies.

### Why no AI reads the emails

Google's Workspace AI Tools Addendum (enforced from 2027-02-01 per Google's
announcement) says a tool that reaches Gmail must use Google's own MCP servers
when it "is or is driven by an AI Agent, an AI Harness or an AI model". Here
the reader is a scheduled job with fixed rules: no model reads an email or
decides what to fetch, so this stays an ordinary REST integration. PDF
statements are uploaded by the user, not read from Gmail, so the Bedrock read
is outside it.

### What AI does see: the transactions made from the emails

The rows the rules write (`bank_transactions`, `source = 'gmail'`: merchant,
amount, date) are treated like every other transaction afterwards. Ask AI
(get_transactions, search_transactions, get_spending, get_spending_trend, the
spending charts), the AI-written Spending insights and the transaction search
index (`yarn kb:backfill-transactions`) all read them. The addendum says
nothing direct about a model reading rows an app already stored; this is our
reading, not a statement from Google.

If that reading ever has to change, set `AI_HIDDEN_SOURCES=gmail` in the
backend `.env` and deploy (`src/agent/aiSources.ts`; any source name works,
comma-separated; empty by default):

- Ask AI leaves those rows out. Its totals are then lower than the Spending
  page's for anyone whose spending arrives by Gmail.
- AI insights are not written from transaction facts for a user who has such
  rows; the page keeps its rule insights. Investment insights are unaffected.
- `yarn kb:backfill-transactions` clears the search-index entries of those
  rows and makes no new ones. Run it once after turning the switch on.

The Spending page itself is unchanged either way.

### Disconnecting

`DELETE /gmail/connection` revokes the Google token and deletes the
connection, OAuth states and the stored message records. With
`deleteData=true` it also deletes every Gmail-made transaction and account
(their search-index entries go with the rows). Without it the transactions
stay, at the user's choice. The addendum forbids keeping user data after
disconnect, so under a strict reading only `deleteData=true` is clean.

## Any bank, even with no known sender (migration 027)

Every bank and card in `institutions` (not brokers) is in the Gmail bank list.
There is no maintained public list of bank alert sender addresses, so:

- A bank whose row has `gmail_senders` is searched right away.
- A bank with none shows "Find sender" once Gmail is connected (`status.needsSender`).
  `GET /gmail/senders?bank=<id>[&q=<words>]` searches the user's mailbox for the last
  year by the bank's `domain`, name and aliases (or the user's own words, stripped of
  Gmail operators), reads only the From / Subject / Date headers of up to 60 emails
  (`format=metadata`, no body), and returns the senders grouped by address, alert-like
  subjects first. Nothing is stored.
- The addresses the user ticks are saved with `PUT /gmail/banks {bankSenders: {id: [...]}}`
  in `gmail_connections.bank_senders`, searched and attributed to that bank like known
  senders. Unpicking the bank drops them.
- Their emails then go through the usual order: bank parser, ignore rules, saved
  mapping, generic read, review ("It's a transaction" maps a new layout once).

## Spam, spoofed senders and "Not a transaction" (migration 033)

- **Search scope:** every sync searches All Mail including Spam and Trash
  (`includeSpamTrash`), so tabs, labels and archive are covered.
- **Held, not counted:** an email Gmail labelled `SPAM`, or whose sender Gmail
  could not verify, is read but held in review (`status = 'unmatched'`,
  `parser = 'held_spam' | 'held_unverified'`, `trust` column). Verified means the
  top-most `Authentication-Results: mx.google.com; ...` header (Gmail prepends its
  own; lower ones may be forged by the sender) has `dmarc=pass` for the From
  domain, or `dkim=pass` / `spf=pass` for a domain aligned with it (same domain or
  a subdomain either way). Before this, a spoofed "From: alerts@bank" email
  outside Spam was counted. Code: `gmail/trust.ts`.
- **Confirm:** `POST /gmail/review/groups/confirm {sender, subjectKey}` re-reads
  the held emails of a group with the hold lifted. Returns
  `{counted, needsMapping, remaining}`. Review groups carry `held`.
- **Already counted:** each sync checks up to 40 `parsed` rows with `trust IS NULL`
  (labels + Authentication-Results via `format=metadata`). Spam or unverified ones
  lose their transaction and go back to review as held. Emails gone from Gmail are
  marked `unchecked` and left alone.
- **Not a transaction:** `POST /gmail/transactions/{id}/not-transaction` deletes a
  `source = 'gmail'` transaction and marks its email `dismissed` /
  `not_transaction`. Dismissed emails are never re-read by the sync, a parser
  revision or a mapping, so the transaction doesn't come back.

## Owner setup (Personal mode, your Gmail only)

Personal mode means only the Google account that created the OAuth app can
connect. No Google verification, no CASA review, no 7-day token expiry.

1. Signed in to Google **as the Gmail you will connect**, open the Personal
   mode onboarding page: https://console.cloud.google.com/auth/overview/personal
   and create the project there (e.g. `CapitalPulse Gmail`). Keep the existing
   sign-in project for Clerk only.
   - The normal Google Auth Platform "Get started" wizard only offers
     **Internal** / **External**. Personal mode is not in that list; it is only
     reachable from the page above.
   - Personal mode is a one-time choice made when the app is created. A project
     whose audience is already Internal or External can't be switched; make a
     new project instead.
2. Enable the **Gmail API** in that project.
3. If the Personal page isn't available to your account, fall back to
   **External**: add yourself under Audience → Test users, then **Publish app**
   (leave it unverified). Publishing is needed because Testing-status apps get
   refresh tokens that expire after 7 days. Expect the "Google hasn't verified
   this app" screen (Advanced → continue) and the lifetime 100-user cap for
   unverified apps using restricted scopes. Publish may ask you to complete
   Branding (home page, privacy policy, authorized domain `capitalpulse.app`).
4. Data access: add scope `https://www.googleapis.com/auth/gmail.readonly`.
5. Clients → create a **Web application** client. Authorized redirect URI:
   `https://capitalpulse.app/auth/gmail/callback` (add
   `http://localhost:5173/auth/gmail/callback` for local testing).
6. Store the client in SSM:
   ```bash
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/GMAIL_CLIENT_ID --value '<value>'
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/GMAIL_CLIENT_SECRET --value '<value>'
   ```
7. `.env`: `GMAIL_REDIRECT_URI=https://capitalpulse.app/auth/gmail/callback`
   and `GMAIL_OAUTH_ENABLED=true`. Optional `STATEMENT_MODEL_ID` (defaults to
   the chat model, `docs/AI_MODELS.md`).
8. Apply migration 011 (`src/database/migrations/README.md`).
9. In `serverless.yml`, set `enabled: true` on the `gmailSync` schedule.
10. Deploy backend, then web. Connect Gmail from Connections.

To turn it off: set `GMAIL_OAUTH_ENABLED=false` and the schedule back to
`enabled: false`, then deploy. Disconnecting in the app revokes Google access.

## Adding a second person later

Each connection stores its OAuth client key (`gmail_connections.oauth_client_key`),
so this is configuration, not code:

- **Their own Personal-mode project:** they create a project like the steps
  above in their Google account. Store it as
  `GMAIL_CLIENT_ID_<KEY>` / `GMAIL_CLIENT_SECRET_<KEY>` and map their Clerk
  user id in SSM `GMAIL_CLIENT_ASSIGNMENTS` = `{"user_abc": "SPOUSE"}`.
  Keys are uppercase letters, digits and underscores, e.g. `SPOUSE`.
- **Testing mode** (up to 100 named users, reconnect every 7 days) or a
  **verified app** (Google review + yearly CASA): point the `default` client
  at that project. No code change.

## Security

- `state` is random, stored hashed, single use, 15-minute expiry, and bound to
  the signed-in user; the code exchange uses PKCE. The callback is a web page
  that posts to `/gmail/connect` with the Clerk token, so there is no
  unauthenticated backend callback and no server-rendered HTML.
- Access and refresh tokens are encrypted with `TOKEN_ENCRYPTION_KEY`
  (AES-256-GCM).
- Email bodies are not stored. `gmail_messages` keeps id, sender, subject,
  date and parse status for dedupe and review.
- Card and account numbers are kept as last 4 only.

The old parked JavaScript (`src/functions/gmail-auth`,
`src/functions/email-transaction-parser`) is superseded by this and stays
undeployed (docs/PARKED_GMAIL.md).
