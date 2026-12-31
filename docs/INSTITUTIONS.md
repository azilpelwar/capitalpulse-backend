# Institutions (Add connection list)

The banks, cards and brokers on the web app's **Add connection** screen, and the
banks the Gmail sync searches, come from one table: `institutions`
(migration `012_institutions.sql`). The web app reads it from
`GET /connections/catalog` (Clerk). Gmail sender addresses never leave the
server.

Changes are cached per Lambda container for 5 minutes, then picked up. No
deploy of either repo.

## Columns

| Column | Meaning |
| --- | --- |
| `id` | Stable id (`[a-z0-9-]`, max 40). Stored in users' Gmail bank selections: don't rename. |
| `name`, `aliases`, `hint` | What the user sees and searches. A bank's `id`, name and aliases also label a statement CSV whose file name carries them; a broker's name and aliases also mark money moved to it as own investments (docs/SPENDING.md). Add the words the bank prints. |
| `group_key` | `ca-banks`, `in-banks`, `brokers` (section on the screen). |
| `connect_method` | `plaid-spending` (cards, chequing, savings), `plaid-investments`, `alerts` (not on Plaid: statement + Gmail + iPhone), `kite` (Zerodha). |
| `investment_fallback` | `questrade` to offer the Questrade API when Plaid fails. |
| `statement_profile` | Built-in CSV reader in the web app (`rbc`, `mbna`, `pcf`) or NULL. |
| `statement_steps`, `statement_note` | "Where to download your CSV" text in the import screen. |
| `gmail_senders` | Known alert sender addresses. Every bank and card row (not `brokers`) shows in the Gmail bank picker; with none listed, the user finds the sender in their own mailbox (searched by `domain`, `name` and `aliases`) and confirms it, kept per user in `gmail_connections.bank_senders`. Rows with senders skip that step. |
| `gmail_parser` | Parser key in `src/agent/spending/gmail/parsers.ts` (`rbc_v1`, `mbna_v1`, `sbi_v1`, `axis_v1`, `hdfc_v1`) or NULL. |
| `gmail_ignore_subjects` | Subject phrases (plain text, case-insensitive, not regex) for this bank's non-transaction mail (OTP, KYC, maintenance). Matching emails skip the review list. |
| `country`, `currency` | Alert currency / grouping. |
| `domain`, `logo_url`, `logo_source` | Website domain (migration 016). The market-data `logos` job looks it up on Logo.dev and stores a public https `logo_url`, shown next to the name on Add connection. Set `logo_source = 'manual'` and your own `logo_url` to override; the job then leaves the row alone. |
| `sort_order`, `enabled` | Order on screen; `enabled = false` hides a row without deleting it. |

## What needs no code

- A new bank or card on Plaid: insert a row with `connect_method = 'plaid-spending'`.
- New aliases, hint, download steps, sort order, hiding a row.
- A bank's alert sender changed or a new one appeared: update `gmail_senders`.
- A new kind of non-transaction email from a bank (a new OTP or notice wording): add a phrase to `gmail_ignore_subjects`. Emails already in the review list are cleared on the next sync.
- A bank with no CSV reader: leave `statement_profile` NULL. The column-mapping
  screen reads any CSV and remembers the mapping for next time.

## What still needs code

- **A new email layout.** Each bank formats its alerts differently, and parsing
  is rules, not AI (docs/GMAIL.md). Until a parser exists, set `gmail_senders`
  with `gmail_parser` NULL: the emails are fetched and land in the review list.
  Then add a parser from a real, redacted sample, register its key in
  `parsers.ts`, and set `gmail_parser`. A key the code doesn't know is treated
  as NULL.
- A built-in CSV reader (optional, see above), in the web app's
  `src/features/gmail/bankProfiles.ts`.

## Examples

```sql
-- New Canadian card on Plaid
INSERT INTO institutions (id, name, group_key, connect_method, aliases, sort_order)
VALUES ('rogers', 'Rogers Bank', 'ca-banks', 'plaid-spending', ARRAY['rogers mastercard'], 150);

-- Bank alerts: search now, review list until a parser exists
UPDATE institutions SET gmail_senders = ARRAY['alerts@kotak.bank.in'] WHERE id = 'kotak';

-- Logo for a new row (picked up by the next daily logos run)
UPDATE institutions SET domain = 'rogersbank.com' WHERE id = 'rogers';

-- Hide a row
UPDATE institutions SET enabled = false WHERE id = 'ctfs';
```
