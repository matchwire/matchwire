import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CandidateProfile, candidateProfileSchema } from "./candidate";
import {
  annualSalaryFacetRow,
  assessCandidateAgainstPosting,
  type AssessmentReading,
  assessmentReading,
  type CandidatePostingAssessment,
  candidateSearchFacetsForPosting,
  desiredLocationFacetEntries,
} from "./candidate-assessment";
import { matchesCandidateSearchFacets } from "./candidate-facets";
import { type JobPosting, jobPostingSchema } from "./job";
import { OFFICE_FREQUENCY_LEVELS } from "./office-frequency";
import { REGION_CATALOG } from "./region-catalog";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "./version";

const posting = (overrides: Partial<JobPosting> = {}): JobPosting =>
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Room Fixture",
    description: "Comparison table fixture posting.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });

const profile = (overrides: Partial<CandidateProfile> = {}): CandidateProfile =>
  candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Taro Comparison" },
    ...overrides,
  });

const ENGINEER_ID = "00000000-0000-4000-8000-0000000000e1";
const DESIGNER_ID = "00000000-0000-4000-8000-0000000000d1";
const jobEngineer = { id: ENGINEER_ID, name: "Software engineer" } as const;
const jobDesigner = { id: DESIGNER_ID, name: "Designer" } as const;
const wantsEngineer = { id: ENGINEER_ID, name: "Software engineer" } as const;
const wantsDesigner = { id: DESIGNER_ID, name: "Designer" } as const;

describe("candidateSearchFacetsForPosting axis mapping", () => {
  it("maps occupation IDs to facets in order", () => {
    expect(
      candidateSearchFacetsForPosting(posting({ occupations: [jobEngineer, jobDesigner] }))
        .occupations,
    ).toEqual([ENGINEER_ID, DESIGNER_ID]);
  });

  it("unclassified postings omit the occupation axis", () => {
    expect(candidateSearchFacetsForPosting(posting()).occupations).toBeUndefined();
  });

  it("location includes the job region and its country", () => {
    expect(
      candidateSearchFacetsForPosting(posting({ jobLocation: "JP-13" })).desiredLocation,
    ).toEqual(["JP-13", "JP"]);
  });

  it("fully remote work from anywhere omits the location axis", () => {
    expect(
      candidateSearchFacetsForPosting(
        posting({
          jobLocation: "JP-13",
          remote: "full",
          applicantLocation: { type: "anywhere" },
        }),
      ).desiredLocation,
    ).toBeUndefined();
  });

  it("the facet vocabulary supports only jobLocation for fully remote work restricted to countries", () => {
    // The SQL market statement additionally ORs an EXISTS arm over the
    // preference countries; the facet vocabulary cannot express it, so the
    // mapping deliberately carries only the on-site arm.
    expect(
      candidateSearchFacetsForPosting(
        posting({
          jobLocation: "JP-13",
          remote: "full",
          applicantLocation: { type: "countries", countries: ["US"] },
        }),
      ).desiredLocation,
    ).toEqual(["JP-13", "JP"]);
  });

  it("missing jobLocation omits the location axis", () => {
    expect(candidateSearchFacetsForPosting(posting()).desiredLocation).toBeUndefined();
  });

  it("expands multiple sites into an ordered unique union of regions and countries", () => {
    expect(
      candidateSearchFacetsForPosting(posting({ jobLocations: ["JP-13", "JP-27"] }))
        .desiredLocation,
    ).toEqual(["JP-13", "JP", "JP-27"]);
  });

  it("expands a country to its code and REGION_CATALOG regions before applying facets", () => {
    const entries = candidateSearchFacetsForPosting(
      posting({ jobLocations: ["JP"] }),
    ).desiredLocation;
    expect(entries?.[0]).toBe("JP");
    expect(entries).toHaveLength(1 + (REGION_CATALOG.JP?.length ?? 0));
    expect(entries).toContain("JP-13");
    expect(entries).toContain("JP-47");
  });

  it("desiredLocationFacetEntries expands a single-item list like the legacy scalar", () => {
    expect(desiredLocationFacetEntries({ jobLocation: "JP-13" })).toEqual(
      desiredLocationFacetEntries({ jobLocations: ["JP-13"] }),
    );
    expect(desiredLocationFacetEntries({})).toEqual([]);
  });

  it("keeps yearly pay, multiplies monthly pay by twelve and repeats a lone bound", () => {
    expect(
      candidateSearchFacetsForPosting(
        posting({ baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 9_000_000 } }),
      ).desiredSalaries,
    ).toEqual([{ currency: "JPY", min: 6_000_000, max: 9_000_000 }]);
    expect(
      candidateSearchFacetsForPosting(
        posting({ baseSalary: { currency: "JPY", unit: "MONTH", min: 400_000, max: 500_000 } }),
      ).desiredSalaries,
    ).toEqual([{ currency: "JPY", min: 4_800_000, max: 6_000_000 }]);
    expect(
      candidateSearchFacetsForPosting(
        posting({ baseSalary: { currency: "JPY", unit: "YEAR", min: 8_000_000 } }),
      ).desiredSalaries,
    ).toEqual([{ currency: "JPY", min: 8_000_000, max: 8_000_000 }]);
  });

  it("omits salary for hourly, absent or unbounded pay", () => {
    expect(
      candidateSearchFacetsForPosting(
        posting({ baseSalary: { currency: "JPY", unit: "HOUR", min: 3_000 } }),
      ).desiredSalaries,
    ).toBeUndefined();
    expect(candidateSearchFacetsForPosting(posting()).desiredSalaries).toBeUndefined();
    expect(
      candidateSearchFacetsForPosting(posting({ baseSalary: { currency: "JPY", unit: "YEAR" } }))
        .desiredSalaries,
    ).toBeUndefined();
  });

  it("prefers officeFrequency, falls back to the implied remote range and skips the axis without either", () => {
    expect(
      candidateSearchFacetsForPosting(
        posting({
          officeFrequency: { min: "office_1_2_days", max: "office_3_4_days" },
          remote: "hybrid",
        }),
      ).officeFrequency,
    ).toEqual({ min: "office_1_2_days", max: "office_3_4_days" });
    expect(candidateSearchFacetsForPosting(posting({ remote: "full" })).officeFrequency).toEqual({
      min: "remote_only",
      max: "office_monthly",
    });
    expect(candidateSearchFacetsForPosting(posting({ remote: "hybrid" })).officeFrequency).toEqual({
      min: "office_monthly",
      max: "office_daily_remote_ok",
    });
    expect(candidateSearchFacetsForPosting(posting({ remote: "none" })).officeFrequency).toEqual({
      min: "office_daily",
      max: "office_daily",
    });
    expect(candidateSearchFacetsForPosting(posting()).officeFrequency).toBeUndefined();
  });

  it("maps declared employment to one facet and omits the key otherwise", () => {
    expect(
      candidateSearchFacetsForPosting(posting({ employmentType: "FULL_TIME" })).employmentTypes,
    ).toEqual(["FULL_TIME"]);
    expect(candidateSearchFacetsForPosting(posting()).employmentTypes).toBeUndefined();
  });
});

describe("assessCandidateAgainstPosting occupation match, outside, undeclared and unrestricted cases", () => {
  const table: readonly {
    label: string;
    profile: CandidateProfile;
    posting: JobPosting;
    expected: CandidatePostingAssessment["occupation"];
  }[] = [
    {
      label: "unclassified job means no condition",
      profile: profile({ desiredOccupations: [wantsEngineer] }),
      posting: posting(),
      expected: "no_condition",
    },
    {
      label: "overlapping IDs match",
      profile: profile({ desiredOccupations: [wantsEngineer] }),
      posting: posting({ occupations: [jobEngineer] }),
      expected: "match",
    },
    {
      label: "ID matches even without a reference name",
      profile: profile({ desiredOccupations: [{ id: ENGINEER_ID }] }),
      posting: posting({ occupations: [{ id: ENGINEER_ID }] }),
      expected: "match",
    },
    {
      label: "disjoint IDs fall outside",
      profile: profile({ desiredOccupations: [wantsDesigner] }),
      posting: posting({ occupations: [jobEngineer] }),
      expected: "outside",
    },
    {
      label:
        "absent occupation preferences appear as undeclared while the predicate still fails closed",
      profile: profile(),
      posting: posting({ occupations: [jobEngineer] }),
      expected: "not_declared",
    },
    {
      label: "an empty occupation preference list means no declaration",
      profile: profile({ desiredOccupations: [] }),
      posting: posting({ occupations: [jobEngineer] }),
      expected: "not_declared",
    },
  ];
  for (const row of table) {
    it(row.label, () => {
      expect(assessCandidateAgainstPosting(row.profile, row.posting).occupation).toBe(row.expected);
    });
  }
});

describe("assessCandidateAgainstPosting location inside, outside, undeclared and unrestricted cases", () => {
  it("accepts matching regions and countries, marks absent preferences undeclared while failing closed and treats anywhere as unrestricted", () => {
    const jobInTokyo = posting({ jobLocation: "JP-13" });
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["JP-13"] }), jobInTokyo).location,
    ).toBe("inside");
    // A whole-country preference matches the posting's country component.
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["JP"] }), jobInTokyo).location,
    ).toBe("inside");
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["US"] }), jobInTokyo).location,
    ).toBe("outside");
    expect(assessCandidateAgainstPosting(profile(), jobInTokyo).location).toBe("not_declared");
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredLocations: ["US"] }),
        posting({ jobLocation: "JP-13", remote: "full", applicantLocation: { type: "anywhere" } }),
      ).location,
    ).toBe("no_condition");
    expect(assessCandidateAgainstPosting(profile(), posting()).location).toBe("no_condition");
  });

  it("assesses multiple sites and country-wide postings through normalized lists", () => {
    const multiSite = posting({ jobLocations: ["JP-13", "JP-27"] });
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["JP-27"] }), multiSite).location,
    ).toBe("inside");
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["JP-01"] }), multiSite).location,
    ).toBe("outside");
    const anywhereInJapan = posting({ jobLocations: ["JP"] });
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["JP-13"] }), anywhereInJapan)
        .location,
    ).toBe("inside");
    expect(
      assessCandidateAgainstPosting(profile({ desiredLocations: ["US"] }), anywhereInJapan)
        .location,
    ).toBe("outside");
  });
});

describe("assessCandidateAgainstPosting salary ranges, missing currency, undeclared and unrestricted cases", () => {
  const jpyJob = posting({
    baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 9_000_000 },
  });

  it("reports overlapping ranges inside and disjoint ranges outside for each currency", () => {
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }] }),
        jpyJob,
      ).salary,
    ).toBe("inside");
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredSalaries: [{ currency: "JPY", min: 10_000_000, unit: "YEAR" }] }),
        jpyJob,
      ).salary,
    ).toBe("outside");
  });

  it("distinguishes missing currency rows from undeclared salary while permitting both", () => {
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredSalaries: [{ currency: "USD", min: 100_000, unit: "YEAR" }] }),
        jpyJob,
      ).salary,
    ).toBe("no_row_for_currency");
    expect(assessCandidateAgainstPosting(profile(), jpyJob).salary).toBe("not_declared");
    // The empty list is a stored spelling of the same zero-row state.
    expect(assessCandidateAgainstPosting(profile({ desiredSalaries: [] }), jpyJob).salary).toBe(
      "not_declared",
    );
  });

  it("treats undisclosed and hourly pay as unrestricted", () => {
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }] }),
        posting(),
      ).salary,
    ).toBe("no_condition");
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }] }),
        posting({ baseSalary: { currency: "JPY", unit: "HOUR", min: 3_000 } }),
      ).salary,
    ).toBe("no_condition");
  });
});

describe("assessCandidateAgainstPosting office attendance overlap and unrestricted cases", () => {
  const officeJob = posting({ officeFrequency: { min: "office_3_4_days", max: "office_daily" } });

  it("reports intersecting ranges inside and disjoint ranges outside", () => {
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredOfficeFrequency: { min: "office_1_2_days", max: "office_3_4_days" } }),
        officeJob,
      ).workstyle,
    ).toBe("inside");
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredOfficeFrequency: { min: "remote_only", max: "office_monthly" } }),
        officeJob,
      ).workstyle,
    ).toBe("outside");
  });

  it("marks absent candidate preferences undeclared even though the predicate permits them", () => {
    expect(assessCandidateAgainstPosting(profile(), officeJob).workstyle).toBe("not_declared");
  });

  it("treats two absent posting fields as unrestricted and infers ranges from remote alone", () => {
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredOfficeFrequency: { min: "remote_only", max: "remote_only" } }),
        posting(),
      ).workstyle,
    ).toBe("no_condition");
    expect(
      assessCandidateAgainstPosting(
        profile({ desiredOfficeFrequency: { min: "remote_only", max: "remote_only" } }),
        posting({ remote: "none" }),
      ).workstyle,
    ).toBe("outside");
  });
});

describe("assessCandidateAgainstPosting employment reverses roles so the job declares and the candidate sets conditions", () => {
  const fullTimeJob = posting({ employmentType: "FULL_TIME" });
  const table: readonly {
    label: string;
    profile: CandidateProfile;
    posting: JobPosting;
    expected: CandidatePostingAssessment["employment"];
  }[] = [
    {
      label: "an omitted employmentType facet means the posting is undeclared",
      profile: profile({ desiredEmploymentTypes: ["FULL_TIME"] }),
      posting: posting(),
      expected: "not_declared",
    },
    {
      label: "absent desiredEmploymentTypes impose no condition",
      profile: profile(),
      posting: fullTimeJob,
      expected: "no_condition",
    },
    {
      label:
        "an invalid raw empty desiredEmploymentTypes list falls outside just as the predicate does",
      profile: { ...profile(), desiredEmploymentTypes: [] },
      posting: fullTimeJob,
      expected: "outside",
    },
    {
      label: "the preferred list includes the job type and matches",
      profile: profile({ desiredEmploymentTypes: ["CONTRACTOR", "FULL_TIME"] }),
      posting: fullTimeJob,
      expected: "match",
    },
    {
      label: "an excluded type falls outside",
      profile: profile({ desiredEmploymentTypes: ["CONTRACTOR", "INTERN"] }),
      posting: fullTimeJob,
      expected: "outside",
    },
  ];
  for (const row of table) {
    it(row.label, () => {
      expect(assessCandidateAgainstPosting(row.profile, row.posting).employment).toBe(row.expected);
    });
  }

  it("missing desiredEmploymentTypes defaults to no condition", () => {
    const { desiredEmploymentTypes: _absent, ...rest } = profile({
      desiredEmploymentTypes: ["INTERN"],
    });
    expect(assessCandidateAgainstPosting(rest, fullTimeJob).employment).toBe("no_condition");
  });
});

// Missing salary and work preferences allow a match. Missing occupation or location rules it
// out.

function officeRange(a: number, b: number) {
  return {
    min: OFFICE_FREQUENCY_LEVELS[Math.min(a, b)],
    max: OFFICE_FREQUENCY_LEVELS[Math.max(a, b)],
  };
}

const officeRangeArb = fc
  .tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 5 }))
  .map(([a, b]) => officeRange(a, b));

const salaryBoundsArb = fc
  .tuple(
    fc.integer({ min: 0, max: 20 }).map((n) => n * 1_000_000),
    fc.integer({ min: 0, max: 20 }).map((n) => n * 1_000_000),
  )
  .map(([a, b]) => ({ min: Math.min(a, b), max: Math.max(a, b) }));

const profileArb: fc.Arbitrary<CandidateProfile> = fc
  .record(
    {
      desiredOccupations: fc.option(
        fc.uniqueArray(fc.constantFrom(wantsEngineer, wantsDesigner, { id: ENGINEER_ID }), {
          maxLength: 3,
          selector: (entry) => entry.id,
        }),
        { nil: undefined },
      ),
      desiredLocations: fc.option(
        fc.uniqueArray(fc.constantFrom("JP-13", "JP", "US", "JP-27"), {
          minLength: 1,
          maxLength: 3,
        }),
        { nil: undefined },
      ),
      desiredSalaries: fc.option(
        fc
          .tuple(fc.constantFrom("JPY", "USD"), salaryBoundsArb, fc.boolean())
          .map(([currency, bounds, hasMax]) => [
            {
              currency,
              min: bounds.min,
              ...(hasMax ? { max: bounds.max } : {}),
              unit: "YEAR" as const,
            },
          ]),
        { nil: undefined },
      ),
      desiredOfficeFrequency: fc.option(officeRangeArb, { nil: undefined }),
      desiredEmploymentTypes: fc.option(
        fc.uniqueArray(fc.constantFrom("FULL_TIME", "CONTRACTOR", "INTERN" as const), {
          minLength: 1,
          maxLength: 2,
        }),
        { nil: undefined },
      ),
    },
    { requiredKeys: [] },
  )
  .map((fields) =>
    profile(
      Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ) as Partial<CandidateProfile>,
    ),
  );

const postingArb: fc.Arbitrary<JobPosting> = fc
  .record(
    {
      occupations: fc.option(
        fc.constantFrom([jobEngineer], [jobDesigner], [jobEngineer, jobDesigner]),
        { nil: undefined },
      ),
      jobLocation: fc.option(fc.constantFrom("JP-13", "JP-27"), { nil: undefined }),
      remote: fc.option(fc.constantFrom("full", "hybrid", "none"), { nil: undefined }),
      applicantLocation: fc.option(
        fc.constantFrom(
          { type: "anywhere" } as const,
          { type: "countries", countries: ["US"] } as const,
        ),
        { nil: undefined },
      ),
      officeFrequency: fc.option(officeRangeArb, { nil: undefined }),
      employmentType: fc.option(fc.constantFrom("FULL_TIME", "PART_TIME", "CONTRACTOR" as const), {
        nil: undefined,
      }),
      baseSalary: fc.option(
        fc
          .tuple(
            fc.constantFrom("JPY", "USD"),
            fc.constantFrom("YEAR", "MONTH", "HOUR"),
            salaryBoundsArb,
            fc.constantFrom<"both" | "min" | "max">("both", "min", "max"),
          )
          .map(([currency, unit, bounds, sides]) => ({
            currency,
            unit,
            ...(sides !== "max" ? { min: bounds.min } : {}),
            ...(sides !== "min" ? { max: bounds.max } : {}),
          })),
        { nil: undefined },
      ),
    },
    { requiredKeys: [] },
  )
  .map((fields) =>
    posting(
      Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ) as Partial<JobPosting>,
    ),
  );

describe("search passes exactly when no axis is outside and no strict axis is undeclared", () => {
  it("axes compose to the search predicate over the mapped facets (fixed seed)", () => {
    fc.assert(
      fc.property(profileArb, postingArb, (candidate, job) => {
        const assessment = assessCandidateAgainstPosting(candidate, job);
        const admitted = matchesCandidateSearchFacets(
          candidate,
          candidateSearchFacetsForPosting(job),
        );
        // The per-axis exclusion table: "outside" excludes on every axis;
        // "not_declared" excludes ONLY on the fail-closed predicate axes
        // (occupation, location) — salary/workstyle unknowns pass the count,
        // and employment's "not_declared" is the facet-ABSENT side (the
        // posting's silence), so it never blocks the admit either.
        const excluded =
          Object.values(assessment).some((verdict) => verdict === "outside") ||
          assessment.occupation === "not_declared" ||
          assessment.location === "not_declared";
        expect(!excluded).toBe(admitted);
      }),
      { seed: 20260759, numRuns: 300 },
    );
  });
});

describe("annualSalaryFacetRow — the posting-side row the fit count sends", () => {
  it("property: a both-bounds JPY×YEAR offer projects one JPY row, and the facet fold reads it against the candidate's JPY row", () => {
    fc.assert(
      fc.property(salaryBoundsArb, salaryBoundsArb, fc.boolean(), (offer, wants, hasMax) => {
        const job = posting({
          baseSalary: { currency: "JPY", unit: "YEAR", min: offer.min, max: offer.max },
        });
        const candidate = profile({
          desiredSalaries: [
            {
              currency: "JPY",
              min: wants.min,
              ...(hasMax ? { max: wants.max } : {}),
              unit: "YEAR",
            },
          ],
        });
        const row = annualSalaryFacetRow(job.baseSalary);
        if (row === undefined) throw new Error("a both-bounds JPY YEAR offer must project a row");
        expect(row).toEqual({ currency: "JPY", min: offer.min, max: offer.max });
        // The facet overlap: candidate [min, max ?? min] × offer [min, max].
        const high = hasMax ? wants.max : wants.min;
        expect(matchesCandidateSearchFacets(candidate, { desiredSalaries: [row] })).toBe(
          high >= offer.min && wants.min <= offer.max,
        );
      }),
      { seed: 20261543, numRuns: 300 },
    );
  });
});

describe("assessmentReading overall verdict", () => {
  const OCCUPATION_VERDICTS = ["no_condition", "not_declared", "match", "outside"] as const;
  const LOCATION_VERDICTS = ["no_condition", "not_declared", "inside", "outside"] as const;
  const SALARY_VERDICTS = [
    "no_condition",
    "not_declared",
    "no_row_for_currency",
    "inside",
    "outside",
  ] as const;
  const WORKSTYLE_VERDICTS = ["no_condition", "not_declared", "inside", "outside"] as const;
  const EMPLOYMENT_VERDICTS = ["no_condition", "not_declared", "match", "outside"] as const;

  /** The spec table restated independently of the implementation (R1). */
  const expected = (assessment: CandidatePostingAssessment): AssessmentReading => {
    const verdicts = Object.values(assessment);
    if (verdicts.includes("outside")) return "weak";
    if (verdicts.includes("not_declared") || verdicts.includes("no_row_for_currency")) {
      return "even";
    }
    if (verdicts.every((verdict) => verdict === "no_condition")) return "even";
    return "positive";
  };

  it("maps representative rows to all three verdicts", () => {
    // ∃outside → weak, even over everything else.
    expect(
      assessmentReading({
        occupation: "match",
        location: "inside",
        salary: "outside",
        workstyle: "inside",
        employment: "match",
      }),
    ).toBe("weak");
    expect(
      assessmentReading({
        occupation: "match",
        location: "inside",
        salary: "inside",
        workstyle: "not_declared",
        employment: "match",
      }),
    ).toBe("even");
    // A currency mismatch prevents comparison and yields even.
    expect(
      assessmentReading({
        occupation: "match",
        location: "inside",
        salary: "no_row_for_currency",
        workstyle: "inside",
        employment: "match",
      }),
    ).toBe("even");
    // No comparable axes yield even. A vacuous match cannot be positive.
    expect(
      assessmentReading({
        occupation: "no_condition",
        location: "no_condition",
        salary: "no_condition",
        workstyle: "no_condition",
        employment: "no_condition",
      }),
    ).toBe("even");
    // One genuine match yields positive even with some no_condition axes.
    expect(
      assessmentReading({
        occupation: "no_condition",
        location: "inside",
        salary: "no_condition",
        workstyle: "no_condition",
        employment: "no_condition",
      }),
    ).toBe("positive");
    // The same fold rule applies when only the job omits employment type (R4).
    // That room cannot reach positive.
    expect(
      assessmentReading({
        occupation: "match",
        location: "inside",
        salary: "inside",
        workstyle: "inside",
        employment: "not_declared",
      }),
    ).toBe("even");
  });

  it("all five-axis combinations yield weak for any outside, otherwise even for missing declarations, missing currencies or all unrestricted, otherwise positive", () => {
    let comboCount = 0;
    for (const occupation of OCCUPATION_VERDICTS) {
      for (const location of LOCATION_VERDICTS) {
        for (const salary of SALARY_VERDICTS) {
          for (const workstyle of WORKSTYLE_VERDICTS) {
            for (const employment of EMPLOYMENT_VERDICTS) {
              const assessment = { occupation, location, salary, workstyle, employment };
              comboCount += 1;
              expect(
                assessmentReading(assessment),
                `(${occupation}, ${location}, ${salary}, ${workstyle}, ${employment})`,
              ).toBe(expected(assessment));
            }
          }
        }
      }
    }
    // 4 × 4 × 5 × 4 × 4 — the whole domain, no sampling.
    expect(comboCount).toBe(1280);
  });
});
