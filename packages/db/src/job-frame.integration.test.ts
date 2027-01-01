import {
  assessJobAgainstFrame,
  CANDIDATE_PROFILE_VERSION,
  type DesiredSalaryRow,
  evaluateConditionPredicate,
  frameFromProfile,
  JOB_POSTING_VERSION,
  type JobFrame,
  type JobPosting,
  officeFrequencyRemoteModes,
  type PrivateConditionRule,
  relaxFrame,
  suggestOnDemandCurrencies,
} from "@matchwire/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InvalidCursorError } from "./candidate-profile";
import {
  countPublishedJobsInFrame,
  isPublishedJobInFrame,
  JOB_BROWSE_RANKER_VERSION,
  jobEmploymentFacetOptions,
  jobWithinDesiredLocations,
  jobWithinDesiredOccupations,
  jobWithinDesiredSalaries,
  jobWithinOfficeModes,
  jobWithinSkills,
  listJobsInFrameForBrowse,
  listPublishedJobsInFrame,
} from "./job-frame";
import { createJobPosting } from "./job-posting";
import { privateConditionRejectSql } from "./match-eligibility";
import { candidatePrivateConditions, impressions, jobs, organizations, persons } from "./schema";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { seedOccupationRows } from "./testing/occupation-rows";

/**
 * Real-database tests for the work location frame predicate, as required by ADR-0056. Jobs are seeded through
 * `createJobPosting`, and the predicate is composed into a plain `SELECT ... WHERE` exactly as the frame-count
 * aggregation uses it. Publication is not part of this predicate; callers compose visibility.
 */

const posting = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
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
    { id: "00000000-0000-4000-8000-00000000005e" },
    { id: "00000000-0000-4000-8000-0000000000b1" },
  ]);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

async function seed(overrides: Partial<JobPosting>): Promise<string> {
  const created = await createJobPosting(t.db, { organizationId }, { posting: posting(overrides) });
  return created.jobId;
}

/** Runs the predicate as its consumers will: composed into a SELECT's WHERE. */
async function withinFrame(jobId: string, desired: readonly string[]): Promise<boolean> {
  const predicate = jobWithinDesiredLocations(desired);
  expect(predicate).toBeDefined();
  if (predicate === undefined) throw new Error("unreachable");
  const rows = await t.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), predicate));
  return rows.length === 1;
}

describe("jobWithinDesiredLocations — (a) on-site reach", () => {
  it("a job with no jobLocation and no remote reach is out of frame (SQL NULL never matches)", async () => {
    const nowhere = await seed({});
    expect(await withinFrame(nowhere, ["JP-13", "JP"])).toBe(false);
  });

  it("plural jobLocations: any listed site overlapping a desired entry is in frame", async () => {
    const multiSite = await seed({ jobLocations: ["JP-13", "JP-27"] });
    expect(await withinFrame(multiSite, ["JP-27"])).toBe(true);
    expect(await withinFrame(multiSite, ["JP-01"])).toBe(false);
  });

  it("plural jobLocations survive a raw row whose list is stored without the single mirror", async () => {
    // Bypass the choke's canonicalization on purpose: a stored document with
    // ONLY the plural field must still ride the COALESCE read-through.
    const jobId = await seed({ jobLocation: "JP-01" });
    const [row] = await t.db.select().from(jobs).where(eq(jobs.id, jobId));
    if (row === undefined) throw new Error("unreachable");
    const doc = { ...(row.posting as JobPosting), jobLocations: ["JP-27"] as ["JP-27"] };
    (doc as Record<string, unknown>).jobLocation = undefined;
    await t.db
      .update(jobs)
      .set({ posting: JSON.parse(JSON.stringify(doc)) })
      .where(eq(jobs.id, jobId));
    expect(await withinFrame(jobId, ["JP-27"])).toBe(true);
    expect(await withinFrame(jobId, ["JP-01"])).toBe(false);
  });
});

describe("jobWithinDesiredLocations — (b) remote reach (remote × applicantLocation)", () => {
  it('desired ["JP"] includes a US employer\'s full-remote anywhere job', async () => {
    const usRemote = await seed({
      jobLocation: "US-CA",
      remote: "full",
      applicantLocation: { type: "anywhere" },
    });
    expect(await withinFrame(usRemote, ["JP"])).toBe(true);
  });
});

/**
 * Real-database tests for the annual salary frame predicate. The predicate-alignment salary table pins every
 * row of the matching table, SQL against the TS mirror; the tests here pin what that table does not reach.
 * Matching is strict against the posting's own currency; conversion does not exist. The predicate composes into
 * a SELECT's WHERE exactly like the locations predicate above.
 */

/** Runs the salary predicate as its consumers will: composed into a WHERE. */
async function withinSalaryFrame(
  jobId: string,
  rows: readonly DesiredSalaryRow[],
): Promise<boolean> {
  const predicate = jobWithinDesiredSalaries(rows);
  expect(predicate).toBeDefined();
  if (predicate === undefined) throw new Error("unreachable");
  const found = await t.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), predicate));
  return found.length === 1;
}

describe("jobWithinDesiredSalaries matching table", () => {
  it("matching is per-currency: two rows each gate only their own currency's postings", async () => {
    const rows: DesiredSalaryRow[] = [
      { currency: "JPY", min: 5_000_000, unit: "YEAR" },
      { currency: "USD", min: 90_000, unit: "YEAR" },
    ];
    const usdIn = await seed({
      baseSalary: { currency: "USD", min: 80_000, max: 120_000, unit: "YEAR" },
    });
    const usdOut = await seed({
      baseSalary: { currency: "USD", min: 50_000, max: 80_000, unit: "YEAR" },
    });
    const jpyIn = await seed({ baseSalary: { currency: "JPY", max: 6_000_000, unit: "YEAR" } });
    expect(await withinSalaryFrame(usdIn, rows)).toBe(true);
    expect(await withinSalaryFrame(usdOut, rows)).toBe(false);
    expect(await withinSalaryFrame(jpyIn, rows)).toBe(true);
  });

  it("minimum-only preferences still match postings above the listed maximum", async () => {
    const rows: DesiredSalaryRow[] = [
      { currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" },
    ];
    const wayAbove = await seed({ baseSalary: { currency: "JPY", max: 20_000_000, unit: "YEAR" } });
    expect(await withinSalaryFrame(wayAbove, rows)).toBe(true);
  });
});

/**
 * Real-database tests for the occupation and work-style predicates and the frame-count aggregation composing
 * every frame axis. Publication is stamped by direct update because `publishJobPosting` can only stamp `now()` and
 * requires statutory fields irrelevant to these predicate fixtures; the `newLast7Days` cases also need
 * backdated timestamps.
 */

const BACKEND_ID = "00000000-0000-4000-8000-0000000000b1";
const SRE_ID = "00000000-0000-4000-8000-00000000005e";

async function publish(jobId: string, at: Date = new Date()): Promise<void> {
  await t.db.update(jobs).set({ publishedAt: at }).where(eq(jobs.id, jobId));
}

/** Runs the occupations predicate as its consumers will: composed into a WHERE. */
async function withinOccupationFrame(jobId: string, uris: readonly string[]): Promise<boolean> {
  const predicate = jobWithinDesiredOccupations(uris);
  expect(predicate).toBeDefined();
  if (predicate === undefined) throw new Error("unreachable");
  const rows = await t.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), predicate));
  return rows.length === 1;
}

describe("jobWithinDesiredOccupations canonical-URI intersection", () => {
  it("multiple numbers are OR — any one match puts the job in frame", async () => {
    const backend = await seed({
      occupations: [{ id: BACKEND_ID, name: "backend developer" }],
    });
    expect(await withinOccupationFrame(backend, [SRE_ID, BACKEND_ID])).toBe(true);
  });
});

/** Runs the office-modes predicate as its consumers will: composed into a WHERE. */
async function withinModeFrame(
  jobId: string,
  modes: { none: boolean; hybrid: boolean; full: boolean },
): Promise<boolean> {
  const predicate = jobWithinOfficeModes(modes);
  expect(predicate).toBeDefined();
  if (predicate === undefined) throw new Error("unreachable");
  const rows = await t.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), predicate));
  return rows.length === 1;
}

describe("jobWithinOfficeModes SQL mapping", () => {
  it("undisclosed remote work stays within every frame even with no allowed modes", async () => {
    const undisclosed = await seed({});
    expect(await withinModeFrame(undisclosed, { none: false, hybrid: true, full: true })).toBe(
      true,
    );
    expect(await withinModeFrame(undisclosed, { none: false, hybrid: false, full: false })).toBe(
      true,
    );
  });

  it("a confirm_point range ending at step five excludes on-site jobs from counts", async () => {
    const onsite = await seed({ remote: "none", jobLocation: "JP-13" });
    const modes = officeFrequencyRemoteModes({
      min: "office_1_2_days",
      max: "office_daily_remote_ok",
    });
    expect(modes).toEqual({ none: false, hybrid: true, full: false });
    expect(await withinModeFrame(onsite, modes)).toBe(false);
  });
});

const noConditions = (): JobFrame => ({
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
});

describe("countPublishedJobsInFrame market breakdown", () => {
  /**
   * Fifteen in-frame postings (JPY 13 / USD 2), desired locations [JP], one
   * JPY row, and no USD row. Full-remote availability makes the USD postings
   * reachable from JP.
   */
  const frame = (): JobFrame => ({
    ...noConditions(),
    locations: ["JP"],
    salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
  });

  async function seedMockMarket(): Promise<void> {
    for (let i = 0; i < 13; i += 1) {
      await publish(
        await seed({
          jobLocation: "JP-13",
          baseSalary: { currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" },
        }),
      );
    }
    await publish(
      await seed({
        remote: "full",
        applicantLocation: { type: "anywhere" },
        baseSalary: { currency: "USD", min: 120_000, max: 140_000, unit: "YEAR" },
      }),
    );
    await publish(
      await seed({
        remote: "full",
        applicantLocation: { type: "countries", countries: ["JP"] },
        baseSalary: { currency: "USD", min: 130_000, max: 150_000, unit: "YEAR" },
      }),
    );
    // Out-of-frame noise: below the JPY row, unpublished, and out of location reach.
    await publish(
      await seed({
        jobLocation: "JP-13",
        baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
      }),
    );
    await seed({
      jobLocation: "JP-13",
      baseSalary: { currency: "JPY", max: 8_000_000, unit: "YEAR" },
    });
    await publish(
      await seed({
        jobLocation: "US-CA",
        remote: "hybrid",
        baseSalary: { currency: "USD", max: 200_000, unit: "YEAR" },
      }),
    );
  }

  it("default frame: {total: 15, JPY 13 matched, USD 2 no_row}; a USD $145k row drops one USD job", async () => {
    await seedMockMarket();

    const before = await countPublishedJobsInFrame(t.db, frame());
    expect(before).toEqual({
      total: 15,
      byCurrency: [
        // Every JPY posting carries max 8M ≥ the 5M row → all band-satisfying;
        // A no_row currency has no band, so bandSatisfied is structurally 0.
        { currency: "JPY", count: 13, applied: "matched", bandSatisfied: 13 },
        { currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 },
      ],
      newLast7Days: 15,
    });

    const withUsdRow = frame();
    withUsdRow.salaryRows.push({ currency: "USD", min: 145_000, unit: "YEAR" });
    const after = await countPublishedJobsInFrame(t.db, withUsdRow);
    expect(after).toEqual({
      total: 14,
      byCurrency: [
        { currency: "JPY", count: 13, applied: "matched", bandSatisfied: 13 },
        { currency: "USD", count: 1, applied: "matched", bandSatisfied: 1 },
      ],
      newLast7Days: 14,
    });
  });

  it("feeds no-row currencies into suggestOnDemandCurrencies so USD with count 2 is proposed", async () => {
    await seedMockMarket();
    const input = frame();
    const { byCurrency } = await countPublishedJobsInFrame(t.db, input);
    const suggested = suggestOnDemandCurrencies(input.locations, input.salaryRows, byCurrency);
    expect(suggested).toEqual([{ currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 }]);
  });

  it("frameFromProfile omits occupation conditions for empty preferences", async () => {
    await publish(await seed({})); // unclassified posting — no occupations key
    const derived = frameFromProfile({ desiredOccupations: [] });
    const counted = await countPublishedJobsInFrame(t.db, derived);
    expect(counted.total).toBe(1);
  });
});

describe("countPublishedJobsInFrame publication and organization scope", () => {
  it("unpublished postings are never counted (published ⇔ published_at non-null, ADR-0082)", async () => {
    await publish(await seed({ jobLocation: "JP-13" }));
    await seed({ jobLocation: "JP-13" });
    const counted = await countPublishedJobsInFrame(t.db, noConditions());
    expect(counted.total).toBe(1);
    expect(counted.newLast7Days).toBe(1);
  });

  it("the count spans every employer — the market is the whole install (ADR-0070)", async () => {
    await publish(await seed({ jobLocation: "JP-13" }));
    const foreign = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const foreignJob = await createJobPosting(
      t.db,
      { organizationId: foreign },
      { posting: posting({ jobLocation: "JP-13" }) },
    );
    await publish(foreignJob.jobId);

    const counted = await countPublishedJobsInFrame(t.db, noConditions());
    expect(counted.total).toBe(2);
    expect(counted.newLast7Days).toBe(2);
  });

  it("another employer's UNPUBLISHED posting is still invisible — published_at is the only axis", async () => {
    await publish(await seed({ jobLocation: "JP-13" }));
    const foreign = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    await createJobPosting(
      t.db,
      { organizationId: foreign },
      { posting: posting({ jobLocation: "JP-13" }) },
    );
    expect((await countPublishedJobsInFrame(t.db, noConditions())).total).toBe(1);
  });
});

describe("countPublishedJobsInFrame newLast7Days frame", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const frame = (): JobFrame => ({
    ...noConditions(),
    salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
  });

  it("counts in-frame postings published within 7 days; 8-days-old and out-of-frame recents don't count", async () => {
    // In frame, 8 days old — in total, not in newLast7Days.
    await publish(
      await seed({ baseSalary: { currency: "JPY", max: 8_000_000, unit: "YEAR" } }),
      new Date(Date.now() - 8 * DAY),
    );
    // Out of frame (below the row), 3 days old — in neither (same frame, same WHERE).
    const recentMs = 3 * DAY;
    await publish(
      await seed({ baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" } }),
      new Date(Date.now() - recentMs),
    );
    // In frame, 3 days old — in both.
    await publish(
      await seed({ baseSalary: { currency: "JPY", max: 6_000_000, unit: "YEAR" } }),
      new Date(Date.now() - recentMs),
    );
    const counted = await countPublishedJobsInFrame(t.db, frame());
    expect(counted.total).toBe(2);
    expect(counted.newLast7Days).toBe(1);
  });
});

describe("countPublishedJobsInFrame byCurrency honesty and ordering", () => {
  it("an undisclosed-salary in-frame posting is in total but in NO bucket; an HOUR posting counts under its own currency", async () => {
    await publish(await seed({ jobLocation: "JP-13" })); // baseSalary absent
    await publish(
      await seed({
        jobLocation: "JP-13",
        baseSalary: { currency: "JPY", min: 1_000, max: 2_000, unit: "HOUR" },
      }),
    );
    const counted = await countPublishedJobsInFrame(t.db, {
      ...noConditions(),
      locations: ["JP"],
      salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
    });
    expect(counted.total).toBe(2);
    // The HOUR posting is in the lenient count but never band-satisfying
    // because annualizing would require a working-hours assumption.
    expect(counted.byCurrency).toEqual([
      { currency: "JPY", count: 1, applied: "matched", bandSatisfied: 0 },
    ]);
  });

  it("byCurrency orders count descending, ties by currency code ascending", async () => {
    const salaries = [
      { currency: "USD", max: 100_000 },
      { currency: "USD", max: 120_000 },
      { currency: "JPY", max: 8_000_000 },
      { currency: "EUR", max: 90_000 },
    ];
    for (const { currency, max } of salaries) {
      await publish(await seed({ baseSalary: { currency, max, unit: "YEAR" } }));
    }
    const counted = await countPublishedJobsInFrame(t.db, noConditions());
    expect(counted.byCurrency).toEqual([
      { currency: "USD", count: 2, applied: "no_row", bandSatisfied: 0 },
      { currency: "EUR", count: 1, applied: "no_row", bandSatisfied: 0 },
      { currency: "JPY", count: 1, applied: "no_row", bandSatisfied: 0 },
    ]);
  });
});

/**
 * Real-database tests for the frame-list keyset page over the same frame arms as the count aggregation,
 * intersected with the employment type facet arm, plus the employment facet-option aggregation. An 11-row
 * fixture exercises a 10+1 page; publication uses the direct-update fixture described above.
 */

const listFrame = (): JobFrame => ({
  occupations: [BACKEND_ID],
  locations: ["JP"],
  salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
  officeModes: { none: false, hybrid: true, full: true },
  employmentTypes: [],
});

/** An in-listFrame posting (the other four axes satisfied) — employment varies per case (`null` = undisclosed). */
const inFramePosting = (
  title: string,
  employmentType: JobPosting["employmentType"] | null = "FULL_TIME",
): Partial<JobPosting> => ({
  title,
  occupations: [{ id: BACKEND_ID, name: "backend developer" }],
  jobLocation: "JP-13",
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" },
  ...(employmentType !== null && employmentType !== undefined && { employmentType }),
});

describe("listPublishedJobsInFrame keyset paging over the five-axis frame", () => {
  const MINUTE = 60 * 1000;

  /**
   * 11 in-frame FULL_TIME postings published newest-first at distinct
   * timestamps, plus noise: an out-of-frame occupation, an in-frame
   * PART_TIME, and an unpublished in-frame row. Another employer's postings
   * are NOT noise — the market is the whole install (ADR-0070), so they get
   * their own tests rather than a silent exclusion here.
   * Returns the 11 ids in expected page order (newest first).
   */
  async function seedListMarket(): Promise<string[]> {
    const base = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      const jobId = await seed(inFramePosting(`In-frame ${i}`));
      await publish(jobId, new Date(base - i * MINUTE));
      ids.push(jobId);
    }
    // Out of frame (SRE occupation), otherwise identical — never in rows/total.
    await publish(
      await seed({
        ...inFramePosting("SRE noise"),
        occupations: [{ id: SRE_ID, name: "SRE" }],
      }),
      new Date(base),
    );
    // In frame but PART_TIME — excluded only when the frame's employment arm says FULL_TIME.
    await publish(await seed(inFramePosting("Part-time noise", "PART_TIME")), new Date(base));
    // In frame, never published.
    await seed(inFramePosting("Unpublished noise"));
    return ids;
  }

  it("sideJobAcceptedOnly permits explicit acceptance only and leaves unfiltered results unchanged", async () => {
    const base = Date.now();
    const accepting = await seed({
      ...inFramePosting("Side work allowed"),
      sideJobAcceptance: { available: true, detail: "Up to 10 hours per week" },
    } as Partial<JobPosting>);
    await publish(accepting, new Date(base));
    const disclosedNo = await seed({
      ...inFramePosting("Side work unavailable"),
      sideJobAcceptance: { available: false },
    } as Partial<JobPosting>);
    await publish(disclosedNo, new Date(base - MINUTE));
    const undeclared = await seed(inFramePosting("Undeclared"));
    await publish(undeclared, new Date(base - 2 * MINUTE));

    const narrowed = await listPublishedJobsInFrame(t.db, {
      frame: listFrame(),
      sideJobAcceptedOnly: true,
    });
    expect(narrowed.total).toBe(1);
    expect(narrowed.rows.map((row) => row.jobId)).toEqual([accepting]);

    const unfiltered = await listPublishedJobsInFrame(t.db, { frame: listFrame() });
    expect(unfiltered.total).toBe(3);
  });

  it("all required skills narrow pages and totals together, combine with side work and leave results unchanged when omitted", async () => {
    const base = Date.now();
    const both = await seed({
      ...inFramePosting("Go and Kubernetes"),
      skills: ["Go"],
      skillRequirements: [{ name: "Kubernetes", necessity: "preferred" }],
      sideJobAcceptance: { available: true },
    } as Partial<JobPosting>);
    await publish(both, new Date(base));
    const goOnly = await seed({ ...inFramePosting("Go only"), skills: ["Go"] });
    await publish(goOnly, new Date(base - MINUTE));
    const google = await seed({ ...inFramePosting("Google"), skills: ["Google"] });
    await publish(google, new Date(base - 2 * MINUTE));
    const listsNothing = await seed(inFramePosting("No skills"));
    await publish(listsNothing, new Date(base - 3 * MINUTE));

    const go = await listPublishedJobsInFrame(t.db, { frame: listFrame(), skills: ["go"] });
    expect(go.total).toBe(2);
    expect(go.rows.map((row) => row.jobId)).toEqual([both, goOnly]);

    const allOf = await listPublishedJobsInFrame(t.db, {
      frame: listFrame(),
      skills: ["Go", "ｋｕｂｅｒｎｅｔｅｓ"],
    });
    expect(allOf.total).toBe(1);
    expect(allOf.rows.map((row) => row.jobId)).toEqual([both]);

    const conjoined = await listPublishedJobsInFrame(t.db, {
      frame: listFrame(),
      skills: ["Go"],
      sideJobAcceptedOnly: true,
    });
    expect(conjoined.total).toBe(1);
    expect(conjoined.rows.map((row) => row.jobId)).toEqual([both]);

    const unfiltered = await listPublishedJobsInFrame(t.db, { frame: listFrame() });
    expect(unfiltered.total).toBe(4);
    expect(unfiltered.rows.map((row) => row.jobId)).toEqual([both, goOnly, google, listsNothing]);

    // The count reads the same predicate list — one WHERE for list and count.
    expect((await countPublishedJobsInFrame(t.db, listFrame(), { skills: ["Go"] })).total).toBe(2);
    expect(
      (
        await countPublishedJobsInFrame(t.db, listFrame(), {
          skills: ["Go"],
          sideJobAcceptedOnly: true,
        })
      ).total,
    ).toBe(1);
  });

  it("pages the 10 newest rows with nextCursor, then the final row with a null cursor", async () => {
    const ids = await seedListMarket();
    const input = { frame: { ...listFrame(), employmentTypes: ["FULL_TIME" as const] } };

    const page1 = await listPublishedJobsInFrame(t.db, input);
    expect(page1.total).toBe(11);
    expect(page1.rows.map((row) => row.jobId)).toEqual(ids.slice(0, 10));
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listPublishedJobsInFrame(t.db, {
      ...input,
      cursor: page1.nextCursor ?? "",
    });
    expect(page2.total).toBe(11);
    expect(page2.rows.map((row) => row.jobId)).toEqual([ids[10]]);
    expect(page2.nextCursor).toBeNull();

    // Row material: the org join and the nested shared facts fragment.
    const row = page1.rows[0];
    expect(row?.orgName).toBe("organization A");
    expect(row?.publishedAt).toBeInstanceOf(Date);
    expect(row?.facts).toMatchObject({
      title: "In-frame 0",
      summary: "Help build the AI-native talent marketplace.",
      employmentType: "FULL_TIME",
      jobLocation: "JP-13",
      remote: "hybrid",
      published: true,
    });
  });

  it("rows sharing publishedAt order id DESC (stable keyset ties)", async () => {
    const at = new Date();
    const ids = [
      await seed(inFramePosting("Tie A")),
      await seed(inFramePosting("Tie B")),
      await seed(inFramePosting("Tie C")),
    ];
    for (const jobId of ids) await publish(jobId, at);
    const page = await listPublishedJobsInFrame(t.db, { frame: listFrame() });
    expect(page.rows.map((row) => row.jobId)).toEqual([...ids].sort().reverse());
  });

  it("offset reaches the rows the keyset walk reaches, in the same order, with the true total — and never rides with a cursor", async () => {
    const ids = await seedListMarket();
    const frame = { ...listFrame(), employmentTypes: ["FULL_TIME" as const] };

    const second = await listPublishedJobsInFrame(t.db, { frame, offset: 10, limit: 10 });
    expect(second.rows.map((row) => row.jobId)).toEqual([ids[10]]);
    expect(second.total).toBe(11);
    expect(second.nextCursor).toBeNull();

    const middle = await listPublishedJobsInFrame(t.db, { frame, offset: 3, limit: 3 });
    expect(middle.rows.map((row) => row.jobId)).toEqual(ids.slice(3, 6));
    expect(middle.nextCursor).not.toBeNull();

    const beyond = await listPublishedJobsInFrame(t.db, { frame, offset: 50, limit: 10 });
    expect(beyond).toEqual({ total: 11, rows: [], nextCursor: null });

    const page1 = await listPublishedJobsInFrame(t.db, { frame, limit: 3 });
    await expect(
      listPublishedJobsInFrame(t.db, { frame, offset: 3, cursor: page1.nextCursor ?? "" }),
    ).rejects.toThrow();
  });

  it("total matches countPublishedJobsInFrame over the same frame — with and without the employment arm — and survives an end-of-list cursor", async () => {
    await seedListMarket();
    const noArm = await listPublishedJobsInFrame(t.db, { frame: listFrame() });
    const counted = await countPublishedJobsInFrame(t.db, listFrame());
    expect(noArm.total).toBe(counted.total); // 12 — the PART_TIME row is in the frame.
    expect(noArm.total).toBe(12);

    const fullTime = { ...listFrame(), employmentTypes: ["FULL_TIME" as const] };
    const withArm = await listPublishedJobsInFrame(t.db, { frame: fullTime });
    expect(withArm.total).toBe(11);
    expect(withArm.total).toBe((await countPublishedJobsInFrame(t.db, fullTime)).total);

    // A shape-valid cursor beyond the oldest row: an empty page, the true total.
    const beyondEnd = Buffer.from(
      JSON.stringify({
        publishedAt: "1970-01-01 00:00:00+00",
        id: "00000000-0000-4000-8000-000000000000",
      }),
      "utf8",
    ).toString("base64url");
    const empty = await listPublishedJobsInFrame(t.db, { frame: fullTime, cursor: beyondEnd });
    expect(empty.rows).toEqual([]);
    expect(empty.total).toBe(11);
    expect(empty.nextCursor).toBeNull();
  });

  it("every employment type is the same no-condition spelling — an UNDISCLOSED posting stays in", async () => {
    await seedListMarket();
    // In frame, employmentType undisclosed: `NULL = ANY(...)` would drop it under any arm.
    const undisclosed = await seed(inFramePosting("Undisclosed", null));
    await publish(undisclosed, new Date(Date.now()));
    const allEmploymentTypes = [
      "FULL_TIME",
      "PART_TIME",
      "CONTRACTOR",
      "TEMPORARY",
      "INTERN",
    ] as const;

    const absent = await listPublishedJobsInFrame(t.db, { frame: listFrame(), limit: 100 });
    const all = await listPublishedJobsInFrame(t.db, {
      frame: { ...listFrame(), employmentTypes: [...allEmploymentTypes].reverse() },
      limit: 100,
    });
    expect(absent.total).toBe(13); // 11 FULL_TIME + PART_TIME + undisclosed
    expect(all.total).toBe(absent.total);
    expect(all.rows.map((row) => row.jobId)).toEqual(absent.rows.map((row) => row.jobId));
    expect(all.rows.map((row) => row.jobId)).toContain(undisclosed);

    const fullTimeOnly = await listPublishedJobsInFrame(t.db, {
      frame: { ...listFrame(), employmentTypes: ["FULL_TIME"] },
      limit: 100,
    });
    expect(fullTimeOnly.total).toBe(11);
    expect(fullTimeOnly.rows.map((row) => row.jobId)).not.toContain(undisclosed);
  });

  it("the frame's own employment arm: [] and every type count the undisclosed row in; a subset drops it — count, list and single-job membership read the same set", async () => {
    await seedListMarket();
    const undisclosed = await seed(inFramePosting("Undisclosed", null));
    await publish(undisclosed, new Date(Date.now()));
    const ALL = ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"] as const;

    // 11 FULL_TIME + PART_TIME + undisclosed under the no-condition spellings …
    const open = await countPublishedJobsInFrame(t.db, listFrame());
    expect(open.total).toBe(13);
    const every = await countPublishedJobsInFrame(t.db, {
      ...listFrame(),
      employmentTypes: [...ALL].reverse(),
    });
    expect(every.total).toBe(13);
    // … and 11 under the FULL_TIME arm: PART_TIME out, undisclosed out (NULL = ANY is never true).
    const fullTime = { ...listFrame(), employmentTypes: ["FULL_TIME" as const] };
    expect((await countPublishedJobsInFrame(t.db, fullTime)).total).toBe(11);

    // The list reads the same predicates: total and rows agree with the count.
    const listed = await listPublishedJobsInFrame(t.db, { frame: fullTime, limit: 100 });
    expect(listed.total).toBe(11);
    expect(listed.rows).toHaveLength(11);
    expect(listed.rows.map((row) => row.jobId)).not.toContain(undisclosed);
    const listedOpen = await listPublishedJobsInFrame(t.db, { frame: listFrame(), limit: 100 });
    expect(listedOpen.total).toBe(13);
    expect(listedOpen.rows.map((row) => row.jobId)).toContain(undisclosed);

    // The single-job membership read (the publication fan-out) agrees too.
    expect(await isPublishedJobInFrame(t.db, { jobId: undisclosed, frame: fullTime })).toBe(false);
    expect(await isPublishedJobInFrame(t.db, { jobId: undisclosed, frame: listFrame() })).toBe(
      true,
    );
  });

  it("the page spans employers, and orgName names each row's OWN employer", async () => {
    const mine = await seed(inFramePosting("Mine"));
    await publish(mine, new Date(Date.now()));
    const foreign = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const theirs = await createJobPosting(
      t.db,
      { organizationId: foreign },
      { posting: posting(inFramePosting("Theirs")) },
    );
    await publish(theirs.jobId, new Date(Date.now() - MINUTE));

    const page = await listPublishedJobsInFrame(t.db, {
      frame: { ...listFrame(), employmentTypes: ["FULL_TIME"] },
      limit: 100,
    });
    expect(page.total).toBe(2);
    expect(page.rows.map((row) => row.jobId)).toEqual([mine, theirs.jobId]);
    // The join follows each row's own organization, not the reader's.
    expect(page.rows.map((row) => row.orgName)).toEqual(["organization A", "organization B"]);
  });

  it("an explicit organizationId narrows the page to that employer — the 'other jobs at this company' arm", async () => {
    const mine = await seed(inFramePosting("Mine"));
    await publish(mine);
    const foreign = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const theirs = await createJobPosting(
      t.db,
      { organizationId: foreign },
      { posting: posting(inFramePosting("Theirs")) },
    );
    await publish(theirs.jobId);

    // Narrowing is the ARGUMENT's job — the reader's own organization never
    // narrows, so org A's reader can ask for org B's shelf and gets it.
    const narrowed = await listPublishedJobsInFrame(t.db, {
      frame: listFrame(),
      organizationId: foreign,
      limit: 100,
    });
    expect(narrowed.total).toBe(1);
    expect(narrowed.rows.map((row) => row.jobId)).toEqual([theirs.jobId]);
  });

  it("refuses a malformed cursor typed (InvalidCursorError) before touching the DB, and an out-of-range limit at parse", async () => {
    const reject = (cursor: string) =>
      expect(listPublishedJobsInFrame(t.db, { frame: listFrame(), cursor })).rejects.toThrow(
        InvalidCursorError,
      );
    await reject("%%% not base64url json %%%");
    await reject(Buffer.from(JSON.stringify({ id: "no timestamp" }), "utf8").toString("base64url"));
    await reject(
      Buffer.from(
        JSON.stringify({ publishedAt: "2026-07-01 00:00:00+00", id: "not-a-uuid" }),
        "utf8",
      ).toString("base64url"),
    );
    // Shape-valid but semantically impossible timestamp: the ::timestamptz
    // cast refuses typed too (translateCursorCast), never a raw SQL error.
    await reject(
      Buffer.from(
        JSON.stringify({
          publishedAt: "2026-13-01 00:00:00+00",
          id: "00000000-0000-4000-8000-000000000000",
        }),
        "utf8",
      ).toString("base64url"),
    );
    await expect(
      listPublishedJobsInFrame(t.db, { frame: listFrame(), limit: 0 }),
    ).rejects.toThrow();
    await expect(
      listPublishedJobsInFrame(t.db, { frame: listFrame(), limit: 101 }),
    ).rejects.toThrow();
  });
});

describe("countPublishedJobsInFrame skills arm (the search band's condition, ADR-0242)", () => {
  it("narrows total, newLast7Days, byCurrency and bandSatisfied through the one shared WHERE", async () => {
    // Every row is in listFrame's band (JPY 5M–8M against a 5M row), so bandSatisfied must track total.
    await publish(await seed({ ...inFramePosting("Go A"), skills: ["Go"] }));
    await publish(
      await seed({
        ...inFramePosting("Go B"),
        skillRequirements: [{ name: "Go", necessity: "required" }],
      }),
    );
    await publish(await seed({ ...inFramePosting("Rust"), skills: ["Rust"] }));
    await publish(await seed(inFramePosting("No skills")));

    const bare = await countPublishedJobsInFrame(t.db, listFrame());
    expect(bare.total).toBe(4);
    expect(bare.newLast7Days).toBe(4);
    expect(bare.byCurrency).toEqual([
      { currency: "JPY", count: 4, applied: "matched", bandSatisfied: 4 },
    ]);

    const narrowed = await countPublishedJobsInFrame(t.db, listFrame(), { skills: ["ＧＯ"] });
    expect(narrowed.total).toBe(2);
    expect(narrowed.newLast7Days).toBe(2);
    expect(narrowed.byCurrency).toEqual([
      { currency: "JPY", count: 2, applied: "matched", bandSatisfied: 2 },
    ]);

    const nothing = await countPublishedJobsInFrame(t.db, listFrame(), { skills: ["Go", "Rust"] });
    expect(nothing.total).toBe(0);
    expect(nothing.byCurrency).toEqual([]);
  });
});

describe("jobWithinSkills — input boundary and the migration's SQL function", () => {
  it("mw_normalized_job_skill_names is TOTAL over raw jsonb: missing keys, non-arrays, name-less and non-string elements never fail", async () => {
    const names = async (doc: unknown): Promise<string[]> => {
      const result = await t.db.execute<{ names: string[] }>(
        sql`SELECT mw_normalized_job_skill_names(${JSON.stringify(doc)}::jsonb) AS names`,
      );
      return result.rows[0]?.names ?? [];
    };
    expect(await names({})).toEqual([]);
    expect(await names({ skills: "Go" })).toEqual([]);
    expect(await names({ skillRequirements: [{ necessity: "required" }] })).toEqual([]);
    expect(await names({ skills: [null, 1] })).toEqual([]);
    expect(await names({ skillRequirements: ["Go", { name: 1 }] })).toEqual([]);
    // The union folds each name through mw_normalize_skill_term (0075). Compared as a
    // set: `array_agg` over the UNION ALL carries no order guarantee, and `@>` reads none.
    expect(
      (
        await names({
          skills: ["Go", "ＴｙｐｅＳｃｒｉｐｔ"],
          skillRequirements: [
            { name: "Kubernetes", necessity: "preferred" },
            { name: "パイソン", necessity: "required" },
          ],
        })
      ).sort(),
    ).toEqual(["go", "kubernetes", "typescript", "ぱいそん"].sort());
  });

  it("the predicate rides jobs_skill_names_idx: EXPLAIN under enable_seqscan = off chooses a Bitmap Index Scan on it", async () => {
    await publish(await seed({ ...inFramePosting("Go"), skills: ["Go"] }));
    const indexes = await t.db.execute<{ indexname: string }>(
      sql`SELECT indexname FROM pg_indexes WHERE tablename = 'jobs' AND indexname = 'jobs_skill_names_idx'`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(["jobs_skill_names_idx"]);

    const predicate = jobWithinSkills(["Go"]);
    if (predicate === undefined) throw new Error("unreachable");
    const plan = await t.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      // EXPLAIN cannot carry bind parameters: PREPARE the page-shaped probe
      // and EXPLAIN EXECUTE it with the literal the predicate would bind
      // (the candidate-profile planner-proof posture).
      const { sql: text, params } = tx.select({ id: jobs.id }).from(jobs).where(predicate).toSQL();
      expect(params).toEqual([["go"]]);
      await tx.execute(sql.raw(`PREPARE job_frame_planner_probe AS ${text}`));
      const result = await tx.execute(sql.raw(`EXPLAIN EXECUTE job_frame_planner_probe('{"go"}')`));
      await tx.execute(sql.raw("DEALLOCATE job_frame_planner_probe"));
      return (result.rows as Array<{ "QUERY PLAN": string }>)
        .map((row) => row["QUERY PLAN"])
        .join("\n");
    });
    expect(plan).toContain("Bitmap Index Scan on jobs_skill_names_idx");
  });
});

describe("jobEmploymentFacetOptions employment type chip vocabulary", () => {
  it("counts published postings per employmentType in enum declaration order; undisclosed has no bucket", async () => {
    // Seeded in a deliberately non-enum order to pin the TS ordering.
    await publish(await seed(inFramePosting("Intern", "INTERN")));
    await publish(await seed(inFramePosting("Full-time 1")));
    await publish(await seed(inFramePosting("Part-time", "PART_TIME")));
    await publish(await seed(inFramePosting("Full-time 2")));
    // Undisclosed employmentType: published, but never a chip.
    await publish(await seed(inFramePosting("Undisclosed", null)));
    // Unpublished CONTRACTOR: never counted.
    await seed(inFramePosting("Draft contractor", "CONTRACTOR"));
    // Another employer's published TEMPORARY: a chip like any other, because
    // the chip vocabulary describes the market, not one employer's shelf.
    const foreign = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const foreignJob = await createJobPosting(
      t.db,
      { organizationId: foreign },
      { posting: posting(inFramePosting("Foreign temp", "TEMPORARY")) },
    );
    await publish(foreignJob.jobId);

    // The frame is NOT applied — the vocabulary is all published postings',
    // across every employer.
    const expected = [
      { value: "FULL_TIME", count: 2 },
      { value: "PART_TIME", count: 1 },
      { value: "TEMPORARY", count: 1 },
      { value: "INTERN", count: 1 },
    ];
    expect(await jobEmploymentFacetOptions(t.db)).toEqual(expected);
    expect(await jobEmploymentFacetOptions(t.db)).toEqual(expected);
  });

  it("an empty market yields an empty vocabulary (no fake options)", async () => {
    expect(await jobEmploymentFacetOptions(t.db)).toEqual([]);
  });
});

describe("countPublishedJobsInFrame bandSatisfied strictness", () => {
  const frame = (): JobFrame => ({
    ...noConditions(),
    salaryRows: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
  });

  it("total includes undisclosed pay and excludes pay below the band, while only matching pay counts toward bandSatisfied", async () => {
    // Band-satisfying: max above the row.
    await publish(await seed({ baseSalary: { currency: "JPY", max: 8_000_000, unit: "YEAR" } }));
    // In the lenient frame via min-absent+max-below? No — below the row, OUT
    // of the frame entirely (lenient arm fails), so in neither number.
    await publish(await seed({ baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" } }));
    // Undisclosed salary: in `total` only — no bucket, no band.
    await publish(await seed({}));
    const counted = await countPublishedJobsInFrame(t.db, frame());
    expect(counted.total).toBe(2);
    expect(counted.byCurrency).toEqual([
      { currency: "JPY", count: 1, applied: "matched", bandSatisfied: 1 },
    ]);
  });

  it("annualizes exactly like the frame predicate: MONTH ×12 and the min-only fallback both satisfy", async () => {
    // MONTH 550k ×12 = 6.6M ≥ 6M — satisfies.
    await publish(
      await seed({ baseSalary: { currency: "JPY", min: 500_000, max: 550_000, unit: "MONTH" } }),
    );
    // max absent → COALESCE falls back to min 7M — satisfies.
    await publish(await seed({ baseSalary: { currency: "JPY", min: 7_000_000, unit: "YEAR" } }));
    const counted = await countPublishedJobsInFrame(t.db, frame());
    expect(counted.byCurrency).toEqual([
      { currency: "JPY", count: 2, applied: "matched", bandSatisfied: 2 },
    ]);
  });

  it("an empty salary-row frame has no band: every currency reports 0", async () => {
    await publish(await seed({ baseSalary: { currency: "JPY", max: 9_000_000, unit: "YEAR" } }));
    const counted = await countPublishedJobsInFrame(t.db, noConditions());
    expect(counted.byCurrency).toEqual([
      { currency: "JPY", count: 1, applied: "no_row", bandSatisfied: 0 },
    ]);
  });
});

describe("listJobsInFrameForBrowse shared browse composition", () => {
  const MINUTE = 60 * 1000;

  /** Three in-listFrame postings published newest-first; returns ids in page order. */
  async function seedBrowseRows(): Promise<string[]> {
    const base = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const jobId = await seed(inFramePosting(`Browse ${i}`));
      await publish(jobId, new Date(base - i * MINUTE));
      ids.push(jobId);
    }
    return ids;
  }

  it("returns the page rows with exactly one impression per row — surface, ranker stamped inside, observed provenance, contiguous ranks", async () => {
    const ids = await seedBrowseRows();
    const viewerToken = crypto.randomUUID();

    const page = await listJobsInFrameForBrowse(t.db, {
      frame: listFrame(),
      limit: 10,
      surface: "web:job-browse",
      viewerToken,
    });
    expect(page.total).toBe(3);
    expect(page.rows.map((row) => row.jobId)).toEqual(ids);
    expect(page.nextCursor).toBeNull();

    // logged ≡ returned: one row per returned row, in return order.
    const logged = (await t.db.select().from(impressions)).sort((a, b) => a.rank - b.rank);
    expect(logged).toHaveLength(page.rows.length);
    logged.forEach((row, index) => {
      expect(row.itemRef).toBe(page.rows[index]?.jobId);
      expect(row.itemKind).toBe("job");
      expect(row.viewerToken).toBe(viewerToken);
      expect(row.surface).toBe("web:job-browse");
      expect(row.rankerVersion).toBe(JOB_BROWSE_RANKER_VERSION);
      expect(row.provenance).toBe("observed");
      expect(row.rank).toBe(index);
      expect(row.score).toBeNull();
    });
    expect(JOB_BROWSE_RANKER_VERSION).toBe("browse:frame-recency:1");
  });

  it("a failed impressions write rejects the whole call and writes nothing (exposure-or-fail, via the injectable deps)", async () => {
    await seedBrowseRows();
    await expect(
      listJobsInFrameForBrowse(
        t.db,
        {
          frame: listFrame(),
          limit: 10,
          surface: "web:job-browse",
          viewerToken: crypto.randomUUID(),
        },
        {
          recordImpressions: async () => {
            throw new Error("impressions unavailable");
          },
        },
      ),
    ).rejects.toThrow("impressions unavailable");
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("an empty page returns the true total and logs nothing", async () => {
    expect(
      await listJobsInFrameForBrowse(t.db, {
        frame: listFrame(),
        limit: 10,
        surface: "mcp:job-frame-browse",
        viewerToken: crypto.randomUUID(),
      }),
    ).toEqual({ total: 0, rows: [], nextCursor: null });
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });

  it("an offset page logs exactly its own rows — the second page's one row, nothing past the end", async () => {
    const base = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      const jobId = await seed(inFramePosting(`Offset ${i}`));
      await publish(jobId, new Date(base - i * MINUTE));
      ids.push(jobId);
    }
    const viewerToken = crypto.randomUUID();
    const second = await listJobsInFrameForBrowse(t.db, {
      frame: listFrame(),
      offset: 10,
      limit: 10,
      surface: "web:job-browse",
      viewerToken,
    });
    expect(second.rows.map((row) => row.jobId)).toEqual([ids[10]]);
    expect(second.total).toBe(11);
    expect((await t.db.select().from(impressions)).map((row) => row.itemRef)).toEqual([ids[10]]);

    const beyond = await listJobsInFrameForBrowse(t.db, {
      frame: listFrame(),
      offset: 50,
      limit: 10,
      surface: "web:job-browse",
      viewerToken,
    });
    expect(beyond.rows).toEqual([]);
    expect(beyond.total).toBe(11);
    expect(await t.db.select().from(impressions)).toHaveLength(1);
  });
});

describe("the organization exclusion on the candidate face", () => {
  const MINUTE = 60 * 1000;

  /** Two employers, three in-frame published postings each, interleaved newest-first. */
  async function seedTwoEmployers(): Promise<{
    otherOrganizationId: string;
    ownIds: string[];
    otherIds: string[];
  }> {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const base = Date.now();
    const ownIds: string[] = [];
    const otherIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const own = await seed(inFramePosting(`Own ${i}`));
      const ownPublishedAt = base - 2 * i * MINUTE;
      await publish(own, new Date(ownPublishedAt));
      ownIds.push(own);
      const other = await createJobPosting(
        t.db,
        { organizationId: otherOrganizationId },
        { posting: posting(inFramePosting(`Other ${i}`)) },
      );
      const publishedAtMs = base - (2 * i + 1) * MINUTE;
      await publish(other.jobId, new Date(publishedAtMs));
      otherIds.push(other.jobId);
    }
    return { otherOrganizationId, ownIds, otherIds };
  }

  it.each(["count", "page", "web:job-browse", "mcp:job-frame-browse"] as const)(
    "omits jobs published by an unchecked owner during the %s read",
    async (surface) => {
      const open = await seed(inFramePosting("Open"));
      await publish(open);
      const owner = first(await t.db.insert(organizations).values({ name: "Paused" }).returning());
      const late = await createJobPosting(
        t.db,
        { organizationId: owner.id },
        { posting: posting(inFramePosting("Late")) },
      );
      const frame = listFrame();
      const isOrganizationExcluded = async (id: string) => {
        if (id === organizationId) {
          await t.other
            .update(jobs)
            .set({ publishedAt: new Date() })
            .where(eq(jobs.id, late.jobId));
        }
        return id === owner.id;
      };
      if (surface === "count") {
        expect(
          (await countPublishedJobsInFrame(t.db, frame, { isOrganizationExcluded })).total,
        ).toBe(1);
        // The next read sees both owners. Neither accepts this time.
        const checked: string[] = [];
        const count = await countPublishedJobsInFrame(t.db, frame, {
          isOrganizationExcluded: async (id) => {
            checked.push(id);
            return true;
          },
        });
        expect(checked.sort()).toEqual([organizationId, owner.id].sort());
        expect(count.total).toBe(0);
        return;
      }
      const input = { frame, limit: 2 };
      const result =
        surface === "page"
          ? await listPublishedJobsInFrame(t.db, input, { isOrganizationExcluded })
          : await listJobsInFrameForBrowse(t.db, {
              ...input,
              surface,
              isOrganizationExcluded,
              viewerToken: crypto.randomUUID(),
            });
      expect(result.total).toBe(1);
      expect(result.rows.map((row) => row.jobId)).toEqual([open]);
      if (surface !== "page") {
        const logged = await t.db.select().from(impressions);
        expect(logged.map((row) => row.itemRef)).toEqual([open]);
      }
    },
  );

  it("applies a job stop only to its owner before counting or taking offset and cursor pages", async () => {
    const { ownIds, otherIds } = await seedTwoEmployers();
    // Include a foreign job deliberately. This owner cannot stop it.
    const isOrganizationExcluded = async (id: string) =>
      id === organizationId ? new Set([first(ownIds), first(otherIds)]) : false;
    const options = { isOrganizationExcluded };
    const frame = listFrame();
    expect(await countPublishedJobsInFrame(t.db, frame, options)).toEqual({
      total: 5,
      newLast7Days: 5,
      byCurrency: [{ currency: "JPY", count: 5, applied: "matched", bandSatisfied: 5 }],
    });
    const page = await listPublishedJobsInFrame(t.db, { frame, limit: 2 }, options);
    expect(page.total).toBe(5);
    expect(page.rows.map((row) => row.jobId)).toEqual([otherIds[0], ownIds[1]]);
    if (page.nextCursor === null) throw new Error("missing continuation");
    for (const boundary of [{ offset: 2 }, { cursor: page.nextCursor }]) {
      const next = await listPublishedJobsInFrame(t.db, { frame, limit: 2, ...boundary }, options);
      expect(next.rows.map((row) => row.jobId)).toEqual([otherIds[1], ownIds[2]]);
    }
    const hidden = await seed({ ...inFramePosting("Stopped"), skills: ["Go"] });
    await publish(hidden);
    const visible = await seed({ ...inFramePosting("Open"), skills: ["Go"] });
    await publish(visible);
    const narrowed = { isOrganizationExcluded: async () => new Set([hidden]) };
    const skills = ["Go"];
    expect((await countPublishedJobsInFrame(t.db, frame, { skills, ...narrowed })).total).toBe(1);
    const result = await listPublishedJobsInFrame(t.db, { frame, skills }, narrowed);
    expect(result.rows.map((row) => row.jobId)).toEqual([visible]);
  });

  it("the count and the page drop the SAME organizations, the total and newLast7Days fall by the same number, the page fills to limit, and each organization is asked exactly once per read", async () => {
    const { otherOrganizationId, ownIds } = await seedTwoEmployers();
    const asked: string[] = [];
    const isOrganizationExcluded = async (id: string) => {
      asked.push(id);
      return id === otherOrganizationId;
    };

    const counted = await countPublishedJobsInFrame(t.db, listFrame(), { isOrganizationExcluded });
    expect(counted.total).toBe(3);
    expect(counted.newLast7Days).toBe(3);
    expect(new Set(asked)).toEqual(new Set([organizationId, otherOrganizationId]));
    expect(asked).toHaveLength(2);

    asked.length = 0;
    const page = await listPublishedJobsInFrame(
      t.db,
      { frame: listFrame(), limit: 3 },
      { isOrganizationExcluded },
    );
    expect(page.total).toBe(counted.total);
    expect(page.rows.map((row) => row.jobId)).toEqual(ownIds);
    expect(page.nextCursor).toBeNull();
    expect(asked).toHaveLength(2);

    // The keyset continues over the narrowed set: a two-row page's cursor
    // reaches the third own posting, never an excluded one.
    const short = await listPublishedJobsInFrame(
      t.db,
      { frame: listFrame(), limit: 2 },
      { isOrganizationExcluded },
    );
    expect(short.rows.map((row) => row.jobId)).toEqual(ownIds.slice(0, 2));
    expect(short.nextCursor).not.toBeNull();
    const rest = await listPublishedJobsInFrame(
      t.db,
      { frame: listFrame(), limit: 2, cursor: short.nextCursor as string },
      { isOrganizationExcluded },
    );
    expect(rest.rows.map((row) => row.jobId)).toEqual([ownIds[2]]);
    expect(rest.nextCursor).toBeNull();
  });

  it("adds up what the remaining organizations hold in each currency, and asks each organization once", async () => {
    const [mixedId, pausedId] = (
      await t.db
        .insert(organizations)
        .values([{ name: "organization B" }, { name: "organization C" }])
        .returning()
    ).map((row) => row.id) as [string, string];
    const add = async (
      ownerId: string,
      baseSalary: JobPosting["baseSalary"],
      publishedAt = new Date(),
    ) => {
      const { baseSalary: _yen, ...rest } = inFramePosting("Engineer");
      const created = await createJobPosting(
        t.db,
        { organizationId: ownerId },
        { posting: posting({ ...rest, ...(baseSalary && { baseSalary }) }) },
      );
      await publish(created.jobId, publishedAt);
    };
    const yen = { currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" } as const;
    const dollars = { currency: "USD", max: 100_000, unit: "YEAR" } as const;
    await add(organizationId, yen);
    await add(organizationId, yen, new Date(Date.now() - 30 * 24 * 60 * MINUTE));
    await add(organizationId, dollars);
    await add(mixedId, yen);
    await add(mixedId, { currency: "JPY", max: 4_000, unit: "HOUR" });
    await add(mixedId, undefined);
    await add(pausedId, yen);
    await add(pausedId, dollars);

    const asked: string[] = [];
    const counted = await countPublishedJobsInFrame(t.db, listFrame(), {
      // The answer is read through the count's own transaction, as a gate reads it (ADR-0265).
      isOrganizationExcluded: async (id, tx) => {
        const rows = await tx.select().from(organizations).where(eq(organizations.id, id));
        asked.push(...rows.map((row) => row.id));
        return id === pausedId;
      },
    });
    expect(counted).toEqual({
      total: 6,
      newLast7Days: 5,
      byCurrency: [
        { currency: "JPY", count: 4, applied: "matched", bandSatisfied: 3 },
        { currency: "USD", count: 1, applied: "no_row", bandSatisfied: 0 },
      ],
    });
    expect(asked.sort()).toEqual([organizationId, mixedId, pausedId].sort());
  });

  it("no answer handed in, or an answer of false for every organization, is today's read — and the browse composition hands the answer through and logs only the rows it returns", async () => {
    const { ownIds, otherIds } = await seedTwoEmployers();
    const everyone = [...new Set([...ownIds, ...otherIds])];
    expect((await countPublishedJobsInFrame(t.db, listFrame())).total).toBe(6);
    const asked: string[] = [];
    const never = async (id: string) => {
      asked.push(id);
      return false;
    };
    expect(
      (await countPublishedJobsInFrame(t.db, listFrame(), { isOrganizationExcluded: never })).total,
    ).toBe(6);
    expect(asked).toHaveLength(2);
    const open = await listPublishedJobsInFrame(
      t.db,
      { frame: listFrame(), limit: 10 },
      {
        isOrganizationExcluded: never,
      },
    );
    expect(open.total).toBe(6);
    expect(new Set(open.rows.map((row) => row.jobId))).toEqual(new Set(everyone));

    const page = await listJobsInFrameForBrowse(t.db, {
      frame: listFrame(),
      limit: 10,
      surface: "web:job-browse",
      viewerToken: crypto.randomUUID(),
      isOrganizationExcluded: async (id) => id !== organizationId,
    });
    expect(page.total).toBe(3);
    expect(page.rows.map((row) => row.jobId)).toEqual(ownIds);
    const logged = await t.db.select().from(impressions);
    expect(new Set(logged.map((row) => row.itemRef))).toEqual(new Set(ownIds));
  });
});

/**
 * The two narrowing person-scoped options (ADR-0241): the side-job lens and the
 * person's own `reject` rules narrow the count OUTSIDE the frame, through
 * the existing SQL twins — `sideJobAcceptedSql` (the list's facet arm) and
 * `privateConditionRejectSql` (the engine seam) — so each option's count is
 * pinned against the twin's own reading over the same rows, and the four
 * numbers move together because they share one WHERE.
 */
describe("countPublishedJobsInFrame person-scoped options: side-job lens and reject rules", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const frame = (): JobFrame => ({
    ...noConditions(),
    locations: ["JP"],
    salaryRows: [
      { currency: "JPY", min: 5_000_000, unit: "YEAR" },
      { currency: "USD", min: 120_000, unit: "YEAR" },
    ],
  });
  const jpy = { currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" } as const;
  const usd = { currency: "USD", min: 130_000, max: 150_000, unit: "YEAR" } as const;
  const sideJob = (available: boolean) =>
    ({ sideJobAcceptance: { available } }) as unknown as Partial<JobPosting>;

  /**
   * Seven in-frame published postings (M = 7): four declare side-job
   * acceptance (N = 4: A, B, E, H), three are on-site `remote: "none"`
   * (K = 3: C, D, E), and exactly one is both (E) — the one USD posting
   * published within the last 7 days, so dropping it moves `byCurrency`'s
   * USD count, its `bandSatisfied` and `newLast7Days` by one each. Plus
   * out-of-frame noise: a below-band posting and an unpublished one.
   */
  async function seedMarket(): Promise<void> {
    const old = new Date(Date.now() - 10 * DAY);
    await publish(
      await seed({ jobLocation: "JP-13", remote: "hybrid", baseSalary: jpy, ...sideJob(true) }),
      old,
    ); // A
    await publish(await seed({ jobLocation: "JP-13", baseSalary: jpy, ...sideJob(true) }), old); // B
    await publish(
      await seed({ jobLocation: "JP-13", remote: "none", baseSalary: jpy, ...sideJob(false) }),
      old,
    ); // C
    await publish(await seed({ jobLocation: "JP-13", remote: "none", baseSalary: jpy }), old); // D
    await publish(
      await seed({ jobLocation: "JP-13", remote: "none", baseSalary: usd, ...sideJob(true) }),
    ); // E — now
    await publish(await seed({ jobLocation: "JP-13", remote: "full", baseSalary: jpy }), old); // F
    await publish(
      await seed({ jobLocation: "JP-13", remote: "hybrid", baseSalary: usd, ...sideJob(true) }),
      old,
    ); // H
    await publish(
      await seed({
        jobLocation: "JP-13",
        remote: "none",
        baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
        ...sideJob(true),
      }),
    );
    await seed({ jobLocation: "JP-13", remote: "none", baseSalary: jpy, ...sideJob(true) });
  }

  async function seedPerson(): Promise<string> {
    return first(
      await t.db
        .insert(persons)
        .values({
          name: "rule holder",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "rule holder" },
          } as never,
        })
        .returning(),
    ).id;
  }

  const rejectOnSite: PrivateConditionRule = {
    kind: "reject",
    when: [{ field: "remote", anyOf: ["none"] }],
  };

  async function seedRule(personId: string, rule: PrivateConditionRule): Promise<string> {
    return first(
      await t.db
        .insert(candidatePrivateConditions)
        .values({
          personId,
          text: "Decline jobs that only offer on-site work",
          position: 0,
          classification: "auto",
          enabled: true,
          rule,
        })
        .returning(),
    ).id;
  }

  /** The seam's own reading over the frame's rows: how many the person's rules do NOT reject. */
  async function seamCount(personId: string): Promise<number> {
    const page = await listPublishedJobsInFrame(t.db, { frame: frame(), limit: 50 });
    const ids = page.rows.map((row) => row.jobId);
    const [row] = await t.db
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(
        and(
          inArray(jobs.id, ids),
          sql`NOT ${privateConditionRejectSql({
            personId: sql`${personId}::uuid`,
            servedJobId: sql`${jobs.id}`,
          })}`,
        ),
      );
    return row?.count ?? -1;
  }

  it("(a) sideJobAcceptedOnly counts N and agrees with the list's facet arm; (d) no options is M (AC1)", async () => {
    await seedMarket();
    const bare = await countPublishedJobsInFrame(t.db, frame());
    expect(bare.total).toBe(7);
    const lensed = await countPublishedJobsInFrame(t.db, frame(), { sideJobAcceptedOnly: true });
    expect(lensed.total).toBe(4);
    const list = await listPublishedJobsInFrame(t.db, {
      frame: frame(),
      sideJobAcceptedOnly: true,
    });
    expect(list.total).toBe(lensed.total);
    // `false` is the bare frame, not a "no side-job" filter.
    expect(
      (await countPublishedJobsInFrame(t.db, frame(), { sideJobAcceptedOnly: false })).total,
    ).toBe(7);
  });

  it("(b) rejectFor drops M − K through the seam's own reading; (f) a paused rule contributes nothing; a rule-less person is M (AC1)", async () => {
    await seedMarket();
    const holder = await seedPerson();
    const other = await seedPerson();
    const ruleId = await seedRule(holder, rejectOnSite);

    const rejected = await countPublishedJobsInFrame(t.db, frame(), {
      rejectFor: { personId: holder },
    });
    expect(rejected.total).toBe(4);
    expect(rejected.total).toBe(await seamCount(holder));
    expect(rejected.newLast7Days).toBe(0);
    // Another person's rules never leak into this person's count.
    expect(
      (await countPublishedJobsInFrame(t.db, frame(), { rejectFor: { personId: other } })).total,
    ).toBe(7);

    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: false })
      .where(eq(candidatePrivateConditions.id, ruleId));
    const paused = await countPublishedJobsInFrame(t.db, frame(), {
      rejectFor: { personId: holder },
    });
    expect(paused.total).toBe(7);
    expect(paused).toEqual(await countPublishedJobsInFrame(t.db, frame()));
  });

  it("(c) both options intersect (N − 1) and (e) byCurrency, bandSatisfied and newLast7Days narrow with the total (AC1)", async () => {
    await seedMarket();
    const holder = await seedPerson();
    await seedRule(holder, rejectOnSite);

    const lensed = await countPublishedJobsInFrame(t.db, frame(), { sideJobAcceptedOnly: true });
    expect(lensed).toEqual({
      total: 4,
      byCurrency: [
        { currency: "JPY", count: 2, applied: "matched", bandSatisfied: 2 },
        { currency: "USD", count: 2, applied: "matched", bandSatisfied: 2 },
      ],
      newLast7Days: 1,
    });
    const both = await countPublishedJobsInFrame(t.db, frame(), {
      sideJobAcceptedOnly: true,
      rejectFor: { personId: holder },
    });
    // E (side-job accepting, on-site, USD, published now) is the one posting
    // both arms reach: every number it sat in drops by exactly one.
    expect(both).toEqual({
      total: 3,
      byCurrency: [
        { currency: "JPY", count: 2, applied: "matched", bandSatisfied: 2 },
        { currency: "USD", count: 1, applied: "matched", bandSatisfied: 1 },
      ],
      newLast7Days: 0,
    });
  });
});

describe("relax rules beside the frame", () => {
  const ENGINEER = { id: "00000000-0000-4000-8000-0000000000e1", name: "Engineer" };
  const SALES = { id: "00000000-0000-4000-8000-0000000000e2", name: "Sales" };
  /** A number whose row is gone: the stored name would hit, the number reads unknown. */
  const ROWLESS = { id: "00000000-0000-4000-8000-0000000000e3", name: "Engineer" };
  const nameMap = (name: string) => ({ en: name, ja: name, zhHans: name, zhHant: name });
  const NAMES = new Map([ENGINEER, SALES].map(({ id, name }) => [id, nameMap(name)]));

  /** Tokyo, JPY 5M a year, never on-site every day. */
  const base = (): JobFrame => ({
    occupations: [],
    locations: ["JP-13"],
    salaryRows: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
    officeModes: { none: false, hybrid: true, full: true },
    employmentTypes: [],
  });
  const yen = (max: number) => ({ currency: "JPY", max, unit: "YEAR" as const });
  const IN: Partial<JobPosting> = {
    occupations: [ENGINEER],
    jobLocation: "JP-13",
    remote: "hybrid",
    employmentType: "FULL_TIME",
    baseSalary: yen(8_000_000),
  };
  const LOW: Partial<JobPosting> = { ...IN, baseSalary: yen(4_000_000) };
  const ONSITE: Partial<JobPosting> = { ...IN, remote: "none" };
  const JOBS = {
    inFrame: IN,
    low: LOW,
    lowPartTimeSales: { ...LOW, employmentType: "PART_TIME", occupations: [SALES] },
    lowSilent: { ...LOW, employmentType: undefined, occupations: undefined },
    lowRowless: { ...LOW, employmentType: "PART_TIME", occupations: [ROWLESS] },
    lowOnsite: { ...LOW, remote: "none" },
    onsite: ONSITE,
    onsiteSilentSalary: { ...ONSITE, baseSalary: undefined },
    onsiteDollar: { ...ONSITE, baseSalary: { currency: "USD", max: 9_000_000, unit: "YEAR" } },
    onsiteHourly: { ...ONSITE, baseSalary: { currency: "JPY", max: 9_000_000, unit: "HOUR" } },
    onsiteOsaka: { ...ONSITE, jobLocation: "JP-27" },
    osaka: { ...IN, jobLocation: "JP-27" },
    osakaSilent: { ...IN, jobLocation: "JP-27", remote: undefined },
  } satisfies Record<string, Partial<JobPosting>>;

  const salary = (
    min: number,
    scope: Extract<PrivateConditionRule, { kind: "relax_salary" }>["scope"],
  ): PrivateConditionRule => ({ kind: "relax_salary", accept: { currency: "JPY", min }, scope });
  const everyDay = (
    scope: Extract<PrivateConditionRule, { kind: "relax_workstyle" }>["scope"],
  ): PrivateConditionRule => ({ kind: "relax_workstyle", accept: ["none"], scope });
  const FULL_TIME = { field: "employmentType" as const, anyOf: ["FULL_TIME" as const] };
  const PART_TIME = { field: "employmentType" as const, anyOf: ["PART_TIME" as const] };
  const IN_TOKYO = { field: "location" as const, anyOf: ["JP-13"] };
  const IN_OSAKA = { field: "location" as const, anyOf: ["JP-27"] };

  const CASES: {
    title: string;
    frame?: Partial<JobFrame>;
    rules: PrivateConditionRule[];
    matched: (keyof typeof JOBS)[];
  }[] = [
    {
      title: "no relax rule: the base frame alone",
      rules: [{ kind: "reject", when: [FULL_TIME] }],
      matched: ["inFrame"],
    },
    {
      title: "an empty scope reaches every job",
      rules: [salary(3_000_000, [])],
      matched: ["inFrame", "low", "lowPartTimeSales", "lowSilent", "lowRowless"],
    },
    {
      title: "an empty scope reaches every job, where the rule opens every mode of attendance",
      rules: [everyDay([])],
      matched: ["inFrame", "onsite", "onsiteSilentSalary", "onsiteDollar", "onsiteHourly"],
    },
    {
      title: "every predicate of a scope must hold",
      rules: [
        everyDay([FULL_TIME, IN_TOKYO]),
        salary(3_000_000, [PART_TIME, IN_OSAKA]),
        salary(3_000_000, [IN_OSAKA, PART_TIME]),
      ],
      matched: ["inFrame", "onsite", "onsiteSilentSalary", "onsiteDollar", "onsiteHourly"],
    },
    {
      title: "an occupation scope, read by number",
      rules: [salary(3_000_000, [{ field: "occupation", anyOfTerms: ["engineer"] }])],
      matched: ["inFrame", "low"],
    },
    {
      title: "an employment type scope",
      rules: [salary(3_000_000, [FULL_TIME])],
      matched: ["inFrame", "low"],
    },
    {
      title: "a remote scope",
      rules: [
        {
          kind: "relax_location",
          accept: ["JP-27"],
          scope: [{ field: "remote", anyOf: ["hybrid"] }],
        },
      ],
      matched: ["inFrame", "osaka"],
    },
    {
      title: "a location scope, where the rule opens every mode of attendance",
      frame: { locations: ["JP"] },
      rules: [everyDay([IN_TOKYO])],
      matched: [
        "inFrame",
        "onsite",
        "onsiteSilentSalary",
        "onsiteDollar",
        "onsiteHourly",
        "osaka",
        "osakaSilent",
      ],
    },
    {
      title: "a salary scope: undisclosed, hourly and another currency are not inside",
      rules: [everyDay([{ field: "annualSalary", currency: "JPY", op: "gte", amount: 7_000_000 }])],
      matched: ["inFrame", "onsite"],
    },
    {
      title: "two rules on one preference never lend each other their scope",
      rules: [salary(3_000_000, [PART_TIME]), salary(4_500_000, [FULL_TIME])],
      matched: ["inFrame", "lowPartTimeSales", "lowRowless"],
    },
    {
      title: "two preferences, both scopes met",
      rules: [salary(3_000_000, [FULL_TIME]), everyDay([IN_TOKYO])],
      matched: [
        "inFrame",
        "low",
        "lowOnsite",
        "onsite",
        "onsiteSilentSalary",
        "onsiteDollar",
        "onsiteHourly",
      ],
    },
    {
      title: "two preferences, one scope missed",
      rules: [salary(3_000_000, [FULL_TIME]), everyDay([IN_OSAKA])],
      matched: ["inFrame", "low"],
    },
    {
      title: "an absent base condition stays absent",
      frame: { salaryRows: [] },
      rules: [salary(3_000_000, [PART_TIME])],
      matched: ["inFrame", "low", "lowPartTimeSales", "lowSilent", "lowRowless"],
    },
  ];

  it("the band keeps the registered amount: a job let in by its attendance satisfies it, one let in by a lower salary does not", async () => {
    await seedOccupationRows(t.db, [ENGINEER]);
    await publish(await seed(LOW));
    await publish(await seed(ONSITE));
    const counted = await countPublishedJobsInFrame(t.db, base(), {
      relaxRules: [salary(3_000_000, []), everyDay([])],
    });
    expect(counted.byCurrency).toEqual([
      { currency: "JPY", count: 2, applied: "matched", bandSatisfied: 1 },
    ]);
  });

  /** The rule in TypeScript: each failed axis needs one rule of its kind whose scope is definitely true. */
  function matchesInTs(job: JobPosting, frame: JobFrame, rules: PrivateConditionRule[]): boolean {
    const verdicts = assessJobAgainstFrame(job, frame);
    const axes = {
      salary: "relax_salary",
      workstyle: "relax_workstyle",
      location: "relax_location",
    };
    return (Object.keys(axes) as (keyof typeof axes)[]).every(
      (axis) =>
        verdicts[axis] !== "outside" ||
        rules.some(
          (rule) =>
            rule.kind !== "reject" &&
            rule.kind === axes[axis] &&
            rule.scope.every(
              (predicate) => evaluateConditionPredicate(job, predicate, NAMES) === "true",
            ) &&
            assessJobAgainstFrame(job, relaxFrame(frame, rule))[axis] !== "outside",
        ),
    );
  }

  it("the count, the list, the single-job read and the TypeScript predicates admit the same jobs", async () => {
    await seedOccupationRows(t.db, [ENGINEER, SALES]);
    // Raw rows: the save choke refuses the number without a row.
    const rows = await t.db
      .insert(jobs)
      .values(
        Object.entries(JOBS).map(([title, overrides]) => ({
          organizationId,
          title,
          posting: posting({ ...overrides, title } as Partial<JobPosting>),
          publishedAt: new Date("2026-07-10T00:00:00Z"),
        })),
      )
      .returning();

    for (const { title, frame: overrides, rules, matched } of CASES) {
      const frame = { ...base(), ...overrides };
      const listed = await listPublishedJobsInFrame(
        t.db,
        { frame, organizationId },
        { relaxRules: rules },
      );
      expect
        .soft(listed.rows.map((row) => row.facts.title).sort(), title)
        .toEqual([...matched].sort());
      expect.soft(listed.total, title).toBe(matched.length);
      const counted = await countPublishedJobsInFrame(t.db, frame, { relaxRules: rules });
      expect.soft(counted.total, `${title}: the count`).toBe(matched.length);
      for (const row of rows) {
        const expected = matched.includes(row.title as keyof typeof JOBS);
        const single = await isPublishedJobInFrame(t.db, {
          jobId: row.id,
          frame,
          relaxRules: rules,
        });
        expect.soft(single, `${title}: ${row.title}`).toBe(expected);
        const inTs = matchesInTs(row.posting as JobPosting, frame, rules);
        expect.soft(inTs, `${title}: ${row.title} in TypeScript`).toBe(expected);
      }
    }
  });
});

describe("a job that stopped recruiting", () => {
  it("leaves the list, its total, the count, the single-job read and the employment options, and returns once reopened", async () => {
    const open = await seed(inFramePosting("Open role"));
    const stopped = await seed(inFramePosting("Stopped role", "PART_TIME"));
    for (const jobId of [open, stopped]) await publish(jobId);
    const reads = async () => {
      const list = await listPublishedJobsInFrame(t.db, { frame: listFrame(), organizationId });
      return {
        list: list.rows.map((row) => row.jobId).sort(),
        total: list.total,
        count: (await countPublishedJobsInFrame(t.db, listFrame())).total,
        single: await isPublishedJobInFrame(t.db, { jobId: stopped, frame: listFrame() }),
        options: await jobEmploymentFacetOptions(t.db),
      };
    };
    const everything = {
      list: [open, stopped].sort(),
      total: 2,
      count: 2,
      single: true,
      options: [
        { value: "FULL_TIME", count: 1 },
        { value: "PART_TIME", count: 1 },
      ],
    };
    expect(await reads()).toEqual(everything);
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId: stopped }, state);
      expect(await reads(), state).toEqual({
        list: [open],
        total: 1,
        count: 1,
        single: false,
        options: [{ value: "FULL_TIME", count: 1 }],
      });
    }
    await setRecruitmentForTest(t.db, { organizationId, jobId: stopped }, "open");
    expect(await reads()).toEqual(everything);
  });
});
