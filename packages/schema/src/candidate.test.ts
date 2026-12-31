import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  CANDIDATE_PROFILE_STRING_LIMITS,
  candidateBasicsSchema,
  type CandidateProfile,
  candidateProfileSchema,
  candidateProfileWriteSchema,
  employmentTypeSchema,
  PERIOD_COMPLETION_MESSAGE,
  remoteWorkSchema,
  skillProficiencySchema,
  workEntrySchema,
} from "./candidate";
import { countryCodeSchema, regionCodeSchema } from "./location";
import {
  CERTIFICATE_FOLD_DUPLICATE_MESSAGE,
  SKILL_FOLD_DUPLICATE_MESSAGE,
} from "./candidate-facets";
import { availabilitySignalKindSchema, MOBILITY_LEVELS } from "./capture";
import * as schemaIndex from "./index";
import { jobPostingSchema } from "./job";
import {
  DESIRED_OCCUPATIONS_CEILING,
  type DesiredOccupation,
  occupationsAreUnique,
} from "./occupation";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";
import {
  boundaryStringOfLength,
  catchallType,
  collectObjectDefs,
  withBoundaryStringAt,
} from "./test-helpers";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/** Occupation numbers for the fixtures — RFC 4122 v4-shaped, never real rows. */
const SRE_ID = "c40a2919-48a9-40ea-b506-1f34f693496d";
const IT_GENERALIST_ID = "00000000-0000-4000-8000-000000000002";

/** A canonical fixture that fills every section. */
export const completeProfile: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: {
    name: "Hana Smith",
    label: "Backend Engineer",
    summary: "10 years building payment systems.",
    url: "https://hanako.example.com",
    profiles: [
      { network: "GitHub", username: "hanako", url: "https://github.com/hanako" },
      { network: "LinkedIn" },
    ],
    location: { countryCode: "JP", region: "JP-13" },
  },
  work: [
    {
      name: "ACME Ltd.",
      position: "Senior Engineer",
      department: "Payments Platform Team",
      team: "Billing Infrastructure Team",
      startDate: "2019-04",
      endDate: "2024-03-31",
      summary: "Led the billing platform team.",
      highlights: ["Cut settlement latency by 40%"],
      employmentType: "FULL_TIME",
      workplaceType: "hybrid",
      location: "JP-13",
      sideJob: false,
      url: "https://acme.example.com",
      provenance: "provided",
    },
  ],
  education: [
    {
      institution: "University of Tokyo",
      area: "Computer Science",
      studyType: "Bachelor",
      startDate: "2011-04",
      endDate: "2015-03",
      score: "3.7/4.0",
      courses: ["Distributed Systems"],
      url: "https://www.u-tokyo.ac.jp/",
      provenance: "provided",
    },
  ],
  certificates: [
    {
      name: "Applied IT",
      date: "2016-10",
      expiresAt: "2026-10",
      issuer: "IPA",
      credentialId: "AP-2016-10-12345",
      url: "https://www.ipa.go.jp/",
      provenance: "provided",
    },
  ],
  awards: [
    {
      title: "President Award",
      date: "2022",
      awarder: "ACME Ltd.",
      summary: "Billing platform rebuild.",
      provenance: "inferred",
    },
  ],
  publications: [
    {
      name: "Scaling payment infrastructure",
      publisher: "Technical Publishing",
      releaseDate: "2023-06",
      url: "https://gihyo.example.com/scaling-payments",
      summary: "Case study of the billing platform rebuild.",
      provenance: "provided",
    },
  ],
  projects: [
    {
      name: "matchwire",
      description: "AI-to-AI job matching platform.",
      highlights: ["Designed the canonical profile contract"],
      keywords: ["TypeScript", "Zod"],
      startDate: "2024-01",
      endDate: "2025-12",
      url: "https://github.com/example/matchwire",
      roles: ["Maintainer"],
      entity: "ACME Ltd.",
      type: "application",
      provenance: "provided",
    },
  ],
  volunteer: [
    {
      organization: "Code for Japan",
      position: "Organizer",
      url: "https://www.code4japan.org/",
      startDate: "2021-04",
      endDate: "2023-03",
      summary: "Ran civic-tech hackathons.",
      highlights: ["Hosted 10 events"],
      provenance: "provided",
    },
  ],
  interests: [
    {
      name: "Distributed systems",
      keywords: ["Raft", "CRDT"],
      provenance: "provided",
    },
  ],
  skills: [
    {
      name: "TypeScript",
      proficiency: { scale: "mw7", level: 5 },
      keywords: ["Node.js"],
      provenance: "provided",
    },
  ],
  languages: [
    { language: "ja", fluency: "fluent", provenance: "provided" },
    { language: "en", fluency: "business", provenance: "observed" },
  ],
  currentSalary: { currency: "JPY", amount: 9_000_000, provenance: "provided" },
  mobility: "open_to_move",
  sideJobDesire: "open",
  openToWork: true,
  availability: { earliestStartDate: "2026-10-01", weeklyHours: 40 },
  desiredLocations: ["JP-13", "JP-27"],
  desiredOccupations: [
    { id: SRE_ID, name: "Site Reliability Engineer (SRE)" },
    { id: IT_GENERALIST_ID, name: "IT Generalist" },
  ],
  desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" },
  desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"],
  desiredSalaries: [
    { currency: "JPY", min: 5_000_000, unit: "YEAR" },
    { currency: "USD", min: 90_000, max: 140_000, unit: "YEAR" },
  ],
};

describe("candidateProfileSchema strictness", () => {
  it("parses a complete canonical fixture", () => {
    expect(candidateProfileSchema.parse(completeProfile)).toEqual(completeProfile);
  });

  it("is strict at every nesting level (no passthrough/looseObject anywhere)", () => {
    const objects = collectObjectDefs(candidateProfileSchema);
    expect(objects.length).toBeGreaterThanOrEqual(8);
    for (const def of objects) {
      expect(catchallType(def)).toBe("never");
    }
  });

  it.each([
    ["top level", { ...completeProfile, unknownKey: 1 }],
    ["basics", { ...completeProfile, basics: { ...completeProfile.basics, unknownKey: 1 } }],
    ["work entry", { ...completeProfile, work: [{ ...completeProfile.work?.[0], unknownKey: 1 }] }],
    [
      "skill proficiency",
      {
        ...completeProfile,
        skills: [
          {
            name: "TS",
            provenance: "provided",
            proficiency: { scale: "mw7", level: 3, unknownKey: 1 },
          },
        ],
      },
    ],
    [
      "desiredSalaries row",
      {
        ...completeProfile,
        desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR", unknownKey: 1 }],
      },
    ],
    [
      "language entry",
      {
        ...completeProfile,
        languages: [{ language: "ja", provenance: "provided", unknownKey: 1 }],
      },
    ],
    [
      "education entry",
      {
        ...completeProfile,
        education: [{ ...completeProfile.education?.[0], unknownKey: 1 }],
      },
    ],
    [
      "certificate entry",
      {
        ...completeProfile,
        certificates: [{ ...completeProfile.certificates?.[0], unknownKey: 1 }],
      },
    ],
    [
      "award entry",
      { ...completeProfile, awards: [{ ...completeProfile.awards?.[0], unknownKey: 1 }] },
    ],
    [
      "publication entry",
      {
        ...completeProfile,
        publications: [{ ...completeProfile.publications?.[0], unknownKey: 1 }],
      },
    ],
    [
      "project entry",
      { ...completeProfile, projects: [{ ...completeProfile.projects?.[0], unknownKey: 1 }] },
    ],
    [
      "volunteer entry",
      { ...completeProfile, volunteer: [{ ...completeProfile.volunteer?.[0], unknownKey: 1 }] },
    ],
    [
      "interest entry",
      { ...completeProfile, interests: [{ ...completeProfile.interests?.[0], unknownKey: 1 }] },
    ],
    [
      "basics profile link",
      {
        ...completeProfile,
        basics: { ...completeProfile.basics, profiles: [{ network: "GitHub", unknownKey: 1 }] },
      },
    ],
    [
      "basics location",
      {
        ...completeProfile,
        basics: {
          ...completeProfile.basics,
          location: { countryCode: "JP", region: "JP-13", unknownKey: 1 },
        },
      },
    ],
  ])("rejects an unknown key in %s", (_where, doc) => {
    expect(candidateProfileSchema.safeParse(doc).success).toBe(false);
  });
});

describe("additive v1.1.0 growth", () => {
  it("a current-major document stating one minimal entry per section parses verbatim; every absent section stays absent", () => {
    // The fixture is typed, so an optional field turning required reddens the
    // typecheck here before the parse runs.
    const sparse: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith", label: "Backend Engineer" },
      work: [{ name: "ACME Ltd.", position: "Senior Engineer", provenance: "provided" }],
      education: [{ institution: "University of Tokyo", provenance: "provided" }],
      skills: [{ name: "TypeScript", provenance: "provided" }],
      languages: [{ language: "ja", fluency: "native", provenance: "provided" }],
      certificates: [{ name: "Applied IT", date: "2016-10", provenance: "provided" }],
      desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
      desiredLocations: ["JP-13", "US"],
      mobility: "open_to_move",
      sideJobDesire: "open",
    };
    expect(candidateProfileSchema.parse(sparse)).toEqual(sparse);
  });

  it("requires the new sections' required fields (institution / name / title / network)", () => {
    const parses = (overrides: Partial<CandidateProfile>) =>
      candidateProfileSchema.safeParse({ ...completeProfile, ...overrides }).success;
    expect(parses({ education: [{ area: "CS" }] as never })).toBe(false);
    expect(parses({ certificates: [{ issuer: "IPA" }] as never })).toBe(false);
    expect(parses({ awards: [{ awarder: "ACME" }] as never })).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        basics: { ...completeProfile.basics, profiles: [{ username: "hanako" }] },
      }).success,
    ).toBe(false);
  });

  it("rejects malformed urls and untrimmed department/team", () => {
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        basics: { ...completeProfile.basics, url: "not a url" },
      }).success,
    ).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        certificates: [{ name: "AWS SAA", url: "not a url" }],
      }).success,
    ).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        work: [{ name: "ACME", position: "Engineer", department: " Department " }],
      }).success,
    ).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        work: [{ name: "ACME", position: "Engineer", team: "" }],
      }).success,
    ).toBe(false);
  });
});

describe("3.0.0: the retired keys are unknown keys (strict parse rejects them)", () => {
  const rejects = (overrides: Record<string, unknown>) =>
    candidateProfileSchema.safeParse({ ...completeProfile, ...overrides }).success;

  it("rejects the retired single desiredSalary range in every former unit", () => {
    for (const unit of ["YEAR", "MONTH", "HOUR", undefined]) {
      expect(
        rejects({
          desiredSalary: { currency: "JPY", min: 8_000_000, provenance: "provided", unit },
        }),
      ).toBe(false);
    }
  });

  it("rejects languages[].cefr and languages[].jlpt", () => {
    expect(rejects({ languages: [{ language: "en", cefr: "B2" }] })).toBe(false);
    expect(rejects({ languages: [{ language: "ja", jlpt: "N1" }] })).toBe(false);
    expect(rejects({ languages: [{ language: "ja", fluency: "fluent" }] })).toBe(true);
  });

  it("rejects the side-job values on mobility (they live on sideJobDesire)", () => {
    expect(rejects({ mobility: "open_to_side_job" })).toBe(false);
    expect(rejects({ mobility: "not_open_to_side_job" })).toBe(false);
    expect(rejects({ sideJobDesire: "open" })).toBe(true);
  });
});

describe("additive v1.4.0 growth: work-entry employment fields", () => {
  const baseEntry = completeProfile.work?.[0];
  const withWorkEntry = (overrides: Record<string, unknown>) =>
    candidateProfileSchema.safeParse({
      ...completeProfile,
      work: [{ ...baseEntry, ...overrides }],
    }).success;

  it.each(["VOLUNTEER", "full_time", "Full-time", ""])(
    "employmentType rejects %j (outside the shared enum)",
    (value) => {
      expect(withWorkEntry({ employmentType: value })).toBe(false);
    },
  );

  it.each(["onsite", "remote", "NONE"])(
    "workplaceType rejects %j (outside the shared enum)",
    (value) => {
      expect(withWorkEntry({ workplaceType: value })).toBe(false);
    },
  );

  it("location accepts ISO 3166-2 codes and rejects everything else (region-only; a work entry names one place)", () => {
    expect(withWorkEntry({ location: "JP-13" })).toBe(true);
    expect(withWorkEntry({ location: "US-CA" })).toBe(true);
    expect(withWorkEntry({ location: "JP" })).toBe(false);
    expect(withWorkEntry({ location: "tokyo" })).toBe(false);
    expect(withWorkEntry({ location: "Tokyo" })).toBe(false);
  });

  it("sideJob accepts true and false, rejects non-boolean spellings", () => {
    expect(withWorkEntry({ sideJob: true })).toBe(true);
    expect(withWorkEntry({ sideJob: false })).toBe(true);
    expect(withWorkEntry({ sideJob: "true" })).toBe(false);
    expect(withWorkEntry({ sideJob: 1 })).toBe(false);
  });

  it("candidate and job sides share the SAME vocabulary schema objects (locked options)", () => {
    // Locked literally — the shared 5-value / 3-value sets cannot drift.
    expect(employmentTypeSchema.options).toEqual([
      "FULL_TIME",
      "PART_TIME",
      "CONTRACTOR",
      "TEMPORARY",
      "INTERN",
    ]);
    expect(remoteWorkSchema.options).toEqual(["none", "hybrid", "full"]);
    // Same object by reference on BOTH sides — no mirror copy, no drift possible.
    const innerType = (schema: unknown) =>
      (schema as { _zod: { def: { innerType: unknown } } })._zod.def.innerType;
    expect(innerType(workEntrySchema.shape.employmentType)).toBe(employmentTypeSchema);
    expect(innerType(workEntrySchema.shape.workplaceType)).toBe(remoteWorkSchema);
    expect(innerType(jobPostingSchema.shape.employmentType)).toBe(employmentTypeSchema);
    expect(innerType(jobPostingSchema.shape.remote)).toBe(remoteWorkSchema);
  });

  it("the package index re-exports the moved vocabulary as the same objects", () => {
    expect(schemaIndex.remoteWorkSchema).toBe(remoteWorkSchema);
  });
});

describe("v1.5.0 adds current address at basics.location", () => {
  const withLocation = (location: unknown) =>
    candidateProfileSchema.safeParse({
      ...completeProfile,
      basics: { ...completeProfile.basics, location },
    }).success;

  it("accepts country-only, region-only, and a consistent pair", () => {
    expect(withLocation({ countryCode: "JP" })).toBe(true);
    expect(withLocation({ region: "JP-13" })).toBe(true);
    expect(withLocation({ countryCode: "JP", region: "JP-13" })).toBe(true);
  });

  it("rejects the empty object (a second spelling of undisclosed)", () => {
    expect(withLocation({})).toBe(false);
  });

  it("rejects a contradictory pair (region prefix must match countryCode)", () => {
    expect(withLocation({ countryCode: "US", region: "JP-13" })).toBe(false);
  });

  it("rejects unknown keys — address/city/postalCode stay unmodeled (strictObject)", () => {
    expect(withLocation({ countryCode: "JP", city: "Shinjuku" })).toBe(false);
    expect(withLocation({ countryCode: "JP", address: "1-2-3" })).toBe(false);
    expect(withLocation({ countryCode: "JP", postalCode: "160-0023" })).toBe(false);
  });

  it("countryCode rejects non-alpha-2 spellings; region rejects non-3166-2 spellings", () => {
    for (const bad of ["JPN", "jp", "JP-13"]) {
      expect(withLocation({ countryCode: bad }), bad).toBe(false);
    }
    for (const bad of ["JP", "Tokyo", "jp-13"]) {
      expect(withLocation({ region: bad }), bad).toBe(false);
    }
  });

  it("reuses the shared code schemas by reference (no mirror copy, no drift)", () => {
    const innerType = (schema: unknown) =>
      (schema as { _zod: { def: { innerType: unknown } } })._zod.def.innerType;
    const locationSchema = innerType(candidateBasicsSchema.shape.location) as {
      shape: Record<string, unknown>;
    };
    expect(innerType(locationSchema.shape.countryCode)).toBe(countryCodeSchema);
    expect(innerType(locationSchema.shape.region)).toBe(regionCodeSchema);
  });

  it("a 1.4.0-shaped profile (no basics.location) still parses; absent stays undefined", () => {
    const v140: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
    };
    const parsed = candidateProfileSchema.parse(v140);
    expect(parsed).toEqual(v140);
    expect(parsed.basics.location).toBeUndefined();
  });
});

describe("v2.1.0 relaxation: basics.name optional", () => {
  it('CANDIDATE_PROFILE_VERSION is "4.0.0" (the occupation reference moved the major past 3)', () => {
    expect(CANDIDATE_PROFILE_VERSION).toBe("4.0.0");
  });

  it("parses an empty basics object — an absent name is the canonical not-entered", () => {
    expect(candidateBasicsSchema.safeParse({}).success).toBe(true);
  });

  it.each([[""], ["  "]])(
    "rejects a present-but-blank name (%j) — one spelling per state",
    (name) => {
      expect(candidateBasicsSchema.safeParse({ name }).success).toBe(false);
    },
  );

  it("accepts a trimmed non-empty name", () => {
    expect(candidateBasicsSchema.safeParse({ name: "Taro Yamada" }).success).toBe(true);
  });
});

describe("additive v1.6.0 growth: certificate expiresAt / credentialId", () => {
  const withCertificate = (overrides: Record<string, unknown>) =>
    candidateProfileSchema.safeParse({
      ...completeProfile,
      certificates: [{ ...completeProfile.certificates?.[0], ...overrides }],
    }).success;

  it.each(["2028", "2028-06", "2028-06-30"])(
    "expiresAt accepts %j (date's year/month/day precision ladder)",
    (value) => {
      expect(withCertificate({ expiresAt: value })).toBe(true);
    },
  );

  it.each(["2028/06", "Next year", "June 2028", ""])(
    "expiresAt rejects %j (not ISO 8601)",
    (value) => {
      expect(withCertificate({ expiresAt: value })).toBe(false);
    },
  );

  it("carries no date ↔ expiresAt ordering refinement (partial precision, work-entry precedent)", () => {
    expect(withCertificate({ date: "2028-06", expiresAt: "2016-10" })).toBe(true);
  });

  it("credentialId accepts a trimmed non-empty id; rejects empty/whitespace/untrimmed spellings", () => {
    expect(withCertificate({ credentialId: "AWS-ASA-12345" })).toBe(true);
    expect(withCertificate({ credentialId: "" })).toBe(false);
    expect(withCertificate({ credentialId: "   " })).toBe(false);
    expect(withCertificate({ credentialId: " AWS-ASA-12345 " })).toBe(false);
  });
});

describe("additive v1.7.0 growth: residual JSON Resume sections", () => {
  const withSection = (section: string, entry: Record<string, unknown>) =>
    candidateProfileSchema.safeParse({ ...completeProfile, [section]: [entry] }).success;

  it("requires the sections' minimum keys (name / name / organization / name)", () => {
    expect(withSection("publications", { publisher: "Technical Publishing" })).toBe(false);
    expect(withSection("projects", { description: "An app" })).toBe(false);
    expect(withSection("volunteer", { position: "Organizer" })).toBe(false);
    expect(withSection("interests", { keywords: ["Raft"] })).toBe(false);
  });

  it("rejects whitespace-only minimum keys (trimmed non-empty rule)", () => {
    expect(withSection("publications", { name: "   " })).toBe(false);
    expect(withSection("projects", { name: "" })).toBe(false);
    expect(withSection("volunteer", { organization: "  " })).toBe(false);
    expect(withSection("interests", { name: " x " })).toBe(false);
  });

  it.each(["2028", "2028-06", "2028-06-30"])(
    "date fields accept %j (year/month/day precision ladder)",
    (value) => {
      expect(withSection("publications", { name: "A paper", releaseDate: value })).toBe(true);
      expect(withSection("projects", { name: "App", startDate: value, endDate: value })).toBe(true);
      expect(withSection("volunteer", { organization: "NPO", startDate: value })).toBe(true);
    },
  );

  it.each(["2028/06", "Present", "Next year", ""])(
    "date fields reject %j (not ISO 8601)",
    (value) => {
      expect(withSection("publications", { name: "A paper", releaseDate: value })).toBe(false);
      expect(withSection("projects", { name: "App", startDate: value })).toBe(false);
      expect(withSection("volunteer", { organization: "NPO", endDate: value })).toBe(false);
    },
  );

  it("url fields reject non-URL strings (new sections + work/education)", () => {
    expect(withSection("publications", { name: "A paper", url: "not a url" })).toBe(false);
    expect(withSection("projects", { name: "App", url: "example dot com" })).toBe(false);
    expect(withSection("volunteer", { organization: "NPO", url: "npo" })).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        work: [{ name: "ACME", position: "Engineer", url: "not a url" }],
      }).success,
    ).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        education: [{ institution: "University of Tokyo", url: "not a url" }],
      }).success,
    ).toBe(false);
  });

  it('fills provenance "provided" when a new-section entry omits it', () => {
    const parsed = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Minimal" },
      publications: [{ name: "A paper" }],
      projects: [{ name: "App" }],
      volunteer: [{ organization: "NPO" }],
      interests: [{ name: "OSS" }],
    });
    expect(parsed.publications?.[0]?.provenance).toBe("provided");
    expect(parsed.projects?.[0]?.provenance).toBe("provided");
    expect(parsed.volunteer?.[0]?.provenance).toBe("provided");
    expect(parsed.interests?.[0]?.provenance).toBe("provided");
  });
});

describe("additive v1.2.0 growth", () => {
  it("rejects unknown keys inside availability (strict at every nesting level)", () => {
    expect(
      candidateProfileSchema.safeParse({
        ...completeProfile,
        availability: { earliestStartDate: "2026-10-01", unknownKey: 1 },
      }).success,
    ).toBe(false);
  });

  it("rejects invalid intent field values", () => {
    const parses = (overrides: Record<string, unknown>) =>
      candidateProfileSchema.safeParse({ ...completeProfile, ...overrides }).success;
    expect(parses({ sideJobDesire: "maybe" })).toBe(false);
    expect(parses({ openToWork: "yes" })).toBe(false);
    expect(parses({ availability: { earliestStartDate: "next quarter" } })).toBe(false);
    expect(parses({ availability: { weeklyHours: 0 } })).toBe(false);
    expect(parses({ availability: { weeklyHours: -8 } })).toBe(false);
    expect(parses({ availability: { weeklyHours: 12.5 } })).toBe(false);
  });
});

describe("JP first-class field validation", () => {
  const withLocations = (locations: string[]) =>
    candidateProfileSchema.safeParse({ ...completeProfile, desiredLocations: locations }).success;

  it("desiredLocations accepts region codes, country codes, and their mix", () => {
    // Region-only lists — the pre-1.9.0 shape — stay valid (backward compat).
    expect(withLocations(["JP-13"])).toBe(true);
    expect(withLocations(["JP-01"])).toBe(true);
    expect(withLocations(["JP"])).toBe(true);
    expect(withLocations(["US", "JP-13"])).toBe(true);
  });

  it("desiredLocations rejects [] (min(1) — empty lists are invalid) and absent stays undefined", () => {
    // Door ④'s gate: the DB choke re-parses the merged document through this
    // schema (and the write schema derived from it), so no writer can land []
    // — absent is the ONE spelling of "not yet set".
    expect(withLocations([])).toBe(false);
    expect(
      candidateProfileWriteSchema.safeParse({ ...completeProfile, desiredLocations: [] }).success,
    ).toBe(false);
    const { desiredLocations: _omitted, ...bare } = completeProfile;
    expect(candidateProfileSchema.parse(bare).desiredLocations).toBeUndefined();
  });

  it("desiredLocations rejects everything outside the two ISO code shapes", () => {
    expect(withLocations(["JPN"])).toBe(false);
    expect(withLocations(["jp"])).toBe(false);
    expect(withLocations(["JP-"])).toBe(false);
    expect(withLocations(["US-"])).toBe(false);
    expect(withLocations(["Tokyo"])).toBe(false);
    expect(withLocations(["jp-13"])).toBe(false);
  });

  it("fluency rejects out-of-ladder levels (framework grades and test ranks included)", () => {
    const parse = (fluency: string) =>
      candidateProfileSchema.safeParse({
        ...completeProfile,
        languages: [{ language: "en", fluency }],
      }).success;
    expect(parse("business")).toBe(true);
    expect(parse("B2")).toBe(false);
    expect(parse("N1")).toBe(false);
  });

  it("salaries reject negatives and min > max", () => {
    const desired = (row: Record<string, unknown>) =>
      candidateProfileSchema.safeParse({
        ...completeProfile,
        desiredSalaries: [{ currency: "JPY", ...row }],
      }).success;
    expect(desired({ min: 100, max: 200 })).toBe(true);
    expect(desired({ min: -1 })).toBe(false);
    expect(desired({ min: 200, max: 100 })).toBe(false);
    expect(
      candidateProfileSchema.safeParse({ ...completeProfile, currentSalary: { amount: -1 } })
        .success,
    ).toBe(false);
  });

  it("mobility rejects values outside the enum", () => {
    const parse = (mobility: string) =>
      candidateProfileSchema.safeParse({ ...completeProfile, mobility }).success;
    expect(parse("open_to_move")).toBe(true);
    expect(parse("very_eager")).toBe(false);
  });

  it("the profile's mobility field IS the three-level MOBILITY_LEVELS scale, a strict subset of the signal kinds", () => {
    const mobilityDef = (
      candidateProfileSchema.shape.mobility as { _zod: { def: { innerType: z.ZodEnum } } }
    )._zod.def.innerType;
    expect(mobilityDef.options).toEqual([...MOBILITY_LEVELS]);
    for (const level of MOBILITY_LEVELS)
      expect(availabilitySignalKindSchema.options).toContain(level);
  });
});

describe("countryCodeSchema", () => {
  it("accepts ISO 3166-1 alpha-2 codes", () => {
    expect(countryCodeSchema.safeParse("JP").success).toBe(true);
    expect(countryCodeSchema.safeParse("US").success).toBe(true);
  });

  it("rejects lowercase, 3-letter, subdivision codes, and names", () => {
    for (const bad of ["jp", "JPN", "JP-13", "Japan", "J", ""]) {
      expect(countryCodeSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("schemaVersion gate", () => {
  const withVersion = (schemaVersion: string) =>
    candidateProfileSchema.safeParse({ ...completeProfile, schemaVersion }).success;

  it("accepts any 4.x, rejects other majors and non-SemVer", () => {
    expect(withVersion("4.0.0")).toBe(true);
    expect(withVersion("4.2.0")).toBe(true);
    expect(withVersion("4.2.3")).toBe(true);
    expect(withVersion("1.12.0")).toBe(false);
    expect(withVersion("2.6.0")).toBe(false);
    expect(withVersion("3.0.0")).toBe(false);
    expect(withVersion("5.0.0")).toBe(false);
    expect(withVersion("0.9.0")).toBe(false);
    expect(withVersion("not-semver")).toBe(false);
  });
});

describe("skills", () => {
  it("keeps the raw verbatim name and rejects untrimmed names", () => {
    const skill = (name: string) =>
      candidateProfileSchema.safeParse({
        ...completeProfile,
        skills: [{ name }],
      }).success;
    expect(skill("C/C++, Rust and Go")).toBe(true);
    expect(skill(" leading-space")).toBe(false);
    expect(skill("")).toBe(false);
  });

  it("rejects proficiency levels 0 and 8, accepts 1-7", () => {
    const level = (n: number) =>
      skillProficiencySchema.safeParse({ scale: "mw7", level: n }).success;
    expect(level(1)).toBe(true);
    expect(level(7)).toBe(true);
    expect(level(0)).toBe(false);
    expect(level(8)).toBe(false);
    expect(skillProficiencySchema.safeParse({ scale: "sfia7", level: 3 }).success).toBe(false);
  });
});

describe("provenance defaults", () => {
  it('fills "provided" when a claim entry omits provenance', () => {
    const parsed = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Minimal" },
      skills: [{ name: "Go" }],
      currentSalary: { amount: 5_000_000 },
    });
    expect(parsed.skills?.[0]?.provenance).toBe("provided");
    expect(parsed.currentSalary?.provenance).toBe("provided");
    expect(parsed.currentSalary?.currency).toBe("JPY");
  });
});

describe("every field is described", () => {
  // A field counts as described when the schema (or any wrapper it is nested
  // in — optional/default) carries a .describe().
  const hasDescription = (schema: unknown): boolean => {
    let current = schema as
      | { description?: string; _zod?: { def?: { innerType?: unknown } } }
      | undefined;
    while (current) {
      if (current.description) return true;
      current = current._zod?.def?.innerType as typeof current;
    }
    return false;
  };

  it("carries a .describe() on every field of the profile schema", () => {
    const missing: string[] = [];
    const walk = (schema: unknown, path: string) => {
      const def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
      if (!def) return;
      if (def.type === "object") {
        for (const [key, child] of Object.entries(def.shape as Record<string, unknown>)) {
          if (!hasDescription(child)) missing.push(`${path}.${key}`);
          walk(child, `${path}.${key}`);
        }
      }
      for (const key of ["innerType", "element"]) {
        if (def[key]) walk(def[key], path);
      }
    };
    walk(candidateProfileSchema, "profile");
    expect(missing).toEqual([]);
  });
});

describe("desiredOccupations: the occupation reference { id, name? } (ADR-0237)", () => {
  const ref = (id: string, name?: string): DesiredOccupation =>
    name === undefined ? { id } : { id, name };
  /** A v4-shaped uuid from a small integer — readable fixture numbers. */
  const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const withOccupations = (desiredOccupations: unknown) =>
    candidateProfileSchema.safeParse({ ...completeProfile, desiredOccupations });
  const writeWithOccupations = (desiredOccupations: unknown) =>
    candidateProfileWriteSchema.safeParse({ ...completeProfile, desiredOccupations });

  it('accepts the EMPTY array ("not limiting by occupation")', () => {
    const parsed = candidateProfileSchema.parse({ ...completeProfile, desiredOccupations: [] });
    expect(parsed.desiredOccupations).toEqual([]);
  });

  it("the read contract accepts { id, name } and { id } alike (name is filled by the reader)", () => {
    expect(withOccupations([ref(SRE_ID, "SRE")]).success).toBe(true);
    expect(withOccupations([ref(SRE_ID)]).success).toBe(true);
    const parsed = candidateProfileSchema.parse({
      ...completeProfile,
      desiredOccupations: [ref(SRE_ID)],
    });
    expect(parsed.desiredOccupations).toEqual([{ id: SRE_ID }]);
  });

  it("accepts DESIRED_OCCUPATIONS_CEILING entries and rejects one more (engineering ceiling — never UI copy)", () => {
    expect(DESIRED_OCCUPATIONS_CEILING).toBe(20);
    const twenty = Array.from({ length: 20 }, (_, i) => ref(uuidOf(i + 1), `Role ${i}`));
    expect(withOccupations(twenty).success).toBe(true);
    expect(withOccupations([...twenty, ref(uuidOf(21), "Role20")]).success).toBe(false);
  });

  it("rejects the same number twice — identity is the id, whatever the name says", () => {
    expect(withOccupations([ref(SRE_ID, "SRE"), ref(SRE_ID, "Alternative spelling")]).success).toBe(
      false,
    );
    expect(withOccupations([ref(SRE_ID), ref(SRE_ID)]).success).toBe(false);
    // Different numbers with the same name are two occupations.
    expect(withOccupations([ref(SRE_ID, "SRE"), ref(IT_GENERALIST_ID, "SRE")]).success).toBe(true);
  });

  it("rejects the retired two-state shape: kind / uri / label / text / provenance are unknown keys", () => {
    expect(
      withOccupations([{ kind: "canonical", uri: "https://x.example/occ", label: "SRE" }]).success,
    ).toBe(false);
    expect(withOccupations([{ kind: "verbatim", text: "IT Operations" }]).success).toBe(false);
    expect(withOccupations([{ ...ref(SRE_ID, "SRE"), kind: "canonical" }]).success).toBe(false);
    expect(withOccupations([{ ...ref(SRE_ID, "SRE"), provenance: "manual" }]).success).toBe(false);
    expect(withOccupations([{ ...ref(SRE_ID, "SRE"), unknownKey: 1 }]).success).toBe(false);
  });

  it("rejects a non-uuid id and an empty / whitespace / untrimmed name", () => {
    expect(withOccupations([{ id: "not-a-uuid", name: "SRE" }]).success).toBe(false);
    expect(
      withOccupations([{ id: "http://data.europa.eu/esco/occupation/c40a2919", name: "SRE" }])
        .success,
    ).toBe(false);
    expect(withOccupations([{ id: "", name: "SRE" }]).success).toBe(false);
    expect(withOccupations([{ id: SRE_ID, name: "" }]).success).toBe(false);
    expect(withOccupations([{ id: SRE_ID, name: "   " }]).success).toBe(false);
    expect(withOccupations([{ id: SRE_ID, name: " SRE" }]).success).toBe(false);
  });

  it("the write contract takes a reference with or without name — the save choke stores the number alone", () => {
    expect(writeWithOccupations([ref(SRE_ID, "SRE")]).success).toBe(true);
    expect(writeWithOccupations([ref(SRE_ID)]).success).toBe(true);
    expect(writeWithOccupations([ref(SRE_ID, "SRE"), ref(uuidOf(2))]).success).toBe(true);
    // The write contract keeps the list rules: the ceiling, uniqueness and the empty spelling.
    expect(writeWithOccupations([]).success).toBe(true);
    expect(
      writeWithOccupations([ref(SRE_ID, "SRE"), ref(SRE_ID, "Alternative spelling")]).success,
    ).toBe(false);
    expect(
      writeWithOccupations(Array.from({ length: 21 }, (_, i) => ref(uuidOf(i + 1), `Role ${i}`)))
        .success,
    ).toBe(false);
  });

  it("the string-limit table spells ONE desiredOccupations path (name) and none of uri / label / text", () => {
    const occupationRules = CANDIDATE_PROFILE_STRING_LIMITS.filter(
      (rule) => rule.path[0] === "desiredOccupations",
    );
    expect(occupationRules.map((rule) => rule.path)).toEqual([["desiredOccupations", "*", "name"]]);
    expect(occupationRules[0]?.max).toBe(STRING_SHORT_MAX_LENGTH);
  });

  it("the package index re-exports the occupation contracts as the same objects", () => {
    expect(schemaIndex.occupationsAreUnique).toBe(occupationsAreUnique);
  });
});

describe("additive v1.10.0 growth: desiredOfficeFrequency", () => {
  const withRange = (desiredOfficeFrequency: unknown) =>
    candidateProfileSchema.safeParse({ ...completeProfile, desiredOfficeFrequency });

  it("rejects reversed ranges, unknown levels and unknown keys", () => {
    expect(withRange({ min: "office_daily", max: "remote_only" }).success).toBe(false);
    expect(withRange({ min: "remote", max: "office_daily" }).success).toBe(false);
    expect(withRange({ min: "remote_only", max: "office_daily", note: "x" }).success).toBe(false);
    expect(withRange({ min: "remote_only" }).success).toBe(false);
  });
});

describe("additive v2.4.0 growth: desiredEmploymentTypes", () => {
  const withTypes = (desiredEmploymentTypes: unknown) =>
    candidateProfileSchema.safeParse({ ...completeProfile, desiredEmploymentTypes });

  it("accepts any ordered subset of the shared vocabulary and preserves the stated order", () => {
    const parsed = candidateProfileSchema.parse({
      ...completeProfile,
      desiredEmploymentTypes: ["TEMPORARY", "FULL_TIME", "INTERN"],
    });
    expect(parsed.desiredEmploymentTypes).toEqual(["TEMPORARY", "FULL_TIME", "INTERN"]);
    expect(withTypes(["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"]).success).toBe(
      true,
    );
  });

  it("rejects [] (min(1) — empty lists are invalid) and absent stays undefined", () => {
    // Door ④'s gate: the DB choke re-parses the merged document through this
    // schema (and the write schema derived from it), so no writer can land [].
    expect(withTypes([]).success).toBe(false);
    const { desiredEmploymentTypes: _omitted, ...bare } = completeProfile;
    expect(candidateProfileSchema.parse(bare).desiredEmploymentTypes).toBeUndefined();
  });

  it("rejects duplicates, unknown values, and more than five entries", () => {
    expect(withTypes(["FULL_TIME", "FULL_TIME"]).success).toBe(false);
    expect(withTypes(["FREELANCE"]).success).toBe(false);
    expect(
      withTypes(["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN", "INTERN"]).success,
    ).toBe(false);
  });
});

describe("v2 candidate profile contract", () => {
  it("accepts an email-free profile and rejects a basics email", () => {
    const minimal = { basics: { name: "Hana Smith" } };
    expect(candidateProfileSchema.safeParse({ ...minimal, schemaVersion: "4.1.0" }).success).toBe(
      true,
    );
    for (const input of [
      { ...minimal, schemaVersion: "4.1.0", basics: { ...minimal.basics, email: "x@y.dev" } },
    ]) {
      expect(candidateProfileSchema.safeParse(input).success).toBe(false);
    }
  });

  it("keeps the v1.12 mobility reduction in v2", () => {
    expect(
      candidateProfileSchema.safeParse({ ...completeProfile, mobility: "open_to_info" }).success,
    ).toBe(false);
  });
});

describe("additive v1.11.0 growth: desiredSalaries", () => {
  const withRows = (desiredSalaries: unknown) =>
    candidateProfileSchema.safeParse({ ...completeProfile, desiredSalaries });

  it("parses and preserves per-currency rows; unit defaults to YEAR", () => {
    const parsed = candidateProfileSchema.parse(completeProfile);
    expect(parsed.desiredSalaries).toEqual([
      { currency: "JPY", min: 5_000_000, unit: "YEAR" },
      { currency: "USD", min: 90_000, max: 140_000, unit: "YEAR" },
    ]);
    const defaulted = withRows([{ currency: "JPY", min: 5_000_000 }]);
    expect(defaulted.success).toBe(true);
    if (defaulted.success) {
      expect(defaulted.data.desiredSalaries).toEqual([
        { currency: "JPY", min: 5_000_000, unit: "YEAR" },
      ]);
    }
  });

  it("preserves an explicit empty salary list as no condition", () => {
    const empty = withRows([]);
    expect(empty.success).toBe(true);
    if (empty.success) expect(empty.data.desiredSalaries).toEqual([]);
  });

  it("absent desiredSalaries rows stay undefined", () => {
    const parsed = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
    });
    expect(parsed.desiredSalaries).toBeUndefined();
  });

  it("rejects duplicate currencies (one row per currency)", () => {
    expect(
      withRows([
        { currency: "JPY", min: 5_000_000 },
        { currency: "JPY", min: 6_000_000 },
      ]).success,
    ).toBe(false);
  });

  it("rejects min > max, negatives, non-integers, missing min/currency, non-YEAR units, unknown keys", () => {
    expect(withRows([{ currency: "JPY", min: 6_000_000, max: 5_000_000 }]).success).toBe(false);
    expect(withRows([{ currency: "JPY", min: -1 }]).success).toBe(false);
    expect(withRows([{ currency: "JPY", min: 5_000_000, max: -1 }]).success).toBe(false);
    expect(withRows([{ currency: "JPY", min: 5_000_000.5 }]).success).toBe(false);
    expect(withRows([{ currency: "JPY" }]).success).toBe(false);
    expect(withRows([{ min: 5_000_000 }]).success).toBe(false);
    expect(withRows([{ currency: "jpy", min: 5_000_000 }]).success).toBe(false);
    expect(withRows([{ currency: "JPY", min: 5_000_000, unit: "MONTH" }]).success).toBe(false);
    expect(withRows([{ currency: "JPY", min: 5_000_000, note: "x" }]).success).toBe(false);
  });
});

describe("candidateProfileWriteSchema (basics.summary ceiling)", () => {
  const withSummary = (summary: string): CandidateProfile => ({
    ...completeProfile,
    basics: { ...completeProfile.basics, summary },
  });

  it("rejects a summary over the ceiling with a basics.summary issue", () => {
    const result = candidateProfileWriteSchema.safeParse(
      withSummary("a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1)),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["basics", "summary"]);
    }
  });

  it("accepts a summary exactly at the ceiling, and an absent summary", () => {
    expect(
      candidateProfileWriteSchema.safeParse(withSummary("€".repeat(BASICS_SUMMARY_MAX_LENGTH)))
        .success,
    ).toBe(true);
    const { summary: _dropped, ...basicsRest } = completeProfile.basics;
    expect(
      candidateProfileWriteSchema.safeParse({ ...completeProfile, basics: basicsRest }).success,
    ).toBe(true);
  });

  it("read contract stays untightened: a stored over-ceiling summary still parses", () => {
    const legacy = withSummary("€".repeat(BASICS_SUMMARY_MAX_LENGTH + 500));
    expect(candidateProfileSchema.parse(legacy)).toEqual(legacy);
  });
});

describe("candidateProfileWriteSchema (string-limit table, ADR-0153)", () => {
  it.each(CANDIDATE_PROFILE_STRING_LIMITS.map((rule) => [rule.path.join("."), rule] as const))(
    "%s: rejects ceiling+1 at that path and accepts exactly the ceiling",
    (_label, rule) => {
      const over = withBoundaryStringAt(
        completeProfile,
        rule.path,
        boundaryStringOfLength(rule.path, rule.max + 1),
      );
      const rejected = candidateProfileWriteSchema.safeParse(over.document);
      expect(rejected.success).toBe(false);
      if (!rejected.success) {
        expect(rejected.error.issues).toHaveLength(1);
        expect(rejected.error.issues[0]?.path).toEqual(over.path);
      }

      const atCeiling = withBoundaryStringAt(
        completeProfile,
        rule.path,
        boundaryStringOfLength(rule.path, rule.max),
      );
      expect(candidateProfileWriteSchema.safeParse(atCeiling.document).success).toBe(true);
    },
  );

  it("read contract stays untightened for every ruled path (legacy over-ceiling documents parse)", () => {
    let legacy = completeProfile;
    for (const rule of CANDIDATE_PROFILE_STRING_LIMITS) {
      legacy = withBoundaryStringAt(
        legacy,
        rule.path,
        boundaryStringOfLength(rule.path, rule.max + 1),
      ).document;
    }
    expect(candidateProfileSchema.parse(legacy)).toEqual(legacy);
    expect(candidateProfileWriteSchema.safeParse(legacy).success).toBe(false);
  });
});

describe("candidateProfileWriteSchema (skills fold uniqueness)", () => {
  const withSkills = (names: readonly string[]): CandidateProfile => ({
    ...completeProfile,
    skills: names.map((name) => ({ name, provenance: "provided" as const })),
  });

  it("rejects a case respelling pair with the stable issue on the SECOND entry's name", () => {
    const result = candidateProfileWriteSchema.safeParse(withSkills(["TypeScript", "typescript"]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["skills", 1, "name"]);
      expect(result.error.issues[0]?.message).toBe(SKILL_FOLD_DUPLICATE_MESSAGE);
    }
  });

  it("rejects a katakana⇄hiragana respelling pair (the fold, not the spelling, is the key)", () => {
    const result = candidateProfileWriteSchema.safeParse(
      withSkills(["タイプスクリプト", "たいぷすくりぷと"]),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["skills", 1, "name"]);
      expect(result.error.issues[0]?.message).toBe(SKILL_FOLD_DUPLICATE_MESSAGE);
    }
  });

  it("issues one rejection per RE-occurrence — the first spelling stays legal", () => {
    const result = candidateProfileWriteSchema.safeParse(
      withSkills(["Go", "ｇｏ", "ＧＯ", "Rust"]),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toEqual([
        ["skills", 1, "name"],
        ["skills", 2, "name"],
      ]);
    }
  });

  it("accepts fold-distinct skills verbatim (no normalization is written back)", () => {
    const distinct = withSkills(["TypeScript", "Type Systems", "Baking"]);
    const result = candidateProfileWriteSchema.safeParse(distinct);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(distinct);
  });

  it("read contract stays untightened: a stored fold-duplicate document still parses", () => {
    const stored = withSkills(["TypeScript", "typescript", "タイプスクリプト", "たいぷすくりぷと"]);
    expect(candidateProfileSchema.parse(stored)).toEqual(stored);
    expect(candidateProfileWriteSchema.safeParse(stored).success).toBe(false);
  });
});

describe("candidateProfileWriteSchema (certificates fold uniqueness)", () => {
  const withCertificates = (names: readonly string[]): CandidateProfile => ({
    ...completeProfile,
    certificates: names.map((name) => ({ name, provenance: "provided" as const })),
  });

  it("rejects a case respelling pair with the stable issue and param on the SECOND entry's name", () => {
    const result = candidateProfileWriteSchema.safeParse(withCertificates(["AWS SAA", "aws saa"]));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["certificates", 1, "name"]);
      expect(result.error.issues[0]?.message).toBe(CERTIFICATE_FOLD_DUPLICATE_MESSAGE);
      expect((result.error.issues[0] as { params?: Record<string, unknown> }).params).toEqual({
        certificateFoldDuplicate: true,
      });
    }
  });

  it("rejects a katakana⇄hiragana respelling pair (the fold, not the spelling, is the key)", () => {
    const result = candidateProfileWriteSchema.safeParse(
      withCertificates(["ボイラー技士", "ぼいらー技士"]),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["certificates", 1, "name"]);
      expect(result.error.issues[0]?.message).toBe(CERTIFICATE_FOLD_DUPLICATE_MESSAGE);
    }
  });

  it("collides on the name fold alone — date/issuer differences do not make a second entry legal", () => {
    const result = candidateProfileWriteSchema.safeParse({
      ...completeProfile,
      certificates: [
        { name: "Applied IT", date: "2016-10", issuer: "IPA", provenance: "provided" as const },
        {
          name: "AppliedIT",
          date: "2020-04",
          issuer: "Another issuer",
          provenance: "provided" as const,
        },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toEqual([["certificates", 1, "name"]]);
    }
  });

  it("accepts fold-distinct certificates verbatim (no normalization is written back)", () => {
    const distinct = withCertificates(["Applied IT", "IT Fundamentals", "PMP"]);
    const result = candidateProfileWriteSchema.safeParse(distinct);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(distinct);
  });

  it("read contract stays untightened: a stored fold-duplicate document still parses", () => {
    const stored = withCertificates(["AWS SAA", "aws saa", "ボイラー技士", "ぼいらー技士"]);
    expect(candidateProfileSchema.parse(stored)).toEqual(stored);
    expect(candidateProfileWriteSchema.safeParse(stored).success).toBe(false);
  });
});

describe("candidateProfileWriteSchema (period completion)", () => {
  const withWork = (entry: Record<string, unknown>): Record<string, unknown> => ({
    ...completeProfile,
    work: [{ name: "ACME", position: "Engineer", provenance: "provided", ...entry }],
  });
  const withEducation = (entry: Record<string, unknown>): Record<string, unknown> => ({
    ...completeProfile,
    education: [{ institution: "University of Tokyo", provenance: "provided", ...entry }],
  });
  const carriers = [
    ["work", withWork],
    ["education", withEducation],
  ] as const;

  describe.each(carriers)("%s entries", (section, withEntry) => {
    it.each([
      ["start only, current undefined", { startDate: "2019-04" }],
      ["start only, current: false", { startDate: "2019-04", current: false }],
      ["endDate AND current: true", { startDate: "2019-04", endDate: "2024-03", current: true }],
    ])("rejects a dated entry with %s at the entry path", (_label, entry) => {
      const result = candidateProfileWriteSchema.safeParse(withEntry(entry));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]?.path).toEqual([section, 0]);
        expect(result.error.issues[0]?.message).toBe(PERIOD_COMPLETION_MESSAGE);
      }
    });

    it.each([
      ["start + endDate", { startDate: "2019-04", endDate: "2024-03" }],
      [
        "start + endDate + current: false",
        { startDate: "2019-04", endDate: "2024-03", current: false },
      ],
      ["start + current: true (ongoing)", { startDate: "2019-04", current: true }],
      ["no dates at all", {}],
      ["no dates, current: true", { current: true }],
      ["endDate only (no start — presence rule untouched)", { endDate: "2024-03" }],
    ])("accepts %s", (_label, entry) => {
      expect(candidateProfileWriteSchema.safeParse(withEntry(entry)).success).toBe(true);
    });

    it("read contract stays untightened: a stored start-only document still parses", () => {
      const stored = withEntry({ startDate: "2019-04" });
      expect(candidateProfileSchema.safeParse(stored).success).toBe(true);
      expect(candidateProfileWriteSchema.safeParse(stored).success).toBe(false);
    });
  });

  it("current is additive: documents without it (the whole complete fixture) still pass the write schema", () => {
    expect(candidateProfileWriteSchema.safeParse(completeProfile).success).toBe(true);
  });

  it("projects/volunteer keep the start-only shape legal", () => {
    const result = candidateProfileWriteSchema.safeParse({
      ...completeProfile,
      projects: [{ name: "matchwire", startDate: "2023-01", provenance: "provided" }],
      volunteer: [{ organization: "Code Club", startDate: "2022-01", provenance: "provided" }],
    });
    expect(result.success).toBe(true);
  });
});

// Compile-time: the exported type matches the fixture shape.
const _typecheck: z.infer<typeof candidateProfileSchema> = completeProfile;
void _typecheck;
