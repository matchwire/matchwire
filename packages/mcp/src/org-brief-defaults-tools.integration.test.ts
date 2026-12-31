import {
  createCandidateProfile,
  createJobPosting,
  getEffectiveJobBriefRecord,
  getOrgBriefDefaults,
  orgMemberships,
  organizationBriefDefaultVersions,
  organizations,
  requisitions,
  saveJobBrief,
  saveJobPeople,
  saveOrgBriefDefaults,
  setJobAssigneeOnly,
  upsertJobFitReport,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_FIT_REJUDGE_TASK,
  JOB_POSTING_VERSION,
  type JobPosting,
  type OrgBriefDefaultsDoc,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getJobBriefTool } from "./job-brief-tools";
import {
  adoptOrgBriefDefaultsTool,
  getJobBriefOrgDefaultsTool,
  getOrgBriefDefaultsTool,
  saveJobBriefOrgOverrideTool,
  saveOrgBriefDefaultsTool,
} from "./org-brief-defaults-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
    await t.db.insert(organizations).values({ name: "defaults organization" }).returning(),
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
  getOrgBriefDefaultsTool,
  saveOrgBriefDefaultsTool,
  getJobBriefOrgDefaultsTool,
  adoptOrgBriefDefaultsTool,
  saveJobBriefOrgOverrideTool,
  getJobBriefTool,
];

async function connectedClient(
  credential: ToolCredential = { scopes: ["*"], personId: null, realm: "employer" },
  asViewer: ViewerContext = viewer,
) {
  const ctx: ToolContext = { db: t.db, viewer: asViewer, credential };
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const orgReadOutput = z.object(getOrgBriefDefaultsTool.outputSchema);
const orgSaveOutput = z.object(saveOrgBriefDefaultsTool.outputSchema);
const jobReadOutput = z.object(getJobBriefOrgDefaultsTool.outputSchema);
const adoptOutput = z.object(adoptOrgBriefDefaultsTool.outputSchema);
const overrideOutput = z.object(saveJobBriefOrgOverrideTool.outputSchema);

function errorOf(result: ToolCallResult) {
  expect(result.isError).toBe(true);
  return toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;
}

function ok<T>(result: ToolCallResult, schema: z.ZodType<T>): T {
  expect(result.isError, first(result.content)?.text).toBeUndefined();
  return schema.parse(result.structuredContent);
}

async function seedJob(context = { organizationId }): Promise<string> {
  const { jobId } = await createJobPosting(t.db, context, { posting: posting() });
  return jobId;
}

async function seedBrief(jobId: string, context = { organizationId }): Promise<number> {
  const { version } = await saveJobBrief(t.db, context, { jobId, brief: BRIEF });
  return version;
}

/** Save an organization document through the choke, returning the minted ids in order. */
async function seedDefaults(
  rows: {
    id?: string;
    category: "meet" | "decline" | "salary" | "talking" | "avoid";
    text: string;
  }[],
): Promise<{ version: number; ids: string[] }> {
  const doc: OrgBriefDefaultsDoc = {
    rows: rows.map((row) => ({
      id: row.id ?? crypto.randomUUID(),
      category: row.category,
      text: row.text,
    })),
  };
  const { version } = await saveOrgBriefDefaults(t.db, { organizationId }, { doc });
  return { version, ids: doc.rows.map((row) => row.id) };
}

async function orgSnapshotCount(): Promise<number> {
  return (
    await t.db
      .select({ version: organizationBriefDefaultVersions.version })
      .from(organizationBriefDefaultVersions)
      .where(eq(organizationBriefDefaultVersions.organizationId, organizationId))
  ).length;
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

async function seedFitReport(jobId: string, briefVersion: number): Promise<void> {
  await upsertJobFitReport(
    t.db,
    { organizationId },
    {
      jobId,
      personId: candidateId,
      payload: {
        briefVersion,
        profileVersion: null,
        disclosureLevel: "full",
        judgments: [{ criterionId: "meet-1", verdict: "unknown", evidence: null }],
        reading: "weak",
      },
      inputDigest: "digest-fit",
      modelId: "test-model",
      generatedAt: new Date("2026-08-01T07:00:00Z"),
    },
  );
}

describe("get_org_brief_defaults (AC1)", () => {
  it("answers version 0 and no rows before the first save, the minted rows after it, and only the credential's own organization", async () => {
    const { client, close } = await connectedClient();
    try {
      expect(ok(await call(client, "get_org_brief_defaults", {}), orgReadOutput)).toEqual({
        version: 0,
        rows: [],
      });
      const { ids } = await seedDefaults([
        { category: "meet", text: "Meet self-starters" },
        { category: "avoid", text: "Ready to contribute" },
      ]);
      expect(ok(await call(client, "get_org_brief_defaults", {}), orgReadOutput)).toEqual({
        version: 1,
        rows: [
          { id: ids[0], category: "meet", text: "Meet self-starters" },
          { id: ids[1], category: "avoid", text: "Ready to contribute" },
        ],
      });
    } finally {
      await close();
    }
    // Another organization's credential reads its own (empty) document — not this one.
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other" }).returning(),
    ).id;
    const other = await connectedClient(undefined, {
      organizationId: otherOrganizationId,
      viewerToken: crypto.randomUUID(),
    });
    try {
      expect(ok(await call(other.client, "get_org_brief_defaults", {}), orgReadOutput)).toEqual({
        version: 0,
        rows: [],
      });
    } finally {
      await other.close();
    }
  });
});

describe("save_org_brief_defaults (AC2)", () => {
  it("whole-document: new rows get minted ids, id-keyed rows keep their id across a rewrite, absent rows are deleted, an identical re-save mints nothing", async () => {
    const { client, close } = await connectedClient();
    try {
      const first_ = ok(
        await call(client, "save_org_brief_defaults", {
          rows: [
            { category: "meet", text: "Meet self-starters" },
            { category: "decline", text: "Decline passive candidates" },
          ],
        }),
        orgSaveOutput,
      );
      expect(first_.version).toBe(1);
      expect(first_.jobsBehind).toBe(0);
      expect(first_.rows.map((row) => row.text)).toEqual([
        "Meet self-starters",
        "Decline passive candidates",
      ]);
      const [rowA, rowB] = first_.rows;
      expect(rowA?.id).toMatch(UUID);
      expect(rowB?.id).toMatch(UUID);
      expect(rowA?.id).not.toBe(rowB?.id);

      // Rewrite A's text under its id, drop B, add C without an id.
      const second = ok(
        await call(client, "save_org_brief_defaults", {
          rows: [
            { id: rowA?.id, category: "meet", text: "Meet self-starters who explain their work" },
            { category: "salary", text: "Start offers at the midpoint" },
          ],
          expectedVersion: 1,
        }),
        orgSaveOutput,
      );
      expect(second.version).toBe(2);
      expect(second.rows).toHaveLength(2);
      expect(second.rows[0]).toEqual({
        id: rowA?.id,
        category: "meet",
        text: "Meet self-starters who explain their work",
      });
      expect(second.rows[1]).toMatchObject({
        category: "salary",
        text: "Start offers at the midpoint",
      });
      expect(second.rows[1]?.id).toMatch(UUID);
      expect(second.rows.some((row) => row.id === rowB?.id)).toBe(false);
      expect(await orgSnapshotCount()).toBe(2);

      // The same document again (ids included): no version, no snapshot.
      const third = ok(
        await call(client, "save_org_brief_defaults", { rows: second.rows }),
        orgSaveOutput,
      );
      expect(third.version).toBe(2);
      expect(third.rows).toEqual(second.rows);
      expect(await orgSnapshotCount()).toBe(2);
      expect(await getOrgBriefDefaults(t.db, { organizationId })).toEqual({
        version: 2,
        doc: { rows: second.rows },
      });
    } finally {
      await close();
    }
  });

  it("jobsBehind counts the briefs the CALLER can see that are pinned behind the new version (ADR-0149)", async () => {
    await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const openJobId = await seedJob();
    const confidentialJobId = await seedJob();
    await seedBrief(openJobId);
    await seedBrief(confidentialJobId);
    await saveJobPeople(
      t.db,
      { organizationId },
      {
        jobId: confidentialJobId,
        actorPersonId: staffId,
        people: { owners: [staffId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      t.db,
      { organizationId },
      { jobId: confidentialJobId, assigneeOnly: true, actorPersonId: staffId },
    );
    const unbound = await connectedClient();
    try {
      const saved = ok(
        await call(unbound.client, "save_org_brief_defaults", {
          rows: [{ category: "meet", text: "Meet self-starters who explain their work" }],
        }),
        orgSaveOutput,
      );
      expect(saved.version).toBe(2);
      // The unbound key sees no assignee-only job: one behind, not two.
      expect(saved.jobsBehind).toBe(1);
    } finally {
      await unbound.close();
    }
    const bound = await connectedClient({ scopes: ["*"], personId: staffId, realm: "employer" });
    try {
      // The owner sees both; an identical re-save reports the same forecast.
      const saved = ok(
        await call(bound.client, "save_org_brief_defaults", {
          rows: (await getOrgBriefDefaults(t.db, { organizationId }))?.doc.rows ?? [],
        }),
        orgSaveOutput,
      );
      expect(saved.version).toBe(2);
      expect(saved.jobsBehind).toBe(2);
    } finally {
      await bound.close();
    }
  });
});

describe("save_org_brief_defaults refusals (AC3)", () => {
  it("unknown id, stale expectedVersion, prohibited text and duplicate ids each refuse typed with zero writes", async () => {
    const { ids } = await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const before = await getOrgBriefDefaults(t.db, { organizationId });
    const { client, close } = await connectedClient();
    try {
      const unknownId = crypto.randomUUID();
      expect(
        errorOf(
          await call(client, "save_org_brief_defaults", {
            rows: [{ id: unknownId, category: "meet", text: "Someone else's row" }],
          }),
        ),
      ).toEqual({
        code: "refused",
        reason: "org_row_not_found",
        details: { rowIds: [unknownId] },
      });
      expect(
        errorOf(
          await call(client, "save_org_brief_defaults", {
            rows: [{ category: "meet", text: "New principle" }],
            expectedVersion: 0,
          }),
        ),
      ).toEqual({ code: "refused", reason: "defaults_moved" });
      const prohibited = errorOf(
        await call(client, "save_org_brief_defaults", {
          rows: [
            { id: ids[0], category: "meet", text: "Meet self-starters" },
            { category: "decline", text: "国籍は問わないが年齢制限あり" },
          ],
        }),
      );
      expect(prohibited).toMatchObject({ code: "refused", reason: "prohibited_criteria" });
      expect(prohibited.details?.violations).toEqual([
        expect.objectContaining({
          category: "decline",
          entryId: "nationality-ja",
          expression: "国籍",
        }),
        expect.objectContaining({
          category: "decline",
          entryId: "age-restriction-ja",
          expression: "年齢制限",
        }),
      ]);
      const duplicate = await call(client, "save_org_brief_defaults", {
        rows: [
          { id: ids[0], category: "meet", text: "a" },
          { id: ids[0], category: "decline", text: "b" },
        ],
      });
      expect(duplicate.isError).toBe(true);
      expect(first(duplicate.content)?.text).toContain("Input validation error");
    } finally {
      await close();
    }
    expect(await getOrgBriefDefaults(t.db, { organizationId })).toEqual(before);
    expect(await orgSnapshotCount()).toBe(1);
  });
});

/**
 * The AC4/AC5 fixture: an organization at v1 (rows A, B), a job whose brief
 * pinned v1 and which overrides A (replace) and suppresses B, then the
 * organization moving to v2 — A revised, B removed, C added.
 */
async function seedInheritanceScenario() {
  const v1 = await seedDefaults([
    { category: "meet", text: "Meet self-starters" },
    { category: "decline", text: "Decline passive candidates" },
  ]);
  const [rowA, rowB] = v1.ids as [string, string];
  const jobId = await seedJob();
  await seedBrief(jobId);
  const { client, close } = await connectedClient();
  try {
    ok(
      await call(client, "save_job_brief_org_override", {
        jobId,
        rowId: rowA,
        override: { mode: "replace", text: "Prioritize design experience for this job" },
      }),
      overrideOutput,
    );
    ok(
      await call(client, "save_job_brief_org_override", {
        jobId,
        rowId: rowB,
        override: { mode: "suppress" },
      }),
      overrideOutput,
    );
  } finally {
    await close();
  }
  const v2 = await seedDefaults([
    { id: rowA, category: "meet", text: "Meet self-starters who explain their work" },
    { category: "talking", text: "Explain the autonomy of a small team" },
  ]);
  const rowC = v2.ids[1] as string;
  return { jobId, rowA, rowB, rowC };
}

describe("get_job_brief_org_defaults (AC4)", () => {
  it("a job with no brief previews the current document with pinnedVersion null and nothing pending", async () => {
    const { ids } = await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      expect(
        ok(await call(client, "get_job_brief_org_defaults", { jobId }), jobReadOutput),
      ).toEqual({
        jobId,
        pinnedVersion: null,
        currentVersion: 1,
        recheckPending: false,
        rows: [
          {
            id: ids[0],
            category: "meet",
            text: "Meet self-starters",
            state: "inherited",
            overrideText: null,
            recheck: false,
          },
        ],
        pendingChanges: [],
        impact: null,
      });
    } finally {
      await close();
    }
  });

  it("a job pinned at v1 while the organization is at v2 sees its states, the pending diff with the override-shielded marks, and the impact only when adopting changes the effective brief", async () => {
    const { jobId, rowA, rowB, rowC } = await seedInheritanceScenario();
    await seedFitReport(jobId, 3);
    const { client, close } = await connectedClient();
    try {
      const read = ok(await call(client, "get_job_brief_org_defaults", { jobId }), jobReadOutput);
      expect(read).toMatchObject({
        jobId,
        pinnedVersion: 1,
        currentVersion: 2,
        recheckPending: true,
        // Adding C composes into the job's talking points: a real effective
        // change, so the judged pair on record is counted.
        impact: { total: 1, positive: 0, even: 0, weak: 1 },
      });
      expect(read.rows).toEqual([
        {
          id: rowA,
          category: "meet",
          text: "Meet self-starters",
          state: "overridden",
          overrideText: "Prioritize design experience for this job",
          recheck: true,
        },
        {
          id: rowB,
          category: "decline",
          text: "Decline passive candidates",
          state: "suppressed",
          overrideText: null,
          recheck: true,
        },
      ]);
      expect(read.pendingChanges).toEqual([
        {
          kind: "revised",
          rowId: rowA,
          category: "meet",
          currentText: "Meet self-starters",
          nextText: "Meet self-starters who explain their work",
          unaffectedByOverride: true,
        },
        {
          kind: "added",
          rowId: rowC,
          category: "talking",
          currentText: null,
          nextText: "Explain the autonomy of a small team",
          unaffectedByOverride: false,
        },
        {
          kind: "removed",
          rowId: rowB,
          category: "decline",
          currentText: "Decline passive candidates",
          nextText: null,
          unaffectedByOverride: true,
        },
      ]);
    } finally {
      await close();
    }
  });

  it("impact is null when every pending change is shielded by this job's overrides (adopting changes nothing effective)", async () => {
    const v1 = await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const rowA = v1.ids[0] as string;
    const jobId = await seedJob();
    await seedBrief(jobId);
    await seedFitReport(jobId, 1);
    const { client, close } = await connectedClient();
    try {
      ok(
        await call(client, "save_job_brief_org_override", {
          jobId,
          rowId: rowA,
          override: { mode: "replace", text: "Prioritize design experience for this job" },
        }),
        overrideOutput,
      );
      await seedDefaults([
        { id: rowA, category: "meet", text: "Meet self-starters who explain their work" },
      ]);
      const read = ok(await call(client, "get_job_brief_org_defaults", { jobId }), jobReadOutput);
      expect(read).toMatchObject({ pinnedVersion: 1, currentVersion: 2, recheckPending: true });
      expect(read.pendingChanges).toEqual([
        expect.objectContaining({ kind: "revised", rowId: rowA, unaffectedByOverride: true }),
      ]);
      expect(read.impact).toBeNull();
    } finally {
      await close();
    }
  });
});

describe("adopt_org_brief_defaults (AC5)", () => {
  it("mints the brief version, enqueues the re-judgment, moves the pin", async () => {
    const { jobId, rowA, rowB, rowC } = await seedInheritanceScenario();
    const { client, close } = await connectedClient();
    try {
      const adopted = ok(
        await call(client, "adopt_org_brief_defaults", { jobId, toVersion: 2 }),
        adoptOutput,
      );
      // The brief was at v3 (save + two overrides); adoption mints v4.
      expect(adopted).toEqual({ jobId, pinnedVersion: 2, briefVersion: 4, effectiveChanged: true });
      expect(await rejudgeJobs()).toEqual([{ organizationId, jobId }]);
      const read = ok(await call(client, "get_job_brief_org_defaults", { jobId }), jobReadOutput);
      expect(read).toMatchObject({ pinnedVersion: 2, currentVersion: 2, recheckPending: false });
      expect(read.rows.map((row) => [row.id, row.state])).toEqual([
        [rowA, "overridden"],
        [rowC, "inherited"],
      ]);
      expect(read.rows.some((row) => row.id === rowB)).toBe(false);
      expect(read.pendingChanges).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a job without a brief refuses defaults_moved with zero writes", async () => {
    await seedInheritanceScenario();
    const briefless = await seedJob();
    const { client, close } = await connectedClient();
    try {
      expect(
        errorOf(await call(client, "adopt_org_brief_defaults", { jobId: briefless, toVersion: 2 })),
      ).toEqual({ code: "refused", reason: "defaults_moved" });
    } finally {
      await close();
    }
    expect(await getEffectiveJobBriefRecord(t.db, { organizationId }, briefless)).toBeNull();
    expect(await rejudgeJobs()).toEqual([]);
  });
});

describe("save_job_brief_org_override (AC6)", () => {
  it("replace shows in the read's states", async () => {
    const { ids } = await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const rowA = ids[0] as string;
    const jobId = await seedJob();
    await seedBrief(jobId);
    const { client, close } = await connectedClient();
    try {
      const stateOf = async () => {
        const read = ok(await call(client, "get_job_brief_org_defaults", { jobId }), jobReadOutput);
        const row = read.rows[0];
        return { state: row?.state, overrideText: row?.overrideText, version: read.pinnedVersion };
      };
      const replace = ok(
        await call(client, "save_job_brief_org_override", {
          jobId,
          rowId: rowA,
          override: { mode: "replace", text: "Prioritize design experience for this job" },
        }),
        overrideOutput,
      );
      expect(replace).toEqual({ jobId, briefVersion: 2 });
      expect(await stateOf()).toEqual({
        state: "overridden",
        overrideText: "Prioritize design experience for this job",
        version: 1,
      });
    } finally {
      await close();
    }
  });

  it("org_row_not_found, job_closed, prohibited_criteria and a text-less replace each refuse typed with zero writes", async () => {
    const { ids } = await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const rowA = ids[0] as string;
    const jobId = await seedJob();
    await seedBrief(jobId);
    const closedJobId = await seedJob();
    await seedBrief(closedJobId);
    await t.db.insert(requisitions).values({ organizationId, jobId: closedJobId, state: "filled" });
    const { client, close } = await connectedClient();
    try {
      expect(
        errorOf(
          await call(client, "save_job_brief_org_override", {
            jobId,
            rowId: crypto.randomUUID(),
            override: { mode: "suppress" },
          }),
        ),
      ).toEqual({ code: "refused", reason: "org_row_not_found" });
      expect(
        errorOf(
          await call(client, "save_job_brief_org_override", {
            jobId: closedJobId,
            rowId: rowA,
            override: { mode: "suppress" },
          }),
        ),
      ).toEqual({ code: "refused", reason: "job_closed" });
      const prohibited = errorOf(
        await call(client, "save_job_brief_org_override", {
          jobId,
          rowId: rowA,
          override: { mode: "replace", text: "国籍は問わない" },
        }),
      );
      expect(prohibited).toMatchObject({ code: "refused", reason: "prohibited_criteria" });
      expect(prohibited.details?.violations).toEqual([
        expect.objectContaining({ field: "meetCriteria", expression: "国籍" }),
      ]);
      const textless = await call(client, "save_job_brief_org_override", {
        jobId,
        rowId: rowA,
        override: { mode: "replace" },
      });
      expect(textless.isError).toBe(true);
      expect(first(textless.content)?.text).toContain("Input validation error");
    } finally {
      await close();
    }
    for (const id of [jobId, closedJobId]) {
      const record = await getEffectiveJobBriefRecord(t.db, { organizationId }, id);
      expect(record?.version).toBe(1);
      expect(record?.orgOverrides).toEqual({});
    }
    expect(await rejudgeJobs()).toEqual([]);
  });
});

describe("invisible jobs (AC7)", () => {
  it("the three job-side tools refuse a nonexistent id, another organization's real job and an assignee-only job the key cannot see with the SAME stable not_found", async () => {
    const { ids } = await seedDefaults([{ category: "meet", text: "Meet self-starters" }]);
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other" }).returning(),
    ).id;
    const other = { organizationId: otherOrganizationId };
    const foreignJobId = await seedJob(other);
    await seedBrief(foreignJobId, other);
    const confidentialJobId = await seedJob();
    await seedBrief(confidentialJobId);
    await saveJobPeople(
      t.db,
      { organizationId },
      {
        jobId: confidentialJobId,
        actorPersonId: staffId,
        people: { owners: [staffId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      t.db,
      { organizationId },
      { jobId: confidentialJobId, assigneeOnly: true, actorPersonId: staffId },
    );
    const nonexistentId = crypto.randomUUID();
    const { client, close } = await connectedClient();
    try {
      for (const jobId of [nonexistentId, foreignJobId, confidentialJobId]) {
        const results = await Promise.all([
          call(client, "get_job_brief_org_defaults", { jobId }),
          call(client, "adopt_org_brief_defaults", { jobId, toVersion: 1 }),
          call(client, "save_job_brief_org_override", {
            jobId,
            rowId: ids[0],
            override: { mode: "suppress" },
          }),
        ]);
        for (const result of results) {
          expect(errorOf(result)).toEqual({ code: "not_found" });
          expect(first(result.content)?.text).toBe("no such job posting in this organization");
        }
      }
    } finally {
      await close();
    }
    // The owner's bound credential sees the confidential job.
    const bound = await connectedClient({ scopes: ["*"], personId: staffId, realm: "employer" });
    try {
      const read = ok(
        await call(bound.client, "get_job_brief_org_defaults", { jobId: confidentialJobId }),
        jobReadOutput,
      );
      expect(read.pinnedVersion).toBe(1);
    } finally {
      await bound.close();
    }
    for (const id of [foreignJobId]) {
      expect((await getEffectiveJobBriefRecord(t.db, other, id))?.version).toBe(1);
    }
    expect(
      (await getEffectiveJobBriefRecord(t.db, { organizationId }, confidentialJobId))?.version,
    ).toBe(1);
    expect(await rejudgeJobs()).toEqual([]);
  });
});
