# India investments from CAS statements

CapitalPulse reads India holdings from Consolidated Account Statements (CAS):
the PDFs CDSL, NSDL, CAMS and KFintech email to investors. Design and the
decisions behind it: https://claude.ai/artifact/7q9PxepADpqU4RgpWJWhCR

Off by default. Every `/cas/*` route returns 404 and the schedules do nothing
until `CAS_IMPORT_ENABLED=true`.

## How it works

1. **One PAN per CapitalPulse user.** The user saves their PAN (and optionally
   date of birth, and what they hold: mutual funds only, demat, or both). It is
   stored AES-256-GCM encrypted with the same key as Plaid and Gmail tokens
   (`TOKEN_ENCRYPTION_KEY`, `src/shared/token-crypto.js`); only the last 4
   characters are stored in clear for display. An HUF, a spouse or a parent is
   a separate CapitalPulse user, even when they share one inbox.
2. **Statements come from the user's Gmail** (the existing read-only Gmail
   connection, `docs/GMAIL.md`) or from an upload.
   - Depository CAS: `eCAS@cdslstatement.com` (seen in a real inbox, history
     back to 2022) and `NSDL-CAS@nsdl.co.in` (reported publicly, not yet seen).
     Sent monthly when there were transactions, otherwise half-yearly.
   - CAMS / KFintech CAS: `donotreply@camsonline.com`, `samfs@kfintech.com`,
     only when the subject has "Consolidated Account Statement".
   - More senders without a code change: `CAS_EXTRA_SENDERS="addr:depository,addr:rta"`.
3. **Passwords tried, in order:**
   - depository: PAN in capitals, then PAN + DDMMYYYY (if DOB saved);
   - CAMS / KFintech: the CAMS password saved in CapitalPulse (generated, or
     the user's own), then the PAN forms. Saving a new one retries
     CAMS / KFintech emails that did not open;
   - upload: the password typed with the upload, then all of the above.
4. **Someone else's statement** in the same inbox does not open with this
   user's PAN. It is recorded as `not_mine` (counted, never shown, never
   retried unless the PAN or password changes). If a statement does open, the
   parser also drops any account or folio whose first holder's PAN is not the
   user's (second guard).
5. **Parsing** runs in the `casParser` Lambda (Python 3.12, `casparser` 1.5.0,
   MIT, no network). No model reads any email or PDF. The PDF is held only in
   memory, or in `cas_imports.pdf` until an upload is processed, then cleared.
6. **Writing:**
   - each demat account (DP ID + client ID) is a row in `india_demat_accounts`;
     all statement-form mutual fund folios share one account `mf-folios`;
   - a statement older than the newest already imported for an account is kept
     as history (`cas_positions`) and does not change holdings;
   - folios keep their latest units in `mf_folios`, transactions in
     `mf_transactions` (deduplicated);
   - one folio counts once, however a statement writes it (`12345678/0`,
     `12345678 / 0`, `12345678`) and in whatever order statements arrive: the
     newest statement of a folio wins (`src/agent/cas/folios.ts`). Different
     folios add up. The daily sync re-checks stored folios;
   - a folio is dropped only with proof: a closing balance of 0, a later
     transaction that leaves 0 units, or a newer depository statement that does
     not list it and whose rows add up to the total printed on it
     (`src/agent/cas/totals.ts`, `cas_imports.total_check`, migration 034).
     Without proof it stays counted and is marked unconfirmed
     (`unconfirmedFunds` in `GET /cas/status`, `unconfirmed` on the holding).
     Every holding carries the date of its statement (`statementDate`);
   - holdings are rebuilt as `broker_source = 'cas'`, currency INR. A share or
     scheme in two accounts becomes one row (holdings allows one row per user,
     symbol and source); the notes say where it is held.
7. **Brokers are never inferred from account numbers.** A new demat account
   whose shares mostly (≥ 50% of ISINs) match the user's Kite holdings is
   `pending` with suggestion `kite`; the user confirms in Connections whether
   Kite already covers it (`coveredBy: 'kite'`, nothing written) or CAS should
   import it (`'cas'`). Other demat accounts import at once.
   The match is checked again on every `GET /cas/status`, so an account
   imported before Kite was connected is asked about too (`kiteQuestion` on
   the account, attention `kite_overlap`); nothing is changed until the user
   answers, and the answer is remembered (`suggested = 'kite'`). An account
   is left to Kite only when Kite holds at least one of its shares (409
   `KITE_DOES_NOT_HOLD` otherwise), because that takes its shares out of the
   totals. A broker name of legal-form words only ("PRIVATE LIMITED", the
   tail of a name that wrapped in the PDF) is treated as no name, and a later
   statement that prints the name in full replaces it.
8. **Prices:** shares use the nightly market-data job (`SYMBOL.NS` / `.BO`).
   Mutual funds (`MF:<amfi code>`) are priced daily from AMFI's NAV file
   (`casJob: nav`, 18:30 UTC Mon–Sat); bonds keep the statement price. The
   market-data job skips `MF:` and `BOND:` symbols, and the snapshot falls
   back to `holdings.current_price` for them. An import values a holding at
   the stored market close or NAV when that is newer than the statement. AMFI's
   files are read by column name; a layout without the needed columns fails
   the job.

## When statements do not arrive

The Connections card shows what to do. The cases it covers:

- No Gmail connected: upload a CAS PDF, or connect Gmail.
- No CDSL/NSDL email ever (email not registered with the depository, or the
  investor has no demat): use the CAMS helper. It opens the CAMS CAS page in a
  new tab and shows the email and a generated password to paste; the user
  presses Submit. No bot submits the form (CAMS's data access policy).
- Mutual funds only (no demat): CAMS helper or upload.
- Statements stopped (latest period older than ~200 days): same helper.
- A CAMS / KFintech statement that did not open: upload it with its password.

## API

| Route | What |
| --- | --- |
| `GET /cas/status` | identity summary (last 4 only), Gmail state, accounts (masked, with `kiteOverlap` / `kiteQuestion`), last 20 imports (with `senderDomain` and `superseded`), counts, `attention` codes. `wrong_password` is raised only for a statement that could hold something newer: an emailed CAMS / KFintech statement that did not open is `superseded` once a registrar statement ending on or after the day it arrived is imported |
| `PUT /cas/identity {pan, dob?, holds?}` | save; a different PAN deletes all earlier CAS data first |
| `DELETE /cas/identity` | delete identity, imports, accounts, folios, transactions, CAS holdings |
| `POST /cas/cams-password` | generate and store a CAMS form password (returned once); or `{password}` to store the user's own (validated against CAMS rules, never returned) |
| `PUT /cas/accounts/{id} {coveredBy: 'cas' \| 'kite'}` | confirm who covers a demat account |
| `POST /cas/upload {fileName, dataBase64, password?}` | 202; processed asynchronously (PDF ≤ 4 MB) |
| `POST /cas/sync` | 202; read new CAS emails now |
| `POST /cas/imports/{id}/dismiss` | `{dismissed:true}`; clears a statement that did not import (`wrong_password`, `failed`, `not_cas`) from the list. The row stays (`dismissed_at`, migration 030) so the same email is not fetched again |

Scheduled: `{casJob: 'sync'}` daily 01:30 UTC (all users with a PAN and an
active Gmail connection), `{casJob: 'nav'}` 18:30 UTC Mon–Sat. The `nav` job also fills a year of missing NAV
history for the funds held (only adds rows; `{casJob: 'navBackfill'}` runs that part alone; needs migration 029).

## Owner steps

1. Apply migration `015_india_cas.sql` (after 014_sector_mapping_complete.sql).
2. Build the parser artifact before deploying: `yarn build:cas` (runs
   `scripts/build-cas-parser.sh`, needs Python 3 and pip; it downloads
   manylinux wheels for Lambda). `yarn deploy:dev` now runs it.
3. Deploy the backend, then set `CAS_IMPORT_ENABLED=true` in `.env` and deploy
   again (or deploy once with it set). `TOKEN_ENCRYPTION_KEY` already exists.
4. Deploy the web app after the backend.

## Not done yet

- Weekly upstream watch on `casparser` (report only) once this ships.
- NSDL sender address is unverified.
- Gains / XIRR from `mf_transactions` are stored but not shown.
