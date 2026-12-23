---
status: supported
covers: [jobs/market-data/src/index.ts]
---
# When prices and exchange rates update

Prices and exchange rates update automatically every weekday evening at 7:30 pm Toronto time, after the US, Canadian and Indian markets have closed. Every holding is then valued again. Indian mutual funds use the NAV that is published daily.

These are closing prices, not live quotes. During the day you see the previous close. Weekends and market holidays have no new stock prices.

If a price couldn't be fetched, the holding keeps its last known price and the page shows how old it is. When your broker gave a newer price than the last market close on record, the broker's price is kept. Exchange rates are fetched for every currency you hold. Price charts in chat go back at most one year.

## Prices or shares?

The evening update changes prices, not the number of shares. New trades appear when the broker connection syncs.
