import {
  confirmInterviewSlot,
  eventsForJobs,
  flowForJobs,
  impressions,
  jobs,
  marketSnapshotForJobs,
  MATCH_ROUND_SURFACE,
  notificationDeliveries,
  organizations,
  persons,
  proposeInterviewSlot,
  recordImpressions,
  recordInterest,
  recordShownImpressions,
  staffRecordViewer,
  transitionCandidacy,
  trendForJobs,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  type CandidateProfile,
  type EmployerFlow,
  type EmployerReportEvents,
  type EmployerTrend,
  employerFlowOutputSchema,
  employerMarketSnapshotSchema,
  employerReportEventsOutputSchema,
  employerTrendOutputSchema,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  getEmployerReportEventsTool,
  getEmployerReportFlowTool,
  getEmployerReportMarketTool,
  getEmployerReportTrendTool,
} from "./employer-report-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the four employer report read tools remain verbatim
 * read-model pass-throughs:
 * - Tool output deep-equals the direct read-model call after ISO conversion,
 *   including the omitted-input defaults (`m1` / `"UTC"` — the web mirror);
 * - A foreign organization's published job id silently drops (empty market
 *   rows / zero cohort / empty events) with no error and no existence oracle;
 * - Reads write nothing (impressions / notification_deliveries row counts
 *   unchanged);
 * - A credential without analytics:read is refused with
 *   forbidden/insufficient_scope.
 * `generatedAt` (and only it) is compared with tolerance — the tool call and
 * the parity call cannot share a clock instant; `windowStart` is quantized to
 * calendar bucket heads by `deriveReportBuckets`, so it compares exactly.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let viewer: ViewerContext;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function seedPerson(overrides: { organizationId?: string; name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: resume as CandidateProfile,
      })
      .returning(),
  );
}

async function seedJob(overrides: { organizationId?: string; title?: string } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

/** Shared movement seed: interested → applied → screening passed → interview confirmed on one pair. */
async function seedMovement(jobId: string) {
  const candidate = await seedPerson({ name: "Hana Applicant" });
  const hirer = await seedPerson({ name: "Hirer" });
  await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
  await recordInterest(t.db, context(), {
    actorToken: hirer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: candidate.subjectToken,
    jobId,
  });
  // The candidate's own interested verb completes the pair (the mutual reach
  // opens the name under the default identity policy), then the record.
  await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId,
  });
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: applied.candidacy.id,
    to: "screening_passed",
  });
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId: applied.candidacy.id,
    startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  return { candidate, hirer };
}

async function connectedClient(
  credential: ToolCredential = { scopes: ["*"], personId: null, realm: "employer" },
) {
  const ctx: ToolContext = { db: t.db, viewer, credential };
  return await connectTools(
    [
      getEmployerReportMarketTool,
      getEmployerReportFlowTool,
      getEmployerReportTrendTool,
      getEmployerReportEventsTool,
    ],
    ctx,
  );
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const result = (await client.callTool({ name, arguments: args })) as ToolCallResult;
  expect(result.isError, `${name} must succeed`).toBeFalsy();
  return result;
}

const marketOf = (result: ToolCallResult) =>
  z.object({ market: employerMarketSnapshotSchema }).parse(result.structuredContent).market;
const flowOf = (result: ToolCallResult) =>
  z.object({ flow: employerFlowOutputSchema }).parse(result.structuredContent).flow;
const trendOf = (result: ToolCallResult) =>
  z.object({ trend: employerTrendOutputSchema }).parse(result.structuredContent).trend;
const eventsOf = (result: ToolCallResult) =>
  z.object({ events: employerReportEventsOutputSchema }).parse(result.structuredContent).events;

/** The converter the parity assertions use — the read model's Dates, ISO-stringified. */
const isoFlow = (flow: EmployerFlow) => ({
  window: flow.window,
  windowStart: flow.windowStart.toISOString(),
  generatedAt: flow.generatedAt.toISOString(),
  jobs: flow.jobs,
  total: flow.total,
});
const isoTrend = (trend: EmployerTrend) => ({
  granularity: trend.granularity,
  measurable: trend.measurable,
  points: trend.points.map((point) => ({ start: point.start.toISOString(), count: point.count })),
});
const isoEvents = (events: EmployerReportEvents) => ({
  items: events.items.map((item) => ({ ...item, occurredAt: item.occurredAt.toISOString() })),
  totalCount: events.totalCount,
});

/** Deep-equal parity minus the one clock-dependent field (`generatedAt`). */
function expectFlowParity(
  actual: ReturnType<typeof isoFlow>,
  expected: ReturnType<typeof isoFlow>,
) {
  const { generatedAt: actualAt, ...actualRest } = actual;
  const { generatedAt: expectedAt, ...expectedRest } = expected;
  expect(actualRest).toEqual(expectedRest);
  expect(Math.abs(Date.parse(actualAt) - Date.parse(expectedAt))).toBeLessThan(60_000);
}

describe("each report tool deep-equals its read model after ISO conversion", () => {
  it("get_employer_report_market: two published jobs (union non-null), same rows as marketSnapshotForJobs", async () => {
    const jobA = await seedJob({ title: "Job A" });
    const jobB = await seedJob({ title: "Job B" });
    await seedMovement(jobA.id);
    const jobIds = [jobA.id, jobB.id];

    const { client, close } = await connectedClient();
    try {
      const market = marketOf(await call(client, "get_employer_report_market", { jobIds }));
      const direct = await marketSnapshotForJobs(
        t.db,
        context(),
        { side: "staff", personId: null },
        jobIds,
      );
      expect(market).toEqual(direct);
      // Liveness: the parity is over real numbers, not a zero mirror.
      expect(market.jobs).toHaveLength(2);
      expect(market.union).not.toBeNull();
      expect(market.jobs[0]?.fit).toBeGreaterThan(0);
    } finally {
      await close();
    }
  });

  it("get_employer_report_flow: explicit window+timeZone match flowForJobs; omitted inputs = the m1/UTC web default", async () => {
    const job = await seedJob();
    await seedMovement(job.id);
    const jobIds = [job.id];

    const { client, close } = await connectedClient();
    try {
      const explicit = flowOf(
        await call(client, "get_employer_report_flow", {
          jobIds,
          window: "m6",
          timeZone: "Asia/Tokyo",
        }),
      );
      expectFlowParity(
        explicit,
        isoFlow(
          await flowForJobs(
            t.db,
            context(),
            { side: "staff", personId: null },
            { jobIds, window: "m6", timeZone: "Asia/Tokyo" },
          ),
        ),
      );
      expect(explicit.window).toBe("m6");
      // The seeded pair is a real cohort member (liveness); its confirmed interview
      // alone reaches the interviewing stage.
      expect(explicit.total.cohortSize).toBe(1);
      expect(explicit.jobs[0]?.stages.find((stage) => stage.stage === "interviewing")?.count).toBe(
        1,
      );

      // Omitted window/timeZone = the web default m1/UTC — never all-time.
      const defaulted = flowOf(await call(client, "get_employer_report_flow", { jobIds }));
      expectFlowParity(
        defaulted,
        isoFlow(
          await flowForJobs(
            t.db,
            context(),
            { side: "staff", personId: null },
            { jobIds, window: "m1", timeZone: "UTC" },
          ),
        ),
      );
      expect(defaulted.window).toBe("m1");
    } finally {
      await close();
    }
  });

  it("get_employer_report_trend: no points before a match, then the numbers of trendForJobs and of the flow's considered stage, defaults = m1/UTC", async () => {
    const job = await seedJob();
    const jobIds = [job.id];
    const { client, close } = await connectedClient();
    const trend = async (args: Record<string, unknown> = {}) =>
      trendOf(await call(client, "get_employer_report_trend", { jobIds, ...args }));
    const direct = async (window: "m1" | "m6", timeZone: string) =>
      isoTrend(
        await trendForJobs(
          t.db,
          context(),
          { side: "staff", personId: null },
          { jobIds, window, timeZone },
        ),
      );
    try {
      expect(await trend()).toEqual({ granularity: "week", measurable: false, points: [] });

      const matched = await seedPerson({ name: "Matched Candidate" });
      await recordShownImpressions(t.db, null, {
        viewerToken: matched.subjectToken,
        itemKind: "job",
        surface: MATCH_ROUND_SURFACE,
        rankerVersion: "test-ranker",
        refs: [job.id],
      });
      const defaulted = await trend();
      expect(defaulted).toEqual(await direct("m1", "UTC"));
      expect(defaulted.points.map((point) => point.count)).toEqual([1]);
      const flow = flowOf(await call(client, "get_employer_report_flow", { jobIds }));
      expect(flow.total.stages[0]).toEqual({
        stage: "considered",
        measurable: true,
        count: 1,
        rateFromPrevious: null,
      });

      const m6 = await trend({ window: "m6", timeZone: "Asia/Tokyo" });
      expect(m6).toEqual(await direct("m6", "Asia/Tokyo"));
      expect(m6.granularity).toBe("month");
    } finally {
      await close();
    }
  });

  it("get_employer_report_events: same in-window items (published/interested/applied/interview_confirmed/transition) as eventsForJobs, defaults = m1/UTC", async () => {
    const job = await seedJob();
    await seedMovement(job.id);
    const jobIds = [job.id];

    const { client, close } = await connectedClient();
    try {
      const events = eventsOf(await call(client, "get_employer_report_events", { jobIds }));
      expect(events).toEqual(
        isoEvents(
          await eventsForJobs(
            t.db,
            context(),
            { side: "staff", personId: null },
            { jobIds, window: "m1", timeZone: "UTC" },
          ),
        ),
      );
      // Liveness: the seeded movement produced the expected dated kinds.
      const kinds = events.items.map((item) => item.kind).sort();
      expect(kinds).toEqual([
        "applied",
        "interested",
        "interview_confirmed",
        "published",
        "transition",
      ]);
      expect(events.totalCount).toBe(5);
      const transition = events.items.find((item) => item.kind === "transition");
      expect(transition?.toState).toBe("screening_passed");
      expect(transition?.candidateName).toBe("Hana Applicant");
      expect(transition?.bad).toBe(false);
    } finally {
      await close();
    }
  });

  it("input validation: duplicate and empty jobIds refuse as caller bugs (no silent all-jobs coercion exists)", async () => {
    const job = await seedJob();
    const { client, close } = await connectedClient();
    try {
      for (const jobIds of [[], [job.id, job.id]]) {
        const result = (await client.callTool({
          name: "get_employer_report_market",
          arguments: { jobIds },
        })) as ToolCallResult;
        expect(result.isError).toBe(true);
      }
    } finally {
      await close();
    }
  });
});

describe("foreign organization ids silently drop without an existence oracle", () => {
  it("a foreign organization's PUBLISHED job id yields empty market rows, a zero cohort, and empty events — never an error", async () => {
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "Foreign Job" });
    // Foreign movement that must stay invisible.
    const foreignPerson = await seedPerson({
      organizationId: otherOrganizationId,
      name: "Foreign",
    });
    await seedEngineExposure(t.db, otherContext(), {
      personToken: foreignPerson.subjectToken,
      jobId: foreignJob.id,
    });
    await recordInterest(t.db, otherContext(), {
      actorToken: foreignPerson.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: foreignPerson.subjectToken,
      jobId: foreignJob.id,
    });
    const jobIds = [foreignJob.id];

    const { client, close } = await connectedClient();
    try {
      const market = marketOf(await call(client, "get_employer_report_market", { jobIds }));
      expect(market).toEqual({ jobs: [], union: null });

      const flow = flowOf(await call(client, "get_employer_report_flow", { jobIds }));
      expect(flow.total.cohortSize).toBe(0);
      expect(flow.jobs).toEqual([expect.objectContaining({ jobId: foreignJob.id, cohortSize: 0 })]);

      const events = eventsOf(await call(client, "get_employer_report_events", { jobIds }));
      expect(events).toEqual({ items: [], totalCount: 0 });
    } finally {
      await close();
    }
  });
});

describe("the four report reads write nothing", () => {
  it("impressions / notification_deliveries row counts are identical before and after all four calls", async () => {
    const job = await seedJob();
    const { candidate } = await seedMovement(job.id);
    await recordImpressions(t.db, context(), [
      {
        viewerToken: candidate.subjectToken,
        itemKind: "job",
        itemRef: job.id,
        surface: "match",
        rank: 0,
        setHash: "test-set",
        rankerVersion: "test-ranker",
        provenance: "observed",
        occurredAt: new Date(),
      },
    ]);
    const jobIds = [job.id];

    const countRows = async () => ({
      impressions: (await t.db.select({ id: impressions.id }).from(impressions)).length,
      deliveries: (
        await t.db.select({ id: notificationDeliveries.id }).from(notificationDeliveries)
      ).length,
    });
    const before = await countRows();
    // The seed produced real rows — the sweep is live, not vacuous.
    expect(before.impressions).toBeGreaterThan(0);

    const { client, close } = await connectedClient();
    try {
      // All four succeed (asserted by `call` on isError).
      await call(client, "get_employer_report_market", { jobIds });
      await call(client, "get_employer_report_flow", { jobIds });
      await call(client, "get_employer_report_trend", { jobIds });
      await call(client, "get_employer_report_events", { jobIds });
    } finally {
      await close();
    }
    expect(await countRows()).toEqual(before);
  });
});

describe("report tools require analytics:read scope", () => {
  it("a credential without analytics:read is refused forbidden/insufficient_scope on all four tools", async () => {
    const job = await seedJob();
    const { client, close } = await connectedClient({
      scopes: ["posting:read"],
      personId: null,
      realm: "employer",
    });
    try {
      for (const name of [
        "get_employer_report_market",
        "get_employer_report_flow",
        "get_employer_report_trend",
        "get_employer_report_events",
      ]) {
        const result = (await client.callTool({
          name,
          arguments: { jobIds: [job.id] },
        })) as ToolCallResult;
        expect(result.isError, `${name} must refuse`).toBe(true);
        expect(toolErrorEnvelopeOf(result)?.error).toEqual({
          code: "forbidden",
          reason: "insufficient_scope",
          details: { requiredScope: "analytics:read" },
        });
      }
    } finally {
      await close();
    }
  });

  it("an analytics:read-scoped credential succeeds (the mirror of the refusal)", async () => {
    const job = await seedJob();
    const { client, close } = await connectedClient({
      scopes: ["analytics:read"],
      personId: null,
      realm: "employer",
    });
    try {
      await call(client, "get_employer_report_market", { jobIds: [job.id] });
    } finally {
      await close();
    }
  });
});
