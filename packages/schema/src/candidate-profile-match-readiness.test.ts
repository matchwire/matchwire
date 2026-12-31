import { describe, expect, it } from "vitest";
import type { CandidateProfile } from "./candidate";
import {
  CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS,
  candidateProfileMatchReadiness,
} from "./candidate-profile-match-readiness";
import { CANDIDATE_PROFILE_VERSION } from "./version";

// One work or education entry suffices. Validation of the dates happens on save.

const base: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Graduate Candidate" },
};

describe("candidateProfileMatchReadiness", () => {
  it("only work and education count as material and both enumerations must stay aligned", () => {
    // Changes here also affect the onboarding footer and the home page's note about missing
    // experience.
    expect(CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS).toEqual(["work", "education"]);
  });

  it("headline and introduction alone leave ready false without structured material (AC3)", () => {
    const headlineAndSummaryOnly: CandidateProfile = {
      ...base,
      basics: {
        name: "Graduate Candidate",
        label: "Aspiring backend engineer",
        summary: "I study computer science and like distributed systems.",
      },
    };
    expect(candidateProfileMatchReadiness(headlineAndSummaryOnly)).toEqual({
      ready: false,
      presentSections: [],
    });
  });

  it("either work or education alone yields ready true (AC3)", () => {
    const singleEntryCases: Record<
      (typeof CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS)[number],
      CandidateProfile
    > = {
      work: { ...base, work: [{ name: "Acme", position: "Developer", provenance: "provided" }] },
      education: {
        ...base,
        education: [{ institution: "University of Tokyo", provenance: "provided" }],
      },
    };
    for (const section of CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS) {
      expect(candidateProfileMatchReadiness(singleEntryCases[section])).toEqual({
        ready: true,
        presentSections: [section],
      });
    }
  });

  it("skills, certificates or languages alone yield ready false and empty presentSections", () => {
    const outsideTheVocabulary: Record<string, CandidateProfile> = {
      skillsOnly: { ...base, skills: [{ name: "TypeScript", provenance: "provided" }] },
      certificatesOnly: {
        ...base,
        certificates: [{ name: "IT Fundamentals", provenance: "provided" }],
      },
      languagesOnly: {
        ...base,
        languages: [{ language: "en", fluency: "business", provenance: "provided" }],
      },
      "skills, certificates and languages": {
        ...base,
        skills: [{ name: "TypeScript", provenance: "provided" }],
        certificates: [{ name: "IT Fundamentals", provenance: "provided" }],
        languages: [{ language: "en", fluency: "business", provenance: "provided" }],
      },
    };
    for (const [label, profile] of Object.entries(outsideTheVocabulary)) {
      expect(candidateProfileMatchReadiness(profile), label).toEqual({
        ready: false,
        presentSections: [],
      });
    }
  });

  it("a start-only work entry counts for readiness independently of save-time date validation", () => {
    const startOnly: CandidateProfile = {
      ...base,
      work: [{ name: "Acme", position: "Developer", startDate: "2022-04", provenance: "provided" }],
    };
    expect(candidateProfileMatchReadiness(startOnly).ready).toBe(true);
  });

  it("empty arrays behave like missing sections and stay out of presentSections", () => {
    const emptied: CandidateProfile = {
      ...base,
      work: [],
      education: [],
    };
    expect(candidateProfileMatchReadiness(emptied)).toEqual({
      ready: false,
      presentSections: [],
    });
  });

  it("ignores names, links, preferences and intent as evidence (ADR-0151)", () => {
    const identityAndPreferencesOnly: CandidateProfile = {
      ...base,
      basics: {
        name: "Identifying Information",
        profiles: [{ network: "GitHub", url: "https://github.com/someone" }],
      },
      mobility: "actively_looking",
      desiredLocations: ["JP-13"],
      openToWork: true,
    };
    expect(candidateProfileMatchReadiness(identityAndPreferencesOnly).ready).toBe(false);
  });

  it("multiple sections yield ready true and list work before education regardless of input order", () => {
    const multi: CandidateProfile = {
      ...base,
      education: [{ institution: "University of Tokyo", provenance: "provided" }],
      work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
      // Outside the vocabulary: present, but never reported.
      languages: [{ language: "ja", fluency: "native", provenance: "provided" }],
    };
    expect(candidateProfileMatchReadiness(multi)).toEqual({
      ready: true,
      presentSections: ["work", "education"],
    });
  });

  it("projects, awards, publications and volunteering alone no longer qualify under the legacy material rule", () => {
    const accomplishmentsOnly: CandidateProfile = {
      ...base,
      projects: [
        {
          name: "Graduation project",
          description: "Built a recommendation system.",
          provenance: "provided",
        },
      ],
      awards: [{ title: "Dean Award", provenance: "provided" }],
    };
    expect(candidateProfileMatchReadiness(accomplishmentsOnly).ready).toBe(false);
  });
});
