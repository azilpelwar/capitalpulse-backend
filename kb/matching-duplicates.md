---
status: supported
covers: [src/agent/spending/reconcile.ts, src/agent/spending/matches.ts]
---
# How the same purchase is counted once

One purchase can arrive from Plaid, a statement, a Gmail alert and an iPhone tap. CapitalPulse matches them by amount, date and account, and keeps the most reliable one, in this order: Plaid, then a statement, then a Gmail alert, then iPhone capture.

It also pairs a payment to your credit card with the payment that the card received, and a transfer out of one account with the deposit into another, so that neither counts as spending or income.

## Fix a wrong match

On **Spending**, a possible match is asked about under **Needs your answer**. To undo one, select the transaction, or open **Rules, currency and matches** on the **Transactions** tab. Your answer is remembered.

If a card hold is reversed or changes amount, the first alert is dropped when Plaid or a statement covering those dates shows the final charge.
