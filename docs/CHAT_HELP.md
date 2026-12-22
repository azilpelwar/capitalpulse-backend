# How the chat answers questions about CapitalPulse

The chat answers "how do I", "is this supported" and "why does it do that" from three sources, and nothing else:

| Source | Used for | Changes when |
| --- | --- | --- |
| `kb/*.md`, through `search_knowledge` | Steps, limits, reasons, supported or not, finance terms | The file changes and the backend is deployed |
| `institutions` table, through `get_supported_institutions` | Which banks, cards and brokers connect, and how | The row changes (within 5 minutes) |
| The user's own rows and the feature flags, through `get_connection_status` | What is connected, stale or switched off | Live |

Do not list supported banks in an article. The table is the source.

## Writing an article

```
---
status: supported
feature: questrade
covers: [src/agent/brokers/questrade.ts]
---
# Connecting Questrade
```

- `status`: `supported`, `partial`, `unsupported`, or `reference` (a definition).
- `feature`: only for something behind an env flag. It is a key in `src/agent/features.ts`. The chat then says when it is off.
- `covers`: the backend files whose behaviour the article describes. CI warns when one changes and the article doesn't.
- One `## ` section per question a user would ask. Each section is found on its own, so it must make sense alone.
- Put exact screen and button names in `**bold**`. `yarn kb:check-ui ../capitalpulse-web` checks that they exist.
- Write for users. No env vars, tables, deploy or owner steps. `test/agent/kb.test.ts` rejects these.
- Say why something works the way it does, if people will ask. The chat gives a reason only when an article states one.

## Loading into the vector database

`kbSync` runs after `yarn deploy:dev` and once a day. It embeds only articles that changed and removes those whose file is gone. `yarn kb:ingest` does the same by hand.

## Guardrails

In code:

- A section that isn't close to the question is dropped (`MIN_SIMILARITY` in `search_knowledge.ts`). The model gets "no article covers this, do not guess" instead.
- Articles carry their status, and a note when the feature is off.
- The lists in `kb/supported-assets.md` (supported, partly, not supported) go back with every search, so a plain "not supported" never depends on ranking. When a feature is added, removed or ruled out, update that list too.
- An unlisted bank comes back as "do not say it is supported".
- The tools never return tokens, email addresses, PAN digits, account numbers or alert sender addresses.

In the prompt (`src/agent/loop/prompt.ts`, "Questions about CapitalPulse"): answer only from tool results, say when nothing covers it, never invent a screen or button, never offer to do it, never ask for secrets, never promise features, never describe how the app is built.

`MIN_SIMILARITY` is a rough floor, not a relevance test: related questions can score below 0.2. The chat log has a `kb_search` line for each search, with the top score and no question text. Raise it if unrelated articles get through, and lower it if real questions find nothing.
