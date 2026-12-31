import { describe, expect, it } from "vitest";
import {
  employmentTypesCondition,
  frameFromProfile,
  type JobFrame,
  jobEmploymentFacetOptionsSchema,
  jobFrameCountSchema,
  type JobFrameListRow,
  jobFrameListInputSchema,
  jobFrameListPageSchema,
  jobFrameListRowSchema,
  jobFrameSchema,
} from "./job-frame";

/**
 * The frame contract is always complete (no third "missing key" state), the count mirror rejects malformed
 * aggregates, and `frameFromProfile` is the ONE preferences → frame derivation both the conditions surface and the
 * report share.
 */

const OCCUPATION_A = "00000000-0000-4000-8000-00000000000a";
const OCCUPATION_B = "00000000-0000-4000-8000-00000000000b";

const emptyFrame: JobFrame = {
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
};

describe("jobFrameSchema", () => {
  it("accepts the complete empty frame (no condition on any axis)", () => {
    expect(jobFrameSchema.parse(emptyFrame)).toEqual(emptyFrame);
  });

  it("accepts a fully-conditioned frame", () => {
    const frame: JobFrame = {
      occupations: [OCCUPATION_A],
      locations: ["JP", "JP-13", "US"],
      salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
      officeModes: { none: false, hybrid: true, full: true },
      employmentTypes: ["FULL_TIME", "CONTRACTOR"],
    };
    expect(jobFrameSchema.parse(frame)).toEqual(frame);
  });

  it("rejects a frame with a missing axis key — no third state", () => {
    const { officeModes: _omitted, ...partial } = emptyFrame;
    expect(jobFrameSchema.safeParse(partial).success).toBe(false);
    // The employment arm is a frame axis: a four-key frame is the old shape, not a spelling of "no condition".
    const { employmentTypes: _employment, ...fourKeys } = emptyFrame;
    expect(jobFrameSchema.safeParse(fourKeys).success).toBe(false);
    expect(
      jobFrameSchema.safeParse({ ...emptyFrame, employmentTypes: ["FREELANCE"] }).success,
    ).toBe(false);
  });

  it("rejects unknown keys (strict), non-URL occupations, and malformed locations", () => {
    expect(jobFrameSchema.safeParse({ ...emptyFrame, extra: 1 }).success).toBe(false);
    expect(jobFrameSchema.safeParse({ ...emptyFrame, occupations: ["not a url"] }).success).toBe(
      false,
    );
    expect(jobFrameSchema.safeParse({ ...emptyFrame, locations: ["Tokyo"] }).success).toBe(false);
  });

  it("rejects duplicate-currency salary rows and a partial officeModes object", () => {
    expect(
      jobFrameSchema.safeParse({
        ...emptyFrame,
        salaryRows: [
          { currency: "JPY", min: 1, unit: "YEAR" },
          { currency: "JPY", min: 2, unit: "YEAR" },
        ],
      }).success,
    ).toBe(false);
    expect(
      jobFrameSchema.safeParse({ ...emptyFrame, officeModes: { none: true, hybrid: true } })
        .success,
    ).toBe(false);
  });
});

describe("jobFrameCountSchema", () => {
  const count = {
    total: 15,
    byCurrency: [
      { currency: "JPY", count: 13, applied: "matched", bandSatisfied: 11 },
      { currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 },
    ],
    newLast7Days: 3,
  };

  it("accepts the mock-shaped aggregate", () => {
    expect(jobFrameCountSchema.parse(count)).toEqual(count);
  });

  it("rejects unknown keys, negative counts, and an invalid applied value", () => {
    expect(jobFrameCountSchema.safeParse({ ...count, extra: 1 }).success).toBe(false);
    expect(jobFrameCountSchema.safeParse({ ...count, total: -1 }).success).toBe(false);
    expect(jobFrameCountSchema.safeParse({ ...count, newLast7Days: 1.5 }).success).toBe(false);
    expect(
      jobFrameCountSchema.safeParse({
        ...count,
        byCurrency: [{ currency: "JPY", count: 1, applied: "maybe", bandSatisfied: 0 }],
      }).success,
    ).toBe(false);
    expect(
      jobFrameCountSchema.safeParse({
        ...count,
        byCurrency: [{ currency: "jpy", count: 1, applied: "matched", bandSatisfied: 0 }],
      }).success,
    ).toBe(false);
    // bandSatisfied is required and non-negative.
    expect(
      jobFrameCountSchema.safeParse({
        ...count,
        byCurrency: [{ currency: "JPY", count: 1, applied: "matched" }],
      }).success,
    ).toBe(false);
    expect(
      jobFrameCountSchema.safeParse({
        ...count,
        byCurrency: [{ currency: "JPY", count: 1, applied: "matched", bandSatisfied: -1 }],
      }).success,
    ).toBe(false);
  });
});

/**
 * The frame-list row nests the shared jobFacts
 * fragment, the page and input fix their shapes strictly, and the facet
 * options mirror never carries a zero-count or unknown value.
 */

const listRow: JobFrameListRow = {
  jobId: "0f0e0d0c-0b0a-4a4b-8c8d-0102030405ff",
  orgName: "matchwire",
  publishedAt: new Date("2026-07-01T00:00:00Z"),
  facts: {
    title: "Founding Engineer",
    summary: null,
    employmentType: "FULL_TIME",
    published: true,
  },
};

describe("jobFrameListRowSchema", () => {
  it("accepts a row nesting the shared jobFacts fragment", () => {
    expect(jobFrameListRowSchema.parse(listRow)).toEqual(listRow);
  });

  it("rejects unknown keys — on the row and inside facts (strict fragment)", () => {
    expect(jobFrameListRowSchema.safeParse({ ...listRow, extra: 1 }).success).toBe(false);
    expect(
      jobFrameListRowSchema.safeParse({ ...listRow, facts: { ...listRow.facts, extra: 1 } })
        .success,
    ).toBe(false);
  });

  it("rejects a missing key, a non-uuid jobId, and a non-Date publishedAt", () => {
    const { orgName: _omitted, ...partial } = listRow;
    expect(jobFrameListRowSchema.safeParse(partial).success).toBe(false);
    expect(jobFrameListRowSchema.safeParse({ ...listRow, jobId: "job-1" }).success).toBe(false);
    expect(jobFrameListRowSchema.safeParse({ ...listRow, publishedAt: "2026-07-01" }).success).toBe(
      false,
    );
  });
});

describe("jobFrameListPageSchema", () => {
  const page = { total: 11, rows: [listRow], nextCursor: null };

  it("accepts a page (nextCursor string or null)", () => {
    expect(jobFrameListPageSchema.parse(page)).toEqual(page);
    expect(jobFrameListPageSchema.parse({ ...page, nextCursor: "b3BhcXVl" }).nextCursor).toBe(
      "b3BhcXVl",
    );
  });

  it("rejects unknown keys, a negative/fractional total, and a missing nextCursor", () => {
    expect(jobFrameListPageSchema.safeParse({ ...page, extra: 1 }).success).toBe(false);
    expect(jobFrameListPageSchema.safeParse({ ...page, total: -1 }).success).toBe(false);
    expect(jobFrameListPageSchema.safeParse({ ...page, total: 1.5 }).success).toBe(false);
    const { nextCursor: _omitted, ...partial } = page;
    expect(jobFrameListPageSchema.safeParse(partial).success).toBe(false);
  });
});

describe("jobFrameListInputSchema", () => {
  it("defaults limit to 10; the side-job / organization arms and cursor stay optional", () => {
    expect(jobFrameListInputSchema.parse({ frame: emptyFrame })).toEqual({
      frame: emptyFrame,
      limit: 10,
    });
  });

  it("rejects limit outside 1..100 and a fractional limit", () => {
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, limit: 0 }).success).toBe(false);
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, limit: 101 }).success).toBe(
      false,
    );
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, limit: 2.5 }).success).toBe(
      false,
    );
  });

  it("takes offset ≥ 0 as the numbered pager's position, refuses a negative or fractional one, and never both cursor and offset", () => {
    expect(jobFrameListInputSchema.parse({ frame: emptyFrame, offset: 0 })).toEqual({
      frame: emptyFrame,
      offset: 0,
      limit: 10,
    });
    expect(jobFrameListInputSchema.parse({ frame: emptyFrame, offset: 30 }).offset).toBe(30);
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, offset: -1 }).success).toBe(
      false,
    );
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, offset: 1.5 }).success).toBe(
      false,
    );
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, cursor: "abc" }).success).toBe(
      true,
    );
    expect(
      jobFrameListInputSchema.safeParse({ frame: emptyFrame, cursor: "abc", offset: 0 }).success,
    ).toBe(false);
  });

  it("rejects unknown keys — the retired employment facet arm included: employment rides the frame", () => {
    expect(jobFrameListInputSchema.safeParse({ frame: emptyFrame, extra: 1 }).success).toBe(false);
    expect(
      jobFrameListInputSchema.safeParse({ frame: emptyFrame, employmentTypes: ["FULL_TIME"] })
        .success,
    ).toBe(false);
  });
});

describe("jobEmploymentFacetOptionsSchema", () => {
  it("accepts enum values with positive counts", () => {
    const options = [
      { value: "FULL_TIME", count: 2 },
      { value: "INTERN", count: 1 },
    ];
    expect(jobEmploymentFacetOptionsSchema.parse(options)).toEqual(options);
  });

  it("rejects a zero count (absent values have no entry), unknown values, and unknown keys", () => {
    expect(
      jobEmploymentFacetOptionsSchema.safeParse([{ value: "FULL_TIME", count: 0 }]).success,
    ).toBe(false);
    expect(
      jobEmploymentFacetOptionsSchema.safeParse([{ value: "FREELANCE", count: 1 }]).success,
    ).toBe(false);
    expect(
      jobEmploymentFacetOptionsSchema.safeParse([{ value: "FULL_TIME", count: 1, extra: 1 }])
        .success,
    ).toBe(false);
  });
});

describe("frameFromProfile derives the shared frame from preferences", () => {
  it("every axis absent = the complete empty frame (empty arrays / all-true modes)", () => {
    expect(frameFromProfile({})).toEqual(emptyFrame);
  });

  it("occupations: the numbers, deduplicated in appearance order — names never ride", () => {
    const frame = frameFromProfile({
      desiredOccupations: [
        { id: OCCUPATION_B, name: "SRE" },
        { id: OCCUPATION_A },
        { id: OCCUPATION_B, name: "SRE (dup)" },
      ],
    });
    expect(frame.occupations).toEqual([OCCUPATION_B, OCCUPATION_A]);
  });

  it("an empty desiredOccupations derives no occupation condition", () => {
    expect(frameFromProfile({ desiredOccupations: [] }).occupations).toEqual([]);
  });

  it("locations pass through verbatim; salaryRows are the desiredSalaries rows verbatim", () => {
    const frame = frameFromProfile({
      desiredLocations: ["JP-13", "US"],
      desiredSalaries: [{ currency: "JPY", min: 4_800_000, unit: "YEAR" }],
    });
    expect(frame.locations).toEqual(["JP-13", "US"]);
    expect(frame.salaryRows).toEqual([{ currency: "JPY", min: 4_800_000, unit: "YEAR" }]);
  });

  it("desiredSalaries [] and absent both frame no salary rows", () => {
    expect(frameFromProfile({ desiredSalaries: [] }).salaryRows).toEqual([]);
    expect(frameFromProfile({}).salaryRows).toEqual([]);
  });

  it("maps officeModes to three booleans with confirm_point excluding none", () => {
    expect(
      frameFromProfile({
        desiredOfficeFrequency: { min: "office_1_2_days", max: "office_daily_remote_ok" },
      }).officeModes,
    ).toEqual({ none: false, hybrid: true, full: false });
    expect(
      frameFromProfile({ desiredOfficeFrequency: { min: "remote_only", max: "remote_only" } })
        .officeModes,
    ).toEqual({ none: false, hybrid: false, full: true });
  });

  it("employmentTypes: absent and every type (any order, duplicates) derive the no-condition spelling []; a subset derives the vocabulary order", () => {
    expect(frameFromProfile({}).employmentTypes).toEqual([]);
    expect(frameFromProfile({ desiredEmploymentTypes: [] }).employmentTypes).toEqual([]);
    expect(
      frameFromProfile({
        desiredEmploymentTypes: [
          "INTERN",
          "TEMPORARY",
          "CONTRACTOR",
          "PART_TIME",
          "FULL_TIME",
          "INTERN",
        ],
      }).employmentTypes,
    ).toEqual([]);
    expect(
      frameFromProfile({ desiredEmploymentTypes: ["INTERN", "FULL_TIME"] }).employmentTypes,
    ).toEqual(["FULL_TIME", "INTERN"]);
  });

  it("the derived frame always parses back through jobFrameSchema (frames are complete by construction)", () => {
    const frame = frameFromProfile({
      desiredOccupations: [{ id: OCCUPATION_A, name: "x" }],
      desiredLocations: ["JP"],
      desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
      desiredOfficeFrequency: { min: "remote_only", max: "office_daily" },
      desiredEmploymentTypes: ["PART_TIME"],
    });
    expect(jobFrameSchema.parse(frame)).toEqual(frame);
  });
});

describe("employmentTypesCondition", () => {
  it("empty and the whole vocabulary (any order, duplicates) are the SAME no-condition read", () => {
    expect(employmentTypesCondition([])).toBeUndefined();
    expect(
      employmentTypesCondition(["INTERN", "TEMPORARY", "CONTRACTOR", "PART_TIME", "FULL_TIME"]),
    ).toBeUndefined();
    expect(
      employmentTypesCondition([
        "FULL_TIME",
        "FULL_TIME",
        "PART_TIME",
        "CONTRACTOR",
        "TEMPORARY",
        "INTERN",
        "INTERN",
      ]),
    ).toBeUndefined();
  });

  it("a proper subset normalizes to the vocabulary's declared order without duplicates", () => {
    expect(employmentTypesCondition(["INTERN", "FULL_TIME"])).toEqual(["FULL_TIME", "INTERN"]);
    expect(employmentTypesCondition(["INTERN", "FULL_TIME", "INTERN"])).toEqual([
      "FULL_TIME",
      "INTERN",
    ]);
    expect(employmentTypesCondition(["PART_TIME"])).toEqual(["PART_TIME"]);
  });
});
