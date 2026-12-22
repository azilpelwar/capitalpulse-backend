---
status: supported
feature: display_links
covers: [src/agent/handlers/widgetTokens.ts, src/agent/handlers/spendingWidget.ts]
---
# Showing spending on a tablet or phone widget

A display link opens a read-only spending view without signing in, for example on a kitchen tablet or in a phone widget.

## Set up

1. Open **Settings** and go to **Display links**.
2. Choose **Create link** and copy it right away. It is shown once.
3. Open it on the tablet, or use it in the widget.

You can have up to 10 links, and revoke any of them there. A revoked link stops working.

## What a display link shows

- Spending today, in the last 7 days and this month, compared with the week before and with the same time last month.
- This month by category, as a ring and a list. When there are more categories than fit, the last row adds up the rest, so the rows match the month's total.
- Spending on each of the last 30 days, with the average day as a dashed line.
- The last purchases, with the merchant, day, category and amount.

The small phone version shows today, this month, the biggest categories and the last 3 purchases.

Anyone with the link can see that spending view, so share it only with people you trust. It doesn't show holdings, account balances, income or card numbers, and can't change anything.

## Why a display link doesn't open

The page on the tablet or phone names the reason:

- **Display links are switched off**: the feature is off in CapitalPulse. The link is kept and starts working once the feature is on. **Settings** shows the same notice.
- **This display link no longer works**: the link was revoked or copied incompletely. Create a new one in **Settings**, under **Display links**, and open it on that device.
- **No display link**: this browser has not opened a link yet, or its site data was cleared. Private and incognito windows forget the link when they close, so use a normal window.
- **CapitalPulse has a problem**: the server answered with an error. The device's Wi-Fi is fine, and the page tries again by itself.
- **Can't reach CapitalPulse**: the device got no answer. Check its Wi-Fi first.

The page tries again every 5 minutes. If it already has spending to show, it keeps the last numbers on screen with a note at the top.
