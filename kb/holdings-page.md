---
status: supported
covers: [src/functions/portfolio-api/index.js, src/shared/quote-links.js, src/shared/quote-sites.js, src/database/migrations/022_holding_sector_choices.sql]
---
# Using the Holdings page

You can show holdings as a table, tiles or a map, search them, sort by any column, filter, and group them, for example by broker, account type, sector or currency. **Export CSV** downloads the list. Holdings are shown in the currency they trade in.

- **Filters** opens the filter chips. The quick looks, such as the biggest gains, stay in view.
- When the list is grouped, each group has one row with its value, gain and when it was last updated. Select that row to fold the group away.
- **Breakdown** beside the list splits your holdings by sector, account or currency. Select a row there to filter the list to it.
- **What stands out** lists a few insights about your holdings. Insights with a small **AI** mark are worded by AI from numbers the app worked out.

## Seeing one holding in detail

Select a holding in the table or the tiles to open its details beside the list. In the map, select a tile first, then the holding shown under the map. You see its price and how it moved over the past year against your average cost, what your position is worth, its share of your investments, your gain, and how it is split when you hold it in more than one account. Close the panel with the cross or the Escape key.

- **Google Finance** and **TradingView** open that stock's public page in a new tab, for news and technical charts. CapitalPulse sends nothing about you or your position to those sites.
- A button is left out when that site has no page for the holding. Mutual funds, bonds and some stocks have no public page to link to.
- **Ask AI about** the holding opens Ask AI with a question ready. Nothing is sent until you send it. The back arrow there returns to the holding.
- With amounts hidden, your value, cost and share counts stay hidden in the panel. The public price and percentages still show.

## Setting a sector yourself

Some stocks show **Unclassified** because none of the exchange lists CapitalPulse uses covers them. This is most common for smaller Indian companies. Open the sector tag on that holding and choose one. Your choice is kept for that stock, including after a sync. It is only offered where there is no listed sector.

ETFs and mutual funds show as ETF / Fund instead of a sector, because they hold many companies. Bonds show as **Bonds**.

## Why a cost is unknown

If the broker doesn't report what you paid, the holding shows that its cost is unknown. It still counts in your total value, and it is left out of gain totals so that the gain isn't wrong.
