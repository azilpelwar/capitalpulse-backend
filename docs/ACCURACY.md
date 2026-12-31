# Accuracy of money figures

The rule: every figure is worked out from evidence (what a broker, bank or
statement reports), never from a user's memory of what they hold. When the
evidence is missing, old or contradicts the stored rows, the app says so next
to the figure instead of showing a total that only looks right.

## Checks (`GET /analytics?action=summary` -> `accuracy`)

`src/database/models/accuracy.js` runs every check on each summary request and
returns

```json
{ "status": "ok | attention | unchecked",
  "issues": [{ "code": "...", "severity": "high | medium | info", "title": "...",
               "detail": "...", "count": 2, "amount": 123.45, "currency": "CAD",
               "items": [{ "label": "...", "source": "...", "detail": "...", "amount": 1, "currency": "INR" }] }],
  "notChecked": ["code of a check that could not run"] }
```

`amount` is in the display currency of the request; an item's amounts are in
its own currency. Money is always a number field (`amount`, `stored`,
`computed`, `reported`, `counted`), never part of a text, so the app can format
it and mask it when amounts are hidden. `status` is `attention` when any issue is `high` or `medium`.

| Code | Severity | What it compares |
| --- | --- | --- |
| `value_mismatch` | high | stored value against units x price of the same row |
| `counted_twice` | high | the same security (linked security, ISIN or symbol) and currency from two sources with the same units |
| `no_price` | high | holdings with no price or no value |
| `account_total` | high | the app's sum per account against the total the institution reports (`account_reported_totals`), within 3% |
| `missing_rate` | high | currencies held with no exchange rate in the last 5 days |
| `connection_behind` | high when failed, else medium | connections that failed, need a sign-in, or last updated more than 3 days ago |
| `stale_price` | medium | market price older than 5 days, or never fetched |
| `statement_behind` | medium | statement accounts whose newest statement is more than 45 days old |
| `not_counted` | medium | positions with negative units, which totals leave out |
| `no_balance` | info | accounts with transactions but no balance, so not in net worth |
| `cost_unknown` | info | holdings whose cost is unknown, so gain and return leave them out |

Same units from two sources is treated as one position counted twice. Different
units are two real positions (the same fund at two brokers) and are not reported.

A check never throws. One that cannot run (for example migration 035 is not
applied) is listed in `notChecked`.

## Rules the writers follow

- **One source, one list.** A source's sync replaces that source's rows in one
  transaction (`replaceBrokerHoldings`, the Plaid upsert). Two syncs at once
  wait for each other (advisory lock per user and source), so units are never
  added twice.
- **Nothing is deleted without an answer.** The Plaid sync removes holdings
  only from accounts Plaid answered for. An empty or partial answer deletes
  nothing in the accounts it leaves out.
- **Nothing is dropped.** A Plaid position with no ticker, or with no security
  details, is stored under `SEC:<isin | cusip | sedol | Plaid id>` and shown by
  name (`holding-plan.js`). The price job skips every `SCHEME:code` symbol.
- **The institution's value wins over units x price** when the two disagree in
  the same currency (bonds quoted per 100, funds with a stale unit price).
- **Newer price wins.** `holdings.price_as_of` is the day the holding's own
  source priced it. The nightly job replaces the price with the market close
  only when the close is not older; the Plaid sync does the reverse check.
- **Typed-in and connected rows stay apart.** A holding typed in by hand never
  adds to, edits or deletes a row a connection or statement wrote. Units,
  prices and names of a connected row cannot be edited (409); notes, tags and
  sector can.
- **A sync that changed nothing is not a success.** `sync_all` returns
  `success: false` with `failed[]` when no institution updated, and the failure
  is stored on the connection (`plaid_items.status`, `error_code`) until the
  next good sync.
- **Connections refresh daily.** Plaid investments links at 09:30 UTC
  (`plaidJob: refresh` schedule), Questrade at 10:00 UTC, India statements at
  01:30 UTC. Market prices and exchange rates on weekday evenings; rates are
  fetched for every currency held, not a fixed list.

## Balances per day

`account_balance_history` (migration 039) keeps the balance of every bank,
card and brokerage cash account per day. A trigger on `bank_accounts` writes
it on each sync, whatever the source. No screen reads it yet. It starts on the
day the migration is applied; earlier balances were never stored. The reading
rules (days without a row, closed accounts, card debt, accounts linked twice)
are at the top of the migration file.

## Known limits

- Bank and card accounts read from email alerts have no balance, so their cash
  and debt are not in net worth (`no_balance` lists them).
- Short positions and margin debt are not subtracted (`not_counted`).
- Units of statement accounts are as of the statement date (`statement_behind`).
- The account total comparison exists for Plaid only. Other sources can write
  `account_reported_totals` with their own `source` value.
- The daily Plaid refresh runs in one Lambda invocation and stops when its time
  runs out, oldest first. Many users need a fan-out.

## Read-only audit query

`/mnt/project-files/db/accuracy-audit.sql` (project files) lists the same facts
straight from the database, with account numbers masked.
