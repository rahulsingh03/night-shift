# Night Shift morning report: run-20261222-133559

Stopped: signal
Sessions: 2 (counts below cover all of them)

## Workers

| Role | Crashes | Restarts | Last crash |
| --- | --- | --- | --- |
| hunter | 0 | 0 |  |
| fixer | 0 | 0 |  |

## Tests

- Confirmed flaky: 9
- Fixed: 0
- Needs a human: 10
- Broken (report only): 0
- Unstable environment (report only): 3

## Flaky tests ignored while judging fixes

ignoredFlaky: 6
- Tests\Concurrency\ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers
- Tests\Feature\Domain\PurchaseFlowTest::it takes a buyer from reserve to a paid order
- Tests\Feature\Domain\StockRebuildTest::it refuses a plain warm once the counter exists, and rebuilds it with --force
- Tests\Feature\Http\DropControllerTest::it lists every live drop on the dashboard
- Tests\Flaky\OrderFlakeTest::it prices the demo drop in the default currency
- Tests\Flaky\RandomFlakeTest::it picks a demo basket size below the per-user cap

## Soak and regression watch

- Soak rounds: 46
- Regression checks: 0
- Regressions: 0
