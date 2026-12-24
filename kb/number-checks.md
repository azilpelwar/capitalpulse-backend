---
status: supported
covers: [src/database/models/accuracy.js, src/functions/analytics-api/index.js]
---
# How CapitalPulse checks its own numbers

CapitalPulse works out every figure from what your brokers, banks and statements report. It then checks those figures and tells you on Overview when one of them can't be trusted. You never have to confirm what you hold.

## What is checked

- A holding whose value does not equal units times price.
- The same position arriving from two sources with the same units, which would count it twice.
- A holding with no price, or a price that stopped updating more than five days ago.
- An account where the holdings do not add up to the total the institution reports.
- A currency with no recent exchange rate.
- A connection that failed, needs a new sign-in, or has not updated for more than three days.
- A statement account whose newest statement is more than 45 days old. Its prices are current but its units are as of that statement.

## What is not in net worth

Overview also lists what the totals leave out:

- Bank accounts and cards that come from email alerts. Alerts carry transactions but no balance.
- Positions sold short or owed.
- Holdings whose cost is unknown. They count in value, but gain and return leave them out.

## What to do

Open the list on Overview. Each line says which holding or connection is affected, the amount involved and why. Most lines clear after the connection is synced or signed in again, or after a newer statement arrives.
