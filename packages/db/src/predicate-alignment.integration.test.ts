import {
  assessJobAgainstFrame,
  type DesiredSalaryRow,
  JOB_POSTING_VERSION,
  type JobFrame,
  type JobPosting,
  type JobSearchFacets,
  jobPostingSchema,
  jobSkillsWithinFacet,
  matchesJobSearchFacets,
  occupationsWithinFacet,
  type RemoteWork,
  remoteWithinOfficeModes,
  salaryWithinFacet,
} from "@matchwire/schema";
import { and, eq, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  countPublishedJobsInFrame,
  jobWithinDesiredLocations,
  jobWithinDesiredOccupations,
  jobWithinDesiredSalaries,
  jobWithinEmploymentTypes,
  jobWithinOfficeModes,
  jobWithinSkills,
} from "./job-frame";
import { createJobPosting } from "./job-posting";
import { jobs, organizations } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { seedOccupationRows } from "./testing/occupation-rows";

/**
 * The predicate-correspondence tests use one fixture table per axis to drive the SQL frame predicate (the
 * frame choke in `packages/db/src/job-frame.ts`), its TS facet mirror
 * (`@matchwire/schema`, `matchesJobSearchFacets` / `salaryWithinFacet`), AND the expected verdict — SQL ≡ TS ≡
 * expected on every row, so any future re-divergence of /search from the conditions surface fails here
 * mechanically. This invariant is what makes the audited TS mirrors safe.
 *
 * `occupations` and `officeModes` have facet mirrors (`occupationsWithinFacet` / `remoteWithinOfficeModes`), so
 * every frame axis is pinned SQL ≡ TS below. Location country inputs ("JP") and per-currency `minBaseSalaries`
 * rows are also expressible as facets and pinned row by row. Remaining correspondence gaps are fixed here as
 * documentation, not silently skipped:
 *
 * - `employmentType` — the frame arm (`jobWithinEmploymentTypes`) and the facet arm are pinned row by row
 *   below; the no-condition spellings (`[]`, every type) are SQL `undefined` and project to NO facet, so that
 *   pair is pinned as a correspondence gap the way all-three office modes is (the comparison table does not
 *   read this axis — it has no employment row).
 * - `officeModes` with all three modes — the SQL predicate is `undefined` (no condition) while the facet arm is
 *   trivially true. `predicate-alignment.test.ts` holds its test. It is no fixture row here, because `sqlVerdict`
 *   requires a defined predicate.
 */

const posting = (overrides: Partial<JobPosting> = {}): JobPosting =>
  // Parse up front so the TS arm sees exactly what the choke point stores
  // (currency/unit defaults materialized).
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Alignment Fixture",
    description: "Predicate correspondence fixture posting.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  // The save chokes refuse an occupation number that names no row, so the
  // fixtures' hard-coded numbers get their rows here.
  await seedOccupationRows(t.db, [
    { id: "00000000-0000-4000-8000-0000000d0001" },
    { id: "00000000-0000-4000-8000-0000000e0001" },
    { id: "00000000-0000-4000-8000-0000000f0001" },
  ]);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

async function seed(doc: JobPosting): Promise<string> {
  const created = await createJobPosting(t.db, { organizationId }, { posting: doc });
  return created.jobId;
}

/**
 * The comparison-table fold reads the same facts: one no-condition frame with exactly the axis under test filled,
 * and `verdict !== "outside"` must equal the SQL verdict on every fixture row (the assessment's invariant).
 */
const frameWith = (overrides: Partial<JobFrame>): JobFrame => ({
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
  ...overrides,
});

/** The SQL side, composed into a WHERE exactly as the frame count consumes it. */
async function sqlVerdict(jobId: string, predicate: SQL | undefined): Promise<boolean> {
  expect(predicate).toBeDefined();
  if (predicate === undefined) throw new Error("unreachable");
  const rows = await t.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), predicate));
  return rows.length === 1;
}

// ---------------------------------------------------------------------------
// Annual-salary axis — ONE table: SQL row input ⇔ TS facet input express the same preference.
// ---------------------------------------------------------------------------

const SALARY_ROW: DesiredSalaryRow[] = [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }];
const SALARY_FACET = { currency: "JPY", min: 5_000_000 };

const SALARY_TABLE: readonly {
  label: string;
  baseSalary: JobPosting["baseSalary"];
  expected: boolean;
}[] = [
  { label: "baseSalary absent (undisclosed)", baseSalary: undefined, expected: true },
  {
    label: "min+max absent (currency-only range)",
    baseSalary: { currency: "JPY", unit: "YEAR" },
    expected: true,
  },
  {
    label: "HOUR unit (never annualized)",
    baseSalary: { currency: "JPY", min: 1_000, max: 2_000, unit: "HOUR" },
    expected: true,
  },
  {
    label: "another currency (no condition, never converted)",
    baseSalary: { currency: "USD", min: 1, max: 2, unit: "YEAR" },
    expected: true,
  },
  {
    label: "YEAR, max reaches the bound",
    baseSalary: { currency: "JPY", min: 4_000_000, max: 6_000_000, unit: "YEAR" },
    expected: true,
  },
  {
    label: "YEAR, max below the bound",
    baseSalary: { currency: "JPY", min: 4_000_000, max: 4_500_000, unit: "YEAR" },
    expected: false,
  },
  {
    label: "YEAR, min-only fallback reaches",
    baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
    expected: true,
  },
  {
    label: "YEAR, min-only fallback below",
    baseSalary: { currency: "JPY", min: 4_999_999, unit: "YEAR" },
    expected: false,
  },
  {
    label: "MONTH ×12 meets the threshold (500,000 yen)",
    baseSalary: { currency: "JPY", min: 400_000, max: 500_000, unit: "MONTH" },
    expected: true,
  },
  {
    label: "MONTH ×12 falls short (400,000 yen)",
    baseSalary: { currency: "JPY", min: 350_000, max: 400_000, unit: "MONTH" },
    expected: false,
  },
  {
    label: "MONTH ×12 minimum fallback meets the threshold (450,000 yen)",
    baseSalary: { currency: "JPY", min: 450_000, unit: "MONTH" },
    expected: true,
  },
  {
    label: "MONTH ×12 minimum fallback falls short (400,000 yen)",
    baseSalary: { currency: "JPY", min: 400_000, unit: "MONTH" },
    expected: false,
  },
];

describe("salary parity between jobWithinDesiredSalaries and salaryWithinFacet", () => {
  it.each(SALARY_TABLE)("$label: SQL ≡ TS ≡ $expected", async ({ baseSalary, expected }) => {
    const doc = posting(baseSalary === undefined ? {} : { baseSalary });
    const jobId = await seed(doc);

    const sql = await sqlVerdict(jobId, jobWithinDesiredSalaries(SALARY_ROW));
    const ts = salaryWithinFacet(doc.baseSalary, SALARY_FACET);
    const tsFold = matchesJobSearchFacets(doc, { minBaseSalary: SALARY_FACET });
    const verdict = assessJobAgainstFrame(doc, frameWith({ salaryRows: SALARY_ROW })).salary;

    expect(sql, "SQL frame predicate").toBe(expected);
    expect(ts, "TS mirror (salaryWithinFacet)").toBe(expected);
    expect(tsFold, "TS fold (matchesJobSearchFacets)").toBe(expected);
    expect(verdict !== "outside", "comparison table verdict (assessJobAgainstFrame)").toBe(
      expected,
    );
  });
});

// ---------------------------------------------------------------------------
// Annual-salary axis, multi-currency rows: the same row list drives the SQL predicate and the plural
// `minBaseSalaries` facet — per-currency conjunction.
// ---------------------------------------------------------------------------

const MULTI_SALARY_ROWS: DesiredSalaryRow[] = [
  { currency: "JPY", min: 5_000_000, unit: "YEAR" },
  { currency: "USD", min: 100_000, unit: "YEAR" },
];
const MULTI_SALARY_FACET = MULTI_SALARY_ROWS.map(({ currency, min }) => ({ currency, min }));

const MULTI_SALARY_TABLE: readonly {
  label: string;
  baseSalary: JobPosting["baseSalary"];
  expected: boolean;
}[] = [
  {
    label: "baseSalary absent (undisclosed) allows every row",
    baseSalary: undefined,
    expected: true,
  },
  {
    label: "JPY reaching its row (the USD row states no condition for it)",
    baseSalary: { currency: "JPY", min: 5_000_000, unit: "YEAR" },
    expected: true,
  },
  {
    label: "JPY below its row",
    baseSalary: { currency: "JPY", min: 4_000_000, max: 4_500_000, unit: "YEAR" },
    expected: false,
  },
  {
    label: "USD reaching its row",
    baseSalary: { currency: "USD", min: 90_000, max: 120_000, unit: "YEAR" },
    expected: true,
  },
  {
    label: "USD below its row",
    baseSalary: { currency: "USD", min: 50_000, max: 90_000, unit: "YEAR" },
    expected: false,
  },
  {
    label: "third currency (EUR) — no row states a condition for it",
    baseSalary: { currency: "EUR", min: 1, max: 2, unit: "YEAR" },
    expected: true,
  },
  {
    label: "HOUR unit — never annualized, within",
    baseSalary: { currency: "JPY", min: 1_000, max: 2_000, unit: "HOUR" },
    expected: true,
  },
];

describe("multicurrency salary parity between jobWithinDesiredSalaries and minBaseSalaries", () => {
  it.each(MULTI_SALARY_TABLE)("$label: SQL ≡ TS ≡ $expected", async ({ baseSalary, expected }) => {
    const doc = posting(baseSalary === undefined ? {} : { baseSalary });
    const jobId = await seed(doc);

    const sql = await sqlVerdict(jobId, jobWithinDesiredSalaries(MULTI_SALARY_ROWS));
    const tsFold = matchesJobSearchFacets(doc, { minBaseSalaries: MULTI_SALARY_FACET });
    const verdict = assessJobAgainstFrame(doc, frameWith({ salaryRows: MULTI_SALARY_ROWS })).salary;

    expect(sql, "SQL frame predicate").toBe(expected);
    expect(tsFold, "TS fold (matchesJobSearchFacets, minBaseSalaries)").toBe(expected);
    expect(verdict !== "outside", "comparison table verdict (assessJobAgainstFrame)").toBe(
      expected,
    );
  });
});

// ---------------------------------------------------------------------------
// Location axis uses shared region and country inputs; accepting country entries in the facet keeps it
// aligned with the frame predicate.
// ---------------------------------------------------------------------------

const REGION_INPUT = ["JP-13"] as const;

const LOCATION_TABLE: readonly {
  label: string;
  overrides: Partial<JobPosting>;
  expected: boolean;
}[] = [
  { label: "on-site region match", overrides: { jobLocation: "JP-13" }, expected: true },
  { label: "on-site region mismatch", overrides: { jobLocation: "JP-27" }, expected: false },
  {
    label: "remote arm: full × anywhere",
    overrides: { remote: "full", applicantLocation: { type: "anywhere" } },
    expected: true,
  },
  {
    label: "remote arm: full × countries overlapping the region's country",
    overrides: {
      remote: "full",
      applicantLocation: { type: "countries", countries: ["JP", "SG"] },
    },
    expected: true,
  },
  {
    label: "remote arm: full × disjoint countries",
    overrides: { remote: "full", applicantLocation: { type: "countries", countries: ["US"] } },
    expected: false,
  },
  {
    label: "remote arm fail-closed: full × applicantLocation ABSENT",
    overrides: { remote: "full" },
    expected: false,
  },
  {
    label: "remote arm: hybrid never reaches (needs on-site reach)",
    overrides: { remote: "hybrid", applicantLocation: { type: "anywhere" }, jobLocation: "US-CA" },
    expected: false,
  },
  {
    label: "neither jobLocation nor remote reach",
    overrides: {},
    expected: false,
  },
  {
    label: "plural list: multi-site list containing the region",
    overrides: { jobLocations: ["JP-27", "JP-13"] },
    expected: true,
  },
  {
    label: "plural list: multi-site list missing the region",
    overrides: { jobLocations: ["JP-27", "JP-01"] },
    expected: false,
  },
  {
    label: "plural list: whole-country posting entry contains the desired region (symmetric arm)",
    overrides: { jobLocations: ["JP"] },
    expected: true,
  },
  {
    label: "plural list: whole-country entry of another country",
    overrides: { jobLocations: ["US"] },
    expected: false,
  },
  {
    label: "plural list overrides a stale single value (read-through prefers the list)",
    overrides: { jobLocation: "JP-13", jobLocations: ["US-CA"] },
    expected: false,
  },
];

describe("regional parity between jobWithinDesiredLocations and matchesJobSearchFacets", () => {
  it.each(LOCATION_TABLE)("$label: SQL ≡ TS ≡ $expected", async ({ overrides, expected }) => {
    const doc = posting(overrides);
    const jobId = await seed(doc);

    const sql = await sqlVerdict(jobId, jobWithinDesiredLocations(REGION_INPUT));
    const ts = matchesJobSearchFacets(doc, { jobLocation: [...REGION_INPUT] });
    const verdict = assessJobAgainstFrame(
      doc,
      frameWith({ locations: [...REGION_INPUT] }),
    ).location;

    expect(sql, "SQL frame predicate").toBe(expected);
    expect(ts, "TS facet arm").toBe(expected);
    expect(verdict !== "outside", "comparison table verdict (assessJobAgainstFrame)").toBe(
      expected,
    );
  });
});

// ---------------------------------------------------------------------------
// Location axis, country inputs: the facet expresses "JP" through prefix containment on-site +
// country-set remote reach.
// ---------------------------------------------------------------------------

const COUNTRY_INPUT = ["JP"] as const;

const COUNTRY_LOCATION_TABLE: readonly {
  label: string;
  overrides: Partial<JobPosting>;
  expected: boolean;
}[] = [
  {
    label: "on-site region inside the country (JP-13 ⊂ JP, the SQL LIKE 'JP-%' arm)",
    overrides: { jobLocation: "JP-13" },
    expected: true,
  },
  {
    label: "on-site second region inside the country (JP-27 ⊂ JP)",
    overrides: { jobLocation: "JP-27" },
    expected: true,
  },
  {
    label: "on-site region outside the country",
    overrides: { jobLocation: "US-CA" },
    expected: false,
  },
  {
    label: "remote arm: full × anywhere",
    overrides: { remote: "full", applicantLocation: { type: "anywhere" } },
    expected: true,
  },
  {
    label: "remote arm: full × countries containing the input country",
    overrides: {
      remote: "full",
      applicantLocation: { type: "countries", countries: ["JP", "SG"] },
    },
    expected: true,
  },
  {
    label: "remote arm: full × disjoint countries",
    overrides: { remote: "full", applicantLocation: { type: "countries", countries: ["US"] } },
    expected: false,
  },
  {
    label: "neither jobLocation nor remote reach",
    overrides: {},
    expected: false,
  },
  {
    label: "plural list: country×country equality",
    overrides: { jobLocations: ["JP"] },
    expected: true,
  },
  {
    label: "plural list: another country only",
    overrides: { jobLocations: ["US"] },
    expected: false,
  },
  {
    label: "plural list: mixed list with one region inside the country",
    overrides: { jobLocations: ["US-CA", "JP-13"] },
    expected: true,
  },
];

describe("country code parity between jobWithinDesiredLocations and matchesJobSearchFacets", () => {
  it.each(COUNTRY_LOCATION_TABLE)(
    "$label: SQL ≡ TS ≡ $expected",
    async ({ overrides, expected }) => {
      const doc = posting(overrides);
      const jobId = await seed(doc);

      const sql = await sqlVerdict(jobId, jobWithinDesiredLocations(COUNTRY_INPUT));
      const ts = matchesJobSearchFacets(doc, { jobLocation: [...COUNTRY_INPUT] });
      const verdict = assessJobAgainstFrame(
        doc,
        frameWith({ locations: [...COUNTRY_INPUT] }),
      ).location;

      expect(sql, "SQL frame predicate").toBe(expected);
      expect(ts, "TS facet arm").toBe(expected);
      expect(verdict !== "outside", "comparison table verdict (assessJobAgainstFrame)").toBe(
        expected,
      );
    },
  );

  it("mixed country+region input ('JP' + 'US-CA'): both arms reach, SQL ≡ TS", async () => {
    const mixed = ["JP", "US-CA"];
    const tokyoDoc = posting({ jobLocation: "JP-13" });
    const californiaDoc = posting({ jobLocation: "US-CA" });
    const berlinDoc = posting({ jobLocation: "DE-BE" });
    const tokyo = await seed(tokyoDoc);
    const california = await seed(californiaDoc);
    const berlin = await seed(berlinDoc);
    for (const [jobId, doc, expected] of [
      [tokyo, tokyoDoc, true],
      [california, californiaDoc, true],
      [berlin, berlinDoc, false],
    ] as const) {
      expect(await sqlVerdict(jobId, jobWithinDesiredLocations(mixed)), doc.jobLocation).toBe(
        expected,
      );
      expect(matchesJobSearchFacets(doc, { jobLocation: mixed }), doc.jobLocation).toBe(expected);
    }
  });
});

// ---------------------------------------------------------------------------
// Occupation axis uses occupation-number intersection and stays honest on the low side.
// ---------------------------------------------------------------------------

const ENGINEER_ID = "00000000-0000-4000-8000-0000000e0001";
const DESIGNER_ID = "00000000-0000-4000-8000-0000000d0001";
/** A number the facet never names. */
const UNLISTED_ID = "00000000-0000-4000-8000-0000000f0001";
const OCCUPATION_INPUT = [ENGINEER_ID] as const;

const engineer = { id: ENGINEER_ID, name: "Software engineer" } as const;
const designer = { id: DESIGNER_ID, name: "Designer" } as const;
/** The engineer's display name under an unlisted number — the name never participates. */
const unlisted = { id: UNLISTED_ID, name: "Software engineer" } as const;

const OCCUPATION_TABLE: readonly {
  label: string;
  occupations: Partial<JobPosting>["occupations"];
  expected: boolean;
}[] = [
  {
    label: "an entry whose number the facet names matches",
    occupations: [engineer],
    expected: true,
  },
  {
    label: "entries, none of whose numbers match",
    occupations: [designer],
    expected: false,
  },
  {
    label:
      "occupations ABSENT (unclassified) — OUT, honest on the LOW side (polarity OPPOSITE to salary's undisclosed=within)",
    occupations: undefined,
    expected: false,
  },
  {
    label: "an unlisted number only — the display name never enters a predicate",
    occupations: [unlisted],
    expected: false,
  },
  {
    label: "unlisted+listed mixed — matches through the listed number",
    occupations: [unlisted, engineer],
    expected: true,
  },
];

describe("occupation parity between jobWithinDesiredOccupations and occupationsWithinFacet", () => {
  it.each(OCCUPATION_TABLE)("$label: SQL ≡ TS ≡ $expected", async ({ occupations, expected }) => {
    const doc = posting(occupations === undefined ? {} : { occupations });
    const jobId = await seed(doc);

    const sql = await sqlVerdict(jobId, jobWithinDesiredOccupations(OCCUPATION_INPUT));
    const ts = occupationsWithinFacet(doc.occupations, OCCUPATION_INPUT);
    const tsFold = matchesJobSearchFacets(doc, { occupations: [...OCCUPATION_INPUT] });
    const verdict = assessJobAgainstFrame(
      doc,
      frameWith({ occupations: [...OCCUPATION_INPUT] }),
    ).occupation;

    expect(sql, "SQL frame predicate").toBe(expected);
    expect(ts, "TS mirror (occupationsWithinFacet)").toBe(expected);
    expect(tsFold, "TS fold (matchesJobSearchFacets)").toBe(expected);
    expect(verdict !== "outside", "comparison table verdict (assessJobAgainstFrame)").toBe(
      expected,
    );
  });
});

// ---------------------------------------------------------------------------
// Office-frequency axis maps the facet mode array to the frame's three booleans.
// ---------------------------------------------------------------------------

/** The facet array lowered to the frame predicate's 3-boolean hand-off. */
const officeModesInput = (modes: readonly RemoteWork[]) => ({
  none: modes.includes("none"),
  hybrid: modes.includes("hybrid"),
  full: modes.includes("full"),
});

const OFFICE_TABLE: readonly {
  label: string;
  remote: JobPosting["remote"];
  modes: readonly RemoteWork[];
  expected: boolean;
}[] = [
  {
    label: "Absent remote status always qualifies because it imposes no constraint",
    remote: undefined,
    modes: ["none"],
    expected: true,
  },
  { label: "none × allowed", remote: "none", modes: ["none", "hybrid"], expected: true },
  { label: "none × not allowed", remote: "none", modes: ["hybrid", "full"], expected: false },
  { label: "hybrid × allowed", remote: "hybrid", modes: ["hybrid"], expected: true },
  { label: "hybrid × not allowed", remote: "hybrid", modes: ["none"], expected: false },
  { label: "full × allowed", remote: "full", modes: ["full"], expected: true },
  { label: "full × not allowed", remote: "full", modes: ["none", "hybrid"], expected: false },
];

describe("office attendance parity between jobWithinOfficeModes and remoteWithinOfficeModes", () => {
  it.each(OFFICE_TABLE)("$label: SQL ≡ TS ≡ $expected", async ({ remote, modes, expected }) => {
    const doc = posting(remote === undefined ? {} : { remote });
    const jobId = await seed(doc);

    const sql = await sqlVerdict(jobId, jobWithinOfficeModes(officeModesInput(modes)));
    const ts = remoteWithinOfficeModes(doc.remote, modes);
    const tsFold = matchesJobSearchFacets(doc, { officeModes: [...modes] });
    const verdict = assessJobAgainstFrame(
      doc,
      frameWith({ officeModes: officeModesInput(modes) }),
    ).workstyle;

    expect(sql, "SQL frame predicate").toBe(expected);
    expect(ts, "TS mirror (remoteWithinOfficeModes)").toBe(expected);
    expect(tsFold, "TS fold (matchesJobSearchFacets)").toBe(expected);
    expect(verdict !== "outside", "comparison table verdict (assessJobAgainstFrame)").toBe(
      expected,
    );
  });
});

// ---------------------------------------------------------------------------
// Employment-type axis — the frame arm ⇔ the free-word facet (`employmentType`).
// ---------------------------------------------------------------------------

const EVERY_EMPLOYMENT_TYPE = [
  "FULL_TIME",
  "PART_TIME",
  "CONTRACTOR",
  "TEMPORARY",
  "INTERN",
] as const;

/** Posting employment (undisclosed included) × the FULL_TIME arm — the only arm that is a real condition. */
const EMPLOYMENT_TABLE: readonly {
  label: string;
  employmentType: JobPosting["employmentType"];
  expected: boolean;
}[] = [
  { label: "FULL_TIME × [FULL_TIME]", employmentType: "FULL_TIME", expected: true },
  { label: "PART_TIME × [FULL_TIME]", employmentType: "PART_TIME", expected: false },
  {
    label: "undisclosed × [FULL_TIME] (NULL = ANY is never true)",
    employmentType: undefined,
    expected: false,
  },
];

describe("employment parity between jobWithinEmploymentTypes and matchesJobSearchFacets.employmentType", () => {
  it.each(EMPLOYMENT_TABLE)(
    "$label: SQL ≡ TS ≡ $expected",
    async ({ employmentType, expected }) => {
      const doc = posting(employmentType === undefined ? {} : { employmentType });
      const jobId = await seed(doc);

      const sql = await sqlVerdict(jobId, jobWithinEmploymentTypes(["FULL_TIME"]));
      const tsFold = matchesJobSearchFacets(doc, { employmentType: ["FULL_TIME"] });

      expect(sql, "SQL frame predicate").toBe(expected);
      expect(tsFold, "TS fold (matchesJobSearchFacets)").toBe(expected);
    },
  );

  it("correspondence gap: [] and every type are SQL `undefined` (no condition) and project to no facet, so every posting — undisclosed included — is in", async () => {
    for (const arm of [[], [...EVERY_EMPLOYMENT_TYPE].reverse()] as const) {
      expect(jobWithinEmploymentTypes(arm)).toBeUndefined();
      for (const { employmentType } of EMPLOYMENT_TABLE) {
        const doc = posting(employmentType === undefined ? {} : { employmentType });
        // The web projection omits the facet for these spellings (`employmentTypesCondition`), and the
        // frame choke counts the row under them: the same "in" both ways.
        expect(matchesJobSearchFacets(doc, {})).toBe(true);
        const jobId = await seed(doc);
        await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
      }
    }
    const counted = await countPublishedJobsInFrame(
      t.db,
      frameWith({ employmentTypes: [...EVERY_EMPLOYMENT_TYPE] }),
    );
    expect(counted.total).toBe(EMPLOYMENT_TABLE.length * 2);
    expect(
      (await countPublishedJobsInFrame(t.db, frameWith({ employmentTypes: ["FULL_TIME"] }))).total,
    ).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Skills axis (the search band's only condition, ADR-0242 — never a frame arm): the posting's listed names
// (flat `skills` ∪ `skillRequirements[].name`, required and preferred alike) ⇔ the facet's terms, ALL-OF,
// normalized-exact on both sides. No comparison-table verdict: the frame has no skills arm by design.
// ---------------------------------------------------------------------------

type ListedSkills = Pick<JobPosting, "skills" | "skillRequirements">;
const required = (name: string) => ({ name, necessity: "required" as const });
const preferred = (name: string) => ({ name, necessity: "preferred" as const });

/**
 * Posting-side shapes (7) × facet-side forms (one term / two terms all-of / an unknown term beside a listed
 * one) — the FULL 21-cell product, each verdict stated by hand (never derived from the fold under test).
 */
const POSTING_SHAPES: readonly {
  shape: string;
  listed: ListedSkills;
  one: boolean;
  two: boolean;
}[] = [
  { shape: "flat skills only (Go)", listed: { skills: ["Go"] }, one: true, two: false },
  {
    shape: "skillRequirements required only (Go)",
    listed: { skillRequirements: [required("Go")] },
    one: true,
    two: false,
  },
  {
    shape: "skillRequirements preferred only (Go) — welcome counts",
    listed: { skillRequirements: [preferred("Go")] },
    one: true,
    two: false,
  },
  {
    shape: "both lists (Go flat, Kubernetes preferred)",
    listed: { skills: ["Go"], skillRequirements: [preferred("Kubernetes")] },
    one: true,
    two: true,
  },
  { shape: "lists nothing (both absent) — EXCLUDED", listed: {}, one: false, two: false },
  { shape: "another word only (Rust)", listed: { skills: ["Rust"] }, one: false, two: false },
  {
    shape: '"Google" only — never a substring match for "Go"',
    listed: { skills: ["Google"] },
    one: false,
    two: false,
  },
];

const FACET_FORMS: readonly {
  form: string;
  facet: readonly string[];
  verdict: "one" | "two" | "unknown";
}[] = [
  { form: 'one term ["Go"]', facet: ["Go"], verdict: "one" },
  { form: 'two terms all-of ["Go", "Kubernetes"]', facet: ["Go", "Kubernetes"], verdict: "two" },
  { form: 'unknown term ["Go", "Fortran"]', facet: ["Go", "Fortran"], verdict: "unknown" },
];

const SKILLS_PRODUCT = POSTING_SHAPES.flatMap((shape) =>
  FACET_FORMS.map(({ form, facet, verdict }) => ({
    label: `${shape.shape} × ${form}`,
    listed: shape.listed,
    facet,
    // An unknown term can never be listed, so that column is false for every shape.
    expected: verdict === "unknown" ? false : shape[verdict],
  })),
);

/** The product, then the reverse "Go" ⇔ "Google" direction, the normalizations and folded duplicates. */
const SKILLS_TABLE: readonly {
  label: string;
  listed: ListedSkills;
  facet: readonly string[];
  expected: boolean;
}[] = [
  ...SKILLS_PRODUCT,
  { label: '"Go" is not "Google"', listed: { skills: ["Go"] }, facet: ["Google"], expected: false },
  {
    label: "Full-width GO matches Go",
    listed: { skills: ["Go"] },
    facet: ["ＧＯ"],
    expected: true,
  },
  { label: "Lowercase go matches Go", listed: { skills: ["Go"] }, facet: ["go"], expected: true },
  { label: "Spaced G o matches Go", listed: { skills: ["Go"] }, facet: ["G o"], expected: true },
  {
    label: "Full-width lowercase go matches Go",
    listed: { skills: ["Go"] },
    facet: ["ｇｏ"],
    expected: true,
  },
  {
    label: "Hiragana and katakana spellings of Python match",
    listed: { skills: ["パイソン"] },
    facet: ["ぱいそん"],
    expected: true,
  },
  {
    label: "half-width and full-width katakana compare equally",
    listed: { skills: ["パイソン"] },
    facet: ["ﾊﾟｲｿﾝ"],
    expected: true,
  },
  {
    label: "the posting side folds too: ｇｏ ⇔ Go",
    listed: { skillRequirements: [required("ｇｏ")] },
    facet: ["Go"],
    expected: true,
  },
  {
    label: "duplicate terms after folding bind once",
    listed: { skills: ["Go"] },
    facet: ["Go", "go"],
    expected: true,
  },
];

describe("skill parity between jobWithinSkills and jobSkillsWithinFacet", () => {
  it.each(SKILLS_TABLE)("$label: SQL ≡ TS ≡ $expected", async ({ listed, facet, expected }) => {
    const doc = posting(listed);
    const jobId = await seed(doc);

    const sql = await sqlVerdict(jobId, jobWithinSkills(facet));
    const ts = jobSkillsWithinFacet(doc, facet);
    const tsFold = matchesJobSearchFacets(doc, { skills: [...facet] });

    expect(sql, "SQL band predicate").toBe(expected);
    expect(ts, "TS mirror (jobSkillsWithinFacet)").toBe(expected);
    expect(tsFold, "TS fold (matchesJobSearchFacets)").toBe(expected);
  });
});

describe("countPublishedJobsInFrame equals the in-memory facet count", () => {
  it("the skills table counts identically through the frame choke's skills option and the facet fold — total AND bandSatisfied, one WHERE", async () => {
    // Every fixture pays JPY at the band, so bandSatisfied must track total under the same narrowing.
    const docs = SKILLS_TABLE.map(({ listed }) =>
      posting({
        ...listed,
        baseSalary: { currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" },
      }),
    );
    const now = new Date();
    for (const doc of docs) {
      const jobId = await seed(doc);
      await t.db.update(jobs).set({ publishedAt: now }).where(eq(jobs.id, jobId));
    }
    const frame = frameWith({ salaryRows: SALARY_ROW });

    for (const skills of [["Go"], ["Go", "Kubernetes"], ["ぱいそん"]] as const) {
      const frameCount = await countPublishedJobsInFrame(t.db, frame, { skills });
      const facets: JobSearchFacets = { skills: [...skills] };
      const facetCount = docs.filter((doc) => matchesJobSearchFacets(doc, facets)).length;

      expect(facetCount, `${skills.join("+")}: the corpus carries both verdicts`).toBeGreaterThan(
        0,
      );
      expect(facetCount).toBeLessThan(docs.length);
      expect(frameCount.total, `${skills.join("+")}: frame choke total`).toBe(facetCount);
      expect(
        frameCount.byCurrency,
        `${skills.join("+")}: bandSatisfied under the same WHERE`,
      ).toEqual([
        { currency: "JPY", count: facetCount, applied: "matched", bandSatisfied: facetCount },
      ]);
    }
    expect(
      (await countPublishedJobsInFrame(t.db, frame)).total,
      "no skills option = the bare frame",
    ).toBe(docs.length);
  });

  it("frame and facet counts agree for undisclosed pay, different currencies and monthly and yearly units", async () => {
    const docs = SALARY_TABLE.map(({ baseSalary }) =>
      posting(baseSalary === undefined ? {} : { baseSalary }),
    );
    const now = new Date();
    for (const doc of docs) {
      const jobId = await seed(doc);
      // Publish by direct stamp (test-only; the choke-write sweep exempts
      // tests — the job-frame.integration.test.ts posture).
      await t.db.update(jobs).set({ publishedAt: now }).where(eq(jobs.id, jobId));
    }

    const frameCount = await countPublishedJobsInFrame(t.db, frameWith({ salaryRows: SALARY_ROW }));
    const facets: JobSearchFacets = { minBaseSalary: SALARY_FACET };
    const facetCount = docs.filter((doc) => matchesJobSearchFacets(doc, facets)).length;

    const expected = SALARY_TABLE.filter((row) => row.expected).length;
    expect(frameCount.total, "frame choke total").toBe(expected);
    expect(facetCount, "facet fold count").toBe(expected);
  });

  it("frame, facet and comparison verdict counts agree for listed, other, absent, unknown and mixed occupation IDs", async () => {
    const docs = OCCUPATION_TABLE.map(({ occupations }) =>
      posting(occupations === undefined ? {} : { occupations }),
    );
    const now = new Date();
    for (const doc of docs) {
      const jobId = await seed(doc);
      await t.db.update(jobs).set({ publishedAt: now }).where(eq(jobs.id, jobId));
    }

    const frame = frameWith({ occupations: [...OCCUPATION_INPUT] });
    const frameCount = await countPublishedJobsInFrame(t.db, frame);
    const facets: JobSearchFacets = { occupations: [...OCCUPATION_INPUT] };
    const facetCount = docs.filter((doc) => matchesJobSearchFacets(doc, facets)).length;
    const verdictCount = docs.filter(
      (doc) => assessJobAgainstFrame(doc, frame).occupation !== "outside",
    ).length;

    const expected = OCCUPATION_TABLE.filter((row) => row.expected).length;
    expect(expected, "the table carries both verdicts").toBeGreaterThan(0);
    expect(expected).toBeLessThan(OCCUPATION_TABLE.length);
    expect(frameCount.total, "frame choke total").toBe(expected);
    expect(facetCount, "facet fold count").toBe(expected);
    expect(verdictCount, "comparison table verdict count").toBe(expected);
  });
});
