---
status: partial
covers: [src/functions/plaid-integration/investment-transactions.js]
---
# Net worth trend and history

CapitalPulse records the value of your investments every weekday evening. That is the actual part of the line.

For the time before you connected, it rebuilds up to 24 months from the investment transactions that the broker provides through Plaid. Where there are no transactions, it uses the number of shares you hold now with past prices. That part is an estimate, and the chart says which part is actual, rebuilt or estimated.

## Why the line looks wrong for older dates

- Deposits and withdrawals change the value, so a jump is not always a gain.
- Holdings added by hand or from a statement have no trade history, so their past is estimated.
- Cash is not part of the trend.
- The history of a new connection can take until the next evening update to appear.
