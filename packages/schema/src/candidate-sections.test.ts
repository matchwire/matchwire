import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import {
  type CandidateProfileSections,
  candidateProfileSectionsInputSchema,
  candidateProfileSectionsSchema,
  mergeProfileSections,
} from "./candidate-sections";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/**
 * The whole-profile section-merge contract uses present-keys-only merge:
 * `null` deletes scalar keys, `[]` clears array sections, untouched sections
 * survive byte-identical, and the section schema's key set can never drift
 * from the document schema's.
 */

const profile = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
  work: [
    {
      name: "ACME Ltd.",
      position: "Senior Engineer",
      provenance: "provided",
    },
  ],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  desiredOccupations: [{ id: "00000000-0000-4000-8000-000000000001", name: "SRE" }],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
  desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
  currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
  mobility: "not_looking",
});

describe("candidateProfileSectionsSchema", () => {
  it("drift guard: the section schema's key set equals candidateProfileSchema's — and so does its MCP input twin", () => {
    expect(Object.keys(candidateProfileSectionsSchema.shape).sort()).toEqual(
      Object.keys(candidateProfileSchema.shape).sort(),
    );
    expect(Object.keys(candidateProfileSectionsInputSchema.shape).sort()).toEqual(
      Object.keys(candidateProfileSchema.shape).sort(),
    );
  });

  it("the input twin takes { name } alone in desiredOccupations and nothing else changes: a nameless basics is a valid shape on both and the strict top level holds", () => {
    expect(
      candidateProfileSectionsInputSchema.safeParse({
        desiredOccupations: [
          { id: "00000000-0000-4000-8000-000000000001", name: "SRE" },
          { name: "Party planner" },
        ],
      }).success,
    ).toBe(true);
    // The document-side schema keeps refusing the bare word.
    expect(
      candidateProfileSectionsSchema.safeParse({ desiredOccupations: [{ name: "Party planner" }] })
        .success,
    ).toBe(false);
    // Only the save operation knows whether the person already has a name.
    expect(
      candidateProfileSectionsInputSchema.safeParse({ basics: { label: "Backend Engineer" } })
        .success,
    ).toBe(true);

    expect(
      candidateProfileSectionsInputSchema.safeParse({
        desiredOccupations: [{ id: "00000000-0000-4000-8000-000000000001" }],
      }).success,
    ).toBe(true);
    expect(candidateProfileSectionsInputSchema.safeParse({ resume: {} }).success).toBe(false);
    expect(candidateProfileSectionsInputSchema.safeParse({ desiredLocations: [] }).success).toBe(
      false,
    );
  });

  it("accepts a single array section and an empty object (all sections kept)", () => {
    expect(
      candidateProfileSectionsSchema.safeParse({
        work: [{ name: "Company X", position: "SRE", provenance: "provided" }],
      }).success,
    ).toBe(true);
    expect(candidateProfileSectionsSchema.safeParse({}).success).toBe(true);
  });

  it("accepts [] on array sections (explicit clear) but rejects null on them", () => {
    expect(candidateProfileSectionsSchema.safeParse({ skills: [] }).success).toBe(true);
    expect(candidateProfileSectionsSchema.safeParse({ skills: null }).success).toBe(false);
  });

  it("rejects [] on desiredEmploymentTypes", () => {
    // Door ③ (update_candidate_profile) parses the input twin, which shares this field, so the
    // refusal here holds on that door too.
    expect(candidateProfileSectionsSchema.safeParse({ desiredEmploymentTypes: [] }).success).toBe(
      false,
    );
    expect(
      candidateProfileSectionsSchema.safeParse({ desiredEmploymentTypes: ["FULL_TIME"] }).success,
    ).toBe(true);
  });

  it("rejects [] on desiredLocations — typed refusal, absent = keep", () => {
    // Door ③ (update_candidate_profile) parses the input twin, which shares this field, so the
    // refusal here holds on that door too — absent stays the
    // one spelling of "not yet set" and an omitted key keeps the store.
    expect(candidateProfileSectionsSchema.safeParse({ desiredLocations: [] }).success).toBe(false);
    expect(candidateProfileSectionsSchema.safeParse({ desiredLocations: ["JP-13"] }).success).toBe(
      true,
    );
    expect(candidateProfileSectionsSchema.safeParse({ desiredLocations: null }).success).toBe(
      false,
    );
  });

  it("rejects an off-grid desiredSalaries min at the sections boundary — door ③, and via the DB choke every section writer", () => {
    expect(
      candidateProfileSectionsSchema.safeParse({
        desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
      }).success,
    ).toBe(true);
    const offGrid = candidateProfileSectionsSchema.safeParse({
      desiredSalaries: [{ currency: "JPY", min: 5_050_000, unit: "YEAR" }],
    });
    expect(offGrid.success).toBe(false);
    if (!offGrid.success) {
      expect(offGrid.error.issues.map((issue) => issue.path)).toContainEqual([
        "desiredSalaries",
        0,
        "min",
      ]);
    }
    // The grid stops NEW values only: a write that does not carry the key
    // never consults it (the choke's grandfather posture for stored rows).
    expect(candidateProfileSectionsSchema.safeParse({ skills: [] }).success).toBe(true);
  });

  it("accepts null on scalar/object sections (explicit clear)", () => {
    expect(
      candidateProfileSectionsSchema.safeParse({
        currentSalary: null,
        desiredOfficeFrequency: null,
        mobility: null,
        availability: null,
      }).success,
    ).toBe(true);
  });

  it("rejects null on sideJobDesire — once set there is no way back to unset", () => {
    expect(candidateProfileSectionsSchema.safeParse({ sideJobDesire: null }).success).toBe(false);
    expect(candidateProfileSectionsSchema.safeParse({ sideJobDesire: "open" }).success).toBe(true);
    expect(candidateProfileSectionsSchema.safeParse({ sideJobDesire: "not_open" }).success).toBe(
      true,
    );
  });

  it("rejects null on the document's required keys (schemaVersion / basics)", () => {
    expect(candidateProfileSectionsSchema.safeParse({ schemaVersion: null }).success).toBe(false);
    expect(candidateProfileSectionsSchema.safeParse({ basics: null }).success).toBe(false);
  });

  it("rejects unknown keys (strict at the top level, like the document schema)", () => {
    expect(candidateProfileSectionsSchema.safeParse({ resume: {} }).success).toBe(false);
  });

  it("keeps the document schema's per-entry validation (occupations ceiling + uniqueness)", () => {
    expect(
      candidateProfileSectionsSchema.safeParse({
        desiredOccupations: [
          { id: "00000000-0000-4000-8000-000000000001", name: "SRE" },
          { id: "00000000-0000-4000-8000-000000000001", name: "SRE (dup)" },
        ],
      }).success,
    ).toBe(false);
  });

  describe("a nameless basics is a valid write SHAPE", () => {
    it("accepts a present basics without name and an empty basics object — the stored-name rule needs the stored document and lives in the save choke", () => {
      // Only the save operation knows whether the person already has a name.
      expect(
        candidateProfileSectionsSchema.safeParse({ basics: { label: "Backend Engineer" } }).success,
      ).toBe(true);
      expect(candidateProfileSectionsSchema.safeParse({ basics: {} }).success).toBe(true);
    });

    it("accepts a basics carrying name, and writes without a basics key", () => {
      expect(
        candidateProfileSectionsSchema.safeParse({ basics: { name: "Hana Smith" } }).success,
      ).toBe(true);
      expect(
        candidateProfileSectionsSchema.safeParse({
          skills: [{ name: "Go", provenance: "provided" }],
        }).success,
      ).toBe(true);
    });
  });
});

describe("mergeProfileSections", () => {
  it("merges only present keys — every absent section survives untouched", () => {
    const base = profile();
    const merged = mergeProfileSections(base, {
      work: [{ name: "Company B", position: "Platform Engineer", provenance: "provided" }],
    });
    expect(merged.work).toEqual([
      { name: "Company B", position: "Platform Engineer", provenance: "provided" },
    ]);
    expect(merged.basics).toEqual(base.basics);
    expect(merged.skills).toEqual(base.skills);
    expect(merged.desiredOccupations).toEqual(base.desiredOccupations);
    expect(merged.currentSalary).toEqual(base.currentSalary);
  });

  it("null DELETES scalar keys; [] replaces array sections with empty", () => {
    const merged = mergeProfileSections(profile(), {
      currentSalary: null,
      desiredOfficeFrequency: null,
      skills: [],
    });
    expect("currentSalary" in merged).toBe(false);
    expect("desiredOfficeFrequency" in merged).toBe(false);
    expect(merged.skills).toEqual([]);
  });

  it("an explicitly-undefined key behaves like an absent one (keep)", () => {
    const base = profile();
    const merged = mergeProfileSections(base, { skills: undefined });
    expect(merged.skills).toEqual(base.skills);
  });

  it("the merged document round-trips through candidateProfileSchema", () => {
    const merged = mergeProfileSections(profile(), {
      education: [{ institution: "University of Tokyo", provenance: "provided" }],
      mobility: "actively_looking",
    });
    expect(candidateProfileSchema.safeParse(merged).success).toBe(true);
  });

  it("property: omitted keys unchanged, null deletes, present replaces, input never mutated", () => {
    const sectionValues: {
      [K in keyof CandidateProfileSections]-?: fc.Arbitrary<CandidateProfileSections[K]>;
    } = {
      schemaVersion: fc.constant(CANDIDATE_PROFILE_VERSION),
      basics: fc.constant({ name: "Taro Integrated" }),
      work: fc.constantFrom(
        [],
        [{ name: "Company C Ltd.", position: "SWE", provenance: "provided" }],
      ),
      education: fc.constantFrom([], [{ institution: "Kyoto University", provenance: "provided" }]),
      skills: fc.constantFrom([], [{ name: "Go", provenance: "provided" }]),
      languages: fc.constant([]),
      certificates: fc.constant([]),
      awards: fc.constant([]),
      publications: fc.constant([]),
      projects: fc.constant([]),
      volunteer: fc.constant([]),
      interests: fc.constant([]),
      desiredSalaries: fc.constantFrom([], [{ currency: "JPY", min: 7_000_000, unit: "YEAR" }]),
      currentSalary: fc.constantFrom(null, {
        currency: "JPY",
        amount: 6_000_000,
        provenance: "provided",
      }),
      mobility: fc.constantFrom(null, "actively_looking"),
      // The sections schema rejects null even though the merge function can delete fields.
      sideJobDesire: fc.constantFrom("not_open", "open"),
      openToWork: fc.constantFrom(null, true, false),
      availability: fc.constantFrom(null, { earliestStartDate: "2026-10-01" }),
      desiredLocations: fc.constantFrom(["JP-13"], ["US", "JP-13"]),
      desiredOccupations: fc.constantFrom(
        [],
        [{ id: "00000000-0000-4000-8000-000000000009", name: "PM" }],
      ),
      desiredOfficeFrequency: fc.constantFrom(null, {
        min: "office_3_4_days",
        max: "office_daily",
      }),
      desiredEmploymentTypes: fc.constantFrom(["FULL_TIME"], ["FULL_TIME", "CONTRACTOR"]),
    } as never;

    const keys = Object.keys(sectionValues) as (keyof CandidateProfileSections)[];
    const sectionsArb = fc
      .uniqueArray(fc.constantFrom(...keys), { maxLength: keys.length })
      .chain((chosen) =>
        fc.record(
          Object.fromEntries(chosen.map((key) => [key, sectionValues[key]])) as Record<
            string,
            fc.Arbitrary<unknown>
          >,
        ),
      ) as fc.Arbitrary<CandidateProfileSections>;

    fc.assert(
      fc.property(sectionsArb, (sections) => {
        const base = profile();
        const snapshot = structuredClone(base);
        const merged = mergeProfileSections(base, sections);
        // Input is never mutated.
        expect(base).toEqual(snapshot);
        for (const key of keys) {
          if (!(key in sections)) {
            // Omitted = keep: stored value (or stored absence) survives.
            expect(merged[key]).toEqual(base[key]);
            expect(key in merged).toBe(key in base);
          } else if (sections[key] === null) {
            expect(key in merged).toBe(false);
          } else {
            expect(merged[key]).toEqual(sections[key]);
          }
        }
      }),
    );
  });
});
