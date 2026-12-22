---
status: supported
covers: [src/agent/institutions/catalog.ts, src/agent/handlers/institutions.ts]
---
# How to add a bank, card or broker

## Steps

1. Open **Connections** and choose **Add connection** at the top right.
2. Search for the name and pick it from the list.
3. Follow the screen that opens. Depending on the institution this is a Plaid sign-in, Zerodha's Kite sign-in, a statement upload, or Gmail alerts.
4. After it connects, the accounts appear in the **Investments** or **Spending** section of the page.

If it is not in the list, choose the "Not listed" option at the bottom and say whether it is a bank account or card, or an investment account. Plaid can then search its own, longer list.

## How CapitalPulse picks the method

- Institutions that Plaid lists are tried through Plaid first, because it needs the least work and brings full transaction or holding data.
- Zerodha uses Kite, its own sign-in.
- Indian banks are not on Plaid, so they use statement import, Gmail alerts, or bank text alerts on an iPhone.

You don't choose the method up front. The other options appear after Plaid fails or you close its window.

## If Plaid does not work

- Bank or card: import a statement, set up Gmail alerts, or capture Apple Pay taps with an iPhone. You can use more than one, and the same purchase is counted once.
- Questrade: use Questrade's own API token.
- Another broker: add the holdings by hand on **Holdings**.
