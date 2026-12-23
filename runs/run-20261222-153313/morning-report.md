# Night Shift morning report: run-20261222-153313

Stopped: model_key_rejected
**Run failed:** reason=model_key_rejected role=hunter openrouter rejected the API key (HTTP 401): OPENROUTER_API_KEY is missing, wrong or revoked
Sessions: 1 (counts below cover all of them)

## Workers

| Role | Crashes | Restarts | Last crash |
| --- | --- | --- | --- |
| hunter | 1 | 0 | openrouter rejected the API key (HTTP 401): OPENROUTER_API_KEY is missing, wrong or revoked; see the worker_halted event |
| fixer | 0 | 0 |  |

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
