---
status: supported
covers: [src/functions/plaid-integration/index.js, src/agent/spending/plaidSync.ts]
---
# Plaid connections

Plaid is the service CapitalPulse uses to link most Canadian and US banks, cards and brokers. You sign in on Plaid's window or your bank's own page. CapitalPulse never sees your password, and the access is read-only.

## Two kinds of Plaid link

- Investments: brings holdings, account names and cash from a brokerage. It feeds **Holdings** and **Overview**.
- Spending: brings chequing, savings and credit card transactions. It feeds **Spending**, and chequing and savings balances count as cash on **Overview**.

If one bank has both, for example a bank with a brokerage arm, add it once for each.

## Keeping it up to date

Investment links refresh by themselves once a day, early in the morning Toronto time. Spending links do not. To refresh at any time, on **Connections**, press **Sync holdings** for investments and **Sync transactions** for spending, or open one row and sync only that link. **Sync now** on the Spending page does the same for transactions.

A new spending link asks for about 90 days of history. How much arrives is up to the bank. For older history, import a statement. Banks can also be hours behind, so a purchase from today may not show yet.

If an update fails, the link is marked and Overview says the figures from it are behind until the next update that works. A sync that updated nothing is reported as failed, not as done.

## Why a bank may fail in Plaid

Some banks require a sign-in step that Plaid can't complete, some block Plaid, and some are only partly supported. That is decided by the bank and Plaid, not by a setting in CapitalPulse. Trying again sometimes helps after a temporary outage. If it keeps failing, use the other options that the screen offers.

## Sign-in needed

A row that says **Sign-in needed** means the bank ended the access, usually after a password change or an expired consent. Open the row, disconnect it, then add it again with **Add connection**. There is no separate repair step. Disconnecting a Plaid link removes the accounts and data that came from it. Adding it again brings back what the bank still provides, which may be less history than before.

## Limits

- A position that the broker reports without a ticker symbol is skipped.
- If the broker does not report what you paid, the holding shows an unknown cost and is left out of gain totals.
- The same login can't be linked twice, because it would double count.
