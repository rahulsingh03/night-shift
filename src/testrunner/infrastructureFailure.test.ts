import { describe, expect, it } from "vitest";
import { infrastructureFailureKind, isEnvironmentFailure, isInfrastructureFailure, isTestNotFound } from "./infrastructureFailure.js";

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

  it("classifies a command that cannot be started as missing_binary, an environment failure; a timeout is not one", () => {
    expect(infrastructureFailureKind({ exitCode: -1, cases: [], output: "\n[spawn error] spawn /x/vendor/bin/pest ENOENT" })).toBe("missing_binary");
    expect(infrastructureFailureKind({ exitCode: 127, cases: [], output: "sh: pest: command not found" })).toBe("missing_binary");
    expect(isEnvironmentFailure("missing_binary")).toBe(true);
    expect(isEnvironmentFailure("connectivity")).toBe(true);
    expect(isEnvironmentFailure("runner")).toBe(false);
  });

  it("isTestNotFound: only when the framework itself ran and said so", () => {
    const output = "\n   INFO  No tests found.\n\n"; // run-20261222-112808, verbatim
    expect(isTestNotFound({ exitCode: 1, cases: [], output, timedOut: false })).toBe(true);
    expect(isTestNotFound({ exitCode: -1, cases: [], output, timedOut: true })).toBe(false);
    expect(isTestNotFound({ exitCode: 255, cases: [], output: "PHP Fatal error", timedOut: false })).toBe(false);
    expect(isTestNotFound({ exitCode: 1, cases: [], output: `${output} Connection refused`, timedOut: false })).toBe(false);
  });

  it("treats an ordinary failing round as a real test result", () => {
    expect(infrastructureFailureKind({ exitCode: 1, cases: ONE_CASE, output: "Failed asserting that 1 is 2" })).toBeNull();
    expect(isInfrastructureFailure({ exitCode: 1, cases: ONE_CASE, output: "Failed asserting" })).toBe(false);
  });
});
