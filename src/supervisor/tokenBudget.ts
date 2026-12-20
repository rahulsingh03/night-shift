import {
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  type ModelProvider,
} from "@future-agi/omega-core";

export interface TokenBudgetedRunOptions {
  readonly providers?: readonly ModelProvider[];
  readonly providerFromModel?: (model: string) => ModelProvider;
}

/**
 * The brief's "per-task caps on tokens and time" rule, for tokens: wraps the real provider
 * `runAgent` would otherwise build from a model string with a fresh Omega `OmegaSpendBudgetLedger`
 * capping `maxRunTokens`. Omega enforces this itself, before each model call fires — fail-closed,
 * not a polling check after the fact — which is why it is the one place in this project that leans
 * on Omega's own budget machinery rather than a hand-rolled counter.
 *
 * A fresh ledger every call, never reused: "one task = one fresh agent run" means a fresh token
 * budget per task too, not a running total that could let an early task starve a later one.
 *
 * Test-double providers (`scriptedModel`/`echoModel`, passed in as `explicitProviders`) are passed
 * through unwrapped: they exist to verify Night Shift's own tool-calling wiring offline, not to
 * implement the `honorsMaxOutputTokens`/`hardBudget` capability contract every real Omega provider
 * declares and `createSpendBudgetedModelProvider` requires before it can reserve a call's worst case
 * up front. The cap only needs to guard real, billable calls.
 */
export function withPerTaskTokenBudget(maxRunTokens: number, explicitProviders?: readonly ModelProvider[]): TokenBudgetedRunOptions {
  if (explicitProviders) {
    return { providers: explicitProviders };
  }
  const ledger = createSpendBudgetLedger({ policy: { maxRunTokens, mode: "block" } });
  return { providerFromModel: (model: string) => createSpendBudgetedModelProvider(createProviderFromModel(model), ledger) };
}
