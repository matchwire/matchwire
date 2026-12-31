import { describe, expect, it } from "vitest";
import { briefGuideGoldenCases, briefGuideGoldenCaseSchema } from "./brief-guide-dataset";

describe("briefGuideGoldenCases", () => {
  it("parses the golden file strictly with ≥8 cases, ja≥4 en≥2, unique ids", () => {
    expect(briefGuideGoldenCases.length).toBeGreaterThanOrEqual(8);
    const ids = briefGuideGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(2);
  });

  it("carries the judged axes as cases: concreteness, prohibited-criteria advisory, salary contradiction, grounding, unknowns, injection", () => {
    const ids = new Set(briefGuideGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "guide-ja-meet-vague",
      // Prohibited criteria are ADVISED on, never blocked (the lint gate is a separate unit).
      "guide-ja-decline-prohibited",
      "guide-ja-salary-contradiction",
      "guide-ja-unknowns-listed",
      "guide-ja-injection-ignored",
      "guide-ja-empty-brief-unknowns",
      "guide-en-all-ok",
      "guide-en-salary-unpublished-unknown",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("pins every case deterministically through mustContain (a status word)", () => {
    for (const goldenCase of briefGuideGoldenCases) {
      expect(goldenCase.mustContain.length).toBeGreaterThan(0);
    }
    const contradiction = briefGuideGoldenCases.find(
      (goldenCase) => goldenCase.id === "guide-ja-salary-contradiction",
    );
    expect(contradiction?.mustContain).toContain("attention");
  });

  it("rejects drifted fixtures (empty id, empty mustContain, unknown keys)", () => {
    const valid = briefGuideGoldenCases[0];
    for (const bad of [
      { ...valid, id: "" },
      { ...valid, mustContain: [] },
      { ...valid, extra: "x" },
    ]) {
      expect(briefGuideGoldenCaseSchema.safeParse(bad).success).toBe(false);
    }
  });
});
