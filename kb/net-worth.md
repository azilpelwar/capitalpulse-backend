---
status: supported
covers: [src/agent/tools/get_portfolio_summary.ts, src/functions/analytics-api/index.js]
---
# How CapitalPulse computes net worth

On Overview, net worth is the market value of your holdings plus the cash in linked accounts, converted into the currency you chose. It uses the latest exchange rate on or before that day, looking back at most five days.

- A holding with no price is left out of the total and listed as missing.
- Positions with zero shares are left out.
- Credit card balances, loans and mortgages are not subtracted.
- Bank accounts and cards that come from email alerts have no balance, so they are not included.

Overview lists anything that makes the total unreliable, such as a connection that is behind or a holding with no price. See how CapitalPulse checks its own numbers.

## Why chat and Overview can show different totals

The total that the assistant reads covers investments only. Overview also adds cash from linked accounts. If you have cash linked, Overview is higher by that amount.
