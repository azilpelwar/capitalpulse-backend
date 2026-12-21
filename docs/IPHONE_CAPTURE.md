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

Users don't build anything. They add one shared Shortcut from an iCloud link,
paste their setup code when it asks, then point Wallet (and optionally
Messages) automations at it. Apple doesn't let anyone share automations, so
that last part stays on the user (about 6 taps each).

`kind:"auto"` is what the shared Shortcut sends for every trigger:

- `amount` filled -> an Apple Pay tap (same as `kind:"wallet"`).
- only `text` filled -> a bank text (same as `kind:"sms"`).
- neither -> a setup test (the user ran it by hand): `200 {status:"connected"}`,
  nothing stored, the token's "last used" updates so the app shows Connected.

Empty fields arrive as `""` from Shortcuts and are ignored.

The link reaches the app through `CAPTURE_SHORTCUT_URL` (only
`https://www.icloud.com/shortcuts/…` is passed on). Unset, the app shows
the build-it-yourself steps instead.

### Building it (owner, once)

Easiest on a Mac (Shortcuts app); import questions can't always be added on
iPhone.

1. New shortcut named **CapitalPulse**. In its settings, allow it to receive
   any input.
2. **Text** action containing `PASTE-SETUP-CODE`.
3. **Get Contents of URL**:
   - URL: `<API base>/spending/capture` (the prod API, same as the app's).
   - Method `POST`; header `X-Capture-Token` = the **Text** variable.
   - Request body **JSON**: `kind` = `auto`; `amount` = Shortcut Input ->
     Amount; `merchant` = Shortcut Input -> Merchant; `card` = Shortcut Input
     -> Card or Pass; `text` = Shortcut Input.
   - If the editor doesn't offer Amount / Merchant / Card or Pass on Shortcut
     Input, build those three fields inside a Wallet automation (where they
     show), copy the action, and paste it into the shortcut.
4. Shortcut details -> **Setup** -> add an import question on the Text
   action: "Paste your CapitalPulse setup code".
5. Share -> **Copy iCloud Link**. Set `CAPTURE_SHORTCUT_URL` to it and deploy.

### Checking it once (owner)

1. In the app, Settings -> iPhone, get a code and add the Shortcut from the link.
2. Run it by hand: the app should flip to Connected (status `connected`).
   On first run iOS asks to allow the connection: **Always Allow**.
3. Make the Wallet automation, choose the CapitalPulse shortcut, and tap to
   pay for something small. It should show on Spending with a Phone label.
   If nothing arrives, or a text shows under "Texts we couldn't read", the
   automation didn't hand the purchase details to the shortcut. Fallback:
   the app's "Build it by hand" steps (the automation posts the fields
   itself), and tell us what showed so the shared Shortcut can be fixed.

## Owner steps

1. Apply migration 011 (also needed for Gmail).
2. Build and share the Shortcut (above), set `CAPTURE_SHORTCUT_URL`.
3. Set `SPENDING_CAPTURE_ENABLED=true` and deploy.
4. In the web app: Settings -> iPhone, follow the steps shown there.
