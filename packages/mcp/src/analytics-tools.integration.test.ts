import {
  confirmInterviewSlot,
  jobs,
  matchOutcomes,
  organizations,
  persons,
  proposeInterviewSlot,
  recordImpressions,
  recordInterest,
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
  employerActivitySummarySchema,
  jobFunnelSummarySchema,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getEmployerActivitySummaryTool, listJobFunnelSummariesTool } from "./analytics-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext } from "./tool";

/**
 * With a real database, the two employer analytics read tools remain verbatim
 * read-model pass-throughs: seeded organization numbers through the tool, window
 * math, and the funnel list's keyset pages. The read model's own rules — empty
 * organization zero-fill, no cross-organization bleed, suppressed signals
 * changing nothing, the erasure-proof funnel and reads writing nothing — are
 * held by `packages/db`'s analytics integration tests.
 * Assertions are scoped to this suite's own seed identities. The complete
 * `tools/list` surface is held by `tool-scope.test.ts`'s name-set equality
 * and `tool-surface.test.ts`'s snapshots.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let t: TestDb;
let organizationId: string;
let viewer: ViewerContext;

const context = () => ({ organizationId });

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

async function seedJob(
  overrides: { organizationId?: string; title?: string; createdAt?: Date } = {},
) {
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
        ...(overrides.createdAt !== undefined && { createdAt: overrides.createdAt }),
      })
      .returning(),
  );
}

async function seedImpression(
  ctx: { organizationId: string },
  input: { viewerToken: string; jobId: string; surface?: string; occurredAt?: Date },
) {
  await recordImpressions(t.db, ctx, [
    {
      viewerToken: input.viewerToken,
      itemKind: "job",
      itemRef: input.jobId,
      surface: input.surface ?? "match",
      rank: 0,
      setHash: "test-set",
      rankerVersion: "test-ranker",
      provenance: "observed",
      occurredAt: input.occurredAt ?? new Date(),
    },
  ]);
}

async function connectedClient() {
  const ctx: ToolContext = {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
  return await connectTools([getEmployerActivitySummaryTool, listJobFunnelSummariesTool], ctx);
}

async function call(client: Client, name: string): Promise<ToolCallResult> {
  const result = (await client.callTool({ name, arguments: {} })) as ToolCallResult;
  expect(result.isError, `${name} must succeed`).toBeFalsy();
  return result;
}

const summaryOf = (result: ToolCallResult) =>
  z.object({ summary: employerActivitySummarySchema }).parse(result.structuredContent).summary;

describe("get_employer_activity_summary", () => {
  it("returns the seeded organization's numbers; a backdated event lands in total but not last30d", async () => {
    const candidate = await seedPerson({ name: "Candidate" });
    const hirer = await seedPerson({ name: "Hirer" });
    const job = await seedJob();

    // Impressions on two surfaces — the "match" one backdated 31 days. One
    // candidate saw both, so the overall reach is one person (ADR-0072).
    await seedImpression(context(), {
      viewerToken: candidate.subjectToken,
      jobId: job.id,
      surface: "match",
      occurredAt: daysAgo(31),
    });
    await seedImpression(context(), {
      viewerToken: candidate.subjectToken,
      jobId: job.id,
      surface: "search",
      occurredAt: daysAgo(1),
    });
    // Interest received (candidate → job) and sent (organization scout → person).
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    await recordInterest(t.db, context(), {
      actorToken: hirer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    // The candidate's second interested verb, a record and an outcome.
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });
    await t.db.insert(matchOutcomes).values({
      organizationId: organizationId,
      provenance: "provided",
      occurredAt: new Date(),
      personToken: candidate.subjectToken,
      jobId: job.id,
      kind: "hired",
    });

    const { client, close } = await connectedClient();
    try {
      // structuredContent validates against the declared outputSchema.
      const summary = summaryOf(await call(client, "get_employer_activity_summary"));
      expect(summary.total.impressions).toEqual({
        total: 1,
        bySurface: { match: 1, search: 1 },
      });
      expect(summary.last30d.impressions).toEqual({
        total: 1,
        bySurface: { match: 0, search: 1 },
      });
      // 2 = the candidate's two interested verbs; the employer's offer counts as sent.
      expect(summary.total.interestsReceived).toBe(2);
      expect(summary.total.interestsSent).toBe(1);
      expect(summary.total.applications).toBe(1);
      // mutual_interest: the received and sent pair above completes
      // a mutual match, and recordInterest emits its outcome row (ADR-0084).
      expect(summary.total.outcomes).toEqual({
        mutual_interest: 1,
        agreed: 0,
        hired: 1,
        withdrawn: 0,
        declined: 0,
      });
    } finally {
      await close();
    }
  });
});

describe("list_job_funnel_summaries", () => {
  it("counts a confirmed interview as interviewing without a stage change", async () => {
    const candidate = await seedPerson({ name: "Candidate" });
    const job = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidate.id,
      jobId: job.id,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() + DAY_MS),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const { client, close } = await connectedClient();
    try {
      const { funnels } = z
        .object({ funnels: z.array(jobFunnelSummarySchema) })
        .parse((await call(client, "list_job_funnel_summaries")).structuredContent);
      expect(funnels.map((funnel) => funnel.reached)).toEqual([
        expect.objectContaining({ applied: 1, screening_passed: 0, interviewing: 1 }),
      ]);
    } finally {
      await close();
    }
  });

  it("walks pages by keyset cursor and refuses a bad cursor", async () => {
    await seedJob({ title: "One", createdAt: daysAgo(3) });
    await seedJob({ title: "Two", createdAt: daysAgo(2) });
    await seedJob({ title: "Three", createdAt: daysAgo(1) });
    const { client, close } = await connectedClient();
    try {
      const callList = async (args: Record<string, unknown>) =>
        (await client.callTool({
          name: "list_job_funnel_summaries",
          arguments: args,
        })) as ToolCallResult;
      await expectPagedWalk({
        call: callList,
        itemsField: "funnels",
        keyOf: (entry) => (entry as { jobId: string }).jobId,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_job_funnel_summaries");
    } finally {
      await close();
    }
  });
});
