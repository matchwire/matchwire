import { BASICS_SUMMARY_MAX_LENGTH, importFragmentSchema } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import {
  buildDraftProfileSummaryInput,
  type DraftProfileSummaryInput,
  draftProfileSummary,
  PROFILE_FACTS_MAX_LENGTH,
  PROFILE_SUMMARY_DRAFT_MAX_LENGTH,
  summarizeFragmentFacts,
} from "./draft-profile-summary";

const input: DraftProfileSummaryInput = {
  rawSummary: "I worked in payments for five years.",
  profileFacts: "Work: Backend Engineer at Acme Inc.",
};

describe("draftProfileSummary", () => {
  it("returns the generated text trimmed — the exact string the review card shows and an apply writes", async () => {
    const generate = vi.fn().mockResolvedValue("  I have five years of experience in payments.\n");
    await expect(draftProfileSummary(input, { generate })).resolves.toBe(
      "I have five years of experience in payments.",
    );
    // The seam hands the FULL projection through — raw summary and facts.
    expect(generate).toHaveBeenCalledWith(input);
  });

  it("LLM error → null (the no-draft degrade, never a throw)", async () => {
    await expect(
      draftProfileSummary(input, { generate: vi.fn().mockRejectedValue(new Error("boom")) }),
    ).resolves.toBeNull();
  });

  it("timeout (AbortError band) → null", async () => {
    const abort = new DOMException("The operation was aborted.", "TimeoutError");
    await expect(
      draftProfileSummary(input, { generate: vi.fn().mockRejectedValue(abort) }),
    ).resolves.toBeNull();
  });

  it("empty / whitespace-only output → null", async () => {
    await expect(
      draftProfileSummary(input, { generate: vi.fn().mockResolvedValue("  \n ") }),
    ).resolves.toBeNull();
  });

  it("an over-limit runaway → null (the worker falls back to the raw summary, R2)", async () => {
    const runaway = "a".repeat(PROFILE_SUMMARY_DRAFT_MAX_LENGTH + 1);
    await expect(
      draftProfileSummary(input, { generate: vi.fn().mockResolvedValue(runaway) }),
    ).resolves.toBeNull();
    const atLimit = "₹".repeat(PROFILE_SUMMARY_DRAFT_MAX_LENGTH);
    await expect(
      draftProfileSummary(input, { generate: vi.fn().mockResolvedValue(atLimit) }),
    ).resolves.toBe(atLimit);
  });
});

describe("buildDraftProfileSummaryInput / summarizeFragmentFacts", () => {
  const fragment = importFragmentSchema.parse({
    basics: { name: "Alice Smith", summary: " Seven years on payments infrastructure. " },
    work: [
      {
        name: "ACME Corp",
        position: "Software Engineer",
        summary: "Designed and ran billing systems.",
      },
      { name: "Beta Inc", position: "SRE" },
    ],
    skills: [{ name: "TypeScript" }, { name: "PostgreSQL" }],
  });

  it("projects work and skills as facts — and nothing else", () => {
    expect(summarizeFragmentFacts(fragment)).toBe(
      [
        "Work: Software Engineer at ACME Corp — Designed and ran billing systems.",
        "Work: SRE at Beta Inc",
        "Skills: TypeScript, PostgreSQL",
      ].join("\n"),
    );
    // The display name never rides into the projection (no contact axis).
    expect(summarizeFragmentFacts(fragment)).not.toContain("Alice Smith");
  });

  it("carries the trimmed raw summary next to the facts", () => {
    expect(buildDraftProfileSummaryInput(fragment)).toEqual({
      rawSummary: "Seven years on payments infrastructure.",
      profileFacts: summarizeFragmentFacts(fragment),
    });
  });

  it("a fragment with nothing to draft from returns null — the worker skips generation", () => {
    expect(buildDraftProfileSummaryInput(importFragmentSchema.parse({}))).toBeNull();
    expect(
      buildDraftProfileSummaryInput(
        importFragmentSchema.parse({ basics: { name: "X", summary: "  " } }),
      ),
    ).toBeNull();
    // Education alone is not summary material (the projection is work/skills).
    expect(
      buildDraftProfileSummaryInput(
        importFragmentSchema.parse({ education: [{ institution: "University of Tokyo" }] }),
      ),
    ).toBeNull();
  });

  it("bounds both sides: raw summary and the facts projection are truncated", () => {
    const built = buildDraftProfileSummaryInput(
      importFragmentSchema.parse({
        basics: { summary: "y".repeat(PROFILE_SUMMARY_DRAFT_MAX_LENGTH + 500) },
        work: [
          {
            name: "Acme",
            position: "Engineer",
            summary: "x".repeat(PROFILE_FACTS_MAX_LENGTH + 500),
          },
        ],
      }),
    );
    expect(built?.rawSummary).toHaveLength(PROFILE_SUMMARY_DRAFT_MAX_LENGTH);
    expect(built?.profileFacts).toHaveLength(PROFILE_FACTS_MAX_LENGTH);
  });
});

describe("PROFILE_SUMMARY_DRAFT_MAX_LENGTH", () => {
  it("is the canonical write-boundary ceiling, not a second local number", () => {
    expect(PROFILE_SUMMARY_DRAFT_MAX_LENGTH).toBe(BASICS_SUMMARY_MAX_LENGTH);
  });
});
