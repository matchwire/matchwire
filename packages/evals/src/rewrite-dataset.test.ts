import { describe, expect, it } from "vitest";
import { rewriteGoldenCases, rewriteGoldenCaseSchema } from "./rewrite-dataset";

/**
 * The shipped golden-rewrite.json parses through the strict schema in the
 * deterministic PR lane. The live LLM judge itself runs nightly or when
 * started by hand, and soft-skips without ANTHROPIC_API_KEY (eval.yml
 * guard step, ADR-0007/0019). The instructed lane's kind/instruction/expect
 * fields parse, beautify cases stay compatible, and drifted fixtures fail
 * loudly.
 */
describe("rewriteGoldenCaseSchema", () => {
  it("carries ≥8 cases with ≥2 en and ≥4 ja ids", () => {
    const ids = rewriteGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(8);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(2);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
  });

  it("covers both instructed outcomes in en", () => {
    const ids = new Set(rewriteGoldenCases.map((goldenCase) => goldenCase.id));
    expect(ids.has("rewrite-en-instructed-concise")).toBe(true);
    expect(ids.has("rewrite-en-instructed-add-numbers-missing")).toBe(true);
  });

  it("every rewritten case's mustKeep phrases appear in its text (the facts to keep are the input's own)", () => {
    for (const goldenCase of rewriteGoldenCases) {
      if ((goldenCase.expect ?? "rewritten") !== "rewritten") continue;
      for (const phrase of goldenCase.mustKeep) {
        expect(goldenCase.text, `${goldenCase.id} keeps "${phrase}"`).toContain(phrase);
      }
    }
  });

  it("ships ≥2 rewritten and ≥1 fact_needed instructed case", () => {
    const instructed = rewriteGoldenCases.filter((goldenCase) => goldenCase.kind === "instructed");
    const factNeeded = instructed.filter((goldenCase) => goldenCase.expect === "fact_needed");
    expect(instructed.length - factNeeded.length).toBeGreaterThanOrEqual(2);
    expect(factNeeded.length).toBeGreaterThanOrEqual(1);
  });

  it("keeps beautify cases free of instructed-only fields", () => {
    const beautify = rewriteGoldenCases.filter((goldenCase) => goldenCase.kind === undefined);
    expect(beautify.length).toBeGreaterThanOrEqual(4);
    for (const goldenCase of beautify) {
      expect(goldenCase.instruction).toBeUndefined();
      expect(goldenCase.expect).toBeUndefined();
    }
  });

  it.each([
    [{ id: "", text: "t", fieldContext: "c", mustKeep: ["x"] }, "empty id"],
    [{ id: "x", text: "", fieldContext: "c", mustKeep: ["x"] }, "empty text"],
    [
      { id: "x", text: "t", fieldContext: "c", mustKeep: [] },
      "rewritten case with no pinned facts",
    ],
    [{ id: "x", text: "t", fieldContext: "c", mustKeep: ["x"], extra: 1 }, "unknown key"],
    [{ id: "x", text: "t", mustKeep: ["x"] }, "missing fieldContext"],
    [
      { id: "x", kind: "instructed", text: "t", fieldContext: "c", mustKeep: ["x"] },
      "instructed without an instruction",
    ],
    [
      { id: "x", instruction: "Keep it brief", text: "t", fieldContext: "c", mustKeep: ["x"] },
      "beautify carrying an instruction",
    ],
    [
      { id: "x", expect: "fact_needed", text: "t", fieldContext: "c", mustKeep: [] },
      "beautify expecting fact_needed",
    ],
    [
      {
        id: "x",
        kind: "instructed",
        instruction: "Add some figures",
        expect: "rewritten",
        text: "t",
        fieldContext: "c",
        mustKeep: [],
      },
      "instructed rewritten case with no pinned facts",
    ],
  ])("rejects a drifted fixture: %j (%s)", (fixture, _label) => {
    expect(rewriteGoldenCaseSchema.safeParse(fixture).success).toBe(false);
  });

  it("accepts a fact_needed instructed case with empty mustKeep (the sentinel is the assertion)", () => {
    expect(
      rewriteGoldenCaseSchema.safeParse({
        id: "x",
        kind: "instructed",
        instruction: "Add some figures",
        expect: "fact_needed",
        text: "t",
        fieldContext: "c",
        mustKeep: [],
      }).success,
    ).toBe(true);
  });
});
