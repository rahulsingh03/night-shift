# Night Shift: Flaky Test Hunter

An unattended team of [Omega](https://github.com/future-agi/omega) agents that spends a long
night working on a separate target repo (named by `TARGET_REPO_PATH`): hunting flaky tests,
confirming them with repeated runs, fixing them, proving every fix with code (never with the
model's own say-so), and leaving a timestamped, append-only run log. The target's stack is a
configuration choice (`TARGET_ADAPTER`, see below), not a code change: **Drop** (Laravel/Pest) is
the first supported target and the one every milestone below was built and tested against, with a
pytest adapter and a generic-command adapter for any other stack (see `src/adapters/`).

This repo is independent of the target repo. Night Shift never edits Drop's main checkout or its
`.env`; all work happens in isolated `git worktree`s under `.work/<role>`.

## Status

**M1 (Foundation), M2 (Hunter), M3 (Fixer + Verifier) and M4 (Supervisor, resume, pull-the-plug)
are all built and tested.**

## Judges: start here

The doctor checks everything a run needs and says how to fix whatever is missing. It starts no run,
but makes one tiny model call to prove the key works (none in fake-model mode).

```bash
npm install
cp .env.example .env                        # then replace the placeholders
npm run nightshift:doctor                   # add "-- --fake-model" to skip the model key and call
npm run nightshift -- --fake-model          # a first run with no model calls and no spend
```

Night Shift needs its own MySQL user, able to touch only its own test databases
(`nightshift_test_hunter` and `nightshift_test_fixer`, which it creates itself). As a MySQL admin:

```sql
CREATE USER 'nightshift'@'%' IDENTIFIED BY 'choose-a-password';
GRANT ALL PRIVILEGES ON `nightshift\_test\_%`.* TO 'nightshift'@'%';
```

Put the same name and password in `NIGHTSHIFT_DB_USERNAME` and `NIGHTSHIFT_DB_PASSWORD`. The host is
`'%'` because a MySQL in Docker sees connections from your machine as coming from another address;
for a MySQL installed directly on it, use `'localhost'` and `'127.0.0.1'` instead.

## Running it

```bash
npm run typecheck
npm test                       # unit tests + coverage (lcov written to coverage/)
npm run lint

npm run nightshift                              # start a new run
npm run nightshift -- --fake-model              # start a run with no model calls, no spend
npm run nightshift -- --resume <run-id>         # continue a run after a crash or a stop
bash scripts/pull-the-plug.sh [wait-seconds]    # kill -9 everything, resume, verify, PASS/FAIL
```

A resumed run keeps the model, fake-model mode, budget (`MAX_USD`) and hours (`RUN_HOURS`) saved in its
`run.json`. If a flag, the shell or `.env` now says something different, `--resume` refuses and names
the difference; add `--override-model` to switch all of them to the current values.

Every run's state lives under `runs/<run-id>/`: `run.json` (the run record: deadline, budget,
status), `events.jsonl` (the append-only log), `queue.sqlite` (the task database, shared by both
roles), `hunter-tallies.sqlite` (Hunter's pass/fail counts, separate so `QueueStore` stays the only
writer of the task table), and `spend.jsonl` (the cross-process spend ledger).

## Architecture

| Module | Responsibility |
| --- | --- |
| **M1 — Foundation** | |
| `src/queue/QueueStore.ts` | The only module that writes the task database. Atomic claim-with-lease so a dead worker's task is recoverable; state machine `candidate -> confirmed_flaky -> fixing -> fixed \| needs_human`, plus `candidate -> broken` (report only). |
| `src/events/EventLog.ts` | Append-only JSONL run log at `runs/<run-id>/events.jsonl`, with a 60s heartbeat and truncation so no event carries full suite output. The test command is logged once per role at startup (`round_template`); each round then logs only its mode, seed, test and result. |
| `src/events/humanLog.ts` | `runs/night-shift.log`, the short log for people, shared by all runs: findings, task state changes, crashes, restarts, run starts/resumes/stops, and one `status` line every 15 minutes. Individual rounds are only in `events.jsonl`. |
| `src/workspace/isolation.ts` | Creates one `git worktree` per role, pinned to the same base commit, each with its own `.env.testing`, a generated `phpunit.nightshift.xml` (strips the target's own hardcoded DB/Redis overrides so isolation actually takes effect), and a `vendor/` symlink back to the target (no per-worktree `composer install`). Idempotent: a `--resume` reuses an existing worktree instead of recreating it. |
| `src/config/env.ts` | Reads every setting from the environment. Nothing is hardcoded. |
| **M2 — Hunter** | |
| `src/testrunner/PestRunner.ts`, `junit.ts` | Runs the target's test suite (random order, or one test by filter) with a timeout on every call, and parses PHPUnit's own `--log-junit` XML rather than its colored terminal text; `junit.ts`'s parser is plain JUnit XML, so every adapter below reuses it unchanged. |
| **Stack adapters** (`src/adapters/`) | `TestFrameworkAdapter`: `detect`, `setup`, `run` (returning per-test results), `isolationEnv`, `cheatPatterns`. Hunter, Fixer and the Verifier depend only on this interface, never on one stack's runner directly. `PestAdapter` wraps `PestRunner` (Drop's own stack); `PytestAdapter` runs `pytest --junitxml=...` (Hunter/Verifier work end-to-end; the Fixer's PSR-4 file lookup is still PHP-specific, so fixing a confirmed-flaky Python test currently reports `no_source_file`); `GenericCommandAdapter` runs an operator-supplied shell command template (`TARGET_TEST_COMMAND`) and reads back JUnit XML it wrote. `selectAdapter.ts` picks one from `TARGET_ADAPTER` (`auto` detects Pest, then pytest, then — only if configured — generic). |
| `src/hunter/classify.ts` | The brief's plain-code rule: 10+ rounds, at least one pass and one fail -> flaky; all-fail -> broken (report only); all-pass -> ignore. A suspected test that then only ever passes alone is run in 5 full suites with fixed seeds: failing there makes it `order_dependent`, a kind of flaky that is enqueued the same way. |
| `src/hunter/HunterTallyStore.ts` | Durable per-test pass/fail counts and a bounded sample of failure messages, kept outside the task table so `QueueStore` stays its only writer. |
| `src/hunter/HunterAgent.ts` | The LLM step: after a test is confirmed flaky, reads the evidence and writes a hypothesis (category + notes). `RealHunterAgent` calls a real model through Omega's `runAgent`, offered `read_file`, `run_tests` (both sandboxed to Hunter's own worktree) and the one `queue_recordHypothesis` tool — Hunter has no write tool at all. `FakeHunterAgent` is the `--fake-model` stand-in. |
| `src/hunter/huntLoop.ts` | The loop: a full-suite round with a fresh seed, then isolated reruns of the tests closest to a verdict. Never sleeps to fill time; a cycle with nothing to confirm still did real work. A cycle whose adapter call is an infrastructure failure (see below) is never treated as a round: it backs off exponentially, and halts the worker for good — a `worker_halted` event, never restarted by the supervisor — after 5 in a row (3 for database/Redis connectivity). Only the environment, or the whole suite not running, counts; a failure tied to one test does not, and any real test run resets the count. Every cycle is also floored at 1s apart, so even an instantly-failing runner cannot hot-loop. |
| `src/hunter/soak.ts` | The 15-minute `status` line (rounds, cycles, new findings, time since the last one), saying so when nothing new was found; and the soak phase: after 10 rounds in a row with no task changing state and nothing waiting for the Fixer, the same rounds go on (a new seed each) until the Fixer has work again. |
| `src/testrunner/infrastructureFailure.ts` | `isInfrastructureFailure()`: exit code -1 (a spawn error or a timeout kill) or zero parsed cases means the target framework never actually ran its tests — nothing was learned about any test's flakiness, so this must never reach `classify()`'s round tally. `isTestNotFound()`: "No tests found" for a single test is about that test, not the infrastructure. |
| **M3 — Fixer + Verifier** | |
| `src/workspace/gitOps.ts` | Branch/commit/reset helpers: `nightshift/fix-<slug>`, abandon-and-recreate on a failed attempt, never touching Drop's main branch. |
| `src/fixer/classFilePath.ts` | Resolves a test's class name to its source file by PSR-4, so the Verifier can diff the test without any extra stored state. |
| `src/verifier/diffGuard.ts` | Plain-code cheat detection: rejects a "fix" that only deletes/skips the test, removes an assertion, or adds a `sleep()`/retry to mask flakiness instead of fixing it. |
| `src/verifier/Verifier.ts` | The plain-code gate, never the agent's own say-so: the diff guard, then 50 isolated runs and 10 full-suite random-order runs. The target is judged on its own: it must pass in every full-suite run (`targetPassed=n/10`). Other tests' failures don't count when the test has a failure history in this run: a failure in the Hunter's tallies, any queue state past `candidate`, or `known_broken` (`ignoredFlaky`, recomputed at every run because the Hunter keeps finding tests). A failure of any other test is a regression, `new_failure_outside_history`, naming it. A run where the target errored or did not run is retried once with the same seed (`targetRuns=[error>passed]`); errored twice is `target_errored`. Every attempt that changed something leaves its diff in `runs/<run-id>/attempts/`. |
| `src/fixer/FixerAgent.ts` | `RealFixerAgent` edits the worktree with `read_file`/`write_file` (sandboxed; refuses `.git/`, `vendor/`, `node_modules/`, any `.env*`) and `run_tests`; "done" is just the agent's turn ending — verification is entirely the Verifier's job. `FakeFixerAgent` is the `--fake-model` stand-in (edits nothing; the Verifier correctly rejects the unchanged file). |
| `src/fixer/runFixer.ts` | Orchestrates one attempt: claim -> branch -> Fixer agent -> Verifier -> commit + `fixed` on pass, or abandon the branch and either retry (`confirmed_flaky`) or `needs_human` once `MAX_FIX_ATTEMPTS` (3) is reached. Every attempt starts at the pinned commit with a rebuilt `phpunit.nightshift.xml`. A test that cannot be found goes straight to `needs_human`. |
| `src/fixer/fixLoop.ts`, `infrastructureGate.ts` | The Fixer worker's loop. In an outage (database, Redis or test binary unavailable) the task keeps its attempt and nothing is claimed until the services answer: `fixer_waiting_for_infrastructure`, at most once a minute, with backoff up to 60s. An infrastructure failure tied to one task (a timeout, or connection errors in its output while the services are up) uses its attempts. |
| `src/fixer/regressionWatch.ts` | While the Fixer has nothing to fix, re-checks each `fixed` task every 30 minutes on its fix branch (20 isolated + 3 random-order full-suite runs). A fix that no longer holds is logged as `regression_detected` and moved to `needs_human`. |
| **M4 — Supervisor** | |
| `src/supervisor/RunStore.ts` | `runs/<run-id>/run.json`: `RUN_HOURS` is an allowance of *active* time. Active seconds are saved on every supervisor poll and on stop; `--resume` sets the deadline to now + the hours left, so time spent stopped is not charged. With none left, a resume stops at once with `deadline_reached`. |
| `src/supervisor/spendLedger.ts` | A cross-process, append-only USD ledger (Hunter and Fixer are separate OS processes, so no in-memory counter can see both). Priced with Omega's own `priceTokensUsd` against its built-in table; an unpriced model contributes `$0` and is marked `priced: false`, never a guessed number. |
| `src/supervisor/Supervisor.ts` | Spawns Hunter and Fixer as separate processes with distinct worker ids, restarts a crashed one with exponential backoff, logging `worker_crashed` (role, exit code, redacted last error) and `worker_restarted` (restart count, backoff) to `events.jsonl` and `runs/night-shift.log`; a role that crashes more than 5 times in 10 minutes fails the run (`run_failed`). Each run ends with `runs/<run-id>/morning-report.md` counting crashes and restarts per role, and stops everything — `SIGTERM` then `SIGKILL` after a grace period — once the run's deadline or spend cap is reached, with the reason logged and persisted. |
| `src/cli/nightshift.ts`, `hunterWorker.ts`, `fixerWorker.ts` | The real entry points: create or resume the run, set up the worktrees, and run each role as its own `node` process. Before either worker starts, `nightshift.ts` runs each worktree's adapter `checkAvailable()` (e.g. `pest --version`) and aborts the whole run with one clear message if it fails, instead of a broken binary/cwd/PATH only surfacing as a hot-looping Hunter. |
| `src/supervisor/workerGuard.ts` | Workers never outlive the supervisor: when its IPC channel closes or the worker gets another parent, the worker kills its running test process group, logs `worker_orphaned`, gives back a claimed task and exits. On a normal stop, a worker still busy after 4s does the same. |
| `src/supervisor/runLock.ts` | Two pid files with the run id, pids and start times of a run's supervisor and workers. `.work/night-shift.lock` allows one run at a time, since all runs share the worktrees and test databases; `runs/<run-id>/run.lock` allows one session per run. A new run or `--resume` refuses, printing the holder's run id and pids, while any of them is alive; a lock left by a `kill -9` is ignored once they are gone. |
| `src/supervisor/modelOutput.ts` | The reply cap and reasoning effort both agents send. A run that ends without a final answer (Omega's `OmegaFinalResponseRequiredError`, e.g. a reasoning model cut off at `length`) is a failed attempt, `model_no_final_response`: the Fixer's task uses the attempt and goes back to the queue, and the retry is told to answer concisely; the Hunter falls back to its keyword hypothesis. Neither crashes the worker. |
| `src/supervisor/modelKey.ts` | A 401 or 403 from the model provider ends the whole run at once (`run_failed reason=model_key_rejected`, naming the env var, never the key) instead of restarting a worker. Fix the key, then `--resume`: the interrupted task keeps its attempt. |
| `src/supervisor/workerHalt.ts` | `WORKER_HALTED_EXIT_CODE` + `WorkerHaltedError`: the one signal a worker process uses to tell the supervisor "I gave up on purpose, never restart me" — distinct from any other nonzero exit code, which is an ordinary crash and gets restarted with backoff. |
| `src/cli/reconcile.ts` | The pull-the-plug drill's check: no task may reach a terminal state during the dead window between a kill and the next logged event, and every terminal state must be explained by a matching event — nothing silently appears. |
| `scripts/pull-the-plug.sh` | Starts a run, waits, `kill -9`s every Night Shift process, resumes, reconciles, and prints `PASS`/`FAIL`. |

## Why these choices

- **SQLite via `node:sqlite`, not `better-sqlite3`.** Node's built-in module needs no native build
  step. Every claim/transition is one `UPDATE ... WHERE <state check>` inside `BEGIN IMMEDIATE`, so
  SQLite's own file locking makes it atomic across processes. `busy_timeout` is set **before** the
  one-time `journal_mode=WAL` switch, not after: two processes opening the same new file at once
  can otherwise collide on that very first statement before any timeout exists to retry it (found
  by the real multi-process integration test, not by inspection). The supervisor also pre-creates
  the shared queue database once, before spawning either worker, so that one-time switch never
  races across processes at all.
- **Lease-based claims, not a `locked` boolean.** A lease with an expiry lets a crashed worker's
  task become claimable again with no separate reconciliation step; the Fixer reclaims expired
  leases before every claim attempt.
- **Detached `git worktree`s pinned to one commit.** Two worktrees can both check out the same
  commit detached, which is what lets Hunter and Fixer see identical code without fighting over a
  branch pointer. `isolation.ts` is idempotent so `--resume` reuses an existing worktree.
- **`phpunit.nightshift.xml`, generated per worktree.** Laravel's dotenv loading never overwrites a
  value `phpunit.xml` already set via `<server>`. Drop's own `phpunit.xml` hardcodes `DB_DATABASE`
  and `REDIS_DB`, so without stripping those two overrides, Hunter's and Fixer's worktrees would
  silently share Drop's own single test database and Redis DB no matter what `.env.testing` said.
- **The Verifier is plain code, never the agent's own say-so.** Diff guard first (instant, free),
  then 50 isolated runs and 10 full-suite random-order runs, all required to pass.
- **A cross-process spend ledger, not an in-process budget object.** Hunter and Fixer are separate
  OS processes by design, so only a shared, append-only file both can write to gives the supervisor
  one true total. It is a polling cap (checked between model calls, not blocking the call that
  crosses it), documented as such rather than overclaimed as Omega's own pre-call hard budget.
- **One JSONL line per event, not a database table, for the run log.** It stays readable (`tail
  -f`) and durable even if the process is killed mid-write.
- **Hunter/Fixer/Verifier depend on a narrow `run()`-shaped slice of the adapter, not the whole
  `TestFrameworkAdapter`.** They claim, classify and verify tasks; they never detect a stack or
  prepare a worktree (that happens once, earlier, via `setup()`). This also means every pre-adapter
  test that constructs a bare `PestRunner` and passes it where a `runner:` was expected still
  typechecks unchanged — `PestRunner` already satisfies `run()` structurally.

## Environment variables

See `.env.example` for the core ones (`OMEGA_MODEL`, `TARGET_REPO_PATH`, `RUN_HOURS`, `MAX_USD`,
the four isolation prefixes). Additional settings, all with safe defaults in `src/config/env.ts`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TARGET_APP_SUBDIR` | `backend` | Subdirectory of the target repo holding `composer.json`/`phpunit.xml`/`tests`. A property of the target repo, not of Night Shift's own behavior, so it is named `TARGET_*` like `TARGET_REPO_PATH` rather than `NIGHTSHIFT_*`. Git worktrees are still created at the target repo's own root; only `appPath` (worktree root + this subdir) is where the test runner's cwd, the vendor/ symlink, and `.env.testing` all live. |
| `NIGHTSHIFT_DB_HOST` / `NIGHTSHIFT_DB_PORT` | `127.0.0.1` / `3306` | Where Night Shift's own test runs reach the target's MySQL, from outside its Docker network. |
| `NIGHTSHIFT_REDIS_HOST` / `NIGHTSHIFT_REDIS_PORT` | `127.0.0.1` / `6379` | Same, for Redis. |
| `NIGHTSHIFT_RUNS_ROOT` | `runs` | Directory holding `runs/<run-id>/`. |
| `NIGHTSHIFT_WORK_ROOT` | `.work` | Directory holding `.work/hunter` and `.work/fixer`. |
| `NIGHTSHIFT_QUEUE_DB_PATH` | `.omega-state/nightshift.sqlite` | Unused since M4 (the queue lives under `runs/<run-id>/queue.sqlite`, shared per run); kept for forward compatibility. |
| `NIGHTSHIFT_MAX_OUTPUT_TOKENS` | `16384` | Tokens per model reply, thinking included (1 to 32768), lowered to the model's own limit when Omega knows it. Without it, Omega's spend budget allows 1,024, which a reasoning model can spend entirely on thinking (an empty reply ending in `length`). 16384 fits `openai:gpt-4o-mini`; use 32768 for a reasoning model that allows it. |
| `NIGHTSHIFT_REASONING_EFFORT` | unset | `none`, `minimal`, `low`, `medium`, `high` or `xhigh`, sent to reasoning models (OpenRouter: `reasoning.effort`). Unset: the provider's default. Leave it unset for models that do not reason: they reject it. |
| `NIGHTSHIFT_MAX_TURNS` | `20` | Model turns per agent run (1 to 100) before Omega forces a final answer. Omega's own default is 8, which cut Fixer runs off mid-fix. |
| `NIGHTSHIFT_FAKE_MODEL` | unset | `1` makes every agent decision stubbed (`FakeHunterAgent`/`FakeFixerAgent`), with no model call and no spend. Same effect as the `--fake-model` CLI flag. |
| `TARGET_ADAPTER` | `auto` | `pest`, `pytest`, or `generic`; `auto` detects Pest/PHPUnit, then pytest, then (only if `TARGET_TEST_COMMAND` is set) the generic command adapter, else a named config error rather than a silent guess. |
| `TARGET_TEST_COMMAND` | unset | Required for `TARGET_ADAPTER=generic`: a shell command template. `{filter}` and `{seed}` are substituted (blank when not given); run through a shell, so flags/pipes/env references work as written. |
| `TARGET_JUNIT_PATH` | `{junitPath}` | Where that command writes JUnit XML. The default is a fresh temp path substituted into both templates; set this instead if the command always writes to a fixed location of its own. |

## Safety

- Never modifies Drop's main branch, its working tree outside `.work/`, or its `.env`.
- Every git operation Night Shift runs against Drop is scoped to one pinned commit's worktree, or
  the Fixer's own `nightshift/fix-<slug>` branch inside it.
- The agents' file tools follow symlinks and refuse anything outside their own worktree, in the target
  checkout or in `PROTECTED_REPO_PATHS`. `write_file` (Fixer only) also refuses `.git`, `vendor/`,
  `node_modules/`, `.env*` and `phpunit.nightshift.xml`. Each refusal is logged as `tool_denied`.
- Every git call and spawned process must start inside `.work`. On the target repo itself only
  `git rev-parse`, `ls-files` and `worktree` are allowed. The tests it runs are ordinary programs, though:
  this is not an OS sandbox around them.
- No secrets are committed; `.env` is git-ignored, and a test fails if `.env.example` ever contains
  something that looks like a real key.
