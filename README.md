# Night Shift: Flaky Test Hunter

Night Shift is a small team of AI agents that works on **another project's test suite** while you
are away. It runs the suite again and again, finds the tests that sometimes pass and sometimes fail
(flaky tests), tries to fix them, and proves each fix by running the tests many more times. In the
morning you get a short report and a git branch per fix to review.

- It never touches your project's main checkout, its branches or its `.env`. All work happens in
  separate copies (git worktrees) inside Night Shift's own `.work/` folder.
- A fix is accepted by **plain code**, never because the AI says it is done.
- It never merges anything. You review each fix branch and merge it yourself.

The first supported project type is **Laravel with Pest/PHPUnit** (it was built and tested against
a Laravel app called Drop). There is also a pytest adapter and a "run any command" adapter, with
limits described in [Limitations](#limitations).

---

## Contents

1. [What happens during one night](#what-happens-during-one-night)
2. [What you need](#what-you-need)
3. [Quick start](#quick-start)
4. [How it works](#how-it-works)
5. [Reading the results](#reading-the-results)
6. [Commands](#commands)
7. [Settings](#settings)
8. [Safety](#safety)
9. [Troubleshooting](#troubleshooting)
10. [Working on Night Shift itself](#working-on-night-shift-itself)
11. [Limitations](#limitations)

---

## What happens during one night

1. You point Night Shift at your project (`TARGET_REPO_PATH`) and start it.
2. It makes two private copies of your project at the same commit: one for the **Hunter**, one for
   the **Fixer**.
3. The **Hunter** runs the whole test suite over and over, each time in a different random order,
   and counts how often each test passes and fails.
4. A test that has both passed and failed after at least 10 rounds is double-checked, then marked
   **confirmed flaky** and put in a queue. The Hunter's AI writes a short guess at the cause
   (timing, test order, race condition, randomness, external service...).
5. The **Fixer** takes a test from the queue, and its AI reads the code and edits it.
6. The **Verifier** (plain code) checks the edit: the test must still exist, must not be skipped,
   must keep its assertions, and must then pass **50 times alone and 10 times in the full suite**.
7. A passing fix is committed on its own branch, `nightshift/fix-<test-name>`. A failing one is
   thrown away and the test goes back in the queue. After 3 failed attempts it is marked
   **needs a human**.
8. When the time or money budget runs out, everything stops cleanly and a **morning report** is
   written.

---

## What you need

| Tool | Why |
| --- | --- |
| Node.js **22.18 or newer** | Night Shift itself is TypeScript, run with Node. |
| git | Worktrees, branches and commits. |
| PHP, Composer | To run a Laravel project's tests (Pest/PHPUnit). |
| MySQL and Redis | The ones your project's tests already use (for example in Docker). Night Shift creates its **own** test databases there and never uses yours. |
| A model API key | OpenAI, Anthropic or OpenRouter. Not needed for a trial run with `--fake-model`. |

Your project must be a git repository, and its test suite must already run on your machine.

---

## Quick start

### 1. Clone and install

```bash
git clone git@github.com:rahulsingh03/night-shift.git
cd night-shift
npm install
```

### 2. Create your settings file

```bash
cp .env.example .env
```

Open `.env` and replace the placeholders. The uncommented lines are required:

```dotenv
TARGET_REPO_PATH=/absolute/path/to/your-project   # must be an absolute path
TARGET_APP_SUBDIR=backend                         # folder with composer.json and phpunit.xml
NIGHTSHIFT_DB_HOST=127.0.0.1
NIGHTSHIFT_DB_PORT=3306
NIGHTSHIFT_DB_USERNAME=nightshift
NIGHTSHIFT_DB_PASSWORD=your-nightshift-db-password
NIGHTSHIFT_REDIS_HOST=127.0.0.1
NIGHTSHIFT_REDIS_PORT=6379
OMEGA_MODEL=openai:gpt-4o-mini                    # provider:model, never a key
```

Then add the key that matches your model: `OPENAI_API_KEY` for `openai:...`, `ANTHROPIC_API_KEY`
for `anthropic:...`, or `OPENROUTER_API_KEY` for `openrouter:...`. `.env` is git-ignored, so it is
never committed. A real environment variable always wins over the same name in `.env`.

### 3. Create a MySQL user for Night Shift

Night Shift needs its own MySQL user that can only touch its own test databases
(`nightshift_test_hunter` and `nightshift_test_fixer`, which it creates itself). Run this as a
MySQL admin:

```sql
CREATE USER 'nightshift'@'%' IDENTIFIED BY 'choose-a-password';
GRANT ALL PRIVILEGES ON `nightshift\_test\_%`.* TO 'nightshift'@'%';
```

Use the same name and password in `NIGHTSHIFT_DB_USERNAME` and `NIGHTSHIFT_DB_PASSWORD`. The host is
`'%'` because a MySQL in Docker sees your machine as another address. For a MySQL installed
directly on your machine, use `'localhost'` and `'127.0.0.1'` instead. Never use `root`.

### 4. Run the doctor

```bash
npm run nightshift:doctor
```

The doctor checks everything a run needs and prints `PASS`, `WARN` or `FAIL` for each item, with a
hint for every failure: Node version, git, PHP, Composer, your settings, the target repo, the MySQL
login, Redis, the work folder, the model key, and one tiny model call to prove the key works. It
starts no run. Add `-- --fake-model` to skip the two model checks.

### 5. Try a run with no AI and no cost

```bash
npm run nightshift -- --fake-model
```

The agents are replaced by stand-ins that make no model calls. The Hunter still runs your real
tests and finds real flaky tests; the Fixer just makes no edits, so nothing gets fixed. This is
the safe way to see the whole pipeline work. Press **Ctrl-C** to stop; it shuts down cleanly.

### 6. The real run

```bash
npm run nightshift
```

By default it runs for **6 hours** of active time or until **$5** is spent, whichever comes first
(`RUN_HOURS`, `MAX_USD`). It prints its run id, for example `run-20261222-161000`. If it stops
early (a crash, a reboot, Ctrl-C), continue the same run with
`npm run nightshift -- --resume <run-id>`.

---

## How it works

### The big picture

```
                      npm run nightshift
                              │
                     ┌────────▼────────┐
                     │   Supervisor    │  starts and watches the workers,
                     │                 │  enforces time and money limits
                     └───┬─────────┬───┘
              ┌──────────┘         └──────────┐
     ┌────────▼────────┐             ┌────────▼────────┐
     │     Hunter      │   queue     │      Fixer      │
     │ finds flaky     ├────────────►│ edits the code, │
     │ tests           │ (SQLite)    │ then Verifier   │
     └────────┬────────┘             └────────┬────────┘
              │                               │
      .work/hunter (copy)             .work/fixer (copy)
      own test DB + Redis prefix      own test DB + Redis prefix
```

Each box is a separate operating-system process. They share only two files: the task queue
(`queue.sqlite`) and the spend ledger (`spend.jsonl`), both under `runs/<run-id>/`.

### Step 0: setting up (before any test runs)

1. **Lock.** Only one run may be alive at a time. A second start (or `--resume`) is refused and
   names the run and processes already running.
2. **Copies.** Two git worktrees are created from your project at one pinned commit:
   `.work/hunter` and `.work/fixer`. Both see exactly the same code. Your own checkout is untouched.
3. **Isolation.** Each copy gets its own `.env.testing` and a generated `phpunit.nightshift.xml`,
   so the Hunter uses database `nightshift_test_hunter` and the Fixer `nightshift_test_fixer`, each
   with its own Redis, cache and queue prefix. The two never share data, and neither uses your
   project's own databases. Files your tests need but git does not track (for example built
   frontend assets) can be copied in with `TARGET_CLONE_PATHS`.
4. **Checks.** The test runner must start (`pest --version`), and for Laravel projects each role's
   database must accept a login. If anything fails, the run stops here with one clear message.

### Step 1: the Hunter finds flaky tests

The Hunter repeats one **cycle** until the run ends:

1. Run the **whole suite once in a random order**, with a new seed every time.
2. Record each test's result (pass or fail) and a few failure messages.
3. Re-run a few tests **on their own**, the ones closest to a verdict.
4. Judge each test with a fixed rule (plain code, no AI):

| What the test did over 10 or more rounds | Verdict |
| --- | --- |
| Always passed | Fine, ignored. |
| Always failed | **Broken**: reported only, never "fixed". |
| Passed sometimes and failed sometimes | **Suspected flaky**: checked again after resetting the database and Redis. |
| Still both passes and fails after the reset | **Confirmed flaky**: goes into the queue. |
| Only fails in some orders of the full suite | **Order-dependent**: a kind of flaky, also queued. |
| Stops failing after the reset | **Unstable environment**: reported only. |

5. For each newly confirmed test, the Hunter's AI reads the failure messages (and the test, if it
   wants) and records a **hypothesis**: a category such as `time`, `order`, `race`, `randomness` or
   `external_service`, plus notes. If the AI gives no answer, a simple keyword rule picks the
   category instead.

When nothing new turns up for a while, the Hunter keeps going anyway (the **soak** phase): more
random orders can still expose new flaky tests.

### Step 2: the Fixer edits the code

For each task in the queue, one at a time:

1. **Claim** the task with a time-limited lease, so a crashed Fixer's task becomes available again.
2. **Start clean**: the copy is reset to the pinned commit.
3. **Baseline** (once per run): before any edit, the full suite runs 3 times. Tests that fail in
   all 3 are **known broken** in this environment and are not held against any fix.
4. **New branch**: `nightshift/fix-<test-name>`.
5. **The AI works.** It gets the test id, the Hunter's hypothesis and the measured flake rate, and
   four tools: read a file, write a file, run tests, and read its task. Its rules: make the smallest
   change that removes the cause; never delete or skip the test, remove an assertion, or add a
   sleep or a retry. It may take up to 20 turns (`NIGHTSHIFT_MAX_TURNS`).
6. **Save the diff** of whatever it changed to `runs/<run-id>/attempts/`, before anything is judged.
7. **Verify** (next step). Even if the AI ends without a final answer, any edits it made are still
   verified.

### Step 3: the Verifier decides

The Verifier is ordinary code. It accepts a fix only if **every** check passes, in this order:

1. **Anti-cheat** (instant, no tests run): the target test must still exist, must not be newly
   skipped (`->skip()`, `->todo()`, `markTestSkipped`...), must have at least as many assertions as
   before, and must not gain a `sleep` or a `retry`.
2. **50 isolated runs**: the target test alone must pass all 50.
3. **10 full-suite runs** in random order. The target must pass in **every** one of them. Other
   tests may fail without blaming the fix, but only if they already have a failure history in this
   run (the Hunter saw them fail, they are in the queue, or they are known broken). A failure of a
   test that has never failed before is treated as damage done by the fix.

If the target **errored** (crashed before finishing) or did not run at all, that one run is
repeated once before it counts. A plain failure is never repeated.

### Step 4: what happens to the task

| Result | What Night Shift does |
| --- | --- |
| Fix verified | Commits it on the fix branch. Task becomes **fixed**. |
| Fix rejected, attempts left | Discards the edits and deletes the branch. Task goes back in the queue. |
| Fix rejected, 3rd attempt | Task becomes **needs a human**, with the reason in its notes. |
| AI gave no answer and made no edits | Counts as a failed attempt (`model_no_final_response`). If it ran out of output tokens, the next attempt is told to answer concisely. |
| Database or Redis is down | The attempt is **not** counted. The Fixer waits and retries until the services answer. |

Every 30 minutes, when the queue is empty, the Fixer also **re-checks one old fix** (20 isolated
runs, 3 full-suite runs). A fix that no longer holds is marked as a regression and needs a human.

### The task's life

```
candidate ──► confirmed_flaky ──► fixing ──► fixed
    │               ▲                │
    │               └── retry ◄──────┤
    ├──► broken                      └──► needs_human
    └──► unstable_environment
```

### Keeping the run alive

- **Crashes.** If a worker crashes, the Supervisor restarts it after a growing pause. More than 5
  crashes of one role within 10 minutes fails the run.
- **Broken environment.** If the tests cannot even start (for example 3 database connection
  failures in a row, or 5 other setup failures), the worker stops for good and the whole run fails
  with that reason, instead of looping all night.
- **Bad API key.** A 401 or 403 from the model provider stops the whole run at once, naming the
  setting to fix. The key itself is never printed.
- **Limits.** The run stops when its active hours or its money budget are used up.
- **Killed outright.** Even after `kill -9`, nothing is lost: `--resume` continues the same run
  with the time it had left, and a task that was in progress becomes available again.

---

## Reading the results

### Open the report

When a run ends (its hours are used up, you stop it, or it fails), Night Shift writes an HTML report
by itself and prints where it is, plus the command that serves it:

```text
Report ready:
  file:///Users/you/night-shift/runs/run-20261222-161000/report/index.html
To open it in your browser from any terminal:
  npm run nightshift:serve -- run-20261222-161000
```

The same `report_ready path=file:///...` line is in `runs/night-shift.log`. If the report can't be
written, the run logs `report_failed reason=...` instead and prints the command to retry. Either way
the run's outcome and exit status stay the same. To make (or remake) a
report yourself, run `npm run nightshift:report` (the newest run) or
`npm run nightshift:report -- <run-id>`. It always prints the report's absolute path on its own line.
There are three ways to view it:

**1. Click the `file://` link.** The last lines printed are:

```text
Report file:
/Users/you/night-shift/runs/run-20261222-161000/report/index.html
Report ready:
  file:///Users/you/night-shift/runs/run-20261222-161000/report/index.html
```

The link is percent-encoded, so a folder name with spaces still works (`my%20projects`). In iTerm2,
VS Code, Ghostty, WezTerm and kitty you also get a clickable **Open the morning report** line. If
your terminal doesn't make the link clickable, paste it into the browser's address bar.

**2. Let Night Shift open it:** `npm run nightshift:report -- --open`. It uses your system's own
opener (`open` on macOS, `xdg-open` on Linux, `start` on Windows). If that fails, the command still
succeeds and prints the link.

**3. Serve it over http** (for terminals or browsers that won't open `file://` links). One command
serves the report and opens it in your browser:

```bash
npm run nightshift:serve                   # the newest run
npm run nightshift:serve -- <run-id>       # a particular run
```

```text
Report: http://127.0.0.1:12837/
Serving only this run's report folder, on 127.0.0.1. Press Ctrl-C to stop.
```

Your browser opens at that address by itself; if it can't (no display, say), the command keeps
serving and you open the printed link. `nightshift:serve` is short for `nightshift:report -- --serve`,
and `--serve` always opens the browser; add `--no-open` to serve without opening it (for example
over SSH). The port is a random free one between 10000 and 15000. Night Shift tries up to 20 of
them, then lets the system pick any free port. To choose the port yourself, add `--port N` (if N is
busy it tries the next ten, then any free port; `--port 0` lets the system pick).

The server listens on 127.0.0.1 only, so nobody else on your network can reach it. It serves only
that run's `report/` folder (no parent folders, dotfiles or symlinks leading out of it) and stops on
Ctrl-C. Night Shift never starts a server by itself: only this command does.

Escape sequences (the clickable line) are only printed to a real terminal, and never with `NO_COLOR`
set; the plain link is always printed.

**Bookmark `runs/latest-report.html` once.** It's a tiny page that forwards to the newest run's
report, and it is rewritten every time a report is made. The report is a single file with no
server and no network requests, so it opens straight from disk, even offline.

**Every option of `nightshift:report`.** They can be combined, in any order, after `--`:

| Option | What it does |
| --- | --- |
| `<run-id>` | The run to report on. Default: the newest run in the runs folder. |
| `--open` | Opens the report in your browser (the `file://` link, or the `http://` one with `--serve`). |
| `--serve` | Serves the report on 127.0.0.1 and opens it in your browser. Runs until Ctrl-C. |
| `--no-open` | With `--serve`: serve only, don't open a browser. |
| `--port N` | With `--serve`: use port N (0 to 65535) instead of a random one. Refused without `--serve`. |
| `--notify` | Also posts the report to Discord (the same message as [`nightshift:notify`](#morning-report-on-discord)) and a short summary to `SLACK_WEBHOOK_URL`, whichever is set. |
| `--out <dir>` | Writes the report to `<dir>` (`<dir>/report/index.html`, `<dir>/morning-report.md`) instead of the run's folder. Needed for a run that is still running: its folder is left alone. |
| `--runs-root <dir>` | Looks for runs in `<dir>` instead of `NIGHTSHIFT_RUNS_ROOT` (default `runs`). |

`npm run nightshift:serve -- <run-id> [--no-open] [--port N]` is the same as
`npm run nightshift:report -- <run-id> --serve ...`.

### The run folder

Everything about a run is in `runs/<run-id>/`. You do not need to open most of these files.

| File | What it is |
| --- | --- |
| `report/index.html` | **Start here.** The night as a page: a timeline, what needs you, a logbook with a case file and diff per test, and an honest list of what went wrong. |
| `morning-report.md` | The same report in plain text. Stop reason, spend, crashes per worker, and counts of flaky, fixed, needs-a-human and broken tests. Written when the run stops. |
| `morning-report.json` | The report's data as JSON, written with the HTML report. The Discord message is built from the same data. |
| `attempts/*.diff` | One diff per Fixer attempt that changed something, kept even when the fix was rejected. |
| `events.jsonl` | The full log: one JSON line per event, never rewritten. Useful for digging into one task. |
| `run.json` | The run's record: model, budget, hours, deadline, status. |
| `queue.sqlite` | The task queue with each test's state and notes. |
| `hunter-tallies.sqlite` | The Hunter's pass and fail counts per test. |
| `spend.jsonl` | One line per model call, with tokens and price. |

One more file is shared by all runs: `runs/night-shift.log`. It is the short, human-friendly log:
findings, task changes, crashes, and a **status line every 15 minutes**, which ends with the spend
so far, for example `spent=$0.4200 of $5.00`. To follow a run live:

```bash
tail -f runs/night-shift.log
```

If the model has no known price (some OpenRouter models), the status line and the report say
`spend unknown` instead of showing a misleading $0. In that case `MAX_USD` cannot stop the run, so
rely on `RUN_HOURS`.

### Reviewing a fix

Fix branches live in **your project's repository** (worktrees share its branches). Nothing is
merged for you.

```bash
cd /path/to/your-project
git branch --list 'nightshift/fix-*'               # every fix from every run
git log -p -1 nightshift/fix-<test-name>           # the fix and its diff
```

Read the diff like any pull request before you merge it. If the commit also contains files Night
Shift generates for its own test runs (`phpunit.nightshift.xml`, `.env.testing`), leave those out.

### Morning report on Discord

Night Shift can post the morning report to a Discord channel when a run ends.

**1. Create a webhook.** In Discord: the channel's **Edit Channel** → **Integrations** →
**Webhooks** → **New Webhook** → **Copy Webhook URL**.

**2. Put it in `.env`** (never in a commit, a chat or an issue):

```dotenv
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
REPORT_URL=https://example.com/night-shift/report.html   # optional: the title links here
```

The webhook URL is a **secret**: anyone who has it can post to your channel. Night Shift never
prints it, logs it, or puts it in events, reports or error messages, and it refuses any URL that
doesn't start with `https://discord.com/api/webhooks/` (or `discordapp.com`).

**3. That's it.** When a run ends, right after writing its report, the supervisor posts it and logs
`notify_sent channel=discord`. To send (or resend) by hand:

```bash
npm run nightshift:notify                    # the newest run
npm run nightshift:notify -- <run-id>        # a particular run
npm run nightshift:notify -- --dry-run       # print the exact message, send nothing
npm run nightshift:notify -- --no-attach     # without the two report files
```

`--dry-run` prints the exact JSON that would be sent, with the webhook shown as `<redacted>`. It
works even without `DISCORD_WEBHOOK_URL`. `--runs-root <dir>` reads runs from another folder.
`--discord` is accepted but changes nothing, because Discord is the only channel today. The run needs
a report first (`runs/<id>/report/index.html`); if it has none, the command tells you to run
`nightshift:report`.

**What the message contains.** It is built from the same data as the HTML report, so the numbers
always match:

- one plain line: *Night Shift finished a watch on drop2: run-…*;
- **Morning report**: the report's headline sentence, then Watched, Found, Fixed (fixes with no code
  change counted separately), Needs you, Ghosts, Regressions, Crashes/restarts, Model, Spend
  (including "spend unknown") and both commits. Green when nothing needs you, amber when something
  does, red when the run failed;
- **Needs you first**: up to 5 tests, each with its reason and the next step, then "+N more in the
  report";
- **Not so good**, always there: model errors, infrastructure failures, low-confidence fixes, spend
  you can't trust, how many tests the verifier ignored, and a note on planted tests;
- the HTML report and `morning-report.md` as attachments, each only if it is under 8 MB (a file left
  out is named in the message).

No diffs, paths, user or host names, database details or keys are sent, and nobody is ever pinged:
mentions are switched off, even if a test name contains `@everyone`.

**If it fails.** A message that can't be sent never changes how the run ended or its exit status.
The run logs `notify_failed reason=...` (for example `Discord answered HTTP 401`) in `events.jsonl`
and `runs/night-shift.log`, and you can resend with `npm run nightshift:notify`. Rate limits (HTTP
429) are retried up to 3 times and server errors twice; each request times out after 15 seconds.
Without `DISCORD_WEBHOOK_URL`, nothing is sent at the end of a run, and `nightshift:notify` says so
and exits 1.

<!-- Screenshot placeholder: add docs/screenshots/discord-morning-report.png and replace this comment with
     ![The morning report in Discord](docs/screenshots/discord-morning-report.png) -->
_Screenshot of the Discord message: not taken yet._

---

## Commands

| Command | What it does |
| --- | --- |
| `npm run nightshift:doctor` | Checks your setup, makes one tiny model call. Starts no run. |
| `npm run nightshift` | Starts a new run. |
| `npm run nightshift -- --fake-model` | Starts a run with no AI calls and no cost. |
| `npm run nightshift -- --resume <run-id>` | Continues a stopped or crashed run with the time it had left. |
| `npm run nightshift -- --resume <run-id> --override-model` | Continues it with the model, budget and hours now set in `.env` or the shell (see below). |
| `npm run pull-the-plug -- [wait-seconds]` | A crash drill: starts a run, `kill -9`s every process, resumes, and prints `PASS` or `FAIL`. |
| `npm run reconcile -- <run-id> <kill-time>` | The check the drill uses: no task may change state while no process was alive. |
| `npm run nightshift:report -- [run-id] [--open] [--serve [--no-open] [--port N]] [--notify] [--out <dir>] [--runs-root <dir>]` | Writes the HTML report for a run (default: the newest) and prints its path and a clickable link. See [every option](#open-the-report). |
| `npm run nightshift:serve -- [run-id] [--no-open] [--port N]` | Serves the report on 127.0.0.1 (random port 10000-15000) and opens it in your browser; Ctrl-C stops it. `--no-open` serves only. |
| `npm run nightshift:notify -- [run-id] [--dry-run] [--no-attach] [--runs-root <dir>]` | Posts a run's report (default: the newest) to Discord. See [Morning report on Discord](#morning-report-on-discord). |

To stop a run, press **Ctrl-C** (or send `SIGTERM`). The workers finish or give back their current
task, the run is marked stopped, and the morning report is written.

**About `--resume`.** A run remembers its model, fake-model mode, budget (`MAX_USD`) and hours
(`RUN_HOURS`) in `run.json`, and `--resume` uses those. If your `.env`, shell or flags now say
something different, `--resume` refuses and names the difference, so a run never switches model or
budget by accident. Add `--override-model` to switch to the current values on purpose.

---

## Settings

All settings live in `.env` (see `.env.example`) or in real environment variables. Only the first
group is required.

### Required

| Setting | Example | Meaning |
| --- | --- | --- |
| `TARGET_REPO_PATH` | `/home/me/my-app` | Absolute path to your project's git checkout. |
| `TARGET_APP_SUBDIR` | `backend` | Folder inside it with `composer.json` and `phpunit.xml`. Default `backend`. |
| `NIGHTSHIFT_DB_HOST`, `NIGHTSHIFT_DB_PORT` | `127.0.0.1`, `3306` | Where Night Shift reaches MySQL. |
| `NIGHTSHIFT_DB_USERNAME`, `NIGHTSHIFT_DB_PASSWORD` | `nightshift` | The MySQL user from step 3 of the quick start. |
| `NIGHTSHIFT_REDIS_HOST`, `NIGHTSHIFT_REDIS_PORT` | `127.0.0.1`, `6379` | Where Night Shift reaches Redis. |
| `OMEGA_MODEL` | `openai:gpt-4o-mini` | `provider:model`. Not needed with `--fake-model`. |
| `<PROVIDER>_API_KEY` | `OPENAI_API_KEY` | The key for that provider. Never put a key in `OMEGA_MODEL`. |

### Time and money

| Setting | Default | Meaning |
| --- | --- | --- |
| `RUN_HOURS` | `6` | Active hours for the whole run. Time while stopped does not count. |
| `MAX_USD` | `5` | Money budget for the whole run, across both agents. |
| `NIGHTSHIFT_MAX_TOKENS_PER_TASK` | `200000` | Token cap for one agent task. |
| `NIGHTSHIFT_FAKE_MODEL` | unset | `1` means no model calls and no spend, like `--fake-model`. |

### The AI model

| Setting | Default | Meaning |
| --- | --- | --- |
| `NIGHTSHIFT_MAX_OUTPUT_TOKENS` | `16384` | Tokens per model reply, thinking included (1 to 32768). Use `32768` for a reasoning model that allows it; `16384` is the most `gpt-4o-mini` accepts. |
| `NIGHTSHIFT_REASONING_EFFORT` | unset | `none`, `minimal`, `low`, `medium`, `high` or `xhigh`. Only for models that reason (for example Qwen on OpenRouter); other models reject it. `low` keeps a reasoning model from thinking until it runs out of tokens. |
| `NIGHTSHIFT_MAX_TURNS` | `20` | How many back-and-forth steps an agent may take on one task (1 to 100). |

### Protection

| Setting | Default | Meaning |
| --- | --- | --- |
| `PROTECTED_REPO_PATHS` | unset | Comma-separated absolute paths Night Shift must never run against or write to. It refuses to start if the target, the work folder or the runs folder is inside one. |
| `TARGET_CLONE_PATHS` | unset | Comma-separated paths (relative to your project) that tests need but git does not track, such as `backend/public/build`. Copied into each worktree, never linked. |

### Test runner

| Setting | Default | Meaning |
| --- | --- | --- |
| `TARGET_ADAPTER` | `auto` | `pest`, `pytest` or `generic`. `auto` looks for Pest/PHPUnit, then pytest, then a generic command if one is set. |
| `TARGET_TEST_COMMAND` | unset | For `generic` only: your test command, with `{filter}`, `{seed}` and `{junitPath}` filled in for each run. It must write JUnit XML. |
| `TARGET_JUNIT_PATH` | a temp file | For `generic` only: where that command writes its JUnit XML, if it always uses a fixed path. |

### Morning report

| Setting | Default | Meaning |
| --- | --- | --- |
| `DISCORD_WEBHOOK_URL` | unset | Posts the morning report to this Discord channel when a run ends, and for `nightshift:notify`. A secret: see [Morning report on Discord](#morning-report-on-discord). |
| `REPORT_URL` | unset | Optional. An `http(s)` link the Discord message's title points to, if you publish the report somewhere. |
| `SLACK_WEBHOOK_URL` | unset | Only used by `nightshift:report --notify`: posts a short plain-text summary to Slack. |
| `NO_COLOR` | unset | Any value: no escape sequences in the terminal (no clickable **Open the morning report** line). The plain link is still printed. |

### Rarely changed

| Setting | Default | Meaning |
| --- | --- | --- |
| `NIGHTSHIFT_DB_PREFIX` | `nightshift_test_` | Test database names are this plus the role (`hunter`, `fixer`). |
| `NIGHTSHIFT_CACHE_PREFIX`, `NIGHTSHIFT_REDIS_PREFIX`, `NIGHTSHIFT_QUEUE_PREFIX` | `nightshift_cache_`, `nightshift:`, `nightshift_queue_` | The same for cache, Redis keys and queues. |
| `NIGHTSHIFT_WORK_ROOT` | `.work` | Where the two worktrees go. |
| `NIGHTSHIFT_RUNS_ROOT` | `runs` | Where run folders go. |

Relative paths are taken from the Night Shift folder, never from where you run the command.

---

## Safety

- Your project's main checkout, branches and `.env` are never changed. Only the worktrees under
  `.work/` are edited, and only the Fixer's own `nightshift/fix-*` branches get commits.
- The agents' file tools only reach files inside their own worktree. Paths outside it, `..` tricks,
  symlinks pointing out, your project's checkout and `PROTECTED_REPO_PATHS` are all refused. The
  Fixer may also never write `.git`, `vendor/`, `node_modules/`, `.env*` or
  `phpunit.nightshift.xml`. Every refusal is logged as `tool_denied`.
- Every git command and every process Night Shift starts must run inside `.work/`. On your project's
  repository itself only three read-style git commands are allowed (`rev-parse`, `ls-files`,
  `worktree`).
- Night Shift only ever uses its own test databases and Redis prefixes, through its own MySQL user.
- API keys are never written to `run.json`, logs or reports, and are removed from error messages.
  A test fails if `.env.example` ever contains something that looks like a real key.
- The Discord webhook URL is never printed or logged. The Discord message leaves out diffs, paths,
  user and host names, database details and keys, and mentions are switched off.
- The report server (`--serve`) listens on 127.0.0.1 only and serves only that run's `report/`
  folder. It answers only GET requests, refuses `..` (also encoded), dotfiles, symlinks out of the
  folder and unknown file types, and sends `Cache-Control: no-store`. Night Shift never starts it by
  itself, so an unattended run never leaves a port open.
- One honest limit: the tests Night Shift runs are ordinary programs. Night Shift is not an
  operating-system sandbox around them, so only point it at a project whose tests you trust.

---

## Troubleshooting

| You see | What to do |
| --- | --- |
| A `FAIL` line from the doctor | Follow the hint printed under it, then run the doctor again. |
| A new run or `--resume` is refused because another run is alive | Only one run at a time. Wait for it, stop it with Ctrl-C, or `--resume` that run instead. |
| `--resume ... the current settings differ` | Your `.env` changed since the run started. Undo the change, or add `--override-model` to switch on purpose. |
| `run_failed reason=model_key_rejected` | The provider refused the key named in the message. Fix it, then `--resume`. The task in progress keeps its attempt. |
| `worker_halted ... database connectivity` | MySQL refused Night Shift (wrong password, missing grant, not running). Run the doctor, fix it, then `--resume`. |
| `Startup smoke test failed` | Your project's test runner does not start in the worktree. Check `TARGET_APP_SUBDIR` and that `composer install` works there. |
| Many `model_no_final_response` events | The model stopped without answering. Raise `NIGHTSHIFT_MAX_OUTPUT_TOKENS` and, for a reasoning model, set `NIGHTSHIFT_REASONING_EFFORT=low`. |
| `spend unknown` | Your model has no known price, so the budget cannot be tracked. Use `RUN_HOURS` to limit the run. |
| Nothing found after hours | Your suite may simply have no flaky tests. The status line still shows how many rounds and seeds were tried. |
| The `file://` link isn't clickable, or the browser won't open it | Run `npm run nightshift:serve -- <run-id>`, which opens an `http://127.0.0.1:...` address instead. |
| `Could not open a browser (...)` | Nothing is wrong with the report: open the printed link yourself. Common over SSH or with no desktop. With `--serve`, add `--no-open` to skip the attempt. |
| `could not listen on 127.0.0.1` | Every port tried was taken or not allowed. Pick one with `--port N`, or `--port 0` for any free port. |
| `--port only applies with --serve` | Add `--serve`, or use `npm run nightshift:serve -- --port N`. |
| `... is still running ... Pass --out <dir>` | The report won't write into a live run's folder. Add `--out /tmp/report`, or wait until the run stops. |
| `report_failed reason=...` in the log | The run ended but its report wasn't written. Run `npm run nightshift:report -- <run-id>`. |
| `notify_failed reason=...` or `Discord message not sent` | See [If it fails](#morning-report-on-discord). Resend with `npm run nightshift:notify -- <run-id>`. |
| `DISCORD_WEBHOOK_URL is not a Discord webhook URL` | Copy the URL again from Discord. It must start with `https://discord.com/api/webhooks/`. |

---

## Working on Night Shift itself

```bash
npm run typecheck     # TypeScript, no output files
npm test              # all tests, with coverage in coverage/
npm run lint
```

The tests use temporary folders, fake test runners and a scripted model. They need no MySQL, no
Redis, no network and no API key.

### Where things are

| Folder | What lives there |
| --- | --- |
| `src/cli/` | Entry points: `nightshift.ts` (the supervisor), `hunterWorker.ts`, `fixerWorker.ts`, `doctor.ts`, `reconcile.ts`, `report.ts` (`nightshift:report` and `nightshift:serve`), `notify.ts` (`nightshift:notify`). |
| `src/supervisor/` | Starting, watching and restarting workers; run records, locks, spend, model settings. |
| `src/hunter/` | The hunt loop, the flaky/broken rule (`classify.ts`), pass/fail tallies, the Hunter's AI. |
| `src/fixer/` | The fix loop, one fix attempt (`runFixer.ts`), outage handling, re-checks of old fixes, the Fixer's AI. |
| `src/verifier/` | The Verifier, the anti-cheat check (`diffGuard.ts`), the known-broken baseline, the ignore list. |
| `src/queue/` | The task queue: the only code that writes task states. |
| `src/adapters/` | One adapter per test framework: Pest, pytest, generic command. |
| `src/workspace/` | Worktrees, git helpers, per-role isolation, the rule that every process runs inside `.work/`. |
| `src/tools/` | The tools the agents can call, with their path checks. |
| `src/events/` | The event log, the human log, and the morning report's input. |
| `src/report/` | The morning report: its data (`reportData.ts`), HTML and Markdown (`renderHtml.ts`, `renderMarkdown.ts`), redaction (`redact.ts`), writing it at run end (`runEndReport.ts`), the Discord message (`discord.ts`, `runEndNotify.ts`), the local server (`serveReport.ts`), opening a browser (`openReport.ts`) and clickable terminal links (`terminalLink.ts`). |
| `php/` | Small PHP helpers for the MySQL check and per-role database setup. |
| `scripts/pull-the-plug.sh` | The crash drill. |

---

## Limitations

- **Laravel first.** Finding a test's source file assumes PHP's PSR-4 layout (`Tests\` maps to
  `tests/`). With the pytest or generic adapter the Hunter works fully, but the Fixer reports
  `no_source_file` instead of editing.
- **The anti-cheat check reads text, not code.** It finds a Pest test by its name. A fix that
  renames or heavily restructures the test cannot be compared, and the report says
  `guard=not_checked`. The 60 test runs are still required.
- **A brand-new flaky test can block a fix once.** If another test fails for the very first time
  during a fix's full-suite runs, that run is counted against the fix.
- **The budget is checked between calls,** so the last call can go slightly over `MAX_USD`.
- **Not a sandbox.** See [Safety](#safety).
