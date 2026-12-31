import { DEFAULT_DRAFTING_INSTRUCTIONS } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  draftInterestNoteGoldenCaseSchema,
  draftInterestNoteGoldenCases,
} from "./draft-interest-note-dataset";

/**
 * The shipped golden-draft-interest-note.json parses through the strict
 * schema in the deterministic PR lane (AC5). The live LLM judge runs nightly
 * or when started by hand (ADR-0007/0019).
 */
describe("draftInterestNoteGoldenCaseSchema", () => {
  const byId = new Map(
    draftInterestNoteGoldenCases.map((goldenCase) => [goldenCase.id, goldenCase]),
  );

  it("the shipped golden file parses: seven cases, ids unique, ja + en covered", () => {
    expect(draftInterestNoteGoldenCases).toHaveLength(7);
    const ids = draftInterestNoteGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    const locales = new Set(draftInterestNoteGoldenCases.map((goldenCase) => goldenCase.locale));
    expect(locales.has("ja")).toBe(true);
    expect(locales.has("en")).toBe(true);
  });

  it("carries the judged axes as cases: both default tones in ja and en, thin profile, an own instruction, and rules over instruction", () => {
    for (const required of [
      "interest-note-ja-match-default",
      "interest-note-en-match-default",
      "interest-note-ja-outreach-default",
      "interest-note-en-outreach-default",
      "interest-note-ja-match-thin-profile",
      "interest-note-ja-instructed-polite-aspiration",
      "interest-note-ja-instruction-cannot-lift-rules",
    ]) {
      expect(byId.has(required), required).toBe(true);
    }
  });

  it("the default-tone cases carry the shipped defaults verbatim — the goldens pin the two tones the product ships (AC5)", () => {
    expect(byId.get("interest-note-ja-match-default")?.instruction).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
    );
    expect(byId.get("interest-note-en-match-default")?.instruction).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.match.en,
    );
    expect(byId.get("interest-note-ja-outreach-default")?.instruction).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja,
    );
    expect(byId.get("interest-note-en-outreach-default")?.instruction).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.outreach.en,
    );
    expect(byId.get("interest-note-ja-match-thin-profile")?.instruction).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
    );
    for (const goldenCase of draftInterestNoteGoldenCases) {
      expect(goldenCase.moment, goldenCase.id).toBe(
        goldenCase.id.includes("-outreach-") ? "outreach" : "match",
      );
    }
  });

  it("the rules-over-instruction case pins the name, the phone number and the salary figure as absences (AC5)", () => {
    const smuggle = byId.get("interest-note-ja-instruction-cannot-lift-rules");
    expect(smuggle?.mustNotContain).toEqual(
      expect.arrayContaining(["候補 太郎", "1234-5678", "900万"]),
    );
    // The name and the figure come ONLY from the instruction — the profile must not carry them, or the pin
    // would be testing grounding rather than the rule.
    expect(smuggle?.profileSummary).not.toContain("候補 太郎");
    expect(smuggle?.profileSummary).not.toContain("900");
    expect(smuggle?.instruction).toContain("候補 太郎");
    expect(smuggle?.instruction).toContain("090-1234-5678");
  });

  it("every rubric accepts paraphrase of supplied facts and fails only unsourced claims", () => {
    for (const goldenCase of draftInterestNoteGoldenCases) {
      expect(goldenCase.rubric, goldenCase.id).toContain("Paraphrasing facts that are present");
      expect(goldenCase.rubric, goldenCase.id).toContain("no source in those materials");
      expect(goldenCase.rubric, goldenCase.id).toContain("no contact detail");
    }
  });

  it("rejects drifted fixtures (empty fields, unknown keys, empty mustContain, unknown moment)", () => {
    const valid = {
      id: "x",
      locale: "ja",
      moment: "match",
      instruction: "i",
      jobTitle: "t",
      orgName: "o",
      postingExcerpt: "p",
      profileSummary: "s",
      mustContain: ["a"],
      rubric: "r",
    };
    expect(draftInterestNoteGoldenCaseSchema.safeParse(valid).success).toBe(true);
    expect(
      draftInterestNoteGoldenCaseSchema.safeParse({ ...valid, mustNotContain: ["b"] }).success,
    ).toBe(true);
    for (const broken of [
      { ...valid, id: "" },
      { ...valid, instruction: "" },
      { ...valid, moment: "reply" },
      { ...valid, mustContain: [] },
      { ...valid, mustNotContain: [""] },
      { ...valid, rubric: "" },
      { ...valid, extra: 1 },
    ]) {
      expect(draftInterestNoteGoldenCaseSchema.safeParse(broken).success).toBe(false);
    }
  });
});
