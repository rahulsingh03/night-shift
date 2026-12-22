/**
 * The flaky-test task state machine (see M1 in the brief):
 *
 *   candidate -> confirmed_flaky -> fixing -> fixed
 *                                          -> needs_human
 *   fixed -> needs_human                (a later regression check found the fix no longer holds)
 *   candidate -> broken                 (report only, never fixed)
 *   candidate -> unstable_environment   (suspected flaky, but not reproducible after a state reset)
 *   candidate -> (ignored, not stored as a terminal state; just never promoted)
 */
export type TaskState =
  | "candidate"
  | "confirmed_flaky"
  | "fixing"
  | "fixed"
  | "needs_human"
  | "broken"
  | "unstable_environment";

export const TASK_STATES: readonly TaskState[] = [
  "candidate",
  "confirmed_flaky",
  "fixing",
  "fixed",
  "needs_human",
  "broken",
  "unstable_environment",
];

/**
 * "order_dependent" is measured by code (passes alone, fails in the full suite) and never replaced by
 * a hypothesis; the others, including "order", are the Hunter agent's reading of the evidence.
 */
export type FlakeCategory = "time" | "order" | "race" | "randomness" | "external_service" | "order_dependent" | "unknown";

export interface TaskRecord {
  readonly id: number;
  readonly testId: string;
  readonly state: TaskState;
  readonly claimedBy: string | null;
  readonly leaseExpiresAt: string | null;
  readonly attempts: number;
  readonly flakeRate: number | null;
  readonly category: FlakeCategory | null;
  readonly notes: string | null;
  readonly updatedAt: string;
}
