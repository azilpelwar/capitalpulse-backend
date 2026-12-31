---
status: supported
covers: [src/functions/portfolio-api/index.js]
---
# Adding and editing holdings by hand

## Add one

1. Open **Holdings** and choose **Add Holding**.
2. Enter the symbol (up to 10 characters), the company name, the number of shares, the average purchase price per share, and the currency: USD, CAD or INR.
3. Type or choose the broker, any name works, and add notes if you like, then save.

Shares and the average purchase price are required and must be more than zero, because CapitalPulse uses them for cost and gain.

## Which symbol to use

Use the symbol of the exchange. Canadian listings usually end in .TO, for example SHOP.TO. Indian listings use the NSE symbol. If the symbol isn't recognised, the holding can stay without a price.

## Edit or delete

Use edit or delete on the holding in the same page. This works for holdings you typed in. Units, price and name of a holding that came from a connection or a statement can't be changed or deleted here, because the next sync would undo it. Correct it at the broker instead. You can still change its notes, tags and sector.

A holding you type in never adds to one that a connection wrote. If the same symbol already comes from a connection under that broker name, choose another broker name.

A new symbol gets its first price at the next evening update if it isn't priced right away.
