import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProviderHttpError } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RealFixerAgent } from "../fixer/FixerAgent.js";
import { RealHunterAgent } from "../hunter/HunterAgent.js";
import { QueueStore } from "../queue/QueueStore.js";
import { failOnRejectedKey, modelErrorText, modelHttpStatus, pingModel } from "./modelKey.js";
import { MODEL_KEY_REJECTED_EXIT_CODE, ModelKeyRejectedError } from "./workerHalt.js";

const MODEL = "openai:gpt-4o-mini";
const KEY = ["placeholder", "provider", "credential"].join("-");

describe("model key errors", () => {
  const httpError = (status: number): Error => new ModelProviderHttpError(`Model provider x failed: ${status} you sent ${KEY}`, status);

  it.each([401, 403])("%i becomes ModelKeyRejectedError, naming the env var and never the key", async (status) => {
    const error = await failOnRejectedKey(MODEL, () => Promise.reject(httpError(status)), { OPENAI_API_KEY: KEY }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelKeyRejectedError);
    const rejected = error as ModelKeyRejectedError;
    expect(rejected.exitCode).toBe(MODEL_KEY_REJECTED_EXIT_CODE);
    expect(rejected.message).toContain(`HTTP ${status}`);
    expect(rejected.message).toContain("OPENAI_API_KEY");
    expect(`${rejected.message} ${rejected.providerMessage}`).not.toContain(KEY);
  });

  it("other errors pass through unchanged, even one that merely mentions 401", async () => {
    for (const error of [httpError(402), httpError(429), httpError(500), new Error("expected 401 but got 200")]) {
      await expect(failOnRejectedKey(MODEL, () => Promise.reject(error))).rejects.toBe(error);
    }
  });

  it("finds the status behind a wrapping error", () => {
    expect(modelHttpStatus(new Error("wrapped", { cause: httpError(403) }))).toBe(403);
    expect(modelHttpStatus("401")).toBeNull();
  });
});

describe("with omega-core's real providers and a stubbed fetch", () => {
  let dir: string;
  let store: QueueStore;
  let requests: string[];
  let status: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-modelkey-"));
    store = new QueueStore(join(dir, "queue.sqlite"));
    requests = [];
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) vi.stubEnv(name, KEY);
    vi.stubGlobal("fetch", (_url: unknown, init?: { body?: unknown }) => {
      requests.push(String(init?.body));
      const body = status === 200 ? { type: "message", role: "assistant", content: [{ type: "text", text: "OK" }], usage: { input_tokens: 5, output_tokens: 1 } } : { error: { message: `no: ${KEY}` } };
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([401, 403])("both agents turn a %i into ModelKeyRejectedError after a single call", async (answer) => {
    status = answer;
    const options = { model: MODEL, appPath: dir, store };
    await expect(new RealHunterAgent(options).hypothesize({ testId: "A::t", flakeRate: 0.2, failureMessages: ["x"] })).rejects.toBeInstanceOf(ModelKeyRejectedError);
    await expect(new RealFixerAgent(options).attemptFix({ testId: "A::t", category: "race", notes: "n", flakeRate: 0.2 })).rejects.toBeInstanceOf(ModelKeyRejectedError);
    expect(requests).toHaveLength(2);
  });

  it("pingModel sends one small request", async () => {
    status = 200;
    await pingModel("anthropic:claude-sonnet-5-5");
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!)).toMatchObject({ max_tokens: 16 });
  });

  it("modelErrorText removes a key the provider echoes in a 402", async () => {
    status = 402;
    const error: unknown = await pingModel("anthropic:claude-sonnet-5-5").catch((e: unknown) => e);
    expect(modelHttpStatus(error)).toBe(402);
    expect(modelErrorText(error, "anthropic:claude-sonnet-5-5", process.env)).not.toContain(KEY);
  });
});
