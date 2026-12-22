import { createProviderFromModel, ModelProviderHttpError } from "@future-agi/omega-core";
import { REDACTED, redactSecrets } from "../testrunner/spawnWithTimeout.js";
import { ModelKeyRejectedError } from "./workerHalt.js";

function providerOf(model: string): string {
  return model.split(":")[0] ?? model;
}

/** The env var a provider-prefixed model id needs, e.g. "openai:gpt-4o" -> OPENAI_API_KEY. */
export function modelKeyEnvVar(model: string): string {
  return `${providerOf(model).toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

/** The HTTP status the model provider answered with (a missing key counts as 401), or null for any other error. */
export function modelHttpStatus(error: unknown): number | null {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof ModelProviderHttpError) return current.status;
    current = current.cause;
  }
  return null;
}

/** What a 401, 402 or 403 means, naming the env var and never the key; null for any other status. */
export function explainModelStatus(status: number | null, model: string): string | null {
  const provider = providerOf(model);
  const keyVar = modelKeyEnvVar(model);
  if (status === 401) return `${provider} rejected the API key (HTTP 401): ${keyVar} is missing, wrong or revoked`;
  if (status === 402) return `${provider} requires payment (HTTP 402): the account behind ${keyVar} has no credit left`;
  if (status === 403) return `${provider} refused access to ${model} (HTTP 403): the key in ${keyVar} is not allowed to use it`;
  return null;
}

/** The error's text without the key. omega-core masks it for most answers, but not all (Anthropic's 402). */
export function modelErrorText(error: unknown, model: string, env: NodeJS.ProcessEnv): string {
  const message = error instanceof Error ? error.message : String(error);
  const key = env[modelKeyEnvVar(model)]?.trim();
  const withoutKey = key ? message.split(key).join(REDACTED) : message;
  const definedEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return redactSecrets(withoutKey, definedEnv);
}

/**
 * Runs an agent's model work, turning a provider's 401/403 into ModelKeyRejectedError: no retry or
 * restart can fix a bad key, so it ends the whole run. Every other error passes through unchanged.
 */
export async function failOnRejectedKey<T>(model: string, run: () => Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const status = modelHttpStatus(error);
    if (status !== 401 && status !== 403) throw error;
    throw new ModelKeyRejectedError(explainModelStatus(status, model)!, modelErrorText(error, model, env));
  }
}

const PING_MAX_OUTPUT_TOKENS = 16;
const PING_TIMEOUT_MS = 20_000;

/** One tiny model call, to prove the key and the model id work. Throws the provider's own error. */
export async function pingModel(model: string): Promise<void> {
  await createProviderFromModel(model).generate({
    agent: { id: "nightshift-doctor", name: "Night Shift doctor", instructions: "Reply with OK.", model },
    messages: [{ role: "user", content: "Reply with OK." }],
    tools: [],
    modalities: ["text"],
    maxOutputTokens: PING_MAX_OUTPUT_TOKENS,
    signal: AbortSignal.timeout(PING_TIMEOUT_MS),
  });
}
