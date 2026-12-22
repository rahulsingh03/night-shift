import { agent, runAgent, type ModelProvider } from "@future-agi/omega-core";
import { createReadFileTool, createWriteFileTool } from "../tools/fsTools.js";
import type { EventLog } from "../events/EventLog.js";
import { logToolDenials, type FileToolGuard } from "../tools/toolDenials.js";
import { createGetTaskTool } from "../tools/fixerQueueTools.js";
import { createRunTestsTool } from "../tools/testTools.js";
import { HYPOTHESIS_PREFIX, type QueueStore } from "../queue/QueueStore.js";
import { failOnRejectedKey } from "../supervisor/modelKey.js";
import { DEFAULT_MAX_TURNS } from "../config/env.js";
import { agentModelSettings, CONCISE_RETRY_NOTE, DEFAULT_MAX_OUTPUT_TOKENS, type ModelOutputSettings } from "../supervisor/modelOutput.js";
import type { SpendLedger } from "../supervisor/spendLedger.js";
import { withPerTaskTokenBudget } from "../supervisor/tokenBudget.js";

export interface FixInput {
  readonly testId: string;
  readonly category: string;
  readonly notes: string;
  readonly flakeRate: number;
  /** The previous attempt ran out of output tokens: ask for a short answer this time. */
  readonly concise?: boolean;
}

const NO_HYPOTHESIS_NOTE = "\n(no hypothesis yet: diagnose from the test and code yourself)";

/** True once the Hunter's hypothesis reached the notes; a Fixer never waits for one. */
export function hasHypothesis(notes: string): boolean {
  return notes.split("\n").some((line) => line.trimStart().startsWith(HYPOTHESIS_PREFIX));
}

/** A Fixer agent's job: edit the worktree until it believes the test is fixed, then stop. */
export interface FixerAgent {
  attemptFix(input: FixInput): Promise<void>;
}

/**
 * The --fake-model stand-in: does nothing at all. Used for the pull-the-plug test and any
 * `--fake-model` run where the point is to exercise claim/branch/verify/retry bookkeeping without
 * spending money or needing a model that can actually write working code for the target project. The Verifier will
 * naturally reject an unchanged file as still-flaky, which is the correct, honest outcome for a
 * fake run: it proves the pipeline's control flow, not that any code got fixed.
 */
export class FakeFixerAgent implements FixerAgent {
  async attemptFix(_input: FixInput): Promise<void> {
    return Promise.resolve();
  }
}

export interface RealFixerAgentOptions {
  readonly model: string;
  readonly providers?: readonly ModelProvider[];
  /** The Fixer worktree's appPath: read_file/write_file/run_tests are all sandboxed to exactly this. */
  readonly appPath: string;
  readonly store: QueueStore;
  readonly timeoutMs?: number;
  readonly spendLedger?: SpendLedger;
  readonly workerId?: string;
  /** Per-task token cap, enforced before each model call; defaults to a generous ceiling if unset. */
  readonly maxTokensPerTask?: number;
  /** The Fixer role's test-runner child env, handed to run_tests (never shown to the model). */
  readonly childEnv?: Readonly<Record<string, string>>;
  /** Repos the file tools must never reach: the target checkout and PROTECTED_REPO_PATHS. */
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
 * Calls a real model, through Omega's `runAgent`, to fix one flaky test. Tools: read_file,
 * write_file (sandboxed to the Fixer's own worktree; refuses .git/, vendor/, node_modules/ and any
 * .env* file — see assertWritablePath), run_tests, and the one read-only queue_getTask tool, per
 * the brief's tool list for the Fixer. The agent "says done" simply by finishing its turn (no more
 * tool calls); verification is entirely the caller's job (Verifier, plain code), never this
 * agent's own say-so.
 */
export class RealFixerAgent implements FixerAgent {
  constructor(private readonly options: RealFixerAgentOptions) {}

  async attemptFix(input: FixInput): Promise<void> {
    const guard: FileToolGuard = {
      ...(this.options.deniedRoots ? { deniedRoots: this.options.deniedRoots } : {}),
      ...(this.options.events ? { onDenied: logToolDenials(this.options.events, "fixer", input.testId) } : {}),
    };
    const readFile = createReadFileTool(this.options.appPath, guard);
    const writeFile = createWriteFileTool(this.options.appPath, guard);
    const runTests = createRunTestsTool({
      cwd: this.options.appPath,
      ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      ...(this.options.childEnv ? { env: this.options.childEnv } : {}),
    });
    const getTask = createGetTaskTool(this.options.store);

    const instructions = [
      "You are the Night Shift Fixer. You have been given one flaky test in the target project to fix,",
      "and nothing else. Read the failing test and the code it exercises with read_file. Make the",
      "smallest change that removes the flakiness without weakening the test: never delete or skip the",
      "test, never remove an assertion, never add a sleep/delay or a retry to mask the problem instead",
      "of fixing its cause. Use run_tests as often as you like to check your work. When you believe the",
      "test passes reliably, stop: a separate verifier will run it many more times before trusting it.",
    ].join(" ");

    const prompt = [
      `testId: ${input.testId}`,
      `hunter's category: ${input.category}`,
      // The Hunter's hypothesis is optional context: the Fixer may claim a task before it is recorded.
      `hunter's notes: ${hasHypothesis(input.notes) ? input.notes : input.notes + NO_HYPOTHESIS_NOTE}`,
      `observed flake rate: ${input.flakeRate}`,
      ...(input.concise ? ["", CONCISE_RETRY_NOTE] : []),
    ].join("\n");

    const spec = agent({
      name: "Night Shift Fixer",
      instructions,
      model: this.options.model,
      tools: [readFile, writeFile, runTests, getTask],
    });

    const budgetedRunOptions = withPerTaskTokenBudget(
      this.options.maxTokensPerTask ?? DEFAULT_MAX_TOKENS_PER_TASK,
      this.options.providers
    );
    const modelSettings = agentModelSettings(this.options.model, this.options.output ?? { maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS }, this.options.providers);
    const result = await failOnRejectedKey(this.options.model, () => runAgent(spec, prompt, { ...budgetedRunOptions, maxTurns: this.options.maxTurns ?? DEFAULT_MAX_TURNS, run: { modelSettings } }));
    this.options.spendLedger?.recordRunOutput(
      this.options.workerId ?? "fixer",
      result.modelSelection?.effective ?? this.options.model,
      result.usage
    );
  }
}
