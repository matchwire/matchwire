import { describe, expect, it } from "vitest";
import {
  CANDIDACY_DECISION_NOTE_MAX_LENGTH,
  docDecisionInputSchema,
  interviewDecisionInputSchema,
} from "./candidacy-decision";
import { MATCH_DECLINE_NOTE_MAX_LENGTH } from "./employer-decision";

describe("docDecisionInputSchema", () => {
  it("parses index-paired answers with nulls and optional notes", () => {
    const input = {
      aspectAnswers: [
        { type: "choice", answer: "Strong interest" },
        null,
        { type: "text", answer: "Feedback" },
      ],
    };
    expect(docDecisionInputSchema.parse(input)).toEqual(input);
    expect(
      docDecisionInputSchema.parse({ aspectAnswers: [], decidingNote: "Deciding factor" })
        .decidingNote,
    ).toBe("Deciding factor");
  });

  it("never lets the aspect text ride the wire", () => {
    const forged = { aspectAnswers: [{ aspect: "Rewritten question", type: "text", answer: "x" }] };
    expect(docDecisionInputSchema.safeParse(forged).success).toBe(false);
  });

  it("rejects unknown keys and empty-string notes", () => {
    expect(
      docDecisionInputSchema.safeParse({ aspectAnswers: [], verdict: "advanced" }).success,
    ).toBe(false);
    expect(docDecisionInputSchema.safeParse({ aspectAnswers: [], handoffNote: "" }).success).toBe(
      false,
    );
  });
});

describe("the notes of a decision", () => {
  const doc = (key: "decidingNote" | "handoffNote") => (note: string) =>
    docDecisionInputSchema.safeParse({ aspectAnswers: [], [key]: note }).data?.[key];
  const interview = (note: string) =>
    interviewDecisionInputSchema.safeParse({ decidingNote: note }).data?.decidingNote;

  it.each([
    ["the deciding note on documents", doc("decidingNote")],
    ["the handoff note on documents", doc("handoffNote")],
    ["the deciding note after an interview", interview],
  ])("%s is trimmed, never blank and at most 500 characters", (_name, saved) => {
    expect(CANDIDACY_DECISION_NOTE_MAX_LENGTH).toBe(MATCH_DECLINE_NOTE_MAX_LENGTH);
    const cap = "€".repeat(CANDIDACY_DECISION_NOTE_MAX_LENGTH);
    expect(saved(` ${cap} `)).toBe(cap);
    expect(saved(`${cap}a`)).toBeUndefined();
    expect(saved("")).toBeUndefined();
    expect(saved("   ")).toBeUndefined();
  });
});
