# CapitalPulse — Backend

API, AI assistant and nightly market-data job for [CapitalPulse](https://capitalpulse.app), a multi-currency (USD / CAD / INR) portfolio tracker for people with investments in the US, Canada and India.

The frontend lives in [`portfolio-ai-frontend`](https://github.com/azilpelwar/portfolio-ai-frontend). Coding agents (and humans who want the short version) should start with [`AGENTS.md`](AGENTS.md).

## What it does

- **Portfolio**: holdings in their original currency, converted on read using stored daily FX rates.
- **Broker sync**: Plaid (US/Canadian brokers, currently sandbox) and Zerodha Kite (India). Connections are read-only.
- **Analytics**: allocation, performance, net-worth history and data freshness, all FX-converted in SQL.
- **AI assistant** (`/chat`): a streaming agent on Amazon Bedrock.
  - Claude Haiku / Sonnet behind a router.
  - Typed read-only tools for holdings, summary, net-worth history, prices, FX, transactions, transaction search, watchlist and knowledge-base search.
  - Charts computed by the server, never written by the model.
  - Confirm-before-write: the agent proposes watchlist and memory changes, and nothing is saved until the user confirms.
  - Conversations, summaries and long-term memory.
  - Guardrails: finance-only scope, prompt-injection handling, never guesses numbers, analysis not advice, no trades.
- **Usage limits**: $0.50 per user per day, $5 per user per month, a $5 per day global kill switch, and 6 messages per user per minute.
- **Knowledge base**: Markdown articles in `kb/` embedded into Postgres with `pgvector`. Transaction search is hybrid (keyword + vector).
- **Market data**: nightly ECS Fargate jobs on weekdays (Step Functions + EventBridge Scheduler) store end-of-day prices, FX rates and portfolio snapshots.
- **Bank transactions from email**: parked. The Gmail OAuth and email-parser code is kept in the repo but not deployed (see [docs/PARKED_GMAIL.md](docs/PARKED_GMAIL.md)).

## Architecture

```
Browser (capitalpulse.app, S3 + Cloudflare)
   │  Clerk session JWT
   ▼
API Gateway (REST) ── clerkAuthorizer (Lambda, JWT)
   │
   ├── src/functions/*  JS handlers: portfolio, analytics, brokers (Kite, Plaid),
   │                    currency, Clerk webhook
   └── src/agent/*      TS agent: /chat (streaming NDJSON), /chat/confirm, /chart,
                        /conversations, /memories  ──►  Amazon Bedrock
   │
   ▼
PostgreSQL 15 + pgvector on EC2 t4g.micro (TLS)
   ▲
   └── jobs/market-data  ECS Fargate, nightly: prices + FX ► portfolio snapshots
```

## Tech stack

| Area | Choice |
| --- | --- |
| Runtime | Node.js 22 on AWS Lambda (`nodejs22.x`) |
| API | API Gateway REST + Lambda authorizer, Serverless Framework v3 |
| Database | PostgreSQL 15 + `pgvector` on EC2 (self-hosted to keep cost low) |
| Auth | Clerk (JWT authorizer, Svix-verified user-sync webhook) |
| AI | Amazon Bedrock: Claude Sonnet 5.6 (model list in `src/agent/models.ts`, `docs/AI_MODELS.md`), Bedrock embeddings |
| Market data | Docker job on ECS Fargate: Alpha Vantage, Tiingo, Yahoo, NSE/BSE, Frankfurter |
| Language | JavaScript for legacy handlers, TypeScript (strict) for the agent and the job |
| Package manager | yarn (`yarn.lock`) |

## Getting started

Requires Node.js 22, yarn and, for DB-backed tests, PostgreSQL 16 with `pgvector`.

```bash
git clone https://github.com/azilpelwar/portfolio-ai-backend.git
cd portfolio-ai-backend
yarn install --frozen-lockfile
cp .env.example .env   # fill in real values; never commit .env
yarn typecheck
yarn test
yarn eval
```

`yarn test` skips the DB-backed suites unless `CI=true` and a disposable Postgres is configured. To run the same setup as CI:

```bash
docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=portfolio_ai pgvector/pgvector:pg16
export CI=true DB_HOST=localhost DB_PORT=5432 DB_NAME=portfolio_ai DB_USER=postgres DB_PASSWORD=postgres DB_SSL=false
yarn db:ci-setup   # applies schema.sql + migrations, disposable databases only
yarn test
```

Environment variables are documented in [`.env.example`](.env.example) and [`docs/ENVIRONMENT_VARIABLES.md`](docs/ENVIRONMENT_VARIABLES.md).

## Commands

| Task | Command |
| --- | --- |
| Typecheck (src + evals) | `yarn typecheck` |
| Tests (Jest, suites run serially) | `yarn test` |
| Evals against the in-process mock | `yarn eval` |
| Evals against a deployed API | `EVAL_BASE_URL=… EVAL_TOKEN=… yarn eval` (see [`evals/README.md`](evals/README.md)) |
| Load KB articles into Postgres | `yarn kb:ingest` (runs by itself after `yarn deploy:dev` and daily) |
| Check button names in KB articles | `yarn kb:check-ui ../capitalpulse-web` |
| Embed existing transactions | `yarn kb:backfill-transactions` |
| Build TypeScript | `yarn build` |
| Run locally | `yarn local` (serverless offline) |
| Deploy | `yarn deploy:dev` (owner only) |

The `kb:*` scripts read `.env` and write to whichever database `DB_HOST` points at.

## Database

- **Never run `src/database/schema.sql` against a real database.** It starts with `DROP TABLE … CASCADE`. It exists for disposable CI databases (`yarn db:ci-setup`).
- Schema changes go in numbered files under [`src/database/migrations/`](src/database/migrations/) (see its README for the apply order).
- Production Postgres runs on EC2 with daily `pg_dump` backups to S3 (`infrastructure/setup-backup.sh`). SSL is on. The Lambdas connect with `DB_SSL=true`.

## Deployment

- `yarn deploy:dev` deploys the **`dev` stage, which is production** (capitalpulse.app).
- There is no `prod` stack. `deploy:prod` would create a new, broken one, because IAM reads `/capitalpulse/dev/*` only. Don't run it.
- Only the repo owner deploys. Agents open PRs.
- Market-data jobs are deployed separately: [`infrastructure/MARKET_DATA_JOBS_RUNBOOK.md`](infrastructure/MARKET_DATA_JOBS_RUNBOOK.md).
- Step-by-step guide: [`docs/DEPLOYMENT_STEPS.md`](docs/DEPLOYMENT_STEPS.md).

## Security

- **Auth:** every user route goes through the Clerk JWT authorizer. The user ID comes only from the verified token, and tools take no user identifier.
- **Clerk webhook:** checked with Svix signatures. It rejects requests if the signing secret is missing, and deploys fail without it.
- **Errors and logs:** clients get generic 5xx messages. Logs record a request summary, not the full event or tokens.
- **Kite tokens:** encrypted with AES-256.
- **Database:** connections use TLS.
- **Gmail:** parked and not deployed. Before re-enabling, OAuth `state` must be bound to the signed-in session (see [docs/PARKED_GMAIL.md](docs/PARKED_GMAIL.md)).
- **CI:** GitHub Actions run with read-only token permissions, and actions are pinned to commit SHAs.
- **Reporting:** to report a vulnerability, open a GitHub issue without exploit details, or contact the author directly.

## Project structure

```
src/
  agent/        TypeScript AI agent: handlers, loop (router, caps, cost), tools,
                charts, confirm, memory, kb
  functions/    JS Lambda handlers (authorizer, user-sync, portfolio-api, analytics-api,
                broker-integration, plaid-integration, currency-converter,
                plus parked, undeployed: gmail-auth, email-transaction-parser)
  database/     connection pool, models, schema.sql (CI only), migrations/
  shared/       request logging and helpers
jobs/market-data/   nightly prices + FX + snapshot job (Docker, ECS Fargate)
evals/          eval cases, checks, mock Bedrock server, runner
kb/             knowledge-base articles (Markdown)
infrastructure/ CloudFormation for EC2 Postgres and market-data jobs, backup scripts
scripts/        CI DB setup, KB ingest, CloudWatch alarm check, log helpers
test/           Jest suites (agent, tools, db, functions, scripts)
docs/           setup guides, ADRs, agent build log
```

## How it was built

This project is also a working example of agent-driven development.

- **Planning:** specs, an API contract, milestones and a decision log were written in a Claude Project and Notion.
- **AI assistant (milestones M0–M10):** built from that spec by four Grok bots: Lead, Backend, Frontend and Tester. Each milestone was a PR into `feat/ai-agent`. The Tester bot approved and the Lead bot merged. When those credits ran out, Cursor finished the remaining milestones on the same branch.
- **Review and release:** Claude reviewed the branches against the spec and the real AWS state. The owner reviewed and merged the final PRs and deployed.
- **Where to look:**
  - PR history (for example #37–#42)
  - [`docs/agent-build-log.md`](docs/agent-build-log.md)
  - [`AGENTS.md`](AGENTS.md) and `.cursor/rules/`
  - [`evals/`](evals/) and the CI workflow

## Documentation

| Doc | Topic |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Orientation and guardrails for agents and humans |
| [docs/DEPLOYMENT_STEPS.md](docs/DEPLOYMENT_STEPS.md) | Deployment |
| [docs/ENVIRONMENT_VARIABLES.md](docs/ENVIRONMENT_VARIABLES.md) | Configuration |
| [docs/CLERK_SETUP.md](docs/CLERK_SETUP.md), [docs/CLERK_JWT_AUTHORIZATION.md](docs/CLERK_JWT_AUTHORIZATION.md) | Auth |
| [docs/PLAID_INTEGRATION.md](docs/PLAID_INTEGRATION.md), [docs/BROKER_INTEGRATION.md](docs/BROKER_INTEGRATION.md) | Broker integrations |
| [docs/API_EXAMPLES.md](docs/API_EXAMPLES.md) | API examples (older endpoints) |
| [evals/README.md](evals/README.md) | Evals |
| [docs/adr/](docs/adr/) | Architecture decision records |
| [infrastructure/MARKET_DATA_JOBS_RUNBOOK.md](infrastructure/MARKET_DATA_JOBS_RUNBOOK.md) | Market-data jobs |

## Status

- **Live:** auth, portfolio, analytics, the AI assistant, nightly market data, and Kite and Plaid (sandbox).
- **In progress:** transaction categorization, family view, Flinks, and moving the remaining handlers to TypeScript.

## License

Proprietary. All rights reserved. The source is public to read; no license is granted to reuse it.

## Author

**Ankur Zilpelwar** · [@azilpelwar](https://github.com/azilpelwar)
