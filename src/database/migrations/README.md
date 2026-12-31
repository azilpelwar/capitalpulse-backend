# Database migrations

Apply order is **this table only** — never filename sort. A lexical sort would put
`market_data_migration.sql` after `002_*`, which is wrong.

`market_data_migration.sql` counts as **001** and must **not** be renamed (already
applied on the live database).

## Upcoming (not in this list yet)

- Later migrations continue after `029_`.

Ankur fills the **Date applied to dev** column when a migration is applied to the
dev database. CI uses this table as the sole ordered source of files to apply
(after executing `src/database/schema.sql` as the base schema in the disposable
Postgres container only — never against a real database).

## Apply order

<!-- migration-apply-order:start -->
| # | File | Counts as | Date applied to dev |
|---|------|-----------|---------------------|
| 1 | `market_data_migration.sql` | 001 | |
| 2 | `002_chat_agent.sql` | 002 | 2026-10-28 |
| 3 | `003_sector_classification.sql` | 003 | 2026-10-28 |
| 4 | `004_sector_override_check.sql` | 004 | 2026-10-28 |
| 5 | `005_pgvector_search.sql` | 005 | 2026-10-28 |
| 6 | `006_user_memories.sql` | 006 | 2026-10-28 |
| 7 | `007_card_spending.sql` | 007 | |
| 8 | `008_agent_readonly_role.sql` | 008 (run as a superuser, see docs/SECRETS.md) | |
| 9 | `009_security_logos.sql` | 009 | |
| 10 | `010_investment_transactions.sql` | 010 | |
| 11 | `011_gmail_spending.sql` | 011 | |
| 12 | `012_institutions.sql` | 012 | |
| 13 | `013_tmx_sector_labels.sql` | 013 | |
| 14 | `014_sector_mapping_complete.sql` | 014 | |
| 15 | `015_india_cas.sql` | 015 | |
| 16 | `016_institution_logos.sql` | 016 | |
| 17 | `017_disconnected_connections.sql` | 017 | |
| 18 | `018_mf_amc_logos.sql` | 018 | |
| 19 | `019_custom_categories.sql` | 019 | |
| 20 | `020_gmail_parse_templates.sql` | 020 | |
| 21 | `021_insights_account.sql` | 021 | |
| 22 | `022_holding_sector_choices.sql` | 022 | |
| 23 | `023_holding_account_type_cost.sql` | 023 | |
| 24 | `024_payee_rules.sql` | 024 | |
| 25 | `025_match_decisions.sql` | 025 | |
| 26 | `026_mf_nav_history.sql` | 026 | |
| 27 | `027_gmail_bank_senders.sql` | 027 | |
| 28 | `028_kb_article_metadata.sql` | 028 | |
| 29 | `029_mf_nav_backfill.sql` | 029 | |
| 30 | `030_statement_imports.sql` | 030 | |
| 31 | `031_ai_usage.sql` | 031 | AI cost of features outside chat (statement reading limit). Safe to skip: nothing is recorded or refused until applied |
| 32 | `032_ai_insights.sql` | 032 | AI-written insights: stored runs and their cost. Safe to skip: pages keep their rule insights until applied. |
| 33 | `033_gmail_message_trust.sql` | 033 | |
| 34 | `034_cas_evidence.sql` | 034 | Apply before deploying the backend: statement imports write its columns |
| 35 | `035_account_reported_totals.sql` | 035 | Apply before deploying the backend and before pushing the market-data image: account totals as reported by the institution, and holdings.price_as_of, for the accuracy checks |
| 36 | `036_us_broker_names.sql` | 036 | Data only: more names for US brokers, for search and for recognising transfers to them. Safe before or after the deploy |
| 37 | `037_statement_part_balances.sql` | 037 | Apply before deploying the backend: the opening and closing balance read from each PDF statement, so the statements next to one can settle a failed balance check |
| 38 | `038_transaction_choices.sql` | 038 | Apply before deploying the backend: how one transaction counts (the user's answer), 'investment' as an answer, and the names India's fund payments print on bank lines |
| 39 | `039_account_balance_history.sql` | 039 | Can be applied at any time, before or after a deploy: a trigger keeps each account's balance per day |
| 40 | `040_spending_currency.sql` | 040 | Apply before deploying the backend: the currency of a user's spending totals is stored, so linking accounts abroad doesn't change it |
<!-- migration-apply-order:end -->

pgvector 0.8.0 installed on the dev Postgres (PG 15, EC2) on 2026-10-28; created by the `postgres` superuser, so migration 005's `CREATE EXTENSION IF NOT EXISTS vector` is a no-op for `portfolio_user`.

## How CI applies

```bash
yarn db:ci-setup
```

That script refuses unless **all** of: `CI=true`, `DB_HOST` in
`localhost` / `127.0.0.1` / `::1`, and `DB_SSL` is not `true`. Then it:

1. Executes `src/database/schema.sql` as the base schema (disposable container only).
2. Parses the table between the `migration-apply-order` markers above.
3. Applies each listed `.sql` file in row order via `pg` (pass 1, including 001).
4. Re-applies every file **after** `market_data_migration.sql` (pass 2). 001 is
   already applied on the live DB and is not modified for idempotency; pass 2
   proves 002+ re-run cleanly. Any error on pass 2 fails the job.
