import { randomUUID } from "node:crypto";
import {
  disclosureEvents,
  getCandidateReport,
  getPersonTimeZone,
  impressions,
  listCandidateSuggestions,
  notificationDeliveries,
  organizations,
  type Person,
  persons,
  jobs,
  recordAgentActivityEventsIfNew,
  upsertCandidateJobAssessment,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateReportOutputSchema,
  deriveReportBuckets,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getCandidateReportTool, toCandidateReportOutput } from "./candidate-report-tools";
import { countJobsInFrameTool } from "./conditions-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, `get_candidate_report` reproduces the `/reports`
 * loader's own seam — same reads, same order, same argument derivation
 * (`report.server.ts` `loadReportPage`) — so the parity assertions here are
 * frozen-clock deep-equals against that exact derivation, not against a
 * tolerance band.
 *
 * The side-effect claim (spec AC8') is measured against NON-ZERO baselines:
 * an "after the call these tables are empty" assertion passes on an empty
 * database whether or not the tool writes, so each of the four tables is
 * seeded first and the seeds are asserted non-zero inside the same test.
 */

const REPORT_TOOLS = [getCandidateReportTool, countJobsInFrameTool];
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidate: Person;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Report Ltd." }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: randomUUID() };
  candidate = await seedPerson(incompleteResume());
  // The saved zone the loader derivation resolves (never a wire parameter):
  // deliberately non-UTC, so the parity test can PROVE the tool read it.
  await t.db.update(persons).set({ timeZone: "Asia/Tokyo" }).where(eq(persons.id, candidate.id));
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A profile whose skills section is empty: the agent's assessment of job B
 * records that empty slot, so the suggestion engine's skills_empty fact fires
 * with `sourceEvent.jobId` = B — a standing request that must NOT steer the
 * report's highlight.
 */
function incompleteResume(): CandidateProfile {
  return {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Taro Report" },
    work: [{ name: "Acme", position: "Engineer", summary: "Small achievement." }],
    desiredLocations: ["JP-13"],
    desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
    mobility: "actively_looking",
  } as CandidateProfile;
}

async function seedPerson(resume: CandidateProfile): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name: resume.basics.name ?? "", resume })
      .returning(),
  );
}

async function seedPublishedJob(title: string): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          jobLocation: "JP-13",
        },
        publishedAt: daysAgo(30),
      })
      .returning(),
  ).id;
}

/**
 * The report world: job A carries an application (the furthest pair), job B
 * carries agent activity AND the assessment whose recorded gap makes the
 * skills_empty suggestion point at it — the highlight picks A (the furthest
 * pair) even though a request stands on B.
 */
async function seedReportWorld(): Promise<{ jobA: string; jobB: string }> {
  const jobA = await seedPublishedJob("Job A");
  const jobB = await seedPublishedJob("Job B");
  for (const [kind, at] of [
    ["considered", daysAgo(12)],
    ["frame_matched", daysAgo(11)],
  ] as const) {
    await recordAgentActivityEventsIfNew(t.db, { organizationId }, [
      { personId: candidate.id, kind, jobId: jobB, occurredAt: at, provenance: "inferred" },
    ]);
  }
  await openCandidacyForTest(t.db, {
    personId: candidate.id,
    jobId: jobA,
    occurredAt: daysAgo(10),
  });
  // The agent's assessment of job B recorded the empty skills slot:
  // the skills_empty fact's source event, pointing the highlight at B.
  await upsertCandidateJobAssessment(
    t.db,
    { organizationId },
    {
      personId: candidate.id,
      jobId: jobB,
      payload: {
        gaps: ["skills"],
      },
      inputDigest: `digest-${jobB}`,
      generatedAt: daysAgo(8),
    },
  );
  return { jobA, jobB };
}

/** The candidate face: explicit persona binding. */
function candidateContext(personId: string = candidate.id): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function call(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const { client, close } = await connectTools(REPORT_TOOLS, ctx);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await close();
  }
}

const reportOf = (result: ToolCallResult) =>
  z.object({ report: candidateReportOutputSchema }).parse(result.structuredContent).report;

/**
 * The loader's OWN derivation (`loadReportPage`), reproduced call for call:
 * saved zone (?? "UTC"), then the one windowed read — ISO-converted for the
 * wire. The suggestions are read beside it only for the liveness assertion:
 * they are no input of the report.
 */
async function loaderSideReport(window: "m1" | "m3" | "m6") {
  const timeZone = (await getPersonTimeZone(t.db, candidate.id)) ?? "UTC";
  const suggestions = await listCandidateSuggestions(t.db, { personId: candidate.id });
  const report = await getCandidateReport(t.db, {
    personId: candidate.id,
    window,
    timeZone,
  });
  if (report === null) throw new Error("fixture person must be readable");
  return { report, suggestions };
}

const sideEffectCounts = async () => ({
  notifications: (await t.db.select().from(notificationDeliveries)).length,
  impressions: (await t.db.select().from(impressions)).length,
  disclosures: (await t.db.select().from(disclosureEvents)).length,
});

describe("get_candidate_report ⇄ loader parity (frozen clock)", () => {
  it("deep-equals the loader derivation — a standing request does not steer the highlight, saved-zone buckets included (AC2)", async () => {
    const { jobA, jobB } = await seedReportWorld();
    // Freeze the clock AFTER seeding: the tool takes no `now` on the wire, so
    // one shared frozen instant is what makes deep-equality (generatedAt
    // included) a fair demand of two separate reads.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());

    const result = await call(candidateContext(), "get_candidate_report", {
      personId: candidate.id,
      window: "m1",
    });
    expect(result.isError).not.toBe(true);
    const toolReport = reportOf(result);

    const { report: loaderReport, suggestions } = await loaderSideReport("m1");
    expect(toolReport).toEqual(toCandidateReportOutput(loaderReport));

    // Liveness — the parity is over a REAL report, not a zero mirror:
    // the suggestion actually fired and points at job B, yet the highlight
    // stays on the furthest pair (job A) — requests no longer steer it…
    const standing = suggestions.find((one) => one.ruleKey === "skills_empty");
    expect(standing?.sourceEvent.jobId).toBe(jobB);
    expect(toolReport.highlight).not.toBeNull();
    expect(toolReport.highlight?.jobId).toBe(jobA);
    expect(jobA).not.toBe(jobB);
    // …the read model and the wire's events carry the seeded movement…
    expect(loaderReport.events.totalCount).toBeGreaterThan(0);
    expect(toolReport.events.totalCount).toBeGreaterThan(0);
    // …and the bucket boundaries used the person's SAVED zone, not UTC.
    const zoned = deriveReportBuckets({ window: "m1", now: new Date(), timeZone: "Asia/Tokyo" });
    const utc = deriveReportBuckets({ window: "m1", now: new Date(), timeZone: "UTC" });
    expect(toolReport.windowStart).toBe(zoned.windowStart.toISOString());
    expect(zoned.windowStart.toISOString()).not.toBe(utc.windowStart.toISOString());
  });

  it("omitted window = m1, the web default — never all-time (AC3)", async () => {
    await seedReportWorld();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const defaulted = reportOf(
      await call(candidateContext(), "get_candidate_report", { personId: candidate.id }),
    );
    expect(defaulted.window).toBe("m1");
    const explicit = reportOf(
      await call(candidateContext(), "get_candidate_report", {
        personId: candidate.id,
        window: "m1",
      }),
    );
    expect(defaulted).toEqual(explicit);
  });

  it("rejects a window outside m1/m3/m6 at the input boundary (AC3)", async () => {
    // The web's `resolveReportWindow` silently falls back to m1 for URL-state
    // rescue; the tool is deliberately STRICT — a bad enum is a caller bug,
    // and answering it with the default would hide the bug from the agent.
    for (const window of ["w1", "m2", "all", ""]) {
      const result = await call(candidateContext(), "get_candidate_report", {
        personId: candidate.id,
        window,
      });
      expect(result.isError, `window=${window} must be refused`).toBe(true);
    }
  });
});

describe("refusals (AC4)", () => {
  it("a foreign personId refuses persona_mismatch; an unknown one refuses not_found; neither writes a row", async () => {
    const before = await sideEffectCounts();

    const foreign = await call(candidateContext(), "get_candidate_report", {
      personId: randomUUID(),
    });
    expect(foreign.isError).toBe(true);
    expect(toolErrorEnvelopeOf(foreign)).toMatchObject({
      error: { code: "forbidden", reason: "persona_mismatch" },
    });

    // A credential that outlived its person is the one caller that reaches the
    // read model's single not-found answer.
    const missingId = randomUUID();
    const unknown = await call(candidateContext(missingId), "get_candidate_report", {
      personId: missingId,
    });
    expect(unknown.isError).toBe(true);
    expect(toolErrorEnvelopeOf(unknown)).toMatchObject({ error: { code: "not_found" } });

    expect(await sideEffectCounts()).toEqual(before);
  });
});

describe("the read writes nothing (AC8')", () => {
  it("leaves all three side-effect tables at their NON-ZERO baselines", async () => {
    await seedReportWorld();
    await t.db.insert(notificationDeliveries).values({
      provenance: "provided",
      organizationId,
      occurredAt: new Date(),
      recipientToken: candidate.subjectToken,
      kind: "proposal_received",
      channel: "in_app",
      subjectKind: "organization",
      subjectRef: organizationId,
    });
    await t.db.insert(impressions).values({
      organizationId,
      provenance: "inferred",
      occurredAt: new Date(),
      viewerToken: viewer.viewerToken,
      itemKind: "person",
      itemRef: candidate.subjectToken,
      surface: "test:baseline",
      rank: 1,
      setHash: "baseline",
      rankerVersion: "test/1",
    });
    await t.db.insert(disclosureEvents).values({
      provenance: "observed",
      occurredAt: new Date(),
      personToken: candidate.subjectToken,
      granteeOrganizationId: organizationId,
      materialId: randomUUID(),
      materialAction: "opened",
    });

    const before = await sideEffectCounts();
    // The anti-vacuity pin. Every number below is > 0, so the equality after
    // the call is a real invariance claim; were the seeding above a no-op,
    // this line is what fails instead of the comparison passing on zeros.
    for (const [table, count] of Object.entries(before)) {
      expect(count, `${table} baseline must be non-zero`).toBeGreaterThan(0);
    }

    const result = await call(candidateContext(), "get_candidate_report", {
      personId: candidate.id,
    });
    expect(result.isError).not.toBe(true);
    expect(await sideEffectCounts()).toEqual(before);
  });
});
