import { describe, expect, it } from "vitest";
import { type JobPosting, jobPostingSchema } from "./job";
import {
  JOB_POSTING_PUBLISH_ITEM_IDS,
  type JobPostingPublishItemId,
  jobPostingPublishReadiness,
  jobPostingPublishReadinessSchema,
} from "./job-publish-readiness";
import { JOB_POSTING_VERSION } from "./version";

/** Minimal valid posting: only the schema-required fields. */
const minimal: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
});

/** Fully-specified posting: every publish item met. */
const complete: JobPosting = jobPostingSchema.parse({
  ...minimal,
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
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

const unmetIds = (posting: JobPosting): JobPostingPublishItemId[] =>
  jobPostingPublishReadiness(posting)
    .items.filter((item) => !item.met)
    .map((item) => item.id);

/**
 * Per-item flips: each entry breaks exactly ONE item of the complete posting
 * (the schema-guaranteed items work_content / employer_name cannot be broken
 * by a valid posting, so they have no flip here).
 */
const FLIPS: ReadonlyArray<[JobPostingPublishItemId, (p: JobPosting) => JobPosting]> = [
  ["wage", (p) => ({ ...p, baseSalary: undefined })],
  ["job_location_code", (p) => ({ ...p, jobLocation: undefined })],
  [
    "place_of_work",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, placeOfWork: undefined } }),
  ],
  [
    "place_of_work_change_scope",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, placeOfWorkChangeScope: undefined } }),
  ],
  [
    "work_scope_change",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, workScopeChange: undefined } }),
  ],
  [
    "contract_period",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, contractPeriod: undefined } }),
  ],
  ["probation", (p) => ({ ...p, laborConditions: { ...p.laborConditions, probation: undefined } })],
  [
    "working_hours",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, workingHours: undefined } }),
  ],
  [
    "social_insurance",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, socialInsurance: undefined } }),
  ],
  [
    "smoking_policy",
    (p) => ({ ...p, laborConditions: { ...p.laborConditions, smokingPolicy: undefined } }),
  ],
];

describe("jobPostingPublishReadiness", () => {
  it("a minimal valid posting is not ready, with exactly the unmet items listed", () => {
    const readiness = jobPostingPublishReadiness(minimal);
    expect(readiness.ready).toBe(false);
    expect(unmetIds(minimal)).toEqual([
      "wage",
      "job_location_code",
      "place_of_work",
      "place_of_work_change_scope",
      "work_scope_change",
      "contract_period",
      "probation",
      "working_hours",
      "social_insurance",
      "smoking_policy",
    ]);
  });

  it("a fully-specified posting is ready with every item met", () => {
    const readiness = jobPostingPublishReadiness(complete);
    expect(readiness.ready).toBe(true);
    expect(readiness.items.every((item) => item.met)).toBe(true);
  });

  it("lists every item id exactly once, in the locked order", () => {
    const readiness = jobPostingPublishReadiness(minimal);
    expect(readiness.items.map((item) => item.id)).toEqual([...JOB_POSTING_PUBLISH_ITEM_IDS]);
  });

  it.each(FLIPS)("breaking %s toggles exactly that item", (id, flip) => {
    const flipped = jobPostingSchema.parse(flip(structuredClone(complete)));
    expect(unmetIds(flipped)).toEqual([id]);
    expect(jobPostingPublishReadiness(flipped).ready).toBe(false);
  });

  it("a wage with only min (or only max) is met; a bound-less baseSalary is not", () => {
    const onlyMin = jobPostingSchema.parse({
      ...complete,
      baseSalary: { currency: "JPY", min: 8_000_000, unit: "YEAR" },
    });
    expect(unmetIds(onlyMin)).toEqual([]);
    const boundless = jobPostingSchema.parse({
      ...complete,
      baseSalary: { currency: "JPY", unit: "YEAR" },
    });
    expect(unmetIds(boundless)).toEqual(["wage"]);
  });

  it("requires renewal criteria for fixed-term contracts", () => {
    const withoutCriteria = jobPostingSchema.parse({
      ...complete,
      laborConditions: { ...complete.laborConditions, contractPeriod: { type: "fixed_term" } },
    });
    expect(unmetIds(withoutCriteria)).toEqual(["contract_period"]);
    const withCriteria = jobPostingSchema.parse({
      ...complete,
      laborConditions: {
        ...complete.laborConditions,
        contractPeriod: { type: "fixed_term", renewalCriteria: "Based on performance" },
      },
    });
    expect(unmetIds(withCriteria)).toEqual([]);
  });

  it("an existing probation without detail is unmet; a non-existing probation needs none", () => {
    const withoutDetail = jobPostingSchema.parse({
      ...complete,
      laborConditions: { ...complete.laborConditions, probation: { exists: true } },
    });
    expect(unmetIds(withoutDetail)).toEqual(["probation"]);
    const none = jobPostingSchema.parse({
      ...complete,
      laborConditions: { ...complete.laborConditions, probation: { exists: false } },
    });
    expect(unmetIds(none)).toEqual([]);
  });

  it("a jobLocations-only posting meets job_location_code (the read-through floor)", () => {
    const listOnly = jobPostingSchema.parse({
      ...complete,
      jobLocation: undefined,
      jobLocations: ["JP-13", "JP-27"],
    });
    expect(unmetIds(listOnly)).toEqual([]);
    const countryOnly = jobPostingSchema.parse({
      ...complete,
      jobLocation: undefined,
      jobLocations: ["JP"],
    });
    expect(unmetIds(countryOnly)).toEqual([]);
    const neither = jobPostingSchema.parse({ ...complete, jobLocation: undefined });
    expect(unmetIds(neither)).toEqual(["job_location_code"]);
  });

  it("socialInsurance: [] (none apply) is met; the field absent is unmet", () => {
    const noneApply = jobPostingSchema.parse({
      ...complete,
      laborConditions: { ...complete.laborConditions, socialInsurance: [] },
    });
    expect(unmetIds(noneApply)).toEqual([]);
  });

  it("output always parses against the Zod mirror (ADR-0073 outputSchema seam)", () => {
    for (const posting of [minimal, complete]) {
      expect(jobPostingPublishReadinessSchema.parse(jobPostingPublishReadiness(posting))).toEqual(
        jobPostingPublishReadiness(posting),
      );
    }
  });
});

describe("contact is not a publish item (ADR-0216)", () => {
  it("JOB_POSTING_PUBLISH_ITEM_IDS is exactly the twelve statutory items — identity pin", () => {
    expect([...JOB_POSTING_PUBLISH_ITEM_IDS]).toEqual([
      "work_content",
      "employer_name",
      "wage",
      "job_location_code",
      "place_of_work",
      "place_of_work_change_scope",
      "work_scope_change",
      "contract_period",
      "probation",
      "working_hours",
      "social_insurance",
      "smoking_policy",
    ]);
  });

  it("a contact changes no item's met state — on the minimal and on the complete posting alike", () => {
    const contact = { phone: "03-1234-5678", email: "hr@example.com" };
    expect(jobPostingPublishReadiness(jobPostingSchema.parse({ ...minimal, contact }))).toEqual(
      jobPostingPublishReadiness(minimal),
    );
    expect(jobPostingPublishReadiness(jobPostingSchema.parse({ ...complete, contact }))).toEqual(
      jobPostingPublishReadiness(complete),
    );
  });

  it("an employer address changes no item's met state either, and a posting with neither address nor contact stays market-ready — the external items never leak into this gate", () => {
    const address = "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo";
    const contact = { phone: "03-1234-5678" };
    for (const base of [minimal, complete]) {
      const grown = jobPostingSchema.parse({
        ...base,
        hiringOrganization: { ...base.hiringOrganization, address },
        contact,
      });
      expect(jobPostingPublishReadiness(grown)).toEqual(jobPostingPublishReadiness(base));
    }
    expect(complete.hiringOrganization.address).toBeUndefined();
    expect(complete.contact).toBeUndefined();
    expect(jobPostingPublishReadiness(complete).ready).toBe(true);
  });
});
