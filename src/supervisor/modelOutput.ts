import { createProviderFromModel, OmegaFinalResponseRequiredError, type ModelProvider, type OmegaRunModelSettings } from "@future-agi/omega-core";

/** Generated tokens per model reply, thinking included, unless NIGHTSHIFT_MAX_OUTPUT_TOKENS says otherwise. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
export const MAX_OUTPUT_TOKENS_LIMIT = 32_768;
/** Values OpenAI, Anthropic and OpenRouter accept for a native reasoning effort. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;

export interface ModelOutputSettings {
  readonly maxOutputTokens: number;
  /** Unset: the provider's own default. Only models that reason accept one. */
  readonly reasoningEffort?: string | undefined;
}

function declaredOutputLimit(model: string, providers?: readonly ModelProvider[]): number | undefined {
  let provider: ModelProvider | undefined;
  try {
    provider = providers ? providers.find((candidate) => candidate.id === model) : createProviderFromModel(model);
  } catch {
    return undefined; // an unknown model fails at the first call, with its own error
  }
  const limit = provider?.limits?.outputTokens?.value;
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

/**
 * The modelSettings both agents pass to runAgent. Without them, Omega's hard spend budget caps every
 * reply of a model with no declared output limit at 1,024 tokens, which a reasoning model spends
 * thinking: an empty reply ending with "length". Capped at the model's own limit when Omega knows it.
 */
export function agentModelSettings(model: string, output: ModelOutputSettings, providers?: readonly ModelProvider[]): OmegaRunModelSettings {
  const limit = declaredOutputLimit(model, providers);
  return {
    maxOutputTokens: limit === undefined ? output.maxOutputTokens : Math.min(output.maxOutputTokens, limit),
    ...(output.reasoningEffort ? { reasoningEffort: output.reasoningEffort } : {}),
  };
}

export interface NoFinalResponse {
  /** True when the provider stopped at the output limit (finish reason "length"): the model thought too long. */
  readonly truncated: boolean;
  /** e.g. "truncated=true reason=empty_response finish=length turn=8". */
  readonly detail: string;
}

const OUTPUT_LIMIT_FINISH = /^(length|max_tokens)$/i;

/** The model ended a run without a usable answer (Omega's OmegaFinalResponseRequiredError); null for any other error. */
export function noFinalResponse(error: unknown): NoFinalResponse | null {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof OmegaFinalResponseRequiredError) {
      const finish = current.providerFinishReason;
      const truncated = current.reason === "output_truncated" || (finish !== undefined && OUTPUT_LIMIT_FINISH.test(finish));
      return { truncated, detail: `truncated=${truncated} reason=${current.reason} finish=${finish ?? "none"} turn=${current.turn}` };
    }
    current = current.cause;
  }
  return null;
}

/** Added to the Fixer's prompt on the attempt after one that ran out of output tokens. */
export const CONCISE_RETRY_NOTE =
  "Note: your previous attempt ran out of output tokens before it answered. Answer concisely and make the edit; do not think at length.";
