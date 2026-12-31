import {
  assessCandidateAgainstPosting,
  type CandidateProfile,
  candidateSearchFacetsForPosting,
  type JobPosting,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CandidateProfileListFilter, listCandidateProfilesPage } from "./candidate-profile";
import { persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { posting, profile, sqlAdmitsByTable } from "./testing/posting-candidate-alignment-table";

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

const ENGINEER_ID = "00000000-0000-4000-8000-0000000e0002";
const DESIGNER_ID = "00000000-0000-4000-8000-0000000d0002";
/** A number no posting carries — an occupation, but not one of the fixture's. */
const UNLISTED_ID = "00000000-0000-4000-8000-0000000f0002";

/** The candidate fixture corpus — every axis polarity represented. */
const CANDIDATES: CandidateProfile[] = [
  profile("Role match in Tokyo at JPY 8M and 1-2 days weekly", {
    desiredOccupations: [{ id: ENGINEER_ID, name: "Engineer" }],
    desiredLocations: ["JP-13"],
    desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
    desiredOfficeFrequency: { min: "office_1_2_days", max: "office_1_2_days" },
  }),
  profile("Different role, country-level JP", {
    desiredOccupations: [{ id: DESIGNER_ID, name: "Designer" }],
    desiredLocations: ["JP"],
  }),
  profile("Unknown occupation ID only, US preference and USD only", {
    desiredOccupations: [{ id: UNLISTED_ID, name: "Engineer" }],
    desiredLocations: ["US"],
    desiredSalaries: [{ currency: "USD", min: 120_000, unit: "YEAR" }],
  }),
  // The candidate-side mixed row: an unlisted number beside a
  // listed one — the posting side's mixed fixture, mirrored to the person.
  profile("Mixed unknown and known occupations match through the known ID", {
    desiredOccupations: [
      { id: UNLISTED_ID, name: "Generalist" },
      { id: ENGINEER_ID, name: "Engineer" },
    ],
  }),
  profile("Bare profile without preferences"),
  profile("Annual salary preference and remote only", {
    desiredSalaries: [{ currency: "JPY", min: 10_800_000, unit: "YEAR" }],
    desiredOfficeFrequency: { min: "remote_only", max: "remote_only" },
  }),
  profile("High pay requirement and daily attendance allowed", {
    desiredLocations: ["JP-13", "JP-27"],
    desiredSalaries: [{ currency: "JPY", min: 15_000_000, unit: "YEAR" }],
    desiredOfficeFrequency: { min: "office_3_4_days", max: "office_daily" },
  }),
  profile("Full-time preference only", {
    desiredEmploymentTypes: ["FULL_TIME"],
  }),
  profile("Contract preference only (outside the lenient axis)", {
    desiredEmploymentTypes: ["CONTRACTOR"],
  }),
  // Select every employment type because an empty list is invalid.
  profile("No restriction on employment (all forms selected)", {
    desiredEmploymentTypes: ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"],
  }),
];

/** The fixture postings — each exercises a mapped axis ruling. */
const POSTINGS: { label: string; posting: JobPosting }[] = [
  {
    label: "Four axes: occupation ID, JP-13, JPY 6-9M and implied hybrid",
    posting: posting({
      occupations: [
        { id: ENGINEER_ID, name: "Engineer" },
        { id: UNLISTED_ID, name: "Generalist" },
      ],
      jobLocation: "JP-13",
      remote: "hybrid",
      baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 9_000_000 },
    }),
  },
  {
    label: "Monthly pay times twelve with an actual officeFrequency range",
    posting: posting({
      jobLocation: "JP-27",
      officeFrequency: { min: "office_3_4_days", max: "office_daily" },
      baseSalary: { currency: "JPY", unit: "MONTH", min: 500_000, max: 700_000 },
    }),
  },
  {
    label:
      "Fully remote anywhere removes location limits and hourly pay leaves annual salary absent",
    posting: posting({
      jobLocation: "JP-13",
      remote: "full",
      applicantLocation: { type: "anywhere" },
      baseSalary: { currency: "JPY", unit: "HOUR", min: 3_000 },
    }),
  },
  {
    label: "Unrestricted posting matches everyone",
    posting: posting(),
  },
  {
    label: "USD pay implies no remote work",
    posting: posting({
      remote: "none",
      baseSalary: { currency: "USD", unit: "YEAR", min: 100_000, max: 150_000 },
    }),
  },
  {
    label: "multiple sites (JP-13 and JP-27)",
    posting: posting({ jobLocations: ["JP-13", "JP-27"] }),
  },
  {
    label: "Nationwide list covering all Japan",
    posting: posting({ jobLocations: ["JP"] }),
  },
  {
    label: "Employment only (FULL_TIME) tests the lenient axis alone",
    posting: posting({ employmentType: "FULL_TIME" }),
  },
];

describe("posting-to-facet SQL results equal the TypeScript matrix per axis, polarity and declaration", () => {
  it("every fixture posting admits the same candidate rows on both sides", async () => {
    const ids = new Map<string, CandidateProfile>();
    for (const candidate of CANDIDATES) {
      const row = first(
        await t.db
          .insert(persons)
          .values({ name: candidate.basics.name ?? "", resume: candidate })
          .returning(),
      );
      ids.set(row.id, candidate);
    }

    for (const { label, posting: job } of POSTINGS) {
      const facets = candidateSearchFacetsForPosting(job);
      // Facet keys map onto the filter VERBATIM (the discovery translation).
      const filter: CandidateProfileListFilter = {
        ...(facets.occupations !== undefined && { occupations: facets.occupations }),
        ...(facets.desiredLocation !== undefined && { desiredLocation: facets.desiredLocation }),
        ...(facets.officeFrequency !== undefined && { officeFrequency: facets.officeFrequency }),
        ...(facets.desiredSalaries !== undefined && { desiredSalaries: facets.desiredSalaries }),
        ...(facets.employmentTypes !== undefined && { employmentTypes: facets.employmentTypes }),
      };
      const page = await listCandidateProfilesPage(t.db, { limit: 100, filter });
      const sqlAdmitted = page.entries.map((entry) => entry.personId).sort();

      const tsAdmitted = [...ids.entries()]
        .filter(([, candidate]) => sqlAdmitsByTable(assessCandidateAgainstPosting(candidate, job)))
        .map(([personId]) => personId)
        .sort();

      expect(sqlAdmitted, label).toEqual(tsAdmitted);
    }
  });
});
