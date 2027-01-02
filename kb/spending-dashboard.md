---
status: supported
covers: [src/agent/spending/summary.ts, src/agent/spending/periods.ts, src/agent/spending/review.ts, src/agent/spending/monthly.ts, src/agent/spending/chatSpending.ts]
---
# Using the Spending page

**Spending** shows what you spent, what came in and what is left, for a month or any dates up to two years, and every transaction behind those figures.

## Finding your way around

The page has three tabs.

- **Overview** opens first: what you earned, spent and saved in the dates you picked, and how your income was split between spending, investing and what stayed in your accounts. Select a figure to see the transactions in it. More about it is below.
- **Transactions** lists everything, including transfers and investments, and says how each one counts.
- **Recurring** lists subscriptions and other charges that repeat.

The arrows move a month back or forward. Select the month itself for other dates, such as **Last year** or any range up to two years.

## Reviewing a month, a year or any dates

On **Overview**, below the figures:

- The chart shows days, weeks or months, depending on the range. By day and by week, payments that repeat (such as rent) aren't drawn, and the page says how much they came to. Months with a missing statement are striped.
- **Top spending** lists your categories, merchants or biggest purchases. Select a category to see it over time and open its transactions.
- **Where your money came from** lists who paid you.
- **Your investments** shows how their value changed over the dates, what you bought and sold, and dividends. The part that came from prices is shown only when every broker's trades are known. Some brokers don't send past trades, so for those the past value assumes the shares you hold today, and the card names them.

The comparison with the period before is left out when statements are missing on either side, because it would be wrong. **Needs your answer** says which statement is missing.

## Needs your answer

When a transaction can't be settled from what the bank says, and your answer would change a figure, it appears under **Needs your answer** at the top. Possible matches and accounts that need a reconnect appear there too. If the card isn't there, nothing needs you.

## Finding a transaction

- On **Transactions**, search by name, account or amount. A search covers every date unless you pick dates.
- Sort by date, amount, name, category or account with **Sort by**.
- The dates at the top of the page apply to the list; pick **All dates** there to see everything. A search looks in all dates.
- Tick several transactions to give them one category, or change how they count, in one go.
- Narrow the list by category, or with the buttons for spending, income, transfers, investments and the ones that are not sure.
- **Export CSV** downloads the transactions that are listed.
- Pick a category to see what it came to in the period, its usual month, and the merchants inside it.

## Showing only some accounts

Select **All accounts** and uncheck the ones you don't want to see. This only changes what the Spending page shows. Your transactions stay as they are, and other pages still use every account. The page names the hidden accounts; **Show all accounts** brings them back. The choice is remembered on that device. A transfer to a hidden account is still a transfer, not spending.

## Asking the assistant about spending

Select **Ask AI** and ask, for example, "Why is Dining up?" or "Show my spending by category". The assistant uses the same figures as this page: the same periods, the same comparison with the period before, and the same rules for what counts as spending. It can narrow to one category or merchant, compare months, and draw the result as a chart. It reads your data; it can't change a category or a purchase for you.

**Coming up** lists the recurring charges expected in the next 14 days.

## What counts as spending

- Purchases, fees, and bills count.
- A refund is subtracted from spending.
- Transfers between your own accounts and credit card payments don't count, because the purchases on the card are already counted.
- Money you put into your own investments doesn't count.
- Money you receive by transfer from a person counts as a transfer, not as income. Money you send to people counts as spending.
- A cash or cheque deposit doesn't say where the money came from, so the page asks.
- Income is money you earned: pay, benefits, interest and payments from the government, such as a tax refund or a rebate. **Saved** is what you earned minus what you spent, so it includes money you invested.
- Purchases in another currency are converted at that day's exchange rate. If there is no rate for the day, the purchase is left out of the totals and the page says so.

## Correcting it

- Select a transaction to see why it counts the way it does. Under **Counts as**, pick what it really was. You can change just that one, or everything with the same name.
- Under **Rules, currency and matches** on the **Transactions** tab you can choose whether payments to people count, undo a match, and pick the currency of every total with **Show totals in** (shown when your accounts are in more than one).
- **Worth a look** points out things like unusual or duplicate-looking charges. Insights with a small **AI** mark are worded by AI from numbers the app worked out.

## Why a purchase is missing

- Plaid transactions arrive only when you press **Sync transactions** or **Sync now**, and banks can be hours behind.
- With Gmail alerts, the bank may not have sent an alert, or the email is waiting under review.
- It may be on an account you hid on the page, or matched with the same purchase from another source.

## Why chat can show a different total

When you ask the assistant how much you spent, in total or on a category or merchant, it uses the same figures as the Spending page, so the two agree.

A total can differ in two cases. If you ask it to search or list transactions, it lists every matching bank transaction, including card payments and transfers that the Spending page leaves out. And "this month" follows the time zone of the device you ask from, so around midnight on the last day of a month two devices can disagree for a few hours.
