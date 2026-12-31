import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import { suggestionTargetSchema } from "./candidate-suggestion";
import {
  COMPLETENESS_SECTION_IDS,
  type CompletenessSectionId,
  profileCompleteness,
  profileCompletenessSchema,
} from "./completeness";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/** Minimal valid profile: nothing but the required name. */
const emptyProfile = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
});

/**
 * A profile meeting every weight-table condition (scores 100). `basics.profiles` is deliberately
 * present WITHOUT scoring anywhere: only the certificates entry meets the certificates row.
 */
const fullProfile = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: {
    name: "Hana Smith",
    summary: "10 years building payment systems.",
    profiles: [{ network: "GitHub", username: "hanako" }],
  },
  work: [{ name: "ACME Ltd.", position: "Senior Engineer" }],
  education: [{ institution: "University of Tokyo" }],
  skills: [
    { name: "TypeScript", proficiency: { scale: "mw7", level: 5 } },
    { name: "PostgreSQL" },
    { name: "Kubernetes" },
  ],
  languages: [{ language: "ja", fluency: "fluent" }],
  desiredSalaries: [{ currency: "JPY", min: 8_000_000, max: 12_000_000, unit: "YEAR" }],
  mobility: "open_to_move",
  desiredLocations: ["JP-13"],
  certificates: [{ name: "AWS SAA" }],
});

const scoreOf = (profile: CandidateProfile) => profileCompleteness(profile).score;
const sectionOf = (profile: CandidateProfile, id: CompletenessSectionId) => {
  const section = profileCompleteness(profile).sections.find((s) => s.id === id);
  if (section === undefined) throw new Error(`missing section ${id}`);
  return section;
};

describe("profileCompleteness", () => {
  it("scores 0 for the minimal valid profile, listing every section unmet", () => {
    const result = profileCompleteness(emptyProfile);
    expect(result.score).toBe(0);
    expect(result.sections).toHaveLength(9);
    expect(result.sections.every((section) => !section.met)).toBe(true);
  });

  it("scores 10 with only basics met when just the summary is filled", () => {
    const result = profileCompleteness({
      ...emptyProfile,
      basics: { ...emptyProfile.basics, summary: "Backend engineer." },
    });
    expect(result.score).toBe(10);
    expect(result.sections.filter((section) => section.met).map((s) => s.id)).toEqual(["basics"]);
    expect(result.sections.filter((section) => !section.met)).toHaveLength(8);
  });

  it("carries no proficiency weight row while the section ID VOCABULARY keeps proficiency (ask targets, focus, labels)", () => {
    // The weight table is a subset of the id vocabulary: proficiency asks are
    // event-anchored (the unanswered skill_proficiency requirement), never a
    // standing completeness walk stop — but the id stays for ask targets.
    expect(profileCompleteness(emptyProfile).sections.map((s) => s.id)).not.toContain(
      "proficiency",
    );
    expect(COMPLETENESS_SECTION_IDS).toContain("proficiency");
    // Rating a skill moves nothing: the former proficiency weight lives in skills.
    const unrated = candidateProfileSchema.parse({
      ...emptyProfile,
      skills: [{ name: "TS" }, { name: "Go" }, { name: "SQL" }],
    });
    const rated = candidateProfileSchema.parse({
      ...emptyProfile,
      skills: [
        { name: "TS", proficiency: { scale: "mw7", level: 5 } },
        { name: "Go" },
        { name: "SQL" },
      ],
    });
    expect(scoreOf(unrated)).toBe(20);
    expect(scoreOf(rated)).toBe(20);
  });

  it("drops currentSalary from BOTH the weight table and the id vocabulary — the schemas reject it", () => {
    // Unlike proficiency, no producer or consumer is left for a currentSalary
    // id once the row is gone: keeping it would be dead vocabulary, so the
    // enum shrinks and every derived schema rejects the retired id.
    expect(profileCompleteness(emptyProfile).sections.map((s) => s.id)).not.toContain(
      "currentSalary",
    );
    expect(COMPLETENESS_SECTION_IDS).not.toContain("currentSalary");
    expect(suggestionTargetSchema.safeParse({ sectionId: "currentSalary" }).success).toBe(false);
    expect(
      profileCompletenessSchema.safeParse({
        score: 0,
        sections: [{ id: "currentSalary", met: false, weight: 5 }],
      }).success,
    ).toBe(false);
    // Filling a current salary moves nothing: the field stays canonical
    // (/conditions optional input, verification claims) but scores nowhere.
    const withCurrent = candidateProfileSchema.parse({
      ...emptyProfile,
      currentSalary: { amount: 9_000_000 },
    });
    expect(scoreOf(withCurrent)).toBe(0);
  });

  it("renames extras to certificates: the grab-bag id leaves the vocabulary and the schemas reject it", () => {
    // Unlike currentSalary the id is not deleted — the gap/unanswered bridges
    // still produce a certificates ask — but the extras spelling (and its
    // awards / profiles / url arms) retires: the row now says what it means.
    expect(COMPLETENESS_SECTION_IDS).toHaveLength(10);
    expect(COMPLETENESS_SECTION_IDS).toContain("certificates");
    expect(COMPLETENESS_SECTION_IDS).not.toContain("extras");
    expect(suggestionTargetSchema.safeParse({ sectionId: "extras" }).success).toBe(false);
    expect(
      profileCompletenessSchema.safeParse({
        score: 0,
        sections: [{ id: "extras", met: false, weight: 5 }],
      }).success,
    ).toBe(false);
  });

  it("scores 100 for a fully-populated profile", () => {
    const result = profileCompleteness(fullProfile);
    expect(result.score).toBe(100);
    expect(result.sections.every((section) => section.met)).toBe(true);
  });

  // Each weight-table row flips exactly its weight: unmeeting one condition
  // on the full profile drops the score by that row's weight, nothing else.
  const unmeet: Array<[CompletenessSectionId, number, Partial<CandidateProfile>]> = [
    ["basics", 10, { basics: { name: "Hana Smith", profiles: [{ network: "GitHub" }] } }],
    ["work", 20, { work: undefined }],
    ["education", 10, { education: undefined }],
    ["skills", 20, { skills: [{ name: "TS", proficiency: { scale: "mw7", level: 5 } }] as never }],
    ["languages", 10, { languages: [{ language: "ja" }] as never }],
    ["desiredSalary", 15, { desiredSalaries: undefined }],
    ["mobility", 5, { mobility: undefined }],
    ["desiredLocations", 5, { desiredLocations: undefined }],
    // fullProfile keeps basics.profiles, so this row also proves a profile link alone cannot meet it.
    ["certificates", 5, { certificates: undefined }],
  ];

  it.each(unmeet)("unmeeting %s drops exactly its weight (%d)", (id, weight, overrides) => {
    const profile = candidateProfileSchema.parse({ ...fullProfile, ...overrides });
    expect(scoreOf(profile)).toBe(100 - weight);
    expect(sectionOf(profile, id).met).toBe(false);
    expect(sectionOf(profile, id).weight).toBe(weight);
  });

  // The desiredSalary SECTION (a name for the salary domain) reads the
  // desiredSalaries rows through resolveDesiredSalaryRows.
  it("meets desiredSalary via one desiredSalaries row in any currency", () => {
    const profile = candidateProfileSchema.parse({
      ...emptyProfile,
      desiredSalaries: [{ currency: "USD", min: 90_000 }],
    });
    expect(sectionOf(profile, "desiredSalary").met).toBe(true);
    expect(sectionOf(profile, "desiredSalary").weight).toBe(15);
  });

  it("an empty desiredSalaries list leaves the requirement unmet", () => {
    const profile = candidateProfileSchema.parse({ ...emptyProfile, desiredSalaries: [] });
    expect(sectionOf(profile, "desiredSalary").met).toBe(false);
  });

  it("meets certificates only via a certificate — awards, profiles, and basics.url alone stay unmet and score nothing", () => {
    const certified = candidateProfileSchema.parse({
      ...emptyProfile,
      certificates: [{ name: "AWS SAA" }],
    });
    expect(sectionOf(certified, "certificates").met).toBe(true);
    expect(scoreOf(certified)).toBe(5);
    // The retired or-arms: each stays canonical input, none moves the meter.
    const arms: Partial<CandidateProfile>[] = [
      { awards: [{ title: "President Award" }] as never },
      { basics: { name: "x", profiles: [{ network: "GitHub" }] } },
      { basics: { name: "x", url: "https://example.com" } },
    ];
    for (const overrides of arms) {
      const profile = candidateProfileSchema.parse({ ...emptyProfile, ...overrides });
      expect(sectionOf(profile, "certificates").met, JSON.stringify(overrides)).toBe(false);
      expect(scoreOf(profile), JSON.stringify(overrides)).toBe(0);
    }
  });

  it("property: score matches a by-construction oracle from the seed and the spec weight table (fast-check)", () => {
    // This independent oracle uses ENUMERATED seeds (no ambiguous values
    // such as whitespace-only summaries), so each weight-table condition is
    // decidable from the seed alone and the expected score never consults the
    // implementation's output.
    const arbitrarySeed = fc.record({
      summary: fc.constantFrom("none", "filled"),
      workCount: fc.nat({ max: 2 }),
      educationCount: fc.nat({ max: 2 }),
      skillCount: fc.nat({ max: 4 }),
      withProficiency: fc.boolean(),
      languages: fc.constantFrom("none", "levelless", "fluency", "leveled"),
      desiredSalary: fc.boolean(),
      mobility: fc.boolean(),
      locationCount: fc.nat({ max: 2 }),
      certificateCount: fc.nat({ max: 1 }),
      withRetiredArms: fc.boolean(),
    });
    type Seed = typeof arbitrarySeed extends fc.Arbitrary<infer T> ? T : never;

    const profileOf = (seed: Seed) =>
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: {
          name: "P",
          summary: seed.summary === "filled" ? "Backend engineer." : undefined,
          profiles: seed.withRetiredArms ? [{ network: "GitHub", username: "p" }] : undefined,
          url: seed.withRetiredArms ? "https://example.com" : undefined,
        },
        work: Array.from({ length: seed.workCount }, (_, i) => ({
          name: `Org ${i}`,
          position: "Engineer",
        })),
        education: Array.from({ length: seed.educationCount }, (_, i) => ({
          institution: `School ${i}`,
        })),
        skills: Array.from({ length: seed.skillCount }, (_, i) => ({
          name: `Skill ${i}`,
          proficiency: seed.withProficiency && i === 0 ? { scale: "mw7", level: 3 } : undefined,
        })),
        languages:
          seed.languages === "none"
            ? undefined
            : [
                {
                  language: "ja",
                  fluency:
                    seed.languages === "leveled"
                      ? "fluent"
                      : seed.languages === "fluency"
                        ? "business"
                        : undefined,
                },
              ],
        desiredSalaries: seed.desiredSalary
          ? [{ currency: "JPY", min: 1, max: 2, unit: "YEAR" }]
          : undefined,
        mobility: seed.mobility ? "open_to_move" : undefined,
        // Zero means absent because an empty list is invalid.
        desiredLocations:
          seed.locationCount === 0
            ? undefined
            : Array.from({ length: seed.locationCount }, () => "JP-13"),
        certificates: Array.from({ length: seed.certificateCount }, () => ({ name: "Cert" })),
        awards: seed.withRetiredArms ? [{ title: "President Award" }] : undefined,
      });

    // The canonical weight table is hardcoded here and deliberately NOT derived from
    // the implementation's `sections` output.
    const expectedScore = (seed: Seed): number =>
      (seed.summary === "filled" ? 10 : 0) +
      (seed.workCount >= 1 ? 20 : 0) +
      (seed.educationCount >= 1 ? 10 : 0) +
      // withProficiency deliberately contributes NOTHING: the seed keeps
      // drawing rated skills to prove a rating never moves the score.
      (seed.skillCount >= 3 ? 20 : 0) +
      (seed.languages === "leveled" || seed.languages === "fluency" ? 10 : 0) +
      (seed.desiredSalary ? 15 : 0) +
      (seed.mobility ? 5 : 0) +
      (seed.locationCount >= 1 ? 5 : 0) +
      // withRetiredArms (awards + profiles + url) deliberately contributes
      // NOTHING: only the certificate entry meets the certificates row.
      (seed.certificateCount >= 1 ? 5 : 0);

    fc.assert(
      fc.property(arbitrarySeed, (seed) => {
        const result = profileCompleteness(profileOf(seed));
        expect(result.score).toBe(expectedScore(seed));
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
        // The Zod mirror is the MCP outputSchema building block, so the
        // function's output must parse against it for arbitrary profiles.
        expect(profileCompletenessSchema.parse(result)).toEqual(result);
      }),
    );
  });
});
