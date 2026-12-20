# Night Shift: Flaky Test Hunter

An unattended team of [Omega](https://github.com/future-agi/omega) agents that spends a long
night working on a separate Laravel repo (**Drop**, named by `TARGET_REPO_PATH`): hunting flaky
tests, confirming them with repeated runs, fixing them, proving every fix with code (never with
the model's own say-so), and leaving a timestamped, append-only run log.

This repo is independent of the target repo. Night Shift never edits Drop's main checkout or its
`.env`; all work happens in isolated `git worktree`s under `.work/<role>`.

## Status

**M1 (Foundation) is built and tested.** M2 (Hunter), M3 (Fixer + Verifier) and M4 (Supervisor,
resume, pull-the-plug) are not started yet.

## Architecture (M1)

| Module | Responsibility |
| --- | --- |
| `src/queue/QueueStore.ts` | The only module that writes the task database (SQLite via `node:sqlite`). Atomic claim-with-lease so a dead worker's task is recoverable; state machine `candidate -> confirmed_flaky -> fixing -> fixed \| needs_human`, plus `candidate -> broken` (report only). |
| `src/events/EventLog.ts` | Append-only JSONL run log at `runs/<run-id>/events.jsonl`. One JSON object per line, ISO-8601 UTC timestamps, a 60s heartbeat, and truncation so a single event never carries full suite output. |
| `src/workspace/isolation.ts` | Creates one `git worktree` per role (`hunter`, `fixer`), all pinned to the same base commit of Drop, each with its own `.env.testing` (distinct DB name, Redis DB/prefix, cache prefix, queue name) so two isolated runs can never touch each other's data. |
| `src/config/env.ts` | Reads `OMEGA_MODEL`, `TARGET_REPO_PATH`, `RUN_HOURS`, `MAX_USD` and the isolation prefixes from the environment. Nothing is hardcoded. |

## Why these choices

- **SQLite via `node:sqlite`, not `better-sqlite3`.** Node 22's built-in module needs no native
  build step, which matters for a project that must run unattended and reproducibly. Every
  claim/transition is one `UPDATE ... WHERE <state check>` inside a `BEGIN IMMEDIATE` transaction,
  so SQLite's own file locking makes the claim atomic across processes, not just within one.
- **Lease-based claims, not a `locked` boolean.** A boolean never clears itself if the worker that
  set it dies. A lease with an expiry lets `claimForFixing` treat an expired lease exactly like no
  lease at all, so a crashed worker's task becomes claimable again with no separate reconciliation
  step.
- **Detached `git worktree`s pinned to one commit, not branches (yet).** Two worktrees cannot both
  check out the same branch, but they can both check out the same commit detached. That is what
  lets Hunter and Fixer see identical code without fighting over a branch pointer. Fixer's own
  branch (`nightshift/fix-<slug>`) is a per-task concern for M3, not the base worktree.
- **One JSONL line per event, not a database table, for the run log.** A run log must stay
  readable (`tail -f`) and durable even if the process is killed mid-write; `appendFileSync` with
  one self-contained JSON object per line satisfies both with no framework.

## Setup

```bash
cp .env.example .env   # fill in OMEGA_MODEL and TARGET_REPO_PATH
npm install
npm run typecheck
npm test               # unit tests + coverage (lcov written to coverage/)
npm run lint
```

## Environment variables

See `.env.example`. In short: `OMEGA_MODEL` (provider-prefixed, e.g. `openai:gpt-4o-mini`),
`TARGET_REPO_PATH` (absolute path to Drop), `RUN_HOURS` (default 6), `MAX_USD` (spend cap), and
four namespacing prefixes (`NIGHTSHIFT_DB_PREFIX`, `NIGHTSHIFT_CACHE_PREFIX`,
`NIGHTSHIFT_REDIS_PREFIX`, `NIGHTSHIFT_QUEUE_PREFIX`) that keep Hunter's and Fixer's worktrees from
ever sharing a database, cache, Redis key or queue.

## Safety

- Never modifies Drop's main branch, its working tree outside `.work/`, or its `.env`.
- Every git operation Night Shift runs against Drop is scoped to one pinned commit's worktree.
- No secrets are committed; `.env` is git-ignored, and `.env.example` ships with every value blank.
