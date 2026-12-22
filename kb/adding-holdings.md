---
status: supported
covers: [src/functions/portfolio-api/index.js]
---
# Adding and editing holdings by hand

## Add one

1. Open **Holdings** and choose **Add Holding**.
2. Enter the symbol (up to 10 characters), the company name, the number of shares, the average purchase price per share, and the currency: USD, CAD or INR.
3. Choose the broker and add notes if you like, then save.

Shares and the average purchase price are required and must be more than zero, because CapitalPulse uses them for cost and gain.

## Which symbol to use

Use the symbol of the exchange. Canadian listings usually end in .TO, for example SHOP.TO. Indian listings use the NSE symbol. If the symbol isn't recognised, the holding can stay without a price.

## Edit or delete

Use edit or delete on the holding in the same page. A holding that came from a broker is overwritten the next time that broker syncs, so correct it at the broker instead.

A new symbol gets its first price at the next evening update if it isn't priced right away.
