import type { CandidateProfile } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import { POSTING_EXCERPT_MAX_LENGTH } from "./draft-projection";
import {
  buildDraftInterestNoteInput,
  DRAFT_INTEREST_NOTE_MAX_LENGTH,
  type DraftInterestNoteInput,
  draftInterestNote,
} from "./draft-interest-note";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const input: DraftInterestNoteInput = {
  jobTitle: "SRE",
  orgName: "Yukishiro Planning Ltd.",
  postingExcerpt: "Run monitoring systems.",
  profileSummary: "Headline: Payments SRE",
  locale: "ja",
  instruction: "Use at most three sentences.",
};

describe("draftInterestNote (AC4)", () => {
  it("returns the generated text trimmed — exactly the box's initial text — and hands the instruction through", async () => {
    const generate = vi.fn().mockResolvedValue("  I read the SRE posting.\n\n");
    await expect(draftInterestNote(input, { generate })).resolves.toBe("I read the SRE posting.");
    expect(generate).toHaveBeenCalledWith(input);
    expect(generate.mock.calls[0]?.[0].instruction).toBe("Use at most three sentences.");
  });

  it("LLM error → null (the no-draft degrade, never a throw)", async () => {
    const generate = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(draftInterestNote(input, { generate })).resolves.toBeNull();
  });

  it("timeout (AbortError band) → null", async () => {
    const generate = vi
      .fn()
      .mockRejectedValue(new DOMException("The operation was aborted.", "TimeoutError"));
    await expect(draftInterestNote(input, { generate })).resolves.toBeNull();
  });

  it("empty / whitespace-only output → null", async () => {
    const generate = vi.fn().mockResolvedValue("   \n ");
    await expect(draftInterestNote(input, { generate })).resolves.toBeNull();
  });

  it("an over-limit runaway → null at the note column's own bound, and the exact limit still passes", async () => {
    expect(DRAFT_INTEREST_NOTE_MAX_LENGTH).toBe(2000);
    const over = vi.fn().mockResolvedValue("a".repeat(DRAFT_INTEREST_NOTE_MAX_LENGTH + 1));
    await expect(draftInterestNote(input, { generate: over })).resolves.toBeNull();
    const exact = vi.fn().mockResolvedValue("₹".repeat(DRAFT_INTEREST_NOTE_MAX_LENGTH));
    await expect(draftInterestNote(input, { generate: exact })).resolves.toHaveLength(
      DRAFT_INTEREST_NOTE_MAX_LENGTH,
    );
  });
});

describe("draftInterestNote's contact guard", () => {
  it.each([
    ["a phone number", "SREの求人に惹かれました。\n\n候補 太郎\n０９０ー１２３４ー５６７８"],
    ["a mail address", "SREの求人に惹かれました。taro＠example.comへご連絡ください。"],
  ])("a draft that carries %s → null", async (_, text) => {
    const generate = vi.fn().mockResolvedValue(text);
    await expect(draftInterestNote(input, { generate })).resolves.toBeNull();
  });
});

describe("buildDraftInterestNoteInput", () => {
  it("projects the profile through the shared summary, bounds the excerpt, and carries locale and instruction", () => {
    const built = buildDraftInterestNoteInput({
      jobTitle: "T",
      orgName: "O",
      postingDescription: "x".repeat(POSTING_EXCERPT_MAX_LENGTH + 500),
      profile: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Alex Smith", label: "Backend Engineer" },
        skills: [{ name: "TypeScript" }],
        languages: [{ language: "en", fluency: "business" }],
      } as CandidateProfile,
      locale: "en",
      instruction: "Three sentences at most.",
    });
    expect(built.postingExcerpt).toHaveLength(POSTING_EXCERPT_MAX_LENGTH);
    expect(built.profileSummary).toBe(
      "Headline: Backend Engineer\nSkills: TypeScript\nLanguages: English: Business",
    );
    expect(built.profileSummary).not.toContain("Alex Smith");
    expect(built.locale).toBe("en");
    expect(built.instruction).toBe("Three sentences at most.");
  });
});
