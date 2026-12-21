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
| Rule-based parsers (`rbc_v1`, `mbna_v1`, `sbi_v1`). No LLM reads email | `src/agent/spending/gmail/parsers.ts` |
| Gmail REST client (fetch, retries on 429/5xx) | `src/agent/spending/gmail/api.ts` |
| OAuth state + PKCE, per-connection OAuth client | `src/agent/spending/gmail/oauth.ts` |
| Sync, backfill, account rows | `src/agent/spending/gmail/sync.ts` |
| Cross-source dedupe (plaid > statement > gmail > iPhone) | `src/agent/spending/reconcile.ts` |
| CSV column mapping (saved per format, masked-shape fallback) | `src/agent/spending/csvMapping.ts` |
| iPhone capture (Apple Pay taps, bank texts) | `src/agent/spending/capture.ts`, `docs/IPHONE_CAPTURE.md` |
| Statement import (CSV rows, PDF read by Bedrock) | `src/agent/spending/statements.ts` |
| HTTP: `/gmail/*` | `src/agent/handlers/gmail.ts` |
| HTTP: `/spending/accounts`, `/spending/statements/*` | `src/agent/handlers/spendingStatements.ts` |
| Schedule (every 10 min, off by default) | `src/agent/handlers/gmailSync.ts`, `gmailSync` in `serverless.yml` |
| Tables | migration `011_gmail_spending.sql` |

- **Search:** `from:(sender1 OR sender2) after:<epoch>` with
  `includeSpamTrash=true` (some alerts get filtered or trashed). Incremental
  runs look back 2 days before the last seen email; `gmail_messages` stops
  any email being fetched or stored twice.
- **Backfill:** up to 24 months, resumable page by page, paced at about 80
  messages a minute. A busy inbox takes a few hours spread over the 10-minute
  runs. It is best effort: deleted alerts are gone, which is why statements
  can be imported.
- **Spend rules:** card purchases count, refunds offset, card payments are
  excluded. Chequing withdrawals with no merchant (RBC "Withdrawal Warning")
  and transfers or credits (NEFT, IMPS, self transfers) are stored as `other`
  and not counted.
- **Unknown layouts:** emails from a tracked sender that no parser reads land
  in the review list (`GET /gmail/review`). HDFC, Axis and ICICI have no
  parser yet; add one from a real (redacted) sample.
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
- **CSV statements:** known banks are mapped in the browser with fixed rules.
  Other formats: rules guess, the user confirms, and the confirmed mapping is
  saved per format (`/spending/statements/mappings`). Only if the rules fail
  can the browser call `/spending/statements/map-columns`, which sends the
  model header names plus a masked shape per column from a fixed list (never
  values; header cells with 4+ digits are refused).
- **Refunds with no alert** only appear once Plaid or a statement has them.
- **Quota:** a 10-minute poll costs a few hundred units a run against
  Google's 6,000 per user per minute. No daily cap applies.

### Why no AI reads the emails

Google's Workspace AI Tools Addendum (from 2027-02-01) requires AI-driven
tools to reach Gmail through Google's own MCP servers. Keeping LLMs away from
Gmail data keeps this an ordinary REST integration. PDF statements are
uploaded by the user, not read from Gmail, so the Bedrock read is outside it.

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
   the chat Sonnet model).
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
