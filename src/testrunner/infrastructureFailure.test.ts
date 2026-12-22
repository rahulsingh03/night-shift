import { describe, expect, it } from "vitest";
import { infrastructureFailureKind, isInfrastructureFailure } from "./infrastructureFailure.js";

const ONE_CASE = [{ name: "t", classname: "C", status: "failed" as const }];

describe("infrastructureFailureKind", () => {
  it.each([
    "SQLSTATE[HY000] [1045] Access denied for user 'nightshift'@'127.0.0.1'",
    "SQLSTATE[HY000] [2002] Connection refused",
    "could not find driver (Connection: mysql)",
  ])("classifies %s as connectivity, even with parsed (failing) cases", (output) => {
    expect(infrastructureFailureKind({ exitCode: 1, cases: ONE_CASE, output })).toBe("connectivity");
  });

  it("classifies a spawn error or zero cases as runner", () => {
    expect(infrastructureFailureKind({ exitCode: -1, cases: ONE_CASE, output: "" })).toBe("runner");
    expect(infrastructureFailureKind({ exitCode: 0, cases: [], output: "" })).toBe("runner");
  });

  it("treats an ordinary failing round as a real test result", () => {
    expect(infrastructureFailureKind({ exitCode: 1, cases: ONE_CASE, output: "Failed asserting that 1 is 2" })).toBeNull();
    expect(isInfrastructureFailure({ exitCode: 1, cases: ONE_CASE, output: "Failed asserting" })).toBe(false);
  });
});
