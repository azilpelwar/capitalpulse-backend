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
       -> 201 {status:"added", duplicate} | 200 {status:"repeat"|"unmatched"|"ignored"}
POST   /spending/capture-tokens {label}        -> {id, token, label, createdAt}  (token shown once)
GET    /spending/capture-tokens                -> {tokens:[…]}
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

## Owner steps

1. Apply migration 011 (also needed for Gmail).
2. Set `SPENDING_CAPTURE_ENABLED=true` and deploy.
3. In the web app: Settings / Connections -> iPhone, create a phone token and
   follow the Shortcut steps shown there.
