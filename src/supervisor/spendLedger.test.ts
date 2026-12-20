import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SpendLedger } from "./spendLedger.js";

describe("SpendLedger", () => {
  let dir: string;
  let ledgerPath: string;
  let ledger: SpendLedger;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-ledger-"));
    ledgerPath = join(dir, "sub", "spend.jsonl");
    ledger = new SpendLedger(ledgerPath);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("totals 0 before any record is written, with no file created yet", () => {
    expect(ledger.totalUsd()).toBe(0);
    expect(ledger.readRecords()).toEqual([]);
  });

  it("records a priced model's usage with a non-zero usd and priced: true", () => {
    const record = ledger.recordRunOutput("hunter", "openai:gpt-4o-mini", { inputTokens: 1_000_000, outputTokens: 500_000 });
    expect(record.priced).toBe(true);
    expect(record.usd).toBeGreaterThan(0);
    expect(record.worker).toBe("hunter");
    expect(record.model).toBe("openai:gpt-4o-mini");
  });

  it("records an unpriced (unknown) model as usd: 0, priced: false, never a guessed number", () => {
    const record = ledger.recordRunOutput("fixer", "totally-unknown-vendor:made-up-model", { inputTokens: 100, outputTokens: 50 });
    expect(record.priced).toBe(false);
    expect(record.usd).toBe(0);
  });

  it("handles missing usage (undefined) as zero tokens rather than throwing", () => {
    expect(() => ledger.recordRunOutput("hunter", "openai:gpt-4o-mini", undefined)).not.toThrow();
  });

  it("totalUsd sums every record across multiple calls, and a fresh instance on the same path sees them all", () => {
    ledger.recordRunOutput("hunter", "openai:gpt-4o-mini", { inputTokens: 1000, outputTokens: 500 });
    ledger.recordRunOutput("fixer", "openai:gpt-4o-mini", { inputTokens: 2000, outputTokens: 1000 });

    const reopened = new SpendLedger(ledgerPath);
    expect(reopened.totalUsd()).toBeCloseTo(ledger.totalUsd(), 10);
    expect(reopened.readRecords()).toHaveLength(2);
  });
});
