import { agent, runAgent, type ModelProvider } from "@future-agi/omega-core";
import type { FlakeCategory } from "../queue/types.js";
import type { EventLog } from "../events/EventLog.js";
import { createReadFileTool } from "../tools/fsTools.js";
import { logToolDenials } from "../tools/toolDenials.js";
import { failOnRejectedKey } from "../supervisor/modelKey.js";
import { DEFAULT_MAX_TURNS } from "../config/env.js";
import { agentModelSettings, DEFAULT_MAX_OUTPUT_TOKENS, type ModelOutputSettings } from "../supervisor/modelOutput.js";
import { createRecordHypothesisTool } from "../tools/queueTools.js";
import { createRunTestsTool } from "../tools/testTools.js";
import type { QueueStore } from "../queue/QueueStore.js";
import type { SpendLedger } from "../supervisor/spendLedger.js";
import { withPerTaskTokenBudget } from "../supervisor/tokenBudget.js";

export interface HypothesisInput {
  readonly testId: string;
  readonly flakeRate: number;
  /** A bounded sample of recent failure/error messages (HunterTallyStore already caps this). */
  readonly failureMessages: readonly string[];
}

export interface Hypothesis {
  readonly category: FlakeCategory;
  readonly notes: string;
}

/** One agent run's job: after a test is confirmed flaky, read the evidence and write a hypothesis. */
export interface HunterAgent {
  hypothesize(input: HypothesisInput): Promise<Hypothesis>;
}

// Deliberately no \b word-boundary anchors: several terms ("expir" for expired/expiry, "now()"
// ending in a non-word character) have no word boundary where one would be needed, which silently
// drops the intended match. A plain case-insensitive substring/alternation is adequate for a
// heuristic fallback that is never the only source of truth (RealHunterAgent prefers the model's
// own classification; this is only the --fake-model stand-in and its safety-net fallback).
const KEYWORD_CATEGORIES: ReadonlyArray<{ readonly pattern: RegExp; readonly category: FlakeCategory }> = [
  { pattern: /sleep|now\(\)|carbon|timestamp|expir|ttl/i, category: "time" },
  { pattern: /duplicate entry|already exists|unique constraint|shared state|order of/i, category: "order" },
  { pattern: /deadlock|lock wait timeout|race condition|racing|concurrent/i, category: "race" },
  { pattern: /faker|random|str::random|uuid|rand\(/i, category: "randomness" },
  { pattern: /connection refused|timed out|redis|kafka|curl|econnrefused|getaddrinfo/i, category: "external_service" },
];

/** Keyword classification over the sampled failure messages, used both standalone and as a fallback. */
export function classifyByKeyword(failureMessages: readonly string[]): FlakeCategory {
  const combined = failureMessages.join(" \n ");
  for (const { pattern, category } of KEYWORD_CATEGORIES) {
    if (pattern.test(combined)) return category;
  }
  return "unknown";
}

/**
 * The --fake-model stand-in: a deterministic, no-cost, no-network classification from the failure
 * evidence alone. Used for every automated test and for `--fake-model` runs of the real pipeline.
 */
export class FakeHunterAgent implements HunterAgent {
  async hypothesize(input: HypothesisInput): Promise<Hypothesis> {
    const category = classifyByKeyword(input.failureMessages);
    const evidence = input.failureMessages[0] ?? "no failure message was captured";
    return Promise.resolve({
      category,
      // No rate here: the measured rate is code's alone (see flakeMeasurement.ts).
      notes: `[fake-model] evidence: ${evidence}`,
    });
  }
}

export interface RealHunterAgentOptions {
  /** "vendor:model" id, or a test double's own id when `providers` supplies it. */
  readonly model: string;
  /** Override the provider Omega builds from `model` (used by tests with scriptedModel/echoModel). */
  readonly providers?: readonly ModelProvider[];
  /** The hunter worktree's appPath: read_file and run_tests are both sandboxed to exactly this. */
  readonly appPath: string;
  readonly store: QueueStore;
  /** Cross-process spend tracking; absent (e.g. --fake-model) means spend is never recorded. */
  readonly spendLedger?: SpendLedger;
  readonly workerId?: string;
  /** Per-task token cap, enforced before each model call; defaults to a generous ceiling if unset. */
  readonly maxTokensPerTask?: number;
  /** The Hunter role's test-runner child env, handed to run_tests (never shown to the model). */
  readonly childEnv?: Readonly<Record<string, string>>;
  /** Repos read_file must never reach: the target checkout and PROTECTED_REPO_PATHS. */
  readonly deniedRoots?: readonly string[];
  /** Where refused paths are logged (tool_denied). */
  readonly events?: EventLog;
  /** Reply size and reasoning effort; default DEFAULT_MAX_OUTPUT_TOKENS and the provider's effort. */
  readonly output?: ModelOutputSettings;
  /** Model turns before Omega forces a final answer; default DEFAULT_MAX_TURNS (Omega's own is 8). */
  readonly maxTurns?: number;
}

const DEFAULT_MAX_TOKENS_PER_TASK = 200_000;

/**
 * Calls a real model, through Omega's own `runAgent`, to write one hypothesis. The agent is given
 * read_file (to inspect the failing test's source) and run_tests (both sandboxed to the Hunter's
 * own worktree), plus the single queue_recordHypothesis tool through which its judgement reaches
 * the task database — the only Omega tool wired for Hunter, per the brief's "NO write tools" rule.
 *
 * If the model's turn ends without ever calling queue_recordHypothesis (it ignored the instruction,
 * or the run was cut short), the orchestrator still needs a hypothesis: it falls back to the same
 * keyword classification FakeHunterAgent uses, so a misbehaving model can never leave a confirmed
 * task without a category and stall the queue.
 */
export class RealHunterAgent implements HunterAgent {
  constructor(private readonly options: RealHunterAgentOptions) {}

  async hypothesize(input: HypothesisInput): Promise<Hypothesis> {
    const readFile = createReadFileTool(this.options.appPath, {
      ...(this.options.deniedRoots ? { deniedRoots: this.options.deniedRoots } : {}),
      ...(this.options.events ? { onDenied: logToolDenials(this.options.events, "hunter", input.testId) } : {}),
    });
    const runTests = createRunTestsTool({
      cwd: this.options.appPath,
      ...(this.options.childEnv ? { env: this.options.childEnv } : {}),
    });
    const recordHypothesis = createRecordHypothesisTool(this.options.store);

    const instructions = [
      "You are the Night Shift Hunter's flakiness analyst.",
      "A test in the target project has already been confirmed flaky by repeated runs. Your only job is to classify why.",
      "Read the evidence below, optionally use read_file to inspect the test's source, then call",
      "queue_recordHypothesis exactly once with your category and notes. Categories: time, order,",
      "race, randomness, external_service, unknown. Cite the specific evidence in notes.",
    ].join(" ");

    const prompt = [
      `testId: ${input.testId}`,
      `flakeRate: ${input.flakeRate}`,
      "failureMessages:",
      ...input.failureMessages.map((message, index) => `  ${index + 1}. ${message}`),
    ].join("\n");

    const spec = agent({
      name: "Night Shift Hunter analyst",
      instructions,
      model: this.options.model,
      tools: [readFile, runTests, recordHypothesis],
    });

    const budgetedRunOptions = withPerTaskTokenBudget(
      this.options.maxTokensPerTask ?? DEFAULT_MAX_TOKENS_PER_TASK,
      this.options.providers
    );
    const modelSettings = agentModelSettings(this.options.model, this.options.output ?? { maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS }, this.options.providers);
    const result = await failOnRejectedKey(this.options.model, () => runAgent(spec, prompt, { ...budgetedRunOptions, maxTurns: this.options.maxTurns ?? DEFAULT_MAX_TURNS, run: { modelSettings } }));
    this.options.spendLedger?.recordRunOutput(
      this.options.workerId ?? "hunter",
      result.modelSelection?.effective ?? this.options.model,
      result.usage
    );

    const task = this.options.store.getByTestId(input.testId);
    if (task?.category && task.category !== "unknown" && task.notes) {
      return { category: task.category, notes: task.notes };
    }
    // the model never called the tool (or classified "unknown" with no notes): fall back so the
    // task always ends up with a usable hypothesis rather than stalling.
    const fallback = classifyByKeyword(input.failureMessages);
    const notes = `[fallback: the model did not record a hypothesis] evidence: ${input.failureMessages[0] ?? "none captured"}`;
    this.options.store.recordHypothesis(input.testId, { category: fallback, notes });
    return { category: fallback, notes };
  }
}
