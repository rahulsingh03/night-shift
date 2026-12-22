#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, NIGHTSHIFT_PACKAGE_ROOT, type NightShiftConfig } from "../config/env.js";
import { loadRepoDotenv } from "../config/loadDotenv.js";
import { explainModelStatus, modelErrorText, modelHttpStatus, modelKeyEnvVar, pingModel } from "../supervisor/modelKey.js";
import { redisPing } from "../supervisor/redisPing.js";
import { configureWorkRoot, workRoot } from "../workspace/workRoot.js";
import { redactSecrets } from "../testrunner/spawnWithTimeout.js";

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  /** What was observed. Never contains a secret. */
  readonly detail: string;
  /** One line telling the operator what to do when ok is false (or when warn is set). */
  readonly hint: string;
  /** Not a failure (ok stays true, exit code unaffected), but worth the operator's attention. */
  readonly warn?: boolean;
}

export interface CommandResult {
  readonly status: number | null;
  readonly output: string;
}

/** Test injection points: production code shells out and opens real sockets. */
export interface DoctorDeps {
  readonly nodeVersion: string;
  readonly runCommand: (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) => CommandResult;
  readonly redisPing: (host: string, port: number) => Promise<string>;
  readonly mysqlProbeScript: string;
  /** Makes one tiny model call; rejects with the provider's error. */
  readonly pingModel: (model: string) => Promise<void>;
}

const MIN_NODE = [22, 18, 0] as const;
const MAX_MODEL_ERROR_CHARS = 300;

export function nodeVersionAtLeast(version: string, min: readonly number[] = MIN_NODE): boolean {
  const parts = version.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < min.length; i += 1) {
    const have = parts[i] ?? 0;
    const want = min[i] ?? 0;
    if (have !== want) return have > want;
  }
  return true;
}

function defaultRunCommand(command: string, args: readonly string[], env?: Readonly<Record<string, string>>): CommandResult {
  // Resolved through PATH by design: doctor's job is to check the tools on the operator's PATH.
  const result = spawnSync(command, args, { cwd: workRoot(), encoding: "utf8", timeout: 20_000, ...(env ? { env: { ...env } } : {}) });
  if (result.error) return { status: null, output: result.error.message };
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

export const DEFAULT_DOCTOR_DEPS: DoctorDeps = {
  nodeVersion: process.version,
  runCommand: defaultRunCommand,
  redisPing,
  pingModel,
  mysqlProbeScript: join(NIGHTSHIFT_PACKAGE_ROOT, "php", "doctor-mysql-probe.php"),
};

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

function toolCheck(deps: DoctorDeps, name: string, args: readonly string[], hint: string): DoctorCheck {
  const result = deps.runCommand(name, args);
  const ok = result.status === 0;
  const failure = firstLine(result.output) || `exit ${result.status}`;
  return { name, ok, detail: ok ? firstLine(result.output) : `not runnable: ${failure}`, hint };
}

function mysqlCheck(config: NightShiftConfig, deps: DoctorDeps): DoctorCheck {
  const name = "mysql";
  const hint = "Create the nightshift user with ALL on `nightshift\\_test\\_%`.* and set NIGHTSHIFT_DB_USERNAME / NIGHTSHIFT_DB_PASSWORD.";
  if (config.dbUsername === undefined) {
    return { name, ok: false, detail: "NIGHTSHIFT_DB_USERNAME is not set", hint };
  }
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    NIGHTSHIFT_DB_HOST: config.dbHost,
    NIGHTSHIFT_DB_PORT: String(config.dbPort),
    NIGHTSHIFT_DB_USERNAME: config.dbUsername,
    NIGHTSHIFT_DB_PASSWORD: config.dbPassword ?? "",
  };
  const result = deps.runCommand("php", [deps.mysqlProbeScript], env);
  const detail = redactSecrets(firstLine(result.output) || `exit ${result.status}`, env);
  return { name, ok: result.status === 0, detail: `${config.dbUsername}@${config.dbHost}:${config.dbPort}: ${detail}`, hint };
}

async function redisCheck(config: NightShiftConfig, deps: DoctorDeps): Promise<DoctorCheck> {
  const name = "redis";
  const hint = "Start Redis and point NIGHTSHIFT_REDIS_HOST / NIGHTSHIFT_REDIS_PORT at it.";
  try {
    const reply = await deps.redisPing(config.redisHost, config.redisPort);
    return { name, ok: reply === "+PONG", detail: `${config.redisHost}:${config.redisPort} replied ${reply}`, hint };
  } catch (error) {
    return { name, ok: false, detail: `${config.redisHost}:${config.redisPort}: ${(error as Error).message}`, hint };
  }
}

function workRootCheck(config: NightShiftConfig): DoctorCheck {
  const name = "work dir";
  const hint = "Make NIGHTSHIFT_WORK_ROOT (default .work/) a writable directory outside the target repo.";
  try {
    mkdirSync(config.workRoot, { recursive: true });
    const probe = join(config.workRoot, `.doctor-probe-${process.pid}`);
    writeFileSync(probe, "ok\n", "utf8");
    rmSync(probe);
    return { name, ok: true, detail: `${config.workRoot} is writable`, hint };
  } catch (error) {
    return { name, ok: false, detail: `${config.workRoot}: ${(error as Error).message}`, hint };
  }
}

function modelKeyCheck(config: NightShiftConfig, env: NodeJS.ProcessEnv): DoctorCheck {
  const name = "model key";
  if (config.fakeModel) return { name, ok: true, detail: "skipped (fake-model)", hint: "" };
  const model = config.omegaModel ?? "";
  const keyVar = modelKeyEnvVar(model);
  const set = (env[keyVar] ?? "").trim().length > 0;
  return {
    name,
    ok: set,
    detail: set ? `${keyVar} is set for ${model}` : `${keyVar} is not set for ${model}`,
    hint: `Set ${keyVar}, or run with --fake-model / NIGHTSHIFT_FAKE_MODEL=1.`,
  };
}

function modelCallHint(status: number | null, keyVar: string): string {
  if (status === 401) return `Set ${keyVar} to a valid key, or run with --fake-model.`;
  if (status === 402) return "Add credit to that account, or run with --fake-model.";
  if (status === 403) return `Give the key in ${keyVar} access to this model, or change OMEGA_MODEL.`;
  return "Check OMEGA_MODEL and your network, then run the doctor again.";
}

/** One tiny real call: a key can be set and still be revoked, out of credit or barred from the model. */
async function modelCallCheck(config: NightShiftConfig, env: NodeJS.ProcessEnv, deps: DoctorDeps): Promise<DoctorCheck> {
  const name = "model call";
  if (config.fakeModel) return { name, ok: true, detail: "skipped (fake-model)", hint: "" };
  const model = config.omegaModel ?? "";
  try {
    await deps.pingModel(model);
    return { name, ok: true, detail: `${model} answered`, hint: "" };
  } catch (error) {
    const status = modelHttpStatus(error);
    const detail = explainModelStatus(status, model) ?? `${model} failed: ${firstLine(modelErrorText(error, model, env)).slice(0, MAX_MODEL_ERROR_CHARS)}`;
    return { name, ok: false, detail, hint: modelCallHint(status, modelKeyEnvVar(model)) };
  }
}

/** Runs every check in order. Config problems (target path, protected-path rule) are reported, not thrown. */
export async function runDoctor(env: NodeJS.ProcessEnv = process.env, deps: DoctorDeps = DEFAULT_DOCTOR_DEPS, nightShiftRoot?: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [
    {
      name: "node",
      ok: nodeVersionAtLeast(deps.nodeVersion),
      detail: deps.nodeVersion,
      hint: "Install Node 22.18 or newer.",
    },
    toolCheck(deps, "git", ["--version"], "Install git and put it on PATH."),
    toolCheck(deps, "php", ["--version"], "Install PHP (with pdo_mysql) and put it on PATH."),
    toolCheck(deps, "composer", ["--version"], "Install Composer and put it on PATH."),
  ];

  let config: NightShiftConfig;
  try {
    config = nightShiftRoot === undefined ? loadConfig(env) : loadConfig(env, nightShiftRoot);
  } catch (error) {
    checks.push({
      name: "config",
      ok: false,
      detail: (error as Error).message,
      hint: "Fix TARGET_REPO_PATH / PROTECTED_REPO_PATHS (and other settings) in .env; see .env.example.",
    });
    return checks;
  }

  const gitTarget = deps.runCommand("git", ["-C", config.targetRepoPath, "rev-parse", "--show-toplevel"]);
  checks.push({
    name: "target repo",
    ok: gitTarget.status === 0,
    detail:
      gitTarget.status === 0
        ? `${config.targetRepoPath} is a git repo, outside every protected path (${config.protectedRepoPaths.length} configured)`
        : `${config.targetRepoPath}: ${firstLine(gitTarget.output)}`,
    hint: "Set TARGET_REPO_PATH to the absolute path of the target git checkout.",
  });
  checks.push(clonePathsCheck(config));
  checks.push(mysqlCheck(config, deps));
  checks.push(await redisCheck(config, deps));
  checks.push(workRootCheck(config));
  const modelKey = modelKeyCheck(config, env);
  checks.push(modelKey);
  if (modelKey.ok) checks.push(await modelCallCheck(config, env, deps));
  return checks;
}

export function formatCheck(check: DoctorCheck): string {
  let status = "FAIL";
  if (check.ok) status = check.warn ? "WARN" : "PASS";
  const head = `${status}  ${check.name.padEnd(12)} ${check.detail}`;
  const showHint = (!check.ok || check.warn === true) && check.hint !== "";
  return showHint ? `${head}\n      hint: ${check.hint}` : head;
}

/** WARN (never FAIL) when a TARGET_CLONE_PATHS entry does not exist in the target repo. */
export function clonePathsCheck(config: NightShiftConfig): DoctorCheck {
  const name = "clone paths";
  if (config.targetClonePaths.length === 0) return { name, ok: true, detail: "none configured", hint: "" };
  const missing = config.targetClonePaths.filter((path) => !existsSync(join(config.targetRepoPath, path)));
  if (missing.length === 0) {
    return { name, ok: true, detail: `all present: ${config.targetClonePaths.join(", ")}`, hint: "" };
  }
  return {
    name,
    ok: true,
    warn: true,
    detail: `missing in the target repo: ${missing.join(", ")}`,
    hint: "Build them in the target repo first (e.g. npm run build), or remove them from TARGET_CLONE_PATHS.",
  };
}

/** Every command the doctor runs starts in the work folder, like the rest of Night Shift's. */
function prepareWorkRoot(env: NodeJS.ProcessEnv): void {
  let path = join(NIGHTSHIFT_PACKAGE_ROOT, ".work");
  try {
    path = loadConfig(env).workRoot;
  } catch {
    // an invalid config is reported by runDoctor's own config check
  }
  mkdirSync(path, { recursive: true });
  configureWorkRoot(path);
}

async function main(): Promise<void> {
  const fakeModel = process.argv.includes("--fake-model");
  const env = fakeModel ? { ...process.env, NIGHTSHIFT_FAKE_MODEL: "1" } : process.env;
  prepareWorkRoot(env);
  const checks = await runDoctor(env);
  for (const check of checks) console.log(formatCheck(check));
  const failed = checks.filter((check) => !check.ok).length;
  console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  loadRepoDotenv();
  main().catch((error: unknown) => {
    process.stderr.write(`doctor: fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
