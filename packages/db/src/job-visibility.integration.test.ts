import type { OrgMemberRole } from "@matchwire/schema";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getJobFacts,
  getJobPosting,
  getJobPostingsByIds,
  JobPostingRefusedError,
  listJobPostings,
  listJobPostingSelectors,
  publishJobPosting,
  saveJobPosting,
  setJobAssigneeOnly,
  unpublishJobPosting,
} from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { respondToAsk } from "./employer-asks";
import { requestEvaluation } from "./evaluation-requests";
import { listJobInterests } from "./interests";
import { saveTalentPool } from "./talent-pools";
import {
  CANDIDATE_OR_ENGINE_VIEWER,
  type JobPostingViewer,
  staffThreadPeriodsSql,
  threadJobVisibleSql,
} from "./job-visibility";
import { removeOrgMember } from "./org";
import {
  jobs,
  jobStaffAssignments,
  organizations,
  orgMemberships,
  persons,
  threads,
  threadTopics,
} from "./schema";
import { createTestDb, first, surfaceForTest, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const staff = (personId: string | null): JobPostingViewer => ({ side: "staff", personId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

async function seedMember(name: string, role: OrgMemberRole = "member") {
  const person = first(await t.db.insert(persons).values({ name, resume }).returning());
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(title = "Confidential Successor Search") {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Replace the departing executive.",
          hiringOrganization: { name: "matchwire" },
        },
      })
      .returning(),
  );
}

async function assign(
  jobId: string,
  people: { owners: string[]; interviewers?: string[] },
  actorPersonId: string | null = people.owners[0] ?? null,
) {
  await saveJobPeople(t.db, context(), {
    jobId,
    actorPersonId,
    people: {
      owners: people.owners,
      interviewers: people.interviewers ?? [],
    },
  });
}

async function visibleJobIds(viewer: JobPostingViewer): Promise<string[]> {
  return (await listJobPostings(t.db, context(), viewer)).map((row) => row.jobId);
}

describe("jobStaffVisibilitySql through the read chokes", () => {
  it("flag off: every staff viewer, the unbound caller, and the market see the same set (regression pin)", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const admin = await seedMember("admin", "admin");
    const job = await seedJob("Normal Role");
    await assign(job.id, { owners: [owner.id] });

    for (const viewer of [
      staff(owner.id),
      staff(stranger.id),
      staff(admin.id),
      staff(null),
      CANDIDATE_OR_ENGINE_VIEWER,
    ]) {
      expect(await visibleJobIds(viewer)).toEqual([job.id]);
      expect((await getJobPosting(t.db, context(), viewer, job.id))?.assigneeOnly).toBe(false);
    }
  });

  it("flag on: assignees keep today's view; non-assignee member AND admin lose set+count; unbound sees nothing confidential", async () => {
    const owner = await seedMember("owner");
    const interviewer = await seedMember("interviewer");
    const stranger = await seedMember("stranger");
    const admin = await seedMember("admin", "admin");
    const normal = await seedJob("Normal Role");
    const confidential = await seedJob();
    await assign(confidential.id, { owners: [owner.id], interviewers: [interviewer.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidential.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });

    // Assignees: both roles equal — full set, flag exposed on the record.
    for (const assignee of [owner, interviewer]) {
      const ids = await visibleJobIds(staff(assignee.id));
      expect(ids).toContain(confidential.id);
      expect(ids).toContain(normal.id);
      const record = await getJobPosting(t.db, context(), staff(assignee.id), confidential.id);
      expect(record?.assigneeOnly).toBe(true);
    }

    // Non-assignees (member AND admin — no role bypass) plus the unbound caller.
    for (const viewer of [staff(stranger.id), staff(admin.id), staff(null)]) {
      expect(await visibleJobIds(viewer)).toEqual([normal.id]);
      expect(await getJobPosting(t.db, context(), viewer, confidential.id)).toBeNull();
      expect(await getJobFacts(t.db, context(), viewer, confidential.id)).toBeNull();
      expect(
        (await getJobPostingsByIds(t.db, context(), viewer, [confidential.id, normal.id])).map(
          (row) => row.jobId,
        ),
      ).toEqual([normal.id]);
      expect(
        (await listJobPostingSelectors(t.db, context(), viewer)).map((row) => row.jobId),
      ).toEqual([normal.id]);
    }
  });

  it("the market/engine axis never changes: published assignee-only jobs stay fully visible to CANDIDATE_OR_ENGINE_VIEWER", async () => {
    const owner = await seedMember("owner");
    const job = await seedJob();
    await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, job.id));
    await assign(job.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });

    expect(await visibleJobIds(CANDIDATE_OR_ENGINE_VIEWER)).toContain(job.id);
    expect(
      (await getJobPosting(t.db, context(), CANDIDATE_OR_ENGINE_VIEWER, job.id))?.assigneeOnly,
    ).toBe(true);
    expect(
      (
        await listJobPostingSelectors(t.db, context(), CANDIDATE_OR_ENGINE_VIEWER, {
          published: true,
        })
      ) //
        .map((row) => row.jobId),
    ).toEqual([job.id]);
  });

  it("escheat: losing the last ACTIVE assignee returns visibility to admins only; re-assignment hides it again; removeOrgMember never touches assignment rows", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const admin = await seedMember("admin", "admin");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    expect(await visibleJobIds(staff(admin.id))).toEqual([]);

    // The last assignee leaves the organization (membership DELETE, ADR-0091).
    await removeOrgMember(t.db, context(), { personId: owner.id });
    // The assignment ROW survives (hint table pin) — only the membership went.
    expect(
      await t.db
        .select({ id: jobStaffAssignments.id })
        .from(jobStaffAssignments)
        .where(eq(jobStaffAssignments.jobId, job.id)),
    ).toHaveLength(1);

    // Escheat: admin regains visibility; a plain member does not; the departed
    // person's id no longer passes (not an active member).
    expect(await visibleJobIds(staff(admin.id))).toEqual([job.id]);
    expect(await visibleJobIds(staff(stranger.id))).toEqual([]);
    expect(await visibleJobIds(staff(owner.id))).toEqual([]);

    // Recovery is re-assignment (the admin can see it, so the sharing verb works).
    await assign(job.id, { owners: [stranger.id] }, admin.id);
    expect(await visibleJobIds(staff(stranger.id))).toEqual([job.id]);
    expect(await visibleJobIds(staff(admin.id))).toEqual([]);
  });
});

describe("setJobAssigneeOnly refusals (zero-write, oracle-free)", () => {
  it("job_not_found is byte-identical for garbage, cross-organization, nonexistent, and invisible ids", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    const foreign = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: "Foreign",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Foreign",
            description: "other org",
            hiringOrganization: { name: "x" },
          },
        })
        .returning(),
    );

    const attempts = [
      "not-a-uuid",
      crypto.randomUUID(), // nonexistent
      foreign.id, // cross-organization
      job.id, // invisible to this non-assignee actor
    ];
    const messages = new Set<string>();
    for (const jobId of attempts) {
      const error = await setJobAssigneeOnly(t.db, context(), {
        jobId,
        assigneeOnly: false,
        actorPersonId: stranger.id,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(JobPostingRefusedError);
      expect((error as JobPostingRefusedError).reason).toBe("job_not_found");
      messages.add((error as Error).message);
    }
    expect(messages.size).toBe(1); // one indistinguishable answer
    // Zero writes: the flag still stands.
    expect((await getJobPosting(t.db, context(), staff(owner.id), job.id))?.assigneeOnly).toBe(
      true,
    );
  });

  it("not_assignee: a visible job's non-assignee (including the escheat-visible admin) cannot toggle", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const admin = await seedMember("admin", "admin");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });

    // Normal (visible) job, non-assignee member.
    await expect(
      setJobAssigneeOnly(t.db, context(), {
        jobId: job.id,
        assigneeOnly: true,
        actorPersonId: stranger.id,
      }),
    ).rejects.toMatchObject({ reason: "not_assignee" });

    // Escheat-visible admin: sees the job but must recover via re-assignment.
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    await removeOrgMember(t.db, context(), { personId: owner.id });
    await expect(
      setJobAssigneeOnly(t.db, context(), {
        jobId: job.id,
        assigneeOnly: false,
        actorPersonId: admin.id,
      }),
    ).rejects.toMatchObject({ reason: "not_assignee" });
  });

  it("no_active_owner: enabling refuses when every owner has left, even for an active interviewer", async () => {
    const owner = await seedMember("owner");
    const interviewer = await seedMember("interviewer");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id], interviewers: [interviewer.id] });
    await removeOrgMember(t.db, context(), { personId: owner.id });

    await expect(
      setJobAssigneeOnly(t.db, context(), {
        jobId: job.id,
        assigneeOnly: true,
        actorPersonId: interviewer.id,
      }),
    ).rejects.toMatchObject({ reason: "no_active_owner" });
    expect((await getJobPosting(t.db, context(), staff(interviewer.id), job.id))?.assigneeOnly) //
      .toBe(false);
  });

  it("same value is an idempotent no-op: zero write, updated_at untouched", async () => {
    const owner = await seedMember("owner");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });
    const before = first(await t.db.select().from(jobs).where(eq(jobs.id, job.id))).updatedAt;

    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: false,
      actorPersonId: owner.id,
    });
    const after = first(await t.db.select().from(jobs).where(eq(jobs.id, job.id))).updatedAt;
    expect(after.getTime()).toBe(before.getTime());
  });
});

describe("write prologues and the sharing verb compose the actor's visibility", () => {
  it("save/publish/unpublish by a non-assignee staff viewer refuse an assignee-only job exactly like a missing one", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    const posting = {
      schemaVersion: JOB_POSTING_VERSION,
      title: "Rewritten",
      description: "blind write attempt",
      hiringOrganization: { name: "matchwire" },
    };

    await expect(
      saveJobPosting(t.db, context(), staff(stranger.id), {
        jobId: job.id,
        posting,
        expectedVersion: 0,
      }),
    ).rejects.toThrow(/does not exist in the context's organization/);
    await expect(
      publishJobPosting(t.db, context(), staff(stranger.id), {
        jobId: job.id,
        expectedVersion: 0,
      }),
    ).rejects.toThrow(/does not exist in the context's organization/);
    await expect(
      unpublishJobPosting(t.db, context(), staff(stranger.id), {
        jobId: job.id,
        expectedVersion: 0,
      }),
    ).rejects.toThrow(/does not exist in the context's organization/);
    // The owner still saves normally.
    await expect(
      saveJobPosting(t.db, context(), staff(owner.id), {
        jobId: job.id,
        posting,
        expectedVersion: 0,
      }),
    ).resolves.toEqual({ version: 1 });
  });

  it("saveJobPeople: a non-assignee actor gets job_not_found on a confidential job; the escheat admin can re-staff it", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });

    // The takeover vector is closed: a non-assignee cannot add themselves.
    await expect(assign(job.id, { owners: [stranger.id] }, stranger.id)).rejects.toMatchObject({
      reason: "job_not_found",
    });
    // The owner shares by adding staff — the one sharing verb.
    await assign(job.id, { owners: [owner.id, stranger.id] }, owner.id);
    expect(await visibleJobIds(staff(stranger.id))).toEqual([job.id]);
  });
});

describe("job-anchored verbs compose the actor's visibility (ADR-0149 PR-B)", () => {
  it("saveTalentPool / requestEvaluation / respondToAsk refuse an invisible job like a missing one; listJobInterests answers the benign empty shape", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const evaluator = await seedMember("Review Recipient", "evaluator");
    const job = await seedJob();
    await assign(job.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });

    await expect(
      saveTalentPool(
        t.db,
        context(),
        { personId: stranger.id },
        {
          name: "Private target",
          jobId: job.id,
        },
      ),
    ).rejects.toMatchObject({ reason: "job_not_found" });

    await expect(
      requestEvaluation(
        t.db,
        context(),
        { personId: stranger.id },
        {
          jobId: job.id,
          requesterPersonId: stranger.id,
          evaluatorPersonId: evaluator.id,
          personIds: [owner.id],
        },
      ),
    ).rejects.toMatchObject({ reason: "job_not_found" });

    await expect(
      respondToAsk(
        t.db,
        context(),
        { personId: stranger.id },
        {
          jobId: job.id,
          rule: "tell_unwritten",
          response: "none",
        },
      ),
    ).rejects.toMatchObject({ reason: "job_not_found" });

    expect(
      await listJobInterests(t.db, context(), { side: "staff", personId: stranger.id }, job.id),
    ).toEqual([]);

    // The assignee's own paths stay open: the pool anchors, and the evaluation
    // request files (the explicit invitation) for a person the job surfaced.
    await surfaceForTest(t.db, { organizationId, personId: stranger.id, jobId: job.id });
    await expect(
      saveTalentPool(
        t.db,
        context(),
        { personId: owner.id },
        {
          name: "Succession list",
          jobId: job.id,
        },
      ),
    ).resolves.toMatchObject({ kind: "target" });
    await expect(
      requestEvaluation(
        t.db,
        context(),
        { personId: owner.id },
        {
          jobId: job.id,
          requesterPersonId: owner.id,
          evaluatorPersonId: evaluator.id,
          personIds: [stranger.id],
        },
      ),
    ).resolves.toMatchObject({ notificationsPublished: true });
  });
});

describe("a chat's periods as a staff viewer reads them (staffThreadPeriodsSql)", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 6, 1, 0, minute));
  type Topic = { kind: "job" | "agreement"; ref: string };

  /** A chat whose history is `topics` in order; `history: false` leaves the chat row's own copy alone. */
  async function seedChat(
    topics: Topic[],
    options: { history?: boolean; subjectKind?: "person" } = {},
  ): Promise<string> {
    const last = topics.at(-1);
    const thread = first(
      await t.db
        .insert(threads)
        .values({
          organizationId,
          subjectKind: options.subjectKind ?? last?.kind ?? null,
          subjectRef: last?.ref ?? null,
          createdAt: at(0),
          updatedAt: at(0),
        })
        .returning(),
    );
    if (options.history !== false && topics.length > 0) {
      await t.db.insert(threadTopics).values(
        topics.map((topic, index) => ({
          organizationId,
          threadId: thread.id,
          kind: topic.kind,
          ref: topic.ref,
          openedAt: at(index * 10),
        })),
      );
    }
    return thread.id;
  }

  /** Per chat: the last period's `readable` (NULL — read whole — when the cut leaves the chat out) beside the chat-level answer, and every period's flag. */
  async function readings(viewer: { personId: string | null }) {
    const result = await t.db.execute(sql`
      SELECT
        ${threads.id} AS "threadId",
        ${threadJobVisibleSql(viewer, organizationId)} AS "current",
        (
          SELECT bool_and(periods.readable) FROM ${staffThreadPeriodsSql(viewer, organizationId)} AS periods
          WHERE periods.thread_id = ${threads.id} AND periods.ends_at = 'infinity'::timestamptz
        ) AS "last",
        (
          SELECT array_agg(periods.readable ORDER BY periods.position)
          FROM ${staffThreadPeriodsSql(viewer, organizationId)} AS periods
          WHERE periods.thread_id = ${threads.id}
        ) AS "periods"
      FROM ${threads}
      WHERE ${threads.organizationId} = ${organizationId}
    `);
    const rows = result.rows as unknown as {
      threadId: string;
      current: boolean;
      last: boolean | null;
      periods: boolean[] | null;
    }[];
    return new Map(rows.map((row) => [row.threadId, row]));
  }

  it("for a chat's last period the reading equals the chat-level predicate — job, agreed-terms and topicless chats, with and without history — and an agreed-terms period reads as the job before it", async () => {
    const owner = await seedMember("owner");
    const stranger = await seedMember("stranger");
    const admin = await seedMember("admin", "admin");
    const open = await seedJob("Open");
    const assigned = await seedJob("Assigned");
    await assign(open.id, { owners: [owner.id] });
    await assign(assigned.id, { owners: [owner.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: assigned.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    const job = (ref: string): Topic => ({ kind: "job", ref });
    const terms = (): Topic => ({ kind: "agreement", ref: randomUUID() });
    const chats = {
      openJob: await seedChat([job(open.id)]),
      assignedJob: await seedChat([job(assigned.id)]),
      openThenAssigned: await seedChat([job(open.id), job(assigned.id)]),
      assignedThenOpen: await seedChat([job(assigned.id), job(open.id)]),
      openThenTerms: await seedChat([job(open.id), terms()]),
      assignedThenTerms: await seedChat([job(assigned.id), terms()]),
      openAssignedTerms: await seedChat([job(open.id), job(assigned.id), terms()]),
      assignedTermsOpen: await seedChat([job(assigned.id), terms(), job(open.id)]),
      termsThenAssigned: await seedChat([terms(), job(assigned.id)]),
      termsOnly: await seedChat([terms()]),
      openJobNoHistory: await seedChat([job(open.id)], { history: false }),
      assignedJobNoHistory: await seedChat([job(assigned.id)], { history: false }),
      termsNoHistory: await seedChat([terms()], { history: false }),
      topicless: await seedChat([]),
      personSubject: await seedChat([job(assigned.id)], { history: false, subjectKind: "person" }),
    };

    for (const personId of [owner.id, stranger.id, admin.id, null]) {
      const read = await readings({ personId });
      expect(read.size).toBe(Object.keys(chats).length);
      for (const row of read.values()) expect(row.last ?? true).toBe(row.current);
    }

    const forStranger = await readings({ personId: stranger.id });
    const periodsOf = (threadId: string) => forStranger.get(threadId)?.periods;
    expect(periodsOf(chats.openJob)).toBeNull();
    expect(periodsOf(chats.assignedJob)).toEqual([false]);
    expect(periodsOf(chats.openThenAssigned)).toEqual([true, false]);
    expect(periodsOf(chats.assignedThenOpen)).toEqual([false, true]);
    expect(periodsOf(chats.openThenTerms)).toBeNull();
    expect(periodsOf(chats.assignedThenTerms)).toEqual([false, false]);
    expect(periodsOf(chats.openAssignedTerms)).toEqual([true, false, false]);
    expect(periodsOf(chats.assignedTermsOpen)).toEqual([false, false, true]);
    expect(periodsOf(chats.termsThenAssigned)).toEqual([true, false]);
    expect(periodsOf(chats.assignedJobNoHistory)).toEqual([false]);
    expect(periodsOf(chats.termsNoHistory)).toBeNull();
    expect(periodsOf(chats.personSubject)).toBeNull();

    const forOwner = await readings({ personId: owner.id });
    for (const row of forOwner.values()) expect(row.periods ?? []).not.toContain(false);
  });
});
