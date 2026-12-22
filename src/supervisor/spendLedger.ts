import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { priceTokensUsd, type RunOutput } from "@future-agi/omega-core";

export interface SpendRecord {
  readonly timestamp: string;
  readonly worker: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  /** false when the model has no entry in Omega's built-in price table, so usd is honestly 0, not guessed. */
  readonly priced: boolean;
}

/**
 * An append-only, cross-process spend ledger: Hunter and Fixer run as separate OS processes (per
 * the brief), so a single in-memory counter cannot see both. Each worker appends one JSON line per
 * model call; the supervisor (or any process) sums the file to get the run's total spend so far.
 *
 * USD figures come from Omega's own `priceTokensUsd`, against its built-in conservative price
 * table — never an invented number. A model Omega cannot price contributes $0 and is marked
 * `priced: false`, so an unpriced run is visible in the ledger rather than silently assumed free.
 *
 * This is a polling cap, not Omega's own pre-call `OmegaSpendBudgetLedger` block: the supervisor
 * notices the cap was passed on its next check, not before the call that crossed it fires. That
 * trade-off is documented rather than overclaimed; for a long-running hunt that polls every few
 * seconds and caps spend in single-digit dollars, the overshoot is bounded and small.
 */
function usd(amount: number): string {
  return `$${amount.toFixed(amount !== 0 && amount < 1 ? 4 : 2)}`;
}

/**
 * `spent=$0.4200 of $5.00`, or `spend unknown (no price for <model>; budget $5.00)` when any call was
 * made with a model Omega has no price for: those count as $0, so the total, and the budget cap, would mislead.
 */
export function spendSummary(ledger: SpendLedger, maxUsd: number): string {
  const records = ledger.readRecords();
  const unpriced = [...new Set(records.filter((record) => !record.priced).map((record) => record.model))];
  if (unpriced.length > 0) return `spend unknown (no price for ${unpriced.join(", ")}; budget ${usd(maxUsd)})`;
  return `spent=${usd(records.reduce((sum, record) => sum + record.usd, 0))} of ${usd(maxUsd)}`;
}

export class SpendLedger {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  /** Folds one agent run's reported usage into the ledger, using modelId to look up its price. */
  recordRunOutput(worker: string, modelId: string, usage: RunOutput["usage"]): SpendRecord {
    const inputTokens = usage?.inputTokens ?? 0;
    const outputTokens = usage?.outputTokens ?? 0;
    const usd = priceTokensUsd(inputTokens, outputTokens, modelId);
    const record: SpendRecord = {
      timestamp: new Date().toISOString(),
      worker,
      model: modelId,
      inputTokens,
      outputTokens,
      usd: usd ?? 0,
      priced: usd !== undefined,
    };
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  /** Sums every recorded usd figure in the ledger so far; 0 for a ledger that does not exist yet. */
  totalUsd(): number {
    if (!existsSync(this.path)) return 0;
    return this.readRecords().reduce((sum, record) => sum + record.usd, 0);
  }

  readRecords(): SpendRecord[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as SpendRecord);
  }
}
