# iPhone capture: Apple Pay taps and bank text alerts

An Apple Shortcut posts each Apple Pay tap (Wallet "Transaction"
automation) or bank text alert (Messages automation) to CapitalPulse within
seconds. It fills the gap for cards Plaid can't link and lands before Gmail
or Plaid do.

## Pieces

| Piece | Where |
| --- | --- |
| Parse taps/texts, store, dedupe | `src/agent/spending/capture.ts` |
| `POST /spending/capture` (token, no Clerk) | `src/agent/handlers/spendingCapture.ts` |
| Phone tokens + review list (Clerk) | `src/agent/handlers/captureTokens.ts` |
| Tables `capture_tokens`, `capture_events` | migration `011_gmail_spending.sql` |

```
POST   /spending/capture                       X-Capture-Token: <token>
       {"kind":"wallet","amount":"$12.34","merchant":"…","card":"…","date":"2026-12-20","tz":"America/Toronto"}
       {"kind":"sms","text":"…","sender":"…","date":"2026-12-20"}
       {"kind":"auto","amount":"…","merchant":"…","card":"…","text":"…"}   (shared Shortcut; see below)
       -> 201 {status:"added", duplicate} | 200 {status:"repeat"|"unmatched"|"ignored"|"connected"}
POST   /spending/capture-tokens {label}        -> {id, token, label, createdAt}  (token shown once)
GET    /spending/capture-tokens                -> {tokens:[…], shortcutUrl}
DELETE /spending/capture-tokens/{id}           -> {revoked:true}
GET    /spending/capture/review                -> {items:[{id, kind, text, receivedAt}]}
POST   /spending/capture/review/{id}/dismiss   -> {dismissed:true}
```

An amount with no currency in it ("12.34") is taken to be in the user's main
currency: the one of most of their accounts.

## Flagged exception to the clerkAuthorizer rule

Like the home-screen widget, a Shortcut can't hold a Clerk session.
`POST /spending/capture` has no authorizer and checks a long-lived,
revocable `X-Capture-Token` (only its SHA-256 is stored). The token can only
add rows for its own user; it can't read anything. The route answers 404
unless `SPENDING_CAPTURE_ENABLED=true`.

## Rules

- Taps are purchases. Texts are read with simple rules (amount, merchant,
  last 4, credit words). No AI reads them.
- Sign-in codes and "do not share" texts are dropped, never stored.
- Texts the rules can't read go to the review list with their text (500
  characters max); dismissing clears the text.
- The same post within 10 minutes (a Shortcut retry) is ignored.
- Dedupe: iPhone rows are the lowest priority (plaid > statement > gmail >
  iPhone). A tap may match a posted row up to 20% (max $25) different when
  merchant names share a word (tips). Rows with a card last 4 are also
  superseded once Plaid or a statement covers that card (see docs/GMAIL.md).
- Nothing logs amounts, merchants or message text.

## The shared "CapitalPulse" Shortcut

Users don't build anything. They add one shared Shortcut from an iCloud link
and paste their setup code when it asks.

- **iOS 27 and later:** a shortcut carries its own automations, and they are
  shared with it. The Wallet trigger is built into CapitalPulse; it arrives
  switched off, and the user turns it on with one switch (and picks cards if
  asked).
- **iOS 26 and older:** automations can't be shared, so the user makes a
  Wallet automation that runs the CapitalPulse shortcut (about 6 taps). The
  app shows these steps under "No switch?".

`kind:"auto"` is what the shared Shortcut sends for every trigger:

- `amount` filled -> an Apple Pay tap (same as `kind:"wallet"`).
- only `text` filled -> a bank text (same as `kind:"sms"`).
- neither -> a setup test (the user ran it by hand): `200 {status:"connected"}`,
  nothing stored, the token's "last used" updates so the app shows Connected.

Empty fields arrive as `""` from Shortcuts and are ignored.

The link reaches the app through `CAPTURE_SHORTCUT_URL` (only
`https://www.icloud.com/shortcuts/…` is passed on). Unset, the app shows
the build-it-yourself steps instead.

### Building it (owner, once, on an iPhone with iOS 27)

Build it on the iPhone: the Wallet trigger lives there. Exact button names
may differ slightly; the pieces are what matter.

1. **Shortcuts** -> **+** -> name it **CapitalPulse**.
2. Add the automation at the top of the editor: **Add Automation** (or the
   trigger button) -> **Wallet**. Select all cards, all categories, **Run
   Immediately**, **Notify When Run** off.
3. Add a **Text** action containing `PASTE-SETUP-CODE`.
4. Add **Get Contents of URL**:
   - URL: `https://aqlg9ms5n1.execute-api.us-east-1.amazonaws.com/dev/spending/capture`
   - Tap the arrow to show more. Method **POST**.
   - Headers -> **Add new header**: key `X-Capture-Token`, value = tap the
     field, pick the **Text** variable from the bar above the keyboard.
   - Request Body **JSON**, add **Text** fields:
     `kind` = `auto`;
     `amount` = Shortcut Input, then tap it and choose **Amount**;
     `merchant` = Shortcut Input -> **Merchant**;
     `card` = Shortcut Input -> **Card or Pass**;
     `text` = Shortcut Input.
5. Import question: tap the shortcut name at the top -> **Details** (ⓘ) ->
   **Setup** -> **Add Import Question** -> pick the Text action. Question:
   `Paste your CapitalPulse setup code`. If the iPhone won't add it, open the
   same shortcut on the Mac (it syncs through iCloud) and add it there.
6. Make sure the Text action still says `PASTE-SETUP-CODE` (it is shared
   as-is), then **Share** -> **Copy iCloud Link**.
7. Set `CAPTURE_SHORTCUT_URL` to that link and deploy.

### Checking it once (owner)

1. In the app, Settings -> iPhone, get a code, tap **Add shortcut**, paste
   the code.
2. Open CapitalPulse in Shortcuts and turn its automation on. Note whether it
   asked for cards again (cards are per phone).
3. Run it by hand: the app should flip to Connected (status `connected`).
   On first run iOS asks to allow the connection: **Always Allow**.
4. Tap to pay for something small. It should show on Spending with a Phone
   label. If nothing arrives, check the automation is on and Run Immediately.

## Owner steps

1. Apply migration 011 (also needed for Gmail).
2. Build and share the Shortcut on an iOS 27 iPhone (above), set `CAPTURE_SHORTCUT_URL`.
3. Set `SPENDING_CAPTURE_ENABLED=true` and deploy.
4. In the web app: Settings -> iPhone, follow the steps shown there.
