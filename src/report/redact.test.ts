import { describe, expect, it } from "vitest";
import { makeRedactor, redactDeep } from "./redact.js";

describe("makeRedactor", () => {
  // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret: the test checks it is redacted
  const redact = makeRedactor({ env: { NIGHTSHIFT_DB_PASSWORD: "hunter2pw", SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/x", PATH: "/usr/bin" }, repoRoots: ["/home/u/programs/drop2"], home: "/home/u" });

  it("removes env secrets, key-looking strings, password assignments and webhook URLs", () => {
    // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret fixture
    expect(redact("login hunter2pw failed")).toBe("login [redacted] failed");
    // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret fixture
    expect(redact("DB_PASSWORD=s3cret dbPassword: other")).toBe("DB_PASSWORD=[redacted] dbPassword: [redacted]");
    expect(redact("key sk-or-v1-abcdefghijklmnop0123")).toBe("key [redacted]");
    expect(redact("post https://discord.com/api/webhooks/1/abc and https://hooks.slack.com/services/T/B/y")).toBe("post [redacted webhook] and [redacted webhook]");
    expect(redact("Authorization: Bearer abcdefghijklmnopqrstuv")).toContain("Bearer [redacted]");
  });

  it("leaves ordinary settings alone, including token counts", () => {
    // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- already-redacted text: no secret here
    expect(redact("maxOutputTokens=16384 maxTokensPerTask=200000 dbPassword=[redacted]")).toBe("maxOutputTokens=16384 maxTokensPerTask=200000 dbPassword=[redacted]");
    expect(redact("/usr/bin/git")).toBe("/usr/bin/git");
  });

  it("shows repo paths relative to the repo and the rest of home as ~", () => {
    expect(redact("at /home/u/programs/drop2/backend/tests/A.php:3")).toBe("at backend/tests/A.php:3");
    expect(redact("targetRepoPath=/home/u/programs/drop2 next")).toBe("targetRepoPath=drop2 next");
    expect(redact("/home/u/programs/drop2-other/x")).toBe("~/programs/drop2-other/x");
    expect(redact("/home/user2/x")).toBe("/home/user2/x");
  });

  it("redacts every string inside nested data", () => {
    // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- fake secret fixture
    expect(redactDeep({ a: ["hunter2pw", 3, null], b: { c: "/home/u/x" } }, redact)).toEqual({ a: ["[redacted]", 3, null], b: { c: "~/x" } });
  });
});
