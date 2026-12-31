import type { CandidateProfile } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  POSTING_EXCERPT_MAX_LENGTH,
  PROFILE_SUMMARY_MAX_LENGTH,
  summarizeProfileForDraft,
} from "./draft-projection";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

describe("summarizeProfileForDraft", () => {
  const profile: CandidateProfile = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {
      name: "Sam Jones",
      label: "Backend Engineer",
      summary: "Seven years on payments infrastructure.",
    },
    work: [
      {
        name: "ACME Corp",
        position: "Software Engineer",
        summary: "Designed and ran billing systems.",
      },
      { name: "Beta Inc", position: "SRE" },
    ],
    skills: [{ name: "TypeScript" }, { name: "PostgreSQL" }],
  } as CandidateProfile;
  const widenedProfile = {
    ...profile,
    languages: [
      { language: "ja", fluency: "native" },
      { language: "en", fluency: "business" },
    ],
    education: [
      {
        institution: "University of Tokyo",
        area: "Computer science",
        studyType: "Bachelor’s degree",
      },
    ],
    certificates: [{ name: "AWS SAA", issuer: "AWS", date: "2021-06" }],
  } as CandidateProfile;

  it("projects headline / summary / work / skills as facts — and nothing else", () => {
    const summary = summarizeProfileForDraft(profile, "ja");
    expect(summary).toBe(
      [
        "Headline: Backend Engineer",
        "Summary: Seven years on payments infrastructure.",
        "Work: Software Engineer at ACME Corp — Designed and ran billing systems.",
        "Work: SRE at Beta Inc",
        "Skills: TypeScript, PostgreSQL",
      ].join("\n"),
    );
    // The display name never rides into the projection (no contact axis).
    expect(summary).not.toContain("Sam Jones");
  });

  it("marks a Work line as ended only when its end date has wholly passed and the job is not called current", () => {
    const now = new Date("2026-12-20T00:00:00Z");
    const org = "Payments Inc.";
    const summary = "Tracked billing uptime targets.";
    const workLine = (entry: object): string =>
      summarizeProfileForDraft(
        {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "X" },
          work: [{ name: org, position: "SRE", ...entry }],
        } as CandidateProfile,
        "ja",
        now,
      );
    const ended = `Work: SRE at ${org} (position ended) — ${summary}`;
    const unmarked = `Work: SRE at ${org} — ${summary}`;
    const rows: [object, string][] = [
      [{ startDate: "2017-04", endDate: "2024-03", summary }, ended],
      [{ startDate: "2017-04", endDate: "2024-03-31", summary }, ended],
      [{ startDate: "2017-04", endDate: "2025", summary }, ended],
      [{ startDate: "2017-04", endDate: "2024-03" }, `Work: SRE at ${org} (position ended)`],
      [{ startDate: "2017-04", current: true, summary }, unmarked],
      [{ startDate: "2017-04", summary }, unmarked],
      [{ summary }, unmarked],
      [{ startDate: "2017-04", endDate: "2027-03", summary }, unmarked],
      [{ startDate: "2017-04", endDate: "2026-12", summary }, unmarked],
      [{ startDate: "2017-04", endDate: "2026", summary }, unmarked],
      [{ endDate: "2024-03", current: true, summary }, unmarked],
      [{ startDate: "2025-01", endDate: "2019-01", summary }, ended],
      [{ startDate: "2017-04", endDate: "2022-19", summary }, ended],
      [{ startDate: "2017-04", endDate: "2026-19", summary }, unmarked],
      [{ startDate: "2017-04", endDate: "2026-00", summary }, ended],
    ];
    expect(rows.map(([entry]) => workLine(entry))).toEqual(rows.map(([, line]) => line));
  });

  it("adds Languages / Education / Certificates lines exactly when the sections hold entries", () => {
    const widened = summarizeProfileForDraft(widenedProfile, "ja");
    expect(widened).toBe(
      [
        "Headline: Backend Engineer",
        "Summary: Seven years on payments infrastructure.",
        "Work: Software Engineer at ACME Corp — Designed and ran billing systems.",
        "Work: SRE at Beta Inc",
        "Skills: TypeScript, PostgreSQL",
        "Languages: 日本語: 母語; 英語: ビジネス会話",
        "Education: University of Tokyo / Computer science / Bachelor’s degree",
        "Certificates: AWS SAA / AWS / 2021-06",
      ].join("\n"),
    );
    // Empty sections leave no header line behind (the base projection above carries none of the three).
    expect(summarizeProfileForDraft(profile, "ja")).not.toMatch(
      /Languages:|Education:|Certificates:/,
    );
  });

  it("names a language and its rung in the locale the draft is written in, and nothing else moves", () => {
    const ja = summarizeProfileForDraft(widenedProfile, "ja").split("\n");
    const en = summarizeProfileForDraft(widenedProfile, "en").split("\n");
    expect(en).toContain("Languages: Japanese: Native; English: Business");
    expect(en.filter((line) => !line.startsWith("Languages:"))).toEqual(
      ja.filter((line) => !line.startsWith("Languages:")),
    );
    // An unsupported locale reads the default table; a profile with no language is locale-free.
    expect(summarizeProfileForDraft(widenedProfile, "fr")).toBe(
      summarizeProfileForDraft(widenedProfile, "en"),
    );
    expect(summarizeProfileForDraft(profile, "fr")).toBe(summarizeProfileForDraft(profile, "ja"));
  });

  it("a thin profile projects to a thin summary (no padding, no invention)", () => {
    expect(
      summarizeProfileForDraft(
        {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "X" },
        } as CandidateProfile,
        "ja",
      ),
    ).toBe("");
  });

  it("bounds the profile summary, and the posting cap the seams cut with is the same order", () => {
    const summary = summarizeProfileForDraft(
      {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "X", summary: "y".repeat(PROFILE_SUMMARY_MAX_LENGTH + 500) },
      } as CandidateProfile,
      "ja",
    );
    expect(summary).toHaveLength(PROFILE_SUMMARY_MAX_LENGTH);
    expect(POSTING_EXCERPT_MAX_LENGTH).toBe(PROFILE_SUMMARY_MAX_LENGTH);
  });
});
