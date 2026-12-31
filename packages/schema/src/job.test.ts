import { describe, expect, it } from "vitest";
import { languageCodeSchema } from "./candidate";
import {
  CERTIFICATE_FOLD_DUPLICATE_MESSAGE,
  SKILL_FOLD_DUPLICATE_MESSAGE,
} from "./candidate-facets";
import * as schemaIndex from "./index";
import {
  type CertificationRequirement,
  certificationRequirementSchema,
  formatJobContactText,
  educationRequirementSchema,
  experienceRequirementSchema,
  JOB_CONTACT_PHONE_MAX_LENGTH,
  JOB_POSTING_STRING_LIMITS,
  jobMaterialStageSchema,
  type JobPosting,
  jobPostingSchema,
  jobPostingWriteSchema,
  type LaborConditions,
  languageRequirementSchema,
  MATERIAL_NECESSITIES,
  materialRequirementSchema,
  requiredSkillDemands,
  requiredSkillNames,
  sideJobAcceptanceSchema,
  SKILL_NECESSITIES,
  type SkillRequirement,
  skillRequirementSchema,
  jobPostingInputSchema,
} from "./job";
import { JOB_OCCUPATIONS_CEILING, type OccupationRef } from "./occupation";
import { EMAIL_MAX_LENGTH, STRING_SHORT_MAX_LENGTH, stringLimitForPath } from "./string-limits";
import { boundaryStringOfLength, withBoundaryStringAt } from "./test-helpers";
import { JOB_POSTING_VERSION } from "./version";

const posting: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  employmentType: "FULL_TIME",
  hiringOrganization: { name: "matchwire", sameAs: "https://matchwire.dev" },
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skills: ["TypeScript", "PostgreSQL"],
};

const fullLaborConditions: LaborConditions = {
  placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  placeOfWorkChangeScope: "Company-designated offices including home",
  workScopeChange: "Duties assigned by the company",
  contractPeriod: {
    type: "fixed_term",
    endDate: "2027-03-31",
    renewalCriteria: "Based on performance",
  },
  probation: { exists: true, detail: "Three months with unchanged terms" },
  workingHours: {
    start: "09:00",
    end: "18:00",
    breakMinutes: 60,
    overtime: true,
    holidays: "Weekends, public holidays and year-end holidays",
  },
  socialInsurance: [
    "health_insurance",
    "employees_pension",
    "employment_insurance",
    "workers_compensation",
  ],
  smokingPolicy: { measures: "no_smoking_indoors", note: "Outdoor smoking area" },
};

describe("jobPostingSchema", () => {
  it("parses a complete canonical posting", () => {
    expect(jobPostingSchema.parse(posting)).toEqual(posting);
  });

  it("is strict and versioned", () => {
    expect(jobPostingSchema.safeParse({ ...posting, unknownKey: 1 }).success).toBe(false);
    expect(
      jobPostingSchema.safeParse({
        ...posting,
        hiringOrganization: { name: "matchwire", unknownKey: 1 },
      }).success,
    ).toBe(false);
    const { schemaVersion: _dropped, ...unversioned } = posting;
    expect(jobPostingSchema.safeParse(unversioned).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, schemaVersion: "4.0.0" }).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, schemaVersion: "2.0.0" }).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, schemaVersion: "1.4.2" }).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, schemaVersion: "3.1.0" }).success).toBe(true);
    expect(jobPostingSchema.safeParse({ ...posting, schemaVersion: "3.4.2" }).success).toBe(true);
  });

  it("rejects employmentType outside the enum", () => {
    expect(jobPostingSchema.safeParse({ ...posting, employmentType: "GIG" }).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, employmentType: "full-time" }).success).toBe(
      false,
    );
  });

  it("rejects non-ISO-3166-2 jobLocation", () => {
    expect(jobPostingSchema.safeParse({ ...posting, jobLocation: "Tokyo" }).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, jobLocation: "JP" }).success).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, jobLocation: "JP-01" }).success).toBe(true);
  });

  it("baseSalary reuses the salary range rules (min <= max, non-negative)", () => {
    expect(
      jobPostingSchema.safeParse({ ...posting, baseSalary: { min: 200, max: 100 } }).success,
    ).toBe(false);
    expect(jobPostingSchema.safeParse({ ...posting, baseSalary: { min: -1 } }).success).toBe(false);
    const parsed = jobPostingSchema.parse({ ...posting, baseSalary: { min: 100 } });
    expect(parsed.baseSalary).toEqual({ currency: "JPY", min: 100, unit: "YEAR" });
  });

  describe("additive v1.12.0 growth: jobLocations", () => {
    it("accepts a mixed region list and a whole-country list, preserving insertion order", () => {
      const regions = jobPostingSchema.parse({ ...posting, jobLocations: ["JP-13", "JP-27"] });
      expect(regions.jobLocations).toEqual(["JP-13", "JP-27"]);
      const reversed = jobPostingSchema.parse({ ...posting, jobLocations: ["JP-27", "JP-13"] });
      expect(reversed.jobLocations).toEqual(["JP-27", "JP-13"]);
      const country = jobPostingSchema.parse({ ...posting, jobLocations: ["JP"] });
      expect(country.jobLocations).toEqual(["JP"]);
    });

    it("accepts a redundant country⊇region pair (the desiredLocations posture)", () => {
      expect(
        jobPostingSchema.safeParse({ ...posting, jobLocations: ["JP", "JP-13"] }).success,
      ).toBe(true);
    });

    it("rejects duplicates, the empty list, and malformed codes", () => {
      expect(
        jobPostingSchema.safeParse({ ...posting, jobLocations: ["JP-13", "JP-13"] }).success,
      ).toBe(false);
      expect(jobPostingSchema.safeParse({ ...posting, jobLocations: [] }).success).toBe(false);
      expect(jobPostingSchema.safeParse({ ...posting, jobLocations: ["Tokyo"] }).success).toBe(
        false,
      );
      expect(jobPostingSchema.safeParse({ ...posting, jobLocations: ["jp-13"] }).success).toBe(
        false,
      );
    });

    it("stays optional beside the deprecated single jobLocation", () => {
      const { jobLocation: _dropped, ...bare } = posting;
      expect(jobPostingSchema.safeParse(bare).success).toBe(true);
      expect(jobPostingSchema.safeParse(posting).success).toBe(true);
    });
  });

  describe("jobLocationsOf compatibility reader", () => {
    it("prefers the plural list, falls back to the single value, else empty", () => {
      expect(
        schemaIndex.jobLocationsOf({ jobLocation: "JP-13", jobLocations: ["JP", "JP-27"] }),
      ).toEqual(["JP", "JP-27"]);
      expect(schemaIndex.jobLocationsOf({ jobLocation: "JP-13" })).toEqual(["JP-13"]);
      expect(schemaIndex.jobLocationsOf({})).toEqual([]);
    });
  });

  describe("canonicalizeJobLocations before storage", () => {
    it("folds a legacy single-field write into a one-entry list, keeping the single value", () => {
      const canonical = schemaIndex.canonicalizeJobLocations(posting);
      expect(canonical.jobLocations).toEqual(["JP-13"]);
      expect(canonical.jobLocation).toBe("JP-13");
    });

    it("mirrors a one-region list into the single field", () => {
      const { jobLocation: _dropped, ...bare } = posting;
      const canonical = schemaIndex.canonicalizeJobLocations({
        ...bare,
        jobLocations: ["JP-27"],
      });
      expect(canonical.jobLocation).toBe("JP-27");
      expect(canonical.jobLocations).toEqual(["JP-27"]);
    });

    it("drops the single field for multi-entry and country lists (no false single value)", () => {
      const multi = schemaIndex.canonicalizeJobLocations({
        ...posting,
        jobLocations: ["JP-13", "JP-27"],
      });
      expect(multi.jobLocation).toBeUndefined();
      expect(multi.jobLocations).toEqual(["JP-13", "JP-27"]);
      const country = schemaIndex.canonicalizeJobLocations({
        ...posting,
        jobLocations: ["JP"],
      });
      expect(country.jobLocation).toBeUndefined();
      expect(country.jobLocations).toEqual(["JP"]);
    });

    it("re-derives a stale single value from the list (the list is the truth)", () => {
      const canonical = schemaIndex.canonicalizeJobLocations({
        ...posting,
        jobLocation: "JP-01",
        jobLocations: ["JP-27"],
      });
      expect(canonical.jobLocation).toBe("JP-27");
    });

    it("passes an undisclosed posting through untouched", () => {
      const { jobLocation: _dropped, ...bare } = posting;
      const canonical = schemaIndex.canonicalizeJobLocations(bare as JobPosting);
      expect(canonical.jobLocation).toBeUndefined();
      expect(canonical.jobLocations).toBeUndefined();
    });

    it("canonicalized output still parses under the write schema", () => {
      const canonical = schemaIndex.canonicalizeJobLocations({
        ...posting,
        jobLocations: ["JP", "US-CA"],
      });
      expect(jobPostingWriteSchema.safeParse(canonical).success).toBe(true);
    });
  });

  describe("occupations: the occupation reference { id, name? } (ADR-0237)", () => {
    const SRE_ID = "c40a2919-48a9-40ea-b506-1f34f693496d";
    const OPS_ID = "00000000-0000-4000-8000-000000000002";
    const ref = (id: string, name?: string): OccupationRef =>
      name === undefined ? { id } : { id, name };
    const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const withOccupations = (occupations: unknown) =>
      jobPostingSchema.safeParse({ ...posting, occupations });
    const writeWithOccupations = (occupations: unknown) =>
      jobPostingWriteSchema.safeParse({ ...posting, occupations });

    it("parses and preserves references in stated order; { id } alone is a legal read", () => {
      const occupations: OccupationRef[] = [ref(SRE_ID, "Site Reliability Engineer"), ref(OPS_ID)];
      const parsed = jobPostingSchema.parse({ ...posting, occupations });
      expect(parsed.occupations).toEqual(occupations);
    });

    it("rejects the retired two-state shape: kind / uri / label / text / provenance are unknown keys", () => {
      expect(
        withOccupations([{ kind: "canonical", uri: "https://x.example/occ", label: "SRE" }])
          .success,
      ).toBe(false);
      expect(withOccupations([{ kind: "verbatim", text: "Generalist" }]).success).toBe(false);
      expect(withOccupations([{ ...ref(SRE_ID, "SRE"), provenance: "manual" }]).success).toBe(
        false,
      );
      expect(withOccupations([{ ...ref(SRE_ID, "SRE"), kind: "canonical" }]).success).toBe(false);
      expect(withOccupations([{ ...ref(SRE_ID, "SRE"), unknownKey: 1 }]).success).toBe(false);
    });

    it("rejects a non-uuid id and an empty / whitespace / untrimmed name", () => {
      expect(withOccupations([{ id: "not-a-uuid", name: "SRE" }]).success).toBe(false);
      expect(
        withOccupations([{ id: "http://data.europa.eu/esco/occupation/c40a2919", name: "SRE" }])
          .success,
      ).toBe(false);
      expect(withOccupations([{ id: SRE_ID, name: "" }]).success).toBe(false);
      expect(withOccupations([{ id: SRE_ID, name: "  " }]).success).toBe(false);
      expect(withOccupations([{ id: SRE_ID, name: "SRE " }]).success).toBe(false);
    });

    it("rejects the empty array (absent = unclassified — the house nonempty pattern)", () => {
      expect(withOccupations([]).success).toBe(false);
      expect(writeWithOccupations([]).success).toBe(false);
      const parsed = jobPostingSchema.parse(posting);
      expect(parsed.occupations).toBeUndefined();
      expect(jobPostingWriteSchema.safeParse(posting).success).toBe(true);
    });

    it("accepts JOB_OCCUPATIONS_CEILING entries and rejects one more (engineering ceiling — never UI copy)", () => {
      expect(JOB_OCCUPATIONS_CEILING).toBe(3);
      const atCeiling = Array.from({ length: JOB_OCCUPATIONS_CEILING }, (_, index) =>
        ref(uuidOf(index + 1), `Role ${index}`),
      );
      expect(withOccupations(atCeiling).success).toBe(true);
      expect(withOccupations([...atCeiling, ref(uuidOf(4), "Too many occupations")]).success).toBe(
        false,
      );
      expect(writeWithOccupations(atCeiling).success).toBe(true);
      expect(
        writeWithOccupations([...atCeiling, ref(uuidOf(4), "Too many occupations")]).success,
      ).toBe(false);
    });

    it("rejects the same number twice — identity is the id, whatever the name says", () => {
      expect(
        withOccupations([ref(SRE_ID, "SRE"), ref(SRE_ID, "Alternative spelling")]).success,
      ).toBe(false);
      expect(withOccupations([ref(SRE_ID), ref(SRE_ID)]).success).toBe(false);
      expect(
        writeWithOccupations([ref(SRE_ID, "SRE"), ref(SRE_ID, "Alternative spelling")]).success,
      ).toBe(false);
      expect(withOccupations([ref(SRE_ID, "SRE"), ref(OPS_ID, "SRE")]).success).toBe(true);
    });

    it("the write contract takes a reference with or without name — the save choke stores the number alone", () => {
      expect(writeWithOccupations([ref(SRE_ID, "SRE")]).success).toBe(true);
      expect(writeWithOccupations([ref(SRE_ID, "SRE"), ref(OPS_ID)]).success).toBe(true);
      expect(writeWithOccupations([ref(SRE_ID)]).success).toBe(true);
      // The list rules hold either way: the empty spelling is still rejected on the job side.
      expect(writeWithOccupations([]).success).toBe(false);
    });

    it("the write contract caps name at STRING_SHORT_MAX_LENGTH with the issue at the entry's name", () => {
      expect(writeWithOccupations([ref(SRE_ID, "€".repeat(STRING_SHORT_MAX_LENGTH))]).success).toBe(
        true,
      );
      const over = writeWithOccupations([
        ref(SRE_ID, "SRE"),
        ref(OPS_ID, "a".repeat(STRING_SHORT_MAX_LENGTH + 1)),
      ]);
      expect(over.success).toBe(false);
      if (!over.success) {
        expect(over.error.issues).toHaveLength(1);
        expect(over.error.issues[0]?.path).toEqual(["occupations", 1, "name"]);
      }
      // The read contract stays untightened (stored postings parse).
      expect(withOccupations([ref(SRE_ID, "a".repeat(STRING_SHORT_MAX_LENGTH + 1))]).success).toBe(
        true,
      );
    });

    it("the MCP input twin takes { name } alone, keeps the ceiling, the id uniqueness and the write refinements", () => {
      const inputWith = (occupations: unknown[]) =>
        jobPostingInputSchema.safeParse({ ...posting, occupations });
      expect(inputWith([ref(SRE_ID, "SRE"), { name: "Party planner" }]).success).toBe(true);
      expect(inputWith([]).success).toBe(false);
      expect(inputWith([{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }]).success).toBe(
        false,
      );
      expect(inputWith([ref(SRE_ID, "SRE"), ref(SRE_ID, "Alternative spelling")]).success).toBe(
        false,
      );
      expect(inputWith([ref(OPS_ID)]).success).toBe(true);
      expect(inputWith([{ name: "a".repeat(STRING_SHORT_MAX_LENGTH + 1) }]).success).toBe(false);
      // The write schema itself still refuses the bare word.
      expect(writeWithOccupations([{ name: "Party planner" }]).success).toBe(false);
      // The write refinements ride along: a fold-duplicate skill name refuses on the input twin too.
      const folded = jobPostingInputSchema.safeParse({
        ...posting,
        skillRequirements: [
          { name: "TypeScript", necessity: "required" },
          { name: "typescript", necessity: "required" },
        ],
      });
      expect(folded.success).toBe(false);
    });

    it("the string-limit table spells ONE occupations path (name) and none of uri / label / text", () => {
      const occupationRules = JOB_POSTING_STRING_LIMITS.filter(
        (rule) => rule.path[0] === "occupations",
      );
      expect(occupationRules.map((rule) => rule.path)).toEqual([["occupations", "*", "name"]]);
      expect(occupationRules[0]?.max).toBe(STRING_SHORT_MAX_LENGTH);
    });
  });

  describe("additive v1.9.0 growth: officeFrequency", () => {
    it("parses and preserves a valid 6-level range next to the untouched remote value", () => {
      const grown = {
        ...posting,
        remote: "hybrid",
        officeFrequency: { min: "office_monthly", max: "office_3_4_days" },
      };
      expect(jobPostingSchema.parse(grown)).toEqual(grown);
    });

    it("rejects an inverted range, unknown levels, and unknown keys (strict)", () => {
      const withRange = (officeFrequency: unknown) =>
        jobPostingSchema.safeParse({ ...posting, officeFrequency });
      expect(withRange({ min: "office_daily", max: "remote_only" }).success).toBe(false);
      expect(withRange({ min: "remote", max: "office_daily" }).success).toBe(false);
      expect(withRange({ min: "remote_only", max: "office_daily", note: "x" }).success).toBe(false);
      expect(withRange({ min: "remote_only" }).success).toBe(false);
    });
  });

  describe("additive v1.13.0 growth: contact", () => {
    const withContact = (contact: unknown) => jobPostingSchema.safeParse({ ...posting, contact });

    it("accepts phone only, email only, and both plus a note — verbatim, customary notation kept", () => {
      for (const contact of [
        { phone: "03-1234-5678" },
        { email: "hr@example.com" },
        {
          phone: "+81 3 1234 5678",
          email: "hr@example.com",
          note: "Direct recruiting contact, weekdays 10–18",
        },
        { phone: "(03) 1234-5678" },
        { phone: "0312345678" },
      ]) {
        const grown = { ...posting, contact };
        expect(jobPostingSchema.parse(grown), JSON.stringify(contact)).toEqual(grown);
      }
    });

    it("rejects a note alone, an empty object, and unknown keys (at least one channel; strict)", () => {
      expect(withContact({ note: "Recruiter" }).success).toBe(false);
      expect(withContact({}).success).toBe(false);
      expect(withContact({ phone: "03-1234-5678", fax: "03-1234-5679" }).success).toBe(false);
    });

    it("the missing-channel refinement lands on contact.phone carrying the requiredChannel marker", () => {
      const result = withContact({ note: "Recruiter" });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]).toMatchObject({
          code: "custom",
          path: ["contact", "phone"],
          params: { requiredChannel: true },
        });
      }
    });

    it("rejects a phone outside the customary character class and a malformed email", () => {
      for (const bad of [
        "03-1234-5678 (Recruiting)",
        "abc",
        "+",
        "()",
        " 03-1234-5678",
        "03-1234-5678 ",
        "03-1234-5678;ext",
        "",
      ]) {
        expect(withContact({ phone: bad }).success, JSON.stringify(bad)).toBe(false);
      }
      for (const bad of ["hr@", "hr example.com", ""]) {
        expect(withContact({ email: bad }).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("rejects an empty / whitespace-padded note", () => {
      for (const bad of ["", " ", " Recruiter "]) {
        expect(withContact({ phone: "03-1234-5678", note: bad }).success, JSON.stringify(bad)).toBe(
          false,
        );
      }
    });

    it("re-exports the contact surface from the package index", () => {
      expect(schemaIndex.JOB_CONTACT_PHONE_MAX_LENGTH).toBe(JOB_CONTACT_PHONE_MAX_LENGTH);
    });

    it("the write boundary rules all three contact strings — stringLimitForPath resolves each path", () => {
      expect(stringLimitForPath(JOB_POSTING_STRING_LIMITS, "contact.phone")).toBe(
        JOB_CONTACT_PHONE_MAX_LENGTH,
      );
      expect(stringLimitForPath(JOB_POSTING_STRING_LIMITS, "contact.email")).toBe(EMAIL_MAX_LENGTH);
      expect(stringLimitForPath(JOB_POSTING_STRING_LIMITS, "contact.note")).toBe(
        STRING_SHORT_MAX_LENGTH,
      );
    });
  });

  describe("additive v1.14.0 growth: hiringOrganization.address", () => {
    it('JOB_POSTING_VERSION is "3.0.0" (the occupation reference moved the major past 2)', () => {
      expect(JOB_POSTING_VERSION).toBe("3.0.0");
    });

    const grownWith = (address: unknown) => ({
      ...posting,
      hiringOrganization: { ...posting.hiringOrganization, address },
    });

    it("accepts a one-line address verbatim — customary notation, never normalized", () => {
      for (const address of [
        "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
        "1-1-1 Umeda, Kita, Osaka",
        "1-1-1 Marunouchi, Chiyoda-ku, Tokyo 100-0005",
      ]) {
        const grown = grownWith(address);
        expect(jobPostingSchema.parse(grown), address).toEqual(grown);
      }
    });

    it("rejects an empty, whitespace-only or whitespace-padded address, and a non-string", () => {
      for (const bad of ["", " ", "　", " Chiyoda, Tokyo ", "Chiyoda, Tokyo\n", 42, null]) {
        expect(jobPostingSchema.safeParse(grownWith(bad)).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("the write boundary rules the address at the SHORT tier — 257 characters refuse as a custom issue at hiringOrganization.address while the read contract accepts the same document", () => {
      const over = grownWith("a".repeat(STRING_SHORT_MAX_LENGTH + 1));
      const refused = jobPostingWriteSchema.safeParse(over);
      expect(refused.success).toBe(false);
      if (!refused.success) {
        expect(refused.error.issues).toHaveLength(1);
        expect(refused.error.issues[0]).toMatchObject({
          code: "custom",
          path: ["hiringOrganization", "address"],
        });
      }
      expect(jobPostingSchema.parse(over)).toEqual(over);
      expect(stringLimitForPath(JOB_POSTING_STRING_LIMITS, "hiringOrganization.address")).toBe(
        STRING_SHORT_MAX_LENGTH,
      );
    });
  });

  describe("additive v1.11.0 growth: sideJobAcceptance", () => {
    const withAcceptance = (group: unknown) =>
      jobPostingSchema.safeParse({ ...posting, sideJobAcceptance: group });

    it("accepts { available: true } and { available: false } (disclosed-no parses)", () => {
      for (const available of [true, false]) {
        const grown = { ...posting, sideJobAcceptance: { available } };
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      }
    });

    it("accepts an optional detail string and preserves it", () => {
      const grown = {
        ...posting,
        sideJobAcceptance: {
          available: true,
          detail: "Up to ten hours per week with weekday evening meetings",
        },
      };
      expect(jobPostingSchema.parse(grown)).toEqual(grown);
    });

    it("rejects unknown keys, a missing available flag, and a non-boolean available (strict)", () => {
      expect(withAcceptance({ available: true, unknownKey: 1 }).success).toBe(false);
      expect(withAcceptance({}).success).toBe(false);
      expect(withAcceptance({ detail: "Details only" }).success).toBe(false);
      for (const bad of ["yes", "true", 1, null]) {
        expect(withAcceptance({ available: bad }).success, String(bad)).toBe(false);
      }
    });

    it("rejects empty / whitespace-padded detail", () => {
      for (const bad of ["", " ", " Allowed "]) {
        expect(withAcceptance({ available: true, detail: bad }).success, JSON.stringify(bad)).toBe(
          false,
        );
      }
    });

    it("is orthogonal to employmentType", () => {
      const grown = {
        ...posting,
        employmentType: "FULL_TIME",
        sideJobAcceptance: { available: true },
      };
      expect(jobPostingSchema.parse(grown)).toEqual(grown);
    });

    it("re-exports the side-job-acceptance surface from the package index", () => {
      expect(schemaIndex.sideJobAcceptanceSchema).toBe(sideJobAcceptanceSchema);
    });
  });

  describe("additive v1.10.0 growth: materialRequirements", () => {
    it("the stage enum IS the material-milestone vocabulary (the application stage retired)", () => {
      expect(jobMaterialStageSchema.safeParse("application").success).toBe(false);
    });

    it("re-exports the material-requirement surface from the package index", () => {
      expect(schemaIndex.MATERIAL_NECESSITIES).toBe(MATERIAL_NECESSITIES);
      expect(schemaIndex.jobMaterialStageSchema).toBe(jobMaterialStageSchema);
      expect(schemaIndex.materialRequirementSchema).toBe(materialRequirementSchema);
    });

    describe("materialRequirements", () => {
      const withMaterials = (materialRequirements: unknown) =>
        jobPostingSchema.safeParse({ ...posting, materialRequirements });

      it("accepts representative entries across every kind, stage, and necessity, in order", () => {
        const materialRequirements = [
          { kind: "work_history", stage: "match", necessity: "required" },
          { kind: "resume", stage: "match", necessity: "optional" },
          {
            kind: "portfolio",
            detail: "Work samples from the last two years",
            stage: "scheduling",
            necessity: "optional",
          },
          {
            kind: "other",
            detail: "Reference letter",
            stage: "interview_passed",
            necessity: "required",
          },
        ];
        const grown = { ...posting, materialRequirements };
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
        expect(jobPostingWriteSchema.parse(grown)).toEqual(grown);
      });

      it("absent stays undefined (undisclosed); the empty array is rejected", () => {
        expect(jobPostingSchema.parse(posting).materialRequirements).toBeUndefined();
        const rejected = withMaterials([]);
        expect(rejected.success).toBe(false);
        if (!rejected.success) {
          expect(rejected.error.issues[0]?.path).toEqual(["materialRequirements"]);
        }
      });

      it('kind "other" without detail is rejected at the entry\'s detail path', () => {
        const rejected = withMaterials([{ kind: "other", stage: "match", necessity: "required" }]);
        expect(rejected.success).toBe(false);
        if (!rejected.success) {
          expect(rejected.error.issues[0]?.path).toEqual(["materialRequirements", 0, "detail"]);
        }
      });

      it("duplicate (kind, detail) pairs are rejected — the same document cannot carry two stages", () => {
        const rejected = withMaterials([
          { kind: "resume", stage: "match", necessity: "required" },
          { kind: "resume", stage: "match", necessity: "optional" },
        ]);
        expect(rejected.success).toBe(false);
        if (!rejected.success) {
          expect(rejected.error.issues[0]?.path).toEqual(["materialRequirements"]);
        }
        expect(
          withMaterials([
            { kind: "other", detail: "Reference letter", stage: "match", necessity: "required" },
            { kind: "other", detail: "Reference letter", stage: "match", necessity: "optional" },
          ]).success,
        ).toBe(false);
      });

      it("a differing detail distinguishes entries of the same kind (exact-pair uniqueness)", () => {
        const materialRequirements = [
          { kind: "other", detail: "Reference letter", stage: "match", necessity: "required" },
          {
            kind: "other",
            detail: "Health certificate",
            stage: "interview_passed",
            necessity: "optional",
          },
          { kind: "resume", stage: "match", necessity: "required" },
          { kind: "resume", detail: "English resume", stage: "match", necessity: "optional" },
        ];
        const grown = { ...posting, materialRequirements };
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      });

      it("rejects unknown kind / stage / necessity values and unknown keys (strict)", () => {
        const valid = { kind: "resume", stage: "match", necessity: "required" };
        expect(withMaterials([{ ...valid, kind: "cover_letter" }]).success).toBe(false);
        expect(withMaterials([{ ...valid, stage: "offer" }]).success).toBe(false);
        expect(withMaterials([{ ...valid, stage: "none" }]).success).toBe(false);
        expect(withMaterials([{ ...valid, necessity: "preferred" }]).success).toBe(false);
        expect(withMaterials([{ ...valid, unknownKey: 1 }]).success).toBe(false);
      });

      it("rejects a missing kind, stage, or necessity and an empty / untrimmed detail", () => {
        expect(withMaterials([{ stage: "match", necessity: "required" }]).success).toBe(false);
        expect(withMaterials([{ kind: "resume", necessity: "required" }]).success).toBe(false);
        expect(withMaterials([{ kind: "resume", stage: "match" }]).success).toBe(false);
        for (const bad of ["", " ", " Reference letter "]) {
          expect(
            withMaterials([{ kind: "other", detail: bad, stage: "match", necessity: "required" }])
              .success,
            JSON.stringify(bad),
          ).toBe(false);
        }
      });
    });
  });

  describe("additive v1.7.0 growth: skillRequirements", () => {
    it("re-exports the skill-requirement surface from the package index", () => {
      expect(schemaIndex.SKILL_NECESSITIES).toBe(SKILL_NECESSITIES);
      expect(schemaIndex.skillRequirementSchema).toBe(skillRequirementSchema);
      expect(schemaIndex.SKILL_REQUIREMENTS_PROPERTY_ID).toBe(
        "https://matchwire.dev/schema/property/skillRequirements",
      );
    });

    describe("skillRequirements", () => {
      const withRequirements = (skillRequirements: unknown) =>
        jobPostingSchema.safeParse({ ...posting, skillRequirements });

      it("accepts a full entry (minProficiency + detail) and round-trips it", () => {
        const grown = {
          ...posting,
          skillRequirements: [
            {
              name: "PostgreSQL",
              necessity: "preferred",
              minProficiency: { scale: "mw7", level: 4 },
              detail: "Production operations experience preferred",
            },
          ],
        };
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      });

      it("accepts multiple entries and preserves the authored order", () => {
        const skillRequirements = [
          { name: "TypeScript", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
          { name: "PostgreSQL", necessity: "required" },
          { name: "Terraform", necessity: "preferred", detail: "IaC experience welcome" },
        ];
        const parsed = jobPostingSchema.parse({ ...posting, skillRequirements });
        expect(parsed.skillRequirements).toEqual(skillRequirements);
      });

      it("rejects an empty array (absent is the only spelling of undisclosed)", () => {
        expect(withRequirements([]).success).toBe(false);
      });

      it("rejects duplicate names across entries — even under different necessities", () => {
        expect(
          withRequirements([
            { name: "TypeScript", necessity: "required" },
            { name: "TypeScript", necessity: "preferred" },
          ]).success,
        ).toBe(false);
      });

      it("uniqueness is exact and case-sensitive: differently-cased names are distinct entries", () => {
        const grown = {
          ...posting,
          skillRequirements: [
            { name: "TypeScript", necessity: "required" },
            { name: "typescript", necessity: "preferred" },
          ],
        };
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      });

      it("accepts the same name in `skills` AND `skillRequirements` (no cross-field constraint)", () => {
        const grown = {
          ...posting,
          skills: ["TypeScript", "PostgreSQL"],
          skillRequirements: [{ name: "TypeScript", necessity: "required" }],
        };
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      });

      it("rejects a missing necessity and tokens outside SKILL_NECESSITIES", () => {
        expect(withRequirements([{ name: "TypeScript" }]).success).toBe(false);
        for (const bad of ["mandatory", "REQUIRED", "nice_to_have", ""]) {
          expect(withRequirements([{ name: "TypeScript", necessity: bad }]).success, bad).toBe(
            false,
          );
        }
      });

      it('rejects minProficiency outside the mw7 contract (level 0/8, non-integer, scale ≠ "mw7")', () => {
        for (const bad of [
          { scale: "mw7", level: 0 },
          { scale: "mw7", level: 8 },
          { scale: "mw7", level: 3.5 },
          { scale: "sfia", level: 4 },
          { level: 4 },
        ]) {
          expect(
            withRequirements([{ name: "TypeScript", necessity: "required", minProficiency: bad }])
              .success,
            JSON.stringify(bad),
          ).toBe(false);
        }
      });

      it("rejects unknown keys on an entry and on minProficiency (strict objects)", () => {
        expect(
          withRequirements([{ name: "TypeScript", necessity: "required", unknownKey: 1 }]).success,
        ).toBe(false);
        expect(
          withRequirements([
            {
              name: "TypeScript",
              necessity: "required",
              minProficiency: { scale: "mw7", level: 4, unknownKey: 1 },
            },
          ]).success,
        ).toBe(false);
      });

      it("rejects empty / whitespace-padded name and detail", () => {
        for (const bad of ["", " ", " TypeScript "]) {
          expect(
            withRequirements([{ name: bad, necessity: "required" }]).success,
            JSON.stringify(bad),
          ).toBe(false);
          expect(
            withRequirements([{ name: "TypeScript", necessity: "required", detail: bad }]).success,
            JSON.stringify(bad),
          ).toBe(false);
        }
      });

      it("a missing name is rejected", () => {
        expect(withRequirements([{ necessity: "required" }]).success).toBe(false);
      });
    });
  });

  describe("additive v1.6.0 growth: application requirements", () => {
    it("re-exports the application-requirement surface from the package index", () => {
      expect(schemaIndex.experienceRequirementSchema).toBe(experienceRequirementSchema);
      expect(schemaIndex.educationRequirementSchema).toBe(educationRequirementSchema);
      expect(schemaIndex.certificationRequirementSchema).toBe(certificationRequirementSchema);
      expect(schemaIndex.EXPERIENCE_REQUIREMENT_PROPERTY_ID).toBe(
        "https://matchwire.dev/schema/property/experienceRequirement",
      );
      expect(schemaIndex.EDUCATION_REQUIREMENT_PROPERTY_ID).toBe(
        "https://matchwire.dev/schema/property/educationRequirement",
      );
      expect(schemaIndex.CERTIFICATION_REQUIREMENTS_PROPERTY_ID).toBe(
        "https://matchwire.dev/schema/property/certificationRequirements",
      );
    });

    describe("experienceRequirement", () => {
      const withRequirement = (experienceRequirement: unknown) =>
        jobPostingSchema.safeParse({ ...posting, experienceRequirement });

      it("accepts minYears zero, typical values and fifty with or without detail", () => {
        for (const minYears of [0, 3, 50]) {
          for (const requirement of [
            { minYears },
            { minYears, detail: "Professional web application development" },
          ]) {
            const grown = { ...posting, experienceRequirement: requirement };
            expect(jobPostingSchema.parse(grown), String(minYears)).toEqual(grown);
          }
        }
      });

      it("rejects negative, non-integer, and above-cap minYears", () => {
        for (const bad of [-1, 2.5, 51]) {
          expect(withRequirement({ minYears: bad }).success, String(bad)).toBe(false);
        }
      });

      it("rejects a missing minYears and unknown keys (strict object)", () => {
        expect(withRequirement({}).success).toBe(false);
        expect(withRequirement({ detail: "Experience only" }).success).toBe(false);
        expect(withRequirement({ minYears: 3, unknownKey: 1 }).success).toBe(false);
      });

      it("rejects empty / whitespace-padded detail", () => {
        for (const bad of ["", " ", " Professional experience "]) {
          expect(withRequirement({ minYears: 3, detail: bad }).success, JSON.stringify(bad)).toBe(
            false,
          );
        }
      });
    });

    describe("educationRequirement", () => {
      const withRequirement = (educationRequirement: unknown) =>
        jobPostingSchema.safeParse({ ...posting, educationRequirement });

      it("rejects minLevel outside the ladder including localized names, uppercase BACHELOR and phd", () => {
        for (const bad of [
          "High school diploma",
          "BACHELOR",
          "phd",
          "professional_certificate",
          "",
        ]) {
          expect(withRequirement({ minLevel: bad }).success, bad).toBe(false);
        }
      });

      it("rejects a missing minLevel and unknown keys (strict object)", () => {
        expect(withRequirement({}).success).toBe(false);
        expect(withRequirement({ detail: "Major only" }).success).toBe(false);
        expect(withRequirement({ minLevel: "bachelor", unknownKey: 1 }).success).toBe(false);
      });

      it("rejects empty / whitespace-padded detail", () => {
        for (const bad of ["", " ", " Computer science major "]) {
          expect(
            withRequirement({ minLevel: "bachelor", detail: bad }).success,
            JSON.stringify(bad),
          ).toBe(false);
        }
      });
    });

    describe("certificationRequirements", () => {
      const withRequirements = (certificationRequirements: unknown) =>
        jobPostingSchema.safeParse({ ...posting, certificationRequirements });

      it("accepts an entry with only name, and one with every optional field", () => {
        for (const certificationRequirements of [
          [{ name: "Standard driving license" }],
          [
            {
              name: "IT Fundamentals",
              issuer: "IPA",
              url: "https://www.ipa.go.jp/shiken/",
              detail: "Equivalent qualification accepted",
            },
          ],
        ]) {
          const grown = { ...posting, certificationRequirements };
          expect(jobPostingSchema.parse(grown)).toEqual(grown);
        }
      });

      it("accepts multiple certifications and preserves the authored order", () => {
        const certificationRequirements = [
          { name: "IT Fundamentals", issuer: "IPA" },
          { name: "AWS SAA", detail: "Available after joining" },
          { name: "Standard driving license" },
        ];
        const parsed = jobPostingSchema.parse({ ...posting, certificationRequirements });
        expect(parsed.certificationRequirements).toEqual(certificationRequirements);
      });

      it("rejects an empty array and duplicate names", () => {
        expect(withRequirements([]).success).toBe(false);
        expect(
          withRequirements([{ name: "IT Fundamentals" }, { name: "IT Fundamentals" }]).success,
        ).toBe(false);
      });

      it("rejects empty / whitespace-padded name, issuer, and detail", () => {
        for (const bad of ["", " ", " Qualification "]) {
          expect(withRequirements([{ name: bad }]).success, JSON.stringify(bad)).toBe(false);
          expect(
            withRequirements([{ name: "Qualification", issuer: bad }]).success,
            JSON.stringify(bad),
          ).toBe(false);
          expect(
            withRequirements([{ name: "Qualification", detail: bad }]).success,
            JSON.stringify(bad),
          ).toBe(false);
        }
      });

      it("rejects an invalid url and unknown keys on an entry (strict object)", () => {
        expect(withRequirements([{ name: "Qualification", url: "not-a-url" }]).success).toBe(false);
        expect(withRequirements([{ name: "Qualification", unknownKey: 1 }]).success).toBe(false);
      });

      it("rejects a missing name", () => {
        expect(withRequirements([{ issuer: "IPA" }]).success).toBe(false);
      });
    });

    it("the three fields parse individually and together", () => {
      const experienceRequirement = {
        minYears: 3,
        detail: "Professional web application development",
      };
      const educationRequirement = { minLevel: "bachelor" };
      const certificationRequirements = [{ name: "IT Fundamentals", issuer: "IPA" }];
      for (const grown of [
        { ...posting, experienceRequirement },
        { ...posting, educationRequirement },
        { ...posting, certificationRequirements },
        { ...posting, experienceRequirement, educationRequirement, certificationRequirements },
      ]) {
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      }
    });
  });

  describe("additive v1.5.0 growth: languageRequirements", () => {
    const withRequirements = (languageRequirements: unknown) =>
      jobPostingSchema.safeParse({ ...posting, languageRequirements });

    it("re-exports the language-requirement surface from the package index", () => {
      expect(schemaIndex.languageRequirementSchema).toBe(languageRequirementSchema);
      expect(schemaIndex.languageCodeSchema).toBe(languageCodeSchema);
      expect(schemaIndex.LANGUAGE_REQUIREMENTS_PROPERTY_ID).toBe(
        "https://matchwire.dev/schema/property/languageRequirements",
      );
    });

    it("accepts multiple languages and preserves the authored order", () => {
      for (const languageRequirements of [
        [
          { language: "ja", level: "business" },
          { language: "en", level: "conversational" },
        ],
        [
          { language: "en", level: "none" },
          { language: "ja", level: "fluent", detail: "Customer negotiations required" },
          { language: "de", level: "basic" },
        ],
      ]) {
        const parsed = jobPostingSchema.parse({ ...posting, languageRequirements });
        expect(parsed.languageRequirements).toEqual(languageRequirements);
      }
    });

    it('rejects level tokens outside the ladder (e.g. "Business Level", "N1", "native")', () => {
      for (const bad of ["Business Level", "N1", "native", "BUSINESS", ""]) {
        expect(withRequirements([{ language: "ja", level: bad }]).success, bad).toBe(false);
      }
    });

    it("rejects invalid language codes", () => {
      for (const bad of ["JA", "jpn", "japanese", "j", ""]) {
        expect(withRequirements([{ language: bad, level: "business" }]).success, bad).toBe(false);
      }
    });

    it("rejects a missing language or level, and unknown keys (strict object)", () => {
      expect(withRequirements([{ level: "business" }]).success).toBe(false);
      expect(withRequirements([{ language: "ja" }]).success).toBe(false);
      expect(withRequirements([{ language: "ja", level: "business", unknownKey: 1 }]).success).toBe(
        false,
      );
    });

    it("rejects empty / whitespace-padded detail", () => {
      for (const bad of ["", " ", " N1 equivalent "]) {
        expect(
          withRequirements([{ language: "ja", level: "business", detail: bad }]).success,
          JSON.stringify(bad),
        ).toBe(false);
      }
    });

    it("rejects an empty array and duplicate language codes", () => {
      expect(withRequirements([]).success).toBe(false);
      expect(
        withRequirements([
          { language: "ja", level: "business" },
          { language: "ja", level: "fluent" },
        ]).success,
      ).toBe(false);
    });
  });

  describe("additive v1.4.0 growth: visaSponsorship + relocationSupport", () => {
    // The two fields share a shape but are independent — same matrix each.
    for (const field of ["visaSponsorship", "relocationSupport"] as const) {
      describe(field, () => {
        const withGroup = (group: unknown) =>
          jobPostingSchema.safeParse({ ...posting, [field]: group });

        it("accepts { available: true } and { available: false } (disclosed-no parses)", () => {
          for (const available of [true, false]) {
            const grown = { ...posting, [field]: { available } };
            expect(jobPostingSchema.parse(grown)).toEqual(grown);
          }
        });

        it("accepts an optional detail string and preserves it", () => {
          const grown = {
            ...posting,
            [field]: { available: true, detail: "Conditions negotiable" },
          };
          expect(jobPostingSchema.parse(grown)).toEqual(grown);
        });

        it("rejects unknown keys (strict object)", () => {
          expect(withGroup({ available: true, unknownKey: 1 }).success).toBe(false);
        });

        it("rejects a missing available flag", () => {
          expect(withGroup({}).success).toBe(false);
          expect(withGroup({ detail: "Details only" }).success).toBe(false);
        });

        it('rejects a non-boolean available (e.g. "yes")', () => {
          for (const bad of ["yes", "true", 1, null]) {
            expect(withGroup({ available: bad }).success, String(bad)).toBe(false);
          }
        });

        it("rejects empty / whitespace-padded detail", () => {
          for (const bad of ["", " ", " Support available "]) {
            expect(withGroup({ available: true, detail: bad }).success, JSON.stringify(bad)).toBe(
              false,
            );
          }
        });
      });
    }

    it("the two fields are orthogonal: only one, the other, or both all parse", () => {
      const visaSponsorship = { available: true, detail: "Work visa support" };
      const relocationSupport = { available: false };
      for (const grown of [
        { ...posting, visaSponsorship },
        { ...posting, relocationSupport },
        { ...posting, visaSponsorship, relocationSupport },
      ]) {
        expect(jobPostingSchema.parse(grown)).toEqual(grown);
      }
    });
  });

  describe("additive v1.3.0 growth: remote + applicantLocation", () => {
    it('remote accepts "none", "hybrid", and "full" and preserves the value', () => {
      for (const remote of ["none", "hybrid", "full"]) {
        const parsed = jobPostingSchema.parse({ ...posting, remote });
        expect(parsed.remote).toBe(remote);
      }
    });

    it('rejects remote outside the enum (e.g. "partial", "FULL")', () => {
      for (const bad of ["partial", "FULL", "remote", ""]) {
        expect(jobPostingSchema.safeParse({ ...posting, remote: bad }).success, bad).toBe(false);
      }
    });

    it('applicantLocation accepts { type: "anywhere" } and rejects unknown keys on it', () => {
      const anywhere = { ...posting, applicantLocation: { type: "anywhere" } };
      expect(jobPostingSchema.parse(anywhere)).toEqual(anywhere);
      expect(
        jobPostingSchema.safeParse({
          ...posting,
          applicantLocation: { type: "anywhere", unknownKey: 1 },
        }).success,
      ).toBe(false);
    });

    it("applicantLocation accepts country lists and preserves their order", () => {
      for (const countries of [["JP"], ["JP", "US"], ["US", "JP"]]) {
        const parsed = jobPostingSchema.parse({
          ...posting,
          applicantLocation: { type: "countries", countries },
        });
        expect(parsed.applicantLocation).toEqual({ type: "countries", countries });
      }
    });

    it("rejects an empty countries list, duplicates, and invalid codes", () => {
      const withCountries = (countries: unknown) =>
        jobPostingSchema.safeParse({
          ...posting,
          applicantLocation: { type: "countries", countries },
        });
      expect(withCountries([]).success).toBe(false);
      expect(withCountries(["JP", "JP"]).success).toBe(false);
      for (const bad of ["jp", "JPN", "Japan", "JP-13"]) {
        expect(withCountries([bad]).success, bad).toBe(false);
      }
      expect(
        jobPostingSchema.safeParse({ ...posting, applicantLocation: { type: "countries" } })
          .success,
      ).toBe(false);
    });

    it("rejects an unknown applicantLocation discriminator", () => {
      expect(
        jobPostingSchema.safeParse({ ...posting, applicantLocation: { type: "regions" } }).success,
      ).toBe(false);
    });
  });

  describe("additive v1.2.0 growth: salary unit enum", () => {
    it('baseSalary accepts unit "HOUR" and preserves it', () => {
      const parsed = jobPostingSchema.parse({
        ...posting,
        baseSalary: { currency: "JPY", min: 1_500, max: 2_500, unit: "HOUR" },
      });
      expect(parsed.baseSalary?.unit).toBe("HOUR");
    });

    it('rejects a unit outside the enum (e.g. "DAY")', () => {
      expect(
        jobPostingSchema.safeParse({ ...posting, baseSalary: { min: 100, unit: "DAY" } }).success,
      ).toBe(false);
    });
  });

  describe("additive v1.1.0 growth: laborConditions", () => {
    const withConditions = (laborConditions: unknown) =>
      jobPostingSchema.safeParse({ ...posting, laborConditions });

    it("parses a posting with every laborConditions field", () => {
      const full = { ...posting, laborConditions: fullLaborConditions };
      expect(jobPostingSchema.parse(full)).toEqual(full);
    });

    it("is strict at every new nesting level (unknown keys rejected)", () => {
      expect(withConditions({ ...fullLaborConditions, unknownKey: 1 }).success).toBe(false);
      for (const [key, extended] of Object.entries({
        contractPeriod: { type: "indefinite", unknownKey: 1 },
        probation: { exists: false, unknownKey: 1 },
        workingHours: { start: "09:00", end: "18:00", overtime: false, unknownKey: 1 },
        smokingPolicy: { measures: "other", unknownKey: 1 },
      })) {
        expect(withConditions({ [key]: extended }).success, key).toBe(false);
      }
    });

    it("rejects bad HH:MM working hours", () => {
      const hours = { start: "09:00", end: "18:00", overtime: false };
      for (const bad of ["9:00", "24:00", "09:60", "0900", "09:00:00", ""]) {
        expect(withConditions({ workingHours: { ...hours, start: bad } }).success, bad).toBe(false);
        expect(withConditions({ workingHours: { ...hours, end: bad } }).success, bad).toBe(false);
      }
      expect(withConditions({ workingHours: { ...hours, start: "23:59" } }).success).toBe(true);
    });

    it("rejects negative or fractional breakMinutes", () => {
      const hours = { start: "09:00", end: "18:00", overtime: false };
      expect(withConditions({ workingHours: { ...hours, breakMinutes: -1 } }).success).toBe(false);
      expect(withConditions({ workingHours: { ...hours, breakMinutes: 45.5 } }).success).toBe(
        false,
      );
      expect(withConditions({ workingHours: { ...hours, breakMinutes: 0 } }).success).toBe(true);
    });

    it("rejects empty / untrimmed strings in the trimmed free-text fields", () => {
      for (const field of ["placeOfWork", "placeOfWorkChangeScope", "workScopeChange"]) {
        expect(withConditions({ [field]: "" }).success, field).toBe(false);
        expect(withConditions({ [field]: " Tokyo " }).success, field).toBe(false);
      }
      expect(
        withConditions({ contractPeriod: { type: "fixed_term", renewalCriteria: "" } }).success,
      ).toBe(false);
      expect(withConditions({ probation: { exists: true, detail: " " } }).success).toBe(false);
    });

    it("rejects unknown enum values", () => {
      expect(withConditions({ contractPeriod: { type: "permanent" } }).success).toBe(false);
      expect(withConditions({ socialInsurance: ["national_pension"] }).success).toBe(false);
      expect(withConditions({ smokingPolicy: { measures: "outdoor_only" } }).success).toBe(false);
    });

    it("rejects malformed contractPeriod endDate", () => {
      expect(
        withConditions({ contractPeriod: { type: "fixed_term", endDate: "2027/03/31" } }).success,
      ).toBe(false);
      expect(
        withConditions({ contractPeriod: { type: "fixed_term", endDate: "2027-03" } }).success,
      ).toBe(true);
    });

    it("distinguishes an empty socialInsurance array (none apply) from the field being absent", () => {
      const parsed = jobPostingSchema.parse({
        ...posting,
        laborConditions: { socialInsurance: [] },
      });
      expect(parsed.laborConditions?.socialInsurance).toEqual([]);
      const absent = jobPostingSchema.parse({ ...posting, laborConditions: {} });
      expect(absent.laborConditions?.socialInsurance).toBeUndefined();
    });
  });
});

describe("requiredSkillNames predicate helper", () => {
  it('extracts only necessity === "required" names, preserving skillRequirements order', () => {
    const parsed = jobPostingSchema.parse({
      ...posting,
      skillRequirements: [
        { name: "TypeScript", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
        { name: "Terraform", necessity: "preferred" },
        { name: "PostgreSQL", necessity: "required" },
      ],
    });
    expect(requiredSkillNames(parsed)).toEqual(["TypeScript", "PostgreSQL"]);
  });

  it("preferred entries never leak into the predicate list", () => {
    const parsed = jobPostingSchema.parse({
      ...posting,
      skillRequirements: [
        { name: "Kubernetes", necessity: "preferred" },
        { name: "Go", necessity: "preferred", detail: "Preferred" },
      ],
    });
    expect(requiredSkillNames(parsed)).toEqual([]);
  });

  it("NO flat fallback: skillRequirements absent → [] even when flat skills exist (a mixed list must not over-constrain)", () => {
    // `posting` carries skills: ["TypeScript", "PostgreSQL"] and no skillRequirements.
    const parsed = jobPostingSchema.parse(posting);
    expect(parsed.skills).toEqual(["TypeScript", "PostgreSQL"]);
    expect(requiredSkillNames(parsed)).toEqual([]);
  });
});

describe("requiredSkillDemands predicate helper with proficiency thresholds", () => {
  it("required entries only, in order: a minProficiency floor maps to { name, minLevel }, floorless entries stay bare names", () => {
    const parsed = jobPostingSchema.parse({
      ...posting,
      skillRequirements: [
        { name: "TypeScript", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
        { name: "Terraform", necessity: "preferred", minProficiency: { scale: "mw7", level: 6 } },
        { name: "PostgreSQL", necessity: "required" },
      ],
    });
    expect(requiredSkillDemands(parsed)).toEqual([
      { name: "TypeScript", minLevel: 4 },
      "PostgreSQL",
    ]);
  });

  it("preferred floors never leak, and there is NO flat fallback (the requiredSkillNames non-negotiables)", () => {
    const preferredOnly = jobPostingSchema.parse({
      ...posting,
      skillRequirements: [
        { name: "Kubernetes", necessity: "preferred", minProficiency: { scale: "mw7", level: 5 } },
      ],
    });
    expect(requiredSkillDemands(preferredOnly)).toEqual([]);
    // `posting` carries flat skills and no skillRequirements.
    expect(requiredSkillDemands(jobPostingSchema.parse(posting))).toEqual([]);
  });
});

describe("jobPostingWriteSchema (string-limit table, ADR-0153)", () => {
  /** Every ruled path populated with a valid value — the write-boundary fixture. */
  const limitFixture: JobPosting = {
    ...posting,
    occupations: [
      { id: "c40a2919-48a9-40ea-b506-1f34f693496d", name: "Site Reliability Engineer (SRE)" },
      { id: "00000000-0000-4000-8000-000000000002", name: "IT Generalist" },
    ],
    visaSponsorship: { available: true, detail: "Support for a new work visa" },
    relocationSupport: { available: true, detail: "Relocation subsidy" },
    sideJobAcceptance: { available: true, detail: "Accept up to ten hours per week" },
    hiringOrganization: {
      ...posting.hiringOrganization,
      address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    },
    contact: { phone: "03-1234-5678", email: "hr@example.com", note: "Direct recruiting contact" },
    languageRequirements: [{ language: "ja", level: "business", detail: "Equivalent to JLPT N1" }],
    experienceRequirement: { minYears: 3, detail: "Professional web application development" },
    educationRequirement: { minLevel: "bachelor", detail: "Computer science major preferred" },
    certificationRequirements: [
      {
        name: "IT Fundamentals",
        issuer: "IPA",
        url: "https://www.ipa.go.jp/",
        detail: "Equivalent qualification accepted",
      },
    ],
    skillRequirements: [
      { name: "TypeScript", necessity: "required", detail: "Production operations experience" },
    ],
    materialRequirements: [
      { kind: "other", detail: "Reference letter", stage: "match", necessity: "required" },
    ],
    laborConditions: fullLaborConditions,
  };

  it.each(JOB_POSTING_STRING_LIMITS.map((rule) => [rule.path.join("."), rule] as const))(
    "%s: rejects ceiling+1 at that path and accepts exactly the ceiling",
    (_label, rule) => {
      const over = withBoundaryStringAt(
        limitFixture,
        rule.path,
        boundaryStringOfLength(rule.path, rule.max + 1),
      );
      const rejected = jobPostingWriteSchema.safeParse(over.document);
      expect(rejected.success).toBe(false);
      if (!rejected.success) {
        expect(rejected.error.issues).toHaveLength(1);
        expect(rejected.error.issues[0]?.path).toEqual(over.path);
      }

      const atCeiling = withBoundaryStringAt(
        limitFixture,
        rule.path,
        boundaryStringOfLength(rule.path, rule.max),
      );
      expect(jobPostingWriteSchema.safeParse(atCeiling.document).success).toBe(true);
    },
  );

  it("read contract stays untightened for every ruled path (stored over-ceiling postings parse)", () => {
    let legacy = limitFixture;
    for (const rule of JOB_POSTING_STRING_LIMITS) {
      legacy = withBoundaryStringAt(
        legacy,
        rule.path,
        boundaryStringOfLength(rule.path, rule.max + 1),
      ).document;
    }
    expect(jobPostingSchema.parse(legacy)).toEqual(legacy);
    expect(jobPostingWriteSchema.safeParse(legacy).success).toBe(false);
  });
});

describe("jobPostingWriteSchema (skillRequirements fold uniqueness)", () => {
  const withRequirements = (names: readonly string[]): JobPosting => ({
    ...posting,
    skillRequirements: names.map((name) => ({ name, necessity: "required" as const })) as [
      SkillRequirement,
      ...SkillRequirement[],
    ],
  });

  it("rejects fold-duplicate names with the stable issue on the SECOND entry's name", () => {
    for (const names of [
      ["TypeScript", "typescript"],
      ["タイプスクリプト", "たいぷすくりぷと"],
    ]) {
      const result = jobPostingWriteSchema.safeParse(withRequirements(names as string[]));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]?.path).toEqual(["skillRequirements", 1, "name"]);
        expect(result.error.issues[0]?.message).toBe(SKILL_FOLD_DUPLICATE_MESSAGE);
      }
    }
  });

  it("accepts fold-distinct requirements verbatim", () => {
    const distinct = withRequirements(["TypeScript", "Type Systems", "Go"]);
    const result = jobPostingWriteSchema.safeParse(distinct);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(distinct);
  });

  it("read contract keeps its frozen verbatim refine: a stored verbatim-distinct fold duplicate still parses", () => {
    const stored = withRequirements(["TypeScript", "typescript"]);
    expect(jobPostingSchema.parse(stored)).toEqual(stored);
    // Verbatim duplicates stay rejected by the READ refine (unchanged).
    expect(jobPostingSchema.safeParse(withRequirements(["Go", "Go"])).success).toBe(false);
  });
});

describe("jobPostingWriteSchema (certificationRequirements fold uniqueness)", () => {
  const withCertifications = (names: readonly string[]): JobPosting => ({
    ...posting,
    certificationRequirements: names.map((name) => ({ name })) as [
      CertificationRequirement,
      ...CertificationRequirement[],
    ],
  });

  it("rejects fold-duplicate names with the stable issue and param on the SECOND entry's name", () => {
    for (const names of [
      ["AWS SAA", "aws saa"],
      ["ボイラー技士", "ぼいらー技士"],
    ]) {
      const result = jobPostingWriteSchema.safeParse(withCertifications(names as string[]));
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["certificationRequirements", 1, "name"]);
      expect(result.error.issues[0]?.message).toBe(CERTIFICATE_FOLD_DUPLICATE_MESSAGE);
      expect((result.error.issues[0] as { params?: Record<string, unknown> }).params).toEqual({
        certificateFoldDuplicate: true,
      });
    }
  });

  it("accepts fold-distinct requirements verbatim", () => {
    const distinct = withCertifications(["Applied IT", "IT Fundamentals", "PMP"]);
    const result = jobPostingWriteSchema.safeParse(distinct);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(distinct);
  });

  it("read contract keeps its frozen verbatim refine: a stored verbatim-distinct fold duplicate still parses", () => {
    const stored = withCertifications(["AWS SAA", "aws saa"]);
    expect(jobPostingSchema.parse(stored)).toEqual(stored);
    // Verbatim duplicates stay rejected by the READ refine (unchanged).
    expect(jobPostingSchema.safeParse(withCertifications(["PMP", "PMP"])).success).toBe(false);
  });
});

describe("formatJobContactText (ADR-0217)", () => {
  it("fixes the four plain-text forms: phone only, email only, both, both with a note", () => {
    expect(formatJobContactText({ phone: "03-1234-5678" })).toBe("03-1234-5678");
    expect(formatJobContactText({ email: "hr@example.com" })).toBe("hr@example.com");
    expect(formatJobContactText({ phone: "03-1234-5678", email: "hr@example.com" })).toBe(
      "03-1234-5678 / hr@example.com",
    );
    expect(
      formatJobContactText({
        phone: "03-1234-5678",
        email: "hr@example.com",
        note: "Direct recruiting contact",
      }),
    ).toBe("03-1234-5678 / hr@example.com (Direct recruiting contact)");
  });
});
