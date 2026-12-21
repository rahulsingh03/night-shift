import { createGenericCommandAdapter } from "./GenericCommandAdapter.js";
import { createPestAdapter, detectPest } from "./PestAdapter.js";
import { createPytestAdapter, detectPytest } from "./PytestAdapter.js";
import type { TestFrameworkAdapter } from "./types.js";

export type TargetAdapterName = "auto" | "pest" | "pytest" | "generic";

export class AdapterSelectionError extends Error {}

export interface SelectAdapterOptions {
  readonly targetAdapter: TargetAdapterName;
  readonly targetRepoPath: string;
  readonly appSubdir: string;
  /** Required for "generic"; also used by "auto" as its last-resort fallback when configured. */
  readonly targetTestCommand?: string | undefined;
  readonly targetJunitPath?: string | undefined;
}

function buildGenericAdapter(options: SelectAdapterOptions): TestFrameworkAdapter {
  if (!options.targetTestCommand) {
    throw new AdapterSelectionError(
      "TARGET_ADAPTER=generic requires TARGET_TEST_COMMAND (the shell command that runs the target project's tests)."
    );
  }
  return createGenericCommandAdapter({
    testCommandTemplate: options.targetTestCommand,
    ...(options.targetJunitPath ? { junitPathTemplate: options.targetJunitPath } : {}),
  });
}

/**
 * Auto-detect order: Pest (Drop, the first supported target) first, then pytest, then — only when
 * the operator has already configured one — the generic command. Nothing about an arbitrary repo
 * can tell Night Shift what command to run in it, so a bare "auto" with neither a recognized stack
 * nor a configured command is a clear, named config error rather than a silent guess.
 */
function autoDetect(options: SelectAdapterOptions): TestFrameworkAdapter {
  if (detectPest(options.targetRepoPath, options.appSubdir)) {
    return createPestAdapter({ targetRepoPath: options.targetRepoPath, appSubdir: options.appSubdir });
  }
  if (detectPytest(options.targetRepoPath, options.appSubdir)) {
    return createPytestAdapter();
  }
  if (options.targetTestCommand) {
    return buildGenericAdapter(options);
  }
  throw new AdapterSelectionError(
    `Could not auto-detect a test framework under ${options.targetRepoPath}/${options.appSubdir}. ` +
      'Set TARGET_ADAPTER to "pest", "pytest", or "generic" (with TARGET_TEST_COMMAND), or add the missing config file.'
  );
}

/** Picks and builds the one adapter a run uses, per TARGET_ADAPTER ("auto" by default). */
export function selectAdapter(options: SelectAdapterOptions): TestFrameworkAdapter {
  switch (options.targetAdapter) {
    case "pest":
      return createPestAdapter({ targetRepoPath: options.targetRepoPath, appSubdir: options.appSubdir });
    case "pytest":
      return createPytestAdapter();
    case "generic":
      return buildGenericAdapter(options);
    case "auto":
    default:
      return autoDetect(options);
  }
}
