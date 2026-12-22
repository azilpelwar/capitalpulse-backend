# Secrets

Secrets are not Lambda environment variables. Each Lambda reads the ones it
needs at cold start from **SSM Parameter Store** SecureString parameters and
keeps them in memory (`src/shared/secrets.js`). An environment variable with
the same name always wins, so local runs, tests and CI still work from `.env`
with no AWS call.

Cost: standard SSM parameters and the AWS managed key (`alias/aws/ssm`) have no
monthly fee. Do not use Secrets Manager for these; it charges per secret.

## Parameters

Path: `/capitalpulse/<stage>/<NAME>` (the live stage is `dev`).

| Name | Used by | Required |
| --- | --- | --- |
| `DB_PASSWORD` | every function that talks to Postgres | yes |
| `PLAID_SECRET` | `plaidIntegration`, `spendingSync`; `account` and `userSync` (remove a deleted user's Plaid items at Plaid) | for Plaid |
| `KITE_API_SECRET` | `brokerIntegration` | for Kite |
| `TOKEN_ENCRYPTION_KEY` | `brokerIntegration` (Kite), `plaidIntegration` and `spendingSync` (Plaid tokens at rest); `account` and `userSync` (to remove a deleted user's Plaid items and Google grants). 64 hex characters | yes |
| `CLERK_WEBHOOK_SECRET` | `userSync` (rejects every webhook if missing) | yes |
| `CLERK_SECRET_KEY` | `account` (deletes the Clerk user in `POST /account/delete`; without it that endpoint answers 503 and deletes nothing), `userSync` (email lookup fallback) | for account deletion |
| `AGENT_DB_RO_PASSWORD` | `chat`, `chart` when `AGENT_DB_RO_USER` is set | with the read-only role |

| `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` | `gmail`, `gmailSync` (Gmail bank alerts, docs/GMAIL.md) | for Gmail |
| `GMAIL_CLIENT_ID_<KEY>` / `GMAIL_CLIENT_SECRET_<KEY>` | extra OAuth clients, one per person in Personal mode | no |
| `GMAIL_CLIENT_ASSIGNMENTS` | JSON map of Clerk user id to client key, e.g. `{"user_abc":"SPOUSE"}` | no |

The old parked Gmail code (docs/PARKED_GMAIL.md) is replaced by docs/GMAIL.md.

## One-time setup (owner, before the first deploy of this change)

**Order matters. Create the parameters first, then deploy.** A deploy without
them leaves the API unable to reach the database.

1. Create the parameters. Use the same values as in `.env`. Run each line with
   the real value; the leading space keeps it out of shell history.

   ```bash
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/DB_PASSWORD --value '<value>'
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/PLAID_SECRET --value '<value>'
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/KITE_API_SECRET --value '<value>'
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/TOKEN_ENCRYPTION_KEY --value '<value>'
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/CLERK_WEBHOOK_SECRET --value '<value>'
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/CLERK_SECRET_KEY --value '<value>'
   ```

2. Check the names (values are not shown):

   ```bash
   aws ssm get-parameters-by-path --region us-east-1 --path /capitalpulse/dev --query 'Parameters[].Name'
   ```

3. Deploy (`yarn deploy:dev`), then smoke test: load the Overview page, open
   Connections (Plaid and Kite status), send one chat message.

4. Rollback if anything fails: redeploy the previous commit. The `.env` values
   are untouched, so the old build works as before.

To rotate a secret later: `put-parameter --overwrite`, then redeploy (or wait
for the Lambdas to cold start).

## Read-only database user for the chat agent

The agent's read tools and `GET /chart` can connect as a read-only Postgres
role, so a bug or an injected query in a tool cannot change data. Chat history,
pending actions and confirmed writes keep using the normal user. Until
`AGENT_DB_RO_USER` is set, everything uses `DB_USER` as before, so this can be
switched on separately from the deploy above.

1. On the EC2 box, as the `postgres` superuser:

   ```bash
   sudo -u postgres psql -d portfolio_ai -f src/database/migrations/008_agent_readonly_role.sql
   sudo -u postgres psql -d portfolio_ai -c "ALTER ROLE capitalpulse_agent_ro PASSWORD '<long random value>'"
   ```

2. Store the password and set the user name:

   ```bash
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/AGENT_DB_RO_PASSWORD --value '<value>'
   ```

   Add `AGENT_DB_RO_USER=capitalpulse_agent_ro` to `.env`, then deploy.

3. Test: ask the assistant a portfolio question (read), then ask it to add a
   symbol to the watchlist and confirm (write path still works).

`pg_hba.conf` already allows every database user from the internet rule, so no
change is needed there.

## Plaid access tokens are encrypted at rest

`plaid_items.access_token` is stored as `enc:v1:<iv>:<tag>:<ciphertext>`
(AES-256-GCM, `src/shared/token-crypto.js`) using `TOKEN_ENCRYPTION_KEY`. The
token is decrypted in memory only when a Plaid call needs it.

- Rows written before this change are plaintext. They keep working, and new
  connections are encrypted from the first write.
- After deploying, encrypt the old rows once. `TOKEN_ENCRYPTION_KEY` in `.env`
  must be the same value as the SSM parameter.

  ```bash
  node --env-file=.env scripts/encrypt-plaid-tokens.js           # dry run, prints counts
  node --env-file=.env scripts/encrypt-plaid-tokens.js --apply   # encrypts them
  ```

- **Do not lose or change `TOKEN_ENCRYPTION_KEY`.** Without it the stored Plaid
  and Kite tokens cannot be decrypted and every institution must be reconnected.
  Changing it needs a re-encryption step first; there is no key rotation script yet.
- Kite tokens still use the older AES-256-CBC format in `broker-integration`.
  They expire daily, so they were left unchanged here.

## Account deletion and export (UI redesign)

`POST /account/delete` and `GET /account/export` (contract and failure order:
docs/UI_REDESIGN_API.md) add no new parameter name, but change what is needed:

- `CLERK_SECRET_KEY` must exist. It is used to delete the Clerk user as the
  last step of a deletion. Without it the endpoint answers 503 and deletes
  nothing. Check it is there (the value is not shown):

  ```bash
  aws ssm get-parameter --region us-east-1 --name /capitalpulse/dev/CLERK_SECRET_KEY --query Parameter.Name
  ```

- Apply migration `021_insights_account.sql` before deploying
  (src/database/migrations/README.md).
- When a deletion could not remove a Plaid item at Plaid, the `account` (or
  `userSync`) function logs `Plaid item not removed` with the Plaid item id.
  Remove that item in the Plaid dashboard. Tokens are never logged.
