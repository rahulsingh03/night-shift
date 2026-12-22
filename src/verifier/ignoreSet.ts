import type { QueueStore } from "../queue/QueueStore.js";

/**
 * The tests whose full-suite failures say nothing about a fix: every test in the queue past
 * `candidate` (confirmed_flaky, fixing, fixed, needs_human, broken, unstable_environment, ...), plus
 * every test with a failure in this run's Hunter tallies. A plain `candidate` is only a test the
 * Hunter has seen, which is nearly the whole suite: it counts only when it has failed. The caller
 * (the Verifier) removes the target and adds known_broken.
 */
export function fullSuiteIgnoreSet(queue: QueueStore, failureHistory?: () => readonly string[]): string[] {
  const ids = new Set(queue.listAll().filter((task) => task.state !== "candidate").map((task) => task.testId));
  for (const id of failureHistory?.() ?? []) ids.add(id);
  return [...ids].sort((a, b) => a.localeCompare(b));
}
