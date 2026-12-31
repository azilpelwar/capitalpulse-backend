---
status: reference
---
# FX conversion

CapitalPulse converts amounts with a daily reference exchange rate. It uses the newest rate on or before the date of the value, at most five days old. If there is no rate in that window, the amount or chart point is left out and a note says so.

Holding totals and spending in another currency are both converted. Spending uses the rate of the day of each purchase.
