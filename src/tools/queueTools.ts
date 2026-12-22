import { tool } from "@future-agi/omega-core";
import type { FlakeCategory } from "../queue/types.js";
import type { QueueStore } from "../queue/QueueStore.js";

const CATEGORIES: readonly FlakeCategory[] = ["time", "order", "race", "randomness", "external_service", "unknown"];

function isFlakeCategory(value: string): value is FlakeCategory {
  return (CATEGORIES as readonly string[]).includes(value);
}

/**
 * The one queue_* tool the Hunter agent gets: it records its read of *why* a test the plain-code
 * round-runner already confirmed flaky misbehaves. This is the only path by which the agent's own
 * judgement reaches the task database, and it goes through QueueStore exactly as M1 requires
 * ("agents reach it only through tools") — this tool's execute is the tool, QueueStore remains the
 * only code that opens the database connection.
 */
export function createRecordHypothesisTool(store: QueueStore) {
  return tool({
    name: "queue_recordHypothesis",
    description:
      "Record your classification of why a confirmed-flaky test misbehaves. category must be one of: " +
      CATEGORIES.join(", ") +
      ". notes should cite the specific evidence (a failure message, a shared resource, a timing assumption) that led you there.",
    inputSchema: { testId: "string", category: "string", notes: "string" },
    execute: ({ testId, category, notes }: { testId: string; category: string; notes: string }) => {
      if (!isFlakeCategory(category)) {
        throw new Error(`category must be one of ${CATEGORIES.join(", ")}; got "${category}".`);
      }
      const result = store.recordHypothesis(testId, { category, notes });
      if (!result.recorded) {
        return { testId, skipped: true, state: result.state, reason: "the task moved on; nothing was recorded" };
      }
      return { testId: result.task.testId, category: result.task.category, notes: result.task.notes };
    },
  });
}
