---
status: supported
covers: [src/agent/spending/statements.ts, src/agent/spending/imports.ts, src/agent/spending/accountKinds.ts, src/agent/spending/statementKind.ts, src/agent/handlers/spendingStatements.ts, src/agent/spending/csvMapping.ts]
---
# Importing bank and card statements

Use this for a bank that can't be linked, or to fill in history that a link or alerts missed. Any bank's file can be tried, and you don't have to say which bank or what kind of account a file is from.

## Steps

1. Download the transactions as CSV, or the statements as PDF, from your bank's website.
2. Open **Connections** and choose **Import statements**.
3. Drop in the files, or choose them. You can add many at once, for several accounts, in any order.
4. CapitalPulse reads each file and works out the bank, the account, the kind of account and the dates. Files of the same account are grouped together.
5. Choose **Review**. Before anything is saved you see each account, whether it is new, how it will be counted, how many transactions are new and how many CapitalPulse already has, and any statement periods that seem to be missing.
6. Answer the questions, if there are any. CapitalPulse asks only when a file doesn't settle something, most often the kind of account. It remembers the answer for that account.
7. Choose **Import**.

For a CSV that CapitalPulse doesn't recognise, you confirm which column is the date, description and amount, and which bank it is from. **Suggest columns** can guess for you. Your answer is used for the other files with the same columns too, unless something in a file speaks against it.

If every date in a file could be month/day or day/month, such as 03/04/2026, CapitalPulse doesn't guess. Choose the date format your bank uses.

If the bank or the currency of an account is wrong on the review screen, choose **Change bank or currency** before you import. Different banks can use the same columns, so check the bank name there. A file name that contains the bank's name helps.

## How each kind of account is counted

- Chequing, savings and prepaid: money out is spending and money in is income, except moves between your own accounts, which are transfers.
- Credit card: purchases are spending. Payments to the card are transfers, not spending.
- Line of credit, including a home equity line: interest, fees and anything paid straight from it are spending. Money you move to your own accounts is not income, and repayments are not spending.
- Mortgage, loan, and buy now pay later: the statement adds nothing. The payment already counts once, when it leaves your chequing account.
- Investment accounts, such as a TFSA or RRSP: never spending or income. The statement is recognised and left out. It does not add holdings; use a broker connection or add holdings for those.
- Not a statement, such as a payslip, tax slip or bill: CapitalPulse says so and imports nothing.

You can change the kind on the review screen, or later under **Imported statements**, and the account is counted again under the new kind.

## After importing

**Imported statements** on the Connections page shows, for each account, the dates your statements cover and any gap between them. A statement period can start on any day of the month. From there you can add more statements, change the kind of account, and see every import.

**Undo** removes everything one import added and puts matches with other accounts back as they were. To replace a file, undo its import and import the right file.

## Limits

- One import can hold up to 60 files. For more, import them in batches.
- PDF files can be up to 4 MB. A file can hold up to 5,000 transactions.
- A PDF that needs a password to open asks for it. The password is used once to open the file and is not kept. A PDF that is only locked against editing or copying, as many bank statements are, is read without asking.
- Only the last 4 digits of an account number are kept.
- Scanned or unusual PDFs may not read fully. CapitalPulse compares the total with the balances printed on the statement and tells you if it couldn't check them. If a file does not add up, the review names the file and the amount it is off by. When the statements before and after it show that only a balance was misread, the file is not flagged.
- One file that can't be read doesn't stop the others.
- Reading PDF files has a daily and a monthly limit per person. A file past the limit is not lost: it waits, shows when it will be read, and is read once the limit resets. This limit is separate from the Ask AI limit, so importing statements never uses up Ask AI. CSV files are not held back by it once their columns are known.

## Will it double count?

No, in normal use. If the same purchase already came from Plaid, a Gmail alert, iPhone capture or another file, it is matched and counted once. Importing the same statement again adds nothing. A card payment or a transfer is matched with its other half when both accounts are in CapitalPulse, whichever file is imported first.

A payment to a card whose statement for that month is not imported yet is left out of spending while the card's earlier purchases are already counted, and it is matched once that statement is imported.

Money you move from a bank account into your own investments, such as a brokerage, a TFSA or a mutual fund, is not counted as spending, and money you take back out is not counted as income.

## Privacy

A CSV is read in your browser. A PDF is read by an AI model on CapitalPulse's server, and the file is deleted as soon as it has been read. **Suggest columns** sends only the column names and a label such as "date" or "money", never your transactions.
