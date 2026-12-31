import { describe, expect, it } from "vitest";
import {
  interpretSearchQueryGoldenCaseSchema,
  interpretSearchQueryGoldenCases,
} from "./interpret-search-query-dataset";

/**
 * The shipped golden-interpret-search-query.json parses through the strict
 * schema in the deterministic PR lane. The live LLM judge runs nightly or
 * when started by hand (ADR-0007/0019). The
 * fixture must carry the five preset rows plus at least
 * one paraphrase and the non-firing keyword case.
 */
describe("interpretSearchQueryGoldenCaseSchema", () => {
  it("the shipped golden file parses with unique ids", () => {
    const ids = interpretSearchQueryGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("carries ≥16 cases with ≥3 en and ≥4 ja ids", () => {
    const ids = interpretSearchQueryGoldenCases.map((goldenCase) => goldenCase.id);
    expect(ids.length).toBeGreaterThanOrEqual(16);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(3);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
  });

  it("covers bare-keyword and vague-query no-fire rules in en", () => {
    const ids = new Set(interpretSearchQueryGoldenCases.map((goldenCase) => goldenCase.id));
    expect(ids.has("interpret-en-keyword-devops-no-fire")).toBe(true);
    expect(ids.has("interpret-en-vague-no-marker")).toBe(true);
  });

  it("carries the preset table rows, a salary paraphrase, and the non-firing cases", () => {
    const ids = new Set(interpretSearchQueryGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "interpret-ja-osaka-600-backend",
      "interpret-ja-tokyo-2000-engineer-regression",
      "interpret-ja-fullremote-payment",
      "interpret-ja-contract-types",
      "interpret-ja-us-fullremote-sre",
      "interpret-ja-vague-no-marker",
      "interpret-ja-keyword-sre-no-fire",
      "interpret-ja-salary-paraphrase-hoshii",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("carries the skills family's five cases (ADR-0242): marker-only, four families, the bare pair that must not fire, an English marker, and an unknown marked word", () => {
    const ids = new Set(interpretSearchQueryGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "interpret-ja-go-marker-only",
      "interpret-ja-osaka-600-go-backend",
      "interpret-ja-keyword-go-k8s-no-fire",
      "interpret-en-remote-terraform",
      "interpret-ja-unknown-skill-residual",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("rejects drifted fixtures (empty fields, unknown keys, empty mustContain)", () => {
    const valid = {
      id: "x",
      query: "q",
      locale: "ja",
      mustContain: ["a"],
      rubric: "r",
    };
    expect(interpretSearchQueryGoldenCaseSchema.safeParse(valid).success).toBe(true);
    for (const broken of [
      { ...valid, id: "" },
      { ...valid, query: "" },
      { ...valid, mustContain: [] },
      { ...valid, rubric: "" },
      { ...valid, extra: 1 },
    ]) {
      expect(interpretSearchQueryGoldenCaseSchema.safeParse(broken).success).toBe(false);
    }
  });
});
