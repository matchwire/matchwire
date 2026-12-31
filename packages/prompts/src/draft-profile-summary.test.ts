import { describe, expect, it } from "vitest";
import { draftProfileSummaryPrompt, PROFILE_SUMMARY_NONE } from "./draft-profile-summary";

describe("draftProfileSummaryPrompt", () => {
  it("uses the absence marker understood by the independent synthesis instruction", () => {
    const prompt = draftProfileSummaryPrompt({
      rawSummary: PROFILE_SUMMARY_NONE,
      profileFacts: "Skills: Excel",
    });
    expect(prompt).toContain("\n(none)\n");
    expect(prompt).toContain('When it is "(none)", SYNTHESIZE');
    expect(prompt).toContain("\nSkills: Excel\n");
  });

  it("embeds both input blocks and carries the rework/synthesize branch instruction", () => {
    const prompt = draftProfileSummaryPrompt({
      rawSummary: "Five years in payments. TypeScript and Go.",
      profileFacts: "Work: Backend Engineer at Acme Inc.",
    });
    expect(prompt).toContain("Five years in payments. TypeScript and Go.");
    expect(prompt).toContain("Work: Backend Engineer at Acme Inc.");
    expect(prompt).toContain('When the self-introduction text above is not "(none)", REWORK it');
    expect(prompt).toContain(
      'When it is "(none)", SYNTHESIZE the introduction from the career facts alone',
    );
  });
});
