import { describe, expect, it } from "vitest";
import type { JobPosting } from "./job";
import {
  jobSkillsWithinFacet,
  matchesJobSearchFacets,
  jobSearchFacetsSchema,
  jobSearchHitSchema,
  occupationsWithinFacet,
  onSiteWithinLocations,
  remoteWithinOfficeModes,
  salaryWithinFacet,
} from "./job-search";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";
import { JOB_POSTING_VERSION } from "./version";

/**
 * The job-search facet and hit contracts parse valid values and reject
 * unknown keys. The salary arm is
 * the TS mirror of the `jobWithinDesiredSalaries` matching table
 * (undisclosed/hourly/other-currency = INCLUDED), the location arm carries
 * `jobWithinDesiredLocations`' remote reach, and the occupation/office-mode
 * arms mirror `jobWithinDesiredOccupations` / `jobWithinOfficeModes`
 * (unclassified = OUT / undisclosed remote = IN). The SQL ≡ TS pin itself is
 * the predicate-alignment db-int suite (`packages/db`).
 */

const JOB_ID = "6f3c9a52-0f2f-4a44-9d84-7f6d9be3e6a1";

function posting(overrides: Partial<JobPosting> = {}): JobPosting {
  return {
    schemaVersion: JOB_POSTING_VERSION,
    title: "Data Platform Engineer",
    description: "Build the data platform.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  };
}

const jpy6m = { currency: "JPY", min: 6_000_000 };

const ENGINEER_ID = "00000000-0000-4000-8000-0000000000e1";
const DESIGNER_ID = "00000000-0000-4000-8000-0000000000d1";

const engineer = { id: ENGINEER_ID, name: "Software engineer" } as const;
const designer = { id: DESIGNER_ID, name: "Designer" } as const;

describe("jobSearchFacetsSchema", () => {
  it("parses a fully-populated facet filter", () => {
    const facets = {
      employmentType: ["FULL_TIME", "CONTRACTOR"],
      jobLocation: ["JP-13", "JP-27"],
      minBaseSalary: jpy6m,
      occupations: [ENGINEER_ID, DESIGNER_ID],
      officeModes: ["none", "hybrid"],
    };
    expect(jobSearchFacetsSchema.parse(facets)).toEqual(facets);
  });

  it("parses the empty filter (every facet absent = no constraint)", () => {
    expect(jobSearchFacetsSchema.parse({})).toEqual({});
  });

  it("rejects unknown keys (strict)", () => {
    expect(jobSearchFacetsSchema.safeParse({ keyword: "python" }).success).toBe(false);
  });

  it("rejects out-of-vocabulary employment types and malformed region codes", () => {
    expect(jobSearchFacetsSchema.safeParse({ employmentType: ["FREELANCE"] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ jobLocation: ["tokyo"] }).success).toBe(false);
  });

  it("rejects empty facet arrays (a match-nothing filter is a caller bug)", () => {
    expect(jobSearchFacetsSchema.safeParse({ employmentType: [] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ jobLocation: [] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ occupations: [] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ officeModes: [] }).success).toBe(false);
  });

  it("rejects non-URL occupation entries and out-of-vocabulary office modes", () => {
    expect(jobSearchFacetsSchema.safeParse({ occupations: ["engineer"] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ officeModes: ["remote"] }).success).toBe(false);
  });

  it("rejects the legacy scalar minBaseSalary instead of silently reinterpreting it", () => {
    expect(jobSearchFacetsSchema.safeParse({ minBaseSalary: 6_000_000 }).success).toBe(false);
  });

  it("skills: parses a term list (trimmed) and rejects an empty list, a blank term and an over-ceiling term", () => {
    expect(jobSearchFacetsSchema.parse({ skills: ["Go", " Kubernetes "] })).toEqual({
      skills: ["Go", "Kubernetes"],
    });
    expect(jobSearchFacetsSchema.safeParse({ skills: [] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ skills: [" "] }).success).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ skills: ["Go", ""] }).success).toBe(false);
    expect(
      jobSearchFacetsSchema.safeParse({ skills: ["x".repeat(STRING_SHORT_MAX_LENGTH + 1)] })
        .success,
    ).toBe(false);
    expect(jobSearchFacetsSchema.safeParse({ skills: "Go" }).success).toBe(false);
  });

  it("accepts ISO 3166-1 country jobLocation entries alongside regions", () => {
    const facets = { jobLocation: ["JP", "US-CA"] };
    expect(jobSearchFacetsSchema.parse(facets)).toEqual(facets);
    expect(jobSearchFacetsSchema.safeParse({ jobLocation: ["jp"] }).success).toBe(false);
  });

  it("parses minBaseSalaries rows and rejects duplicates or empty lists", () => {
    const facets = {
      minBaseSalaries: [
        { currency: "JPY", min: 6_000_000 },
        { currency: "USD", min: 100_000 },
      ],
    };
    expect(jobSearchFacetsSchema.parse(facets)).toEqual(facets);
    expect(jobSearchFacetsSchema.safeParse({ minBaseSalaries: [] }).success).toBe(false);
    expect(
      jobSearchFacetsSchema.safeParse({
        minBaseSalaries: [
          { currency: "JPY", min: 1 },
          { currency: "JPY", min: 2 },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects a malformed minBaseSalary object (currency case, negative/float min, extra keys)", () => {
    expect(
      jobSearchFacetsSchema.safeParse({ minBaseSalary: { currency: "jpy", min: 1 } }).success,
    ).toBe(false);
    expect(
      jobSearchFacetsSchema.safeParse({ minBaseSalary: { currency: "JPY", min: -1 } }).success,
    ).toBe(false);
    expect(
      jobSearchFacetsSchema.safeParse({ minBaseSalary: { currency: "JPY", min: 1.5 } }).success,
    ).toBe(false);
    expect(
      jobSearchFacetsSchema.safeParse({
        minBaseSalary: { currency: "JPY", min: 1, unit: "YEAR" },
      }).success,
    ).toBe(false);
  });
});

describe("jobSearchHitSchema", () => {
  const hit = {
    jobId: JOB_ID,
    job: posting(),
    score: 0.62,
    snippet: "Build the data platform.",
  };

  it("parses a valid hit", () => {
    expect(jobSearchHitSchema.parse(hit)).toEqual(hit);
  });

  it("rejects unknown keys (strict)", () => {
    expect(jobSearchHitSchema.safeParse({ ...hit, rank: 0 }).success).toBe(false);
  });

  it("rejects out-of-range scores: 0 is not a match, above 1 is not a similarity", () => {
    expect(jobSearchHitSchema.safeParse({ ...hit, score: 0 }).success).toBe(false);
    expect(jobSearchHitSchema.safeParse({ ...hit, score: 1.01 }).success).toBe(false);
    expect(jobSearchHitSchema.parse({ ...hit, score: 1 }).score).toBe(1);
  });

  it("rejects a non-uuid jobId and an empty snippet", () => {
    expect(jobSearchHitSchema.safeParse({ ...hit, jobId: "job-1" }).success).toBe(false);
    expect(jobSearchHitSchema.safeParse({ ...hit, snippet: "" }).success).toBe(false);
  });
});

describe("salaryWithinFacet — the TS mirror of jobWithinDesiredSalaries", () => {
  it("undisclosed baseSalary passes because no comparable value exists", () => {
    expect(salaryWithinFacet(undefined, jpy6m)).toBe(true);
  });

  it("min+max both absent (currency-only range) is within", () => {
    expect(salaryWithinFacet({ currency: "JPY", unit: "YEAR" }, jpy6m)).toBe(true);
  });

  it("an HOUR posting is always within (annualizing needs a working-hours assumption)", () => {
    expect(
      salaryWithinFacet({ currency: "JPY", min: 1_000, max: 2_000, unit: "HOUR" }, jpy6m),
    ).toBe(true);
  });

  it("another currency is within — no condition for that currency, never converted", () => {
    expect(salaryWithinFacet({ currency: "USD", min: 1, max: 2, unit: "YEAR" }, jpy6m)).toBe(true);
  });

  it("same currency, YEAR: (max ?? min) >= facet.min", () => {
    expect(
      salaryWithinFacet({ currency: "JPY", min: 4_000_000, max: 6_000_000, unit: "YEAR" }, jpy6m),
    ).toBe(true);
    expect(
      salaryWithinFacet({ currency: "JPY", min: 4_000_000, max: 5_999_999, unit: "YEAR" }, jpy6m),
    ).toBe(false);
    // No max: the lower bound stands in (COALESCE(max, min)).
    expect(salaryWithinFacet({ currency: "JPY", min: 6_000_000, unit: "YEAR" }, jpy6m)).toBe(true);
    expect(salaryWithinFacet({ currency: "JPY", min: 5_999_999, unit: "YEAR" }, jpy6m)).toBe(false);
  });

  it("same currency, MONTH: annualizes ×12 before comparing", () => {
    expect(
      salaryWithinFacet({ currency: "JPY", min: 400_000, max: 500_000, unit: "MONTH" }, jpy6m),
    ).toBe(true);
    expect(
      salaryWithinFacet({ currency: "JPY", min: 350_000, max: 400_000, unit: "MONTH" }, jpy6m),
    ).toBe(false);
    // min-only fallback under ×12 (COALESCE(max, min) BEFORE annualizing).
    expect(salaryWithinFacet({ currency: "JPY", min: 500_000, unit: "MONTH" }, jpy6m)).toBe(true);
    expect(salaryWithinFacet({ currency: "JPY", min: 499_999, unit: "MONTH" }, jpy6m)).toBe(false);
  });
});

describe("occupationsWithinFacet — the TS mirror of jobWithinDesiredOccupations", () => {
  it("an entry whose number is in the facet is within", () => {
    expect(occupationsWithinFacet([engineer], [ENGINEER_ID])).toBe(true);
    expect(occupationsWithinFacet([engineer], [DESIGNER_ID, ENGINEER_ID])).toBe(true);
    expect(occupationsWithinFacet([designer, engineer], [ENGINEER_ID])).toBe(true);
  });

  it("occupations ABSENT (unclassified) is OUT — honest on the LOW side, the OPPOSITE polarity of salary's 'no comparable value = included'", () => {
    expect(occupationsWithinFacet(undefined, [ENGINEER_ID])).toBe(false);
  });

  it("entries with no number in the facet are OUT", () => {
    expect(occupationsWithinFacet([engineer], [DESIGNER_ID])).toBe(false);
    expect(occupationsWithinFacet([designer, engineer], [])).toBe(false);
  });

  it("the number alone decides — a reference without a name matches, a name never does", () => {
    expect(occupationsWithinFacet([{ id: ENGINEER_ID }], [ENGINEER_ID])).toBe(true);
    expect(
      occupationsWithinFacet([{ id: DESIGNER_ID, name: "Software engineer" }], [ENGINEER_ID]),
    ).toBe(false);
  });
});

describe("remoteWithinOfficeModes — the TS mirror of jobWithinOfficeModes", () => {
  it("includes undisclosed remote because an absent axis carries no constraint", () => {
    expect(remoteWithinOfficeModes(undefined, ["none"])).toBe(true);
    expect(remoteWithinOfficeModes(undefined, ["full"])).toBe(true);
  });

  it("a disclosed mode must be one of the accepted values", () => {
    expect(remoteWithinOfficeModes("none", ["none", "hybrid"])).toBe(true);
    expect(remoteWithinOfficeModes("hybrid", ["none", "hybrid"])).toBe(true);
    expect(remoteWithinOfficeModes("full", ["none", "hybrid"])).toBe(false);
    expect(remoteWithinOfficeModes("none", ["full"])).toBe(false);
  });
});

describe("jobSkillsWithinFacet — the TS mirror of jobWithinSkills (ADR-0242)", () => {
  const preferred = (name: string) => ({ name, necessity: "preferred" as const });
  const required = (name: string) => ({ name, necessity: "required" as const });

  it("a posting listing nothing (both lists absent) is OUT — the occupation facet's low-side polarity", () => {
    expect(jobSkillsWithinFacet({}, ["Go"])).toBe(false);
    expect(jobSkillsWithinFacet({ skills: [] }, ["Go"])).toBe(false);
  });

  it("reads the flat list and skillRequirements alike — required AND preferred count", () => {
    expect(jobSkillsWithinFacet({ skills: ["Go"] }, ["Go"])).toBe(true);
    expect(jobSkillsWithinFacet({ skillRequirements: [required("Go")] }, ["Go"])).toBe(true);
    expect(jobSkillsWithinFacet({ skillRequirements: [preferred("Go")] }, ["Go"])).toBe(true);
    expect(jobSkillsWithinFacet({ skills: ["Rust"] }, ["Go"])).toBe(false);
  });

  it("ALL-OF: every named term must be listed, across both lists", () => {
    const both = { skills: ["Go"], skillRequirements: [preferred("Kubernetes")] };
    expect(jobSkillsWithinFacet(both, ["Go", "Kubernetes"])).toBe(true);
    expect(jobSkillsWithinFacet({ skills: ["Go"] }, ["Go", "Kubernetes"])).toBe(false);
    expect(jobSkillsWithinFacet({ skills: ["Kubernetes"] }, ["Go", "Kubernetes"])).toBe(false);
    expect(jobSkillsWithinFacet(both, ["Go", "Fortran"])).toBe(false);
  });

  it("normalized-exact: width, case, whitespace and katakana/hiragana fold on both sides", () => {
    for (const term of ["ＧＯ", "go", "G o", "ｇｏ"]) {
      expect(jobSkillsWithinFacet({ skills: ["Go"] }, [term]), term).toBe(true);
    }
    expect(jobSkillsWithinFacet({ skills: ["パイソン"] }, ["ぱいそん"])).toBe(true);
    expect(jobSkillsWithinFacet({ skills: ["パイソン"] }, ["ﾊﾟｲｿﾝ"])).toBe(true);
    expect(jobSkillsWithinFacet({ skills: ["ｇｏ"] }, ["Go"])).toBe(true);
  });

  it('never a substring: "Go" is not "Google" in either direction', () => {
    expect(jobSkillsWithinFacet({ skills: ["Google"] }, ["Go"])).toBe(false);
    expect(jobSkillsWithinFacet({ skills: ["Go"] }, ["Google"])).toBe(false);
  });
});

describe("matchesJobSearchFacets", () => {
  it("absent facets constrain nothing", () => {
    expect(matchesJobSearchFacets(posting(), {})).toBe(true);
  });

  it("skills delegates to jobSkillsWithinFacet: all-of over the listed names, skill-less postings out", () => {
    const job = posting({
      skills: ["Go"],
      skillRequirements: [{ name: "Kubernetes", necessity: "preferred" }],
    });
    expect(matchesJobSearchFacets(job, { skills: ["go", "kubernetes"] })).toBe(true);
    expect(matchesJobSearchFacets(job, { skills: ["Go", "Rust"] })).toBe(false);
    expect(matchesJobSearchFacets(posting(), { skills: ["Go"] })).toBe(false);
    expect(matchesJobSearchFacets(posting({ skills: ["Google"] }), { skills: ["Go"] })).toBe(false);
  });

  it("employmentType: posting value must be in the provided list (present-and-matches)", () => {
    const full = posting({ employmentType: "FULL_TIME" });
    expect(matchesJobSearchFacets(full, { employmentType: ["FULL_TIME", "PART_TIME"] })).toBe(true);
    expect(matchesJobSearchFacets(full, { employmentType: ["CONTRACTOR"] })).toBe(false);
    expect(matchesJobSearchFacets(posting(), { employmentType: ["FULL_TIME"] })).toBe(false);
  });

  it("jobLocation: an on-site posting matches by region equality", () => {
    const tokyo = posting({ jobLocation: "JP-13" });
    expect(matchesJobSearchFacets(tokyo, { jobLocation: ["JP-13"] })).toBe(true);
    expect(matchesJobSearchFacets(tokyo, { jobLocation: ["JP-27"] })).toBe(false);
  });

  it("matches every region under a country jobLocation entry by prefix", () => {
    const tokyo = posting({ jobLocation: "JP-13" });
    const california = posting({ jobLocation: "US-CA" });
    expect(matchesJobSearchFacets(tokyo, { jobLocation: ["JP"] })).toBe(true);
    expect(matchesJobSearchFacets(california, { jobLocation: ["JP"] })).toBe(false);
    expect(matchesJobSearchFacets(california, { jobLocation: ["JP", "US-CA"] })).toBe(true);
    // The helper itself: an undisclosed location (empty read-through list)
    // never matches on-site.
    expect(onSiteWithinLocations([], ["JP"])).toBe(false);
    expect(onSiteWithinLocations(["JP-13"], ["JP-13"])).toBe(true);
    expect(onSiteWithinLocations(["JP-13"], ["US"])).toBe(false);
  });

  it("onSiteWithinLocations: symmetric list∩list overlap", () => {
    // Region×region equality across lists — any overlapping pair suffices.
    expect(onSiteWithinLocations(["JP-13", "JP-27"], ["JP-27"])).toBe(true);
    expect(onSiteWithinLocations(["JP-13", "JP-27"], ["JP-01"])).toBe(false);
    // A posting COUNTRY entry contains any desired region of that country.
    expect(onSiteWithinLocations(["JP"], ["JP-13"])).toBe(true);
    expect(onSiteWithinLocations(["JP"], ["US-CA"])).toBe(false);
    // Country×country equality; region entries never equal a country code.
    expect(onSiteWithinLocations(["JP"], ["JP"])).toBe(true);
    expect(onSiteWithinLocations(["JP-13"], ["US"])).toBe(false);
    expect(onSiteWithinLocations(["JP-13"], ["JP"])).toBe(true);
  });

  it("jobLocation facet reads the plural list through jobLocationsOf", () => {
    const multi = posting({ jobLocations: ["JP-13", "JP-27"] });
    expect(matchesJobSearchFacets(multi, { jobLocation: ["JP-27"] })).toBe(true);
    expect(matchesJobSearchFacets(multi, { jobLocation: ["JP-01"] })).toBe(false);
    const anywhereInJapan = posting({ jobLocations: ["JP"] });
    expect(matchesJobSearchFacets(anywhereInJapan, { jobLocation: ["JP-13"] })).toBe(true);
    expect(matchesJobSearchFacets(anywhereInJapan, { jobLocation: ["US"] })).toBe(false);
  });

  it("lets a country jobLocation entry reach full-remote postings open to that country", () => {
    const jpOpen = posting({
      remote: "full",
      applicantLocation: { type: "countries", countries: ["JP"] },
    });
    expect(matchesJobSearchFacets(jpOpen, { jobLocation: ["JP"] })).toBe(true);
    expect(matchesJobSearchFacets(jpOpen, { jobLocation: ["US"] })).toBe(false);
  });

  it("matches any region for full-remote postings open anywhere", () => {
    const remote = posting({ remote: "full", applicantLocation: { type: "anywhere" } });
    expect(matchesJobSearchFacets(remote, { jobLocation: ["JP-13"] })).toBe(true);
  });

  it("jobLocation remote arm: full-remote × countries matches by the region's country", () => {
    const jpOpen = posting({
      remote: "full",
      applicantLocation: { type: "countries", countries: ["JP", "SG"] },
    });
    const usOnly = posting({
      remote: "full",
      applicantLocation: { type: "countries", countries: ["US"] },
    });
    expect(matchesJobSearchFacets(jpOpen, { jobLocation: ["JP-13"] })).toBe(true);
    expect(matchesJobSearchFacets(usOnly, { jobLocation: ["JP-13"] })).toBe(false);
  });

  it("jobLocation remote arm is fail-closed: applicantLocation ABSENT or remote ≠ full never matches", () => {
    expect(matchesJobSearchFacets(posting({ remote: "full" }), { jobLocation: ["JP-13"] })).toBe(
      false,
    );
    expect(
      matchesJobSearchFacets(
        posting({
          remote: "hybrid",
          applicantLocation: { type: "anywhere" },
          jobLocation: "US-CA",
        }),
        { jobLocation: ["JP-13"] },
      ),
    ).toBe(false);
    expect(matchesJobSearchFacets(posting(), { jobLocation: ["JP-13"] })).toBe(false);
  });

  it("minBaseSalary delegates to the salary table and includes undisclosed or other-currency postings", () => {
    expect(matchesJobSearchFacets(posting(), { minBaseSalary: jpy6m })).toBe(true);
    expect(
      matchesJobSearchFacets(
        posting({ baseSalary: { currency: "USD", min: 1, max: 2, unit: "YEAR" } }),
        { minBaseSalary: jpy6m },
      ),
    ).toBe(true);
    expect(
      matchesJobSearchFacets(
        posting({ baseSalary: { currency: "JPY", min: 4_000_000, max: 5_000_000, unit: "YEAR" } }),
        { minBaseSalary: jpy6m },
      ),
    ).toBe(false);
  });

  it("conjoins minBaseSalaries per-currency rows using jobWithinDesiredSalaries semantics", () => {
    const rows = [
      { currency: "JPY", min: 6_000_000 },
      { currency: "USD", min: 100_000 },
    ];
    // Undisclosed pay: within every row.
    expect(matchesJobSearchFacets(posting(), { minBaseSalaries: rows })).toBe(true);
    // A JPY posting reaching the JPY row is within (the USD row states no condition for it).
    expect(
      matchesJobSearchFacets(
        posting({ baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" } }),
        { minBaseSalaries: rows },
      ),
    ).toBe(true);
    // A JPY posting below the JPY row fails that row.
    expect(
      matchesJobSearchFacets(
        posting({ baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" } }),
        { minBaseSalaries: rows },
      ),
    ).toBe(false);
    // A USD posting below the USD row fails even though the JPY row is satisfied.
    expect(
      matchesJobSearchFacets(
        posting({ baseSalary: { currency: "USD", min: 50_000, unit: "YEAR" } }),
        { minBaseSalaries: rows },
      ),
    ).toBe(false);
    // A third-currency posting is within — no row states a condition for it.
    expect(
      matchesJobSearchFacets(posting({ baseSalary: { currency: "EUR", min: 1, unit: "YEAR" } }), {
        minBaseSalaries: rows,
      }),
    ).toBe(true);
  });

  it("conjoins minBaseSalary and minBaseSalaries when both are set", () => {
    const jpyPosting = posting({
      baseSalary: { currency: "JPY", min: 6_500_000, unit: "YEAR" },
    });
    expect(
      matchesJobSearchFacets(jpyPosting, {
        minBaseSalary: jpy6m,
        minBaseSalaries: [{ currency: "JPY", min: 7_000_000 }],
      }),
    ).toBe(false);
    expect(
      matchesJobSearchFacets(jpyPosting, {
        minBaseSalary: jpy6m,
        minBaseSalaries: [{ currency: "JPY", min: 6_000_000 }],
      }),
    ).toBe(true);
  });

  it("delegates occupations to the predicate table, excluding unclassified postings", () => {
    expect(
      matchesJobSearchFacets(posting({ occupations: [engineer] }), {
        occupations: [ENGINEER_ID],
      }),
    ).toBe(true);
    expect(matchesJobSearchFacets(posting(), { occupations: [ENGINEER_ID] })).toBe(false);
    expect(
      matchesJobSearchFacets(posting({ occupations: [designer] }), {
        occupations: [ENGINEER_ID],
      }),
    ).toBe(false);
    expect(
      matchesJobSearchFacets(posting({ occupations: [engineer] }), {
        occupations: [DESIGNER_ID],
      }),
    ).toBe(false);
  });

  it("delegates officeModes to the predicate table and includes undisclosed remote", () => {
    expect(matchesJobSearchFacets(posting(), { officeModes: ["none"] })).toBe(true);
    expect(matchesJobSearchFacets(posting({ remote: "hybrid" }), { officeModes: ["hybrid"] })).toBe(
      true,
    );
    expect(matchesJobSearchFacets(posting({ remote: "full" }), { officeModes: ["none"] })).toBe(
      false,
    );
  });

  it("all provided facets must match together (conjunction)", () => {
    const job = posting({
      employmentType: "FULL_TIME",
      jobLocation: "JP-13",
      baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
      occupations: [engineer],
      remote: "hybrid",
    });
    expect(
      matchesJobSearchFacets(job, {
        employmentType: ["FULL_TIME"],
        jobLocation: ["JP-13"],
        minBaseSalary: jpy6m,
        occupations: [ENGINEER_ID],
        officeModes: ["hybrid", "none"],
      }),
    ).toBe(true);
    expect(
      matchesJobSearchFacets(job, {
        employmentType: ["FULL_TIME"],
        jobLocation: ["JP-27"],
        minBaseSalary: jpy6m,
      }),
    ).toBe(false);
    expect(
      matchesJobSearchFacets(job, {
        employmentType: ["FULL_TIME"],
        jobLocation: ["JP-13"],
        minBaseSalary: jpy6m,
        occupations: [ENGINEER_ID],
        officeModes: ["full"],
      }),
    ).toBe(false);
  });
});

describe("jobSearchHitSchema matchedName (the company-name lane's attribution)", () => {
  const hit = { jobId: JOB_ID, job: posting(), score: 1, snippet: "Acme" };

  it("accepts an omitted matchedName and a non-empty one", () => {
    expect(jobSearchHitSchema.parse(hit)).toEqual(hit);
    const attributed = { ...hit, matchedName: "Acme" };
    expect(jobSearchHitSchema.parse(attributed)).toEqual(attributed);
  });

  it("rejects an empty matchedName (an attribution must name something)", () => {
    expect(jobSearchHitSchema.safeParse({ ...hit, matchedName: "" }).success).toBe(false);
  });
});
