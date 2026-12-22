---
status: supported
covers: [src/agent/loop/caps.ts, src/agent/insights/smartService.ts]
---
# Chat usage limits

The assistant has daily and monthly usage limits per person, because each answer has a cost. There is also a limit on messages per minute, and one message can be up to 4,000 characters.

When you reach a limit, the chat tells you when you can continue. Daily limits reset at midnight UTC, and monthly limits on the 1st of each month. The rest of the app keeps working while chat is paused.

AI-written insights (the ones with a small **AI** mark on Overview, Holdings and Spending) use the same daily and monthly limit as chat. They are kept for a day and written again sooner only when something real changed, at most 3 times a day for each page. When the limit is reached, those pages show their standard insights instead, and nothing else changes.
