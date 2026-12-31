import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type JobPosting, jobPostingSchema } from "./job";
import { JOB_POSTING_VERSION } from "./version";
import { assessJobAgainstFrame, type JobFrameAssessment } from "./job-assessment";
import type { JobFrame } from "./job-frame";
import {
  occupationsWithinFacet,
  remoteWithinOfficeModes,
  remoteWithinRegions,
  salaryWithinFacet,
} from "./job-search";

/**
 * The comparison-table fold is verified in two layers:
 *
 * 1. Boundary tables: every contract edge case (reachable by full remote, missing currency row, unclassified
 *    occupation, undisclosed value, and no condition) pinned row by row.
 * 2. The mirror invariant (fast-check): `verdict !== "outside"` ⇔ the composed frame-predicate TS mirrors admit
 *    the posting — the same mirrors the SQL predicates are pinned against in
 *    `packages/db/src/predicate-alignment.integration.test.ts`, so the table can never contradict the count.
 */

const posting = (overrides: Partial<JobPosting> = {}): JobPosting =>
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Assessment Fixture",
    description: "Comparison table fixture posting.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });

const NO_CONDITION_FRAME: JobFrame = {
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
};

const frame = (overrides: Partial<JobFrame> = {}): JobFrame => ({
  ...NO_CONDITION_FRAME,
  ...overrides,
});

const ENGINEER_ID = "00000000-0000-4000-8000-0000000000e1";
const DESIGNER_ID = "00000000-0000-4000-8000-0000000000d1";
const engineer = { id: ENGINEER_ID, name: "Software engineer" } as const;
const designer = { id: DESIGNER_ID, name: "Designer" } as const;

describe("assessJobAgainstFrame occupation match, outside and unrestricted cases", () => {
  const OCCUPATION_TABLE: readonly {
    label: string;
    occupations?: JobPosting["occupations"];
    ids: string[];
    expected: JobFrameAssessment["occupation"];
  }[] = [
    { label: "no preferences impose no condition", ids: [], expected: "no_condition" },
    {
      label: "overlapping IDs match",
      occupations: [engineer],
      ids: [ENGINEER_ID],
      expected: "match",
    },
    {
      label: "ID matches even without a reference name",
      occupations: [{ id: ENGINEER_ID }],
      ids: [ENGINEER_ID],
      expected: "match",
    },
    {
      label: "disjoint IDs fall outside",
      occupations: [engineer],
      ids: [DESIGNER_ID],
      expected: "outside",
    },
    {
      label:
        "preferences with an unclassified job fall outside, matching the low side of the predicate",
      ids: [ENGINEER_ID],
      expected: "outside",
    },
  ];
  it.each(OCCUPATION_TABLE)("$label", ({ occupations, ids, expected }) => {
    const doc = posting(occupations === undefined ? {} : { occupations });
    expect(assessJobAgainstFrame(doc, frame({ occupations: ids })).occupation).toBe(expected);
  });
});

describe("assessJobAgainstFrame location inside, reachable remotely, outside and unrestricted cases", () => {
  const LOCATION_TABLE: readonly {
    label: string;
    overrides: Partial<JobPosting>;
    locations: string[];
    expected: JobFrameAssessment["location"];
  }[] = [
    {
      label: "no preferences impose no condition",
      overrides: { jobLocation: "JP-13" },
      locations: [],
      expected: "no_condition",
    },
    {
      label: "matching region falls inside",
      overrides: { jobLocation: "JP-13" },
      locations: ["JP-13"],
      expected: "inside",
    },
    {
      label: "country includes region (JP includes JP-13) and falls inside",
      overrides: { jobLocation: "JP-13" },
      locations: ["JP"],
      expected: "inside",
    },
    {
      label: "fully remote work from anywhere includes an otherwise excluded region",
      overrides: { jobLocation: "US-CA", remote: "full", applicantLocation: { type: "anywhere" } },
      locations: ["JP-13"],
      expected: "inside_remote",
    },
    {
      label: "fully remote work in eligible countries includes an otherwise excluded region",
      overrides: {
        remote: "full",
        applicantLocation: { type: "countries", countries: ["JP", "SG"] },
      },
      locations: ["JP-13"],
      expected: "inside_remote",
    },
    {
      label: "fully remote work without applicantLocation fails closed as outside",
      overrides: { remote: "full" },
      locations: ["JP-13"],
      expected: "outside",
    },
    {
      label: "An exact region match takes precedence over remote eligibility",
      overrides: { jobLocation: "JP-13", remote: "full", applicantLocation: { type: "anywhere" } },
      locations: ["JP-13"],
      expected: "inside",
    },
    {
      label: "hybrid work cannot extend eligibility beyond the region",
      overrides: {
        jobLocation: "US-CA",
        remote: "hybrid",
        applicantLocation: { type: "anywhere" },
      },
      locations: ["JP-13"],
      expected: "outside",
    },
    {
      label: "one matching site among several falls inside",
      overrides: { jobLocations: ["JP-13", "JP-27"] },
      locations: ["JP-27"],
      expected: "inside",
    },
    {
      label: "no matching sites among several falls outside",
      overrides: { jobLocations: ["JP-13", "JP-27"] },
      locations: ["JP-01"],
      expected: "outside",
    },
    {
      label: "a nationwide job in Japan includes a preferred region in Japan by symmetric overlap",
      overrides: { jobLocations: ["JP"] },
      locations: ["JP-13"],
      expected: "inside",
    },
    {
      label: "a nationwide job falls outside preferences for a different country",
      overrides: { jobLocations: ["JP"] },
      locations: ["US"],
      expected: "outside",
    },
  ];
  it.each(LOCATION_TABLE)("$label", ({ overrides, locations, expected }) => {
    expect(assessJobAgainstFrame(posting(overrides), frame({ locations })).location).toBe(expected);
  });
});

describe("assessJobAgainstFrame distinguishes salary within range, outside and unrestricted", () => {
  const JPY_ROW = [{ currency: "JPY", min: 5_000_000, unit: "YEAR" as const }];
  const SALARY_TABLE: readonly {
    label: string;
    baseSalary?: JobPosting["baseSalary"];
    rows: JobFrame["salaryRows"];
    expected: JobFrameAssessment["salary"];
  }[] = [
    {
      label: "no preferred salary rows impose no condition",
      baseSalary: { currency: "JPY", min: 1, unit: "YEAR" },
      rows: [],
      expected: "no_condition",
    },
    {
      label: "undisclosed job pay shows no condition even when the predicate permits it",
      rows: JPY_ROW,
      expected: "no_condition",
    },
    {
      label: "currency without minimum or maximum imposes no condition",
      baseSalary: { currency: "JPY", unit: "YEAR" },
      rows: JPY_ROW,
      expected: "no_condition",
    },
    {
      label: "hourly pay imposes no condition without annualization",
      baseSalary: { currency: "JPY", min: 1_000, max: 2_000, unit: "HOUR" },
      rows: JPY_ROW,
      expected: "no_condition",
    },
    {
      label: "no preference in the job currency imposes no condition",
      baseSalary: { currency: "USD", min: 1, max: 2, unit: "YEAR" },
      rows: JPY_ROW,
      expected: "no_condition",
    },
    {
      label: "annual maximum meets the threshold and falls inside",
      baseSalary: { currency: "JPY", min: 4_000_000, max: 6_000_000, unit: "YEAR" },
      rows: JPY_ROW,
      expected: "inside",
    },
    {
      label: "annual maximum misses the threshold and falls outside",
      baseSalary: { currency: "JPY", min: 4_000_000, max: 4_500_000, unit: "YEAR" },
      rows: JPY_ROW,
      expected: "outside",
    },
    {
      label: "twelve monthly payments of 500,000 yen reach the annual threshold",
      baseSalary: { currency: "JPY", min: 400_000, max: 500_000, unit: "MONTH" },
      rows: JPY_ROW,
      expected: "inside",
    },
    {
      label: "twelve monthly payments of 400,000 yen fall below the annual threshold",
      baseSalary: { currency: "JPY", min: 350_000, max: 400_000, unit: "MONTH" },
      rows: JPY_ROW,
      expected: "outside",
    },
  ];
  it.each(SALARY_TABLE)("$label", ({ baseSalary, rows, expected }) => {
    const doc = posting(baseSalary === undefined ? {} : { baseSalary });
    expect(assessJobAgainstFrame(doc, frame({ salaryRows: rows })).salary).toBe(expected);
  });
});

describe("assessJobAgainstFrame work style inside, outside and unrestricted cases", () => {
  const OFFICE_TABLE: readonly {
    label: string;
    remote?: JobPosting["remote"];
    modes: JobFrame["officeModes"];
    expected: JobFrameAssessment["workstyle"];
  }[] = [
    {
      label: "accepting every mode imposes no condition",
      remote: "none",
      modes: { none: true, hybrid: true, full: true },
      expected: "no_condition",
    },
    {
      label: "undisclosed remote status shows no condition even when the predicate permits it",
      modes: { none: true, hybrid: false, full: false },
      expected: "no_condition",
    },
    {
      label: "allowed mode falls inside",
      remote: "hybrid",
      modes: { none: false, hybrid: true, full: true },
      expected: "inside",
    },
    {
      label: "disallowed mode falls outside",
      remote: "none",
      modes: { none: false, hybrid: true, full: true },
      expected: "outside",
    },
  ];
  it.each(OFFICE_TABLE)("$label", ({ remote, modes, expected }) => {
    const doc = posting(remote === undefined ? {} : { remote });
    expect(assessJobAgainstFrame(doc, frame({ officeModes: modes })).workstyle).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// The mirror invariant: verdict !== "outside" ⇔ the composed TS mirrors
// admit the posting (per axis). The mirrors are the same functions the SQL
// predicates are pinned against — transitively, verdict ≡ count.
// ---------------------------------------------------------------------------

/** min <= max is schema-enforced — build the range from a floor + span. */
const arbBaseSalary = fc
  .record({
    currency: fc.constantFrom("JPY", "USD"),
    unit: fc.constantFrom("YEAR", "MONTH", "HOUR"),
    floor: fc.integer({ min: 0, max: 20_000_000 }),
    span: fc.integer({ min: 0, max: 5_000_000 }),
    shape: fc.constantFrom("min", "max", "both", "none"),
  })
  .map(({ currency, unit, floor, span, shape }) => ({
    currency,
    unit,
    ...(shape === "min" || shape === "both" ? { min: floor } : {}),
    ...(shape === "max" || shape === "both" ? { max: floor + span } : {}),
  }));

const arbPosting = fc
  .record({
    baseSalary: fc.option(arbBaseSalary, { nil: undefined }),
    remote: fc.option(fc.constantFrom("none", "hybrid", "full"), { nil: undefined }),
    jobLocation: fc.option(fc.constantFrom("JP-13", "JP-27", "US-CA"), { nil: undefined }),
    jobLocations: fc.option(
      fc.uniqueArray(fc.constantFrom("JP", "JP-13", "JP-27", "US-CA"), {
        minLength: 1,
        maxLength: 2,
      }),
      { nil: undefined },
    ),
    applicantLocation: fc.option(
      fc.oneof(
        fc.constant({ type: "anywhere" as const }),
        fc.record({
          type: fc.constant("countries" as const),
          countries: fc.uniqueArray(fc.constantFrom("JP", "US", "SG"), {
            minLength: 1,
            maxLength: 3,
          }),
        }),
      ),
      { nil: undefined },
    ),
    occupations: fc.option(
      fc.uniqueArray(fc.constantFrom(engineer, designer), {
        minLength: 1,
        maxLength: 2,
      }),
      { nil: undefined },
    ),
  })
  .map((fields) =>
    posting(
      Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ) as Partial<JobPosting>,
    ),
  );

const arbFrame: fc.Arbitrary<JobFrame> = fc.record({
  occupations: fc.uniqueArray(fc.constantFrom(ENGINEER_ID, DESIGNER_ID), { maxLength: 2 }),
  locations: fc.uniqueArray(fc.constantFrom("JP", "JP-13", "US-CA"), { maxLength: 2 }),
  salaryRows: fc
    .option(
      fc.record({
        currency: fc.constantFrom("JPY", "USD"),
        min: fc.integer({ min: 0, max: 20_000_000 }),
        unit: fc.constant("YEAR" as const),
      }),
      { nil: undefined },
    )
    .map((row) => (row === undefined ? [] : [row])),
  officeModes: fc.record({ none: fc.boolean(), hybrid: fc.boolean(), full: fc.boolean() }),
  // The comparison table reads four axes; the employment arm rides the frame and must be ignored here.
  employmentTypes: fc.constantFrom<JobFrame["employmentTypes"]>([], ["FULL_TIME"]),
});

function isLocationOverlap(entry: string, location: string) {
  return (
    entry === location ||
    (!entry.includes("-") && location.startsWith(`${entry}-`)) ||
    (!location.includes("-") && entry.startsWith(`${location}-`))
  );
}

/** The per-axis frame predicate, spelled through the mirrors only. */
function mirrorAdmits(
  doc: JobPosting,
  jobFrame: JobFrame,
): Record<keyof JobFrameAssessment, boolean> {
  return {
    occupation:
      jobFrame.occupations.length === 0 ||
      occupationsWithinFacet(doc.occupations, jobFrame.occupations),
    location:
      jobFrame.locations.length === 0 ||
      // Independent respelling of the symmetric list∩list overlap: equal
      // codes, or either side's country containing the other's region.
      (doc.jobLocations ?? (doc.jobLocation !== undefined ? [doc.jobLocation] : [])).some(
        (location) => jobFrame.locations.some((entry) => isLocationOverlap(entry, location)),
      ) ||
      remoteWithinRegions(doc, jobFrame.locations),
    salary:
      jobFrame.salaryRows.length === 0 ||
      doc.baseSalary === undefined ||
      (doc.baseSalary.max ?? doc.baseSalary.min) === undefined ||
      doc.baseSalary.unit === "HOUR" ||
      !jobFrame.salaryRows.some((row) => row.currency === doc.baseSalary?.currency) ||
      jobFrame.salaryRows.some(
        (row) =>
          row.currency === doc.baseSalary?.currency && salaryWithinFacet(doc.baseSalary, row),
      ),
    workstyle:
      (jobFrame.officeModes.none && jobFrame.officeModes.hybrid && jobFrame.officeModes.full) ||
      remoteWithinOfficeModes(
        doc.remote,
        (["none", "hybrid", "full"] as const).filter((mode) => jobFrame.officeModes[mode]),
      ),
  };
}

describe("every verdict other than outside corresponds exactly to the within predicate", () => {
  it("holds on every axis for arbitrary posting × frame", () => {
    fc.assert(
      fc.property(arbPosting, arbFrame, (doc, jobFrame) => {
        const assessment = assessJobAgainstFrame(doc, jobFrame);
        const admitted = mirrorAdmits(doc, jobFrame);
        for (const axis of ["occupation", "location", "salary", "workstyle"] as const) {
          expect(assessment[axis] !== "outside", `axis ${axis}`).toBe(admitted[axis]);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("a real salary comparison never yields no condition", () => {
    // A matching-currency, comparable posting must produce an inside/outside verdict, never `no_condition` — the
    // honesty rule cuts the other way too.
    const doc = posting({ baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" } });
    const rows = [{ currency: "JPY", min: 5_000_000, unit: "YEAR" as const }];
    expect(assessJobAgainstFrame(doc, frame({ salaryRows: rows })).salary).toBe("inside");
  });
});
