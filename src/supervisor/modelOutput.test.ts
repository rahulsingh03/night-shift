import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmegaFinalResponseRequiredError, type ModelRequest } from "@future-agi/omega-core";
import { functionModel, scriptedModel, type ScriptedReply } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../events/EventLog.js";
import { readEventLines } from "../events/readEvents.js";
import { RealFixerAgent } from "../fixer/FixerAgent.js";
import { RealHunterAgent } from "../hunter/HunterAgent.js";
import { HunterTallyStore } from "../hunter/HunterTallyStore.js";
import { hypothesizeForConfirmed } from "../hunter/runHunter.js";
import { QueueStore } from "../queue/QueueStore.js";
import { agentModelSettings, CONCISE_RETRY_NOTE, DEFAULT_MAX_OUTPUT_TOKENS, noFinalResponse } from "./modelOutput.js";

/** What a reasoning model sends when it spent every output token thinking: no text, finish_reason "length". */
const THOUGHT_TOO_LONG: ScriptedReply = { content: "", raw: { choices: [{ index: 0, finish_reason: "length", message: { content: "" } }] } };

describe("noFinalResponse", () => {
  it.each([
    [new OmegaFinalResponseRequiredError("empty_response", 8, "length"), "truncated=true reason=empty_response finish=length turn=8"],
    [new OmegaFinalResponseRequiredError("output_truncated", 3), "truncated=true reason=output_truncated finish=none turn=3"],
    [new OmegaFinalResponseRequiredError("empty_response", 2, "stop"), "truncated=false reason=empty_response finish=stop turn=2"],
    [new Error("wrapped", { cause: new OmegaFinalResponseRequiredError("empty_response", 1, "MAX_TOKENS") }), "truncated=true reason=empty_response finish=MAX_TOKENS turn=1"],
  ])("recognizes %s", (error, detail) => {
    expect(noFinalResponse(error)?.detail).toBe(detail);
  });

  it("is null for every other error", () => {
    expect(noFinalResponse(new Error("The model returned no user-visible content"))).toBeNull();
    expect(noFinalResponse("length")).toBeNull();
  });
});

describe("agentModelSettings", () => {
  it("sends the configured cap, lowered to the model's declared output limit, and an effort only when set", () => {
    const small = scriptedModel({ id: "small", turns: ["x"], limits: { outputTokens: { value: 8_000, source: "inferred" } } });
    const unknown = scriptedModel({ id: "unknown", turns: ["x"] });
    expect(agentModelSettings("small", { maxOutputTokens: 32_768, reasoningEffort: "low" }, [small])).toEqual({ maxOutputTokens: 8_000, reasoningEffort: "low" });
    expect(agentModelSettings("unknown", { maxOutputTokens: 32_768 }, [unknown])).toEqual({ maxOutputTokens: 32_768 });
  });
});

describe("both agents with the scripted model", () => {
  let dir: string;
  let store: QueueStore;
  let tallies: HunterTallyStore;
  let events: EventLog;
  let requests: ModelRequest[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-modeloutput-"));
    writeFileSync(join(dir, "FooTest.php"), "<?php\n", "utf8");
    store = new QueueStore(join(dir, "queue.sqlite"));
    tallies = new HunterTallyStore(join(dir, "tallies.sqlite"));
    events = new EventLog(join(dir, "events.jsonl"), "hunter");
    store.registerCandidate("FooTest::t");
    store.confirmFlaky("FooTest::t", { flakeRate: 0.2, category: "unknown", notes: "n" });
    requests = [];
  });

  afterEach(() => {
    store.close();
    tallies.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Answers every call with `reply`, keeping each request as the model received it. */
  const modelAnswering = (reply: ScriptedReply | string) =>
    functionModel({
      respond: (request) => {
        requests.push(request);
        return reply;
      },
    });

  it("the Fixer sends the output cap and reasoning effort, and a run cut at the output limit throws a truncated no-final-response", async () => {
    const model = modelAnswering(THOUGHT_TOO_LONG);
    const fixer = new RealFixerAgent({ model: model.id, providers: [model], appPath: dir, store, output: { maxOutputTokens: 32_768, reasoningEffort: "low" } });
    const error: unknown = await fixer.attemptFix({ testId: "FooTest::t", category: "race", notes: "n", flakeRate: 0.2 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OmegaFinalResponseRequiredError);
    expect(noFinalResponse(error)).toMatchObject({ truncated: true });
    expect(requests[0]).toMatchObject({ maxOutputTokens: 32_768, reasoningEffort: "low" });
    expect(JSON.stringify(requests[0]!.messages)).not.toContain(CONCISE_RETRY_NOTE);
  });

  it("the Fixer's prompt carries the concise note when asked, and the default cap applies without settings", async () => {
    const model = modelAnswering("Done.");
    await new RealFixerAgent({ model: model.id, providers: [model], appPath: dir, store }).attemptFix({ testId: "FooTest::t", category: "race", notes: "n", flakeRate: 0.2, concise: true });
    expect(JSON.stringify(requests[0]!.messages)).toContain(CONCISE_RETRY_NOTE);
    expect(requests[0]!.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    expect(requests[0]!.reasoningEffort).toBeUndefined();
  });

  it("the Hunter sends the same settings; a run cut at the output limit becomes the keyword fallback, never an error", async () => {
    const model = modelAnswering(THOUGHT_TOO_LONG);
    const hunter = new RealHunterAgent({ model: model.id, providers: [model], appPath: dir, store, output: { maxOutputTokens: 20_000, reasoningEffort: "minimal" } });
    tallies.record("FooTest::t", "failed", "Connection refused: redis");

    const outcome = await hypothesizeForConfirmed(["FooTest::t"], store, tallies, hunter, events);

    expect(outcome).toEqual({ succeeded: 1, errors: 0 });
    expect(requests[0]).toMatchObject({ maxOutputTokens: 20_000, reasoningEffort: "minimal" });
    expect(store.getByTestId("FooTest::t")).toMatchObject({ category: "external_service" });
    expect(store.getByTestId("FooTest::t")?.notes).toContain("[fallback: the model gave no final response, truncated=true");
    const logged = readEventLines(join(dir, "events.jsonl"));
    expect(logged.filter((e) => e.type === "model_no_final_response").map((e) => e.task)).toEqual(["FooTest::t"]);
    expect(logged.some((e) => e.type === "cycle_error")).toBe(false);
  });
});
