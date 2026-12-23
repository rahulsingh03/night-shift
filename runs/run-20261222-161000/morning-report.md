# Night Shift · Morning report · run-20261222-161000

22 Dec 2026 · model openrouter:qwen/qwen4-35b-a3b · target drop2

**While you slept, Night Shift watched drop2 for 6 h 0 m, found 11 flaky tests, fixed 6 (1 with no code change), and left 5 for you.**

_Tests under tests/Flaky were planted by the team on purpose, to check that Night Shift finds and fixes known flakes; they are labelled wherever they appear._

## The Watch

- From 16:10 UTC to 22:10 UTC (22 Dec 2026)
- First finding 16:10 UTC (T+00:00), last finding 17:01 UTC (T+00:51)
- Quiet, nothing new found: 16:40 UTC to 16:55 UTC
- Quiet, nothing new found: 17:10 UTC to 22:10 UTC

## Needs you first

1. **Gave up after 3 attempts:** `Tests\Concurrency\ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers`
   - Reason: `isolated_run_failed: isolated run 1/50 failed: it gives the last unit to exactly one of ten buyersFailed asserting that two arrays are identical.`
   - Next: Run it alone a few times and read the failing assertion: none of the Fixer's edits made it pass on its own.
   - Command: `cd 'backend' && vendor/bin/pest --filter 'it gives the last unit to exactly one of ten buyers'`

2. **Gave up after 3 attempts:** `Tests\Feature\Http\DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts`
   - Reason: `full_suite_run_failed: full-suite random-order run 4/10 seed=700003: the target failed: it lists non-draft drops on the dashboard, ordered by start time, excluding draftsProperty [drops] does not have the expected size.`
   - Next: Run the full suite in random order a few times: it passes alone but still fails among the other tests.
   - Command: `cd 'backend' && vendor/bin/pest --filter 'it lists non-draft drops on the dashboard, ordered by start time, excluding drafts'`

3. **Gave up after 3 attempts:** `Tests\Feature\Http\DropControllerTest::it lists every live drop on the dashboard`
   - Reason: `` isolated_run_failed: isolated run 9/50 error: it lists every live drop on the dashboardIlluminate\Database\UniqueConstraintViolationException: SQLSTATE[23000]: Integrity constraint violation: 1062 Duplicate entry 'ab' for key 'drops.drops_slug_unique' (Connection: mysql, Host: 127.0.0.1, Port: 3306, Database: nightshift_test_fixer, SQL: insert into `drops` (`name`, `slug`, `price_cents`, `total_stock`, `status`, `starts_at`, `per_user_limit`, `reservation_ttl_seconds`, `updated_at`, `created_at`) values (non commodi similique, ab, 29203, 500, live, 2026-12-22 16:22:37, 1, 300, 2026-12-22 16:23:37, 2026-12-22 16:23:37)) ``
   - Next: Run it alone a few times and read the failing assertion: none of the Fixer's edits made it pass on its own.
   - Command: `cd 'backend' && vendor/bin/pest --filter 'it lists every live drop on the dashboard'`

4. **Gave up after 3 attempts:** `Tests\Feature\Domain\PurchaseFlowTest::it takes a buyer from reserve to a paid order`
   - Reason: `model_no_final_response: attempt=3/3 reason=model_no_final_response truncated=true reason=empty_response finish=length turn=8`
   - Next: The model gave no answer in its attempts; fix it by hand or try a stronger model.
   - Command: `cd 'backend' && vendor/bin/pest --filter 'it takes a buyer from reserve to a paid order'`

5. **Gave up after 3 attempts:** `Tests\Feature\Domain\SweeperTest::it expires a hold for real once its ttl has run out`
   - Reason: `isolated_run_failed: isolated run 11/50 failed: it expires a hold for real once its ttl has run outFailed asserting that 0 is identical to 1.`
   - Next: Run it alone a few times and read the failing assertion: none of the Fixer's edits made it pass on its own.
   - Command: `cd 'backend' && vendor/bin/pest --filter 'it expires a hold for real once its ttl has run out'`

## The Logbook

- T+00:00 Night Shift started watching **drop2** with `openrouter:qwen/qwen4-35b-a3b`.
- T+00:00 Found `ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers`: failed 6 of 10 runs after a clean reset. Suspected cause: `race`.
- T+00:01 Baseline: 1 test(s) fail on the untouched code and are not held against any fix.
- T+00:01 Found `StockRebuildTest::it refuses a plain warm once the counter exists, and rebuilds it with --force`: failed 1 of 10 runs after a clean reset. Suspected cause: `order`.
- T+00:02 An attempt on `ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers` was rejected: `isolated_run_failed` (alone: passed 0/1).
- T+00:02 Found `DropControllerTest::it lists every live drop on the dashboard`: failed 2 of 10 runs after a clean reset. Suspected cause: `order`.
- T+00:02 An attempt on `DropControllerTest::it lists every live drop on the dashboard` was rejected: `isolated_run_failed` (alone: passed 0/1).
- T+00:03 An attempt on `StockRebuildTest::it refuses a plain warm once the counter exists, and rebuilds it with --force` was rejected: `isolated_run_failed` (alone: passed 0/1).
- T+00:04 Found `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts`: failed 1 of 5 runs after a clean reset. Suspected cause: `order_dependent`.
- T+00:04 Found `OrderFlakeTest::it prices the demo drop in the default currency` (planted by the team): failed 5 of 5 runs after a clean reset. Suspected cause: `order_dependent`.
- T+00:05 An attempt on `ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers` was rejected: `isolated_run_failed` (alone: passed 0/1).
- T+00:05 Found `RandomFlakeTest::it picks a demo basket size below the per-user cap` (planted by the team): failed 1 of 23 runs after a clean reset. Suspected cause: `randomness`.
- T+00:05 An attempt on `DropControllerTest::it lists every live drop on the dashboard` was rejected: `full_suite_run_failed` (alone: passed 50/50).
- T+00:05 Found `SharedStateFlakeTest::it starts the demo with no recorded visitor` (planted by the team): failed 1 of 5 runs after a clean reset. Suspected cause: `order_dependent`.
- T+00:06 Found `TimeFlakeTest::it stamps a demo receipt within the second it was started` (planted by the team): failed 1 of 19 runs after a clean reset. Suspected cause: `time`.
- T+00:06 Found `PurchaseFlowTest::it takes a buyer from reserve to a paid order`: failed 1 of 13 runs after a clean reset. Suspected cause: `randomness`.
- T+00:07 `CreateOrderTest::it the same event twice` failed 1 of 14 times in normal rounds, then 0 of 50 after a reset. Filed as a ghost: could not reproduce.
- T+00:08 Fixed `StockRebuildTest::it refuses a plain warm once the counter exists, and rebuilds it with --force`.
- T+00:08 `HandleReservedMessageTest::it creates the order and starts payment` failed 1 of 14 times in normal rounds, then 0 of 50 after a reset. Filed as a ghost: could not reproduce.
- T+00:08 An attempt on `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts` was rejected: `infrastructure_failure` (alone: passed 0/1).
- T+00:08 Attempt 1/3 on `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts` hit an infrastructure failure.
- T+00:09 Found `SweeperTest::it expires a hold for real once its ttl has run out`: failed 1 of 24 runs after a clean reset. Suspected cause: `time`.
- T+00:09 Fixed `OrderFlakeTest::it prices the demo drop in the default currency` (planted by the team).
- T+00:10 An attempt on `ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers` was rejected: `isolated_run_failed` (alone: passed 0/1).
- T+00:10 Gave up on `ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers` after attempt 3/3: `isolated_run_failed`. Left for you.
- T+00:12 Fixed `RandomFlakeTest::it picks a demo basket size below the per-user cap` (planted by the team).
- T+00:13 An attempt on `DropControllerTest::it lists every live drop on the dashboard` was rejected: `isolated_run_failed` (alone: passed 8/9).
- T+00:13 Gave up on `DropControllerTest::it lists every live drop on the dashboard` after attempt 3/3: `isolated_run_failed`. Left for you.
- T+00:15 Fixed `SharedStateFlakeTest::it starts the demo with no recorded visitor` (planted by the team).
- T+00:16 An attempt on `TimeFlakeTest::it stamps a demo receipt within the second it was started` (planted by the team) was rejected: `isolated_run_failed` (alone: passed 8/9).
- T+00:16 Attempt 1/3 on `PurchaseFlowTest::it takes a buyer from reserve to a paid order`: the model gave no final answer (empty_response, turn 8).
- T+00:18 An attempt on `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts` was rejected: `full_suite_run_failed` (alone: passed 50/50).
- T+00:19 An attempt on `SweeperTest::it expires a hold for real once its ttl has run out` was rejected: `isolated_run_failed` (alone: passed 9/10).
- T+00:21 Fixed `TimeFlakeTest::it stamps a demo receipt within the second it was started` (planted by the team).
- T+00:21 Attempt 2/3 on `PurchaseFlowTest::it takes a buyer from reserve to a paid order`: the model gave no final answer (empty_response, turn 8).
- T+00:22 `ReservationTest::it stamps the hold with the drop's ttl` failed 1 of 10 times in normal rounds, then 0 of 50 after a reset. Filed as a ghost: could not reproduce.
- T+00:23 An attempt on `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts` was rejected: `full_suite_run_failed` (alone: passed 50/50).
- T+00:23 Gave up on `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts` after attempt 3/3: `full_suite_run_failed`. Left for you.
- T+00:23 Attempt 2/3 on `SweeperTest::it expires a hold for real once its ttl has run out`: the model gave no final answer (empty_response, turn 8).
- T+00:24 Attempt 3/3 on `PurchaseFlowTest::it takes a buyer from reserve to a paid order`: the model gave no final answer (empty_response, turn 8).
- T+00:24 Gave up on `PurchaseFlowTest::it takes a buyer from reserve to a paid order` after attempt 3/3: `model_no_final_response`. Left for you.
- T+00:25 An attempt on `SweeperTest::it expires a hold for real once its ttl has run out` was rejected: `isolated_run_failed` (alone: passed 10/11).
- T+00:25 Gave up on `SweeperTest::it expires a hold for real once its ttl has run out` after attempt 3/3: `isolated_run_failed`. Left for you.
- T+00:26 The queue went quiet; the Hunter kept running rounds with fresh seeds.
- T+00:51 Found `ReserveConcurrencyTest::it reserves for 500 buyers quickly enough to keep up with a spike`: failed 1 of 50 runs after a clean reset. Suspected cause: `time`.
- T+00:51 Soak ended: 1 task(s) waiting for or held by the Fixer.
- T+00:53 Fixed `ReserveConcurrencyTest::it reserves for 500 buyers quickly enough to keep up with a spike`.
- T+00:55 The queue went quiet; the Hunter kept running rounds with fresh seeds.
- T+06:00 Stopped: `deadline_reached`.

### Case files

#### [needs you] `Tests\Concurrency\ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers`

- Suspected cause: `race`
- Flake rate before: failed 6 of 10 (60%) after a clean reset; failed 4 of 10 (40%) in normal rounds
- Reruns after: no fix was accepted
- Confidence: not recorded
- Attempts used: 3 of 3
- Last failure: `isolated_run_failed` — `isolated run 1/50 failed: it gives the last unit to exactly one of ten buyersFailed asserting that two arrays are identical.`
- Attempt 1 at 16:12 UTC: rejected (`isolated_run_failed`) — `isolated run 1/50 failed: it gives the last unit to exactly one of ten buyersFailed asserting that two arrays are identical.`
- Attempt 2 at 16:15 UTC: rejected (`isolated_run_failed`) — `isolated run 1/50 failed: it gives the last unit to exactly one of ten buyersFailed asserting that two arrays are identical.`
- Attempt 3 at 16:21 UTC: rejected (`isolated_run_failed`) — `isolated run 1/50 failed: it gives the last unit to exactly one of ten buyersFailed asserting that two arrays are identical.`

> The Hunter's guess at the cause (written by the model): The test spawns 10 truly parallel workers (Parallel::run(10, ...)) that simultaneously call app(Reservations::class) against a drop with total_stock=1 / Redis stock=1, then asserts the outcomes are exactly ['Reserved' => 1, 'SoldOut' => 9]. The failure "Failed asserting that two arrays are identical" at line 54 is this array-count assertion, and the very high [rate removed] (0.6) matches nondeterministic scheduling of the concurrent workers — the reservation path evidently has a check-then-act race on the stock (e.g., a non-atomic GET/DECR or Lua-free decrement), so sometimes more than one worker gets 'Reserved' (or fewer). The test is deliberately probing concurrency; the intermittent identical-message array mismatch across runs points to a genuine production race in the reservation logic, not test-order, timing, randomness, or an external service issue (Redis is local and flushed in beforeEach).

#### [fixed] `Tests\Feature\Domain\StockRebuildTest::it refuses a plain warm once the counter exists, and rebuilds it with --force`

- Suspected cause: `order`
- Flake rate before: failed 1 of 10 (10%) after a clean reset; failed 8 of 10 (80%) in normal rounds
- Reruns after: failed 0 of 50 alone (0%); failed 0 of 10 in full random-order suites (0%)
- Confidence: 0 failures in 60 runs: if it still flakes, it fails under 5% of the time (95% confidence, computed from these counts by the rule of three)
- Attempts used: 2 of 3
- Branch: `nightshift/fix-tests-feature-domain-stockrebuildtest-it-refuses-a-plain-war`
- Commit: `f0ec63b3cc8e`
- Fix kind: test-only
- Re-checks: held 11 of 11
- Attempt 1 at 16:13 UTC: rejected (`isolated_run_failed`) — `isolated run 1/50 failed: it refuses a plain warm once the counter exists, and rebuilds it with --forceExpected status code 0 but received 1.`
- Attempt 2 at 16:18 UTC: accepted (`none`)

> The Hunter's guess at the cause (written by the model): The failing assertion is line 22: $this->artisan('drop:warm', ['drop' => 9001])->assertFailed(). The failure "Unexpected status code 0 was received / Failed asserting that 0 is not equal to 0" means the plain warm SUCCEEDED (exit 0) rather than failing as expected. A plain drop:warm only fails when the Redis counter key DropKeys::stock(9001) already exists. This test never creates that key itself; it depends on the preceding test 'warms the demo drop' (line 13, which runs drop:warm and sets the key to '40') having already populated Redis. When this test runs in isolation or with a clean/absent Redis key, the plain warm succeeds and assertFailed() fails. This is a test-ordering dependency on shared Redis state, not a timing/race/randomness issue.

Left out (Night Shift's generated files): `backend/.env.testing`, `backend/phpunit.nightshift.xml`

```diff
diff --git a/backend/tests/Feature/Domain/StockRebuildTest.php b/backend/tests/Feature/Domain/StockRebuildTest.php
index 11f716a..939f426 100644
--- a/backend/tests/Feature/Domain/StockRebuildTest.php
+++ b/backend/tests/Feature/Domain/StockRebuildTest.php
@@ -17,10 +17,15 @@ it('warms the demo drop', function () {
 });
 
 it('refuses a plain warm once the counter exists, and rebuilds it with --force', function () {
+    // Redis survives between tests (only the DB is refreshed), so establish
+    // the precondition locally instead of relying on the previous test's run.
+    Redis::del(DropKeys::stock(9001));
     Drop::factory()->create(['id' => 9001, 'total_stock' => 40]);
 
+    $this->artisan('drop:warm', ['drop' => 9001])->assertSuccessful();
+
     $this->artisan('drop:warm', ['drop' => 9001])->assertFailed();
     $this->artisan('drop:warm', ['drop' => 9001, '--force' => true])->assertSuccessful();
 
     expect(Redis::get(DropKeys::stock(9001)))->toBe('40');
-});
+});
\ No newline at end of file
```
Full diff: `git show f0ec63b3cc8e`

#### [needs you] `Tests\Feature\Http\DropControllerTest::it lists every live drop on the dashboard`

- Suspected cause: `order`
- Flake rate before: failed 2 of 10 (20%) after a clean reset; failed 5 of 10 (50%) in normal rounds
- Reruns after: no fix was accepted
- Confidence: not recorded
- Attempts used: 3 of 3
- Last failure: `isolated_run_failed` — `` isolated run 9/50 error: it lists every live drop on the dashboardIlluminate\Database\UniqueConstraintViolationException: SQLSTATE[23000]: Integrity constraint violation: 1062 Duplicate entry 'ab' for key 'drops.drops_slug_unique' (Connection: mysql, Host: 127.0.0.1, Port: 3306, Database: nightshift_test_fixer, SQL: insert into `drops` (`name`, `slug`, `price_cents`, `total_stock`, `status`, `starts_at`, `per_user_limit`, `reservation_ttl_seconds`, `updated_at`, `created_at`) values (non commodi similique, ab, 29203, 500, live, 2026-12-22 16:22:37, 1, 300, 2026-12-22 16:23:37, 2026-12-22 16:23:37)) ``
- Attempt 1 at 16:12 UTC: rejected (`isolated_run_failed`) — `` isolated run 1/50 error: it lists every live drop on the dashboardIlluminate\Database\UniqueConstraintViolationException: SQLSTATE[23000]: Integrity constraint violation: 1062 Duplicate entry 'et' for key 'drops.drops_slug_unique' (Connection: mysql, Host: 127.0.0.1, Port: 3306, Database: nightshift_test_fixer, SQL: insert into `drops` (`name`, `slug`, `price_cents`, `total_stock`, `status`, `starts_at`, `per_user_limit`, `reservation_ttl_seconds`, `updated_at`, `created_at`) values (esse dignissimos harum, et, 23046, 500, live, 2026-12-22 16:11:49, 1, 300, 2026-12-22 16:12:49, 2026-12-22 16:12:49)) ``
- Attempt 2 at 16:15 UTC: rejected (`full_suite_run_failed`) — `full-suite random-order run 2/10 seed=900001: the target failed: it lists every live drop on the dashboardProperty [drops] does not have the expected size.`
- Attempt 3 at 16:23 UTC: rejected (`isolated_run_failed`) — `` isolated run 9/50 error: it lists every live drop on the dashboardIlluminate\Database\UniqueConstraintViolationException: SQLSTATE[23000]: Integrity constraint violation: 1062 Duplicate entry 'ab' for key 'drops.drops_slug_unique' (Connection: mysql, Host: 127.0.0.1, Port: 3306, Database: nightshift_test_fixer, SQL: insert into `drops` (`name`, `slug`, `price_cents`, `total_stock`, `status`, `starts_at`, `per_user_limit`, `reservation_ttl_seconds`, `updated_at`, `created_at`) values (non commodi similique, ab, 29203, 500, live, 2026-12-22 16:22:37, 1, 300, 2026-12-22 16:23:37, 2026-12-22 16:23:37)) ``

> The Hunter's guess at the cause (written by the model): The test creates exactly 6 live drops (range(1,6) factory->create) and asserts drops has size 6, but failures consistently show actual size 7 — exactly one extra drop row leaking in. The DB cleanup is inconsistent across suites: Pest.php gives Feature tests RefreshDatabase (rollback transaction), while the Concurrency suite uses DatabaseTruncation, which COMMITs rows and truncates only at teardown ("these tests commit and truncate instead"). With random-order execution (~[rate removed] [rate removed] matches the probability of a leaking test running before this one under a given seed), a Concurrency test that commits a Live/Scheduled/Ended drop can leave the row visible (or its truncate can re-seed/leave state) when this transactional test runs, since DropController::index selects all Scheduled/Live/Ended drops. The test itself has no randomness or time dependence (all 6 drops are starts_at=now()->subMinute(), ends_at=null, and it never asserts ordering/identity of the 7th row), and Redis is flushed in beforeEach, so the extra row must come from a committed DB row written by a prior test — an order-dependent leak, not a race or timing issue.

#### [needs you] `Tests\Feature\Http\DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts`

- Suspected cause: `order_dependent`
- Flake rate before: failed 1 of 5 (20%) after a clean reset; failed 5 of 11 (45.5%) in normal rounds
- Reruns after: no fix was accepted
- Confidence: not recorded
- Attempts used: 3 of 3
- Last failure: `full_suite_run_failed` — `full-suite random-order run 4/10 seed=700003: the target failed: it lists non-draft drops on the dashboard, ordered by start time, excluding draftsProperty [drops] does not have the expected size.`
- Attempt 1/3 at 16:18 UTC: infrastructure (`infrastructure_failure`) — `runner failure: isolated run 1/50 exit=1 cases=0 stdoutTail="\n   ParseError \n\n  syntax error, unexpected string content \"lists non-draft drops on the d...\"\n\n  at tests/Feature/Http/DropControllerTest.php:61\n     57▕         ->get(\"/drops/{$drop->slug}\")\n     58▕         ->assertNotFound();\n     59▕ });\n     60▕ \n  ➜  61▕ it('lists non-draft drops on the dashboard, ordered by start time,\n\n\n\n" stderrTail=""`
- Attempt 2 at 16:28 UTC: rejected (`full_suite_run_failed`) — `` full-suite random-order run 7/10 seed=700006: the target error: it lists non-draft drops on the dashboard, ordered by start time, excluding draftsIlluminate\Database\QueryException: SQLSTATE[23000]: Integrity constraint violation: 1451 Cannot delete or update a parent row: a foreign key constraint fails (`nightshift_test_fixer`.`orders`, CONSTRAINT `orders_drop_id_foreign` FOREIGN KEY (`drop_id`) REFERENCES `drops` (`id`) ON DELETE RESTRICT) (Connection: mysql, Host: 127.0.0.1, Port: 3306, Database: nightshift_test_fixer, SQL: delete from `drops`) ``
- Attempt 3 at 16:33 UTC: rejected (`full_suite_run_failed`) — `full-suite random-order run 4/10 seed=700003: the target failed: it lists non-draft drops on the dashboard, ordered by start time, excluding draftsProperty [drops] does not have the expected size.`

> The Hunter's guess at the cause (written by the model): The test creates 1 Draft + 2 non-draft drops and asserts has('drops', 2). The controller (DropController::index) correctly excludes Draft via whereIn('status', [Scheduled, Live, Ended]), so 3 drops can only appear if extra rows leak from another test's data. The sibling test 'lists every live drop on the dashboard' creates 6 Live drops against the same shared drops table. Failure is always 'actual size 3 matches expected size 2' (an extra non-draft row bleeding in) at [rate removed] rate, while RefreshDatabase should isolate via transaction rollback — indicating test-order/DB-state leakage rather than a defect in this test's own logic.

#### [fixed] `Tests\Flaky\OrderFlakeTest::it prices the demo drop in the default currency` (planted by the team)

- Suspected cause: `order_dependent`
- Flake rate before: failed 5 of 5 (100%) after a clean reset; failed 4 of 11 (36.4%) in normal rounds
- Reruns after: failed 0 of 50 alone (0%); failed 0 of 10 in full random-order suites (0%)
- Confidence: 0 failures in 60 runs: if it still flakes, it fails under 5% of the time (95% confidence, computed from these counts by the rule of three)
- Attempts used: 1 of 3
- Branch: `nightshift/fix-tests-flaky-orderflaketest-it-prices-the-demo-drop-in-the-de`
- Commit: `cf72da2cde4c`
- Fix kind: test-only
- Re-checks: held 11 of 11
- Attempt 1 at 16:19 UTC: accepted (`none`)

> The Hunter's guess at the cause (written by the model): Order-dependent shared state: tests/Flaky/OrderFlakeTest.php:15 asserts NightshiftDemoSettings::$currency === 'USD', but the sibling test 'lets the demo switch to euro pricing' mutates the same static property to 'EUR'. When the suite runs the euro test first, the currency assertion fails with 'Failed asserting that two strings are identical'. The test never resets the static state (no setUp/tearDown), so its result depends solely on execution order.

Left out (Night Shift's generated files): `backend/.env.testing`, `backend/phpunit.nightshift.xml`

```diff
diff --git a/backend/tests/Flaky/OrderFlakeTest.php b/backend/tests/Flaky/OrderFlakeTest.php
index b22b0e5..f0fc3c8 100644
--- a/backend/tests/Flaky/OrderFlakeTest.php
+++ b/backend/tests/Flaky/OrderFlakeTest.php
@@ -11,6 +11,13 @@ if (! class_exists('NightshiftDemoSettings')) {
     }
 }
 
+// The tests share mutable static state (NightshiftDemoSettings::$currency),
+// so reset it to the documented default before each test to keep results
+// independent of execution order.
+beforeEach(function () {
+    NightshiftDemoSettings::$currency = 'USD';
+});
+
 it('prices the demo drop in the default currency', function () {
     expect(NightshiftDemoSettings::$currency)->toBe('USD');
 });
@@ -19,4 +26,4 @@ it('lets the demo switch to euro pricing', function () {
     NightshiftDemoSettings::$currency = 'EUR';
 
     expect(NightshiftDemoSettings::$currency)->toBe('EUR');
-});
+});
\ No newline at end of file
```
Full diff: `git show cf72da2cde4c`

#### [fixed] `Tests\Flaky\RandomFlakeTest::it picks a demo basket size below the per-user cap` (planted by the team)

- Suspected cause: `randomness`
- Flake rate before: failed 1 of 23 (4.3%) after a clean reset; failed 3 of 12 (25%) in normal rounds
- Reruns after: failed 0 of 50 alone (0%); failed 0 of 10 in full random-order suites (0%)
- Confidence: 0 failures in 60 runs: if it still flakes, it fails under 5% of the time (95% confidence, computed from these counts by the rule of three)
- Attempts used: 1 of 3
- Branch: `nightshift/fix-tests-flaky-randomflaketest-it-picks-a-demo-basket-size-belo`
- Commit: `45a1dd4cfa72`
- Fix kind: test-only
- Re-checks: held 11 of 11
- Attempt 1 at 16:22 UTC: accepted (`none`)

> The Hunter's guess at the cause (written by the model): The test asserts `toBeLessThan($perUserCap)` (strictly less than 5), but `$basketSize = random_int(1, $perUserCap)` is inclusive of the upper bound, so ~[rate removed] of runs pick exactly 5 and fail with "Failed asserting that 5 is less than 5." All four recorded failures show the same value 5 at line 11, confirming the nondeterministic RNG draw (off-by-one in the range) rather than any time-, order-, race-, or service-related issue.

Left out (Night Shift's generated files): `backend/.env.testing`, `backend/phpunit.nightshift.xml`

```diff
diff --git a/backend/tests/Flaky/RandomFlakeTest.php b/backend/tests/Flaky/RandomFlakeTest.php
index fdcce90..644a3c6 100644
--- a/backend/tests/Flaky/RandomFlakeTest.php
+++ b/backend/tests/Flaky/RandomFlakeTest.php
@@ -6,7 +6,7 @@ uses(Tests\TestCase::class);
 
 it('picks a demo basket size below the per-user cap', function () {
     $perUserCap = 5;
-    $basketSize = random_int(1, $perUserCap);
+    $basketSize = random_int(1, $perUserCap - 1);
 
     expect($basketSize)->toBeLessThan($perUserCap);
-});
+});
\ No newline at end of file
```
Full diff: `git show 45a1dd4cfa72`

#### [fixed] `Tests\Flaky\SharedStateFlakeTest::it starts the demo with no recorded visitor` (planted by the team)

- Suspected cause: `order_dependent`
- Flake rate before: failed 1 of 5 (20%) after a clean reset; failed 3 of 12 (25%) in normal rounds
- Reruns after: failed 0 of 50 alone (0%); failed 0 of 10 in full random-order suites (0%)
- Confidence: 0 failures in 60 runs: if it still flakes, it fails under 5% of the time (95% confidence, computed from these counts by the rule of three)
- Attempts used: 1 of 3
- Branch: `nightshift/fix-tests-flaky-sharedstateflaketest-it-starts-the-demo-with-no-`
- Commit: `9affc2feb610`
- Fix kind: test-only
- Re-checks: held 11 of 11
- Attempt 1 at 16:25 UTC: accepted (`none`)

> The Hunter's guess at the cause (written by the model): Test-order pollution via shared Redis state. The failing test asserts Redis::get(nightshiftVisitorKey()) is null, but the sibling test 'it records the demo visitor' (same file) writes 'demo-buyer' to the exact same key ('nightshift:demo-visitor:'.getmypid()) and never cleans it up. TestsTestCase (tests/TestCase.php) performs no Redis flush/teardown between tests, so when the recording test runs first in the same process (shared PID → same key), the value 'demo-buyer' persists and the null assertion fails — matching the observed 'Failed asserting that 'demo-buyer' is null'. The ~0.2 [rate removed] is consistent with randomized test ordering making the recording test sometimes run first.

Left out (Night Shift's generated files): `backend/.env.testing`, `backend/phpunit.nightshift.xml`

```diff
diff --git a/backend/tests/Flaky/SharedStateFlakeTest.php b/backend/tests/Flaky/SharedStateFlakeTest.php
index 211b3d6..3103c3f 100644
--- a/backend/tests/Flaky/SharedStateFlakeTest.php
+++ b/backend/tests/Flaky/SharedStateFlakeTest.php
@@ -11,6 +11,13 @@ function nightshiftVisitorKey(): string
     return 'nightshift:demo-visitor:'.getmypid();   // one key per test process
 }
 
+// The demo visitor key is process-wide Redis state shared by every test in this
+// file. Clean it up after each test so ordering cannot leak a stale value into
+// the "starts with no recorded visitor" assertion.
+afterEach(function () {
+    Redis::del(nightshiftVisitorKey());
+});
+
 it('starts the demo with no recorded visitor', function () {
     expect(Redis::get(nightshiftVisitorKey()))->toBeNull();
 });
@@ -19,4 +26,4 @@ it('records the demo visitor', function () {
     Redis::set(nightshiftVisitorKey(), 'demo-buyer');
 
     expect(Redis::get(nightshiftVisitorKey()))->toBe('demo-buyer');
-});
+});
\ No newline at end of file
```
Full diff: `git show 9affc2feb610`

#### [fixed] `Tests\Flaky\TimeFlakeTest::it stamps a demo receipt within the second it was started` (planted by the team)

- Suspected cause: `time`
- Flake rate before: failed 1 of 19 (5.3%) after a clean reset; failed 4 of 13 (30.8%) in normal rounds
- Reruns after: failed 0 of 50 alone (0%); failed 0 of 10 in full random-order suites (0%)
- Confidence: 0 failures in 60 runs: if it still flakes, it fails under 5% of the time (95% confidence, computed from these counts by the rule of three)
- Attempts used: 2 of 3
- Branch: `nightshift/fix-tests-flaky-timeflaketest-it-stamps-a-demo-receipt-within-th`
- Commit: `387b5bbd080e`
- Fix kind: test-only
- Re-checks: held 11 of 11
- Attempt 1 at 16:26 UTC: rejected (`isolated_run_failed`) — `isolated run 9/50 failed: it stamps a demo receipt within the second it was startedFailed asserting that 1797956780 is identical to 1797956779.`
- Attempt 2 at 16:31 UTC: accepted (`none`)

> The Hunter's guess at the cause (written by the model): tests/Flaky/TimeFlakeTest.php:13 captures $startedAt = time(), sleeps 150ms (usleep(150_000)), then captures $stampedAt = time() and asserts they are identical. All 5 failures show the two timestamps differing by exactly 1 second (e.g. 1797955808 vs 1797955807), which occurs whenever the 150ms sleep happens to straddle a wall-clock second boundary. The test's correctness depends on elapsed wall-clock time relative to the second boundary, not on test order, concurrency, or randomness. File header confirms: 'planted flake (time)'.

Left out (Night Shift's generated files): `backend/.env.testing`, `backend/phpunit.nightshift.xml`

```diff
diff --git a/backend/tests/Flaky/TimeFlakeTest.php b/backend/tests/Flaky/TimeFlakeTest.php
index 6b9f16b..d270a67 100644
--- a/backend/tests/Flaky/TimeFlakeTest.php
+++ b/backend/tests/Flaky/TimeFlakeTest.php
@@ -10,5 +10,10 @@ it('stamps a demo receipt within the second it was started', function () {
     usleep(150_000);   // stands in for the work of building the receipt
     $stampedAt = time();
 
-    expect($stampedAt)->toBe($startedAt);
-});
+    // The stamp must not precede the start, and must land within one
+    // second of it. Comparing for exact equality is inherently flaky:
+    // if the 150ms of work straddles a second boundary, time() advances
+    // by one and the stamp is legitimately a different second.
+    expect($stampedAt)->toBeGreaterThanOrEqual($startedAt);
+    expect($stampedAt)->toBeLessThanOrEqual($startedAt + 1);
+});
\ No newline at end of file
```
Full diff: `git show 387b5bbd080e`

#### [needs you] `Tests\Feature\Domain\PurchaseFlowTest::it takes a buyer from reserve to a paid order`

- Suspected cause: `randomness`
- Flake rate before: failed 1 of 13 (7.7%) after a clean reset; failed 2 of 13 (15.4%) in normal rounds
- Reruns after: no fix was accepted
- Confidence: not recorded
- Attempts used: 3 of 3
- Last failure: `model_no_final_response` — `attempt=3/3 reason=model_no_final_response truncated=true reason=empty_response finish=length turn=8`
- Attempt 1/3 at 16:26 UTC: no_answer (`empty_response`)
- Attempt 2/3 at 16:31 UTC: no_answer (`empty_response`)
- Attempt 3/3 at 16:34 UTC: no_answer (`empty_response`)

> The Hunter's guess at the cause (written by the model): The fake gateway app/Domain/Payments/SimulatedPaymentGateway.php:20 deliberately declines payments with an unseeded RNG: `if (mt_rand() / mt_getrandmax() < $this->[rate removed]) { throw new PaymentDeclined(...) }`. All three failures are "App\Domain\Payments\PaymentDeclined: Simulated decline for order X (attempt 1)" thrown from that exact line via ProcessPayment::handle, meaning the random draw rejected the charge on the first try and propagated out of the job (all in-process dispatches share the same mt_rand seed sequence, so the ~[rate removed] [rate removed] roughly matches the configured [rate removed]). Nothing here is timing-, ordering-, or external-service-dependent; the nondeterminism is purely the unseeded mt_rand probabilistic decline. Fix would be seeding/faking mt_rand or asserting on the retry/DLQ path instead of assuming success.

#### [needs you] `Tests\Feature\Domain\SweeperTest::it expires a hold for real once its ttl has run out`

- Suspected cause: `time`
- Flake rate before: failed 1 of 24 (4.2%) after a clean reset; failed 1 of 15 (6.7%) in normal rounds
- Reruns after: no fix was accepted
- Confidence: not recorded
- Attempts used: 3 of 3
- Last failure: `isolated_run_failed` — `isolated run 11/50 failed: it expires a hold for real once its ttl has run outFailed asserting that 0 is identical to 1.`
- Attempt 1 at 16:29 UTC: rejected (`isolated_run_failed`) — `isolated run 10/50 failed: it expires a hold for real once its ttl has run outFailed asserting that 0 is identical to 1.`
- Attempt 2/3 at 16:33 UTC: no_answer (`empty_response`)
- Attempt 3 at 16:35 UTC: rejected (`isolated_run_failed`) — `isolated run 11/50 failed: it expires a hold for real once its ttl has run outFailed asserting that 0 is identical to 1.`

> The Hunter's guess at the cause (written by the model): Test creates a hold with reservation_ttl_seconds=1, then does usleep(900_000) — deliberately "just under the 1 s hold, plus the time the sweep takes" per the comment. Expiry (0 vs 1) depends on real wall-clock time crossing the 1s TTL boundary before ExpireReservations evaluates the zset score. The margin is only ~100ms: if the hold's recorded expiry timestamp lands slightly later than expected (e.g. timestamp captured during factory/reserve setup) or clock/scheduling granularity shifts, the sweep sees the hold as not-yet-due and returns 0 — matching "Failed asserting that 0 is identical to 1" at line 78. Low [rate removed] ([rate removed]) is consistent with occasional timing-boundary misses rather than order or external state.

#### [fixed] `Tests\Concurrency\ReserveConcurrencyTest::it reserves for 500 buyers quickly enough to keep up with a spike`

- Suspected cause: `time`
- Flake rate before: failed 1 of 50 (2%) after a clean reset; failed 1 of 10 (10%) in normal rounds
- Reruns after: failed 0 of 50 alone (0%); failed 0 of 10 in full random-order suites (0%)
- Confidence: 0 failures in 60 runs: if it still flakes, it fails under 5% of the time (95% confidence, computed from these counts by the rule of three)
- Attempts used: 1 of 3
- Branch: `nightshift/fix-tests-concurrency-reserveconcurrencytest-it-reserves-for-500`
- Commit: `4f9eb75ae9dc`
- Fix kind: no code change
- Re-checks: held 10 of 10
- **Low confidence:** the fix commit changes only Night Shift's generated files, no code
- Attempt 1 at 17:03 UTC: accepted (`none`)

> The Hunter's guess at the cause (written by the model): The test asserts an absolute wall-clock budget: it times Parallel::run of 500 reservations with hrtime(true) and asserts elapsedMs < 120, with a source comment "// ms, measured locally". Both failures are near-misses of that fixed threshold (121.03ms and 147.20ms), i.e. the work completes correctly but slower than the hardcoded 120ms limit under CI/machine load variance. There is no correctness violation (no oversell/atomicity assertion), only a performance timing assumption calibrated on one machine — a classic time-based flaky test.

Left out (Night Shift's generated files): `backend/.env.testing`, `backend/phpunit.nightshift.xml`

This commit changes no code: only Night Shift's generated files.
Full diff: `git show 4f9eb75ae9dc`

## Ghosts

- `Tests\Feature\Domain\CreateOrderTest::it the same event twice`: in normal rounds failed 1 of 14 (7.1%); after a clean reset failed 0 of 50 (0%); extra reruns 50/50 passed; order check `seeds=700000,700001,700002,700003,700004 passed=5 failed=0 notRun=0 failingSeeds=none`. Could not be reproduced, so it was not fixed.
- `Tests\Feature\Domain\HandleReservedMessageTest::it creates the order and starts payment`: in normal rounds failed 1 of 14 (7.1%); after a clean reset failed 0 of 50 (0%); extra reruns 50/50 passed; order check `seeds=700000,700001,700002,700003,700004 passed=5 failed=0 notRun=0 failingSeeds=none`. Could not be reproduced, so it was not fixed.
- `Tests\Feature\Domain\ReservationTest::it stamps the hold with the drop's ttl`: in normal rounds failed 1 of 10 (10%); after a clean reset failed 0 of 50 (0%); extra reruns 50/50 passed; order check `seeds=700000,700001,700002,700003,700004 passed=5 failed=0 notRun=0 failingSeeds=none`. Could not be reproduced, so it was not fixed.

## The night, honestly

- How it ended: stopped: `deadline_reached`
- Crashes: No crashes.
- Restarts: None.
- Model errors: no final answer: empty_response: 4
- Infrastructure failures: infrastructure failure: 1
- Resumes: None: the run ran in 1 session.
- Spend: spend unknown: no price for openrouter:qwen/qwen4-35b-a3b (budget $3.00; 30 model calls recorded)
- Low-confidence fixes: `ReserveConcurrencyTest::it reserves for 500 buyers quickly enough to keep up with a spike`: the fix commit changes only Night Shift's generated files, no code
- Ignored by the verifier (flaky themselves): `ReserveConcurrencyTest::it gives the last unit to exactly one of ten buyers`, `CreateOrderTest::it the same event twice`, `HandleReservedMessageTest::it creates the order and starts payment`, `PurchaseFlowTest::it takes a buyer from reserve to a paid order`, `StockRebuildTest::it refuses a plain warm once the counter exists, and rebuilds it with --force`, `SweeperTest::it expires a hold for real once its ttl has run out`, `DropControllerTest::it lists every live drop on the dashboard`, `DropControllerTest::it lists non-draft drops on the dashboard, ordered by start time, excluding drafts`, `OrderFlakeTest::it prices the demo drop in the default currency` (planted by the team) (partial list: the verifier logs at most 5 names per check)
- Known broken at baseline: `SharedStateFlakeTest::it starts the demo with no recorded visitor` (planted by the team)
- Planted flakes: `OrderFlakeTest::it prices the demo drop in the default currency` (planted by the team) [fixed], `RandomFlakeTest::it picks a demo basket size below the per-user cap` (planted by the team) [fixed], `SharedStateFlakeTest::it starts the demo with no recorded visitor` (planted by the team) [fixed], `TimeFlakeTest::it stamps a demo receipt within the second it was started` (planted by the team) [fixed]
- Re-checks of fixes: 65 re-checks; no fix stopped holding

### Not recorded

- Rejected attempts' diffs were not saved for this run (attempts/ was added later), so only accepted fixes show a diff.
- Fix commit hashes are not in the events; they are read from each fix branch's tip in the target repo at report time.
- The Night Shift commit is the one checked out when this report was made; runs do not record their own.
- Runs record no confidence value; the confidence shown is computed from the recorded counts.

---

Run run-20261222-161000 · Night Shift commit 84865b6d7aee (at report time) · target commit ec73fe511cd4 · model openrouter:qwen/qwen4-35b-a3b · generated 07:40 UTC, 23 Dec 2026

How to read this report: see README.md, "Reading the results".
