# Gmail integration: parked

> **Superseded (2026-12-21).** Gmail is back as a spending source, rebuilt in
> TypeScript: see docs/GMAIL.md. The JavaScript below stays parked and
> undeployed; the "Before turning it back on" list is done in the new code
> (state bound to the user, encrypted tokens, no server-rendered callback).

**Status (2026-12-19): parked, not deployed.** The owner decided to keep the code
for a possible future use (Indian investments, spending) instead of deleting it.
Plaid covers Canadian spending and investments; Kite covers Indian investments.

## What "parked" means

| Piece | State |
| --- | --- |
| `src/functions/gmail-auth/` | In the repo. Not in `serverless.yml`, not packaged. |
| `src/functions/email-transaction-parser/` | In the repo. Not in `serverless.yml`, not packaged. |
| `src/database/models/bankTransactions.js` | In the repo. Only the parked parser uses it. |
| Tables `gmail_connections`, `bank_email_patterns` | Kept in the schema. Nothing reads or writes them. |
| Tables `bank_accounts`, `bank_transactions` | **Live.** Plaid card spending and the chat tools use them. |
| `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` / `GMAIL_REDIRECT_URI` | No longer injected into any Lambda. |
| `googleapis` | Moved to `devDependencies` so it is not shipped in the Lambda bundle. |

Endpoints that no longer exist after the next deploy: `GET /gmail/auth-url`,
`GET /gmail/callback`, `GET /gmail/status`, `POST /gmail/disconnect`,
`POST /bank/sync`, `GET /bank/transactions`, `GET /bank/accounts`.

## Owner clean-up while parked

- If `gmail_connections` has rows, they hold Google OAuth tokens. Delete the rows
  (`DELETE FROM gmail_connections;`) and revoke the app at
  https://myaccount.google.com/permissions.
- The Gmail secrets can be removed from `.env` and SSM.

## Before turning it back on

Do these first (from the Dec 2026 security review):

1. Bind the OAuth `state` to the signed-in user and verify it in the callback.
   `/gmail/callback` has no authorizer.
2. Encrypt stored access and refresh tokens (same approach as Kite tokens).
3. Escape everything written into the callback HTML.
4. Update the extractor model id (it pins `claude-3-haiku-20240307`).

Then:

1. Move `googleapis` back to `dependencies` in `package.json`.
2. Remove the two `!src/functions/...` lines under `package.patterns` in `serverless.yml`.
3. Paste the block below back under `functions:` in `serverless.yml`. The Gmail
   variables now sit only on the function that needs them, not on every Lambda.
4. Set the `GMAIL_*` values in `.env` and deploy.

```yaml
  # Gmail OAuth Integration for Bank Transaction Tracking
  gmailAuth:
    handler: src/functions/gmail-auth/index.handler
    timeout: 30
    events:
      - http:
          path: /gmail/auth-url
          method: get
          authorizer:
            name: clerkAuthorizer
            type: token
            identitySource: method.request.header.Authorization
            resultTtlInSeconds: 300
          cors:
            origin: '*'
            headers:
              - Content-Type
              - Authorization
            allowCredentials: false
      - http:
          path: /gmail/callback
          method: get
          # No authorizer - callback from Google OAuth
          cors:
            origin: '*'
            headers:
              - Content-Type
            allowCredentials: false
      - http:
          path: /gmail/status
          method: get
          authorizer:
            name: clerkAuthorizer
            type: token
            identitySource: method.request.header.Authorization
            resultTtlInSeconds: 300
          cors:
            origin: '*'
            headers:
              - Content-Type
              - Authorization
            allowCredentials: false
      - http:
          path: /gmail/disconnect
          method: post
          authorizer:
            name: clerkAuthorizer
            type: token
            identitySource: method.request.header.Authorization
            resultTtlInSeconds: 300
          cors:
            origin: '*'
            headers:
              - Content-Type
              - Authorization
            allowCredentials: false
    environment:
      FUNCTION_NAME: gmail-auth
      GMAIL_CLIENT_ID: ${env:GMAIL_CLIENT_ID}
      GMAIL_CLIENT_SECRET: ${env:GMAIL_CLIENT_SECRET}
      GMAIL_REDIRECT_URI: ${env:GMAIL_REDIRECT_URI}
      FRONTEND_URL: ${env:FRONTEND_URL, 'http://localhost:3000'}
      # New connections paused (see gmail-auth/index.js). Set to 'true' only after state is session-bound.
      GMAIL_OAUTH_ENABLED: ${env:GMAIL_OAUTH_ENABLED, 'false'}

  # Email Transaction Parser for Bank Transactions
  emailTransactionParser:
    handler: src/functions/email-transaction-parser/index.handler
    timeout: 60
    events:
      - http:
          path: /bank/sync
          method: post
          authorizer:
            name: clerkAuthorizer
            type: token
            identitySource: method.request.header.Authorization
            resultTtlInSeconds: 300
          cors:
            origin: '*'
            headers:
              - Content-Type
              - Authorization
            allowCredentials: false
      - http:
          path: /bank/transactions
          method: get
          authorizer:
            name: clerkAuthorizer
            type: token
            identitySource: method.request.header.Authorization
            resultTtlInSeconds: 300
          cors:
            origin: '*'
            headers:
              - Content-Type
              - Authorization
            allowCredentials: false
      - http:
          path: /bank/accounts
          method: get
          authorizer:
            name: clerkAuthorizer
            type: token
            identitySource: method.request.header.Authorization
            resultTtlInSeconds: 300
          cors:
            origin: '*'
            headers:
              - Content-Type
              - Authorization
            allowCredentials: false
    environment:
      FUNCTION_NAME: email-transaction-parser
```
