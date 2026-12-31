---
status: supported
feature: india_cas
covers: [src/agent/handlers/cas.ts, src/agent/cas/identity.ts, src/agent/cas/process.ts]
---
# Importing Indian investments from a CAS statement

A Consolidated Account Statement (CAS) lists the mutual funds and demat holdings linked to your PAN. CapitalPulse can read CAS PDFs from CDSL, NSDL, CAMS and KFintech, so it covers brokers and fund houses that can't be connected directly.

## Set up

1. Open **Connections** and find the **India investments** line in the investments section.
2. Save your PAN there. It is needed because CDSL and NSDL lock the PDF with it. Date of birth is optional and only needed for some statements.
3. If Gmail is connected, statements are found in your mailbox and checked daily. Otherwise, upload the PDF yourself (up to 4 MB).
4. If a demat account's shares match your Kite holdings, answer whether Kite already covers it. Answer yes for a Zerodha account that is connected through Kite, so that it is not counted twice. The question also comes up when you connect Kite after the statement was imported. An account can be left to Kite only when Kite holds some of its shares; otherwise it stays imported from the statement.

Enter your PAN only on that screen, never in chat.

## Getting a statement

- CDSL and NSDL email one every month when there was a transaction, and otherwise twice a year.
- For CAMS and KFintech, request one on the CAMS website yourself: Detailed, a specific period, and with zero balance folios. The form asks you to choose a password: use the one that CapitalPulse creates for you, or save your own in CapitalPulse. CapitalPulse can't fill in that form for you, and the form doesn't allow pasting a password.

## What needs attention

- Confirm accounts: tell it whether Kite covers a demat account. Until you answer for an account that is already imported, its shares may be counted twice.
- Wrong password: the saved PAN or password doesn't open the PDF. Fix the PAN or password and upload the file again, or choose **Dismiss** on that statement to clear it from the list. Each row shows who sent the email and when it arrived.
- Older emails that couldn't be opened: every CAMS or KFintech request has its own password, so old emails stay locked. Once a newer CAMS or KFintech statement is imported they need nothing from you and are listed separately. They don't change your holdings.
- No statements found: none in Gmail. Request or upload one.
- Statements are old: the last one is out of date, so request a new one.

## Limits

- One PAN per CapitalPulse account. Statements for another PAN are skipped, so a family member needs their own account.
- Mutual fund units are priced from the published daily NAV. Bonds keep the price printed on the statement.
- Holdings change only when a newer statement arrives.
- Annualised return (XIRR) from past fund transactions is not shown.

A PDF is read by fixed rules, not an AI model.
