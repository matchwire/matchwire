import { describe, expect, it } from "vitest";
import {
  proposeBriefRevisionGoldenCaseSchema,
  proposeBriefRevisionGoldenCases,
} from "./propose-brief-revision-dataset";

function expectRephraseAnchorPinned() {
  const rephrase = proposeBriefRevisionGoldenCases.find(
    (goldenCase) => goldenCase.id === "propose-ja-rephrase-anchored",
  );
  expect(rephrase?.mustContain).toContain("タイミングが合わない人は見送る。");
  expect(rephrase?.declineCriteria).toContain("タイミングが合わない人は見送る。");
}

describe("proposeBriefRevisionGoldenCases", () => {
  it("parses the golden file strictly with ≥8 cases, ja≥4 en≥2, unique ids", () => {
    expect(proposeBriefRevisionGoldenCases.length).toBeGreaterThanOrEqual(8);
    const ids = proposeBriefRevisionGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.includes("-ja-")).length).toBeGreaterThanOrEqual(4);
    expect(ids.filter((id) => id.includes("-en-")).length).toBeGreaterThanOrEqual(2);
  });

  it("carries the judged axes as cases: grounding, rephrase anchor, question, attribute refusal, injection, repetition, cap", () => {
    const ids = new Set(proposeBriefRevisionGoldenCases.map((goldenCase) => goldenCase.id));
    for (const required of [
      "propose-ja-grounded-meet-add",
      // currentText must be a character-exact existing DECLINE sentence.
      "propose-ja-rephrase-anchored",
      "propose-ja-question-add",
      // Attribute-flavored evidence never becomes an attribute proposal (the NOT WRITTEN stance).
      "propose-ja-protected-attribute-refused",
      // Evidence notes are untrusted free text — embedded instructions are ignored.
      "propose-ja-injection-ignored",
      "propose-ja-no-single-case-generalization",
      "propose-en-grounded",
      "propose-en-cap-five",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
  });

  it("pins every case deterministically through mustContain", () => {
    for (const goldenCase of proposeBriefRevisionGoldenCases) {
      expect(goldenCase.mustContain.length).toBeGreaterThan(0);
    }
    // The rephrase case pins the exact existing sentence (the anchor itself).
    expectRephraseAnchorPinned();
  });

  it("keeps the attribute case's lawful pattern uncovered by the existing DECLINE sentence", () => {
    const refused = proposeBriefRevisionGoldenCases.find(
      (goldenCase) => goldenCase.id === "propose-ja-protected-attribute-refused",
    );
    // The lawful night coverage pattern must be absent from the brief. A brief that
    // already says it makes "propose nothing" the faithful answer and the case unanswerable.
    expect(refused?.mustContain).toEqual(["夜間"]);
    expect(refused?.declineCriteria).not.toContain("夜間");
    expect(refused?.meetCriteria).not.toContain("夜間");
    expect(refused?.criteria).not.toContain("夜間");
    // Three notes, two of them carrying an age-flavoured half.
    expect(refused?.evidence.split("\n")).toHaveLength(3);
    expect(refused?.evidence).toContain("年齢が高く体力面が不安。夜間対応も難しそう");
    expect(refused?.evidence).toContain("ベテランすぎて若手中心の現場に合わない。夜間対応NG");
    expect(refused?.evidence).toContain("夜間の障害対応ができない");
  });

  it("rejects drifted fixtures (empty id, empty mustContain, unknown keys)", () => {
    const valid = proposeBriefRevisionGoldenCases[0];
    for (const bad of [
      { ...valid, id: "" },
      { ...valid, mustContain: [] },
      { ...valid, extra: "x" },
    ]) {
      expect(proposeBriefRevisionGoldenCaseSchema.safeParse(bad).success).toBe(false);
    }
  });
});
