import { describe, expect, it } from "vitest";
import { classify } from "./classify.js";

describe("classify", () => {
  it("is pending before 10 rounds, regardless of the mix", () => {
    expect(classify({ passed: 5, failed: 4 })).toBe("pending"); // 9 total
    expect(classify({ passed: 0, failed: 9 })).toBe("pending");
    expect(classify({ passed: 9, failed: 0 })).toBe("pending");
  });

  it("is flaky at 10+ rounds with at least one pass and one fail", () => {
    expect(classify({ passed: 1, failed: 9 })).toBe("flaky");
    expect(classify({ passed: 9, failed: 1 })).toBe("flaky");
    expect(classify({ passed: 5, failed: 5 })).toBe("flaky");
  });

  it("is broken at 10+ rounds with zero passes", () => {
    expect(classify({ passed: 0, failed: 10 })).toBe("broken");
    expect(classify({ passed: 0, failed: 50 })).toBe("broken");
  });

  it("is ignore at 10+ rounds with zero failures", () => {
    expect(classify({ passed: 10, failed: 0 })).toBe("ignore");
  });

  it("honors a custom minRounds", () => {
    expect(classify({ passed: 1, failed: 1 }, 2)).toBe("flaky");
    expect(classify({ passed: 1, failed: 1 }, 3)).toBe("pending");
  });

  it("treats exactly minRounds as enough, not needing one more", () => {
    expect(classify({ passed: 5, failed: 5 }, 10)).toBe("flaky");
  });
});
