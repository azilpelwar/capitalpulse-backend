---
status: reference
covers: [src/agent/institutions/catalog.ts, src/agent/spending/recurring.ts, src/agent/cas/identity.ts]
---
# What CapitalPulse supports and does not support

This is the summary list. Each area has its own article with the steps and limits. Which banks and brokers can be connected is a live list that changes, so look it up instead of relying on this article.

## Supported

- Stocks and ETFs listed in the US, on Canadian exchanges, and on India's NSE and BSE.
- Indian mutual funds imported from a CAS statement, priced from the daily published NAV.
- Holdings and amounts in USD, CAD and INR.
- Broker holdings through Plaid, Zerodha Kite, or Questrade's own API.
- Chequing, savings and credit card transactions through Plaid, statement import (CSV or PDF), Gmail bank alerts, and iPhone capture.
- Cash in linked accounts, counted in net worth on Overview.
- Spending by category, your own categories, recurring charges, and matching the same purchase from two sources.
- Money in and out by month, and purchases captured with an iPhone.
- Setting a sector yourself, exporting holdings as CSV, hiding amounts, light and dark themes.
- Showing spending on a tablet or phone widget through a display link.
- Charts, saved preferences and a watchlist in chat.
- Asking the assistant about spending by period, category or merchant, including why a category is up, with spending charts.
- Downloading your data and deleting your account yourself.

## Partly supported

- Mutual funds outside India: they show if a broker reports them, but the price can be the broker's last reported one.
- Bonds, options and crypto: only what a connected broker reports. CapitalPulse has no nightly price source for them, so the value can be out of date. Questrade options are skipped.
- Sector for some smaller stocks: when no source lists the stock, you can set the sector yourself on Holdings.
- Net worth history before you joined: rebuilt from investment transactions where the broker provides them, otherwise estimated.

## Not supported

- Buying, selling, paying bills or moving money. All connections are read-only.
- Live intraday prices. Prices are closing prices, updated on weekday evenings.
- Currencies other than USD, CAD and INR for holdings and net worth.
- Credit card balances, loans and mortgages as debts in net worth.
- Dividend tracking, tax calculation, adjusted cost base for tax, and tax forms.
- Budgets, spending limits, savings goals and spending targets.
- Credit scores, and planning tools such as retirement or loan calculators.
- Email, text or push notifications, reminders and price alerts.
- A combined family or household view, or sharing an account with another person.
- Capturing payments from Android phones.
- Bank alerts from mailboxes other than Gmail.
- Personalised investment, tax or legal advice.
