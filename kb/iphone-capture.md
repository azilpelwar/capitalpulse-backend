---
status: supported
feature: iphone_capture
covers: [src/agent/handlers/spendingCapture.ts, src/agent/handlers/captureTokens.ts, src/agent/spending/capture.ts]
---
# iPhone capture for Apple Pay and bank texts

An Apple Shortcut on your iPhone sends each Apple Pay tap, and if you want also bank text alerts, to CapitalPulse within seconds.

## Set up

1. Open **Settings** and go to **iPhone capture**.
2. Choose **Get setup code**. The code is shown once, so use it right away.
3. Add the CapitalPulse shortcut on the iPhone and paste the code when it asks.
4. Turn on the automation. On iOS 27 it is a switch in the shortcut. On iOS 26 or older, open the Shortcuts app, go to Automation, add one for Wallet, choose Run Immediately, and pick the CapitalPulse shortcut.
5. Run the shortcut once by hand to check it. Settings then shows the phone as connected.
6. Optional: add a Message automation for your bank's text alerts in the same way.

## Limits

- iPhone only. There is no Android version.
- Up to 5 phones. You can remove a phone in the same place in Settings.
- It sees Apple Pay taps and bank texts, not physical card swipes or online card payments.
- It starts from the day you set it up. It can't bring past purchases.
- Apple doesn't let CapitalPulse turn on the automation for you, so that step is manual.

## Good to know

If the same purchase later arrives from Plaid, a statement or a Gmail alert, that record is kept and the purchase is counted once. Bank texts are read by fixed rules, not an AI model, and texts that look like sign-in codes are dropped.
