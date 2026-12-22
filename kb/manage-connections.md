---
status: supported
covers: [src/agent/handlers/gmail.ts, src/functions/broker-integration/index.js]
---
# Managing, syncing and disconnecting connections

The **Connections** page has two sections: **Investments** and **Spending**. Each line is one link. Click a line to see its accounts and its sync and disconnect buttons.

## What the statuses mean

- Connected: working.
- **Needs attention**: open the line to see what to do.
- **Sign-in needed**: a Plaid link lost access. Disconnect it, then add it again.
- **Reconnect needed**: Zerodha, Questrade or Gmail access expired. Open the line and reconnect.
- **Disconnected**: you disconnected it. The line stays so you can see it was there and add it again.

## What updates by itself and what needs a button

- Prices, exchange rates and holding values: every weekday evening, automatically.
- Gmail alerts: checked about every ten minutes, automatically.
- Questrade: once a day, automatically.
- India CAS statements: found in Gmail once a day, automatically.
- iPhone capture: within seconds of the payment.
- Plaid holdings: only when you press **Sync holdings**.
- Plaid bank and card transactions: only when you press **Sync transactions**, or **Sync now** on Spending.
- Zerodha: only when you sync, and its sign-in expires every day.
- Statements: only when you import one.

## Disconnecting

Open the line and choose **Disconnect**. For Plaid, this removes the accounts and data that came from that link. For Gmail, you choose whether to also delete the transactions found in Gmail. Disconnecting only stops CapitalPulse; it does not change anything at your bank.
