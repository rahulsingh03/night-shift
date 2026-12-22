/**
 * Central place that reads Night Shift's own configuration from process.env.
 * Nothing here hardcodes a model, a path or a budget: every value either comes from
 * an environment variable or a documented, named default.
 */

import { isAbsolute, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isAtOrInside, realPathOf } from "./realPath.js";
import { looksLikeSecret } from "./secrets.js";
import { DEFAULT_MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS_LIMIT, REASONING_EFFORTS } from "../supervisor/modelOutput.js";

/**
 * Night Shift's own package root (the directory holding package.json). This file lives at
 * src/config/env.ts (dev, via tsx) or dist/config/env.js (built), so two levels up is the root in
 * both cases. Every relative path setting resolves against this, never against process.cwd() or a
 * child process's cwd: a relative path handed to a worker that later spawns with a different cwd is
 * exactly how run-20261221-204501's Hunter looked for .work/hunter/backend/.work/hunter/backend/...
 */
export const NIGHTSHIFT_PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");

export interface NightShiftConfig {
  /** Provider-prefixed model id, e.g. "openai:gpt-4o-mini". Required outside --fake-model runs. */
  readonly omegaModel: string | undefined;
  /** Absolute path to the target repo (Drop is the first supported target) this run hunts and fixes flaky tests in. */
  readonly targetRepoPath: string;
  /**
   * Subdirectory of the target repo holding composer.json/phpunit.xml/tests (Drop: "backend").
   * A property of the target repo, not of Night Shift's own behavior, so it is named TARGET_*
   * like TARGET_REPO_PATH rather than NIGHTSHIFT_*. Git worktrees are still created at the target
   * repo's own root; only appPath (worktree root + this subdir) is where tests actually run.
   */
  readonly appSubdir: string;
  /**
   * Which TestFrameworkAdapter drives the target project's tests: "auto" (default) detects Pest
   * then pytest then, only if TARGET_TEST_COMMAND is set, the generic command adapter; "pest",
   * "pytest", and "generic" each force one. See src/adapters/selectAdapter.ts.
   */
  readonly targetAdapter: "auto" | "pest" | "pytest" | "generic";
  /** Required for TARGET_ADAPTER=generic: the shell command template that runs the target's tests. */
  readonly targetTestCommand: string | undefined;
  /** Optional for TARGET_ADAPTER=generic: where that command writes JUnit XML; see GenericCommandAdapter. */
  readonly targetJunitPath: string | undefined;
  /** How many hours one run is allowed to work before stopping gracefully. */
  readonly runHours: number;
  /** Hard USD spend cap for the whole run. */
  readonly maxUsd: number;
  /** Prefix for a per-worktree test database name. */
  readonly dbPrefix: string;
  /** Prefix for a per-worktree cache store name/namespace. */
  readonly cachePrefix: string;
  /** Prefix for per-worktree Redis keys. */
  readonly redisPrefix: string;
  /** Prefix for a per-worktree queue connection/name. */
  readonly queuePrefix: string;
  /** Host Night Shift's own test runs use to reach the target's MySQL (outside its Docker network). Unused by non-Laravel adapters. */
  readonly dbHost: string;
  readonly dbPort: number;
  /** Host Night Shift's own test runs use to reach the target's Redis. Unused by non-Laravel adapters. */
  readonly redisHost: string;
  readonly redisPort: number;
  /**
   * MySQL user for every Night Shift test run and the per-role database bootstrap
   * (NIGHTSHIFT_DB_USERNAME); meant to be a user with grants only on nightshift_test_%. Passed to
   * each worker's test runs as DB_USERNAME. Undefined means "not configured": the role's own
   * .env.testing is the only source.
   */
  readonly dbUsername: string | undefined;
  /**
   * NIGHTSHIFT_DB_PASSWORD. Secret: only ever handed to a child process's env, never to an event,
   * log line or error message (spawnWithTimeout redacts it from captured output).
   */
  readonly dbPassword: string | undefined;
  /** Absolute path to the SQLite file backing the QueueStore (resolved against nightShiftRoot). */
  readonly queueDbPath: string;
  /** Absolute directory holding runs/<run-id>/events.jsonl (resolved against nightShiftRoot). */
  readonly runsRoot: string;
  /** Absolute directory holding .work/hunter and .work/fixer (resolved against nightShiftRoot). */
  readonly workRoot: string;
  /** Absolute Night Shift package root every relative path setting above was resolved against. */
  readonly nightShiftRoot: string;
  /**
   * PROTECTED_REPO_PATHS: absolute repo roots Night Shift must never run against (TARGET_REPO_PATH
   * may not be one or sit inside one) and never place a worktree in. Comma-separated in the env.
   */
  readonly protectedRepoPaths: readonly string[];
  /**
   * TARGET_CLONE_PATHS: paths relative to the target repo (e.g. backend/public/build) that are
   * untracked or ignored there, yet a test run needs; each is cloned (never symlinked) into every
   * worktree at setup. Comma-separated in the env; each must stay inside the repo.
   */
  readonly targetClonePaths: readonly string[];
  /** True when the run must make no real model calls and spend nothing. */
  readonly fakeModel: boolean;
  /**
   * Per-task token cap, enforced before each model call fires (Omega's own OmegaSpendBudgetLedger,
   * fail-closed), satisfying the brief's "per-task caps on tokens and time" rule for tokens; the
   * time half is each tool/test-runner call's own timeoutMs.
   */
  readonly maxTokensPerTask: number;
  /** Generated tokens per model reply, thinking included (NIGHTSHIFT_MAX_OUTPUT_TOKENS). */
  readonly maxOutputTokens: number;
  /** Native reasoning effort (NIGHTSHIFT_REASONING_EFFORT); undefined: the provider's default. */
  readonly reasoningEffort: string | undefined;
  /** Model turns per agent run before Omega forces a final answer (NIGHTSHIFT_MAX_TURNS; Omega's own default is 8). */
  readonly maxTurns: number;
}

const DEFAULT_RUN_HOURS = 6;
const DEFAULT_MAX_USD = 5;
const DEFAULT_DB_PREFIX = "nightshift_test_";
const DEFAULT_CACHE_PREFIX = "nightshift_cache_";
const DEFAULT_REDIS_PREFIX = "nightshift:";
const DEFAULT_QUEUE_PREFIX = "nightshift_queue_";
const DEFAULT_QUEUE_DB_PATH = ".omega-state/nightshift.sqlite";
const DEFAULT_APP_SUBDIR = "backend";
const DEFAULT_DB_HOST = "127.0.0.1";
const DEFAULT_DB_PORT = 3306;
const DEFAULT_REDIS_HOST = "127.0.0.1";
const DEFAULT_REDIS_PORT = 6379;
const DEFAULT_RUNS_ROOT = "runs";
const DEFAULT_WORK_ROOT = ".work";
const DEFAULT_MAX_TOKENS_PER_TASK = 200_000;
const DEFAULT_TARGET_ADAPTER = "auto";
const VALID_TARGET_ADAPTERS = ["auto", "pest", "pytest", "generic"] as const;
type TargetAdapterSetting = (typeof VALID_TARGET_ADAPTERS)[number];

export class NightShiftConfigError extends Error {}

function readTargetAdapter(env: NodeJS.ProcessEnv): TargetAdapterSetting {
  const raw = env.TARGET_ADAPTER?.trim();
  if (!raw) return DEFAULT_TARGET_ADAPTER;
  if (!(VALID_TARGET_ADAPTERS as readonly string[]).includes(raw)) {
    throw new NightShiftConfigError(
      `TARGET_ADAPTER must be one of ${VALID_TARGET_ADAPTERS.join(", ")}; got ${JSON.stringify(raw)}.`
    );
  }
  return raw as TargetAdapterSetting;
}

function readRequired(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new NightShiftConfigError(`${name} is required but was not set.`);
  }
  return value;
}

function readPositiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new NightShiftConfigError(`${name} must be a positive number; got ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

function readMaxOutputTokens(env: NodeJS.ProcessEnv): number {
  const name = "NIGHTSHIFT_MAX_OUTPUT_TOKENS";
  const raw = env[name]?.trim();
  if (!raw) return DEFAULT_MAX_OUTPUT_TOKENS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_OUTPUT_TOKENS_LIMIT) {
    throw new NightShiftConfigError(`${name} must be a whole number from 1 to ${MAX_OUTPUT_TOKENS_LIMIT}; got ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

export const DEFAULT_MAX_TURNS = 20;
const MAX_TURNS_LIMIT = 100;

function readMaxTurns(env: NodeJS.ProcessEnv): number {
  const raw = env.NIGHTSHIFT_MAX_TURNS?.trim();
  if (!raw) return DEFAULT_MAX_TURNS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TURNS_LIMIT) {
    throw new NightShiftConfigError(`NIGHTSHIFT_MAX_TURNS must be a whole number from 1 to ${MAX_TURNS_LIMIT}; got ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

function readReasoningEffort(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.NIGHTSHIFT_REASONING_EFFORT?.trim().toLowerCase();
  if (!raw) return undefined;
  if (!(REASONING_EFFORTS as readonly string[]).includes(raw)) {
    throw new NightShiftConfigError(`NIGHTSHIFT_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(", ")}, or unset; got ${JSON.stringify(raw)}.`);
  }
  return raw;
}

export function readFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name];
  return raw === "1" || raw === "true";
}

/** Parses PROTECTED_REPO_PATHS (comma-separated); every entry must be absolute, never guessed against a cwd. */
function readProtectedRepoPaths(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PROTECTED_REPO_PATHS?.trim();
  if (!raw) return [];
  const entries = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  for (const entry of entries) {
    if (!isAbsolute(entry)) {
      throw new NightShiftConfigError(`PROTECTED_REPO_PATHS entries must be absolute paths; got ${JSON.stringify(entry)}.`);
    }
  }
  return entries.map((entry) => resolve(entry));
}

/** Parses TARGET_CLONE_PATHS: comma-separated, relative, normalized, never escaping the repo. */
function readClonePaths(env: NodeJS.ProcessEnv): string[] {
  const raw = env.TARGET_CLONE_PATHS?.trim();
  if (!raw) return [];
  const entries = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  return entries.map((entry) => {
    let normalized = posix.normalize(entry.replace(/\\/g, "/"));
    while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    if (isAbsolute(entry) || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
      throw new NightShiftConfigError(
        `TARGET_CLONE_PATHS entries must be relative paths inside the target repo; got ${JSON.stringify(entry)}.`
      );
    }
    return normalized;
  });
}

/**
 * OMEGA_MODEL is stored in run.json and logged, so it must be a provider:model id and nothing else.
 * The value itself is left out of the error: it may be a key pasted into the wrong setting.
 */
function readModel(env: NodeJS.ProcessEnv): string | undefined {
  const model = env.OMEGA_MODEL?.trim() || undefined;
  if (model !== undefined && (!/^[a-z0-9_-]+:\S+$/i.test(model) || looksLikeSecret(model))) {
    throw new NightShiftConfigError("OMEGA_MODEL must look like provider:model, e.g. openai:gpt-4o-mini, and never contain an API key.");
  }
  return model;
}

/** Refuses a folder Night Shift writes to when it is inside the target repo or a protected one. */
function assertOwnFolder(name: string, path: string, foreignRepos: readonly string[]): string {
  const hit = findProtectedRoot(path, foreignRepos);
  if (hit !== null) {
    throw new NightShiftConfigError(`${name} ${JSON.stringify(path)} is inside ${JSON.stringify(hit)}, a repo Night Shift must not write to; refusing to start.`);
  }
  return path;
}

/** The runs folder alone, for reading a run.json before the rest of the config is known (--resume). */
export function resolveRunsRoot(env: NodeJS.ProcessEnv, nightShiftRoot: string = NIGHTSHIFT_PACKAGE_ROOT): string {
  return toAbsolute(nightShiftRoot, env.NIGHTSHIFT_RUNS_ROOT?.trim() || DEFAULT_RUNS_ROOT);
}

/** The protected path `candidate` resolves to or inside (by realpath), or null. */
export function findProtectedRoot(candidate: string, protectedRepoPaths: readonly string[]): string | null {
  const realCandidate = realPathOf(candidate);
  return protectedRepoPaths.find((protectedPath) => isAtOrInside(realPathOf(protectedPath), realCandidate)) ?? null;
}

/**
 * A one-line, secret-free description of the resolved config for the config_resolved event:
 * the DB password is reported only as set/unset, never its value.
 */
export function redactedConfigSummary(config: NightShiftConfig): string {
  return [
    `targetRepoPath=${config.targetRepoPath}`,
    `appSubdir=${config.appSubdir}`,
    `targetAdapter=${config.targetAdapter}`,
    `model=${config.omegaModel ?? "none"}`,
    `fakeModel=${config.fakeModel}`,
    `runHours=${config.runHours}`,
    `maxUsd=${config.maxUsd}`,
    `maxOutputTokens=${config.maxOutputTokens}`,
    `reasoningEffort=${config.reasoningEffort ?? "provider default"}`,
    `maxTurns=${config.maxTurns}`,
    `db=${config.dbHost}:${config.dbPort}`,
    `dbUsername=${config.dbUsername ?? "unset"}`,
    `dbPassword=${config.dbPassword === undefined ? "unset" : "[redacted]"}`,
    `redis=${config.redisHost}:${config.redisPort}`,
    `dbPrefix=${config.dbPrefix}`,
    `workRoot=${config.workRoot}`,
    `runsRoot=${config.runsRoot}`,
    `protectedRepoPaths=${config.protectedRepoPaths.length > 0 ? config.protectedRepoPaths.join(",") : "none"}`,
    `targetClonePaths=${config.targetClonePaths.length > 0 ? config.targetClonePaths.join(",") : "none"}`,
  ].join(" ");
}

/** Resolves a path setting to absolute against `root`; an already-absolute value is only normalized. */
function toAbsolute(root: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(root, value);
}

/**
 * Load Night Shift's configuration from the given environment (defaults to process.env).
 * Throws NightShiftConfigError with a specific field name on a missing or invalid value.
 * workRoot, runsRoot and queueDbPath are always returned absolute, resolved once here against
 * `nightShiftRoot` (default {@link NIGHTSHIFT_PACKAGE_ROOT}), so every process -- supervisor and
 * each worker -- derives byte-identical absolute paths no matter what its own cwd is.
 * The result is frozen: config is resolved once and never mutated afterwards. Refuses (throws) when
 * TARGET_REPO_PATH resolves to or inside any PROTECTED_REPO_PATHS entry.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  nightShiftRoot: string = NIGHTSHIFT_PACKAGE_ROOT
): NightShiftConfig {
  const fakeModel = readFlag(env, "NIGHTSHIFT_FAKE_MODEL");
  const omegaModel = readModel(env);
  if (!fakeModel && !omegaModel) {
    throw new NightShiftConfigError(
      "OMEGA_MODEL is required unless NIGHTSHIFT_FAKE_MODEL=1 (fake-model mode)."
    );
  }

  // Absolute too: it is git's cwd for every worktree command. A relative value keeps its old
  // meaning (relative to where the operator launched Night Shift) but is fixed once, here.
  const targetRepoPath = resolve(readRequired(env, "TARGET_REPO_PATH"));
  const protectedRepoPaths = Object.freeze(readProtectedRepoPaths(env));
  const protectedHit = findProtectedRoot(targetRepoPath, protectedRepoPaths);
  if (protectedHit !== null) {
    throw new NightShiftConfigError(
      `TARGET_REPO_PATH ${JSON.stringify(targetRepoPath)} is, or is inside, protected repo ${JSON.stringify(protectedHit)} (PROTECTED_REPO_PATHS); refusing to start.`
    );
  }

  const foreignRepos = [targetRepoPath, ...protectedRepoPaths];
  const workRoot = toAbsolute(nightShiftRoot, env.NIGHTSHIFT_WORK_ROOT?.trim() || DEFAULT_WORK_ROOT);

  return Object.freeze({
    omegaModel,
    targetRepoPath,
    protectedRepoPaths,
    targetClonePaths: Object.freeze(readClonePaths(env)),
    appSubdir: env.TARGET_APP_SUBDIR?.trim() || DEFAULT_APP_SUBDIR,
    targetAdapter: readTargetAdapter(env),
    targetTestCommand: env.TARGET_TEST_COMMAND?.trim() || undefined,
    targetJunitPath: env.TARGET_JUNIT_PATH?.trim() || undefined,
    runHours: readPositiveNumber(env, "RUN_HOURS", DEFAULT_RUN_HOURS),
    maxUsd: readPositiveNumber(env, "MAX_USD", DEFAULT_MAX_USD),
    dbPrefix: env.NIGHTSHIFT_DB_PREFIX?.trim() || DEFAULT_DB_PREFIX,
    cachePrefix: env.NIGHTSHIFT_CACHE_PREFIX?.trim() || DEFAULT_CACHE_PREFIX,
    redisPrefix: env.NIGHTSHIFT_REDIS_PREFIX?.trim() || DEFAULT_REDIS_PREFIX,
    queuePrefix: env.NIGHTSHIFT_QUEUE_PREFIX?.trim() || DEFAULT_QUEUE_PREFIX,
    dbHost: env.NIGHTSHIFT_DB_HOST?.trim() || DEFAULT_DB_HOST,
    dbPort: readPositiveNumber(env, "NIGHTSHIFT_DB_PORT", DEFAULT_DB_PORT),
    redisHost: env.NIGHTSHIFT_REDIS_HOST?.trim() || DEFAULT_REDIS_HOST,
    redisPort: readPositiveNumber(env, "NIGHTSHIFT_REDIS_PORT", DEFAULT_REDIS_PORT),
    dbUsername: env.NIGHTSHIFT_DB_USERNAME?.trim() || undefined,
    // not trimmed: a password may legitimately start or end with whitespace
    dbPassword: env.NIGHTSHIFT_DB_PASSWORD === undefined || env.NIGHTSHIFT_DB_PASSWORD === "" ? undefined : env.NIGHTSHIFT_DB_PASSWORD,
    queueDbPath: toAbsolute(nightShiftRoot, env.NIGHTSHIFT_QUEUE_DB_PATH?.trim() || DEFAULT_QUEUE_DB_PATH),
    runsRoot: assertOwnFolder("NIGHTSHIFT_RUNS_ROOT", resolveRunsRoot(env, nightShiftRoot), foreignRepos),
    workRoot: assertOwnFolder("NIGHTSHIFT_WORK_ROOT", workRoot, foreignRepos),
    nightShiftRoot,
    fakeModel,
    maxTokensPerTask: readPositiveNumber(env, "NIGHTSHIFT_MAX_TOKENS_PER_TASK", DEFAULT_MAX_TOKENS_PER_TASK),
    maxOutputTokens: readMaxOutputTokens(env),
    reasoningEffort: readReasoningEffort(env),
    maxTurns: readMaxTurns(env),
  });
}
