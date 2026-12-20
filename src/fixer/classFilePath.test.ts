import { describe, expect, it } from "vitest";
import { classToFilePath, DEFAULT_PSR4_MAPPINGS } from "./classFilePath.js";

describe("classToFilePath", () => {
  it("resolves a Tests\\ namespaced class to tests/ with the default mapping", () => {
    expect(classToFilePath("Tests\\Feature\\Http\\ReservationStatusTest")).toBe(
      "tests/Feature/Http/ReservationStatusTest.php"
    );
  });

  it("returns null when no mapping prefix matches", () => {
    expect(classToFilePath("App\\Domain\\Drops\\Drop")).toBeNull();
  });

  it("picks the longest matching prefix when mappings overlap", () => {
    const mappings = [
      { prefix: "Tests\\", path: "tests/" },
      { prefix: "Tests\\Feature\\", path: "tests/feature-only/" },
    ];
    expect(classToFilePath("Tests\\Feature\\FooTest", mappings)).toBe("tests/feature-only/FooTest.php");
  });

  it("works with a custom mapping whose path has no trailing slash", () => {
    const mappings = [{ prefix: "App\\", path: "app" }];
    expect(classToFilePath("App\\Models\\User", mappings)).toBe("app/Models/User.php");
  });

  it("exports the default mapping for callers to inspect or extend", () => {
    expect(DEFAULT_PSR4_MAPPINGS).toEqual([{ prefix: "Tests\\", path: "tests/" }]);
  });
});
