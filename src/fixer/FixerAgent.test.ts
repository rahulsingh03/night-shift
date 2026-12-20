import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueStore } from "../queue/QueueStore.js";
import { FakeFixerAgent, RealFixerAgent } from "./FixerAgent.js";

describe("FakeFixerAgent", () => {
  it("does nothing: no model call, no file change", async () => {
    const fake = new FakeFixerAgent();
    await expect(
      fake.attemptFix({ testId: "FooTest::t", category: "race", notes: "n", flakeRate: 0.2 })
    ).resolves.toBeUndefined();
  });
});

describe("RealFixerAgent", () => {
  let dir: string;
  let store: QueueStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightshift-realfixer-"));
    writeFileSync(join(dir, "FooTest.php"), "<?php\nit('t', function () {\n    expect(true)->toBeTrue();\n});\n", "utf8");
    store = new QueueStore(join(dir, "queue.sqlite"));
    store.registerCandidate("FooTest::t");
    store.confirmFlaky("FooTest::t", { flakeRate: 0.2, category: "race", notes: "two writers race" });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    "runs the real Omega tool-calling loop offline (scriptedModel, no key, no network): reads the " +
      "file, edits it via write_file, and the edit lands on disk",
    async () => {
      const model = scriptedModel({
        turns: [
          {
            content: "",
            toolCalls: [{ id: "call_1", name: "read_file", arguments: { path: "FooTest.php" } }],
          },
          {
            content: "",
            toolCalls: [
              {
                id: "call_2",
                name: "write_file",
                arguments: { path: "FooTest.php", content: "<?php\nit('t', function () {\n    expect(true)->toBeTrue(); // fixed\n});\n" },
              },
            ],
          },
          "Done.",
        ],
      });

      const fixer = new RealFixerAgent({ model: model.id, providers: [model], appPath: dir, store, timeoutMs: 5_000 });

      await fixer.attemptFix({ testId: "FooTest::t", category: "race", notes: "two writers race", flakeRate: 0.2 });

      expect(readFileSync(join(dir, "FooTest.php"), "utf8")).toContain("// fixed");
      // the scripted model actually saw every expected tool in its request, proving the wiring is real
      const offeredTools = model.requests[0]?.tools?.map((t) => t.name) ?? [];
      expect(offeredTools).toEqual(
        expect.arrayContaining(["read_file", "write_file", "run_tests", "queue_getTask"])
      );
    }
  );

  it("never writes outside appPath, even if the model is told (via a scripted call) to try", async () => {
    const model = scriptedModel({
      turns: [
        {
          content: "",
          toolCalls: [{ id: "call_1", name: "write_file", arguments: { path: "../escape.php", content: "<?php // escaped\n" } }],
        },
        "ok",
      ],
    });

    const fixer = new RealFixerAgent({ model: model.id, providers: [model], appPath: dir, store, timeoutMs: 5_000 });

    // The sandboxed tool throws; the runtime reports it back to the model as a tool error rather
    // than propagating, so the run itself completes without the escape ever landing on disk.
    await fixer.attemptFix({ testId: "FooTest::t", category: "race", notes: "n", flakeRate: 0.2 });

    expect(() => readFileSync(join(dir, "..", "escape.php"), "utf8")).toThrow();
  });
});
