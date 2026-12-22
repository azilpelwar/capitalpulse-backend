---
status: supported
covers: [src/functions/broker-integration/index.js]
---
# Connecting Zerodha with Kite

## Steps

1. Open **Connections**, choose **Add connection**, and pick Zerodha.
2. Continue to Zerodha and sign in on its own page.
3. You return to CapitalPulse, and your holdings are imported.

## Why it asks me to reconnect every day

Zerodha ends every Kite sign-in early each morning, India time. This is Zerodha's rule and CapitalPulse can't extend it. Your holdings stay in CapitalPulse and keep getting new closing prices every weekday evening. You only need to reconnect to bring in new trades: open the Zerodha line on **Connections**, reconnect, and sync.

## Limits

- It imports stocks and ETFs from your demat holdings.
- Mutual funds bought through Zerodha's Coin don't come through Kite. Import them with the India CAS statement.
- It can't place orders.
