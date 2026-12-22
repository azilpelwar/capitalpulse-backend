---
status: supported
feature: questrade
covers: [src/agent/brokers/questrade.ts, src/agent/handlers/questrade.ts]
---
# Connecting Questrade

Questrade is tried through Plaid first. If that fails, connect with a token from Questrade's own API.

## Steps

1. Sign in to Questrade on a computer and open its API Centre.
2. Turn on API access if it asks, then choose Register a personal app.
3. Choose Generate new token and copy it.
4. In CapitalPulse, open **Connections**, choose **Add connection**, pick Questrade, and paste it into **Questrade token** within a few minutes, before it expires.

Paste the token only on that screen, never in chat. The token gives read access to accounts and balances.

## What it brings

Stocks, ETFs and cash balances from all your Questrade accounts. The same symbol held in several accounts is added together. It then syncs once a day by itself, and **Sync now** on its line does it right away.

## Limits

- Options are skipped.
- If the line says **Reconnect needed**, Questrade ended the access. Generate a new token and connect again.
- Generating or using the same token somewhere else can end CapitalPulse's access, because each token works only once.
