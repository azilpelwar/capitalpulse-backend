# AI models

Which Claude model each feature uses, what it costs, and how to move to a new one.

## One place

`src/agent/models.ts` is the only file that names a Claude model.

| Feature | Default | Env override |
| --- | --- | --- |
| Ask AI chat | `us.anthropic.claude-sonnet-5-6` | `CHAT_MODEL_ID` |
| PDF statement reading, CSV column mapping | the chat model | `STATEMENT_MODEL_ID` |
| Summary of a long conversation | the chat model | `SUMMARY_MODEL_ID` |
| AI-written page insights | the chat model | `INSIGHTS_MODEL_ID` |
| Small model for plain questions (only when `ROUTER_ENABLED=true`) | `us.anthropic.claude-haiku-5-5` | `ROUTER_LIGHT_MODEL_ID` |

Embeddings (`amazon.titan-embed-text-v2:0`, `src/agent/kb/embed.ts`) are not a Claude model and are not part of this.

The parked Gmail extractor (`src/functions/email-transaction-parser/aiExtractor.js`) still pins Claude 3 Haiku. It is not deployed (`docs/PARKED_GMAIL.md`).

## Budgets

All limits are backend environment variables (USD); nothing in the app changes them. After a change, deploy.

| Variable | Default | Covers |
| --- | --- | --- |
| `AI_CAP_CHAT_DAILY_USD` | 0.5 | Ask AI and AI insights together, per user per UTC day |
| `AI_CAP_CHAT_MONTHLY_USD` | 5 | the same, per user per calendar month |
| `AI_CAP_ALL_USERS_DAILY_USD` | 5 | Ask AI and AI insights, all users together per UTC day. Raise it too if the daily limit goes above it |
| `AI_CAP_STATEMENTS_DAILY_USD` | 12 | statement reading, per user per UTC day (`docs/SPENDING.md`) |
| `AI_CAP_STATEMENTS_MONTHLY_USD` | 15 | the same, per user per calendar month |

An insights call that hits the app's 24 s time limit is counted at the most it can have cost, because Bedrock reports no usage for it.

## Why not "always the latest"

Amazon Bedrock has no "latest Sonnet" id. An id names one model version, and that is deliberate: a new version can reject settings the old one took (Sonnet 5.6 rejects `temperature` and a forced tool choice that Sonnet 4.6 accepted), so a silent switch could break chat. Bedrock's own promise is that a model stays available for at least a year after launch (Sonnet 5.6: no sooner than 2027-12-21), with a six-month notice period.

So the model is pinned, and switching is made cheap instead:

1. `yarn model:check <new id>` — runs the app's five kinds of model call against real Bedrock (plain answer, page insights inside their time limit, streamed chat with a tool call and its result, structured answer through a tool, PDF through a tool) and prints PASS or FAIL for each. It needs AWS credentials with `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream`, and costs a few cents.
2. If it passes, change the id in `ROLE_DEFAULTS` in `src/agent/models.ts` (or set the env variable to try it first), add its price to `PRICES`, deploy.
3. `yarn model:check` with no argument checks the models configured now. Run it after a deploy.

## A model this code has never seen

- **Request shape.** `modelTraits()` reads the generation from the id. Claude 4.x and older get `temperature` and a forced tool choice. Everything else, including an unknown id, gets the current shape: no `temperature`, tool choice `auto`, `output_config.effort` set.
- **Price.** A model with no entry in `PRICES` is counted at the highest known price of its family, so a per-user budget can run out early but is never undercounted. Set `MODEL_PRICES_JSON` (for example `{"sonnet-6": {"input": 2, "output": 10}}`, USD per million tokens) to price it without a code change. The app logs a warning until it has a price.

`PRICES` holds Anthropic's list prices. Bedrock bills through AWS Marketplace; if the AWS bill shows a different rate, correct it with `MODEL_PRICES_JSON` or in the table.

## What Claude 5 models changed (handled in code)

- No `temperature`. `converseOptions()` leaves it out.
- No forced tool choice. `extractWithTool()` (`src/agent/loop/bedrock.ts`) asks for the tool in the prompt and uses tool choice `auto`.
- Thinking is always on. A reply can start with a thinking block, and thinking counts toward the output-token limit, so the limits are higher (chat 8,192, statements 24,000, insights 4,096). Within one chat turn, the thinking blocks are sent back unchanged with the tool results (`withReasoning()` in `loop/turn.ts`). They are never stored or shown.
- About 30% more tokens for the same text than Sonnet 4.6, at a lower price per token ($2 / $10 against $3 / $15 per million).
- Effort is set per feature in `ROLE_DEFAULTS` (chat and statements `medium`, summaries and insights `low`).
