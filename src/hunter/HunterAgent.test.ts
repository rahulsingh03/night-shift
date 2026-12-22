import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { FakeHunterAgent, RealHunterAgent, classifyByKeyword } from "./HunterAgent.js";

describe("classifyByKeyword / FakeHunterAgent", () => {
  it("classifies a timing-related failure as 'time'", () => {
    expect(classifyByKeyword(["expected now() to be after expiry"])).toBe("time");
  });

  it("classifies a shared-state failure as 'order'", () => {
    expect(classifyByKeyword(["SQLSTATE: Duplicate entry '1' for key 'drops.slug'"])).toBe("order");
  });

  it("classifies a lock/deadlock failure as 'race'", () => {
    expect(classifyByKeyword(["Deadlock found when trying to get lock"])).toBe("race");
  });

  it("classifies a Faker/random failure as 'randomness'", () => {
    expect(classifyByKeyword(["expected 'abc' but Faker generated a different value"])).toBe("randomness");
  });

  it("classifies a connection failure as 'external_service'", () => {
    expect(classifyByKeyword(["Connection refused: redis"])).toBe("external_service");
  });

  it("falls back to 'unknown' when nothing matches", () => {
    expect(classifyByKeyword(["some assertion failed for an unrelated reason"])).toBe("unknown");
  });

  it("FakeHunterAgent returns a category and notes with no network and no model call", async () => {
    const fake = new FakeHunterAgent();
    const hypothesis = await fake.hypothesize({
      testId: "t1",
      flakeRate: 0.3,
      failureMessages: ["Connection refused: redis"],
    });
    expect(hypothesis.category).toBe("external_service");
    expect(hypothesis.notes).toContain("[fake-model]");
    // the stub never writes a rate: the measured one is code's alone
    expect(hypothesis.notes).not.toMatch(/%|rate/i);
  });
});

describe("RealHunterAgent", () => {
  let dir: string;
  let store: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-realhunter-"));
    writeFileSync(join(dir, "FooTest.php"), "<?php // the failing test\n", "utf8");
    store = new QueueStore(join(dir, "queue.sqlite"));
    store.registerCandidate("Tests\\FooTest::it_is_flaky");
    store.confirmFlaky("Tests\\FooTest::it_is_flaky", { flakeRate: 0.4, category: "unknown", notes: "pending" });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    "runs the real Omega tool-calling loop offline (scriptedModel, no key, no network) and " +
      "records the hypothesis the model called queue_recordHypothesis with",
    async () => {
      const model = scriptedModel({
        turns: [
          {
            content: "",
            toolCalls: [
              {
                id: "call_1",
                name: "queue_recordHypothesis",
                arguments: {
                  testId: "Tests\\FooTest::it_is_flaky",
                  category: "race",
                  notes: "two writers race on a shared counter, per the stack trace",
                },
              },
            ],
          },
          "Recorded.",
        ],
      });

      const hunterAgent = new RealHunterAgent({
        model: model.id,
        providers: [model],
        appPath: dir,
        store,
      });

      const hypothesis = await hunterAgent.hypothesize({
        testId: "Tests\\FooTest::it_is_flaky",
        flakeRate: 0.4,
        failureMessages: ["Deadlock found when trying to get lock"],
      });

      expect(hypothesis).toEqual({
        category: "race",
        notes: "pending\n[hypothesis] two writers race on a shared counter, per the stack trace",
      });
      expect(store.getByTestId("Tests\\FooTest::it_is_flaky")?.category).toBe("race");
      // the scripted model actually saw the tool in its request, proving the wiring is real
      expect(model.requests[0]?.tools?.some((t) => t.name === "queue_recordHypothesis")).toBe(true);
      expect(model.requests[0]?.tools?.some((t) => t.name === "read_file")).toBe(true);
      expect(model.requests[0]?.tools?.some((t) => t.name === "run_tests")).toBe(true);
    }
  );

  it("falls back to a keyword hypothesis when the model never calls queue_recordHypothesis", async () => {
    const model = scriptedModel({ turns: ["I looked at it but found nothing conclusive."] });

    const hunterAgent = new RealHunterAgent({ model: model.id, providers: [model], appPath: dir, store });

    const hypothesis = await hunterAgent.hypothesize({
      testId: "Tests\\FooTest::it_is_flaky",
      flakeRate: 0.4,
      failureMessages: ["Connection refused: redis"],
    });

    expect(hypothesis.category).toBe("external_service");
    expect(hypothesis.notes).toContain("fallback");
    expect(store.getByTestId("Tests\\FooTest::it_is_flaky")?.category).toBe("external_service");
  });
});
