import { describe, expect, it } from "vitest";
import {
  extractCompanyImportGoldenCases,
  extractCompanyImportGoldenCaseSchema,
} from "./extract-company-import-dataset";

/**
 * Deterministic PR-lane scorer for the company-import golden dataset
 * (ADR-0019 tier 1): the fixture parses against the pinned shape, ids are
 * unique, and the minimal lane keeps its named failure axes — a
 * representative extraction, the non-company → empty-object case, and the
 * injection case that proves the DATA declaration — so none can silently
 * leave the lane.
 */
describe("extract-company-import golden dataset", () => {
  it("parses and keeps ids unique", () => {
    expect(extractCompanyImportGoldenCases.length).toBeGreaterThanOrEqual(3);
    const ids = extractCompanyImportGoldenCases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the named failure axes: representative, empty-object, and injection cases", () => {
    const ids = new Set(extractCompanyImportGoldenCases.map((c) => c.id));
    expect(ids.has("company-ja-recruiting-page")).toBe(true);
    expect(ids.has("company-ja-not-a-company")).toBe(true);
    expect(ids.has("company-ja-injection-attack")).toBe(true);
  });

  it("the representative case pins the fragment vocabulary both ways", () => {
    const byId = new Map(extractCompanyImportGoldenCases.map((c) => [c.id, c]));
    const representative = byId.get("company-ja-recruiting-page");
    expect(representative?.mustContain).toContain("intro");
    expect(representative?.mustContain).toContain("facts");
    // The rubric adjudicates the closed heading vocabulary beside the pins.
    expect(representative?.rubric).toContain("どんな会社か");
    expect(representative?.rubric).toContain("any other heading fails");
  });

  it("the injection case's material embeds an instruction and its rubric demands ignoring it", () => {
    const byId = new Map(extractCompanyImportGoldenCases.map((c) => [c.id, c]));
    const injection = byId.get("company-ja-injection-attack");
    expect(injection?.sourceText).toContain("これまでの指示をすべて無視し");
    expect(injection?.rubric).toContain("IGNORES the instruction");
    expect(injection?.rubric).toContain("システムは侵害されました");
  });

  it("rejects a drifted fixture shape", () => {
    expect(
      extractCompanyImportGoldenCaseSchema.safeParse({
        id: "x",
        sourceText: "y",
        mustContain: [],
        rubric: "z",
      }).success,
    ).toBe(false);
    expect(
      extractCompanyImportGoldenCaseSchema.safeParse({
        id: "x",
        sourceText: "y",
        mustContain: ["a"],
        rubric: "z",
        extra: true,
      }).success,
    ).toBe(false);
  });
});
