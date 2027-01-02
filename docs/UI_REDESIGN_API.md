# UI redesign: API contract

Data endpoints added or changed for the web app redesign. Everything here is
rule-based SQL and code: no model is called, and nothing derived from Gmail
bank alerts is sent to one. Insight endpoints return structured facts; the web
app writes the sentences (so it can mask amounts).

All example data in this document is invented.

- [Common rules](#common-rules)
- [`GET /analytics?action=history`](#get-analyticsactionhistory-changed) (changed)
- [`GET /portfolio`](#get-portfolio-changed) (changed)
- [Review fixes](#review-fixes-after-the-first-release) (changed and new: `priceKey`, `displaySymbol`, `accountType`, unknown cost, counts, `GET /portfolio/sparklines`, `GET /public/institutions`)
- [`GET /spending/period`](#get-spendingperiod) (new)
- [`GET /spending/monthly`](#get-spendingmonthly) (new)
- [`GET /spending/recurring`](#get-spendingrecurring) (new)
- [`POST /spending/recurring/cancel-plan`](#post-spendingrecurringcancel-plan) (new)
- [`GET` / `POST /insights/preferences`](#insight-preferences) (new)
- [`GET /account/export`](#get-accountexport) (new)
- [`POST /account/delete`](#post-accountdelete) (new)
- [Migration](#migration)
- [Parameters and environment](#parameters-and-environment)
- [Owner steps to deploy](#owner-steps-to-deploy)
- [Left out on purpose](#left-out-on-purpose)

Unchanged: `GET /spending/summary`, the kiosk and the widget endpoints
(`/widget/*`), and every other existing route. No existing response lost a
field. The review fixes changed the meaning of a few values (cost fields can
now be `null`, account type values are keys); each is listed under
[Review fixes](#review-fixes-after-the-first-release).

## Common rules

**Auth.** Every endpoint here needs `Authorization: Bearer <Clerk session
token>` and goes through the same `clerkAuthorizer` as the rest of the API. The
user is taken from the token only; no endpoint accepts a user id.

**Errors.** The new endpoints answer errors as:

```ts
type ApiError = { error: { code: string; message: string }; requestId: string };
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | A query or body value is wrong. `message` says which. |
| 401 | `UNAUTHORIZED` | No valid token. (API Gateway may answer 401/403 itself before the Lambda runs.) |
| 404 | `NOT_FOUND` | Named per endpoint. |
| 500 | `INTERNAL` | Anything unexpected. The message is generic. |

`GET /analytics` keeps its older error shape (`{ error, message, timestamp }`).

**Money.** Amounts are JSON numbers in major units, rounded to cents
(`17.99`). Each response names its `currency` (ISO 4217).

**Currency handling.** Spending endpoints do no FX. `currency` is the user's
primary spending currency (the currency of most of their card accounts).
Totals, series, breakdowns, recurring series and flags in the main fields are
in that currency only. Anything in another currency is reported per currency
in `otherCurrencies` and is never added in.

**Dates.** Calendar dates are `YYYY-MM-DD`. Instants are ISO 8601 UTC.
"Today" comes from the `tz` query parameter (an IANA zone, default
`America/Toronto`); an unknown zone is a 400.

**What counts as spend.** The same rules as `GET /spending/summary`: a row
counts when it is not a cross-source duplicate and is a purchase (positive) or
a refund (negative). Card payments and transfers never count. Money in is
reported apart and is never subtracted from spend.

**Null.** `null` always means "does not apply or not known", never zero. Each
nullable field says what its `null` means.

**Categories.** `category` is a built-in key (`groceries`, `dining`, …) or a
custom key the user made. `customCategories` lists every custom category the
user has (`key` and `label`, oldest first), the same list as
`GET /spending/summary`. A row whose custom category was since deleted is
reported as `other`, on every spending endpoint.

---

## `GET /analytics?action=history` (changed)

Net worth (investments) history. Query parameters are unchanged (`range`,
`currency`).

Changes:

1. Holdings that have no price series are now counted on every day, carried
   flat at their current value (before, estimated days left them out).
2. The last point is always today and equals the investments total of
   `GET /analytics?action=summary` for the same currency.
3. New field `current`.

```ts
type HistoryResponse = {
  currency: string;
  range: string;
  points: HistoryPoint[];
  firstActualDate: string | null;   // null: no nightly snapshot in range
  firstRebuiltDate: string | null;  // null: nothing rebuilt from trades in range
  /** NEW. Today's total, the same number as the summary. null: no holdings. */
  current: { date: string; value: number } | null;
  method: string;                   // plain-language note on how points are made
};

type HistoryPoint = {
  date: string;
  value: number;
  estimated: boolean;
  /** actual = nightly snapshot (or today's total); rebuilt = from trades;
   *  estimated = today's positions priced at that day's closes. */
  source: 'actual' | 'rebuilt' | 'estimated';
};
```

Example (`GET /analytics?action=history&range=1M&currency=CAD`):

```json
{
  "currency": "CAD",
  "range": "1M",
  "points": [
    { "date": "2026-11-23", "value": 48210.4, "estimated": true, "source": "estimated" },
    { "date": "2026-12-18", "value": 50120.15, "estimated": false, "source": "actual" },
    { "date": "2026-12-21", "value": 50433.9, "estimated": false, "source": "actual" }
  ],
  "firstActualDate": "2026-12-18",
  "firstRebuiltDate": null,
  "current": { "date": "2026-12-21", "value": 50433.9 },
  "method": "…"
}
```

Notes:

- When `current` is not null, `points[points.length - 1]` has the same date
  and value. Use either; they cannot disagree.
- A day whose snapshot was taken before a connection was linked is completed
  with that connection's current positions and is marked `estimated`.
- Rules in full: `docs/PLAID_INTEGRATION.md`, "history rules".

---

## `GET /portfolio` (changed)

Each holding row gained two fields, `sector` and `assetType`. Nothing else in
the response changed: every existing field keeps its name, type and rules, and
the envelope is the same (a bare array, or `{ holdings, summary }` with
`?summary=true`). `GET /portfolio/{symbol}` returns one row with the same two
fields.

```ts
type AssetType = 'stock' | 'etf' | 'mutual_fund' | 'bond' | 'other';

type HoldingRow = {
  // ...every existing field, unchanged...
  sector: string | null;        // new
  assetType: AssetType | null;  // new
  dayChange: number | null;         // existing
  dayChangePercent: number | null;  // existing
  accountName?: string;             // existing, Plaid rows only
  institutionName?: string;         // existing, Plaid rows only
};
```

Both new keys are present on every row of `GET /portfolio` and
`GET /portfolio/{symbol}`. The row that `POST /portfolio` and
`PUT /portfolio/{symbol}` answer with does not carry them (it is the written
row, read without its security); read the list again after a write.

### `sector`

The same value the chat agent reports for the holding: both read it through
one helper (`src/shared/holding-classification.js`, which calls the database
function `effective_sector`), so a sector total built from these rows has the
same groups as the chat's sector allocation.

| Value | When |
| --- | --- |
| `"ETF / Fund"` | the holding's security is an ETF or a fund (this wins over any sector) |
| a sector name, e.g. `"Financials"` | the holding's security has a sector (a manual correction wins over the sector job's value) |
| `null` | unknown: the holding is not linked to a security, or the security has no sector yet |

`null` is what the chat agent words as "Unclassified"; the string
`"Unclassified"` is never sent. Sector names are the sector job's standard
set (Information Technology, Health Care, Financials, Consumer Discretionary,
Consumer Staples, Industrials, Energy, Materials, Utilities, Real Estate,
Communication Services), but treat the field as free text: a manual correction
may hold any label.

A holding is `null` here when nothing links it to a security, which today
includes mutual funds and bonds imported from an India CAS statement, and any
new holding until the next market-data sync links it. Such a fund still has
`assetType: "mutual_fund"`.

### `assetType`

A lower-case key, decided by the first rule that matches:

| # | Rule | `assetType` |
| --- | --- | --- |
| 1 | security typed as a share | `"stock"` |
| 2 | security typed as an ETF | `"etf"` |
| 3 | security typed as a fund | `"mutual_fund"` |
| 4 | statement import stored the holding as a mutual fund | `"mutual_fund"` |
| 5 | statement import stored the holding as a bond | `"bond"` |
| 6 | statement import stored the holding as a share | `"stock"` |
| 7 | security typed as "other" | `"other"` |
| 8 | none of the above | `null` |

"Security typed as" is the security's asset type (a manual correction wins
over the job's value), the same pair `sector` reads, so rows 2 and 3 are
exactly the rows whose `sector` is `"ETF / Fund"`. Rules 4 to 6 use the kind a
statement import wrote on the holding itself (`holdings.product` = `MF`,
`BOND`, `EQ`), which is what classifies a holding with no security row.

`null` means nothing stored says what the holding is: not linked to a
security (or linked to one the job has not typed yet) and no statement kind.
Manual holdings and broker-synced holdings are `null` until they are linked
and typed.

`"cash"` and `"crypto"` are not sent: cash balances are not holdings rows (see
the cash accounts in `GET /analytics`), and no table records that a holding
is crypto. New keys may be added later; show an unknown key as "other".

### `dayChange`, `dayChangePercent` (existing, unchanged)

Stored on the holding by the market-data job after each price sync; not
computed per request.

- `dayChange`: the holding's value change over the latest session, in the
  holding's own `currency` (shares x (latest close - previous close)). Not
  converted to a display currency.
- `dayChangePercent`: the price change over that session, in percent
  (`1.25` means +1.25%).

Each is `null` when nothing has been stored for the holding: it is not linked
to a priced security in its own currency, or the job has not run since it was
added. Each is `0` when the job ran but had no move to report: the security's
latest price is older than its market's latest session, or it has no previous
close (and `dayChangePercent` also when the previous close is not above zero),
or the price did not move. So `0` cannot be told apart from "flat"; `null`
always means "not available".

The chat agent computes day change live from the price table and converts it
to the chat's display currency, so its figure can differ from this stored one
by conversion and by timing between two job runs.

### `accountName`, `institutionName` (existing, unchanged)

Never `null`: the key is either a non-empty string or absent.

- Present when the row's `broker` is `"plaid"` and the linked Plaid account
  has a name (`accountName`) or its institution has one (`institutionName`).
- Absent on every other row: manual, Kite, Questrade and CAS-imported
  holdings do not send them, even where the holding's notes say where it is
  held.

### Example

`GET /portfolio`

```json
[
  {
    "userId": "user_2abcEXAMPLE",
    "symbol": "NORTHB",
    "displaySymbol": "NORTHB",
    "symbolIsSynthetic": false,
    "name": "Northbank Example Corp",
    "shares": 12,
    "costKnown": true,
    "averagePurchasePrice": 80,
    "currentPrice": 95.5,
    "totalInvested": 960,
    "currentValue": 1146,
    "currency": "CAD",
    "broker": "plaid",
    "companyName": "Northbank Example Corp",
    "logoUrl": null,
    "notes": null,
    "tags": [],
    "lastUpdated": "2026-11-20T02:10:00.000Z",
    "createdAt": "2026-06-01T15:00:00.000Z",
    "exchange": null,
    "isin": null,
    "instrumentToken": null,
    "product": null,
    "pnl": 186,
    "pnlPercent": 19.38,
    "dayChange": -6,
    "dayChangePercent": -0.5208,
    "priceKey": "sec_812",
    "securityKey": "sec_812",
    "accountType": "tfsa",
    "sector": "Financials",
    "assetType": "stock",
    "accountName": "TFSA 1234",
    "institutionName": "Example Bank",
    "plaidAccountId": 41
  },
  {
    "userId": "user_2abcEXAMPLE",
    "symbol": "MF:100001",
    "displaySymbol": "Example Flexi Cap Fund",
    "symbolIsSynthetic": true,
    "name": "Example Flexi Cap Fund - Direct Growth",
    "shares": 250.125,
    "costKnown": true,
    "averagePurchasePrice": 40,
    "currentPrice": 52.3,
    "totalInvested": 10005,
    "currentValue": 13081.54,
    "currency": "INR",
    "broker": "cas",
    "companyName": "Example Flexi Cap Fund - Direct Growth",
    "logoUrl": null,
    "notes": "Folio 1234567",
    "tags": [],
    "lastUpdated": "2026-11-19T18:30:00.000Z",
    "createdAt": "2026-09-10T09:00:00.000Z",
    "exchange": null,
    "isin": "INF000X01AB1",
    "instrumentToken": null,
    "product": "MF",
    "pnl": 3076.54,
    "pnlPercent": 30.75,
    "dayChange": null,
    "dayChangePercent": null,
    "priceKey": null,
    "securityKey": "isin_INF000X01AB1",
    "accountType": "mutual_fund_folio",
    "sector": null,
    "assetType": "mutual_fund"
  },
  {
    "userId": "user_2abcEXAMPLE",
    "symbol": "EXAMPLECO.NS",
    "displaySymbol": "EXAMPLECO.NS",
    "symbolIsSynthetic": false,
    "name": "Example Industries Ltd",
    "shares": 40,
    "costKnown": false,
    "averagePurchasePrice": null,
    "currentPrice": 512.4,
    "totalInvested": null,
    "currentValue": 20496,
    "currency": "INR",
    "broker": "cas",
    "companyName": "Example Industries Ltd",
    "logoUrl": null,
    "notes": null,
    "tags": [],
    "lastUpdated": "2026-11-19T18:30:00.000Z",
    "createdAt": "2026-09-10T09:00:00.000Z",
    "exchange": "NSE",
    "isin": "INE000X01011",
    "instrumentToken": null,
    "product": "EQ",
    "pnl": null,
    "pnlPercent": null,
    "dayChange": 120,
    "dayChangePercent": 0.589,
    "priceKey": "sec_977",
    "securityKey": "sec_977",
    "accountType": "demat",
    "sector": "Industrials",
    "assetType": "stock"
  }
]
```

---

## Review fixes (after the first release)

Changes made after the owner reviewed the released redesign. Same rules as the
rest of this document: rule-based, no model, invented examples.

```ts
type HoldingRow = {
  // ...every field documented above...
  displaySymbol: string;            // new: what to show as the headline
  symbolIsSynthetic: boolean;       // new: `symbol` is an internal code, not a ticker
  name: string | null;              // new: company or scheme name (companyName now equals it)
  costKnown: boolean;               // new
  averagePurchasePrice: number | null;  // changed: null when the cost is unknown
  totalInvested: number | null;         // changed: null when the cost is unknown
  pnl: number | null;                   // changed: null when the cost is unknown
  pnlPercent: number | null;        // new: pnl / totalInvested * 100, 2 decimals
  priceKey: string | null;          // new: key into GET /portfolio/sparklines
  securityKey: string;              // new: the same for one security in every account
  accountType: string | null;       // new: lower snake case key, null = unknown
};
```

All of these are on every row of `GET /portfolio` and `GET /portfolio/{symbol}`.
The row a `POST` or `PUT` answers with has them too, except that its `name`
has no fund-list lookup and its `accountType` is the stored value only.

### `priceKey` and `GET /portfolio/sparklines`

The price line of each holding. The web asks for one year (`days=365`).

```
GET /portfolio/sparklines?days=365
Authorization: Bearer <Clerk session token>
```

| Query | Value | Default |
| --- | --- | --- |
| `days` | whole number, 7 to 731: the last N calendar days. Up to 90 the points are daily closes (about 21 for 30); beyond 90 they are the last close of each calendar week (about 53 for 365), so the response stays small | `30` |

`400` when `days` is anything else. `401` without a user. The body is the
object below, not the `{ success, data }` envelope of the other `/portfolio`
routes:

```ts
type SparklinesResponse = {
  days: number;
  /** `day`: one point per trading day. `week`: the last close of each week (windows over 90 days). */
  interval: 'day' | 'week';
  /** One entry per distinct security or fund the user holds, keyed by priceKey. */
  series: { [priceKey: string]: { currency: string; points: { date: string; close: number }[] } };
  /** Securities the user holds that have no close in the window. */
  unavailable: { [priceKey: string]: 'no_security' | 'no_prices' };
};
```

```json
{
  "days": 30,
  "interval": "day",
  "series": {
    "sec_812": {
      "currency": "CAD",
      "points": [
        { "date": "2026-11-18", "close": 94.1 },
        { "date": "2026-11-19", "close": 96.05 },
        { "date": "2026-11-20", "close": 95.5 }
      ]
    }
  },
  "unavailable": { "sec_1033": "no_prices" }
}
```

- **Join.** `series[row.priceKey]`. Treat the key as opaque. It is
  `"sec_<n>"` for a holding linked to a row of the `securities` table, so one
  security held in several accounts (or through two connections) has one key
  and one series, and `"mf_<ISIN>"` for a mutual fund that has no security
  (funds from an India CAS statement).
- **Points** are the stored end-of-day closes (`security_prices`), oldest
  first, in the security's trading currency (`currency`), unadjusted. Only
  trading days have a point. The window ends today (UTC); the newest point is
  the last close the nightly job stored, usually the previous trading day.
- **Fund points** (`mf_` keys) are the fund's NAV per unit on each NAV date,
  in the holding's currency, from `mf_nav_history`. Two writers, both in the
  nightly fund price job (`casJob: nav`):
  - the daily AMFI NAV file adds one row per held fund per NAV date, from the
    first run after migration 026;
  - the **history backfill** (`src/agent/cas/navBackfill.ts`, migration 029)
    fills the year before that from AMFI's public per-date NAV history
    download: every weekday of the last 90 days and one day a week before
    that. It only adds missing rows (`ON CONFLICT DO NOTHING`), never changes a
    stored NAV, continues where it stopped, and picks up a fund bought later
    on the next nightly run with no manual step. `{ "casJob": "navBackfill" }`
    runs it alone. Until migration 029 is applied it skips itself.
  A fund younger than a year starts at its first NAV.
- **`priceKey: null`** means nothing records a price history for the holding,
  so it has no line and no entry in either map. The `no_security` value of
  `unavailable` is reserved and is not sent today.
- **`unavailable[key] = "no_prices"`**: the holding has a key, but nothing was
  stored for it in the window (for a fund: the NAV job has not run since
  migration 026 and 029, or AMFI does not list its ISIN).
- One query for the whole response, whatever the number of holdings.
- **Short history.** A series starts at the first stored close inside the
  window, so a security listed or first priced three months ago has three
  months of points in a one-year request, never padding. `date` on the first
  point says where it starts. Stock history is kept for about 24 months.

**Which holdings cannot have a line**, and why:

| Holding | `priceKey` | Why |
| --- | --- | --- |
| Mutual funds from an India CAS statement (`MF:<code>`) | `mf_<ISIN>`; `null` without an ISIN | They have a line after the first nightly run with migrations 026 and 029 applied: the backfill gives them up to a year (see "Fund points"); `no_prices` until then. |
| Bonds from a CAS statement (`BOND:<isin>`) | `null` | Valued from the statement; no exchange price is fetched. |
| Cash positions Plaid reports as a holding (`CUR:<currency>`) | `null` | Always 1 per unit. |
| A holding in a currency other than USD, CAD or INR | `null` | No market is mapped for it. |
| Any new holding, until the next nightly market-data run | `null` | The nightly job is what links a holding to its security. A CAS share whose ISIN is already known is linked at import. |
| US options, and US symbols longer than 6 characters that contain a digit | set, `no_prices` | The security exists but is marked unsupported; no price is fetched. |
| A security the price sources do not know (delisted, a typo in a hand-typed symbol) or whose first price has not been fetched yet | set, `no_prices` | Nothing stored. |

Shares and ETFs on US, Canadian and Indian (NSE and BSE) exchanges have daily
closes, whatever brought the holding in: Plaid, Kite, Questrade, a CAS
statement or hand entry. So a share imported from a CAS statement does get a
line once it is linked; funds and bonds from the same statement do not.

### `displaySymbol`, `symbolIsSynthetic`, `name`

Some symbols are internal codes that this backend makes itself, not tickers.
`symbolIsSynthetic` is true for exactly two shapes, decided from the text of
the symbol (no list of funds or securities):

| Shape | Made by | Example |
| --- | --- | --- |
| `<SCHEME>:<code>`: letters and digits, a colon, a code | the CAS import (`MF:<AMFI code or ISIN>`, `BOND:<ISIN>`, `src/agent/cas/apply.ts` `holdingSymbol`) and Plaid cash (`CUR:<currency>`). No exchange ticker contains a colon. | `MF:100001` |
| a bare ISIN (2 letters, 9 letters or digits, 1 digit) | the CAS import, for a share whose ticker it does not know | `INE000X01011` |

`displaySymbol` is never empty:

1. a real ticker: the symbol unchanged (`NORTHB`, `EXAMPLECO.NS`);
2. a synthetic symbol with a name: the name up to its first `" - "` part, cut
   at a word to at most 28 characters with `…`
   (`Example Flexi Cap Fund - Direct Growth` gives `Example Flexi Cap Fund`);
3. a synthetic symbol with no name: the code without its prefix (`100001`).

`symbol` itself is unchanged and is still the id to use in
`/portfolio/{symbol}`.

`name` is the first of: the exchange's name for an Indian share, the name the
source gave (`company_name`), and for funds the scheme name from AMFI's scheme
list (by ISIN, then by the AMFI code in the symbol) or from the user's own
folio. `null` only when no table holds a name. `companyName` now carries the
same value.

### `accountType`

The kind of account the holding sits in: a lower snake case key, or `null`
when nothing stored says. The web app turns the key into words and words
`null` itself ("Other accounts").

| Holding | `accountType` |
| --- | --- |
| Plaid | the Plaid account's type, snake-cased: `tfsa`, `rrsp`, `fhsa`, `brokerage`, `ira`, `401k`, ... (whatever the institution reports) |
| India CAS statement, held in a demat account | `demat` |
| India CAS statement, held in a mutual fund folio | `mutual_fund_folio` |
| Kite | `demat` |
| Questrade | the account type Questrade reports, snake-cased: `tfsa`, `rrsp`, `margin`, `cash`, ... |
| One row that adds up units held in accounts of different types (CAS and Questrade merge a security across accounts) | `mixed` |
| Typed in by hand (`POST /portfolio`) | `manual` |
| Anything else | `null` |

`manual` now means only "the user typed this holding in". Before, every
holding without a Plaid account (statement imports, Kite, Questrade) was
reported as account type `"Manual"`, because the type was read from the Plaid
account alone. The type is now stored on the holding by whatever writes it
(`holdings.account_type`, migration 023) and the set is open: a new source
stores its own key and needs no change here.

The same key is the `type` of `byAccountType` in
`GET /analytics?action=allocation` (it was a display string; it is now the key
or `null`, and `"Manual"` is gone). The chat tools and charts use the key with
spaces and "Other accounts" for unknown.

### Unknown cost: `costKnown`

A statement of holdings does not always carry what was paid. Shares and bonds
in an India CAS statement never do; a fund lot sometimes does not; Plaid and
broker APIs can leave it out. That is an unknown cost, not a gain of zero.

When the cost is unknown: `costKnown` is `false` and `averagePurchasePrice`,
`totalInvested`, `pnl` and `pnlPercent` are `null`. `currentValue`,
`currentPrice` and the day change are unaffected. When it is known, a `pnl` of
`0` is a real zero.

Totals leave unknown-cost holdings out of both sides of every ratio, and say
how much they left out:

| Where | Field | Meaning |
| --- | --- | --- |
| `GET /analytics?action=summary`, and `summary` of `action=performance` | `totalInvested`, `totalPnl`, `returnPercentage` | over holdings with a known cost only |
| same | `totalValue` | every holding |
| same | `costKnownValue` | value of the holdings with a known cost (what the gain is a gain on) |
| same | `costUnknownCount` | positions with no known cost |
| `byCurrency[]` of `action=performance` | `invested`, `pnl`, `returnPercentage`, plus `costKnownValue`, `costUnknownCount` | the same, per currency |
| `topHoldings[]` of `action=allocation` | `pnl`, `pnlPercentage` are `null` and `costKnown` is `false` | per holding |
| `summary` of `GET /portfolio?summary=true` | `costUnknownCount`; each currency group has `costKnownValue` and `costUnknownCount`, and its `totalInvested`, `unrealizedGainLoss` and `gainLossPercentage` cover known cost only | |
| chat tools | `get_holdings` returns `costBasis`, `unrealizedGain` and `unrealizedGainPct` as `null` with the footnote `cost basis unavailable` | |

How it is stored: `holdings.average_price = 0` with `total_invested` and `pnl`
`NULL` (the column is `NOT NULL`; Plaid holdings already used this). It is set
by the writer, from what the source said. It is never worked out when reading
by comparing the cost with the price: a holding bought at today's price has a
real gain of zero.

### Holdings counts

A page that says "N holdings" and a list or map next to it must add up. The
definitions, used by every endpoint:

| Field | Counts |
| --- | --- |
| `positionsCount` | rows of `GET /portfolio`: one per security per account (a Plaid holding per account; other sources per symbol and source). Shares greater than zero only: closed positions are never listed or counted. |
| `holdingsCount` | the same number as `positionsCount` (the existing name, kept) |
| `securitiesCount` | distinct securities among those rows: distinct `securityKey`. A security held in two accounts, or through two connections, counts once. |

`GET /analytics?action=summary` and the `summary` of `action=performance`
send all three; `GET /portfolio?summary=true` sends `positionsCount`,
`securitiesCount` and `totalHoldings` (= `positionsCount`). Analytics totals
are computed over exactly the rows `GET /portfolio` returns.

`securityKey` is on every row so the web app can merge the same way the count
does: `"sec_<n>"` when the holding is linked to a security, else
`"isin_<ISIN>"`, else `"sym_<SYMBOL>"`. A view that merges rows by
`securityKey` has `securitiesCount` items; a view with one item per row has
`positionsCount`. The numbers differed on the Overview page because the map
merged rows by symbol while the heading used the row count.

Known limit: a security that is linked on one row and not yet on another (a
new holding before the nightly run) counts twice until it is linked.

### `GET /public/institutions`

The logos for the marketing page's "Connects to" row.

```
GET /public/institutions
```

**No auth.** This is a deliberate, flagged exception to the Clerk authorizer
rule (like the widget and capture routes), because the signed-out landing
page calls it. It reads no user data and no input from the request.

```ts
type PublicInstitutionsResponse = { institutions: { name: string; logoUrl: string }[] };
```

```json
{
  "institutions": [
    { "name": "Example Bank", "logoUrl": "https://logos.example.test/example-bank.png" },
    { "name": "Example Brokerage", "logoUrl": "https://logos.example.test/example-brokerage.png" }
  ]
}
```

- Rows of the `institutions` table that are `enabled` and have an `https`
  logo URL, in the "Add connection" order (`sort_order`, then name), one per
  name, **at most 24**. The list may be empty (before the logos job has run).
- Nothing else is exposed: no ids, groups, aliases, sender addresses or
  counts.
- `Cache-Control: public, max-age=86400, stale-while-revalidate=604800` on
  200; errors are `no-store`. CORS allows any origin, as the other routes do.
- Load: the list is cached in the Lambda container for five minutes (shared
  with `GET /connections/catalog`), so any number of requests costs at most
  one small query per container per five minutes. There is no per-route
  throttle in `serverless.yml`; the account-level API Gateway limit applies.
- `405` for other methods; `500` with the fixed message on failure.

### `GET /spending/monthly`

Spending per month and category, with the monthly average. The Spending page
uses it when a category is opened: twelve monthly bars, the average line and
"usual month" next to this month's total. Same counting rules as
`GET /spending/period` (purchases minus refunds, duplicates left out, other
currencies converted at each day's rate). Same Lambda as `/spending/period`, routed by path.

Query:

| Name | Value | Default |
| --- | --- | --- |
| `months` | whole number, 2 to 24. The newest month is the current one | `12` |
| `tz` | IANA time zone | `America/Toronto` |

```ts
type SpendingMonthly = {
  currency: string;
  generatedAt: string;
  timezone: string;
  /** 'YYYY-MM', oldest first. The last entry is the current, unfinished month. */
  months: string[];
  /** How many months the averages cover. */
  averagedMonths: number;
  /** All spend per month, same order as `months`. */
  totals: number[];
  monthlyAverage: number | null;
  /** Income per month, same order as `months`. */
  income: number[];
  /** Largest average first. Only categories with a row in the range. */
  categories: {
    category: string;
    totals: number[];   // same order as `months`, zeros included
    counts: number[];
    monthlyAverage: number | null;
  }[];
  customCategories: { key: string; label: string }[];
};
```

`monthlyAverage` is the mean over finished months the user's history fully
reaches: the current month is left out, and so is every month that starts
before the user's first spending row. `averagedMonths` says how many months
that is; when it is 0 every `monthlyAverage` is `null`.

There is no finer level than the category in the stored data, so "what is
inside a category" is its merchants: group the period's `transactions` by
`merchantKey` on the client.

Errors: 400 `INVALID_INPUT` (bad `months` or `tz`), 401, 500.

Example (`GET /spending/monthly?months=4`, on 2026-12-21, history from
2026-08-05):

```json
{
  "currency": "CAD",
  "generatedAt": "2026-12-21T17:00:00.000Z",
  "timezone": "America/Toronto",
  "months": ["2026-09", "2026-10", "2026-11", "2026-12"],
  "averagedMonths": 3,
  "totals": [14.99, 14.99, 67.99, 77.99],
  "monthlyAverage": 32.66,
  "income": [0, 0, 3000, 3000],
  "categories": [
    { "category": "groceries", "totals": [0, 0, 50, 60], "counts": [0, 0, 1, 2], "monthlyAverage": 16.67 },
    { "category": "subscriptions", "totals": [14.99, 14.99, 17.99, 17.99], "counts": [1, 1, 1, 1], "monthlyAverage": 15.99 }
  ],
  "customCategories": []
}
```

---

## `GET /spending/transactions`

Every transaction (duplicates left out), how it counts and why. Same Lambda as
`/spending/period`'s neighbours, scoped to the caller.

| Name | Value | Default |
| --- | --- | --- |
| `from`, `to` | `YYYY-MM-DD`, inclusive | every date |
| `q` | words that must all appear in the merchant, bank text, account or category; a number also finds amounts | |
| `type` | `all`, `spending` (with refunds), `income`, `transfer`, `investment`, `unsure` | `all` |
| `category` | category key; only rows that count as spending or a refund | |
| `merchant` | `merchantKey` from `/spending/period` or `/spending/recurring` | |
| `ids` | up to 100 transaction ids, comma separated | |
| `exclude` | account ids to leave out, comma separated (see below) | |
| `page`, `pageSize` | from 1; up to 5000 (an export) | `1`, `50` |

The answer is `TransactionList` in `src/agent/spending/transactions.ts`: `counts`
per type with every other filter applied, `totals`, `unconverted` (rows with no
exchange rate, not in `totals`), every account (left-out ones too) and the page of
`transactions`, each with `countsAs`, `reason`, `pairedWith` and, when it was
converted, `original`.

`view=attention` (with `exclude`) answers `{currency, total, items}`: the `unsure`
rows, one item per payee, largest first, at most 1,000. It also holds
`repeating`: payments that repeat (as in `GET /spending/recurring`) under a category that says nothing
(`other`, `people`), to ask once what they are for. Send the answer as a category for `transactionId`
with `applyTo: 'all'`; keeping the category it has is an answer too. An answer changes a total.

## `PUT /spending/transactions`

`{transactionId, treatAs: 'count' | 'leave_out' | 'refund' | 'investment', applyTo: 'one' | 'all'}`
→ `{appliedTo}`. `all` covers the payee, past and future; a line that names nobody
is saved as `one`. 404 when the row is not the caller's or a match settles it.

Many at once: `{ids, category?, treatAs?, applyTo}` (at most 10,000 ids; at least
one of the two changes) → `{changed, alsoChanged, skipped, undo}`. `one` changes
the rows themselves (`category_source = 'user'`, `user_treat_as`), which no
automatic run touches. `all` also saves the answer for their names. `skipped`
rows are settled by a match, not the caller's, or have no category because they
aren't spending. Sending `{undo}` back restores exactly what was there →
`{restored}`; it is scoped by user like everything else.

`PUT /spending/period` `{currency}` sets the currency totals are in, for this and
every other reader (`users.spending_currency`, migration 040). 400 unless one of
the user's accounts is in it. Without a pick, the daily `spendingRules` run
settles it once on the currency most accounts are in, so linking accounts abroad
later doesn't change it.

`GET /spending/period` also answers `insideCategory` (`{category, merchantKey,
merchant, total, count}`, from every row, not only the 2,000 in `transactions`)
and `previousMoneyIn` per currency in `otherCurrencies`. A comparison is only
fair when both sides of `otherCurrencies` are empty.

`GET /spending/transactions` takes `sort` (`date`, `amount`, `name`, `category`,
`account`) and `direction` (`asc`, `desc`). An amount without an exchange rate is
last either way.

## `GET /spending/review`

What the Overview tab shows beside `/spending/period`. Same Lambda.
`from`, `to` (required, at most 731 days), `compareFrom`, `compareTo` (the range
the page compares with) and `exclude`. The answer is `SpendingReview` in
`src/agent/spending/review.ts`:

- `invested`: moved from bank accounts into investments, less what came back.
  Counted by the same rows as `type=investment` in the transaction list.
- `largest`: the 40 largest single purchases. `incomeSources`: income per payer.
- `missingStatements`: days no statement covers, per account: `gap` (between two
  statements), `before_first`, `after_last`. Only accounts read from statements
  have the last two. `compareComplete` is false when the compared range has any.
- `investments`: value at both ends as the net worth chart has it, what was
  `bought` and `sold`, `income` (dividends and interest). `priceChange` is null
  unless every holding has prices and trades back to `from`; `unknownSources`
  names the ones that lack them, and their past values assume today's number of
  shares. Does not follow `exclude`: investment accounts are not on this page.

## `exclude` on the Spending page's endpoints

`/spending/period`, `/spending/monthly`, `/spending/recurring`,
`/spending/review` and `/spending/transactions` take `exclude=<accountId>,<accountId>` (at most 200;
unknown ids do nothing). It only changes that answer. Nothing is stored, and no
other page, the chat or the widget feed uses it. Matches and refunds are settled over all
accounts first, so a card payment to a left-out card does not become spending.
The primary currency does not follow it either.

## `GET /spending/recurring`: fewer false positives

A place somebody visits now and then was reported as a subscription when two
visits fell about a year apart. The detector now also checks that a series
looks like a charge somebody else schedules; the rules are in the
[`GET /spending/recurring`](#get-spendingrecurring) section. The response
shape did not change. Series that no longer qualify disappear from
`recurring`, `upcoming` and the flags built on them; ids of the remaining
series are unchanged.

---

## `GET /spending/period`

Spending for any date range, with the previous comparable period.

Query:

| Name | Value | Default |
| --- | --- | --- |
| `preset` | `this_month`, `last_month`, `last_30_days`, `last_90_days`, `year_to_date`, `custom` | `this_month`, or `custom` when `from`/`to` are given |
| `from`, `to` | `YYYY-MM-DD`, inclusive. Only with `custom` (both required, at most 731 days) | |
| `compare` | `previous` or `none` | `previous` |
| `tz` | IANA time zone | `America/Toronto` |

Previous period:

| Preset | Compared with |
| --- | --- |
| `this_month` | the same days of last month (1st to today's day number, clamped to that month's length) |
| `last_month` | the full month before it |
| `year_to_date` | 1 January to the same day last year |
| `last_30_days`, `last_90_days`, `custom` | the same number of days just before `from` |

```ts
type SpendingPeriod = {
  currency: string;
  generatedAt: string;
  timezone: string;
  preset: 'this_month' | 'last_month' | 'last_30_days' | 'last_90_days' | 'year_to_date' | 'custom';
  period: DateRange;
  /** null: compare=none. coverage = how much of the range the user's history
   *  reaches. 'none': there is no data that old, every previous* value is null. */
  previous: (DateRange & { coverage: 'full' | 'partial' | 'none' }) | null;
  totals: PeriodTotals;
  /** null: compare=none, or previous.coverage is 'none'. */
  previousTotals: PeriodTotals | null;
  /** One entry per day of `period`, zeros included. */
  daily: { date: string; total: number }[];
  /** One entry per day of `previous`. Compare by index with `daily`.
   *  null under the same conditions as previousTotals. */
  previousDaily: { date: string; total: number }[] | null;
  /** Largest first. Categories with spend in either period. */
  byCategory: { category: string; total: number; count: number; previousTotal: number | null }[];
  /** Largest first, at most 200. */
  byMerchant: {
    merchantKey: string;      // stable grouping key (normalized name)
    merchant: string;         // display name
    category: string;
    total: number;
    count: number;
    previousTotal: number | null;
  }[];
  /** Newest first, at most 2000. Totals always cover every row. */
  transactions: {
    id: string;
    date: string;
    merchant: string;
    merchantKey: string;
    amount: number;           // > 0 spend, < 0 refund
    category: string;
    cardId: string;
    cardLabel: string;
    pending: boolean;
    source: 'plaid' | 'gmail' | 'statement' | 'shortcut';
  }[];
  transactionsTruncated: boolean;
  moneyIn: { id: string; date: string; description: string; amount: number; accountLabel: string; source: 'plaid' | 'gmail' | 'statement' | 'shortcut' }[];
  otherCurrencies: { currency: string; spend: number; previousSpend: number | null; moneyIn: number }[];
  customCategories: { key: string; label: string }[];
};

type DateRange = { from: string; to: string; days: number }; // inclusive
type PeriodTotals = {
  spend: number;        // purchases minus refunds
  count: number;        // purchases and refunds counted
  refunds: number;      // refunds inside `spend`, as a positive number
  moneyIn: number;
  moneyInCount: number;
};
```

Errors: 400 `INVALID_INPUT` (unknown preset, `from`/`to` with a preset other
than `custom`, a date that is not a real date, `from` after `to`, a range over
731 days, bad `compare` or `tz`), 401, 500.

Example (`GET /spending/period?preset=this_month`, on 2026-12-21; `daily`,
`previousDaily` and `transactions` shortened):

```json
{
  "currency": "CAD",
  "generatedAt": "2026-12-21T17:00:00.000Z",
  "timezone": "America/Toronto",
  "preset": "this_month",
  "period": { "from": "2026-12-01", "to": "2026-12-21", "days": 21 },
  "previous": { "from": "2026-11-01", "to": "2026-11-21", "days": 21, "coverage": "full" },
  "totals": { "spend": 162.19, "count": 5, "refunds": 20, "moneyIn": 3000, "moneyInCount": 1 },
  "previousTotals": { "spend": 67.99, "count": 2, "refunds": 0, "moneyIn": 0, "moneyInCount": 0 },
  "daily": [{ "date": "2026-12-01", "total": 0 }, { "date": "2026-12-02", "total": 0 }],
  "previousDaily": [{ "date": "2026-11-01", "total": 0 }, { "date": "2026-11-02", "total": 0 }],
  "byCategory": [
    { "category": "dining", "total": 84.2, "count": 2, "previousTotal": 0 },
    { "category": "groceries", "total": 60, "count": 2, "previousTotal": 50 },
    { "category": "subscriptions", "total": 17.99, "count": 1, "previousTotal": 17.99 }
  ],
  "byMerchant": [
    { "merchantKey": "EXAMPLE CAFE", "merchant": "Example Cafe", "category": "dining", "total": 84.2, "count": 2, "previousTotal": 0 },
    { "merchantKey": "EXAMPLE GROCER", "merchant": "Example Grocer", "category": "groceries", "total": 60, "count": 2, "previousTotal": 50 },
    { "merchantKey": "EXAMPLE STREAM", "merchant": "Example Stream", "category": "subscriptions", "total": 17.99, "count": 1, "previousTotal": 17.99 }
  ],
  "transactions": [
    { "id": "bt_7c1e", "date": "2026-12-19", "merchant": "Example Cafe", "merchantKey": "EXAMPLE CAFE", "amount": 42.1, "category": "dining", "cardId": "ba_19af", "cardLabel": "Example Bank ••1111", "pending": false, "source": "plaid" }
  ],
  "transactionsTruncated": false,
  "moneyIn": [
    { "id": "bt_55d0", "date": "2026-12-15", "description": "Example Payroll", "amount": 3000, "accountLabel": "Example Bank ••1111", "source": "plaid" }
  ],
  "otherCurrencies": [],
  "customCategories": []
}
```

Notes:

- `previousTotal: 0` means "nothing spent there in the previous period";
  `null` means "there is no previous period to compare with".
- `previous.coverage: 'partial'` means the user's history starts inside the
  previous range: the comparison is real but covers fewer days. Show it as
  such rather than as a rise.
- Transaction ids are the stored row ids and are stable. `merchantKey` is
  stable for the same merchant text.
- **Merchant grouping.** `merchantKey` (in `byMerchant` and on every
  transaction) is a read-time grouping key, so one merchant the bank writes
  several ways is one `byMerchant` row. From the description it leaves out:
  a payment-processor prefix (`SQ *`, `TST*`, `PAYPAL *`), `http(s)://` and
  `www.`, a web ending and its path (`NAME.CA`, `NAME.COM/BILL`), store and
  branch numbers with the word that labels them (`STORE #1234`, `UNIT 7`,
  `#88`, `CA0009`), a trailing province, state or country code written in
  capitals (`... ON`, `... ON CA`), the city too when the bank sets the
  location apart in columns (`NAME    CITY    ON`), punctuation and repeated
  spaces. Rules look at the shape of the text; no merchant is named. Words
  stay: `NAME GROCER` and `NAME GARDEN CENTRE` are two merchants, and a city
  written inline with no province after it is kept, so two branches written
  `NAME TORONTO` and `NAME OTTAWA` stay apart.
  - `byMerchant[].merchant` is the most common cleaned form of the group
    (`NORTHWIND`, not `NORTHWIND STORE #1234`). `transactions[].merchant`
    is still the row's own description.
  - Filter the purchase list by `merchantKey` (both sides come from this
    response); do not build the key in the client.
  - Stored data is unchanged: category picks and keyword rules
    (`merchant_categories`, `PUT /spending/merchant-category`) stay keyed on
    the older per-description key and keep matching as before. A pick sent
    with a group's display name (`NORTHWIND`) covers its other spellings
    through the existing whole-word prefix match.
- A custom range in the future, or with no rows, answers 200 with zeros.

---

## `GET /spending/recurring`

Recurring charges found in the user's transactions, what is due in the next
14 days, insight flags, and a savings summary.

Query:

| Name | Value | Default |
| --- | --- | --- |
| `tz` | IANA time zone | `America/Toronto` |
| `include` | `all`: also return dismissed flags (`dismissed: true`), flags of muted kinds and lapsed series. Series marked "not a subscription" stay in `hidden` either way. | leave out to hide them |

How a series is found (no merchant is named in code): the same merchant
(grouped as in `GET /spending/period`, see "Merchant grouping"), in the same
currency, charged at a regular gap for a similar amount.

| Cadence | Gap between charges | Charges needed |
| --- | --- | --- |
| `weekly` | 5 to 9 days | 4 |
| `biweekly` | 12 to 16 days | 4 |
| `monthly` | 26 to 35 days | 3 |
| `quarterly` | 80 to 102 days | 3 |
| `yearly` | 350 to 380 days | 2 |

A rhythm in the dates is not enough: occasional visits to the same place fit
a cadence by chance, most easily a long one. So a series must also pass these
checks, which are arithmetic on the merchant's own charges (no merchant or
category is named):

A payment sent by hand doesn't keep a gap. At one price, 4 charges that each lie
within 9 days of the same day of the month are `monthly` too; with changing
amounts it takes 6 charges within 5 days. A name with one or two charges that
only makes a known one longer (a city, a branch) joins it when it carries that
series on.

| Check | Rule |
| --- | --- |
| Two charges only (a yearly series can be that short) | the same price (within 2%), and the second lands within 10 days of a year after the first |
| A bill whose amount moves (`amountType: "variable"`) | one charge more than the table above (4 monthly, 4 quarterly, 3 yearly); every gap within 4 days of 30 (monthly) or within 10 days of the cadence's length (quarterly, yearly), a skipped bill allowed; every amount between 0.4 and 2.5 times the median (0.2 and 5 times with 6 charges or more) |
| Quarterly or yearly series at a merchant that has other charges too | the merchant's other charges must be fewer than the charges in the series: a few same-priced visits among many irregular ones are visits |
| Weekly and biweekly | amounts must be the same price (unchanged) |

A subscription inside a shop (a monthly plan at a merchant with many one-off
purchases) is still found: weekly and monthly series need several same-priced
charges in a row. What is no longer reported until there is more evidence: a
yearly charge seen twice whose price changed between the two, and a variable
bill with only three charges.

Charges are read from the last 760 days (`since`). A merchant can have more
than one series (two plans at different prices).

```ts
type RecurringResponse = {
  currency: string;
  generatedAt: string;
  timezone: string;
  since: string;
  /** Highest yearly cost first. Each series names its own currency. */
  recurring: RecurringSeries[];
  /** Expected in the next 14 days (today included), soonest first. */
  upcoming: UpcomingCharge[];
  /** Newest fact first. */
  flags: InsightFlag[];
  savings: SavingsSummary;
  /** Series the user marked "not a subscription"; see below. Always present. */
  hidden: RecurringSeries[];
  /** Rule kinds the user muted. */
  muted: string[];
  customCategories: { key: string; label: string }[];
};

type Cadence = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly';

type RecurringSeries = {
  id: string;                    // 'rec_' + 16 hex, see "Id stability"
  merchantKey: string;
  merchant: string;
  category: string;
  currency: string;
  cadence: Cadence;
  /** fixed: the same price each time (a price change keeps it fixed).
   *  variable: a bill that moves (utilities). */
  amountType: 'fixed' | 'variable';
  typicalAmount: number;         // fixed: the current price; variable: the median
  monthlyEquivalent: number;
  yearlyCost: number;
  firstChargeDate: string;
  chargeCount: number;
  lastCharge: { id: string; date: string; amount: number };
  expectedNextDate: string;
  /** lapsed: the expected charge did not arrive. A lapsed series is only
   *  returned while it has a cancel plan (so the plan stays visible), or
   *  with include=all. */
  status: 'active' | 'lapsed';
  cardLabel: string;
  recentCharges: { id: string; date: string; amount: number; pending: boolean }[]; // newest first, at most 6
  /** null: the user has not marked it "plan to cancel". */
  plannedCancel: { plannedAt: string } | null;
};

type UpcomingCharge = {
  seriesId: string;
  merchant: string;
  category: string;
  cadence: Cadence;
  expectedDate: string;
  daysUntil: number;             // 0 = today
  amount: number;
  currency: string;
  plannedCancel: boolean;
};

type InsightFlag = {
  id: string;                    // stable, see "Id stability"
  kind: FlagKind;
  date: string;                  // the date the fact is about
  currency: string;
  seriesId: string | null;       // null: the flag is not about one series
  merchantKey: string | null;    // null: not about one merchant (fx_fee, category_high)
  merchant: string | null;
  category: string | null;
  facts: FlagFacts;              // discriminated by facts.kind (same as kind)
  dismissed: boolean;            // true only appears with include=all
};

type FlagKind =
  | 'price_increase' | 'bill_above_usual' | 'duplicate_charge' | 'renewal_due'
  | 'fx_fee' | 'category_high' | 'new_recurring' | 'charged_after_cancel_plan';

type FlagFacts =
  | { kind: 'price_increase'; oldAmount: number; newAmount: number; since: string; increase: number; increasePercent: number; yearlyImpact: number; cadence: Cadence }
  | { kind: 'bill_above_usual'; amount: number; usualAmount: number; date: string; percentAbove: number; cadence: Cadence }
  | { kind: 'duplicate_charge'; amount: number; dates: string[]; transactionIds: string[]; cardLabel: string }
  | { kind: 'renewal_due'; expectedDate: string; daysUntil: number; amount: number; cadence: Cadence }
  | { kind: 'fx_fee'; month: string /* YYYY-MM */; total: number; count: number; transactionIds: string[] }
  | { kind: 'category_high'; category: string; amount: number; averageAmount: number; percentAbove: number; windowDays: number; from: string; to: string }
  | { kind: 'new_recurring'; firstChargeDate: string; amount: number; cadence: Cadence; yearlyCost: number }
  | { kind: 'charged_after_cancel_plan'; plannedAt: string; lastChargeDate: string; lastChargeAmount: number; chargesSincePlan: number; totalSincePlan: number;
      /** null: the series is no longer detected as recurring. */
      yearlyCost: number | null };

type SavingsSummary = {
  currency: string;
  /** Yearly amount behind the counted flags, each series once:
   *  price_increase -> the yearly impact of the increase;
   *  renewal_due, new_recurring, charged_after_cancel_plan -> the yearly cost. */
  yearly: number;
  /** One-off amounts: extra copies of a duplicate, the part of a bill above
   *  usual, foreign exchange fees. */
  oneOff: number;
  /** Yearly cost of active series marked "plan to cancel". */
  plannedCancelYearly: number;
  flaggedSeries: number;
  otherCurrencies: { currency: string; yearly: number; oneOff: number; plannedCancelYearly: number }[];
};
```

The rules:

| Kind | Raised when |
| --- | --- |
| `price_increase` | A fixed-price series moved to a higher price and stayed there. `since` is the first charge at the new price. |
| `bill_above_usual` | The latest charge of a variable series is at least 25% above its usual amount. |
| `duplicate_charge` | The same merchant charged the same amount on the same card more than once within 3 days, in the last 35 days, and it is not a series (a weekly charge is not a duplicate). |
| `renewal_due` | A quarterly or yearly series is expected within 14 days. Weekly and monthly charges are in `upcoming` only. |
| `fx_fee` | The bank posted foreign-exchange fee lines in a month (rows the bank itself categorised as fees and worded as foreign currency or conversion fees). One flag per currency and month. |
| `category_high` | Spend in a category over the last 30 days is at least 1.4 times its average over the three 30-day windows before. Primary currency only. |
| `new_recurring` | A series that has only just reached the number of charges needed, in an account whose history is older than the series. |
| `charged_after_cancel_plan` | A series marked "plan to cancel" was charged again after the mark. |

Errors: 400 `INVALID_INPUT` (bad `tz`, `include` other than `all`), 401, 500.

Example (on 2026-12-21; `recentCharges` shortened):

```json
{
  "currency": "CAD",
  "generatedAt": "2026-12-21T17:00:00.000Z",
  "timezone": "America/Toronto",
  "since": "2024-11-21",
  "recurring": [
    {
      "id": "rec_2245e279655f8827",
      "merchantKey": "EXAMPLE STREAM",
      "merchant": "Example Stream",
      "category": "subscriptions",
      "currency": "CAD",
      "cadence": "monthly",
      "amountType": "fixed",
      "typicalAmount": 17.99,
      "monthlyEquivalent": 17.99,
      "yearlyCost": 215.88,
      "firstChargeDate": "2026-08-05",
      "chargeCount": 5,
      "lastCharge": { "id": "bt_5a01", "date": "2026-12-05", "amount": 17.99 },
      "expectedNextDate": "2027-01-05",
      "status": "active",
      "cardLabel": "Example Bank ••1111",
      "recentCharges": [
        { "id": "bt_5a01", "date": "2026-12-05", "amount": 17.99, "pending": false },
        { "id": "bt_4f77", "date": "2026-11-05", "amount": 17.99, "pending": false },
        { "id": "bt_3c20", "date": "2026-10-05", "amount": 14.99, "pending": false }
      ],
      "plannedCancel": null
    },
    {
      "id": "rec_83807eb81ee7029d",
      "merchantKey": "EXAMPLE CLOUD STORAGE",
      "merchant": "Example Cloud Storage",
      "category": "subscriptions",
      "currency": "CAD",
      "cadence": "yearly",
      "amountType": "fixed",
      "typicalAmount": 99,
      "monthlyEquivalent": 8.25,
      "yearlyCost": 99,
      "firstChargeDate": "2024-12-28",
      "chargeCount": 2,
      "lastCharge": { "id": "bt_1b9e", "date": "2025-12-28", "amount": 99 },
      "expectedNextDate": "2026-12-28",
      "status": "active",
      "cardLabel": "Example Bank ••1111",
      "recentCharges": [
        { "id": "bt_1b9e", "date": "2025-12-28", "amount": 99, "pending": false },
        { "id": "bt_0a44", "date": "2024-12-28", "amount": 99, "pending": false }
      ],
      "plannedCancel": null
    }
  ],
  "upcoming": [
    { "seriesId": "rec_83807eb81ee7029d", "merchant": "Example Cloud Storage", "category": "subscriptions", "cadence": "yearly", "expectedDate": "2026-12-28", "daysUntil": 7, "amount": 99, "currency": "CAD", "plannedCancel": false }
  ],
  "flags": [
    {
      "id": "renewal_due:rec_83807eb81ee7029d:2026-12-28",
      "kind": "renewal_due",
      "date": "2026-12-28",
      "currency": "CAD",
      "seriesId": "rec_83807eb81ee7029d",
      "merchantKey": "EXAMPLE CLOUD STORAGE",
      "merchant": "Example Cloud Storage",
      "category": "subscriptions",
      "facts": { "kind": "renewal_due", "expectedDate": "2026-12-28", "daysUntil": 7, "amount": 99, "cadence": "yearly" },
      "dismissed": false
    },
    {
      "id": "duplicate_charge:b57417aa3429:2026-12-18:4210",
      "kind": "duplicate_charge",
      "date": "2026-12-19",
      "currency": "CAD",
      "seriesId": null,
      "merchantKey": "EXAMPLE CAFE",
      "merchant": "Example Cafe",
      "category": "dining",
      "facts": { "kind": "duplicate_charge", "amount": 42.1, "dates": ["2026-12-18", "2026-12-19"], "transactionIds": ["bt_7c1d", "bt_7c1e"], "cardLabel": "Example Bank ••1111" },
      "dismissed": false
    },
    {
      "id": "price_increase:rec_2245e279655f8827:2026-11-05",
      "kind": "price_increase",
      "date": "2026-11-05",
      "currency": "CAD",
      "seriesId": "rec_2245e279655f8827",
      "merchantKey": "EXAMPLE STREAM",
      "merchant": "Example Stream",
      "category": "subscriptions",
      "facts": { "kind": "price_increase", "oldAmount": 14.99, "newAmount": 17.99, "since": "2026-11-05", "increase": 3, "increasePercent": 20.01, "yearlyImpact": 36, "cadence": "monthly" },
      "dismissed": false
    }
  ],
  "savings": { "currency": "CAD", "yearly": 135, "oneOff": 42.1, "plannedCancelYearly": 0, "flaggedSeries": 2, "otherCurrencies": [] },
  "hidden": [],
  "muted": [],
  "customCategories": []
}
```

### Not a subscription

The app marks a series the user says is not a subscription by storing
`not_subscription:<series id>` with `POST /insights/preferences`
(`action: "dismiss"`), and removes the mark with `action: "restore"`. This
endpoint honours the mark at the source:

- the series is left out of `recurring` and `upcoming`;
- every flag about it (`seriesId` equal to its id) is left out of `flags`,
  with or without `include=all`;
- it adds nothing to `savings` (`yearly`, `oneOff`, `plannedCancelYearly`,
  `flaggedSeries`);
- it is listed in `hidden`, in the same shape as `recurring`, so the app can
  show "Show again". `hidden` follows the same rule as `recurring` for lapsed
  series (only with a cancel plan, or with `include=all`).

Flags that are not about a series (`duplicate_charge`, `fx_fee`,
`category_high`) are not affected. A mark for a series that is no longer
detected does nothing. An older client that filters the marked series out of
`recurring` itself keeps working: there is nothing left to filter.

### Id stability

- **Series** `rec_<16 hex>` is a hash of a merchant key, currency, cadence
  and an ordinal (0, unless the merchant has several series on the same
  cadence; those are numbered by first charge date). It does not change when
  new charges arrive or the price changes. It does change if the cadence
  changes (monthly to yearly is a different series) or if the bank changes how
  it writes the merchant name enough to alter the key.
  - The key in the hash is **not** the `merchantKey` of the response. It is
    the older per-description key (letters of the description, store numbers
    dropped, web endings kept as words) that most of the series' charges
    carry. So widening the merchant grouping changed no id of a series whose
    description never varies, and ids stored before it (dismissals,
    `not_subscription` marks, cancel plans) still name the same series.
  - When one series now holds charges written several ways, its id comes from
    the most common spelling, and the ids the other spellings would have are
    still honoured for stored `not_subscription` marks and cancel plans. The
    id can move if another spelling becomes the most common one. Two series
    of one merchant that used to be detected apart (one per spelling) and are
    now one series keep one of the two ids; a dismissed flag stored under the
    other id shows once more.
- **Flags** `<kind>:<series id or scope>:<date or month of the fact>`. The
  same fact has the same id on every call, so a dismissal sticks. A new fact
  gets a new id and shows again:
  - `price_increase:<series>:<since>`: a later, second increase is a new flag.
  - `bill_above_usual:<series>:<charge date>`
  - `renewal_due:<series>:<expected date>`: next year's renewal is a new flag.
  - `new_recurring:<series>:<first charge date>`
  - `charged_after_cancel_plan:<series>:<last charge date>`: each further charge is a new flag.
  - `duplicate_charge:<12 hex of merchant and currency>:<first date>:<amount in cents>`
  - `fx_fee:<currency>:<YYYY-MM>`
  - `category_high:<category key>:<YYYY-MM of today>`
- Ids only use letters, digits and `_ - . :` and are at most 160 characters,
  which is what `POST /insights/preferences` accepts.
- Dismissed flags and flags of muted kinds are left out of `flags` and of
  `savings` unless `include=all` (then they are listed, with `dismissed: true`
  where it applies, and still left out of `savings`).

---

## `POST /spending/recurring/cancel-plan`

Mark or unmark a series as "plan to cancel". Nothing is cancelled anywhere:
it is a note for the user, and the source of the `charged_after_cancel_plan`
flag.

Body:

```ts
type CancelPlanRequest = { seriesId: string /* rec_ + 16 hex */; planned: boolean };
type CancelPlanResponse = { seriesId: string; plannedCancel: { plannedAt: string } | null };
```

Optional query `tz` as above.

- `planned: true` stores the plan. Marking twice keeps the first `plannedAt`.
- `planned: false` removes it (also fine when there was none).

Errors: 400 `INVALID_INPUT` (bad body or id format), 401, 404 `NOT_FOUND`
(`planned: true` for a series that is not among the user's current series),
500.

Example:

```json
{ "seriesId": "rec_2245e279655f8827", "planned": true }
```

```json
{ "seriesId": "rec_2245e279655f8827", "plannedCancel": { "plannedAt": "2026-12-21T17:00:00.000Z" } }
```

---

## Insight preferences

Fixed contract (the web app is built against this shape).

### `GET /insights/preferences`

```ts
type InsightPreferences = { dismissed: string[]; muted: string[] };
```

`dismissed` holds insight (flag) ids, `muted` holds rule kinds. Oldest first.

### `POST /insights/preferences`

```ts
type InsightPreferenceRequest = {
  action: 'dismiss' | 'mute' | 'unmute' | 'restore';
  key: string;
};
// Response: InsightPreferences (the full, updated lists)
```

| Action | `key` is | Effect |
| --- | --- | --- |
| `dismiss` | an insight id | adds it to `dismissed` |
| `restore` | an insight id | removes it from `dismissed` |
| `mute` | a rule kind | adds it to `muted` |
| `unmute` | a rule kind | removes it from `muted` |

Validation of `key`:

- insight id (`dismiss`, `restore`): 1 to 160 characters; letters, digits and
  `_ - . :`; must start with a letter or digit.
- rule kind (`mute`, `unmute`): 1 to 64 characters; lower-case letters, digits
  and `_`; must start with a letter (`price_increase`).

Any id or kind of the right form is accepted, not only today's, so insight
rules added later (and insights computed in the web app) need no change here.

`dismissed` also holds `not_subscription:<series id>` keys (same id rules):
`GET /spending/recurring` reads them and hides that series, see
"Not a subscription" there.

Every action is idempotent. At most 1000 dismissed ids and 100 muted kinds are
kept per user; the oldest drop off.

Errors: 400 `INVALID_INPUT` (bad JSON, unknown action, bad key), 401, 500.

Example:

```json
{ "action": "dismiss", "key": "price_increase:rec_2245e279655f8827:2026-11-05" }
```

```json
{ "dismissed": ["price_increase:rec_2245e279655f8827:2026-11-05"], "muted": ["renewal_due"] }
```

---

## `POST /insights/smart` (AI-written insights)

"Worth a look" (Overview, Spending) and "What stands out" (Holdings). Three
steps, and the model only does the middle one:

1. **Code finds the facts.** The web app sends a fact pack: the rules that
   fired plus background (largest holdings, sector and currency split, month
   and category totals, largest merchants, recurring charges).
2. **A model picks, connects and suggests a next step.** It never writes a
   number. It writes a mark such as `{v3}` where a value goes.
3. **Code checks the result.** An insight is dropped when it names a mark that
   is not in the pack, uses a value of an item it did not list, has a digit of
   its own (digits inside a name from the pack, such as "3M", are fine), a
   link or markup, or, on an investments page, words such as buy, sell, trim
   or rebalance. Nothing is repaired. The web app prints each mark with its
   own formatters, so "hide amounts" masks AI insights too.

Code: `src/agent/insights/smart.ts` (pack, prompt, checks),
`src/agent/insights/smartService.ts` (when a model is called, storage, cost),
`src/agent/handlers/smartInsights.ts`. Table `ai_insight_runs` (migration 032).

Request:

```ts
{
  page: string;        // free label, ^[a-z][a-z0-9_-]{0,39}$ ("overview", "holdings", "spending")
  topic?: 'investments' | 'spending' | 'general';  // 'investments' adds the no-trade-advice rules
  currency: string;    // main currency, 3 letters
  savedOnly?: boolean; // true: never call a model, return what is stored and `refreshDue`
  items: {             // at most 80
    id: string;        // same rules as an insight id in /insights/preferences
    kind: string;      // same rules as a rule kind
    note: string;      // one line of plain words
    flagged: boolean;  // true: a rule fired. false: background
    volatile?: boolean; // true: the item exists or changes only because prices moved
    values: { label: string; type: 'money' | 'percent' | 'count' | 'number' | 'date' | 'text'; value: number | string; currency?: string; volatile?: boolean }[];  // at most 16
  }[];
}
```

Nothing in the endpoint knows a page, a rule kind, a category, a holding or a
bank. A new rule or a new page sends its items and gets insights back.

Response (always 200 for a valid pack):

```ts
{
  status: 'ready' | 'stale' | 'none';
  reason?: 'off' | 'budget' | 'few_facts' | 'model_failed' | 'not_set_up';
  generatedAt: string | null;
  refreshDue?: boolean;  // only with savedOnly: a normal call would write new insights now
  insights: {
    itemId: string;      // the item it is mainly about
    kind: string;        // that item's kind
    itemIds: string[];   // every item it draws on
    title: string;       // text with {vN} marks
    body: string;
    step: string | null; // suggested next step
    values: Record<string, { type: string; value: number | string; currency?: string }>;  // what each mark stands for
  }[];                   // at most 6
}
```

- `ready`: written for exactly these facts (now, or stored from before).
- `stale`: the facts changed, but a new run is not due (see below) or was not
  possible. The stored insights come back with the values they were written
  for; the web app shows the time they were written beside the AI mark.
- `none`: nothing to show; the page uses its rule insights. `not_set_up`
  means migration 032 is not applied.

The web app shows AI insights first (with a small "AI" mark), then the rule
insights they do not cover. An AI insight takes the id and kind of the rule
it is about, so Dismiss and "Don't show this kind again" keep working.

**When a model is called.** The newest run of a user and page is kept for a
day (`AI_INSIGHTS_MAX_AGE_HOURS`, 24). Before the day is over a new run needs
all of:

- a real change: the facts that do not move with prices alone are different.
  The web app marks items and values that only move with market prices or
  exchange rates as `volatile: true`; `changeHash` leaves those out. So a
  purchase, an imported or undone statement, or a holding added, removed or
  resized counts, and a day of price moves does not;
- the last run is at least `AI_INSIGHTS_MIN_HOURS` (2) old, so several changes
  close together lead to one run;
- fewer than `AI_INSIGHTS_MAX_RUNS_PER_DAY` (3) runs for that page today (UTC).

After the day is over any change in the facts, prices included, is enough.
The same facts are never sent twice, the pack needs at least two items, and
the user must be inside the AI budget.

**Pages never wait for the model.** The web app first posts the pack with
`savedOnly: true`. That call never runs a model: it returns the stored
insights and `refreshDue: true` when a normal call would write new ones. Only
then does the page post again without the flag, in the background, and swap
the insights in when the answer arrives.

**Cost and budget:** each run stores its tokens and cost on
`ai_insight_runs.cost_usd`. `checkUsageCaps` (`src/agent/loop/caps.ts`) adds
those to the chat spend, so insights and Ask AI share the per-user daily and
monthly caps and the daily cap for everyone. Over the cap: no new run, the
page keeps what it has. The chat messages-per-minute guard does not apply.
The limits are `AI_CAP_CHAT_DAILY_USD`, `AI_CAP_CHAT_MONTHLY_USD` and
`AI_CAP_ALL_USERS_DAILY_USD` (`docs/AI_MODELS.md`).

**Model:** `INSIGHTS_MODEL_ID` when set, otherwise `CHAT_MODEL_ID`, so it
follows the chat model.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AI_INSIGHTS_MODE` | `on` | `off` turns AI insights off; pages keep their rule insights. |
| `AI_HIDDEN_SOURCES` | empty | Transaction sources no model may see (comma-separated, for example `gmail`). A user with rows from one gets `status: none`, `reason: sources_hidden` for every topic but `investments`. See `docs/GMAIL.md`. |
| `AI_INSIGHTS_MIN_HOURS` | `2` | Shortest time between two runs for one user and page. |
| `AI_INSIGHTS_MAX_AGE_HOURS` | `24` | How long a run is kept when nothing real changed. |
| `AI_INSIGHTS_MAX_RUNS_PER_DAY` | `3` | Most runs for one user and page in a UTC day. |
| `INSIGHTS_MODEL_ID` | empty | Model for insights. Empty: the chat model. |

Each run logs `smart insights run` with the item count, how many insights
were kept, why others were dropped, tokens and cost.

---

## `GET /account/export`

Everything the signed-in user owns, as one JSON document. Answered with
`Content-Type: application/json`, `Cache-Control: no-store` and
`Content-Disposition: attachment; filename="capitalpulse-export-YYYY-MM-DD.json"`
(the header is exposed to browsers through CORS).

```ts
type ExportRow = Record<string, unknown>; // one database row, column names as keys

type AccountExport = {
  format: 'capitalpulse.account-export';
  version: 1;
  generatedAt: string;
  profile: ExportRow;
  connections: {
    plaid: ExportRow[]; gmail: ExportRow[]; brokers: ExportRow[]; disconnected: ExportRow[];
    indiaAccounts: ExportRow[]; indiaIdentity: ExportRow[]; widgetLinks: ExportRow[]; captureLinks: ExportRow[];
  };
  accounts: { investment: ExportRow[]; bank: ExportRow[] };
  portfolios: ExportRow[];
  holdings: ExportRow[];
  watchlist: ExportRow[];
  transactions: { investment: ExportRow[]; mutualFund: ExportRow[]; spending: ExportRow[] };
  categories: { merchantOverrides: ExportRow[]; custom: ExportRow[]; keywordRules: ExportRow[] };
  memories: ExportRow[];
  chat: { conversations: ExportRow[]; messages: ExportRow[]; pendingActions: ExportRow[] };
  settings: { insightPreferences: ExportRow[]; recurringCancelPlans: ExportRow[]; statementMappings: ExportRow[]; emailReviewRules: ExportRow[]; emailParseTemplates: ExportRow[] };
  history: { portfolioSnapshots: ExportRow[]; holdingSnapshots: ExportRow[]; aiUsage: ExportRow[]; aiInsightRuns: ExportRow[] };
  imports: { statements: ExportRow[]; positions: ExportRow[]; mutualFundFolios: ExportRow[]; statementJobs: ExportRow[]; emailAlerts: ExportRow[]; captureEvents: ExportRow[] };
  /** Securities the rows above point at through `security_id`. */
  securities: ExportRow[];
  /** Tables added after this mapping was written, by table name. */
  other: Record<string, ExportRow[]>;
  /** Sections emptied because the document would be too large, e.g. ['history.holdingSnapshots']. */
  omitted: string[];
};
```

What is never in it:

- Any column whose name looks like a credential or holds one: token, secret,
  password, encrypted value, hash, fingerprint, verifier, sync cursor, API
  key. This covers Plaid access tokens, Google tokens, broker tokens, widget
  and capture token hashes, and the encrypted PAN and statement passwords.
- File bytes (uploaded statements) and search vectors.
- The raw text of a bank alert email (`raw_text`). The parsed transaction is
  exported.
- Short-lived OAuth state rows.
- Keyword rules that apply to everyone (`category_keyword_rules` rows with no
  user): they are not the user's data. Deleting an account leaves them too.

Custom spending categories are in `categories.custom` and the user's own
keyword rules in `categories.keywordRules`. Saved field mappings for bank
alert emails are in `settings.emailParseTemplates`, whole: a mapping holds the
sender, the subject pattern (numbers replaced by `#`) and, per field, the few
words that come before it and its position. It never holds an amount, date,
card number or the email's text, and has no credential.

The rule works on column names and types, not on a list of tables, so a table
or column added later is covered. A test seeds a row in every per-user table
with marked secrets and fails if any marked value or credential-like key
appears in the document.

Rows keep their database column names. Dates are `YYYY-MM-DD`, timestamps ISO
8601, amounts numbers. A section with nothing in it is `[]`, never missing.

Size: API Gateway answers are limited to 6 MB. Above 5 MB the bulky sections
are emptied in this order and named in `omitted`: `history.holdingSnapshots`,
`imports.emailAlerts`, `imports.captureEvents`, `imports.statementJobs`,
`imports.positions`, `chat.messages`.

Errors: 401; 404 `NOT_FOUND` (no account for this user, for example straight
after deletion); 413 `EXPORT_TOO_LARGE` (still over the limit after trimming);
500.

Example (shortened):

```json
{
  "format": "capitalpulse.account-export",
  "version": 1,
  "generatedAt": "2026-12-21T15:00:00.000Z",
  "profile": { "user_id": "user_2abcEXAMPLE", "first_name": "Sam", "last_name": "Example", "email": "sam@example.test", "created_at": "2026-03-01T14:02:11.120Z" },
  "connections": {
    "plaid": [{ "id": 12, "user_id": "user_2abcEXAMPLE", "plaid_item_id": "item-example-1", "institution_name": "Example Brokerage", "status": "active", "products": ["investments"] }],
    "gmail": [], "brokers": [], "disconnected": [], "indiaAccounts": [], "indiaIdentity": [], "widgetLinks": [], "captureLinks": []
  },
  "accounts": { "investment": [{ "id": 40, "account_name": "TFSA", "account_type": "tfsa", "mask": "4321", "currency": "CAD" }], "bank": [] },
  "portfolios": [{ "id": 7, "user_id": "user_2abcEXAMPLE", "name": "My Portfolio" }],
  "holdings": [{ "id": 310, "symbol": "ZEXM.TO", "shares": 10, "average_price": 9, "current_value": 120, "currency": "CAD", "security_id": 5521 }],
  "watchlist": [],
  "transactions": { "investment": [], "mutualFund": [], "spending": [{ "id": "bt_7c1e", "transaction_date": "2026-12-19", "merchant_name": "Example Cafe", "amount": 42.1, "category": "dining", "source": "plaid" }] },
  "categories": {
    "merchantOverrides": [],
    "custom": [{ "id": 3, "user_id": "user_2abcEXAMPLE", "key": "c_pets", "label": "Pets", "created_at": "2026-12-02T09:00:00.000Z" }],
    "keywordRules": [{ "id": 9, "user_id": "user_2abcEXAMPLE", "keyword": "EXAMPLE PET*", "category": "c_pets", "priority": 0, "created_at": "2026-12-02T09:05:00.000Z" }]
  },
  "memories": [{ "id": "0d1c…", "text": "Prefers amounts in CAD", "created_at": "2026-11-02T10:00:00.000Z" }],
  "chat": { "conversations": [], "messages": [], "pendingActions": [] },
  "settings": { "insightPreferences": [{ "kind": "muted", "key": "renewal_due", "created_at": "2026-12-01T09:00:00.000Z" }], "recurringCancelPlans": [], "statementMappings": [], "emailReviewRules": [],
    "emailParseTemplates": [{ "id": 4, "user_id": "user_2abcEXAMPLE", "sender": "alerts@bank.example.test", "subject_key": "you spent $# at a store", "template": { "amount": { "context": "purchase of", "nth": 0, "index": 0 }, "date": null, "card": null, "merchant": { "context": "at", "nth": 0, "index": 0 }, "direction": "debit", "accountType": "credit_card", "kind": "purchase" }, "created_at": "2026-12-03T09:00:00.000Z", "updated_at": "2026-12-03T09:00:00.000Z" }] },
  "history": { "portfolioSnapshots": [], "holdingSnapshots": [] },
  "imports": { "statements": [], "positions": [], "mutualFundFolios": [], "statementJobs": [], "emailAlerts": [], "captureEvents": [] },
  "securities": [{ "id": 5521, "market": "CA", "symbol": "ZEXM.TO", "exchange": null, "isin": null, "currency": "CAD", "name": "Example Fund" }],
  "other": {},
  "omitted": []
}
```

Notes:

- The exact keys inside a row follow the database and can gain columns over
  time. Treat rows as open records; the section layout is the contract.
- The export is built on request and stored nowhere.

---

## `POST /account/delete`

Deletes the signed-in user's account and all of their data. Not reversible.

Body:

```ts
type DeleteAccountRequest = {
  confirm: 'DELETE';             // exactly this string
  reason?: 'no_longer_needed' | 'missing_features' | 'too_complicated'
         | 'data_problems' | 'privacy_concerns' | 'switched_service' | 'other';
  comment?: string;              // at most 500 characters
};

type DeleteAccountResponse = {
  deleted: true;
  /** false: the data is gone but the sign-in could not be deleted. Repeat the request. */
  identityDeleted: boolean;
  /** What happened at the third parties (counts only). */
  sources: {
    plaid: { removed: number; failed: number };
    google: { revoked: number; failed: number };
  };
};
```

Order of work, and what a failure at each step means:

| Step | What | If it fails |
| --- | --- | --- |
| 1 | Check that the Clerk secret key is configured. | 503 `ACCOUNT_DELETE_UNAVAILABLE`. **Nothing was changed.** |
| 2 | End the links at the source: remove each Plaid item at Plaid, revoke each Google grant. Broker tokens (Kite, Questrade) have no revoke call; they are dropped with the rows in step 3. | Counted in `sources.*.failed`, logged (the Plaid item id, never a token), and the deletion goes on. Local data must not stay because a third party is down. |
| 3 | One database transaction: delete every row the user owns, in every table, and store the optional feedback anonymously. | 500 `INTERNAL`. The transaction rolled back, **no local data changed**, Clerk was not called. Safe to repeat. Links already ended in step 2 stay ended; the user's rows for them show as needing a reconnect. |
| 4 | Delete the Clerk user through the Clerk Backend API. Last, so the token used for this request stays valid until the data is gone. | 200 with `identityDeleted: false`. The data is already deleted. Repeat the same request: steps 2 and 3 find nothing and step 4 runs again. |

After step 4 Clerk sends `user.deleted` to the existing webhook. It finds no
rows and does nothing.

The request is idempotent: repeating it after success answers 200 again
(`sources` all zero; a Clerk "user not found" counts as deleted). Feedback is
stored only by the call that actually deleted the rows.

Feedback is anonymous: the table holds the reason code, the comment and the
calendar date. No user id, no email, no time of day. E-mail addresses and long
digit runs in the comment are replaced with `[email]` and `[number]` before it
is stored.

Errors:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | `confirm` is not exactly `DELETE`, unknown `reason`, `comment` not text or over 500 characters, bad JSON |
| 401 | `UNAUTHORIZED` | |
| 503 | `ACCOUNT_DELETE_UNAVAILABLE` | Clerk secret key not configured. Nothing was deleted. |
| 500 | `INTERNAL` | Step 3 failed. Nothing local was deleted. |

Example:

```json
{ "confirm": "DELETE", "reason": "missing_features", "comment": "I wanted budgets." }
```

```json
{ "deleted": true, "identityDeleted": true, "sources": { "plaid": { "removed": 2, "failed": 0 }, "google": { "revoked": 1, "failed": 0 } } }
```

Notes for the web app:

- On 200, sign the user out locally whatever `identityDeleted` says. When it
  is `false`, say that the data is deleted and the sign-in will be removed
  shortly, and retry the request once in the background if a token is still
  at hand.
- API Gateway caches an authorizer result for up to 5 minutes, so a token can
  still pass for a few minutes after deletion. There is nothing left for it to
  read; endpoints answer empty data or 404.
- `sources.*.failed > 0` needs no action from the user. The owner can remove a
  leftover Plaid item in the Plaid dashboard; its item id is in the `account`
  function's log.

### What "every row" means

Tables are discovered, not listed: every table with a `user_id` column is
cleaned (children before parents), and tables under those go through their
foreign keys. A table added by a later migration is covered with no code
change, even without a foreign key. The Clerk webhook (`user.deleted`) uses
the same code, so both paths delete the same things. Shared reference data
(securities, prices, FX rates) is not per user and stays.

---

## Migration

`src/database/migrations/021_insights_account.sql` (018 is on main; 019 and 020 are
taken by open pull requests 71 and 69). It only creates tables, is safe to run twice,
and changes no existing table:

| Table | Holds |
| --- | --- |
| `recurring_cancel_plans` | one row per user and series marked "plan to cancel" |
| `insight_preferences` | dismissed insight ids and muted rule kinds, per user |
| `account_deletion_feedback` | anonymous reason, comment and date |

It is listed in the apply-order table of `src/database/migrations/README.md`,
which CI uses.

`src/database/migrations/026_mf_nav_history.sql` (review fixes). One new
table, `mf_nav_history (isin, nav_date, nav)`: the NAV of each held mutual
fund on each day the AMFI NAV job ran. Market data, no user column. Safe to
run twice. **Apply it before deploying this code:** `GET /portfolio/sparklines`
reads the table and answers 500 until it exists (the NAV job itself keeps
pricing funds without it and logs that the history was not recorded). Size:
one row per held fund per business day, about 250 rows a fund a year.

`src/database/migrations/023_holding_account_type_cost.sql` (review fixes;
renumbered from 022, which pull request 75 uses for `holding_sector_choices`,
a different table; the two can be applied in either order). No new table.
Safe to run twice.

| Change | What it does |
| --- | --- |
| `holdings.account_type VARCHAR(40)` (new, nullable) | the kind of account, written by whatever creates the row |
| backfill of `account_type` | CAS rows from their statement account (`demat`, `mutual_fund_folio`), Kite rows `demat`, Questrade rows from the account type in their account name, hand-typed rows `manual` |
| backfill of unknown cost | CAS rows whose statement has no cost (every share and bond; a fund lot with no cost in `mf_folios` or the newest `cas_positions`) get `average_price = 0`, `total_invested` and `pnl` `NULL`. Found from the import's own tables, not by comparing cost with price. No re-import is needed. |
| backfill of zero-cost rows | any row with `average_price = 0` gets `total_invested` and `pnl` `NULL` (a broker sync with no cost had stored "invested 0") |

**Order: apply 023 before deploying this code.** `GET /portfolio` and
`GET /analytics` read `holdings.account_type` and answer 500 until the column
exists. The migration is safe under the old code. If a statement is imported
between the migration and the deploy, the old code writes that import's rows
the old way; run the migration once more after the deploy (it is idempotent),
or import any statement again.

## Parameters and environment

| Name | Where | Change |
| --- | --- | --- |
| `CLERK_SECRET_KEY` | SSM `/capitalpulse/dev/CLERK_SECRET_KEY` (SecureString) | Was optional. **Now needed for `POST /account/delete`**; without it that endpoint answers 503 and deletes nothing. Read at run time, not a Lambda variable. |
| `PLAID_SECRET`, `TOKEN_ENCRYPTION_KEY` | SSM, already there | Now also read by the `account` and `userSync` functions, to remove Plaid items. No change needed. |
| `PLAID_CLIENT_ID`, `PLAID_ENV` | deploy environment, already there | Now also passed to the `account` and `userSync` functions in `serverless.yml`. No change needed. |

No new environment variable and no new SSM parameter name. The Clerk secret
key needs permission to delete users, which the standard secret key has.

New Lambda functions: `spendingPeriod`, `spendingRecurring`,
`insightPreferences`, `account`. The stack stays under the CloudFormation
resource limit (350 of 500 after this change).

## Owner steps to deploy

0. Review fixes: apply migrations `023_holding_account_type_cost.sql` and
   `026_mf_nav_history.sql` **before**
   deploying (see [Migration](#migration)), then check `GET /portfolio`,
   `GET /portfolio/sparklines` and, signed out, `GET /public/institutions`.
   One new Lambda function (`publicInstitutions`) and one new route on
   `portfolioApi` (381 of 500 CloudFormation resources); no new environment
   variable or SSM parameter.
1. Apply migration `021_insights_account.sql` to the database (as the app's
   database user; no superuser needed). Fill in the date in
   `src/database/migrations/README.md`.
2. Check the Clerk secret key parameter exists (the value is not shown):

   ```bash
   aws ssm get-parameter --region us-east-1 --name /capitalpulse/dev/CLERK_SECRET_KEY --query Parameter.Name
   ```

   If it is missing, create it (Clerk Dashboard, API Keys, Secret key):

   ```bash
    aws ssm put-parameter --region us-east-1 --type SecureString --name /capitalpulse/dev/CLERK_SECRET_KEY --value '<value>'
   ```

3. Deploy the backend the usual way.
4. Check, signed in as a test user: `GET /spending/period`,
   `GET /spending/recurring`, `GET /insights/preferences` and
   `GET /account/export` answer 200. Try `POST /account/delete` only with a
   throwaway account.
5. In the Clerk dashboard, confirm the webhook still lists `user.deleted`
   (deleting a user from the dashboard must clean the data too).

Order matters only for step 1 before step 3: the new endpoints answer 500
until the tables exist. Existing endpoints do not depend on the migration.

## Left out on purpose

- **Overlapping services** ("two music subscriptions"). Telling that two
  merchants offer the same kind of service needs a list of services by name.
  The transaction category is too coarse (one "subscriptions" bucket holds
  music, video, storage and news), so a rule on it would be wrong more often
  than right. Not built.
- **Foreign-currency purchases.** A card transaction is stored in the
  account's currency only; the original currency is not kept. So "this was
  bought in USD" cannot be detected. The `fx_fee` flag only covers fee lines
  the bank posts as their own rows.
- **FX conversion in spending.** Other currencies are reported apart, as in
  the existing summary.

## `POST /chat`: optional `context`

The chat request takes one more optional field, sent by the web app's "Ask AI" drawer:

```json
{
  "message": "Why is this higher than usual?",
  "displayCurrency": "CAD",
  "context": {
    "page": "spending",
    "items": [
      { "label": "Tab", "value": "Activity" },
      { "label": "Period", "value": "This month" },
      { "label": "Category", "value": "Groceries" }
    ]
  }
}
```

- `page`: one of `overview`, `holdings`, `spending`, `connections`, `settings`, `other`.
- `items`: up to 8 pairs. `label` is cut to 24 characters and `value` to 80; new lines and markup characters are removed. Labels only: the app never sends amounts.
- A `context` that does not fit is dropped and the question is answered without it. It never causes a 400.
- The model is told where the question was asked from as a description, not as an instruction, and still looks every number up with its tools.
- It is stored with the user's message (a `pageContext` block in `messages.content`, no schema change) and returned as `context` on user messages by `GET /conversations/{id}`, so the app can show "Asked on ..." after a reload. It is not replayed to the model as history.
