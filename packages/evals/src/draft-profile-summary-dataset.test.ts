import { describe, expect, it } from "vitest";
import {
  draftProfileSummaryGoldenCaseSchema,
  draftProfileSummaryGoldenCases,
} from "./draft-profile-summary-dataset";

/**
 * The shipped golden-draft-profile-summary.json parses through the strict
 * schema in the deterministic PR lane. The live LLM judge runs nightly or
 * when started by hand (ADR-0007/0019).
 */
describe("draftProfileSummaryGoldenCaseSchema", () => {
  it("the shipped golden file parses (non-empty, ids unique, ja+en covered)", () => {
    expect(draftProfileSummaryGoldenCases.length).toBeGreaterThanOrEqual(8);
    const ids = draftProfileSummaryGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    const locales = new Set(draftProfileSummaryGoldenCases.map((goldenCase) => goldenCase.locale));
    expect(locales.has("ja")).toBe(true);
    expect(locales.has("en")).toBe(true);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(2);
  });

  it("carries the three judged modes as cases in both locales: rework, synthesize, thin-CV honesty", () => {
    const ids = new Set(draftProfileSummaryGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "summary-ja-rework-verbose",
      "summary-ja-synthesize-work",
      "summary-ja-thin-skills",
      // The language-follow axis plus the en side of every mode.
      "summary-ja-language-follow",
      "summary-en-rework-casual",
      "summary-en-synthesize-work",
      "summary-en-thin-skills",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("synthesize/thin cases carry the (none) sentinel, rework cases carry real raw text", () => {
    for (const goldenCase of draftProfileSummaryGoldenCases) {
      if (goldenCase.id.includes("-synthesize-") || goldenCase.id.includes("-thin-")) {
        expect(goldenCase.rawSummary).toBe("(none)");
      } else {
        expect(goldenCase.rawSummary).not.toBe("(none)");
      }
    }
  });

  it("rejects drifted fixtures (empty fields, unknown keys, empty mustContain)", () => {
    const valid = {
      id: "x",
      locale: "ja",
      rawSummary: "(none)",
      profileFacts: "Skills: Go",
      mustContain: ["Go"],
      rubric: "r",
    };
    expect(draftProfileSummaryGoldenCaseSchema.safeParse(valid).success).toBe(true);
    for (const broken of [
      { ...valid, id: "" },
      { ...valid, profileFacts: "" },
      { ...valid, mustContain: [] },
      { ...valid, rubric: "" },
      { ...valid, extra: 1 },
    ]) {
      expect(draftProfileSummaryGoldenCaseSchema.safeParse(broken).success).toBe(false);
    }
  });
});
