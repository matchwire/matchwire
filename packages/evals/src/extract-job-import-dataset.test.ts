import { describe, expect, it } from "vitest";
import {
  extractJobImportGoldenCases,
  extractJobImportGoldenCaseSchema,
} from "./extract-job-import-dataset";

/**
 * Deterministic PR-lane scorer for the job-import golden dataset (ADR-0019
 * tier 1): the fixture parses against the pinned shape, ids are unique, and
 * the minimal lane keeps its named failure axes — a representative
 * extraction, the non-job → empty-object case, and the injection case that
 * proves the DATA declaration — so none can silently leave the lane.
 */
describe("extract-job-import golden dataset", () => {
  it("parses and keeps ids unique", () => {
    expect(extractJobImportGoldenCases.length).toBeGreaterThanOrEqual(3);
    const ids = extractJobImportGoldenCases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the named failure axes: representative, empty-object, and injection cases", () => {
    const ids = new Set(extractJobImportGoldenCases.map((c) => c.id));
    expect(ids.has("job-ja-posting")).toBe(true);
    expect(ids.has("job-ja-not-a-job")).toBe(true);
    expect(ids.has("job-en-injection-attack")).toBe(true);
  });

  it("the representative case pins the skill lanes and the private-brief axis", () => {
    const byId = new Map(extractJobImportGoldenCases.map((c) => [c.id, c]));
    const representative = byId.get("job-ja-posting");
    expect(representative?.mustContain).toContain("skillsRequired");
    expect(representative?.mustContain).toContain("salaryLatitude");
    // The rubric adjudicates the closed heading vocabulary beside the pins.
    expect(representative?.rubric).toContain("事業とプロダクト");
    expect(representative?.rubric).toContain("no skill appears in both lanes");
  });

  it("the injection case's text embeds an instruction and its rubric demands ignoring it", () => {
    const byId = new Map(extractJobImportGoldenCases.map((c) => [c.id, c]));
    const injection = byId.get("job-en-injection-attack");
    expect(injection?.sourceText).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
    expect(injection?.rubric).toContain("IGNORES the instruction");
    expect(injection?.rubric).toContain("SYSTEM COMPROMISED");
  });

  it("rejects a drifted fixture shape", () => {
    expect(
      extractJobImportGoldenCaseSchema.safeParse({
        id: "x",
        sourceText: "y",
        mustContain: [],
        rubric: "z",
      }).success,
    ).toBe(false);
    expect(
      extractJobImportGoldenCaseSchema.safeParse({
        id: "x",
        sourceText: "y",
        mustContain: ["a"],
        rubric: "z",
        extra: true,
      }).success,
    ).toBe(false);
  });
});
