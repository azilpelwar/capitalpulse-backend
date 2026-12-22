---
status: supported
covers: [src/agent/spending/summary.ts, src/agent/spending/periods.ts, src/agent/spending/monthly.ts, src/agent/spending/chatSpending.ts]
---
# Using the Spending page

**Spending** shows what you spent by day, category, merchant and card, for a period you choose, including custom dates up to two years.

## Finding your way around

The page has three tabs.

- **Activity** opens first. At the top is the total for the period, the daily average and what is left of the money that came in. The chart switches between **Running total** and **Day by day**. Under it, **Latest purchases** lists your purchases newest first, a page at a time.
- **Recurring** lists subscriptions and other charges that repeat.
- **To review** holds **Matched transactions**, **Money in** and **Not counted**.

## Narrowing the purchases

- Search by merchant or card, or pick a category.
- The chips above the list show one card or account, only pending purchases, or only larger purchases.
- **Export CSV** downloads the purchases that are listed.

## Looking inside a category

Pick a category under **By category**. Above the purchases you then see what the category came to in the period, its usual month (the average of your finished months, up to the last eleven), its share of your spending, and a bar for each month. Under **Inside** are the merchants that make it up. Pick one to see only its purchases. **Clear** closes it.

## Asking the assistant about spending

Select **Ask AI** and ask, for example, "Why is Dining up?" or "Show my spending by category". The assistant uses the same figures as this page: the same periods, the same comparison with the period before, and the same rules for what counts as spending. It can narrow to one category or merchant, compare months, and draw the result as a chart. It reads your data; it can't change a category or a purchase for you.

**Coming up** lists the recurring charges expected in the next 14 days.

## What counts as spending

- Purchases, fees, and bills count.
- A refund is subtracted from spending.
- Transfers between your own accounts and credit card payments don't count, because the purchases on the card are already counted.
- Income is shown under **Money in** on the **To review** tab, not mixed with spending. **Left over so far** on the **Activity** tab is the money that came in minus what you spent.
- Purchases in another currency are shown separately and not converted.

## Correcting it

- On the **To review** tab, **Not counted** lists what was left out and why. If something is real spending, use the count option there. You can also choose whether payments to people count.
- In **Money in**, you can mark an amount as a refund or as not income.
- **Worth a look** points out things like unusual or duplicate-looking charges. Insights with a small **AI** mark are worded by AI from numbers the app worked out.

## Why a purchase is missing

- Plaid transactions arrive only when you press **Sync transactions** or **Sync now**, and banks can be hours behind.
- With Gmail alerts, the bank may not have sent an alert, or the email is waiting under review.
- It may be under **Not counted**, or matched with the same purchase from another source.

## Why chat can show a different total

When you ask the assistant how much you spent, in total or on a category or merchant, it uses the same figures as the Spending page, so the two agree.

A total can differ in two cases. If you ask it to search or list transactions, it lists every matching bank transaction, including card payments and transfers that the Spending page leaves out. And "this month" follows the time zone of the device you ask from, so around midnight on the last day of a month two devices can disagree for a few hours.
