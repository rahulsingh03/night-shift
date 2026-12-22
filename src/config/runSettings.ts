import { NightShiftConfigError, readFlag, type NightShiftConfig } from "./env.js";

/** What a run is started with, saved in run.json and used again by every --resume. */
export interface RunSettings {
  /** provider:model, never a key. null: none was configured (a fake-model run). */
  readonly model: string | null;
  readonly fakeModel: boolean;
  readonly maxUsd: number;
  readonly runHours: number;
}

export function runSettingsOf(config: NightShiftConfig): RunSettings {
  return { model: config.omegaModel ?? null, fakeModel: config.fakeModel, maxUsd: config.maxUsd, runHours: config.runHours };
}

/** The recorded settings; `model` is undefined for a run.json written before it was saved. */
export type RecordedSettings = Omit<RunSettings, "model"> & { readonly model: string | null | undefined };

export interface ResumeSettings {
  /** `env` with the four settings set to the values this session must use. */
  readonly env: NodeJS.ProcessEnv;
  /** What --override-model changed, e.g. "MAX_USD 5 -> 10"; empty when nothing did. */
  readonly overridden: readonly string[];
}

function settingIn(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

/**
 * Decides a resumed session's model, fake-model mode, budget and hours. An environment value that is
 * unset, or equal to what run.json has, means the recorded one. A different one is refused, naming
 * both, unless `override` (--override-model): a resume never switches anything silently.
 */
export function resolveResumeSettings(runId: string, recorded: RecordedSettings, env: NodeJS.ProcessEnv, override: boolean): ResumeSettings {
  const conflicts: string[] = [];
  /** The value to use: the current one only if it is set and differs. */
  const choose = <T>(name: string, was: T, now: T | undefined): T => {
    if (now === undefined || now === was) return was;
    conflicts.push(`${name} ${String(was ?? "(none recorded)")} -> ${String(now)}`);
    return now;
  };
  const numberIn = (name: string): number | undefined => {
    const raw = settingIn(env, name);
    return raw === undefined ? undefined : Number(raw);
  };

  const fakeNow = settingIn(env, "NIGHTSHIFT_FAKE_MODEL") === undefined ? undefined : readFlag(env, "NIGHTSHIFT_FAKE_MODEL");
  const fakeModel = choose("NIGHTSHIFT_FAKE_MODEL", recorded.fakeModel, fakeNow);
  // A fake run started without a model has nothing for OMEGA_MODEL to conflict with, and stays fake.
  const modelIsMoot = fakeModel && !recorded.model;
  const model = modelIsMoot ? null : choose<string | null | undefined>("OMEGA_MODEL", recorded.model, settingIn(env, "OMEGA_MODEL"));
  const maxUsd = choose("MAX_USD", recorded.maxUsd, numberIn("MAX_USD"));
  const runHours = choose("RUN_HOURS", recorded.runHours, numberIn("RUN_HOURS"));

  if (conflicts.length > 0 && !override) {
    throw new NightShiftConfigError(
      `--resume ${runId}: the current settings differ from the ones this run was started with: ${conflicts.join("; ")}. ` +
        "Unset them (in the shell or .env) to resume with the recorded values, or add --override-model to switch to the current ones."
    );
  }
  return {
    env: {
      ...env,
      OMEGA_MODEL: model ?? "",
      NIGHTSHIFT_FAKE_MODEL: fakeModel ? "1" : "0",
      MAX_USD: String(maxUsd),
      RUN_HOURS: String(runHours),
    },
    overridden: conflicts,
  };
}

/**
 * The one environment both workers are spawned with. Everything the supervisor resolved is spelled
 * out, so a worker's own loadConfig() can only arrive at the same values.
 */
export function workerEnv(config: NightShiftConfig, base: NodeJS.ProcessEnv, runId: string): NodeJS.ProcessEnv {
  return {
    ...base,
    NIGHTSHIFT_RUN_ID: runId,
    OMEGA_MODEL: config.omegaModel ?? "",
    NIGHTSHIFT_FAKE_MODEL: config.fakeModel ? "1" : "0",
    MAX_USD: String(config.maxUsd),
    RUN_HOURS: String(config.runHours),
    NIGHTSHIFT_MAX_TOKENS_PER_TASK: String(config.maxTokensPerTask),
    NIGHTSHIFT_MAX_OUTPUT_TOKENS: String(config.maxOutputTokens),
    NIGHTSHIFT_REASONING_EFFORT: config.reasoningEffort ?? "",
    NIGHTSHIFT_MAX_TURNS: String(config.maxTurns),
    TARGET_REPO_PATH: config.targetRepoPath,
    NIGHTSHIFT_WORK_ROOT: config.workRoot,
    NIGHTSHIFT_RUNS_ROOT: config.runsRoot,
  };
}

/** A worker's config_resolved event: the settings it is really running with. No secrets. */
export function workerSettingsSummary(role: string, config: NightShiftConfig, deadlineAt: string): string {
  return (
    `role=${role} model=${config.omegaModel ?? "none"} fakeModel=${config.fakeModel} maxUsd=${config.maxUsd} runHours=${config.runHours} ` +
    `deadlineAt=${deadlineAt} maxTokensPerTask=${config.maxTokensPerTask} maxOutputTokens=${config.maxOutputTokens} reasoningEffort=${config.reasoningEffort ?? "provider default"} maxTurns=${config.maxTurns} workRoot=${config.workRoot}`
  );
}
