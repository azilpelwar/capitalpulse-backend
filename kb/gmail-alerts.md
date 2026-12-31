---
status: supported
feature: gmail_alerts
covers: [src/agent/handlers/gmail.ts, src/agent/spending/gmail/sync.ts, src/agent/spending/gmail/parsers.ts, src/agent/spending/gmail/trust.ts]
---
# Gmail bank alerts

CapitalPulse can read the transaction alert emails that your bank sends to your Gmail and turn them into transactions. It is a second way to track spending when Plaid does not work for a bank, or next to Plaid.

## Set up

1. In your bank's own app or website, turn on email alerts for purchases, withdrawals and deposits. CapitalPulse can only read alerts the bank sends.
2. Open **Connections**, choose **Add connection**, and pick the bank. When Gmail is offered, choose it.
3. Tick the banks to look for and choose **Continue to Google**.
4. Sign in to the Google account that receives the alerts and allow read-only access.
5. For a bank marked as needing its sender, open the Gmail line on **Connections** and choose **Find in my Gmail** to pick the bank's alert emails once.

Past alert emails are read in the background for up to two years back. This can take hours.

## Reviewing emails

Emails that CapitalPulse can't read yet are listed under **Emails to review** on the Gmail line.

- **It's a transaction**: point at the amount, date and merchant once. Later emails with the same layout are then read automatically.
- **Always ignore**: skip this kind of email from now on.
- **Dismiss these**: clear only the ones listed.
- **Open in Gmail**: see the original.

If a bank changes its email format, the Gmail line shows a notice so that you can map the new layout.

## Spam and fake senders

Alerts that Gmail put in **Spam**, and alerts whose sender Gmail could not confirm as the bank (anyone can type a bank's address into an email), are read but never counted on their own. They wait in **Emails to review**, marked "Found in Spam" or "Sender not verified". Check them with **Open in Gmail**, then choose **These are real** to count them, or **Always ignore**. Alerts counted before this check was added are checked once and moved to review if they came from Spam or an unverified sender.

## Removing a wrong transaction

On **Spending**, select a purchase that came from an email. Under **Bank's own text**, **Read from a bank email by mistake? Remove it** removes that purchase, and the email it came from is never read into a transaction again. Deleting the email in Gmail does not remove the purchase.

## Currency and dates

An alert can be in any currency. If it doesn't name one, your main currency is used. A date such as 03/04 is read in the order that fits the day the email arrived.

## Limits

- Only alerts that the bank emails are seen. Alerts deleted forever before CapitalPulse reads them, or purchases under your alert threshold, are missed. Alerts in Trash or Spam are still read.
- A refund that has no alert only shows after a Plaid sync or a statement import.
- Gmail only. Outlook, Yahoo and other mailboxes are not supported.
- One Gmail account per CapitalPulse account.

## Privacy

Access is read-only: CapitalPulse can't send, change or delete email. It searches for emails from the banks you picked. Fixed rules read them, not an AI model. The text of the emails is not stored, only the transaction: date, amount, merchant and the last 4 digits of the card or account. To stop, open the Gmail line and choose **Disconnect**.
