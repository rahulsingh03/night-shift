import type { ModelProvider } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { withPerTaskTokenBudget } from "./tokenBudget.js";

describe("withPerTaskTokenBudget", () => {
  it("passes explicit test-double providers through unwrapped", () => {
    const fakeProvider = { id: "fake" } as unknown as ModelProvider;
    const options = withPerTaskTokenBudget(1000, [fakeProvider]);
    expect(options.providers).toEqual([fakeProvider]);
    expect(options.providerFromModel).toBeUndefined();
  });

  it("returns a providerFromModel wrapper when no explicit providers are given", () => {
    const options = withPerTaskTokenBudget(1000);
    expect(options.providers).toBeUndefined();
    expect(typeof options.providerFromModel).toBe("function");
  });
});
