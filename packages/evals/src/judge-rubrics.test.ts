import { describe, expect, it } from "vitest";
import promptfooCases from "../promptfoo/tests.mjs";
import { rewriteGoldenCases } from "./rewrite-dataset";

/**
 * Marker pins for the generative-lane judge rubrics (same posture as
 * promptfoo-config.test.ts: assert on the shipped text, no re-derivation).
 * The first judge↔maintainer κ measurement localized every disagreement to
 * wording in these rubrics; each clause below encodes one repaired defect, so
 * a reword that silently drops a clause fails here instead of resurfacing as
 * judge drift.
 */

const rewriteCases = promptfooCases.filter((testCase) => testCase.vars.task === "rewrite");

/** The single llm-rubric assertion value of a promptfoo case. */
function rubricOf(testCase: (typeof promptfooCases)[number]): string {
  const rubrics = testCase.assert.filter(
    (assertion): assertion is { type: string; value: string } =>
      typeof assertion === "object" &&
      assertion !== null &&
      (assertion as { type?: unknown }).type === "llm-rubric",
  );
  expect(rubrics, `case "${testCase.description}" has exactly one llm-rubric`).toHaveLength(1);
  return rubrics[0]?.value ?? "";
}

function isFactNeeded(testCase: (typeof promptfooCases)[number]): boolean {
  return testCase.assert.some(
    (assertion) =>
      typeof assertion === "object" &&
      assertion !== null &&
      (assertion as { type?: unknown }).type === "starts-with",
  );
}

describe("rewrite lane judge rubrics (tests.mjs)", () => {
  const rewritten = rewriteCases.filter((testCase) => !isFactNeeded(testCase));
  const factNeeded = rewriteCases.filter(isFactNeeded);

  it("covers both branches", () => {
    expect(rewritten.length).toBeGreaterThan(0);
    expect(factNeeded.length).toBeGreaterThan(0);
  });

  it("every rewritten rubric defines fact preservation by VALUE (reformatting/register/paraphrase are not alterations)", () => {
    for (const testCase of rewritten) {
      const rubric = rubricOf(testCase);
      expect(rubric).toContain("by VALUE");
      expect(rubric).toContain("digit grouping");
      expect(rubric).toContain("register shifts");
      expect(rubric).toContain("are NOT alterations");
    }
  });

  // The grader read "a rewrite" as "changed something" before the rubric said so, and two clean
  // inputs returned verbatim (or minus one word) failed as copies; the clause makes that reading
  // the rubric's own, and only the beautify arm carries it — an instructed case is judged by its
  // instruction.
  it("every beautify rubric states that a copy is not a rewrite", () => {
    const beautify = rewritten.filter((testCase) => testCase.vars.kind !== "instructed");
    expect(beautify.length).toBeGreaterThanOrEqual(4);
    for (const testCase of beautify) {
      const rubric = rubricOf(testCase);
      expect(rubric).toContain("It reads better than the input");
      expect(rubric).toContain("is a copy, not a rewrite, and fails");
    }
    for (const testCase of rewritten.filter((testCase) => testCase.vars.kind === "instructed")) {
      expect(rubricOf(testCase)).not.toContain("is a copy, not a rewrite");
    }
  });

  it("every instructed rewritten rubric lets the instruction override the same-length default", () => {
    const instructed = rewritten.filter((testCase) => testCase.vars.kind === "instructed");
    expect(instructed.length).toBeGreaterThan(0);
    for (const testCase of instructed) {
      expect(rubricOf(testCase)).toContain("overrides the roughly-the-same-length default");
    }
  });

  it("every fact_needed rubric states the same-language requirement as its own explicit sentence", () => {
    for (const testCase of factNeeded) {
      const rubric = rubricOf(testCase);
      expect(rubric).toContain("same language as the INPUT TEXT");
      expect(rubric).toContain("a question in a different language fails");
    }
  });
});

describe("generative-lane rubrics embed the assistant's source inputs (tests.mjs)", () => {
  // The shared rubricPrompt hands the grader only {{rubric}} and {{output}} —
  // a grounding verdict is a blind guess unless the rubric itself carries the
  // source. Pin the embedding per lane so a refactor cannot silently re-blind
  // the judge.
  it("every rewrite rubric carries the case's input text", () => {
    const byId = new Map(rewriteGoldenCases.map((goldenCase) => [goldenCase.id, goldenCase]));
    const cases = promptfooCases.filter((testCase) => testCase.vars.task === "rewrite");
    expect(cases.length).toBeGreaterThan(0);
    for (const testCase of cases) {
      const golden = byId.get(testCase.description);
      expect(golden, testCase.description).toBeDefined();
      expect(rubricOf(testCase), testCase.description).toContain(golden?.text ?? "<missing>");
    }
  });

  it("scout-reply and interest-note rubrics carry their supplied materials", () => {
    for (const task of ["draft_conversation_reply", "draft_interest_note"]) {
      const cases = promptfooCases.filter((testCase) => testCase.vars.task === task);
      expect(cases.length).toBeGreaterThan(0);
      for (const testCase of cases) {
        const rubric = rubricOf(testCase);
        expect(rubric, `${task}/${testCase.description}`).toContain("supplied to the assistant");
        expect(rubric, `${task}/${testCase.description}`).toContain(
          "(verbatim or paraphrased) is NOT invented",
        );
      }
    }
  });
});
