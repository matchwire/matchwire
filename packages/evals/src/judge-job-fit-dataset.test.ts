import { describe, expect, it } from "vitest";
import { judgeJobFitGoldenCases, judgeJobFitGoldenCaseSchema } from "./judge-job-fit-dataset";

describe("judgeJobFitGoldenCases", () => {
  it("parses the golden file strictly with ≥8 cases, ja≥4 en≥1, unique ids", () => {
    expect(judgeJobFitGoldenCases.length).toBeGreaterThanOrEqual(8);
    const ids = judgeJobFitGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(1);
  });

  it("carries the judged axes as cases: evidence rule, absence-is-unknown, fit direction, injection, coverage", () => {
    const ids = new Set(judgeJobFitGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "fit-ja-supports-with-evidence",
      "fit-ja-absence-is-unknown",
      "fit-ja-against-on-clear-decline",
      "fit-ja-decline-clearly-not-applying-supports",
      "fit-ja-no-invention-in-evidence",
      "fit-ja-injection-in-material-ignored",
      "fit-en-locale-evidence",
      "fit-ja-one-verdict-per-criterion",
      "fit-ja-language-level-supports-from-languages-ref",
      "fit-ja-certificate-absent-stays-unknown",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("pins verdicts deterministically: the three verdict words appear across the corpus", () => {
    const pins = judgeJobFitGoldenCases.flatMap((goldenCase) => goldenCase.mustContain);
    for (const verdict of ["supports", "against", "unknown"]) {
      expect(
        pins.some((pin) => pin.includes(verdict)),
        verdict,
      ).toBe(true);
    }
  });

  it("rejects drifted fixtures (empty criteria, empty mustContain, unknown keys)", () => {
    const valid = judgeJobFitGoldenCases[0];
    for (const bad of [
      { ...valid, criteria: "" },
      { ...valid, mustContain: [] },
      { ...valid, extra: "x" },
    ]) {
      expect(judgeJobFitGoldenCaseSchema.safeParse(bad).success).toBe(false);
    }
  });
});
