import { describe, expect, it } from "vitest";
import {
  type CandidateProfile,
  candidateProfileSchema,
  candidateProfileWriteSchema,
} from "./candidate";
import { conditionsFieldsSchema } from "./candidate-conditions";
import { mergeProfileSections } from "./candidate-sections";
import { DESIRED_OCCUPATIONS_CEILING } from "./occupation";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/**
 * The shared preferred conditions section-merge contract uses present-keys-only merge, `null` deletes,
 * and untouched sections survive byte-identical.
 */

const SRE_ID = "00000000-0000-4000-8000-000000000001";
const OPS_ID = "00000000-0000-4000-8000-000000000002";
const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const profile = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
  desiredOccupations: [{ id: SRE_ID, name: "SRE" }],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
  desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
  desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"],
  currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
});

describe("conditionsFieldsSchema", () => {
  it("accepts a single present key and rejects non-conditions keys structurally", () => {
    expect(
      conditionsFieldsSchema.safeParse({ desiredSalaries: [{ currency: "JPY", min: 7_000_000 }] })
        .success,
    ).toBe(true);
    expect(conditionsFieldsSchema.safeParse({ basics: { name: "x" } }).success).toBe(false);
  });

  describe("desiredOccupations — the reference { id, name? }", () => {
    const withOccupations = (desiredOccupations: unknown) =>
      conditionsFieldsSchema.safeParse({ desiredOccupations });

    it("accepts { id, name } references and the empty replacement list", () => {
      expect(withOccupations([{ id: SRE_ID, name: "SRE" }]).success).toBe(true);
      expect(
        withOccupations([
          { id: SRE_ID, name: "SRE" },
          { id: OPS_ID, name: "IT Operations" },
        ]).success,
      ).toBe(true);
      expect(withOccupations([]).success).toBe(true);
    });

    it("takes a reference with or without name — the save choke stores the number alone", () => {
      expect(withOccupations([{ id: SRE_ID, name: "SRE" }, { id: OPS_ID }]).success).toBe(true);
      expect(withOccupations([{ id: SRE_ID }]).success).toBe(true);
    });

    it("rejects the retired two-state shape, provenance, a non-uuid id and an empty name", () => {
      expect(
        withOccupations([{ kind: "canonical", uri: "https://x.example/occ", label: "SRE" }])
          .success,
      ).toBe(false);
      expect(withOccupations([{ kind: "verbatim", text: "SRE" }]).success).toBe(false);
      expect(withOccupations([{ id: SRE_ID, name: "SRE", provenance: "manual" }]).success).toBe(
        false,
      );
      expect(withOccupations([{ id: "not-a-uuid", name: "SRE" }]).success).toBe(false);
      expect(withOccupations([{ id: SRE_ID, name: "" }]).success).toBe(false);
      expect(withOccupations([{ id: SRE_ID, name: "  " }]).success).toBe(false);
    });

    it("rejects the same number twice and the 21st element (the shared list rules)", () => {
      expect(
        withOccupations([
          { id: SRE_ID, name: "SRE" },
          { id: SRE_ID, name: "Alternative spelling" },
        ]).success,
      ).toBe(false);
      const twenty = Array.from({ length: DESIRED_OCCUPATIONS_CEILING }, (_, i) => ({
        id: uuidOf(i + 1),
        name: `Role ${i}`,
      }));
      expect(withOccupations(twenty).success).toBe(true);
      expect(withOccupations([...twenty, { id: uuidOf(21), name: "Role20" }]).success).toBe(false);
    });
  });

  it("rejects an off-grid desired-salary min with a typed row-field issue (door ① and, via the shape spread, door ②)", () => {
    // 5,000,000 sits on the JPY 100,000 grid; 5,050,000 does not.
    expect(
      conditionsFieldsSchema.safeParse({ desiredSalaries: [{ currency: "JPY", min: 5_050_000 }] })
        .success,
    ).toBe(false);
    const parsed = conditionsFieldsSchema.safeParse({
      desiredSalaries: [{ currency: "JPY", min: 5_050_000 }],
    });
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual([
        "desiredSalaries",
        0,
        "min",
      ]);
    }
  });

  it("rejects an empty desired-locations replacement", () => {
    expect(conditionsFieldsSchema.safeParse({ desiredLocations: [] }).success).toBe(false);
    expect(conditionsFieldsSchema.safeParse({ desiredLocations: ["JP"] }).success).toBe(true);
  });

  it("rejects an empty desired-employment-types replacement (min(1)) and duplicates", () => {
    // Door ① (the /conditions action) parses this schema; door ② (MCP save_conditions) spreads the
    // input twin, which shares this field. So the [] refusal here covers both writers.
    expect(conditionsFieldsSchema.safeParse({ desiredEmploymentTypes: [] }).success).toBe(false);
    expect(
      conditionsFieldsSchema.safeParse({ desiredEmploymentTypes: ["TEMPORARY", "FULL_TIME"] })
        .success,
    ).toBe(true);
    expect(
      conditionsFieldsSchema.safeParse({ desiredEmploymentTypes: ["FULL_TIME", "FULL_TIME"] })
        .success,
    ).toBe(false);
  });
});

describe("mergeProfileSections over the conditions fields", () => {
  it("merges only present keys — every absent section survives untouched", () => {
    const base = profile();
    const merged = mergeProfileSections(base, {
      desiredSalaries: [{ currency: "JPY", min: 7_000_000, unit: "YEAR" }],
    });
    expect(merged.desiredSalaries).toEqual([{ currency: "JPY", min: 7_000_000, unit: "YEAR" }]);
    expect(merged.desiredOccupations).toEqual(base.desiredOccupations);
    expect(merged.desiredLocations).toEqual(base.desiredLocations);
    expect(merged.desiredOfficeFrequency).toEqual(base.desiredOfficeFrequency);
    expect(merged.desiredEmploymentTypes).toEqual(base.desiredEmploymentTypes);
    expect(merged.currentSalary).toEqual(base.currentSalary);
    expect(merged.basics).toEqual(base.basics);
    // Pure: the input profile is never mutated.
    expect(base.desiredSalaries).toEqual([{ currency: "JPY", min: 6_000_000, unit: "YEAR" }]);
  });

  it("desired employment types replace wholesale — absent keeps, and [] fails the canonical re-parse", () => {
    const base = profile();
    const replaced = mergeProfileSections(base, { desiredEmploymentTypes: ["TEMPORARY"] });
    expect(replaced.desiredEmploymentTypes).toEqual(["TEMPORARY"]);
    const cleared = mergeProfileSections(base, { desiredEmploymentTypes: [] });
    expect(candidateProfileSchema.safeParse(cleared).success).toBe(false);
    const kept = mergeProfileSections(base, { currentSalary: null });
    expect(kept.desiredEmploymentTypes).toEqual(base.desiredEmploymentTypes);
  });

  it("null removes nullable preferences and restores unset values", () => {
    const merged = mergeProfileSections(profile(), {
      desiredOfficeFrequency: null,
      currentSalary: null,
    });
    expect("desiredOfficeFrequency" in merged).toBe(false);
    expect("currentSalary" in merged).toBe(false);
  });

  it("the merged document round-trips through candidateProfileSchema", () => {
    const merged = mergeProfileSections(profile(), {
      desiredOccupations: [{ id: OPS_ID, name: "SRE" }],
    });
    expect(candidateProfileSchema.safeParse(merged).success).toBe(true);
  });

  it("the name ceiling stays the write re-parse's job: an over-ceiling name merges but fails candidateProfileWriteSchema at the entry's name", () => {
    const merged = mergeProfileSections(profile(), {
      desiredOccupations: [
        { id: SRE_ID, name: "SRE" },
        { id: OPS_ID, name: "a".repeat(STRING_SHORT_MAX_LENGTH + 1) },
      ],
    });
    const rejected = candidateProfileWriteSchema.safeParse(merged);
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues).toHaveLength(1);
      expect(rejected.error.issues[0]?.path).toEqual(["desiredOccupations", 1, "name"]);
    }
    const atCeiling = mergeProfileSections(profile(), {
      desiredOccupations: [{ id: OPS_ID, name: "€".repeat(STRING_SHORT_MAX_LENGTH) }],
    });
    expect(candidateProfileWriteSchema.safeParse(atCeiling).success).toBe(true);
  });

  it("cross-field invariants stay the re-parse's job: duplicate currencies merge but fail the canonical parse", () => {
    const merged = mergeProfileSections(profile(), {
      desiredSalaries: [
        { currency: "JPY", min: 6_000_000, unit: "YEAR" },
        { currency: "JPY", min: 7_000_000, unit: "YEAR" },
      ],
    });
    expect(candidateProfileSchema.safeParse(merged).success).toBe(false);
  });
});
