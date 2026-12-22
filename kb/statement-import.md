---
status: supported
covers: [src/agent/spending/statements.ts, src/agent/handlers/spendingStatements.ts, src/agent/spending/csvMapping.ts]
---
# Importing a bank or card statement

Use this for a bank that can't be linked, or to fill in history that a link or alerts missed. Any bank's file can be tried.

## Steps

1. Download the transactions as CSV, or the statement as PDF, from your bank's website.
2. Open **Connections** and choose **Import statement**.
3. Pick the bank, or **Another bank**.
4. Choose **Choose CSV** or **Choose PDF**.
5. For a CSV that CapitalPulse doesn't recognise, confirm which column is the date, description and amount. **Suggest columns** can guess for you.
6. Check the account and the preview, then import.

The statement how-to for a specific bank, when there is one, is part of the live bank list.

## Limits

- PDF files can be up to 4 MB, and password-protected PDFs must be unlocked first.
- One import can hold up to 5,000 transactions.
- Only the last 4 digits of an account number are kept.
- Scanned or unusual PDFs may not read fully. CapitalPulse compares the total with the balances printed on the statement and tells you if it couldn't check them.

## Will it double count?

No, in normal use. If the same purchase already came from Plaid, a Gmail alert or iPhone capture, it is matched and counted once. Importing the same statement again does not add it twice.

## Privacy

A CSV is read in your browser. A PDF is read by an AI model on CapitalPulse's server and then deleted. **Suggest columns** sends only the column names and a label such as "date" or "money", never your transactions.
