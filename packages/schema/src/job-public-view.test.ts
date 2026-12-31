import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as schemaIndex from "./index";
import { type JobPosting, jobPostingSchema } from "./job";
import {
  NON_PUBLIC_JOB_POSTING_FIELDS,
  PUBLIC_JOB_FACE_STATE_FIELDS,
  PUBLIC_JOB_PATH_PREFIX,
  PUBLIC_JOB_POSTING_FIELDS,
  PUBLIC_JOB_PUBLICATION_FIELDS,
  type PublicJobPostingField,
  publicJobFaceState,
  publicJobPath,
  publicJobPostingView,
} from "./job-public-view";
import { JOB_POSTING_VERSION } from "./version";

/** Every top-level key but the deprecated `jobLocation` filled — the projection must drop exactly the non-public ones. */
const FULL: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  occupations: [{ id: "00000000-0000-4000-8000-0000000000e1", name: "Software engineer" }],
  employmentType: "FULL_TIME",
  hiringOrganization: {
    name: "matchwire",
    sameAs: "https://matchwire.example",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { phone: "03-1234-5678", email: "careers@matchwire.example", note: "Recruiter" },
  jobLocations: ["JP-13", "JP-27"],
  remote: "hybrid",
  officeFrequency: { min: "office_monthly", max: "office_1_2_days" },
  applicantLocation: { type: "anywhere" },
  visaSponsorship: { available: true, detail: "Work visa assistance" },
  relocationSupport: { available: false },
  sideJobAcceptance: { available: true },
  languageRequirements: [{ language: "ja", level: "business" }],
  experienceRequirement: { minYears: 3 },
  educationRequirement: { minLevel: "bachelor" },
  certificationRequirements: [{ name: "AWS SAA", issuer: "AWS" }],
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skills: ["TypeScript"],
  skillRequirements: [
    { name: "TypeScript", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
  ],
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

const MINIMAL: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
});

describe("publicJobPostingView — the one allowlist of the public face", () => {
  it("PUBLIC_JOB_POSTING_FIELDS is exactly the disclosed content, in render order — identity pin", () => {
    expect([...PUBLIC_JOB_POSTING_FIELDS]).toEqual([
      "title",
      "description",
      "hiringOrganization",
      "contact",
      "employmentType",
      "jobLocations",
      "remote",
      "officeFrequency",
      "applicantLocation",
      "visaSponsorship",
      "relocationSupport",
      "sideJobAcceptance",
      "languageRequirements",
      "experienceRequirement",
      "educationRequirement",
      "certificationRequirements",
      "baseSalary",
      "skills",
      "skillRequirements",
      "laborConditions",
    ]);
  });

  it("every contract key is classified public or non-public — a standing walk over the schema shape, so a new key must choose a side", () => {
    const contractKeys = Object.keys(jobPostingSchema.shape).sort();
    const classified = [...PUBLIC_JOB_POSTING_FIELDS, ...NON_PUBLIC_JOB_POSTING_FIELDS].sort();
    expect(classified).toEqual(contractKeys);
    expect([...NON_PUBLIC_JOB_POSTING_FIELDS]).toEqual([
      "schemaVersion",
      "occupations",
      "jobLocation",
      "materialRequirements",
    ]);
  });

  it("a fully filled posting projects to the allowlist and nothing else — the negative pin on the contract's own bookkeeping, the classification and the submission materials", () => {
    const view = publicJobPostingView(FULL);
    expect(Object.keys(view).sort()).toEqual([...PUBLIC_JOB_POSTING_FIELDS].sort());
    for (const field of NON_PUBLIC_JOB_POSTING_FIELDS) {
      expect(Object.hasOwn(view, field)).toBe(false);
    }
    // The values are the posting's own, key by key.
    for (const field of PUBLIC_JOB_POSTING_FIELDS) {
      expect(view[field]).toEqual(FULL[field]);
    }
  });

  it("a minimal posting projects only what it states — absent keys stay absent rather than becoming undefined", () => {
    const view = publicJobPostingView(MINIMAL);
    expect(view).toEqual({
      title: MINIMAL.title,
      description: MINIMAL.description,
      hiringOrganization: { name: "matchwire" },
    });
  });

  it("the work location is read through jobLocationsOf: a legacy single jobLocation publishes as the plural list, and no location publishes nothing", () => {
    const legacy = jobPostingSchema.parse({ ...MINIMAL, jobLocation: "JP-13" });
    expect(publicJobPostingView(legacy).jobLocations).toEqual(["JP-13"]);
    expect(Object.hasOwn(publicJobPostingView(legacy), "jobLocation")).toBe(false);
    expect(Object.hasOwn(publicJobPostingView(MINIMAL), "jobLocations")).toBe(false);
  });

  it("the projection is a deep copy — a renderer mutating its props cannot reach the stored document", () => {
    const source = structuredClone(FULL);
    const view = publicJobPostingView(source);
    view.hiringOrganization.name = "mutated";
    view.laborConditions?.socialInsurance?.push("workers_compensation");
    view.jobLocations?.push("JP-01");
    expect(source).toEqual(FULL);
  });

  it("property: whichever optional keys a posting states, the view's keys are a subset of the allowlist and each present key equals the source", () => {
    const optionalPublic = PUBLIC_JOB_POSTING_FIELDS.filter(
      (
        field,
      ): field is Exclude<PublicJobPostingField, "title" | "description" | "hiringOrganization"> =>
        field !== "title" && field !== "description" && field !== "hiringOrganization",
    );
    fc.assert(
      fc.property(fc.subarray([...optionalPublic]), (dropped) => {
        const posting = structuredClone(FULL) as Record<string, unknown>;
        for (const field of dropped) delete posting[field];
        const parsed = jobPostingSchema.parse(posting);
        const view = publicJobPostingView(parsed);
        const keys = Object.keys(view) as PublicJobPostingField[];
        expect(keys.every((key) => PUBLIC_JOB_POSTING_FIELDS.includes(key))).toBe(true);
        for (const key of keys) expect(view[key]).toEqual(parsed[key]);
        for (const field of dropped) expect(Object.hasOwn(view, field)).toBe(false);
      }),
    );
  });
});

describe("publicJobPath — the one home of the public job page path", () => {
  it("is /public/jobs/<jobId>, app-relative, for the web and the MCP tools alike", () => {
    expect(PUBLIC_JOB_PATH_PREFIX).toBe("/public/jobs");
    expect(publicJobPath("00000000-0000-4000-8000-000000000101")).toBe(
      "/public/jobs/00000000-0000-4000-8000-000000000101",
    );
  });
});

describe("PublicJobPublication — the one public model (AC1)", () => {
  it("its key set is exactly the five pinned fields — posting content has ONE door, `view`", () => {
    expect([...PUBLIC_JOB_PUBLICATION_FIELDS]).toEqual([
      "jobId",
      "view",
      "originalPublishedAt",
      "validThrough",
      "postingUpdatedAt",
    ]);
  });
});

describe("package surface", () => {
  it("the allowlist, the non-public list and the publication fields are exported from the package index", () => {
    expect(schemaIndex.PUBLIC_JOB_POSTING_FIELDS).toBe(PUBLIC_JOB_POSTING_FIELDS);
    expect(schemaIndex.NON_PUBLIC_JOB_POSTING_FIELDS).toBe(NON_PUBLIC_JOB_POSTING_FIELDS);
    expect(schemaIndex.PUBLIC_JOB_PUBLICATION_FIELDS).toBe(PUBLIC_JOB_PUBLICATION_FIELDS);
  });
});

describe("PublicJobFace — the stated arms carry the two names and nothing else (AC2)", () => {
  it("PUBLIC_JOB_FACE_STATE_FIELDS is exactly kind / jobId / title / organizationName — identity pin", () => {
    expect([...PUBLIC_JOB_FACE_STATE_FIELDS]).toEqual([
      "kind",
      "jobId",
      "title",
      "organizationName",
    ]);
  });

  it("property: whatever a posting states, closed and paused project to the pinned key set, the two names are the posting's own, and no body, wage, location, contact, address, deadline, organization id or version appears", () => {
    const optionalPublic = PUBLIC_JOB_POSTING_FIELDS.filter(
      (
        field,
      ): field is Exclude<PublicJobPostingField, "title" | "description" | "hiringOrganization"> =>
        field !== "title" && field !== "description" && field !== "hiringOrganization",
    );
    const jobId = "00000000-0000-4000-8000-000000000101";
    // Names drawn from an alphabet disjoint from the absent tokens below, so a
    // random title cannot spell "version" and fail the negative pin by chance.
    const name = fc
      .array(fc.constantFrom("a", "b", "€", "₹", "₩", "₿", "₱", "₫"), {
        minLength: 1,
        maxLength: 20,
      })
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(
        fc.subarray([...optionalPublic]),
        fc.constantFrom("closed", "paused"),
        name,
        name,
        (dropped, kind, title, organizationName) => {
          const posting = structuredClone(FULL) as Record<string, unknown>;
          for (const field of dropped) delete posting[field];
          posting.title = title;
          posting.hiringOrganization = { ...FULL.hiringOrganization, name: organizationName };
          const parsed = jobPostingSchema.parse(posting);
          const face = publicJobFaceState(kind, jobId, parsed);
          expect(Object.keys(face).sort()).toEqual([...PUBLIC_JOB_FACE_STATE_FIELDS].sort());
          expect(face).toEqual({
            kind,
            jobId,
            title: parsed.title,
            organizationName: organizationName,
          });
          const json = JSON.stringify(face);
          for (const absent of [
            "description",
            "baseSalary",
            "jobLocations",
            "contact",
            "address",
            "validThrough",
            "organizationId",
            "version",
            "assigneeOnly",
            "laborConditions",
            FULL.contact?.email ?? "",
            FULL.hiringOrganization.address ?? "",
          ]) {
            if (absent !== "") expect(json, absent).not.toContain(absent);
          }
        },
      ),
    );
  });

  it("the projector copies the names as strings — mutating the face never reaches the posting", () => {
    const source = structuredClone(FULL);
    const face = publicJobFaceState("closed", "00000000-0000-4000-8000-000000000101", source);
    face.title = "mutated";
    face.organizationName = "mutated";
    expect(source).toEqual(FULL);
  });
});
