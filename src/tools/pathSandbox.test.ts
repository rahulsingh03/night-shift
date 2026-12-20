import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertWritablePath, PathSandboxError, resolveSandboxedPath } from "./pathSandbox.js";

describe("resolveSandboxedPath", () => {
  const root = "/work/hunter";

  it("resolves a relative path against root", () => {
    expect(resolveSandboxedPath(root, "tests/FooTest.php")).toBe(join(root, "tests/FooTest.php"));
  });

  it("allows root itself", () => {
    expect(resolveSandboxedPath(root, ".")).toBe(root);
  });

  it("throws on a '..' escape", () => {
    expect(() => resolveSandboxedPath(root, "../../etc/passwd")).toThrow(PathSandboxError);
  });

  it("throws on an absolute path elsewhere", () => {
    expect(() => resolveSandboxedPath(root, "/etc/passwd")).toThrow(PathSandboxError);
  });

  it("allows an absolute path that happens to already be inside root", () => {
    expect(resolveSandboxedPath(root, join(root, "tests/FooTest.php"))).toBe(join(root, "tests/FooTest.php"));
  });

  it("throws on a sneaky path that only escapes after resolution", () => {
    expect(() => resolveSandboxedPath(root, "tests/../../fixer/secret.php")).toThrow(PathSandboxError);
  });
});

describe("assertWritablePath", () => {
  const root = "/work/fixer";

  it("allows an ordinary source file inside root", () => {
    expect(assertWritablePath(root, "app/Domain/Reservations/Reservations.php")).toBe(
      join(root, "app/Domain/Reservations/Reservations.php")
    );
  });

  it("refuses a path under .git", () => {
    expect(() => assertWritablePath(root, ".git/config")).toThrow(PathSandboxError);
    expect(() => assertWritablePath(root, "sub/.git/hooks/pre-commit")).toThrow(PathSandboxError);
  });

  it("refuses a path under vendor", () => {
    expect(() => assertWritablePath(root, "vendor/autoload.php")).toThrow(PathSandboxError);
  });

  it("refuses a path under node_modules", () => {
    expect(() => assertWritablePath(root, "node_modules/foo/index.js")).toThrow(PathSandboxError);
  });

  it("refuses .env, .env.testing and .env.example by basename, anywhere", () => {
    expect(() => assertWritablePath(root, ".env")).toThrow(PathSandboxError);
    expect(() => assertWritablePath(root, ".env.testing")).toThrow(PathSandboxError);
    expect(() => assertWritablePath(root, "config/.env.example")).toThrow(PathSandboxError);
  });

  it("still refuses an escape outside root, same as resolveSandboxedPath", () => {
    expect(() => assertWritablePath(root, "../hunter/app/Foo.php")).toThrow(PathSandboxError);
  });

  it("allows a file that merely contains '.env' as a substring, not as its basename", () => {
    expect(assertWritablePath(root, "app/EnvHelperTest.php")).toBe(join(root, "app/EnvHelperTest.php"));
  });
});
