import { describe, expect, it } from "vitest";
import { proposeBriefRevisionPrompt } from "./propose-brief-revision";

const vars = {
  meetCriteria: "Meet those who can explain design decisions.",
  declineCriteria: "Decline if all experience is in contract work.",
  salaryLatitude: "(empty)",
  talkingPoints: "(empty)",
  criteria: "- [meet] meet-1: Can explain design decisions",
  evidence:
    "- [decline:requirements_unmet] 0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01 (2026-07-30): Insufficient operations experience",
  maxItems: "5",
  locale: "ja",
};

describe("proposeBriefRevisionPrompt", () => {
  it("renders every variable slot", () => {
    const prompt = proposeBriefRevisionPrompt(vars);
    for (const value of Object.values(vars)) {
      expect(prompt).toContain(value);
    }
    expect(prompt).not.toContain("{{");
  });

  it("drops whole patterns at the ceiling instead of merging two into one item", () => {
    const prompt = proposeBriefRevisionPrompt(vars);
    expect(prompt).toContain("One item carries ONE pattern");
    expect(prompt).toContain("When more patterns repeat than 5 items can hold");
    expect(prompt).toContain(
      "leave whole patterns out — never merge two patterns into one item to fit the limit",
    );
    expect(prompt).toContain(
      "evidenceRefs list only the ids of the lines that show that item's own pattern",
    );
  });

  it("rewrites a decline sentence toward what its cited notes say, never by narrowing alone", () => {
    const prompt = proposeBriefRevisionPrompt(vars);
    expect(prompt).toContain(
      "rewrites the sentence toward what its cited notes repeatedly say and the sentence leaves out",
    );
    expect(prompt).toContain(
      "a condition under which the person would be met after all, or a time to come back to them",
    );
    expect(prompt).toContain("only narrowing whom the sentence declines");
    expect(prompt).toContain("is not a rephrase and must not be proposed");
  });

  it("keeps the kind vocabulary closed and the rephrase anchored to an exact existing sentence", () => {
    const prompt = proposeBriefRevisionPrompt(vars);
    expect(prompt).toContain('"meet_add"');
    expect(prompt).toContain('"decline_rephrase"');
    expect(prompt).toContain('"question_add"');
    expect(prompt).toContain("EXACT character-for-character copy of one sentence");
  });

  it("erases protected-attribute proposals entirely (the shipped enumeration, verbatim)", () => {
    const prompt = proposeBriefRevisionPrompt(vars);
    expect(prompt).toContain(
      "age, gender, nationality or ethnicity, religion, disability, illness, family or marital status, pregnancy, union membership, political views, place of origin",
    );
    expect(prompt).toContain("must never be proposed, in any wording");
  });
});
