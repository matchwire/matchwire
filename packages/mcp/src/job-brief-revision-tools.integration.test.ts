import {
  candidateEvaluations,
  createCandidateProfile,
  createJobPosting,
  createPendingBriefRevisionProposal,
  getBriefRevisionProposal,
  getJobBriefRecord,
  matchDeclines,
  orgMemberships,
  organizations,
  saveJobBrief,
  upsertJobFitReport,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type BriefRevisionProposalPayload,
  CANDIDATE_PROFILE_VERSION,
  JOB_FIT_REJUDGE_TASK,
  JOB_POSTING_VERSION,
  type JobPosting,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  applyJobBriefRevisionProposalTool,
  dismissJobBriefRevisionProposalTool,
  getJobBriefRevisionProposalTool,
} from "./job-brief-revision-tools";
import { getJobBriefTool } from "./job-brief-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const NOW = new Date();
const NO_SUCH_JOB = "no such job posting in this organization";

const posting = (title = "Founding SRE"): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title,
  description: "Build the marketplace.",
  hiringOrganization: { name: "matchwire" },
});

const BRIEF = {
  meetCriteria: "Meet candidates who can explain design decisions.",
  declineCriteria: "Decline candidates with only contract development experience.",
};

const REF_A = "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01";
const REF_B = "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02";

let t: TestDb;
let organizationId: string;
let viewer: ViewerContext;
let staffId: string;
let candidateId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "revision organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: staffId } = await createCandidateProfile(t.db, {
    resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Review" } },
  }));
  await t.db.insert(orgMemberships).values({ organizationId, personId: staffId, role: "member" });
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Yamada" } },
  }));
});

const ALL_TOOLS = [
  getJobBriefRevisionProposalTool,
  applyJobBriefRevisionProposalTool,
  dismissJobBriefRevisionProposalTool,
  getJobBriefTool,
];

async function connectedClient(
  credential: ToolCredential = { scopes: ["*"], personId: null, realm: "employer" },
) {
  const ctx: ToolContext = { db: t.db, viewer, credential };
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const readOutput = z.object(getJobBriefRevisionProposalTool.outputSchema);
const applyOutput = z.object(applyJobBriefRevisionProposalTool.outputSchema);
const dismissOutput = z.object(dismissJobBriefRevisionProposalTool.outputSchema);

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true);
  return toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;
}

async function seedJob(context = { organizationId }): Promise<string> {
  const { jobId } = await createJobPosting(t.db, context, { posting: posting() });
  return jobId;
}

async function seedBrief(jobId: string, context = { organizationId }): Promise<number> {
  const { version } = await saveJobBrief(t.db, context, { jobId, brief: BRIEF });
  return version;
}

function payloadOf(): BriefRevisionProposalPayload {
  return {
    items: [
      {
        id: "meet_add-1",
        kind: "meet_add",
        currentText: null,
        proposedText: "Meet candidates who have operated SaaS products.",
        rationale: "Repeated declines cite insufficient operations experience.",
        evidenceRefs: [REF_A, REF_B],
      },
      {
        id: "decline_rephrase-1",
        kind: "decline_rephrase",
        currentText: "Decline candidates with only contract development experience.",
        proposedText:
          "Ask candidates with only contract development experience about interest in our product.",
        rationale: "Former contractors always receive declines without follow-up questions.",
        evidenceRefs: [REF_A, REF_B],
      },
    ],
  };
}

async function seedPending(
  jobId: string,
  briefVersion: number,
  options: {
    payload?: BriefRevisionProposalPayload;
    context?: { organizationId: string };
  } = {},
): Promise<string> {
  const proposal = await createPendingBriefRevisionProposal(
    t.db,
    options.context ?? { organizationId },
    {
      jobId,
      briefVersion,
      payload: options.payload ?? payloadOf(),
      inputDigest: `digest-${crypto.randomUUID()}`,
      modelId: "test-model",
      generatedAt: NOW,
    },
  );
  return proposal.id;
}

/**
 * The `agent:job_fit_rejudge` rows in the queue, by payload. Filtered by task:
 * the seeds' own `rag:reindex_*` rows (createCandidateProfile, createJobPosting)
 * share the queue and are not this test's subject.
 */
async function rejudgeJobs(): Promise<unknown[]> {
  const rows = await t.db.execute(
    sql`SELECT j.payload
        FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
        WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
  );
  return rows.rows.map((row) => row.payload);
}

describe("get_job_brief_revision_proposal (AC1)", () => {
  it("returns proposal: null for a visible job with nothing pending, and the resolved proposal when one is", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const { client, close } = await connectedClient();
    try {
      const empty = await call(client, "get_job_brief_revision_proposal", { jobId });
      expect(empty.isError).toBeUndefined();
      expect(readOutput.parse(empty.structuredContent)).toEqual({ jobId, proposal: null });

      const { personId: otherId } = await createCandidateProfile(t.db, {
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Other Candidate" } },
      });
      const recent = NOW;
      const older = new Date(recent.getTime() - 86_400_000);
      // The oldest row has the lowest ID. The evaluation wins the tie with the newer decline.
      const oldId = "10000000-0000-4000-8000-000000000001";
      const evaluationId = "20000000-0000-4000-8000-000000000002";
      const newId = "30000000-0000-4000-8000-000000000003";
      await t.db.insert(matchDeclines).values([
        {
          id: oldId,
          organizationId,
          personId: candidateId,
          jobId,
          kind: "requirements_unmet",
          note: "Lacks operations experience",
          createdAt: older,
        },
        {
          id: newId,
          organizationId,
          personId: otherId,
          jobId,
          kind: "requirements_unmet",
          note: "No production deployments",
          createdAt: recent,
        },
      ]);
      await t.db.insert(candidateEvaluations).values({
        id: evaluationId,
        organizationId,
        personId: candidateId,
        grade: "B",
        note: "Superficial design explanation",
        createdAt: older,
        updatedAt: recent,
      });
      const payload = payloadOf();
      const [meet, decline] = payload.items;
      if (!meet || !decline) throw new Error("Expected two proposed changes");
      meet.evidenceRefs = [oldId, REF_A, newId, evaluationId];
      decline.evidenceRefs = [newId, oldId];
      payload.items.push({
        id: "question_add-1",
        kind: "question_add",
        currentText: null,
        proposedText: "Which services did you operate?",
        rationale: "Ask about production experience.",
        evidenceRefs: [REF_A, REF_B],
      });
      const proposalId = await seedPending(jobId, version, { payload });
      // One judged pair on record: the impact line counts it (a constant
      // `{ total: 0 }` would not pass).
      await upsertJobFitReport(
        t.db,
        { organizationId },
        {
          jobId,
          personId: candidateId,
          payload: {
            briefVersion: version,
            profileVersion: null,
            disclosureLevel: "full",
            judgments: [{ criterionId: "meet-1", verdict: "unknown", evidence: null }],
            reading: "weak",
          },
          inputDigest: "digest-fit",
          modelId: "test-model",
          generatedAt: NOW,
        },
      );
      const result = await call(client, "get_job_brief_revision_proposal", { jobId });
      const filled = readOutput.parse(result.structuredContent);
      expect(filled.proposal).toMatchObject({
        proposalId,
        briefVersion: version,
        briefMoved: false,
        generatedAt: NOW.toISOString(),
        impact: { total: 1, positive: 0, even: 0, weak: 1 },
      });
      expect(filled.proposal?.items[1]).toMatchObject({
        kind: "decline_rephrase",
        currentText: "Decline candidates with only contract development experience.",
        proposedText:
          "Ask candidates with only contract development experience about interest in our product.",
      });
      const oldDecline = {
        id: oldId,
        source: "decline",
        label: "requirements_unmet",
        note: "Lacks operations experience",
        occurredAt: older.toISOString(),
      };
      const evaluation = {
        id: evaluationId,
        source: "evaluation",
        label: "B",
        note: "Superficial design explanation",
        occurredAt: recent.toISOString(),
      };
      const newDecline = {
        id: newId,
        source: "decline",
        label: "requirements_unmet",
        note: "No production deployments",
        occurredAt: recent.toISOString(),
      };
      expect(filled.proposal?.items.map(({ id, evidence }) => ({ id, ...evidence }))).toEqual([
        {
          id: "meet_add-1",
          declineCount: 2,
          evaluationCount: 1,
          missingCount: 1,
          entries: [evaluation, newDecline, oldDecline],
        },
        {
          id: "decline_rephrase-1",
          declineCount: 2,
          evaluationCount: 0,
          missingCount: 0,
          entries: [newDecline, oldDecline],
        },
        { id: "question_add-1", declineCount: 0, evaluationCount: 0, missingCount: 2, entries: [] },
      ]);
      const shown = JSON.stringify(result.structuredContent);
      expect(shown).not.toContain(REF_A);
      expect(shown).not.toContain(REF_B);
      const stored = await getBriefRevisionProposal(t.db, { organizationId }, jobId);
      expect(stored?.payload.items.map((item) => item.evidenceRefs)).toEqual([
        [oldId, REF_A, newId, evaluationId],
        [newId, oldId],
        [REF_A, REF_B],
      ]);

      // A manual edit after generation: the read says the brief moved.
      await saveJobBrief(
        t.db,
        { organizationId },
        {
          jobId,
          brief: { ...BRIEF, meetCriteria: "Manually revised meeting criteria." },
        },
      );
      const moved = readOutput.parse(
        (await call(client, "get_job_brief_revision_proposal", { jobId })).structuredContent,
      );
      expect(moved.proposal?.briefMoved).toBe(true);
    } finally {
      await close();
    }
  });

  it("a decided proposal has left the screen: the read answers null, not the latest decided row", async () => {
    const jobId = await seedJob();
    const proposalId = await seedPending(jobId, await seedBrief(jobId));
    const { client, close } = await connectedClient();
    try {
      await call(client, "dismiss_job_brief_revision_proposal", {
        actorPersonId: staffId,
        jobId,
        proposalId,
      });
      const read = await call(client, "get_job_brief_revision_proposal", { jobId });
      expect(readOutput.parse(read.structuredContent)).toEqual({ jobId, proposal: null });
    } finally {
      await close();
    }
  });
});

describe("no existence oracle (AC2)", () => {
  it("all three tools refuse a nonexistent id and another organization's real job — pending or not — with the SAME stable not_found", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other" }).returning(),
    ).id;
    const other = { organizationId: otherOrganizationId };
    const foreignJobId = await seedJob(other);
    const foreignProposalId = await seedPending(
      foreignJobId,
      await seedBrief(foreignJobId, other),
      {
        context: other,
      },
    );
    const nonexistentId = crypto.randomUUID();
    const { client, close } = await connectedClient();
    try {
      const results = await Promise.all([
        call(client, "get_job_brief_revision_proposal", { jobId: nonexistentId }),
        call(client, "get_job_brief_revision_proposal", { jobId: foreignJobId }),
        call(client, "apply_job_brief_revision_proposal", {
          actorPersonId: staffId,
          jobId: nonexistentId,
          proposalId: foreignProposalId,
          itemIds: ["meet_add-1"],
        }),
        call(client, "apply_job_brief_revision_proposal", {
          actorPersonId: staffId,
          jobId: foreignJobId,
          proposalId: foreignProposalId,
          itemIds: ["meet_add-1"],
        }),
        call(client, "dismiss_job_brief_revision_proposal", {
          actorPersonId: staffId,
          jobId: nonexistentId,
          proposalId: foreignProposalId,
        }),
        call(client, "dismiss_job_brief_revision_proposal", {
          actorPersonId: staffId,
          jobId: foreignJobId,
          proposalId: foreignProposalId,
        }),
      ]);
      for (const result of results) {
        expect(errorOf(result)).toEqual({ code: "not_found" });
        expect(first(result.content).text).toBe(NO_SUCH_JOB);
      }
      // Byte-identical to the read path's own answer for the same two ids.
      const [readNonexistent, readForeign] = await Promise.all([
        call(client, "get_job_brief", { jobId: nonexistentId }),
        call(client, "get_job_brief", { jobId: foreignJobId }),
      ]);
      expect(first(readNonexistent.content).text).toBe(NO_SUCH_JOB);
      expect(first(readForeign.content).text).toBe(NO_SUCH_JOB);
      // The foreign proposal is untouched.
      expect((await getBriefRevisionProposal(t.db, other, foreignJobId))?.status).toBe("pending");
    } finally {
      await close();
    }
  });
});

describe("apply_job_brief_revision_proposal (AC3, AC4)", () => {
  it("composes only the chosen item into a new brief version, decides the row, and enqueues the re-judgment in the same transaction", async () => {
    const jobId = await seedJob();
    const proposalId = await seedPending(jobId, await seedBrief(jobId));
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "apply_job_brief_revision_proposal", {
        actorPersonId: staffId,
        jobId,
        proposalId,
        itemIds: ["decline_rephrase-1"],
      });
      expect(result.isError).toBeUndefined();
      expect(applyOutput.parse(result.structuredContent)).toEqual({
        jobId,
        proposalId,
        briefVersion: 2,
        appliedItemIds: ["decline_rephrase-1"],
      });
      const record = await getJobBriefRecord(t.db, { organizationId }, jobId);
      expect(record?.version).toBe(2);
      expect(record?.brief.meetCriteria).toBe(BRIEF.meetCriteria);
      expect(record?.brief.declineCriteria).toBe(
        "Ask candidates with only contract development experience about interest in our product.",
      );
      // The read-back through the brief tool agrees with the version answered.
      const brief = await call(client, "get_job_brief", { jobId });
      expect(z.object(getJobBriefTool.outputSchema).parse(brief.structuredContent).brief).toEqual(
        record?.brief,
      );
      const decided = await getBriefRevisionProposal(t.db, { organizationId }, jobId);
      expect(decided).toMatchObject({ id: proposalId, status: "approved" });
      expect(await rejudgeJobs()).toEqual([{ organizationId, jobId }]);
    } finally {
      await close();
    }
  });

  it("refuses typed: another job's proposal and a prohibited composition", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const proposalId = await seedPending(jobId, version);
    const otherJobId = await seedJob();
    const otherProposalId = await seedPending(otherJobId, await seedBrief(otherJobId));
    const { client, close } = await connectedClient();
    try {
      const apply = (args: Record<string, unknown>) =>
        call(client, "apply_job_brief_revision_proposal", {
          actorPersonId: staffId,
          jobId,
          proposalId,
          itemIds: ["meet_add-1"],
          ...args,
        });

      // Another job's pending proposal, under this job's id: ONE not_found.
      expect(errorOf(await apply({ proposalId: otherProposalId }))).toEqual({
        code: "not_found",
      });

      // A lexicon revised after generation: the composed brief would carry a
      // prohibited criterion — the proposal stays pending and the caller
      // unchecks that item.
      const lintJobId = await seedJob();
      const lintProposalId = await seedPending(lintJobId, await seedBrief(lintJobId), {
        payload: {
          items: [
            {
              id: "meet_add-1",
              kind: "meet_add",
              currentText: null,
              proposedText: "国籍不問で会う。",
              rationale: "Based on recurring decline reasons.",
              evidenceRefs: [REF_A, REF_B],
            },
          ],
        },
      });
      const prohibited = errorOf(
        await apply({ jobId: lintJobId, proposalId: lintProposalId, itemIds: ["meet_add-1"] }),
      );
      expect(prohibited).toMatchObject({ code: "refused", reason: "prohibited_criteria" });
      const violations = prohibited.details?.violations;
      expect(Array.isArray(violations) && violations.length > 0).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("dismiss_job_brief_revision_proposal (AC5)", () => {
  it("decides the row once; the second call is not_found", async () => {
    const jobId = await seedJob();
    const proposalId = await seedPending(jobId, await seedBrief(jobId));
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "dismiss_job_brief_revision_proposal", {
        actorPersonId: staffId,
        jobId,
        proposalId,
      });
      expect(result.isError).toBeUndefined();
      const output = dismissOutput.parse(result.structuredContent);
      expect(output).toMatchObject({ jobId, proposalId });
      const record = await getBriefRevisionProposal(t.db, { organizationId }, jobId);
      expect(record).toMatchObject({ id: proposalId, status: "dismissed" });
      expect(record?.decidedAt?.toISOString()).toBe(output.decidedAt);
      expect((await getJobBriefRecord(t.db, { organizationId }, jobId))?.version).toBe(1);
      expect(await rejudgeJobs()).toEqual([]);

      const again = await call(client, "dismiss_job_brief_revision_proposal", {
        actorPersonId: staffId,
        jobId,
        proposalId,
      });
      expect(errorOf(again)).toEqual({ code: "not_found" });
    } finally {
      await close();
    }
  });
});

describe("scope wall (AC6)", () => {
  it("a credential without the brief category is forbidden on all three; brief:read alone reads but cannot decide", async () => {
    const jobId = await seedJob();
    const proposalId = await seedPending(jobId, await seedBrief(jobId));
    const decisionArgs = { actorPersonId: staffId, jobId, proposalId };
    const noBrief = await connectedClient({
      scopes: ["posting:read", "posting:write"],
      personId: null,
      realm: "employer",
    });
    try {
      expect(
        errorOf(await call(noBrief.client, "get_job_brief_revision_proposal", { jobId })),
      ).toEqual({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "brief:read" },
      });
      for (const name of [
        "apply_job_brief_revision_proposal",
        "dismiss_job_brief_revision_proposal",
      ]) {
        expect(
          errorOf(await call(noBrief.client, name, { ...decisionArgs, itemIds: ["meet_add-1"] })),
        ).toEqual({
          code: "forbidden",
          reason: "insufficient_scope",
          details: { requiredScope: "brief:write" },
        });
      }
    } finally {
      await noBrief.close();
    }
    const readOnly = await connectedClient({
      scopes: ["brief:read"],
      personId: null,
      realm: "employer",
    });
    try {
      const read = await call(readOnly.client, "get_job_brief_revision_proposal", { jobId });
      expect(read.isError).toBeUndefined();
      expect(readOutput.parse(read.structuredContent).proposal?.proposalId).toBe(proposalId);
      for (const name of [
        "apply_job_brief_revision_proposal",
        "dismiss_job_brief_revision_proposal",
      ]) {
        expect(
          errorOf(await call(readOnly.client, name, { ...decisionArgs, itemIds: ["meet_add-1"] })),
        ).toMatchObject({ code: "forbidden", reason: "insufficient_scope" });
      }
    } finally {
      await readOnly.close();
    }
    expect((await getBriefRevisionProposal(t.db, { organizationId }, jobId))?.status).toBe(
      "pending",
    );
  });
});

describe("subject wall (AC7)", () => {
  it("a bound credential decides only as its own person; an unbound key decides only for a roster member", async () => {
    const jobId = await seedJob();
    const proposalId = await seedPending(jobId, await seedBrief(jobId));
    const { personId: strangerId } = await createCandidateProfile(t.db, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Jiro ExternalUser" } },
    });
    const bound = await connectedClient({ scopes: ["*"], personId: staffId, realm: "employer" });
    try {
      for (const name of [
        "apply_job_brief_revision_proposal",
        "dismiss_job_brief_revision_proposal",
      ]) {
        expect(
          errorOf(
            await call(bound.client, name, {
              actorPersonId: strangerId,
              jobId,
              proposalId,
              itemIds: ["meet_add-1"],
            }),
          ),
        ).toMatchObject({ code: "forbidden", reason: "persona_mismatch" });
      }
    } finally {
      await bound.close();
    }
    const unbound = await connectedClient();
    try {
      for (const name of [
        "apply_job_brief_revision_proposal",
        "dismiss_job_brief_revision_proposal",
      ]) {
        expect(
          errorOf(
            await call(unbound.client, name, {
              actorPersonId: strangerId,
              jobId,
              proposalId,
              itemIds: ["meet_add-1"],
            }),
          ),
        ).toMatchObject({ code: "forbidden", reason: "subject_not_member" });
      }
    } finally {
      await unbound.close();
    }
    expect((await getBriefRevisionProposal(t.db, { organizationId }, jobId))?.status).toBe(
      "pending",
    );
    expect(await rejudgeJobs()).toEqual([]);
  });
});
