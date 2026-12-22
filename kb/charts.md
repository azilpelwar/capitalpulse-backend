---
status: supported
covers: [src/agent/tools/render_chart.ts, src/agent/charts/buildChart.ts, src/agent/charts/spendingCharts.ts]
---
# Charts in chat

The assistant can draw net worth over time, a holding's price or value, allocation by currency, account type or sector, top holdings, exchange-rate trends, and net worth against a benchmark. Ranges are 1 week, 1 month, 3 months, 6 months and 1 year, and you can switch currency on the chart.

CapitalPulse calculates the numbers from your data; the AI doesn't write them. The benchmark is an ETF for the chosen currency: SPY for USD, XIU for CAD and NIFTYBEES for INR. Deposits and withdrawals change net worth, so the comparison isn't a pure investment return.

## Spending charts

The assistant can also draw your card spending: a period split by category, the merchants that make up a period or one category, and spending month by month, for all spending or for one category. Categories you made yourself work the same way as the built-in ones.

Where your history reaches the earlier period, the category and merchant charts show it under each amount, for example last month to the same day. The newest month in a month-by-month chart is the month so far.

Spending charts use the currency of your cards and aren't converted, so they have no currency switch. Spending in another currency is left out, and the chart says so. The numbers are the same as on the **Spending** page.
