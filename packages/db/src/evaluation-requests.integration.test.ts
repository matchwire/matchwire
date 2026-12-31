import { randomUUID } from "node:crypto";
import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InvalidCursorError } from "./candidate-profile";
import {
  cancelEvaluationRequest,
  countEvaluationRequests,
  EvaluationRequestRefusedError,
  getEvaluationRequest,
  listEvaluationRequestsPage,
  listItemEvaluationsForPerson,
  openEvaluationRequestsFor,
  requestEvaluation,
  saveEvaluationRequestItem,
  saveEvaluationRequestItemAnswers,
} from "./evaluation-requests";
import { saveCandidateEvaluation } from "./evaluations";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { removeOrgMember } from "./org";
import { createPushChannel } from "./push-channel";
import {
  candidateEvaluations,
  disclosureEvents,
  evaluationRequestItems,
  evaluationRequests,
  impressions,
  jobs,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
} from "./schema";
import { createTestDb, first, surfaceForTest, type TestDb, truncateAll } from "./testing/harness";

/** Real-database coverage of the evaluation-request choke points per ADR-0056. */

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
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

/**
 * A person the organization met (a released match card on a job of its own,
 * open to every staff member), so any request may name them as a candidate.
 */
async function seedPerson(overrides: { name: string }) {
  const person = await seedStranger(overrides);
  await surfaceForTest(t.db, { organizationId, personId: person.id });
  return person;
}

/** A person with no record at the organization. */
async function seedStranger({ name }: { name: string }) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning(),
  );
}

async function seedMember(role: "admin" | "member" = "member", name?: string) {
  const person = await seedPerson({ name: name ?? `Member ${role}` });
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: person.id, role });
  return person;
}

async function seedJob(overrides: { organizationId?: string } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
      })
      .returning(),
  );
}

async function requestRows() {
  return await t.db.select().from(evaluationRequests);
}

async function itemRows() {
  return await t.db.select().from(evaluationRequestItems);
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(EvaluationRequestRefusedError);
  expect((error as EvaluationRequestRefusedError).reason).toBe(reason);
}

/** One standard fixture: requester (member) → evaluator (member) × 2 candidates × job. */
async function seedRequestFixture() {
  const requester = await seedMember("member", "Requester");
  const evaluator = await seedMember("member", "Evaluator");
  const [candidateA, candidateB] = [
    await seedPerson({ name: "Candidate A" }),
    await seedPerson({ name: "Candidate B" }),
  ];
  const job = await seedJob();
  return { requester, evaluator, candidateA, candidateB, job };
}

describe("requestEvaluation composition", () => {
  it("inserts request + items in one transaction, publishes the evaluation_requested delivery, and returns the parsed shape", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const { request, notificationsPublished } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateB.id],
      },
    );
    expect(request.jobId).toBe(job.id);
    expect(request.requesterPersonId).toBe(requester.id);
    expect(request.evaluatorPersonId).toBe(evaluator.id);
    expect(request.status).toBe("open");
    expect(request.canceledAt).toBeNull();
    // Bulk-inserted items share one created_at, so intra-request order is
    // arbitrary-but-stable — assert the set, not the order.
    expect([...request.items].sort((a, b) => a.personId.localeCompare(b.personId))).toEqual(
      [
        { personId: candidateA.id, evaluated: false, evaluation: null },
        { personId: candidateB.id, evaluated: false, evaluation: null },
      ].sort((a, b) => a.personId.localeCompare(b.personId)),
    );
    expect(await requestRows()).toHaveLength(1);
    expect(await itemRows()).toHaveLength(2);

    expect(notificationsPublished).toBe(true);
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).kind).toBe("evaluation_requested");
    expect(first(deliveries).recipientToken).toBe(evaluator.subjectToken);
    expect(first(deliveries).addressedTo).toBe("staff");
    expect(first(deliveries).subjectKind).toBe("job");
    expect(first(deliveries).subjectRef).toBe(job.id);
    expect(first(deliveries).dedupeKey).toBe(request.id);
  });

  it("a quick organization-level grade held BEFORE the request counts for nothing — every item starts unevaluated", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: candidateA.id,
        grade: "A",
      },
    );
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    expect(request.items).toEqual([
      { personId: candidateA.id, evaluated: false, evaluation: null },
    ]);
    expect(request.status).toBe("open");
  });
});

describe("requestEvaluation zero-write refusals", () => {
  it("refuses an unknown / cross-organization job with job_not_found and zero writes", async () => {
    const { requester, evaluator, candidateA } = await seedRequestFixture();
    const foreignJob = await seedJob({ organizationId: otherOrganizationId });
    for (const jobId of [randomUUID(), foreignJob.id]) {
      await expectRefusal(
        requestEvaluation(
          t.db,
          context(),
          { personId: null },
          {
            jobId,
            requesterPersonId: requester.id,
            evaluatorPersonId: evaluator.id,
            personIds: [candidateA.id],
          },
        ),
        "job_not_found",
      );
    }
    expect(await requestRows()).toHaveLength(0);
    expect(await itemRows()).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("refuses a non-member evaluator (plain person and nonexistent alike) with evaluator_not_member", async () => {
    const { requester, candidateA, job } = await seedRequestFixture();
    const nonMember = await seedPerson({ name: "Not A Member" });
    for (const evaluatorPersonId of [nonMember.id, randomUUID()]) {
      await expectRefusal(
        requestEvaluation(
          t.db,
          context(),
          { personId: null },
          {
            jobId: job.id,
            requesterPersonId: requester.id,
            evaluatorPersonId,
            personIds: [candidateA.id],
          },
        ),
        "evaluator_not_member",
      );
    }
    expect(await requestRows()).toHaveLength(0);
  });

  it("refuses the whole set when ONE candidate is unknown — person_not_found, zero writes", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    // Two distinct unknown ids refuse identically (garbage ids are cut
    // earlier, at the Zod input boundary).
    for (const badId of [randomUUID(), randomUUID()]) {
      await expectRefusal(
        requestEvaluation(
          t.db,
          context(),
          { personId: null },
          {
            jobId: job.id,
            requesterPersonId: requester.id,
            evaluatorPersonId: evaluator.id,
            personIds: [candidateA.id, badId],
          },
        ),
        "person_not_found",
      );
    }
    expect(await requestRows()).toHaveLength(0);
    expect(await itemRows()).toHaveLength(0);
  });

  it("refuses the whole set when ONE candidate never surfaced to the organization — the same person_not_found as an unknown id, zero writes", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const neverMet = await seedStranger({ name: "Never Met" });
    const metElsewhere = await seedStranger({ name: "Met Elsewhere" });
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: metElsewhere.id });
    for (const unsurfaced of [neverMet.id, metElsewhere.id, randomUUID()]) {
      await expectRefusal(
        requestEvaluation(
          t.db,
          context(),
          { personId: requester.id },
          {
            jobId: job.id,
            requesterPersonId: requester.id,
            evaluatorPersonId: evaluator.id,
            personIds: [candidateA.id, unsurfaced],
          },
        ),
        "person_not_found",
      );
    }
    expect(await requestRows()).toHaveLength(0);
    expect(await itemRows()).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("refuses a candidate met only on an assignee-only job to a requester who cannot see it, as an unknown id, and files it for the job's assignee", async () => {
    const { requester, evaluator, job } = await seedRequestFixture();
    const assignee = await seedMember("member", "Assignee");
    const hiddenJob = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: hiddenJob.id,
      actorPersonId: assignee.id,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: hiddenJob.id,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    const metOnHiddenJob = await seedStranger({ name: "Met On Hidden Job" });
    await surfaceForTest(t.db, {
      organizationId,
      personId: metOnHiddenJob.id,
      jobId: hiddenJob.id,
    });
    const file = (asker: { id: string }, personId: string) =>
      requestEvaluation(
        t.db,
        context(),
        { personId: asker.id },
        {
          jobId: job.id,
          requesterPersonId: asker.id,
          evaluatorPersonId: evaluator.id,
          personIds: [personId],
        },
      );
    for (const personId of [metOnHiddenJob.id, randomUUID()]) {
      await expectRefusal(file(requester, personId), "person_not_found");
    }
    expect(await requestRows()).toHaveLength(0);
    // The hidden job itself and an unsurfaced candidate together: the job is judged first.
    await expectRefusal(
      requestEvaluation(
        t.db,
        context(),
        { personId: requester.id },
        {
          jobId: hiddenJob.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [metOnHiddenJob.id, randomUUID()],
        },
      ),
      "job_not_found",
    );
    expect(await requestRows()).toHaveLength(0);
    const { request } = await file(assignee, metOnHiddenJob.id);
    expect(request.items.map((item) => item.personId)).toEqual([metOnHiddenJob.id]);
  });

  it("Zod-refuses 101 personIds; duplicates dedupe into unique items", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    await expect(
      requestEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: Array.from({ length: 101 }, () => randomUUID()),
        },
      ),
    ).rejects.toThrowError();
    expect(await requestRows()).toHaveLength(0);

    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateA.id, candidateA.id],
      },
    );
    expect(request.items).toEqual([
      { personId: candidateA.id, evaluated: false, evaluation: null },
    ]);
    expect(await itemRows()).toHaveLength(1);
  });
});

describe("derived request status", () => {
  it("stays open with an unevaluated item, completes when the evaluator saves every item (a null grade counts — the save is the fact), and cancel wins", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateB.id],
      },
    );
    const view = () =>
      getEvaluationRequest(t.db, context(), {
        requestId: request.id,
        viewerPersonId: requester.id,
      });

    // The organization-level quick grade is a DIFFERENT fact: it never
    // completes a request.
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: candidateA.id,
        grade: "A",
      },
    );
    expect((await view())?.status).toBe("open");

    const save = (personId: string, grade: "S" | "A" | "B" | null, note = "") =>
      saveEvaluationRequestItem(t.db, context(), {
        requestId: request.id,
        personId,
        actorPersonId: evaluator.id,
        grade,
        aspectAnswers: [],
        note,
      });
    await save(candidateA.id, "A");
    expect((await view())?.status).toBe("open");
    await save(candidateB.id, "B");
    expect((await view())?.status).toBe("completed");

    // A re-save that clears the grade is still a saved evaluation — the
    // request stays completed (evaluated_at is the fact, not the grade).
    await save(candidateB.id, null, "Comment only");
    expect((await view())?.status).toBe("completed");
    await cancelEvaluationRequest(t.db, context(), {
      requestId: request.id,
      actorPersonId: requester.id,
    });
    expect((await view())?.status).toBe("canceled");
  });
});

describe("cancelEvaluationRequest", () => {
  it("the requester cancels once; a re-cancel refuses already_canceled", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    const canceled = await cancelEvaluationRequest(t.db, context(), {
      requestId: request.id,
      actorPersonId: requester.id,
    });
    expect(canceled.status).toBe("canceled");
    expect(canceled.canceledAt).not.toBeNull();
    await expectRefusal(
      cancelEvaluationRequest(t.db, context(), {
        requestId: request.id,
        actorPersonId: requester.id,
      }),
      "already_canceled",
    );
  });

  it("an admin may cancel; the evaluator refuses not_requester", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const admin = await seedMember("admin");
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    await expectRefusal(
      cancelEvaluationRequest(t.db, context(), {
        requestId: request.id,
        actorPersonId: evaluator.id,
      }),
      "not_requester",
    );
    expect((await requestRows()).every((row) => row.canceledAt === null)).toBe(true);
    const canceled = await cancelEvaluationRequest(t.db, context(), {
      requestId: request.id,
      actorPersonId: admin.id,
    });
    expect(canceled.status).toBe("canceled");
  });

  it("cancel refuses request_not_found exactly where the read answers nothing", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const admin = await seedMember("admin");
    const bystander = await seedMember("member", "Bystander");
    const outsider = await seedPerson({ name: "Outsider" });
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    const callers = [
      ["the evaluator", context(), evaluator.id, request.id, true],
      ["a member outside the request", context(), bystander.id, request.id, false],
      ["a person outside the organization", context(), outsider.id, request.id, false],
      ["another organization", otherContext(), requester.id, request.id, false],
      ["a nonexistent id", context(), requester.id, randomUUID(), false],
      ["a garbage id", context(), requester.id, "not-a-uuid", false],
      // The requester's cancel settles the request; the rows after it read the canceled one.
      ["the requester", context(), requester.id, request.id, true],
      ["a member outside the canceled request", context(), bystander.id, request.id, false],
      ["a person outside the organization, canceled", context(), outsider.id, request.id, false],
      ["an admin", context(), admin.id, request.id, true],
    ] as const;
    for (const [label, ctx, personId, requestId, reads] of callers) {
      const read = await getEvaluationRequest(t.db, ctx, {
        requestId,
        viewerPersonId: personId,
      });
      expect(read !== undefined, label).toBe(reads);
      const reason = await cancelEvaluationRequest(t.db, ctx, {
        requestId,
        actorPersonId: personId,
      }).then(
        () => undefined,
        (error: unknown) => (error as { reason?: string }).reason,
      );
      expect(reason === "request_not_found", label).toBe(!reads);
    }
  });
});

describe("listEvaluationRequestsPage", () => {
  it("pages received and sent directions by keyset with correct progress counts", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { request } = await requestEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: i === 0 ? [candidateA.id, candidateB.id] : [candidateB.id],
        },
      );
      ids.push(request.id);
    }
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: ids[0] ?? "",
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });

    const firstPage = await listEvaluationRequestsPage(t.db, context(), {
      direction: "received",
      personId: evaluator.id,
      limit: 2,
    });
    expect(firstPage.entries).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await listEvaluationRequestsPage(t.db, context(), {
      direction: "received",
      personId: evaluator.id,
      limit: 2,
      cursor: firstPage.nextCursor ?? "",
    });
    expect(secondPage.entries).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();
    const seen = [...firstPage.entries, ...secondPage.entries].map((entry) => entry.id);
    expect(new Set(seen).size).toBe(3);
    expect(new Set(seen)).toEqual(new Set(ids));

    // The oldest request (2 items, 1 evaluated) reports its progress counts.
    const oldest = secondPage.entries[0];
    expect(oldest?.id).toBe(ids[0]);
    expect(oldest?.itemCount).toBe(2);
    expect(oldest?.evaluatedCount).toBe(1);
    expect(oldest?.status).toBe("open");

    // Sent mirrors received for the requester; the evaluator sent nothing.
    const sent = await listEvaluationRequestsPage(t.db, context(), {
      direction: "sent",
      personId: requester.id,
      limit: 50,
    });
    expect(sent.entries).toHaveLength(3);
    const evaluatorSent = await listEvaluationRequestsPage(t.db, context(), {
      direction: "sent",
      personId: evaluator.id,
      limit: 50,
    });
    expect(evaluatorSent.entries).toHaveLength(0);
  });

  it("is cross-organization invisible, refuses out-of-range limits, and types a malformed cursor", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    const foreign = await listEvaluationRequestsPage(t.db, otherContext(), {
      direction: "received",
      personId: evaluator.id,
      limit: 10,
    });
    expect(foreign.entries).toHaveLength(0);
    await expect(
      listEvaluationRequestsPage(t.db, context(), {
        direction: "received",
        personId: evaluator.id,
        limit: 51,
      }),
    ).rejects.toThrowError(RangeError);
    await expect(
      listEvaluationRequestsPage(t.db, context(), {
        direction: "received",
        personId: evaluator.id,
        limit: 10,
        cursor: "garbage",
      }),
    ).rejects.toThrowError(InvalidCursorError);
  });
});

describe("offset pagination and the list's total (the staff face's numbered pager)", () => {
  /** Three requests from the requester to the evaluator; the oldest has one of its two items evaluated, the newest is canceled. */
  async function seedThree() {
    const fixture = await seedRequestFixture();
    const { requester, evaluator, candidateA, candidateB, job } = fixture;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { request } = await requestEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: i === 0 ? [candidateA.id, candidateB.id] : [candidateB.id],
        },
      );
      ids.push(request.id);
    }
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: ids[0] ?? "",
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });
    await cancelEvaluationRequest(t.db, context(), {
      requestId: ids[2] ?? "",
      actorPersonId: requester.id,
    });
    return { ...fixture, ids };
  }

  async function walkKeyset(direction: "received" | "sent", personId: string) {
    const entries = [];
    let cursor: string | undefined;
    for (let pageCount = 0; pageCount < 10; pageCount++) {
      const page = await listEvaluationRequestsPage(t.db, context(), {
        direction,
        personId,
        limit: 2,
        ...(cursor !== undefined && { cursor }),
      });
      entries.push(...page.entries);
      if (page.nextCursor === null) return entries;
      cursor = page.nextCursor;
    }
    throw new Error("cursor walk did not terminate");
  }

  async function walkOffsets(direction: "received" | "sent", personId: string) {
    const entries = [];
    for (let offset = 0; offset < 20; offset += 2) {
      const page = await listEvaluationRequestsPage(t.db, context(), {
        direction,
        personId,
        limit: 2,
        offset,
      });
      entries.push(...page.entries);
      if (page.entries.length < 2) return entries;
    }
    throw new Error("offset walk did not terminate");
  }

  it("offsets 0 and 2 joined are the keyset walk — same order, same progress counts; past the end is empty", async () => {
    const { requester, evaluator, ids } = await seedThree();
    for (const [direction, personId] of [
      ["received", evaluator.id],
      ["sent", requester.id],
    ] as const) {
      const keyset = await walkKeyset(direction, personId);
      expect(keyset.map((entry) => entry.id)).toEqual([...ids].reverse());
      expect(await walkOffsets(direction, personId)).toEqual(keyset);
      expect(
        await listEvaluationRequestsPage(t.db, context(), {
          direction,
          personId,
          limit: 2,
          offset: 3,
        }),
      ).toEqual({ entries: [], nextCursor: null });
    }
  });

  it("a negative or fractional offset is a RangeError; cursor and offset together refuse before the cursor is read", async () => {
    const { evaluator } = await seedThree();
    for (const offset of [-1, 1.5]) {
      await expect(
        listEvaluationRequestsPage(t.db, context(), {
          direction: "received",
          personId: evaluator.id,
          limit: 2,
          offset,
        }),
      ).rejects.toThrowError(RangeError);
    }
    const first = await listEvaluationRequestsPage(t.db, context(), {
      direction: "received",
      personId: evaluator.id,
      limit: 2,
    });
    for (const cursor of [first.nextCursor ?? "", "garbage"]) {
      const error = await listEvaluationRequestsPage(t.db, context(), {
        direction: "received",
        personId: evaluator.id,
        limit: 2,
        offset: 0,
        cursor,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(RangeError);
      expect(error).not.toBeInstanceOf(InvalidCursorError);
    }
  });

  it("countEvaluationRequests equals the rows an offset walk reaches, per direction — canceled requests included", async () => {
    const { requester, evaluator } = await seedThree();
    for (const [direction, personId, expected] of [
      ["received", evaluator.id, 3],
      ["sent", requester.id, 3],
      ["received", requester.id, 0],
      ["sent", evaluator.id, 0],
    ] as const) {
      const total = await countEvaluationRequests(t.db, context(), { direction, personId });
      expect(total).toBe(expected);
      expect(await walkOffsets(direction, personId)).toHaveLength(total);
    }
  });

  it("countEvaluationRequests is 0 for another organization and an unknown person; a non-UUID person is a RangeError", async () => {
    const { evaluator } = await seedThree();
    expect(
      await countEvaluationRequests(t.db, otherContext(), {
        direction: "received",
        personId: evaluator.id,
      }),
    ).toBe(0);
    expect(
      await countEvaluationRequests(t.db, context(), {
        direction: "received",
        personId: randomUUID(),
      }),
    ).toBe(0);
    await expect(
      countEvaluationRequests(t.db, context(), { direction: "sent", personId: "not-a-uuid" }),
    ).rejects.toThrowError(RangeError);
    await expect(
      listEvaluationRequestsPage(t.db, context(), {
        direction: "sent",
        personId: "not-a-uuid",
        limit: 2,
      }),
    ).rejects.toThrowError(RangeError);
  });
});

describe("getEvaluationRequest visibility", () => {
  it("requester, evaluator, and admin read it; unrelated members and cross-organization get undefined", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const admin = await seedMember("admin");
    const bystander = await seedMember("member", "Bystander");
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    for (const viewer of [requester, evaluator, admin]) {
      const seen = await getEvaluationRequest(t.db, context(), {
        requestId: request.id,
        viewerPersonId: viewer.id,
      });
      expect(seen?.id).toBe(request.id);
    }
    expect(
      await getEvaluationRequest(t.db, context(), {
        requestId: request.id,
        viewerPersonId: bystander.id,
      }),
    ).toBeUndefined();
    expect(
      await getEvaluationRequest(t.db, otherContext(), {
        requestId: request.id,
        viewerPersonId: requester.id,
      }),
    ).toBeUndefined();
    expect(
      await getEvaluationRequest(t.db, context(), {
        requestId: "not-a-uuid",
        viewerPersonId: requester.id,
      }),
    ).toBeUndefined();
  });
});

describe("openEvaluationRequestsFor", () => {
  it("AC1: an open request + ungraded person yields {requestId, evaluatorPersonId, createdAt}; the newest (created_at, id) DESC wins across multiple opens", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const { request: older } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateB.id],
      },
    );
    const secondEvaluator = await seedMember("member", "Second Evaluator");
    const { request: newer } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: secondEvaluator.id,
        personIds: [candidateA.id],
      },
    );

    const open = await openEvaluationRequestsFor(t.db, context(), {
      personIds: [candidateA.id, candidateB.id],
      viewerPersonId: requester.id,
    });
    const forA = open.get(candidateA.id);
    expect(forA?.requestId).toBe(newer.id);
    expect(forA?.evaluatorPersonId).toBe(secondEvaluator.id);
    expect(forA?.createdAt).toBeInstanceOf(Date);
    // Candidate B is only in the older request — that one is their newest.
    expect(open.get(candidateB.id)?.requestId).toBe(older.id);

    // Same created_at → the id DESC tiebreak decides (uuid bytewise order
    // matches canonical-string order, so JS sort predicts the winner).
    const tie = new Date("2026-01-15T00:00:00.000Z");
    await t.db.update(evaluationRequests).set({ createdAt: tie });
    const winner = [older.id, newer.id].sort().at(-1);
    const tied = await openEvaluationRequestsFor(t.db, context(), {
      personIds: [candidateA.id],
      viewerPersonId: requester.id,
    });
    expect(tied.get(candidateA.id)?.requestId).toBe(winner);
  });

  it("AC2: a person whose item the evaluator saved is absent; the organization quick grade does NOT consume; cancel consumes", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateB.id],
      },
    );

    // The organization-level quick grade is not this request's evaluation:
    // the open fact survives it.
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: candidateA.id,
        grade: "A",
      },
    );
    let open = await openEvaluationRequestsFor(t.db, context(), {
      personIds: [candidateA.id, candidateB.id],
      viewerPersonId: requester.id,
    });
    expect(open.get(candidateA.id)?.requestId).toBe(request.id);

    // The evaluator saving candidate A's item — per-person open means A
    // drops out while B (still unevaluated) stays visible.
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });
    open = await openEvaluationRequestsFor(t.db, context(), {
      personIds: [candidateA.id, candidateB.id],
      viewerPersonId: requester.id,
    });
    expect(open.has(candidateA.id)).toBe(false);
    expect(open.get(candidateB.id)?.requestId).toBe(request.id);

    // Cancel is the other consumption: a person whose ONLY request is
    // canceled has no open fact.
    await cancelEvaluationRequest(t.db, context(), {
      requestId: request.id,
      actorPersonId: requester.id,
    });
    open = await openEvaluationRequestsFor(t.db, context(), {
      personIds: [candidateA.id, candidateB.id],
      viewerPersonId: requester.id,
    });
    expect(open.size).toBe(0);
  });

  it("AC3: cross-organization requests are invisible, garbage ids drop silently, empty input is an empty Map, and the read writes NO impression", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );

    // Fail-closed: the other organization's context sees nothing for the same
    // ids — read by a member of that organization, so the organization scope
    // answers rather than the room gate.
    const otherViewer = await seedPerson({ name: "Other organization member" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: otherViewer.id, role: "admin" });
    expect(
      (
        await openEvaluationRequestsFor(t.db, otherContext(), {
          personIds: [candidateA.id],
          viewerPersonId: otherViewer.id,
        })
      ).size,
    ).toBe(0);
    // Garbage and empty inputs — the evaluationStatesFor posture.
    expect(
      (
        await openEvaluationRequestsFor(t.db, context(), {
          personIds: ["not-a-uuid"],
          viewerPersonId: requester.id,
        })
      ).size,
    ).toBe(0);
    expect(
      (
        await openEvaluationRequestsFor(t.db, context(), {
          personIds: [],
          viewerPersonId: requester.id,
        })
      ).size,
    ).toBe(0);

    // Read-only: no exposure is logged by this lookup (ADR-0072 unchanged).
    const before = (await t.db.select().from(impressions)).length;
    await openEvaluationRequestsFor(t.db, context(), {
      personIds: [candidateA.id],
      viewerPersonId: requester.id,
    });
    expect((await t.db.select().from(impressions)).length).toBe(before);
  });
});

describe("openEvaluationRequestsFor follows the viewer's job visibility (ADR-0149)", () => {
  /** Staff `owner` on `job` and flip it to assignee-only, as its owner. */
  async function confine(job: { id: string }, owner: { id: string }) {
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: owner.id,
      people: { owners: [owner.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
  }

  /** File one request as `requester`, created at `createdAt`; returns its id. */
  async function ask(input: {
    requester: { id: string };
    evaluator: { id: string };
    candidates: { id: string }[];
    job: { id: string };
    createdAt: Date;
  }): Promise<string> {
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: input.requester.id },
      {
        jobId: input.job.id,
        requesterPersonId: input.requester.id,
        evaluatorPersonId: input.evaluator.id,
        personIds: input.candidates.map(({ id }) => id),
      },
    );
    await t.db
      .update(evaluationRequests)
      .set({ createdAt: input.createdAt })
      .where(eq(evaluationRequests.id, request.id));
    return request.id;
  }

  const openFor = async (viewerPersonId: string, personIds: string[], ctx = context()) =>
    Object.fromEntries(
      [...(await openEvaluationRequestsFor(t.db, ctx, { personIds, viewerPersonId }))].map(
        ([personId, ref]) => [personId, ref.requestId],
      ),
    );

  it("an assignee-only job's open request is returned to its assignee and to an admin and to no other member, before and after the assignee leaves; the answer names no job", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const stranger = await seedMember("member", "Stranger");
    const admin = await seedMember("admin", "Admin");
    await confine(job, requester);
    const hidden = await ask({
      requester,
      evaluator: requester,
      candidates: [candidateA],
      job,
      createdAt: new Date("2026-01-15T09:00:00Z"),
    });

    expect(await openFor(requester.id, [candidateA.id])).toEqual({ [candidateA.id]: hidden });
    expect(await openFor(admin.id, [candidateA.id])).toEqual({ [candidateA.id]: hidden });
    expect(await openFor(stranger.id, [candidateA.id])).toEqual({});
    // Nor to a second member with no seat on the job.
    expect(await openFor(evaluator.id, [candidateA.id])).toEqual({});

    // What an admin is told is the request, its evaluator and its instant.
    const told = (
      await openEvaluationRequestsFor(t.db, context(), {
        personIds: [candidateA.id],
        viewerPersonId: admin.id,
      })
    ).get(candidateA.id);
    expect(Object.keys(told ?? {}).sort()).toEqual(["createdAt", "evaluatorPersonId", "requestId"]);
    expect(JSON.stringify(told)).not.toContain(job.id);

    await removeOrgMember(t.db, context(), { personId: requester.id });
    expect(await openFor(admin.id, [candidateA.id])).toEqual({ [candidateA.id]: hidden });
    expect(await openFor(stranger.id, [candidateA.id])).toEqual({});
  });

  it("a member named as the evaluator of an assignee-only job's request is not returned it", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    await confine(job, requester);
    const hidden = await ask({
      requester,
      evaluator,
      candidates: [candidateA],
      job,
      createdAt: new Date("2026-01-15T09:00:00Z"),
    });
    expect(await openFor(requester.id, [candidateA.id])).toEqual({ [candidateA.id]: hidden });
    expect(await openFor(evaluator.id, [candidateA.id])).toEqual({});
    // The ledger's own read still serves the evaluator the request.
    expect(
      (
        await getEvaluationRequest(t.db, context(), {
          requestId: hidden,
          viewerPersonId: evaluator.id,
        })
      )?.id,
    ).toBe(hidden);
  });

  it("an evaluator who asked while an assignee and has since left the job's people is no longer returned the request, and whoever took the job over is", async () => {
    const { requester, evaluator: successor, candidateA, job } = await seedRequestFixture();
    await confine(job, requester);
    const hidden = await ask({
      requester,
      evaluator: requester,
      candidates: [candidateA],
      job,
      createdAt: new Date("2026-01-15T09:00:00Z"),
    });
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: requester.id,
      people: { owners: [successor.id], interviewers: [] },
    });
    expect(await openFor(requester.id, [candidateA.id])).toEqual({});
    expect(await openFor(successor.id, [candidateA.id])).toEqual({ [candidateA.id]: hidden });
  });

  it("a request on a job everyone sees is returned to a member with no part in it", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const stranger = await seedMember("member", "Stranger");
    const admin = await seedMember("admin", "Admin");
    const open = await ask({
      requester,
      evaluator,
      candidates: [candidateA, candidateB],
      job,
      createdAt: new Date("2026-01-15T09:00:00Z"),
    });
    for (const viewer of [requester, evaluator, stranger, admin]) {
      expect(await openFor(viewer.id, [candidateA.id, candidateB.id])).toEqual({
        [candidateA.id]: open,
        [candidateB.id]: open,
      });
    }
  });

  it("a newer request on a job hidden from the viewer does not mask an older one on a job they see", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const stranger = await seedMember("member", "Stranger");
    const admin = await seedMember("admin", "Admin");
    const older = await ask({
      requester,
      evaluator,
      candidates: [candidateA, candidateB],
      job,
      createdAt: new Date("2026-01-15T09:00:00Z"),
    });
    const confidential = await seedJob();
    await confine(confidential, requester);
    const newer = await ask({
      requester,
      evaluator: requester,
      candidates: [candidateA],
      job: confidential,
      createdAt: new Date("2026-02-01T09:00:00Z"),
    });

    const both = [candidateA.id, candidateB.id];
    expect(await openFor(stranger.id, both)).toEqual({
      [candidateA.id]: older,
      [candidateB.id]: older,
    });
    for (const viewer of [requester, admin]) {
      expect(await openFor(viewer.id, both)).toEqual({
        [candidateA.id]: newer,
        [candidateB.id]: older,
      });
    }
  });

  it("a viewer who is no member, holds the evaluator seat, or is no reference at all reads nothing", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const open = await ask({
      requester,
      evaluator,
      candidates: [candidateA],
      job,
      createdAt: new Date("2026-01-15T09:00:00Z"),
    });
    const evaluatorSeat = await seedPerson({ name: "Evaluator Seat" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: evaluatorSeat.id, role: "evaluator" });
    const outsider = await seedPerson({ name: "Outsider" });

    expect(await openFor(requester.id, [candidateA.id])).toEqual({ [candidateA.id]: open });
    expect(await openFor(evaluatorSeat.id, [candidateA.id])).toEqual({});
    expect(await openFor(outsider.id, [candidateA.id])).toEqual({});
    expect(await openFor(randomUUID(), [candidateA.id])).toEqual({});
    expect(await openFor("not-a-uuid", [candidateA.id])).toEqual({});
    expect(await openFor(requester.id, [candidateA.id], otherContext())).toEqual({});
  });
});

describe("default-channel posture (the job webhook fan-out is the EE module's, pinned in its lane)", () => {
  it("a CONFIGURED push channel still refuses evaluation_requested for an unresolvable recipient (the kind rides the matrix; resolution is the gate)", async () => {
    const push = createPushChannel(() => t.db, {
      MW_VAPID_PUBLIC_KEY: "pub",
      MW_VAPID_PRIVATE_KEY: "priv",
      MW_VAPID_SUBJECT: "mailto:ops@example.com",
    });
    const event: NotificationEvent = {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "staff",
      kind: "evaluation_requested",
      organizationId: organizationId,
      recipientToken: randomUUID(),
      subject: { kind: "job", ref: randomUUID() },
      occurredAt: new Date(),
    };
    expect(await push.participates?.(event, t.db)).toBe(false);
  });
});

describe("listItemEvaluationsForPerson — the candidate room's rollup read", () => {
  /** File one request for `candidate` and save the evaluator's answer on it; returns the request id. */
  async function seedEvaluated(input: {
    requester: { id: string };
    evaluator: { id: string };
    candidate: { id: string };
    job: { id: string };
    grade?: "S" | "A" | "B" | null;
    note?: string;
    aspectAnswers?: Array<{ aspect: string; type: "text"; answer: string }>;
    /** Pin the item's first-save instant so the order assertion is deterministic. */
    evaluatedAt?: Date;
  }): Promise<string> {
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: input.requester.id },
      {
        jobId: input.job.id,
        requesterPersonId: input.requester.id,
        evaluatorPersonId: input.evaluator.id,
        personIds: [input.candidate.id],
      },
    );
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: request.id,
      personId: input.candidate.id,
      actorPersonId: input.evaluator.id,
      grade: input.grade === undefined ? "A" : input.grade,
      aspectAnswers: input.aspectAnswers ?? [],
      note: input.note ?? "",
    });
    if (input.evaluatedAt !== undefined) {
      await t.db
        .update(evaluationRequestItems)
        .set({ evaluatedAt: input.evaluatedAt })
        .where(eq(evaluationRequestItems.requestId, request.id));
    }
    return request.id;
  }

  async function countRows(): Promise<number[]> {
    return [
      (await t.db.select().from(evaluationRequestItems)).length,
      (await t.db.select().from(candidateEvaluations)).length,
      (await t.db.select().from(impressions)).length,
      (await t.db.select().from(disclosureEvents)).length,
    ];
  }

  it("AC1: evaluated items only, newest first, with the request facts and the snapshot — unevaluated and canceled items are absent and the quick grade changes nothing", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedRequestFixture();
    const evaluator2 = await seedMember("member", "Second Evaluator");
    const reader = await seedMember("member", "Unrelated Reader");
    const older = await seedEvaluated({
      requester,
      evaluator,
      candidate: candidateA,
      job,
      grade: "A",
      note: "Clear explanation of design.",
      aspectAnswers: [{ aspect: "Design skills", type: "text", answer: "Appropriate abstraction" }],
      evaluatedAt: new Date("2026-01-10T09:00:00Z"),
    });
    const newer = await seedEvaluated({
      requester,
      evaluator: evaluator2,
      candidate: candidateA,
      job,
      grade: null,
      note: "",
      evaluatedAt: new Date("2026-01-12T09:00:00Z"),
    });
    // An unevaluated item of the same person: absent.
    await requestEvaluation(
      t.db,
      context(),
      { personId: requester.id },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateB.id],
      },
    );
    // A canceled request's saved answer: absent (the live-request set).
    const canceled = await seedEvaluated({
      requester,
      evaluator: evaluator2,
      candidate: candidateA,
      job,
      grade: "S",
      evaluatedAt: new Date("2026-01-14T09:00:00Z"),
    });
    await cancelEvaluationRequest(t.db, context(), {
      requestId: canceled,
      actorPersonId: requester.id,
    });
    // Another person's evaluated item: absent (person-keyed).
    await seedEvaluated({ requester, evaluator, candidate: candidateB, job, grade: "B" });

    const read = () =>
      listItemEvaluationsForPerson(t.db, context(), {
        personId: candidateA.id,
        viewerPersonId: reader.id,
      });
    const rows = await read();
    expect(rows.map((row) => row.requestId)).toEqual([newer, older]);
    expect(rows[0]).toMatchObject({
      jobId: job.id,
      agreementId: null,
      evaluatorPersonId: evaluator2.id,
      origin: "manual",
      interviewSlotId: null,
      evaluatedAt: new Date("2026-01-12T09:00:00Z"),
      evaluation: { grade: null, aspectAnswers: [], note: "" },
    });
    expect(rows[1]).toMatchObject({
      evaluatorPersonId: evaluator.id,
      evaluation: {
        grade: "A",
        aspectAnswers: [
          { aspect: "Design skills", type: "text", answer: "Appropriate abstraction" },
        ],
        note: "Clear explanation of design.",
        evaluatedAt: "2026-01-10T09:00:00.000Z",
      },
    });
    // The organization-level quick grade is a different fact: same result with or without it.
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: candidateA.id,
        grade: "B",
        note: "Quick evaluation",
      },
    );
    expect(await read()).toEqual(rows);
  });

  it("AC2: the room gate ∧ job visibility — a non-requester non-admin member reads, an evaluator seat and a non-member read nothing, and an assignee_only job's rows follow ADR-0149's three arms", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const stranger = await seedMember("member", "Stranger");
    const admin = await seedMember("admin", "Admin");
    const evaluatorSeat = await seedPerson({ name: "Evaluator Seat" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: evaluatorSeat.id, role: "evaluator" });
    const outsider = await seedPerson({ name: "Outsider" });
    const normal = await seedEvaluated({
      requester,
      evaluator,
      candidate: candidateA,
      job,
      evaluatedAt: new Date("2026-01-15T09:00:00Z"),
    });
    const rowsFor = async (viewerPersonId: string, ctx = context()) =>
      (
        await listItemEvaluationsForPerson(t.db, ctx, { personId: candidateA.id, viewerPersonId })
      ).map((row) => row.requestId);

    // The room gate: an unrelated full member reads; the evaluator seat, a
    // non-member person, garbage ids, and another organization read nothing.
    expect(await rowsFor(stranger.id)).toEqual([normal]);
    expect(await rowsFor(admin.id)).toEqual([normal]);
    expect(await rowsFor(evaluatorSeat.id)).toEqual([]);
    expect(await rowsFor(outsider.id)).toEqual([]);
    expect(await rowsFor("not-a-uuid")).toEqual([]);
    expect(await rowsFor(randomUUID())).toEqual([]);
    expect(await rowsFor(stranger.id, otherContext())).toEqual([]);
    expect(
      await listItemEvaluationsForPerson(t.db, context(), {
        personId: "garbage",
        viewerPersonId: stranger.id,
      }),
    ).toEqual([]);

    // The confidential job: its owner files the request (the disclosure act),
    // a plain member evaluates it.
    const confidential = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: confidential.id,
      actorPersonId: requester.id,
      people: { owners: [requester.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidential.id,
      assigneeOnly: true,
      actorPersonId: requester.id,
    });
    const hidden = await seedEvaluated({
      requester,
      evaluator,
      candidate: candidateA,
      job: confidential,
      evaluatedAt: new Date("2026-02-01T09:00:00Z"),
    });
    // Arm 1: the assignee sees both; non-assignee member AND admin (assignee alive) see only the normal job's row.
    expect(await rowsFor(requester.id)).toEqual([hidden, normal]);
    expect(await rowsFor(stranger.id)).toEqual([normal]);
    expect(await rowsFor(admin.id)).toEqual([normal]);
    // Escheat: once the last active assignee leaves, the admin alone regains it.
    await removeOrgMember(t.db, context(), { personId: requester.id });
    expect(await rowsFor(admin.id)).toEqual([hidden, normal]);
    expect(await rowsFor(stranger.id)).toEqual([normal]);
  });

  it("AC3: limit defaults to 50 and caps at 50 (the 51st row is absent), out-of-range limits are RangeErrors, and the read writes nothing", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    // 51 evaluated requests for one person — rows inserted directly (the
    // fixture is about the cap, not the filing verb), each pinned a minute apart.
    for (let index = 0; index < 51; index += 1) {
      const [request] = await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
        })
        .returning({ id: evaluationRequests.id });
      await t.db.insert(evaluationRequestItems).values({
        organizationId,
        requestId: request?.id ?? "",
        personId: candidateA.id,
        grade: "B",
        note: `row ${index}`,
        evaluatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
      });
    }
    const before = await countRows();
    const all = await listItemEvaluationsForPerson(t.db, context(), {
      personId: candidateA.id,
      viewerPersonId: requester.id,
    });
    expect(all).toHaveLength(50);
    // Newest first: the oldest (`row 0`) is the one left out.
    expect(all.map((row) => row.evaluation.note)).not.toContain("row 0");
    expect(all[0]?.evaluation.note).toBe("row 50");
    expect(
      await listItemEvaluationsForPerson(t.db, context(), {
        personId: candidateA.id,
        viewerPersonId: requester.id,
        limit: 2,
      }),
    ).toHaveLength(2);
    for (const limit of [0, 51, 1.5]) {
      await expect(
        listItemEvaluationsForPerson(t.db, context(), {
          personId: candidateA.id,
          viewerPersonId: requester.id,
          limit,
        }),
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(await countRows()).toEqual(before);
  });
});

describe("the acting person's membership row is read first, at every seam", () => {
  /** An open request, then the named people's membership rows deleted in SQL — a state no product verb reaches. */
  async function seedRequestThenUnseat(
    unseat: (people: { requester: string; evaluator: string }) => string[],
  ) {
    const fixture = await seedRequestFixture();
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: fixture.job.id,
        requesterPersonId: fixture.requester.id,
        evaluatorPersonId: fixture.evaluator.id,
        personIds: [fixture.candidateA.id],
      },
    );
    for (const personId of unseat({
      requester: fixture.requester.id,
      evaluator: fixture.evaluator.id,
    })) {
      await t.db
        .delete(orgMemberships)
        .where(
          and(
            eq(orgMemberships.organizationId, organizationId),
            eq(orgMemberships.personId, personId),
          ),
        );
    }
    return { ...fixture, request };
  }

  it("a requester and an evaluator without a row read nothing, list nothing, and every write refuses as a missing request and writes no row", async () => {
    const { requester, evaluator, candidateA, candidateB, job, request } =
      await seedRequestThenUnseat(({ requester, evaluator }) => [requester, evaluator]);
    const before = { requests: await requestRows(), items: await itemRows() };

    for (const actor of [evaluator, requester]) {
      expect(
        await getEvaluationRequest(t.db, context(), {
          requestId: request.id,
          viewerPersonId: actor.id,
        }),
        actor.name,
      ).toBeUndefined();
      for (const direction of ["sent", "received"] as const) {
        const scope = { direction, personId: actor.id };
        expect(
          await listEvaluationRequestsPage(t.db, context(), { ...scope, limit: 10 }),
          `${actor.name} ${direction}`,
        ).toEqual({ entries: [], nextCursor: null });
        expect(await countEvaluationRequests(t.db, context(), scope)).toBe(0);
      }
      await expectRefusal(
        cancelEvaluationRequest(t.db, context(), {
          requestId: request.id,
          actorPersonId: actor.id,
        }),
        "request_not_found",
      );
      const answer = {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: actor.id,
        grade: "A" as const,
        aspectAnswers: [],
        note: "a write that must not land",
      };
      await expectRefusal(saveEvaluationRequestItem(t.db, context(), answer), "request_not_found");
      await expectRefusal(
        saveEvaluationRequestItemAnswers(t.db, context(), answer),
        "request_not_found",
      );
    }
    await expectRefusal(
      requestEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: (await seedMember("member", "Seated Evaluator")).id,
          personIds: [candidateB.id],
        },
      ),
      "person_not_found",
    );
    // A job that does not exist answers the same: no job is confirmed to them.
    await expectRefusal(
      requestEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          jobId: randomUUID(),
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [candidateB.id],
        },
      ),
      "person_not_found",
    );

    expect(await requestRows()).toEqual(before.requests);
    expect(await itemRows()).toEqual(before.items);
  });

  it("a row in another organization only is no row here", async () => {
    const { requester, evaluator, candidateA, job, request } = await seedRequestThenUnseat(
      ({ requester, evaluator }) => [requester, evaluator],
    );
    await t.db.insert(orgMemberships).values([
      { organizationId: otherOrganizationId, personId: requester.id, role: "admin" },
      { organizationId: otherOrganizationId, personId: evaluator.id, role: "member" },
    ]);
    const before = { requests: await requestRows(), items: await itemRows() };

    await expectRefusal(
      requestEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: (await seedMember("member", "Seated Evaluator")).id,
          personIds: [candidateA.id],
        },
      ),
      "person_not_found",
    );
    for (const actor of [evaluator, requester]) {
      for (const ctx of [context(), otherContext()]) {
        expect(
          await getEvaluationRequest(t.db, ctx, {
            requestId: request.id,
            viewerPersonId: actor.id,
          }),
        ).toBeUndefined();
        for (const direction of ["sent", "received"] as const) {
          expect(await countEvaluationRequests(t.db, ctx, { direction, personId: actor.id })).toBe(
            0,
          );
        }
        await expectRefusal(
          cancelEvaluationRequest(t.db, ctx, { requestId: request.id, actorPersonId: actor.id }),
          "request_not_found",
        );
        await expectRefusal(
          saveEvaluationRequestItem(t.db, ctx, {
            requestId: request.id,
            personId: candidateA.id,
            actorPersonId: actor.id,
            grade: null,
            aspectAnswers: [],
            note: "",
          }),
          "request_not_found",
        );
      }
    }
    expect(await requestRows()).toEqual(before.requests);
    expect(await itemRows()).toEqual(before.items);
  });

  it("one party without a row leaves the other party's request as it was", async () => {
    const { requester, evaluator, candidateA, request } = await seedRequestThenUnseat(
      ({ requester }) => [requester],
    );
    const saved = await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "B",
      aspectAnswers: [],
      note: "",
    });
    expect(saved.status).toBe("completed");
    expect(
      await countEvaluationRequests(t.db, context(), {
        direction: "received",
        personId: evaluator.id,
      }),
    ).toBe(1);
    expect(
      await getEvaluationRequest(t.db, context(), {
        requestId: request.id,
        viewerPersonId: requester.id,
      }),
    ).toBeUndefined();
  });

  it("a requester whose seat became evaluator still reads, lists and cancels their own request", async () => {
    const { requester, request } = await seedRequestThenUnseat(() => []);
    await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(eq(orgMemberships.personId, requester.id));

    expect(
      (
        await getEvaluationRequest(t.db, context(), {
          requestId: request.id,
          viewerPersonId: requester.id,
        })
      )?.id,
    ).toBe(request.id);
    const scope = { direction: "sent" as const, personId: requester.id };
    const page = await listEvaluationRequestsPage(t.db, context(), { ...scope, limit: 10 });
    expect(page.entries.map((entry) => entry.id)).toEqual([request.id]);
    expect(await countEvaluationRequests(t.db, context(), scope)).toBe(1);
    const canceled = await cancelEvaluationRequest(t.db, context(), {
      requestId: request.id,
      actorPersonId: requester.id,
    });
    expect(canceled.status).toBe("canceled");
  });
});

describe("a person's id in upper case is the same person, at every seam", () => {
  it("files one request for a requester, an evaluator and a candidate named in upper case", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();

    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id.toUpperCase(),
        evaluatorPersonId: evaluator.id.toUpperCase(),
        personIds: [candidateA.id.toUpperCase()],
      },
    );

    expect(request.requesterPersonId).toBe(requester.id);
    expect(request.evaluatorPersonId).toBe(evaluator.id);
    expect(request.items.map((item) => item.personId)).toEqual([candidateA.id]);
    expect((await requestRows()).map((row) => row.id)).toEqual([request.id]);
  });

  it("a candidate named in both spellings is one item", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();

    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateA.id.toUpperCase()],
      },
    );

    expect(request.items.map((item) => item.personId)).toEqual([candidateA.id]);
  });

  it("the requester and the evaluator read, list, save and cancel under the upper-case spelling as under their own", async () => {
    const { requester, evaluator, candidateA, job } = await seedRequestFixture();
    const { request } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );

    for (const [direction, actor] of [
      ["sent", requester],
      ["received", evaluator],
    ] as const) {
      expect(
        (
          await getEvaluationRequest(t.db, context(), {
            requestId: request.id,
            viewerPersonId: actor.id.toUpperCase(),
          })
        )?.id,
      ).toBe(request.id);
      const scope = { direction, personId: actor.id.toUpperCase() };
      const page = await listEvaluationRequestsPage(t.db, context(), { ...scope, limit: 10 });
      expect(page.entries.map((entry) => entry.id)).toEqual([request.id]);
      expect(await countEvaluationRequests(t.db, context(), scope)).toBe(1);
    }

    const evaluation = {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id.toUpperCase(),
      grade: "A" as const,
      note: "",
    };
    expect(
      (await saveEvaluationRequestItem(t.db, context(), { ...evaluation, aspectAnswers: [] }))
        .status,
    ).toBe("completed");
    expect(
      (
        await saveEvaluationRequestItemAnswers(t.db, context(), {
          ...evaluation,
          aspectAnswers: [],
        })
      ).status,
    ).toBe("completed");

    // The evaluator's own refusal, not the stranger's: the seam knows who asked.
    await expectRefusal(
      cancelEvaluationRequest(t.db, context(), {
        requestId: request.id,
        actorPersonId: evaluator.id.toUpperCase(),
      }),
      "not_requester",
    );
    expect(
      (
        await cancelEvaluationRequest(t.db, context(), {
          requestId: request.id,
          actorPersonId: requester.id.toUpperCase(),
        })
      ).status,
    ).toBe("canceled");
  });
});
