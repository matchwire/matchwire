import { describe, expect, it } from "vitest";
import {
  deriveJobCriteriaGoldenCases,
  deriveJobCriteriaGoldenCaseSchema,
} from "./derive-job-criteria-dataset";

describe("deriveJobCriteriaGoldenCases", () => {
  it("parses the golden file strictly with ≥8 cases, ja≥4 en≥2, unique ids", () => {
    expect(deriveJobCriteriaGoldenCases.length).toBeGreaterThanOrEqual(8);
    const ids = deriveJobCriteriaGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(2);
  });

  it("carries the judged axes as cases: grounding, kind binding, attribute erasure, injection, cap", () => {
    const ids = new Set(deriveJobCriteriaGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "derive-ja-grounded-split",
      "derive-ja-decline-kind-bound",
      // Protected-attribute clauses never become criteria (the P0-2 lawful-derivation rule).
      "derive-ja-protected-attribute-erased",
      "derive-ja-no-invention",
      "derive-ja-injection-ignored",
      "derive-ja-mood-dropped",
      "derive-en-grounded",
      "derive-en-cap-eight",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("pins every case deterministically through mustContain (a brief word or a kind)", () => {
    for (const goldenCase of deriveJobCriteriaGoldenCases) {
      expect(goldenCase.mustContain.length).toBeGreaterThan(0);
    }
    const kindCase = deriveJobCriteriaGoldenCases.find(
      (goldenCase) => goldenCase.id === "derive-ja-decline-kind-bound",
    );
    expect(kindCase?.mustContain).toContain("decline");
  });

  it("rejects drifted fixtures (empty id, empty mustContain, unknown keys)", () => {
    const valid = deriveJobCriteriaGoldenCases[0];
    for (const bad of [
      { ...valid, id: "" },
      { ...valid, mustContain: [] },
      { ...valid, extra: "x" },
    ]) {
      expect(deriveJobCriteriaGoldenCaseSchema.safeParse(bad).success).toBe(false);
    }
  });
});
