import { describe, expect, it } from "vitest";
import { parseJUnitXml, testId } from "./junit.js";

/** A realistic shape of what Pest/PHPUnit's --log-junit writes: nested <testsuite>s, three cases. */
const SAMPLE_JUNIT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="Tests" tests="3" assertions="5" errors="0" failures="1" time="0.123456">
    <testsuite name="Tests\\Feature\\Http\\ReservationStatusTest" file="/app/tests/Feature/Http/ReservationStatusTest.php" tests="3" assertions="5" errors="0" failures="1" time="0.123456">
      <testcase name="it reports processing while the order worker catches up" class="Tests\\Feature\\Http\\ReservationStatusTest" classname="Tests.Feature.Http.ReservationStatusTest" file="/app/tests/Feature/Http/ReservationStatusTest.php" line="21" assertions="2" time="0.05">
      </testcase>
      <testcase name="it reports the correct status from Redis before the order worker has written MySQL with dataset &quot;expired&quot;" class="Tests\\Feature\\Http\\ReservationStatusTest" classname="Tests.Feature.Http.ReservationStatusTest" file="/app/tests/Feature/Http/ReservationStatusTest.php" line="71" assertions="1" time="0.04">
        <failure type="PHPUnit\\Framework\\ExpectationFailedException">Failed asserting that two strings are equal.
-'expired'
+'processing'</failure>
      </testcase>
      <testcase name="it returns 404 for an unknown reservation" class="Tests\\Feature\\Http\\ReservationStatusTest" classname="Tests.Feature.Http.ReservationStatusTest" file="/app/tests/Feature/Http/ReservationStatusTest.php" line="84" assertions="2" time="0.02">
        <error type="RuntimeException">Connection refused: redis</error>
      </testcase>
    </testsuite>
  </testsuite>
</testsuites>
`;

describe("parseJUnitXml", () => {
  it("parses every testcase with its class and status", () => {
    const cases = parseJUnitXml(SAMPLE_JUNIT_XML);
    expect(cases).toHaveLength(3);
    expect(cases[0]).toMatchObject({
      name: "it reports processing while the order worker catches up",
      classname: "Tests\\Feature\\Http\\ReservationStatusTest",
      status: "passed",
    });
    expect(cases[0]?.message).toBeUndefined();
  });

  it("reads a <failure> as status failed, with its message unescaped", () => {
    const [, failed] = parseJUnitXml(SAMPLE_JUNIT_XML);
    expect(failed?.status).toBe("failed");
    expect(failed?.message).toContain("Failed asserting that two strings are equal");
    expect(failed?.name).toContain('dataset "expired"'); // &quot; unescaped
  });

  it("reads an <error> as status error, with its message", () => {
    const [, , errored] = parseJUnitXml(SAMPLE_JUNIT_XML);
    expect(errored?.status).toBe("error");
    expect(errored?.message).toBe("Connection refused: redis");
  });

  it("reads a self-closing <testcase/> (no children at all) as passed", () => {
    const xml = '<testsuite><testcase name="ok" class="Foo\\BarTest"/></testsuite>';
    const [testCase] = parseJUnitXml(xml);
    expect(testCase).toMatchObject({ name: "ok", classname: "Foo\\BarTest", status: "passed" });
  });

  it("reads a <skipped> case as status skipped", () => {
    const xml = '<testsuite><testcase name="later" class="Foo\\BarTest"><skipped message="not ready"/></testcase></testsuite>';
    const [testCase] = parseJUnitXml(xml);
    expect(testCase).toMatchObject({ name: "later", status: "skipped", message: "not ready" });
  });

  it("captures the file attribute when present", () => {
    const xml = '<testsuite><testcase name="x" class="C" file="/app/tests/FooTest.php"/></testsuite>';
    const [testCase] = parseJUnitXml(xml);
    expect(testCase?.file).toBe("/app/tests/FooTest.php");
  });

  it("leaves file undefined when absent, not an empty string", () => {
    const xml = '<testsuite><testcase name="x" class="C"/></testsuite>';
    const [testCase] = parseJUnitXml(xml);
    expect(testCase?.file).toBeUndefined();
  });

  it("falls back to classname when class is absent", () => {
    const xml = '<testsuite><testcase name="x" classname="Foo.BarTest"/></testsuite>';
    const [testCase] = parseJUnitXml(xml);
    expect(testCase?.classname).toBe("Foo.BarTest");
  });

  it("truncates a very long failure message instead of keeping it whole", () => {
    const huge = "x".repeat(5_000);
    const xml = `<testsuite><testcase name="t" class="C"><failure>${huge}</failure></testcase></testsuite>`;
    const [testCase] = parseJUnitXml(xml);
    expect(testCase?.message!.length).toBeLessThan(5_000);
    expect(testCase?.message).toContain("truncated");
  });

  it("returns an empty array for XML with no testcases", () => {
    expect(parseJUnitXml("<testsuites></testsuites>")).toEqual([]);
  });

  it("does not merge a self-closing <testcase/> into the very next paired <testcase>...</testcase>", () => {
    const xml =
      '<testsuite><testcase name="a" class="C"/><testcase name="b" class="C"><failure>boom</failure></testcase></testsuite>';
    const cases = parseJUnitXml(xml);
    expect(cases).toHaveLength(2);
    expect(cases[0]).toMatchObject({ name: "a", status: "passed" });
    expect(cases[1]).toMatchObject({ name: "b", status: "failed", message: "boom" });
  });

  it("handles three consecutive self-closing cases followed by a failing one", () => {
    const xml = [
      '<testsuite>',
      '<testcase name="p1" class="C"/>',
      '<testcase name="p2" class="C"/>',
      '<testcase name="p3" class="C"/>',
      '<testcase name="f1" class="C"><failure>oops</failure></testcase>',
      '</testsuite>',
    ].join("");
    const cases = parseJUnitXml(xml);
    expect(cases.map((c) => [c.name, c.status])).toEqual([
      ["p1", "passed"],
      ["p2", "passed"],
      ["p3", "passed"],
      ["f1", "failed"],
    ]);
  });
});

describe("testId", () => {
  it("joins classname and name with '::'", () => {
    expect(testId({ classname: "Tests\\Feature\\FooTest", name: "it works" })).toBe(
      "Tests\\Feature\\FooTest::it works"
    );
  });
});
