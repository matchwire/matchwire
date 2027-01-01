import { randomUUID } from "node:crypto";
import {
  candidatePrivateConditions,
  closeDb,
  jobs,
  organizations,
  persons,
  recordAgentActivityEventsIfNew,
  runCandidateAgentScan,
} from "@matchwire/db";
import { createTestDb, first, recordingDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile, JobPosting, PrivateConditionRule } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countMarketJobsNow, loadReportPage } from "./report.server";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), current market numbers use a window-free
 * read and remain identical across report windows while historical activity
 * changes. The harness points internal `getDb()` calls at its isolated database.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  const resume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Taro Report" },
    // One work entry: the agent's minimum material (F-10) is the work entry
    // itself, not onboarded_at (ADR-0151).
    work: [{ name: "Current Employer Ltd.", position: "Engineer" }],
    mobility: "actively_looking",
    // The scan's third interlock: a running person carries at
    // least one desired location.
    desiredLocations: ["JP-13"],
  };
  personId = first(
    await t.db
      .insert(persons)
      .values({ name: "Taro Report", resume: resume as unknown as CandidateProfile })
      .returning(),
  ).id;
});

async function seedPublishedJob(
  title: string,
  overrides: Partial<JobPosting> = {},
  ownerId: string = organizationId,
): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: ownerId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          jobLocation: "JP-13",
          ...overrides,
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** The fixture person's stored profile, re-read (the market read takes the row as stored). */
async function storedResume(): Promise<CandidateProfile> {
  const [row] = await t.db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId));
  if (row === undefined) throw new Error("fixture person missing");
  return row.resume;
}

async function setIntent(intent: { mobility?: string; sideJobDesire?: string }): Promise<void> {
  const { mobility: _mobility, sideJobDesire: _side, ...rest } = await storedResume();
  await t.db
    .update(persons)
    .set({ resume: { ...rest, ...intent } as unknown as CandidateProfile })
    .where(eq(persons.id, personId));
}

describe("loadReportPage market invariants", () => {
  it("keeps the market identical across m1/m3/m6 while the report window moves", async () => {
    await seedPublishedJob("Founding Engineer");
    const jobB = await seedPublishedJob("Platform Engineer");
    // Some windowed activity, so the report side demonstrably varies.
    await recordAgentActivityEventsIfNew(t.db, { organizationId }, [
      {
        personId,
        kind: "considered",
        jobId: jobB,
        occurredAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000), // ~1.5 months ago
        provenance: "inferred",
      },
    ]);

    const m1 = await loadReportPage(personId, "m1");
    const m3 = await loadReportPage(personId, "m3");
    const m6 = await loadReportPage(personId, "m6");

    // Market = now: byte-identical across windows because no window argument exists.
    expect(m1.market).not.toBeNull();
    expect(m1.market?.count.total).toBe(2);
    expect(m3.market).toEqual(m1.market);
    expect(m6.market).toEqual(m1.market);

    // The windowed side moves: the ~1.5-month-old event is outside m1 (quiet)
    // and inside m3/m6 (normal, and the period's one case).
    expect(m1.report?.status).toBe("quiet");
    expect(m1.report?.highlight).toBeNull();
    for (const wide of [m3, m6]) {
      expect(wide.report?.status).toBe("normal");
      expect(wide.report?.highlight?.entries.map((entry) => entry.stage)).toEqual(["considered"]);
    }
    expect(m1.report?.window).toBe("m1");
    expect(m3.report?.window).toBe("m3");

    expect(Object.keys(m1).sort()).toEqual(
      ["hasProfileMaterial", "jobTitles", "market", "report", "timeZone", "window"].sort(),
    );
  });

  it("fails closed: an unknown person yields no report and no market", async () => {
    const page = await loadReportPage(randomUUID(), "m1");
    expect(page.report).toBeNull();
    expect(page.market).toBeNull();
  });
});

/**
 * The market read is the population matching can draw from (ADR-0241): the
 * saved conditions' frame, loosened by the person's live relaxations and
 * narrowed by the person's own side-job lens and live `reject` rules — the
 * report's tiles and the home row read it through the one `countMarketJobsNow`.
 */
describe("countMarketJobsNow: the side-job lens and the person's reject rules (AC2)", () => {
  it("a side-job-only person counts only side-job-accepting postings, and the report's market says the same", async () => {
    await seedPublishedJob("Founding Engineer");
    await seedPublishedJob("Part-time Advisor", {
      sideJobAcceptance: { available: true },
    } as Partial<JobPosting>);
    await setIntent({ mobility: "not_looking", sideJobDesire: "open" });

    const count = await countMarketJobsNow(t.db, { personId, resume: await storedResume() });
    expect(count.total).toBe(1);
    const page = await loadReportPage(personId, "m1");
    expect(page.report?.status).not.toBe("paused");
    expect(page.market?.count.total).toBe(1);
  });

  it("an outward job-change person counts the bare frame — the side-job arm never narrows a full lens", async () => {
    await seedPublishedJob("Founding Engineer");
    await seedPublishedJob("Part-time Advisor", {
      sideJobAcceptance: { available: true },
    } as Partial<JobPosting>);
    for (const sideJobDesire of ["open", "not_open"]) {
      await setIntent({ mobility: "actively_looking", sideJobDesire });
      const count = await countMarketJobsNow(t.db, { personId, resume: await storedResume() });
      expect(count.total).toBe(2);
      expect((await loadReportPage(personId, "m1")).market?.count.total).toBe(2);
    }
  });

  it("a live reject rule drops its postings at read time; pausing it (enabled: false) restores the count with no scan", async () => {
    await seedPublishedJob("Founding Engineer", { remote: "hybrid" });
    await seedPublishedJob("On-site Only", { remote: "none" });
    const [rule] = await t.db
      .insert(candidatePrivateConditions)
      .values({
        personId,
        text: "Decline jobs that only offer on-site work",
        position: 0,
        classification: "auto",
        enabled: true,
        rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none"] }] },
      })
      .returning();
    if (rule === undefined) throw new Error("rule insert returned nothing");

    const resume = await storedResume();
    expect((await countMarketJobsNow(t.db, { personId, resume })).total).toBe(1);
    expect((await loadReportPage(personId, "m1")).market?.count.total).toBe(1);

    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: false })
      .where(eq(candidatePrivateConditions.id, rule.id));
    expect((await countMarketJobsNow(t.db, { personId, resume })).total).toBe(2);
    expect((await loadReportPage(personId, "m1")).market?.count.total).toBe(2);
  });
});

describe("countMarketJobsNow: the person's relaxations", () => {
  async function addRule(rule: PrivateConditionRule, position: number): Promise<string> {
    return first(
      await t.db
        .insert(candidatePrivateConditions)
        .values({
          personId,
          text: `condition ${position}`,
          position,
          classification: "auto",
          enabled: true,
          rule,
        })
        .returning(),
    ).id;
  }

  async function setPreferences(preferences: Partial<CandidateProfile>): Promise<void> {
    await t.db
      .update(persons)
      .set({ resume: { ...(await storedResume()), ...preferences } })
      .where(eq(persons.id, personId));
  }

  /** The number both faces draw from: the shared derivation and the report's tile. */
  async function totals(): Promise<(number | undefined)[]> {
    const count = await countMarketJobsNow(t.db, { personId, resume: await storedResume() });
    return [count.total, (await loadReportPage(personId, "m1")).market?.count.total];
  }

  const everyDayInTokyo: PrivateConditionRule = {
    kind: "relax_workstyle",
    accept: ["none"],
    scope: [{ field: "location", anyOf: ["JP-13"] }],
  };

  it("counts the job inside the scope and not the one outside, follows the switch, and yields to a reject rule", async () => {
    await setPreferences({
      desiredLocations: ["JP"],
      desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
    });
    await seedPublishedJob("Hybrid", { remote: "hybrid" });
    await seedPublishedJob("On-site in Tokyo", { remote: "none" });
    await seedPublishedJob("On-site in Osaka", { remote: "none", jobLocation: "JP-27" });
    expect(await totals()).toEqual([1, 1]);

    const relaxation = await addRule(everyDayInTokyo, 0);
    expect(await totals()).toEqual([2, 2]);

    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: false })
      .where(eq(candidatePrivateConditions.id, relaxation));
    expect(await totals()).toEqual([1, 1]);

    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: true })
      .where(eq(candidatePrivateConditions.id, relaxation));
    await addRule({ kind: "reject", when: [{ field: "remote", anyOf: ["none"] }] }, 1);
    expect(await totals()).toEqual([1, 1]);
  });

  it("names only the currency whose amount a relaxation lowers, and leaves the saved amounts as they are", async () => {
    await setPreferences({
      desiredSalaries: [
        { currency: "JPY", min: 8_000_000, unit: "YEAR" },
        { currency: "USD", min: 90_000, unit: "YEAR" },
      ],
    });
    await addRule(everyDayInTokyo, 0);
    await addRule(
      { kind: "relax_salary", accept: { currency: "USD", min: 100_000 }, scope: [] },
      1,
    );
    expect((await loadReportPage(personId, "m1")).market?.loweredCurrencies).toEqual([]);

    await addRule(
      { kind: "relax_salary", accept: { currency: "JPY", min: 7_000_000 }, scope: [] },
      2,
    );
    const { market } = await loadReportPage(personId, "m1");
    expect(market?.loweredCurrencies).toEqual(["JPY"]);
    expect(market?.salaryMinByCurrency).toEqual({ JPY: 8_000_000, USD: 90_000 });
  });
});

/**
 * An organization that does not accept new relationships now is outside the
 * population matching can draw from, so its jobs are outside the market count
 * (ADR-0241). The verdict is the edition's gate, asked anew by every read.
 */
describe("countMarketJobsNow: organizations that do not accept new relationships", () => {
  const yen: Partial<JobPosting> = {
    baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
  };
  let otherOrganizationId: string;

  beforeEach(async () => {
    otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    await t.db
      .update(persons)
      .set({
        resume: {
          ...(await storedResume()),
          desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
        },
      })
      .where(eq(persons.id, personId));
    await seedPublishedJob("Founding Engineer", yen);
    await seedPublishedJob("Platform Engineer", yen, otherOrganizationId);
  });
  afterEach(restoreCommunityEdition);

  /** What one or two jobs like the seeded ones read as, in all four numbers. */
  function market(jobCount: number) {
    return {
      total: jobCount,
      newLast7Days: jobCount,
      byCurrency: [
        { currency: "JPY", count: jobCount, applied: "matched", bandSatisfied: jobCount },
      ],
    };
  }

  it("leaves a paused organization's job out of every number of both reads, and counts it again at the next read after the pause", async () => {
    let isPaused = true;
    const { asked } = await loadPausedOrganizations((id) => isPaused && id === otherOrganizationId);
    const resume = await storedResume();

    expect(await countMarketJobsNow(t.db, { personId, resume })).toMatchObject(market(1));
    expect(asked.sort()).toEqual([organizationId, otherOrganizationId].sort());
    expect((await loadReportPage(personId, "m1")).market?.count).toMatchObject(market(1));

    isPaused = false;
    expect(await countMarketJobsNow(t.db, { personId, resume })).toMatchObject(market(2));
    expect((await loadReportPage(personId, "m1")).market?.count).toMatchObject(market(2));
  });

  it("removes only the paused sibling from every report total", async () => {
    const stopped = await seedPublishedJob("On hold", yen);
    await loadPausedOrganizations(() => false, [stopped]);
    expect((await loadReportPage(personId, "m1")).market?.count).toMatchObject(market(2));
    await restoreCommunityEdition();
    expect((await loadReportPage(personId, "m1")).market?.count).toMatchObject(market(3));
  });

  it("sends one count and reads no organization while no gate is registered", async () => {
    const { db, queries } = recordingDb(t.pool);
    const count = await countMarketJobsNow(db, { personId, resume: await storedResume() });
    expect(count).toMatchObject(market(2));
    expect(queries.filter((query) => query.includes('from "jobs"'))).toHaveLength(1);
    // The count returns nothing per organization: its columns name none.
    expect(
      queries.filter((query) => query.split(' from "jobs"')[0]?.includes('"organization_id"')),
    ).toEqual([]);
  });
});

describe("the daily scan reaches the report end to end (AC12)", () => {
  it("goes from a quiet report to a normal one with no change to the report surface", async () => {
    await seedPublishedJob("Founding Engineer");
    await seedPublishedJob("Platform Engineer");
    // Intent enabled and profile complete — the running example for the state rule.
    await t.db
      .update(persons)
      .set({ onboardedAt: new Date("2026-07-01T00:00:00Z") })
      .where(eq(persons.id, personId));

    const before = await loadReportPage(personId, "m1");
    expect(before.report?.status).toBe("quiet");
    expect(before.report?.highlight).toBeNull();

    const result = await runCandidateAgentScan(t.db);
    expect(result).toEqual({ scanned: 1, running: 1, inserted: 4 });

    // No desires are stored, so the derived frame carries no condition and every published
    // posting is also a frame match: the period's one case carries both stages.
    const after = await loadReportPage(personId, "m1");
    expect(after.report?.status).toBe("normal");
    expect(after.report?.highlight?.entries.map((entry) => entry.stage).sort()).toEqual([
      "considered",
      "frame_matched",
    ]);
  });
});
