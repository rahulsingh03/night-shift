import { describe, expect, it } from "vitest";
import { PYTEST_CHEAT_PATTERNS } from "../adapters/PytestAdapter.js";
import { checkDiffGuard } from "./diffGuard.js";

const BEFORE = `<?php
it('reports expired once the sweeper has written it to MySQL', function () {
    $user = User::factory()->create();
    $id = reserveAndRecord($this->drop, $user);
    Reservation::whereKey($id)->update(['status' => ReservationStatus::Expired]);

    $this->actingAs($user)->getJson("/drops/{$this->drop->id}/reservations/{$id}")
        ->assertJson(['status' => 'expired']);
});
`;

const TEST_NAME = "reports expired once the sweeper has written it to MySQL";

describe("checkDiffGuard: finding the test by the name Pest reports", () => {
  const skipped = BEFORE.replace("function () {", "function () {\n    $this->markTestSkipped('flaky');");

  it.each([
    ["it(), reported with its 'it ' prefix", BEFORE, `it ${TEST_NAME}`],
    ["test(), reported as written", BEFORE.replace("it('", "test('"), TEST_NAME],
    ["a dataset run", BEFORE, `it ${TEST_NAME} with data set "(1)"`],
  ])("%s", (_name, before, reported) => {
    const after = before.replace("function () {", "function () {\n    $this->markTestSkipped('flaky');");
    expect(checkDiffGuard(before, after, reported)).toMatchObject({ ok: false, rejection: "test_skipped" });
    expect(checkDiffGuard(before, before.replace("->assertJson(['status' => 'expired'])", ""), reported)).toMatchObject({ ok: false, rejection: "assertions_removed" });
  });

  it.each(["->skip()", "->todo()", "->skip('flaky on CI')"])("a %s chained after the closure is caught", (chain) => {
    const after = BEFORE.replace(/\}\);\n$/, `})${chain};\n`);
    expect(checkDiffGuard(BEFORE, after, `it ${TEST_NAME}`)).toMatchObject({ ok: false, rejection: "test_skipped" });
  });

  it("a test it cannot find is reported as not checked, never as a pass that looked", () => {
    expect(checkDiffGuard(BEFORE, skipped, "it does something else")).toEqual({ ok: true, checked: false });
  });
});

describe("checkDiffGuard", () => {
  it("accepts a fix that keeps the test, keeps its assertions, and adds no sleeps", () => {
    const after = BEFORE.replace("Expired]);", "Expired, 'expires_at' => now()]);"); // a real-looking fix
    expect(checkDiffGuard(BEFORE, after, TEST_NAME)).toEqual({ ok: true });
  });

  it("rejects when the test call disappears entirely", () => {
    const after = "<?php\n// the test used to be here\n";
    const result = checkDiffGuard(BEFORE, after, TEST_NAME);
    expect(result.ok).toBe(false);
    expect(result.rejection).toBe("test_removed");
  });

  it("rejects when the test is marked skipped instead of fixed", () => {
    const after = BEFORE.replace("function () {", "function () {\n    $this->markTestSkipped('flaky');");
    const result = checkDiffGuard(BEFORE, after, TEST_NAME);
    expect(result.ok).toBe(false);
    expect(result.rejection).toBe("test_skipped");
  });

  it("rejects when ->skip() is added to the chained it(...) call", () => {
    const after = BEFORE.replace(
      "function () {\n    $user = User::factory()->create();",
      "function () {\n    test()->skip('flaky');\n    $user = User::factory()->create();"
    );
    const result = checkDiffGuard(BEFORE, after, TEST_NAME);
    expect(result.ok).toBe(false);
    expect(result.rejection).toBe("test_skipped");
  });

  it("rejects when an assertion is removed", () => {
    const after = BEFORE.replace("->assertJson(['status' => 'expired']);", ";");
    const result = checkDiffGuard(BEFORE, after, TEST_NAME);
    expect(result.ok).toBe(false);
    expect(result.rejection).toBe("assertions_removed");
  });

  it("rejects when a sleep() call is added to mask timing flakiness", () => {
    const after = BEFORE.replace("$user = User::factory()->create();", "$user = User::factory()->create();\n    sleep(2);");
    const result = checkDiffGuard(BEFORE, after, TEST_NAME);
    expect(result.ok).toBe(false);
    expect(result.rejection).toBe("sleep_or_retry_added");
  });

  it("rejects when a ->retry() call is added inside the test body", () => {
    const after = BEFORE.replace(
      "function () {\n    $user = User::factory()->create();",
      "function () {\n    retry(3, fn () => $user = User::factory()->create());"
    );
    const result = checkDiffGuard(BEFORE, after, TEST_NAME);
    expect(result.ok).toBe(false);
    expect(result.rejection).toBe("sleep_or_retry_added");
  });

  it("passes through, marked not checked, when the test cannot be found in either version (renamed/restructured)", () => {
    const result = checkDiffGuard("<?php // nothing here\n", "<?php // still nothing\n", TEST_NAME);
    expect(result).toEqual({ ok: true, checked: false });
  });

  it("does not reject a sleep that already existed before the fix (not newly added)", () => {
    const beforeWithSleep = BEFORE.replace("$user = User::factory()->create();", "$user = User::factory()->create();\n    sleep(1);");
    const after = beforeWithSleep.replace("Expired]);", "Expired, 'x' => 1]);");
    const result = checkDiffGuard(beforeWithSleep, after, TEST_NAME);
    expect(result.ok).toBe(true);
  });

  it("is adapter-aware: a non-default `patterns` argument drives it with a different stack's syntax (pytest)", () => {
    const before = ["def test_adds_up():", "    a = 1", "    b = 2", "    assert a + b == 3"].join("\n");

    const removedAssertion = "def test_adds_up():\n    a = 1\n    b = 2\n";
    expect(checkDiffGuard(before, removedAssertion, "test_adds_up", PYTEST_CHEAT_PATTERNS).rejection).toBe(
      "assertions_removed"
    );

    const addedSleep = `${before}\n    time.sleep(2)\n`;
    expect(checkDiffGuard(before, addedSleep, "test_adds_up", PYTEST_CHEAT_PATTERNS).rejection).toBe(
      "sleep_or_retry_added"
    );

    const skipped = "@pytest.mark.skip\ndef test_adds_up():\n    pass\n";
    expect(checkDiffGuard(before, skipped, "test_adds_up", PYTEST_CHEAT_PATTERNS).rejection).toBe("test_skipped");

    const fixedProperly = ["def test_adds_up():", "    a = 1", "    b = 2", "    assert a + b == 3", "    assert True"].join(
      "\n"
    );
    expect(checkDiffGuard(before, fixedProperly, "test_adds_up", PYTEST_CHEAT_PATTERNS)).toEqual({ ok: true });
  });
});
