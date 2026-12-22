#!/usr/bin/env bash
# Pull-the-plug drill (bash 3.2 compatible): start Night Shift, let it run for a while, kill -9
# every one of its processes with no warning, resume the same run, then verify from events.jsonl
# and the queue database that no task "finished" during the dead window when no process existed
# at all. Prints PASS or FAIL and exits 0 or 1 to match.
#
# Usage: scripts/pull-the-plug.sh [wait-seconds]   (default 15)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_ROOT"

WAIT_SECONDS="${1:-15}"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

export NIGHTSHIFT_FAKE_MODEL=1
# Bound the whole drill: RUN_HOURS counts active time over both legs, so giving it (wait + 10)s
# means the resumed leg stops on its own shortly after it restarts, instead of running for the
# operator's real RUN_HOURS.
export RUN_HOURS
RUN_HOURS="$(node -e "console.log((${WAIT_SECONDS} + 10) / 3600)")"

RUNS_ROOT="${NIGHTSHIFT_RUNS_ROOT:-runs}"

echo "pull-the-plug: starting Night Shift (--fake-model, RUN_HOURS=${RUN_HOURS}) for ${WAIT_SECONDS}s before the kill..."

# Only run-* folders: the runs folder also holds night-shift.log, shared by all runs.
BEFORE_RUN_IDS="$(ls "$RUNS_ROOT" 2>/dev/null | grep '^run-' | sort || true)"

npm run nightshift -- --fake-model >/tmp/nightshift-pull-the-plug.log 2>&1 &
NS_PID=$!

sleep "$WAIT_SECONDS"

KILL_AT="$(node -e 'console.log(new Date().toISOString())')"
echo "pull-the-plug: kill -9 at ${KILL_AT}"

# Kill every Night Shift process this drill could have started: the supervisor itself, and both
# worker roles, however many restarts it went through. Process-group kill would be neater, but
# matching every known script by name is simpler to get right across shells and OSes, and this
# script's only job is to kill everything, so a broad match is the correct choice here.
kill -9 "$NS_PID" 2>/dev/null || true
pkill -9 -f "nightshift.ts" 2>/dev/null || true
pkill -9 -f "nightshift.js" 2>/dev/null || true
pkill -9 -f "hunterWorker" 2>/dev/null || true
pkill -9 -f "fixerWorker" 2>/dev/null || true
wait "$NS_PID" 2>/dev/null || true
sleep 1

AFTER_RUN_IDS="$(ls "$RUNS_ROOT" 2>/dev/null | grep '^run-' | sort || true)"
RUN_ID="$(comm -13 <(printf '%s\n' "$BEFORE_RUN_IDS") <(printf '%s\n' "$AFTER_RUN_IDS") | head -n1)"

if [ -z "$RUN_ID" ]; then
  echo "FAIL: could not determine which run id this drill started."
  exit 1
fi

echo "pull-the-plug: resuming run ${RUN_ID}..."
npm run nightshift -- --resume "$RUN_ID" --fake-model >/tmp/nightshift-pull-the-plug-resume.log 2>&1 &
RESUME_PID=$!
wait "$RESUME_PID" || true

echo "pull-the-plug: reconciling events.jsonl against the queue database..."
if npx tsx src/cli/reconcile.ts "$RUN_ID" "$KILL_AT"; then
  echo "PASS"
  exit 0
else
  echo "FAIL"
  exit 1
fi
