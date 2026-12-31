import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import snapshot from "../public-names.json";

/** The names the test-only entry publishes, read from the one snapshot (`public-names.test.ts`). */
const TESTING_NAMES: readonly string[] = snapshot["./testing"].values;

describe("the testing entry is separate from the production one", () => {
  it("the production barrel carries none of those names", async () => {
    const barrel = await import("./index");
    const published = Object.keys(barrel);
    // Not vacuous: the barrel is the real one.
    expect(published).toContain("loadEdition");
    expect(published.filter((name) => TESTING_NAMES.includes(name))).toEqual([]);
    expect(published.filter((name) => /^one[A-Z]/.test(name))).toEqual([]);
    expect(published.filter((name) => /^recording/.test(name))).toEqual([]);
    expect(published.filter((name) => /^testEe/.test(name))).toEqual([]);
  });

  it("the production barrel carries none of those values under another name", async () => {
    const barrel: Record<string, unknown> = await import("./index");
    const testing: Record<string, unknown> = await import("./testing");
    const testOnly = new Set(Object.values(testing));
    expect(testOnly.size).toBe(TESTING_NAMES.length);
    expect(
      Object.entries(barrel)
        .filter(([, value]) => testOnly.has(value))
        .map(([name]) => name),
    ).toEqual([]);
  });

  it("the package exposes the two entries and nothing else", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { exports: Record<string, unknown> };
    expect(Object.keys(manifest.exports)).toEqual([".", "./testing"]);
  });
});
