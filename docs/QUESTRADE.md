# Questrade (personal API token)

Read-only holdings from Questrade's official API. Plaid can't link
Questrade for this account, and SnapTrade was rejected (cost for one broker).

## How it works

- The user creates a personal app token on questrade.com: **API Centre ->
  Personal app -> Generate new token** (needs API access turned on for the
  account) and pastes it into CapitalPulse.
- `login.questrade.com/oauth2/token?grant_type=refresh_token` returns a
  30-minute access token, a **new** refresh token and the `api_server`. Each
  refresh token works once, so the new one is stored (AES-256-GCM via
  `tokenCrypto`) inside a locked transaction before anything else.
- Questrade doesn't document how long an unused refresh token lives
  (community reports: about 7 days). A daily schedule syncs every connected
  user, which also rotates the token. A refused token sets
  `last_error_code = 'TOKEN_INVALID'` and the UI asks for a new token.
- `api_server` must match `https://apiNN.iq.questrade.com`; anything else is
  refused.
- Sync reads `v1/accounts`, each account's `positions`, and `v1/symbols` for
  currency and name. Positions are summed per symbol across accounts (TFSA +
  RRSP of the same ETF = one holding) and replace the user's
  `broker_source = 'questrade'` holdings in their default portfolio.
  Options are skipped. `.VN` becomes `.V`.
- No orders or account numbers are stored.

## Endpoints (Clerk)

```
POST   /questrade/connect {refreshToken}  -> {connected, holdings, accounts}
POST   /questrade/sync                    -> {holdings, accounts}
GET    /questrade/status                  -> {connected, needsReconnect, lastSyncAt, holdings}
DELETE /questrade/connection              -> {disconnected}  (forgets tokens, removes holdings)
```

## Owner steps

1. Apply migration 011 (adds `broker_connections.api_server`, `last_error_code`).
2. Set `QUESTRADE_ENABLED=true` and deploy. The daily `questrade` schedule
   (10:00 UTC) is on but does nothing until this flag is set.
3. Connections -> Add connection -> Questrade, paste the token.
