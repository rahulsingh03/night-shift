# Night Shift morning report: run-20261222-151252

Stopped: worker_exhausted
**Run failed:** reason=worker_exhausted role=fixer crashed 6 times in 10 min (max 5)
Sessions: 1 (counts below cover all of them)

## Workers

| Role | Crashes | Restarts | Last crash |
| --- | --- | --- | --- |
| hunter | 0 | 0 |  |
| fixer | 6 | 5 |     at async promptCacheHttpError (file:///Users/devrahul/programs/night-shift/node_modules/@future-agi/omega-core/dist/prompt-cache.js:139:19)     at async ChatCompletionsCompatibleProvider.chatCompletionEvents (file:///Users/devrahul/programs/night-shift/node_modules/@future-agi/omega-core/dist/models.js:814:68)     at async ChatCompletionsCompatibleProvider.stream (file:///Users/devrahul/programs/night-shift/node_modules/@future-agi/omega-core/dist/models.js:800:13)     at async runBudgetedSt |

## Tests

- Confirmed flaky: 0
- Fixed: 0
- Needs a human: 0
- Broken (report only): 0
- Unstable environment (report only): 0

## Flaky tests ignored while judging fixes

ignoredFlaky: 0

## Soak and regression watch

- Soak rounds: 0
- Regression checks: 0
- Regressions: 0
