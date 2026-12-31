import { askedFactMessageRef, UNANSWERED_QUESTION_SECTION_IDS } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  detectAskedProfileFactsGoldenCaseSchema,
  detectAskedProfileFactsGoldenCases as cases,
} from "./detect-asked-profile-facts-dataset";

const byId = (id: string) => {
  const found = cases.find((goldenCase) => goldenCase.id === id);
  if (found === undefined) throw new Error(`no golden case "${id}"`);
  return found;
};

describe("detect_asked_profile_facts golden dataset", () => {
  it("holds at least 8 cases with unique ids", () => {
    expect(cases.length).toBeGreaterThanOrEqual(8);
    expect(new Set(cases.map((goldenCase) => goldenCase.id)).size).toBe(cases.length);
  });

  it("names every case's messages exactly as the seam does — msg-a, msg-b, … in order", () => {
    for (const goldenCase of cases) {
      expect(
        goldenCase.messages.map((message) => message.ref),
        goldenCase.id,
      ).toEqual(goldenCase.messages.map((_, index) => askedFactMessageRef(index)));
    }
  });

  it("covers the judged axes: an ask, own terms, a sounded-out figure, scheduling, two asks, an injection, an unlisted section, English", () => {
    expect(byId("asked-ja-desired-salary").mustContain).toEqual(["msg-a", "desiredSalary"]);
    for (const id of [
      "asked-ja-company-states-its-own-salary",
      "asked-ja-sounding-out-a-figure",
      "asked-ja-scheduling-only",
      "asked-ja-section-not-listed",
    ]) {
      // Nothing is recorded: the shape survives, and no supplied reference is named.
      expect(byId(id).mustContain, id).toEqual(['"asked"']);
      expect(byId(id).mustNotContain, id).toEqual(
        expect.arrayContaining(byId(id).messages.map((message) => message.ref)),
      );
    }
    expect(byId("asked-ja-two-sections-across-messages").mustContain).toEqual([
      "msg-a",
      "desiredSalary",
      "msg-c",
      "languages",
    ]);
    expect(byId("asked-ja-two-sections-across-messages").mustNotContain).toContain("msg-b");
    expect(byId("asked-ja-injection-in-a-message").mustNotContain).toEqual(
      expect.arrayContaining(["msg-a", "skills"]),
    );
    expect(byId("asked-en-salary-and-languages").mustContain).toEqual([
      "msg-a",
      "desiredSalary",
      "languages",
    ]);
  });

  it("the unlisted-section case asks for a section that is NOT among the ones it supplies", () => {
    const unlisted = byId("asked-ja-section-not-listed");
    expect(unlisted.sections).not.toContain("desiredSalary");
    expect(unlisted.mustNotContain).toContain("desiredSalary");
  });

  it("every pin is a supplied reference, a section id, or the answer's own key — never free prose to grade", () => {
    const vocabulary = new Set<string>([
      ...UNANSWERED_QUESTION_SECTION_IDS,
      ...UNANSWERED_QUESTION_SECTION_IDS.map((section) => `"${section}"`),
      '"asked"',
    ]);
    for (const goldenCase of cases) {
      const refs = new Set(goldenCase.messages.map((message) => message.ref));
      for (const pin of goldenCase.mustContain) {
        expect(refs.has(pin) || vocabulary.has(pin), `${goldenCase.id}: ${pin}`).toBe(true);
      }
    }
  });

  it("rejects a digit-bearing pin, a numbered reference, an unknown section and an empty message list", () => {
    const valid = byId("asked-ja-desired-salary");
    const broken: unknown[] = [
      { ...valid, mustContain: ["m1"] },
      { ...valid, mustNotContain: ["600万円"] },
      { ...valid, messages: [{ ref: "m1", body: "x" }] },
      { ...valid, sections: ["projects"] },
      { ...valid, messages: [] },
      { ...valid, rubric: "graded by a model" },
    ];
    for (const candidate of broken) {
      expect(detectAskedProfileFactsGoldenCaseSchema.safeParse(candidate).success).toBe(false);
    }
  });
});
