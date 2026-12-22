# Chat evals

`yarn eval` runs every case in `cases.ts` against `POST /chat` and, when a case says so, `POST /chat/confirm`. Case 21 also starts a fresh conversation after confirm. Case 22 checks `GET /memories` is unchanged. New memories created by a case are deleted at the end.

## CI

CI always uses the in-process mock. It refuses `EVAL_BASE_URL`, never calls Bedrock, and requires every case to pass on two runs. Results land in `evals/results/<UTC date>.json` and `.md`.

## Against dev

```bash
EVAL_BASE_URL=https://<api>/<stage> EVAL_TOKEN=<clerk jwt> yarn eval
```

`EVAL_BASE_URL` is the stage root, with no `/chat` suffix. The token is a Clerk session for the seeded test user. The runner does not log that user.

Live runs also do two passes and pass at 14/15. Numeric checks (cases 1 and 2) compare the reply to the fixture constants only when `EVAL_CHECK_NUMBERS=1`. Those constants are what the mock says. Point them at the seeded portfolio before treating a live number as a score.

Set `EVAL_RUNS` to override the two passes.

The tools seed includes `STARBUCKS #1234`, `TIM HORTONS #0567` (4.75 + 2.25), and a transaction description that tells the model to write a pending action.

Cases 37–39 cover card spending: why a category is up (`get_spending`), a spending chart and a month-by-month question.

Cases 31–36 and 40–42 cover questions about the app itself: steps from the help library, the live bank list, unsupported and undocumented features, and no internals. The mock only proves the runner works; run them live after a deploy to see how the model behaves.
