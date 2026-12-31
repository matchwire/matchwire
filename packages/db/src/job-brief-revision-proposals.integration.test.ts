import {
  type BriefRevisionProposalPayload,
  type CandidateProfile,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  approveBriefRevisionProposal,
  countBriefRevisionEvidence,
  createPendingBriefRevisionProposal,
  dismissBriefRevisionProposal,
  getBriefRevisionAnchor,
  getBriefRevisionProposal,
  latestDecidedBriefRevisionProposal,
  listBriefRevisionEvidence,
  resolveBriefRevisionEvidence,
} from "./job-brief-revision-proposals";
import { upsertJobBriefCriteria } from "./job-brief-criteria";
import {
  adoptOrgBriefDefaults,
  getJobBriefRecord,
  JobBriefProhibitedError,
  saveJobBrief,
} from "./job-briefs";
import { saveOrgBriefDefaults } from "./org-brief-defaults";
import {
  countJobFitReadings,
  type JobFitReadingCounts,
  upsertJobFitReport,
} from "./job-fit-reports";
import {
  candidacies,
  candidateEvaluations,
  jobBriefCriteria,
  jobBriefs,
  jobBriefRevisionProposals,
  jobBriefVersions,
  jobs,
  matchDeclines,
  organizations,
  persons,
  requisitions,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";

const NOW = new Date("2026-08-01T07:00:00Z");
const EARLIER = new Date("2026-07-20T07:00:00Z");

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedJob(owner = () => organizationId): Promise<string> {
  const title = "Founding SRE";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner(),
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: NOW,
      })
      .returning(),
  ).id;
}

async function seedStaff(name = "Hana Review"): Promise<string> {
  const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as CandidateProfile;
  return first(await t.db.insert(persons).values({ name, resume }).returning()).id;
}

const BRIEF = {
  meetCriteria: "Meet candidates who can explain design decisions.",
  declineCriteria: "Decline candidates with only contract development experience.",
};

async function seedBrief(jobId: string): Promise<number> {
  const { version } = await saveJobBrief(t.db, context(), { jobId, brief: BRIEF });
  return version;
}

async function seedDecline(
  jobId: string,
  personId: string,
  overrides: Partial<typeof matchDeclines.$inferInsert> = {},
): Promise<string> {
  return first(
    await t.db
      .insert(matchDeclines)
      .values({
        organizationId,
        personId,
        jobId,
        kind: "requirements_unmet",
        note: "Lacks operations experience",
        createdAt: NOW,
        ...overrides,
      })
      .returning(),
  ).id;
}

async function seedCandidacy(
  jobId: string,
  personId: string,
  state: "applied" | "declined" = "applied",
): Promise<void> {
  const seat = first(
    await t.db
      .insert(requisitions)
      .values({ organizationId, jobId, state: "open" })
      .onConflictDoUpdate({
        target: [requisitions.organizationId, requisitions.jobId],
        set: { state: "open" },
      })
      .returning(),
  );
  await t.db.insert(candidacies).values({
    organizationId,
    requisitionId: seat.id,
    personId,
    state,
    appliedAt: NOW,
    stateChangedAt: NOW,
  });
}

async function seedEvaluation(
  personId: string,
  overrides: Partial<typeof candidateEvaluations.$inferInsert> = {},
): Promise<string> {
  return first(
    await t.db
      .insert(candidateEvaluations)
      .values({
        organizationId,
        personId,
        grade: "B",
        note: "Superficial design explanation",
        createdAt: NOW,
        updatedAt: NOW,
        ...overrides,
      })
      .returning(),
  ).id;
}

const REF_A = "0d9c2f66-8a24-4a3e-9a37-8f4de10c6b01";
const REF_B = "1b7a4c58-2f6e-4d19-b0a4-3c9e57d2af02";

function payloadOf(items?: BriefRevisionProposalPayload["items"]): BriefRevisionProposalPayload {
  return {
    items: items ?? [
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

async function seedPending(jobId: string, briefVersion: number, digest = "digest-1") {
  return await createPendingBriefRevisionProposal(t.db, context(), {
    jobId,
    briefVersion,
    payload: payloadOf(),
    inputDigest: digest,
    modelId: "test-model",
    generatedAt: NOW,
  });
}

/** Every row an approval could write, as one comparable value — equal before and after means zero writes. */
async function writableState(): Promise<unknown> {
  return {
    briefs: await t.db.select().from(jobBriefs).orderBy(jobBriefs.jobId),
    versions: await t.db
      .select()
      .from(jobBriefVersions)
      .orderBy(jobBriefVersions.jobId, jobBriefVersions.version),
    proposals: await t.db
      .select()
      .from(jobBriefRevisionProposals)
      .orderBy(jobBriefRevisionProposals.id),
  };
}

/** A promise the test settles by hand, to hold one writer inside its transaction. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function enqueuedTasks(): Promise<string[]> {
  const rows = await t.db.execute(sql`SELECT j.task_identifier FROM graphile_worker.jobs j`);
  return (rows.rows as Array<{ task_identifier: string }>).map((row) => row.task_identifier);
}

describe("createPendingBriefRevisionProposal allows one pending revision per job", () => {
  it("creates a pending row, no-ops on the same digest, supersedes on a new one", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);

    const created = await seedPending(jobId, version, "digest-1");
    expect(created.status).toBe("pending");

    const again = await seedPending(jobId, version, "digest-1");
    expect(again.id).toBe(created.id);

    const successor = await seedPending(jobId, version, "digest-2");
    expect(successor.id).not.toBe(created.id);
    expect(successor.status).toBe("pending");

    const rows = await t.db.select().from(jobBriefRevisionProposals);
    expect(rows).toHaveLength(2);
    const old = rows.find((row) => row.id === created.id);
    expect(old?.status).toBe("superseded");
    expect(old?.decidedAt).toEqual(NOW);
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("refuses an invisible job (cross-org = missing) with zero writes", async () => {
    const jobId = await seedJob(() => otherOrganizationId);
    await expect(seedPending(jobId, 1)).rejects.toMatchObject({
      name: "BriefRevisionRefusedError",
      reason: "job_not_found",
    });
    expect(await t.db.select().from(jobBriefRevisionProposals)).toHaveLength(0);
  });
});

describe("approveBriefRevisionProposal atomic approval", () => {
  it("composes the SELECTED items, bumps the version with a snapshot, decides the row, and atomically enqueues the rejudge", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const proposal = await seedPending(jobId, version);
    await upsertJobBriefCriteria(t.db, context(), {
      jobId,
      briefVersion: version,
      payload: {
        criteria: [{ id: "meet-1", kind: "meet", text: "Can explain design decisions" }],
      },
      inputDigest: "criteria-digest-v1",
      modelId: "test-model",
    });

    const versionRowsBefore = await t.db
      .select()
      .from(jobBriefVersions)
      .where(eq(jobBriefVersions.version, 1));
    const criteriaRowsBefore = await t.db.select().from(jobBriefCriteria);

    const approved = await approveBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: proposal.id,
      itemIds: ["meet_add-1", "decline_rephrase-1"],
      now: NOW,
    });
    expect(approved).toEqual({
      jobId,
      version: 2,
      appliedItemIds: ["meet_add-1", "decline_rephrase-1"],
    });

    const record = await getJobBriefRecord(t.db, context(), jobId);
    expect(record?.version).toBe(2);
    expect(record?.brief.meetCriteria).toBe(
      "Meet candidates who can explain design decisions.\n\nMeet candidates who have operated SaaS products.",
    );
    expect(record?.brief.declineCriteria).toBe(
      "Ask candidates with only contract development experience about interest in our product.",
    );

    const decided = await getBriefRevisionProposal(t.db, context(), jobId);
    expect(decided).toMatchObject({ status: "approved", decidedAt: NOW });

    // Past-immutability: the v1 snapshot AND the v1 criteria row are
    // byte-identical after the approval — the approval only moves forward.
    const versionRowsAfter = await t.db
      .select()
      .from(jobBriefVersions)
      .where(eq(jobBriefVersions.version, 1));
    expect(versionRowsAfter).toEqual(versionRowsBefore);
    expect(await t.db.select().from(jobBriefCriteria)).toEqual(criteriaRowsBefore);
    const snapshots = await t.db.select().from(jobBriefVersions);
    expect(snapshots).toHaveLength(2);

    // Keyed per job: the approval's enqueue carries the job key,
    // so it folds with every other trigger of the same job's re-judgment.
    const rejudgeRows = await t.db.execute(
      sql`SELECT j.payload, j.key FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    expect(rejudgeRows.rows).toEqual([
      { payload: { organizationId, jobId }, key: jobFitRejudgeJobKey(jobId) },
    ]);
  });

  it("partial approval composes only the checked item and keeps both in the payload", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const proposal = await seedPending(jobId, version);

    const approved = await approveBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: proposal.id,
      itemIds: ["decline_rephrase-1"],
      now: NOW,
    });
    expect(approved.appliedItemIds).toEqual(["decline_rephrase-1"]);

    const record = await getJobBriefRecord(t.db, context(), jobId);
    expect(record?.brief.meetCriteria).toBe(BRIEF.meetCriteria);
    expect(record?.brief.declineCriteria).toBe(
      "Ask candidates with only contract development experience about interest in our product.",
    );

    // The decided payload keeps BOTH items.
    const decided = await getBriefRevisionProposal(t.db, context(), jobId);
    expect(decided?.payload.items).toHaveLength(2);
  });

  it.each<
    [
      string,
      () => Promise<{
        jobId: string;
        proposalId: string;
        itemIds: string[];
        ctx?: { organizationId: string };
      }>,
    ]
  >([
    [
      "an unknown proposal id",
      async () => {
        const jobId = await seedJob();
        await seedPending(jobId, await seedBrief(jobId));
        return { jobId, proposalId: REF_A, itemIds: ["meet_add-1"] };
      },
    ],
    [
      "a cross-organization proposal (indistinguishable from missing)",
      async () => {
        const jobId = await seedJob();
        const proposal = await seedPending(jobId, await seedBrief(jobId));
        return { jobId, proposalId: proposal.id, itemIds: ["meet_add-1"], ctx: otherContext() };
      },
    ],
    [
      "an already-decided proposal (one proposal_not_found, no oracle)",
      async () => {
        const jobId = await seedJob();
        const proposal = await seedPending(jobId, await seedBrief(jobId));
        await dismissBriefRevisionProposal(t.db, context(), {
          jobId,
          proposalId: proposal.id,
        });
        return { jobId, proposalId: proposal.id, itemIds: ["meet_add-1"] };
      },
    ],
    [
      "a malformed job id naming a real pending proposal (the jobs-row lock answers the same way)",
      async () => {
        const jobId = await seedJob();
        const proposal = await seedPending(jobId, await seedBrief(jobId));
        return { jobId: "not-a-uuid", proposalId: proposal.id, itemIds: ["meet_add-1"] };
      },
    ],
    [
      "another job's pending proposal in the same organization (the job is part of the key)",
      async () => {
        const jobId = await seedJob();
        const otherJobId = await seedJob();
        const proposal = await seedPending(otherJobId, await seedBrief(otherJobId));
        await seedBrief(jobId);
        return { jobId, proposalId: proposal.id, itemIds: ["meet_add-1"] };
      },
    ],
  ])("refuses %s as proposal_not_found with zero writes", async (_label, arrange) => {
    const { jobId, proposalId, itemIds, ctx } = await arrange();
    const before = await writableState();
    await expect(
      approveBriefRevisionProposal(t.db, ctx ?? context(), {
        jobId,
        proposalId,
        itemIds,
      }),
    ).rejects.toMatchObject({ name: "BriefRevisionRefusedError", reason: "proposal_not_found" });
    expect(await writableState()).toEqual(before);
    expect(await enqueuedTasks()).toEqual([]);
  });

  it("refuses zero selected items (items_empty) and an unknown selection the same way", async () => {
    const jobId = await seedJob();
    const proposal = await seedPending(jobId, await seedBrief(jobId));
    for (const itemIds of [[], ["no-such-item"]]) {
      await expect(
        approveBriefRevisionProposal(t.db, context(), {
          jobId,
          proposalId: proposal.id,
          itemIds,
        }),
      ).rejects.toMatchObject({ name: "BriefRevisionRefusedError", reason: "items_empty" });
    }
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("pending");
    expect((await getJobBriefRecord(t.db, context(), jobId))?.version).toBe(1);
    expect(await enqueuedTasks()).toEqual([]);
  });

  it("refuses brief_moved when a manual edit ran ahead — pending survives, nothing written", async () => {
    const jobId = await seedJob();
    const proposal = await seedPending(jobId, await seedBrief(jobId));
    await saveJobBrief(t.db, context(), {
      jobId,
      brief: { ...BRIEF, meetCriteria: "Manually revised meeting criteria." },
    });
    await expect(
      approveBriefRevisionProposal(t.db, context(), {
        jobId,
        proposalId: proposal.id,
        itemIds: ["meet_add-1"],
      }),
    ).rejects.toMatchObject({ name: "BriefRevisionRefusedError", reason: "brief_moved" });
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("pending");
    expect((await getJobBriefRecord(t.db, context(), jobId))?.version).toBe(2);
    expect(await enqueuedTasks()).toEqual([]);
  });

  it("refuses brief_moved when an org-defaults ADOPTION ran ahead — the proposal re-grounds next scan", async () => {
    const jobId = await seedJob();
    const proposal = await seedPending(jobId, await seedBrief(jobId));
    // The org mints defaults and this job adopts them: the effective document
    // changes, so the brief version moves past the proposal's ground.
    await saveOrgBriefDefaults(t.db, context(), {
      doc: {
        rows: [
          {
            id: "00000000-0000-4000-9000-000000000901",
            category: "meet",
            text: "Meet self-starters",
          },
        ],
      },
    });
    await adoptOrgBriefDefaults(t.db, context(), { jobId, toVersion: 1 });
    expect((await getJobBriefRecord(t.db, context(), jobId))?.version).toBe(2);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await expect(
      approveBriefRevisionProposal(t.db, context(), {
        jobId,
        proposalId: proposal.id,
        itemIds: ["meet_add-1"],
      }),
    ).rejects.toMatchObject({ name: "BriefRevisionRefusedError", reason: "brief_moved" });
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("pending");
    expect(await enqueuedTasks()).toEqual([]);
  });

  it("lock order: an approval arriving while a save holds the jobs row waits for it, then answers brief_moved — no deadlock", async () => {
    const jobId = await seedJob();
    const proposal = await seedPending(jobId, await seedBrief(jobId));
    const inside = gate();
    const release = gate();
    // The `edit` form runs its function UNDER the jobs-row lock — the save is
    // parked there, holding the row every brief writer takes first.
    const save = saveJobBrief(t.db, context(), {
      jobId,
      edit: async (current) => {
        inside.open();
        await release.opened;
        return { ...current, talkingPoints: "Considerable autonomy." };
      },
    });
    // A save refused before it reaches `edit` surfaces its own error, not a timeout.
    await Promise.race([inside.opened, save]);
    const approval = approveBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: proposal.id,
      itemIds: ["meet_add-1"],
    });
    try {
      await waitForLockWaiters(t.db, 1);
    } finally {
      release.open();
      await Promise.allSettled([save, approval]);
    }
    const [saved, approved] = await Promise.allSettled([save, approval]);
    expect(saved).toMatchObject({ status: "fulfilled", value: { version: 2 } });
    expect(approved).toMatchObject({
      status: "rejected",
      reason: { name: "BriefRevisionRefusedError", reason: "brief_moved" },
    });
    expect((await getJobBriefRecord(t.db, context(), jobId))?.brief.talkingPoints).toBe(
      "Considerable autonomy.",
    );
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("pending");
    expect(await enqueuedTasks()).toEqual([]);
  });

  it("lock order: the scan's store arriving mid-approval waits on the jobs row — both finish, no deadlock", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const proposal = await seedPending(jobId, version);
    const held = gate();
    const release = gate();
    // A third connection parks the approval mid-transaction: it holds the
    // `job_briefs` row the approval reads FOR UPDATE after its first locks.
    const holder = t.db.transaction(async (tx) => {
      await tx.select().from(jobBriefs).where(eq(jobBriefs.jobId, jobId)).for("update");
      held.open();
      await release.opened;
    });
    await held.opened;
    let approval: Promise<unknown> = Promise.resolve();
    let store: Promise<unknown> = Promise.resolve();
    try {
      approval = approveBriefRevisionProposal(t.db, context(), {
        jobId,
        proposalId: proposal.id,
        itemIds: ["meet_add-1"],
        now: NOW,
      });
      await waitForLockWaiters(t.db, 1);
      store = seedPending(jobId, version, "digest-2");
      await waitForLockWaiters(t.db, 2);
    } finally {
      release.open();
      await holder;
      await Promise.allSettled([approval, store]);
    }
    const [approved, stored] = await Promise.allSettled([approval, store]);
    expect(approved).toMatchObject({ status: "fulfilled", value: { version: 2 } });
    expect(stored).toMatchObject({ status: "fulfilled", value: { status: "pending" } });
    const rows = await t.db
      .select({
        id: jobBriefRevisionProposals.id,
        status: jobBriefRevisionProposals.status,
        inputDigest: jobBriefRevisionProposals.inputDigest,
      })
      .from(jobBriefRevisionProposals);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: proposal.id, status: "approved", inputDigest: "digest-1" },
        expect.objectContaining({ status: "pending", inputDigest: "digest-2" }),
      ]),
    );
  });

  it("lock order: an approval arriving behind the scan's store holds nothing while it waits — the store supersedes, the approval answers proposal_not_found", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const proposal = await seedPending(jobId, version);
    const held = gate();
    const release = gate();
    // A third connection holds the jobs row, so the store queues on it first
    // and the approval second: an approval that locked its proposal row
    // before queueing would deadlock the store once the row is released.
    const holder = t.db.transaction(async (tx) => {
      await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
      held.open();
      await release.opened;
    });
    await held.opened;
    let store: Promise<unknown> = Promise.resolve();
    let approval: Promise<unknown> = Promise.resolve();
    try {
      store = seedPending(jobId, version, "digest-2");
      await waitForLockWaiters(t.db, 1);
      approval = approveBriefRevisionProposal(t.db, context(), {
        jobId,
        proposalId: proposal.id,
        itemIds: ["meet_add-1"],
      });
      await waitForLockWaiters(t.db, 2);
    } finally {
      release.open();
      await holder;
      await Promise.allSettled([store, approval]);
    }
    const [stored, approved] = await Promise.allSettled([store, approval]);
    expect(stored).toMatchObject({ status: "fulfilled", value: { status: "pending" } });
    expect(approved).toMatchObject({
      status: "rejected",
      reason: { name: "BriefRevisionRefusedError", reason: "proposal_not_found" },
    });
    const rows = await t.db
      .select({
        id: jobBriefRevisionProposals.id,
        status: jobBriefRevisionProposals.status,
        inputDigest: jobBriefRevisionProposals.inputDigest,
      })
      .from(jobBriefRevisionProposals);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: proposal.id, status: "superseded", inputDigest: "digest-1" },
        expect.objectContaining({ status: "pending", inputDigest: "digest-2" }),
      ]),
    );
    expect((await getJobBriefRecord(t.db, context(), jobId))?.version).toBe(version);
    expect(await enqueuedTasks()).toEqual([]);
  });

  it("lint gate: a composition violating a since-revised lexicon refuses via JobBriefProhibitedError — proposal stays pending, zero writes", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    // Simulate a lexicon revised AFTER generation: the stored payload carries
    // wording the save-time lint now refuses.
    const proposal = await createPendingBriefRevisionProposal(t.db, context(), {
      jobId,
      briefVersion: version,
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
      inputDigest: "digest-lint",
      modelId: "test-model",
      generatedAt: NOW,
    });
    await expect(
      approveBriefRevisionProposal(t.db, context(), {
        jobId,
        proposalId: proposal.id,
        itemIds: ["meet_add-1"],
      }),
    ).rejects.toBeInstanceOf(JobBriefProhibitedError);
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("pending");
    expect((await getJobBriefRecord(t.db, context(), jobId))?.version).toBe(1);
    expect(await t.db.select().from(jobBriefVersions)).toHaveLength(1);
    expect(await enqueuedTasks()).toEqual([]);
  });
});

describe("dismiss / reads / anchor", () => {
  it("dismiss decides the row once; a second dismiss is proposal_not_found, and another job's id never reaches it", async () => {
    const jobId = await seedJob();
    const proposal = await seedPending(jobId, await seedBrief(jobId));
    const otherJobId = await seedJob();
    await expect(
      dismissBriefRevisionProposal(t.db, context(), {
        jobId: otherJobId,
        proposalId: proposal.id,
      }),
    ).rejects.toMatchObject({ reason: "proposal_not_found" });
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("pending");
    const dismissed = await dismissBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: proposal.id,
      now: NOW,
    });
    expect(dismissed).toMatchObject({ status: "dismissed", decidedAt: NOW });
    await expect(
      dismissBriefRevisionProposal(t.db, context(), {
        jobId,
        proposalId: proposal.id,
      }),
    ).rejects.toMatchObject({ reason: "proposal_not_found" });
  });

  it("getBriefRevisionProposal prefers pending, falls back to the latest decided, and hides other orgs", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    expect(await getBriefRevisionProposal(t.db, context(), jobId)).toBeNull();
    const proposal = await seedPending(jobId, version);
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.id).toBe(proposal.id);
    expect(await getBriefRevisionProposal(t.db, otherContext(), jobId)).toBeNull();
    await dismissBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: proposal.id,
      now: NOW,
    });
    expect((await getBriefRevisionProposal(t.db, context(), jobId))?.status).toBe("dismissed");
    const latest = await latestDecidedBriefRevisionProposal(t.db, context(), jobId);
    expect(latest).toEqual({ decidedAt: NOW, inputDigest: "digest-1", status: "dismissed" });
  });

  it("anchor = GREATEST(version snapshot time, latest decided time) — decisions restart the count", async () => {
    const jobId = await seedJob();
    const version = await seedBrief(jobId);
    const [snapshot] = await t.db.select().from(jobBriefVersions);
    if (snapshot === undefined) throw new Error("expected the v1 snapshot");

    const beforeDecision = await getBriefRevisionAnchor(t.db, context(), {
      jobId,
      briefVersion: version,
    });
    expect(beforeDecision).toEqual(snapshot.createdAt);

    const proposal = await seedPending(jobId, version);
    const later = new Date(snapshot.createdAt.getTime() + 60 * 60 * 1000);
    await dismissBriefRevisionProposal(t.db, context(), {
      jobId,
      proposalId: proposal.id,
      now: later,
    });
    const afterDecision = await getBriefRevisionAnchor(t.db, context(), {
      jobId,
      briefVersion: version,
    });
    expect(afterDecision).toEqual(later);

    expect(await getBriefRevisionAnchor(t.db, context(), { jobId, briefVersion: 99 })).toBeNull();
  });
});

describe("bounded evidence reads across all kinds and candidacy states with nonempty notes", () => {
  it("counts and lists declines in every lifecycle state and noted evaluations of candidacy-holders only", async () => {
    const jobId = await seedJob();
    await seedBrief(jobId);
    const p1 = await seedStaff("Ichiro Candidate");
    const p2 = await seedStaff("Jiro Applicant");
    const p3 = await seedStaff("Saburo Candidate");
    const p4 = await seedStaff("Shiro Candidate");

    await seedDecline(jobId, p1); // active
    await seedDecline(jobId, p2, { releasedAt: NOW, kind: "timing_not_now", resumeAt: NOW });
    await seedDecline(jobId, p3, { lapsedAt: NOW, lapseCause: "profile_changed" });
    await seedDecline(jobId, p4, { createdAt: EARLIER }); // before the anchor — excluded

    await seedCandidacy(jobId, p1, "applied");
    await seedCandidacy(jobId, p2, "declined"); // Terminal rows count regardless of state.
    await seedCandidacy(jobId, p4, "applied");
    await seedEvaluation(p1);
    await seedEvaluation(p2, { note: "Quiet but designs accurately", grade: null });
    await seedEvaluation(p3, { note: "No candidacy for candidate" }); // no candidacy — excluded
    await seedEvaluation(p4, { note: "" }); // empty note — excluded

    const since = new Date("2026-07-30T00:00:00Z");
    expect(await countBriefRevisionEvidence(t.db, context(), { jobId, since })).toBe(5);
    expect(await countBriefRevisionEvidence(t.db, otherContext(), { jobId, since })).toBe(0);

    const entries = await listBriefRevisionEvidence(t.db, context(), { jobId, since });
    expect(entries).toHaveLength(5);
    expect(entries.filter((entry) => entry.source === "decline")).toHaveLength(3);
    expect(entries.filter((entry) => entry.source === "evaluation")).toHaveLength(2);

    const windowed = await listBriefRevisionEvidence(t.db, context(), { jobId, since, limit: 2 });
    expect(windowed).toHaveLength(2);
  });

  it("orders newest first", async () => {
    const jobId = await seedJob();
    const p1 = await seedStaff("Ichiro Candidate");
    const p2 = await seedStaff("Jiro Applicant");
    const older = await seedDecline(jobId, p1, { createdAt: new Date("2026-07-31T00:00:00Z") });
    const newer = await seedDecline(jobId, p2, { createdAt: NOW });
    const entries = await listBriefRevisionEvidence(t.db, context(), {
      jobId,
      since: new Date("2026-07-30T00:00:00Z"),
    });
    expect(entries.map((entry) => entry.id)).toEqual([newer, older]);
  });

  it("resolve returns only surviving org-scoped rows — an erased person's evidence degrades to a missing ref", async () => {
    const jobId = await seedJob();
    const p1 = await seedStaff("Ichiro Candidate");
    const p2 = await seedStaff("Jiro Applicant");
    const d1 = await seedDecline(jobId, p1);
    await seedCandidacy(jobId, p2);
    const e2 = await seedEvaluation(p2);

    const resolved = await resolveBriefRevisionEvidence(t.db, context(), { jobId, ids: [d1, e2] });
    expect(resolved.map((entry) => entry.id).sort()).toEqual([d1, e2].sort());

    await t.db.delete(persons).where(eq(persons.id, p1)); // FK cascade erases the decline row
    const degraded = await resolveBriefRevisionEvidence(t.db, context(), { jobId, ids: [d1, e2] });
    expect(degraded.map((entry) => entry.id)).toEqual([e2]);
    expect(
      await resolveBriefRevisionEvidence(t.db, otherContext(), { jobId, ids: [d1, e2] }),
    ).toEqual([]);
  });
});

describe("countJobFitReadings measures impact through counts alone", () => {
  it("returns the reading distribution as counts and nothing else", async () => {
    const jobId = await seedJob();
    const readings = ["positive", "even", "weak", "weak"] as const;
    for (const reading of readings) {
      const personId = await seedStaff(`Candidate ${reading} ${Math.random()}`);
      await upsertJobFitReport(t.db, context(), {
        jobId,
        personId,
        payload: {
          briefVersion: 1,
          profileVersion: null,
          disclosureLevel: "full",
          judgments: [
            {
              criterionId: "meet-1",
              verdict: "unknown",
              evidence: null,
            },
          ],
          reading,
        },
        inputDigest: `digest-${Math.random()}`,
        modelId: "test-model",
        generatedAt: NOW,
      });
    }
    const counts = await countJobFitReadings(t.db, context(), jobId);
    expect(counts).toEqual({ total: 4, positive: 1, even: 1, weak: 2 });
    expect(await countJobFitReadings(t.db, otherContext(), jobId)).toEqual({
      total: 0,
      positive: 0,
      even: 0,
      weak: 0,
    });
    // Type pin: the seam speaks counts ONLY — no person enumeration exists.
    expectTypeOf(counts).toEqualTypeOf<JobFitReadingCounts>();
    expectTypeOf(counts).toEqualTypeOf<{
      total: number;
      positive: number;
      even: number;
      weak: number;
    }>();
  });
});
