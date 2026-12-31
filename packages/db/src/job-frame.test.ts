import type { JobFrame } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  countPublishedJobsInFrame,
  jobWithinDesiredLocations,
  jobWithinDesiredOccupations,
  jobWithinDesiredSalaries,
  jobWithinEmploymentTypes,
  jobWithinOfficeModes,
  jobWithinSkills,
} from "./job-frame";

/**
 * The frame predicates' input boundaries, which answer before any SQL runs.
 * The database double has no method: under the RangeError pin a refusal moved
 * behind a query fails another way, while the bare `toThrow()` row only says
 * the bad frame never succeeds. The predicates' SQL is the integration lane's.
 */
const untouchable = {} as never;

const noConditions = (): JobFrame => ({
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
});

describe("jobWithinDesiredLocations — input boundary", () => {
  it("an empty list returns undefined (no location condition — the caller omits it)", () => {
    expect(jobWithinDesiredLocations([])).toBeUndefined();
  });

  it("rejects entries outside the two ISO code shapes at the function boundary", () => {
    expect(() => jobWithinDesiredLocations(["Tokyo"])).toThrow();
    expect(() => jobWithinDesiredLocations(["jp"])).toThrow();
    expect(() => jobWithinDesiredLocations(["JP-"])).toThrow();
    // Validated codes can never smuggle LIKE wildcards into the prefix patterns.
    expect(() => jobWithinDesiredLocations(["J%"])).toThrow();
  });
});

describe("jobWithinDesiredSalaries — input boundary", () => {
  it("returns undefined to omit salary filtering for empty rows", () => {
    expect(jobWithinDesiredSalaries([])).toBeUndefined();
  });

  it("rejects malformed rows at the function boundary", () => {
    expect(() => jobWithinDesiredSalaries([{ currency: "jpy", min: 1, unit: "YEAR" }])).toThrow();
    expect(() => jobWithinDesiredSalaries([{ currency: "JPY", min: -1, unit: "YEAR" }])).toThrow();
    expect(() =>
      jobWithinDesiredSalaries([
        { currency: "JPY", min: 1, unit: "YEAR" },
        { currency: "JPY", min: 2, unit: "YEAR" },
      ]),
    ).toThrow();
  });
});

describe("jobWithinDesiredOccupations canonical-URI intersection", () => {
  it("returns undefined to omit occupation filtering for an empty list", () => {
    expect(jobWithinDesiredOccupations([])).toBeUndefined();
  });

  it("rejects non-URL entries at the function boundary", () => {
    expect(() => jobWithinDesiredOccupations(["backend developer"])).toThrow();
  });
});

describe("jobWithinOfficeModes SQL mapping", () => {
  it("returns undefined to omit work style filtering when all options are true", () => {
    expect(jobWithinOfficeModes({ none: true, hybrid: true, full: true })).toBeUndefined();
  });

  it("rejects a malformed modes object at the function boundary", () => {
    expect(() => jobWithinOfficeModes({ none: true, hybrid: true } as never)).toThrow();
  });
});

describe("countPublishedJobsInFrame market breakdown", () => {
  it("rejects a malformed frame at the choke boundary before touching the DB", async () => {
    await expect(
      countPublishedJobsInFrame(untouchable, {
        ...noConditions(),
        occupations: ["not a url"],
      }),
    ).rejects.toThrow();
  });
});

describe("jobWithinEmploymentTypes — input boundary", () => {
  it("[] and every type (any order) return undefined (no employment condition — the caller omits it)", () => {
    expect(jobWithinEmploymentTypes([])).toBeUndefined();
    expect(
      jobWithinEmploymentTypes(["INTERN", "TEMPORARY", "CONTRACTOR", "PART_TIME", "FULL_TIME"]),
    ).toBeUndefined();
    expect(jobWithinEmploymentTypes(["PART_TIME"])).toBeDefined();
  });
});

describe("jobWithinSkills — input boundary and the migration's SQL function", () => {
  it("an empty list returns undefined (no skills condition — the caller omits it); a blank term is refused at the boundary", () => {
    expect(jobWithinSkills([])).toBeUndefined();
    expect(jobWithinSkills(["Go"])).toBeDefined();
    expect(() => jobWithinSkills([" "])).toThrow();
  });
});

describe("countPublishedJobsInFrame person-scoped options: side-job lens and reject rules", () => {
  const frame = (): JobFrame => ({
    ...noConditions(),
    locations: ["JP"],
    salaryRows: [
      { currency: "JPY", min: 5_000_000, unit: "YEAR" },
      { currency: "USD", min: 120_000, unit: "YEAR" },
    ],
  });

  it("(g) a rejectFor.personId that is not a UUID is refused before any query (AC1)", async () => {
    await expect(
      countPublishedJobsInFrame(untouchable, frame(), { rejectFor: { personId: "not-a-uuid" } }),
    ).rejects.toThrow(RangeError);
  });
});
