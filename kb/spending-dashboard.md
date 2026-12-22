---
status: supported
covers: [src/agent/spending/summary.ts, src/agent/spending/periods.ts]
---
# Using the Spending page

**Spending** shows what you spent by day, category, merchant and card, for a period you choose, including custom dates up to two years.

## What counts as spending

- Purchases, fees, and bills count.
- A refund is subtracted from spending.
- Transfers between your own accounts and credit card payments don't count, because the purchases on the card are already counted.
- Income is shown under **Money in**, not mixed with spending.
- Purchases in another currency are shown separately and not converted.

## Correcting it

- **Not counted** lists what was left out and why. If something is real spending, use the count option there. You can also choose whether payments to people count.
- In **Money in**, you can mark an amount as a refund or as not income.
- **Worth a look** points out things like unusual or duplicate-looking charges.

## Why a purchase is missing

- Plaid transactions arrive only when you press **Sync transactions** or **Sync now**, and banks can be hours behind.
- With Gmail alerts, the bank may not have sent an alert, or the email is waiting under review.
- It may be under **Not counted**, or matched with the same purchase from another source.

## Why chat can show a different total

The assistant's transaction search lists every matching bank transaction, including card payments and transfers that the Spending page leaves out. For spending totals, trust the Spending page.
