import { tool } from "@future-agi/omega-core";
import type { QueueStore } from "../queue/QueueStore.js";

/**
 * The Fixer's one queue_* tool: a read-only lookup of the task it was given, in case it wants the
 * Hunter's hypothesis (category/notes) again mid-run rather than only at the start of its prompt.
 * It cannot write through this tool: the Fixer never transitions queue state itself — the
 * orchestrator claims the task before the agent runs, and the Verifier (plain code) decides
 * fixed/needs_human/retry afterward, per the brief's "the Verifier is plain code, NOT the agent".
 */
export function createGetTaskTool(store: QueueStore) {
  return tool({
    name: "queue_getTask",
    description: "Look up the current state, category and notes Night Shift has recorded for a test id. Read-only.",
    inputSchema: { testId: "string" },
    annotations: { readOnly: true },
    execute: ({ testId }: { testId: string }) => {
      const task = store.getByTestId(testId);
      if (!task) return { found: false };
      return {
        found: true,
        state: task.state,
        category: task.category,
        notes: task.notes,
        flakeRate: task.flakeRate,
        attempts: task.attempts,
      };
    },
  });
}
