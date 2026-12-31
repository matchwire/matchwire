import { randomUUID } from "node:crypto";
import {
  type CandidateProfile,
  type OrgMemberRole,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getConversationForPerson } from "./conversation-inbox";
import { getEmployerThread, staffInboxViewer } from "./employer-inbox";
import { proposeJobs } from "./interests";
import { saveJobPeople } from "./job-staff";
import { CANDIDATE_OR_ENGINE_VIEWER } from "./job-visibility";
import { closeThreadsForSharingEnd, findOpenThreadForPair, switchThreadTopic } from "./messaging";
import {
  openProposalRequestForPair,
  openProposalRequestsByThread,
  ProposalRequestRefusedError,
  publishProposalRequestNotifications,
  requestProposal,
} from "./proposal-requests";
import {
  jobs,
  notificationDeliveries,
  organizations,
  orgMemberships,
  interests,
  type Person,
  persons,
  proposalRequests,
} from "./schema";
import {
  createTestDb,
  first,
  queueBehindPairLock,
  reachMutualForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { saveThreadWorkstate } from "./thread-workstates";
import { withTransaction } from "./transaction";

// Matching-ready (a job the engine would never show cannot be proposed):
// the proposal that closes a request needs a proposable job.
const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  work: [{ name: "Acme", position: "Developer" }],
  desiredLocations: ["JP-13"],
  mobility: "open_to_move",
  openToWork: true,
};

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;
let jobId: string;
let threadId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as unknown as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(title: string, owners: string[]): Promise<string> {
  const id = first(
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
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), {
    jobId: id,
    actorPersonId: null,
    people: { owners, interviewers: [] },
  });
  return id;
}

/** A mutual pair whose chat the composer opened — the request's premise. */
async function seedPairChat(person: Person = candidate, onJobId: string = jobId): Promise<string> {
  await reachMutualForTest(t.db, {
    personId: person.id,
    jobId: onJobId,
    employerToken: employer.subjectToken,
  });
  const opened = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
  if (opened === undefined) throw new Error("the mutual did not open the pair's chat");
  return opened.id;
}

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Hana Candidate");
  employer = await seedMember("Taro Recruiter", "member");
  jobId = await seedJob("Founding Engineer", [employer.id]);
  threadId = await seedPairChat();
});

async function rows() {
  return await t.db
    .select()
    .from(proposalRequests)
    .orderBy(asc(proposalRequests.requestedAt), asc(proposalRequests.id));
}

async function deliveries() {
  return await t.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.kind, "proposal_requested"))
    .orderBy(asc(notificationDeliveries.occurredAt));
}

async function expectRefused(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProposalRequestRefusedError);
  expect((error as ProposalRequestRefusedError).reason).toBe(reason);
}

describe("requestProposal — the candidate's move", () => {
  it("requestProposal writes ONE row with the caller's instant and notifies the routing job's owner; the chat's messages are untouched", async () => {
    const requestedAt = new Date();
    const result = await requestProposal(t.db, {
      personId: candidate.id,
      threadId,
      occurredAt: requestedAt,
    });
    expect(result.requestedAt).toEqual(requestedAt);
    expect(result.organizationId).toBe(organizationId);
    expect(result.notificationsPublished).toBe(true);
    const written = await rows();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      id: result.requestId,
      organizationId,
      personId: candidate.id,
      threadId,
      requestedAt,
    });
    const sent = await deliveries();
    expect(sent.map((row) => row.recipientToken)).toEqual([employer.subjectToken]);
    expect(sent[0]).toMatchObject({
      addressedTo: "staff",
      subjectKind: "thread",
      subjectRef: threadId,
      dedupeKey: `proposal_request:${result.requestId}`,
      occurredAt: requestedAt,
    });
    // The seam's own reads agree with the row.
    await expect(
      openProposalRequestForPair(
        t.db,
        { organizationId, personId: candidate.id },
        CANDIDATE_OR_ENGINE_VIEWER,
      ),
    ).resolves.toEqual({ requestId: result.requestId, requestedAt });
  });

  it("the gate reads as the candidate: any proposal the company wrote to them answers the open request, an assignee-only job's included, and they may ask again", async () => {
    const first = await requestProposal(t.db, { personId: candidate.id, threadId });
    const assigned = await seedJob("Assigned", [employer.id]);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, assigned));
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [assigned],
      viewer: staffInboxViewer(employer.id),
      occurredAt: new Date(first.requestedAt.getTime() + 1000),
    });
    const again = await requestProposal(t.db, {
      personId: candidate.id,
      threadId,
      occurredAt: new Date(first.requestedAt.getTime() + 2000),
    });
    expect(again.requestId).not.toBe(first.requestId);
    expect(await rows()).toHaveLength(2);
  });

  it("the gate and the person's own room read no periods: a request and its answer count whatever topic the chat was on when they were written", async () => {
    const assigned = await seedJob("Assigned", [employer.id]);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, assigned));
    const visible = await seedJob("Visible", [employer.id]);
    const ownRoom = async () =>
      await getConversationForPerson(t.db, { personId: candidate.id, threadId });

    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: assigned } });
    const asked = await requestProposal(t.db, { personId: candidate.id, threadId });
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: jobId } });
    expect((await ownRoom())?.proposalRequest?.requestId).toBe(asked.requestId);
    await expectRefused(
      requestProposal(t.db, { personId: candidate.id, threadId }),
      "already_requested",
    );

    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: assigned } });
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [visible],
      viewer: staffInboxViewer(employer.id),
      occurredAt: new Date(asked.requestedAt.getTime() + 1000),
    });
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: jobId } });
    expect((await ownRoom())?.proposalRequest).toBeNull();
    const again = await requestProposal(t.db, {
      personId: candidate.id,
      threadId,
      occurredAt: new Date(asked.requestedAt.getTime() + 2000),
    });
    expect((await ownRoom())?.proposalRequest?.requestId).toBe(again.requestId);
    expect((await ownRoom())?.proposalRequests).toHaveLength(2);
  });

  it("somebody else's chat, a closed chat, an unknown id and a malformed id are ONE refusal (no_open_thread) with zero writes", async () => {
    const other = await seedPerson("Jiro Candidate");
    await expectRefused(requestProposal(t.db, { personId: other.id, threadId }), "no_open_thread");
    // The employer-side participant is not the candidate either.
    await expectRefused(
      requestProposal(t.db, { personId: employer.id, threadId }),
      "no_open_thread",
    );
    await expectRefused(
      requestProposal(t.db, { personId: candidate.id, threadId: randomUUID() }),
      "no_open_thread",
    );
    await expectRefused(
      requestProposal(t.db, { personId: candidate.id, threadId: "not-a-uuid" }),
      "no_open_thread",
    );
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: candidate.id,
        organizationId,
        closedAt: new Date(),
      }),
    );
    await expectRefused(
      requestProposal(t.db, { personId: candidate.id, threadId }),
      "no_open_thread",
    );
    expect(await rows()).toHaveLength(0);
    expect(await deliveries()).toHaveLength(0);
  });

  it("two concurrent requests of one pair serialize on the pair lock: ONE row, the other already_requested", async () => {
    const outcomes = await Promise.allSettled([
      requestProposal(t.db, { personId: candidate.id, threadId }),
      requestProposal(t.db, { personId: candidate.id, threadId }),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const refusal: unknown = rejected[0]?.reason;
    expect(refusal).toBeInstanceOf(ProposalRequestRefusedError);
    expect((refusal as ProposalRequestRefusedError).reason).toBe("already_requested");
    expect(await rows()).toHaveLength(1);
  });

  it("a proposal queued on the pair lock behind a request answers it: its instant is not before the request's, and the request is open for neither side", async () => {
    // Neither writer is handed an instant — the product's callers pass none.
    const other = await seedJob("Another Role", [employer.id]);
    const [requested, proposed] = await queueBehindPairLock(
      t.db,
      { organizationId, personToken: candidate.subjectToken },
      [
        () => requestProposal(t.db, { personId: candidate.id, threadId }),
        () =>
          proposeJobs(t.db, context(), {
            actorToken: employer.subjectToken,
            personToken: candidate.subjectToken,
            jobIds: [other],
            viewer: staffInboxViewer(employer.id),
          }),
      ] as const,
    );
    expect([requested.status, proposed.status]).toEqual(["fulfilled", "fulfilled"]);
    const request = first(await rows());
    const offered = first(
      await t.db
        .select()
        .from(interests)
        .where(and(eq(interests.jobId, other), eq(interests.kind, "offered"))),
    );
    const staffOpen = await openProposalRequestsByThread(
      t.db,
      organizationId,
      [threadId],
      staffInboxViewer(employer.id),
    );
    // One comparison, so a red run shows all three readings at once.
    expect({
      proposalNotBeforeRequest: offered.occurredAt.getTime() >= request.requestedAt.getTime(),
      openForCandidate: await openProposalRequestForPair(
        t.db,
        { organizationId, personId: candidate.id },
        CANDIDATE_OR_ENGINE_VIEWER,
      ),
      openForStaff: staffOpen.has(threadId),
    }).toEqual({ proposalNotBeforeRequest: true, openForCandidate: null, openForStaff: false });
  });
});

describe("proposal_requested addressees — the reply arm's forward set", () => {
  it("re-issuing the publish for the same request dedupes (one delivery per recipient)", async () => {
    const result = await requestProposal(t.db, { personId: candidate.id, threadId });
    await publishProposalRequestNotifications(t.db, result.requestId);
    expect(await deliveries()).toHaveLength(1);
    await expect(publishProposalRequestNotifications(t.db, randomUUID())).rejects.toThrow(
      RangeError,
    );
  });
});

describe("proposal_requested reaches the addressees whose page of the chat lists the request as a line (ADR-0149, ADR-0231)", () => {
  let colleague: Person;
  let admin: Person;
  let assigned: string;
  let visible: string;
  let clock: Date;

  /** The next instant of the callers' clock, read off the database's; strictly later than every one before it. */
  const tick = async () => {
    for (;;) {
      const result = await t.db.execute(sql`SELECT now() AS "now"`);
      const [row] = result.rows as unknown as { now: string | Date }[];
      const now = new Date(row?.now ?? Number.NaN);
      if (now > clock) {
        clock = now;
        return clock;
      }
    }
  };
  const request = async () =>
    (await requestProposal(t.db, { personId: candidate.id, threadId, occurredAt: await tick() }))
      .requestId;
  async function propose(jobIds: string[], terms = false, actor: Person = employer) {
    await proposeJobs(t.db, context(), {
      actorToken: actor.subjectToken,
      personToken: candidate.subjectToken,
      jobIds,
      terms,
      viewer: staffInboxViewer(actor.id),
      occurredAt: await tick(),
    });
  }
  const turnTo = async (ref: string) => {
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref } });
  };
  const rungFor = async (requestId: string) =>
    (
      await t.db
        .select({ recipientToken: notificationDeliveries.recipientToken })
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.kind, "proposal_requested"),
            eq(notificationDeliveries.dedupeKey, `proposal_request:${requestId}`),
          ),
        )
    )
      .map((row) => row.recipientToken)
      .sort();
  /** Of `members`, the ones whose own detail of the chat lists the request as a line. */
  const holdersOf = async (requestId: string, members: Person[]) => {
    const holders: string[] = [];
    for (const member of members) {
      const room = await getEmployerThread(t.db, context(), staffInboxViewer(member.id), threadId);
      if (room?.proposalRequests.some((line) => line.requestId === requestId)) {
        holders.push(member.subjectToken);
      }
    }
    return holders.sort();
  };
  const tokens = (...members: Person[]) => members.map((member) => member.subjectToken).sort();

  beforeEach(async () => {
    colleague = await seedMember("Jiro Recruiter", "member");
    admin = await seedMember("Saburo Admin", "admin");
    // The chat's routing job is owned by two; one of them alone holds the other job.
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id, colleague.id], interviewers: [] },
    });
    assigned = await seedJob("Assigned", [employer.id]);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, assigned));
    visible = await seedJob("Visible", [employer.id]);
    clock = new Date(0);
  });

  it("each request rings the addressees it is a line for: every addressee for the first, and after a proposal the ones whose page lists that proposal", async () => {
    const owners = [employer, colleague];
    const one = await request();
    expect(await rungFor(one)).toEqual(tokens(employer, colleague));
    expect(await rungFor(one)).toEqual(await holdersOf(one, owners));

    await propose([assigned]);
    const two = await request();
    expect(await rungFor(two)).toEqual(tokens(employer));
    expect(await rungFor(two)).toEqual(await holdersOf(two, owners));

    await propose([visible]);
    const three = await request();
    expect(await rungFor(three)).toEqual(tokens(employer, colleague));
    expect(await rungFor(three)).toEqual(await holdersOf(three, owners));
  });

  it("a proposal written in a period an addressee does not read is no row of their page — of a job or of terms — and the request after it rings the reader of that period alone", async () => {
    const owners = [employer, colleague];
    await request();
    await turnTo(assigned);
    await propose([visible]);
    await turnTo(jobId);
    const two = await request();
    expect(await rungFor(two)).toEqual(tokens(employer));
    expect(await rungFor(two)).toEqual(await holdersOf(two, owners));

    await turnTo(assigned);
    await propose([], true);
    await turnTo(jobId);
    const three = await request();
    expect(await rungFor(three)).toEqual(tokens(employer));
    expect(await rungFor(three)).toEqual(await holdersOf(three, owners));
  });

  describe("the chat's assignee is an admin", () => {
    beforeEach(async () => {
      await saveThreadWorkstate(
        t.db,
        context(),
        { threadId, patch: { assigneePersonId: admin.id } },
        staffInboxViewer(null),
      );
    });

    it("while the job's assignee remains, the admin's page does not list its proposal and the request after it rings nobody", async () => {
      const one = await request();
      expect(await rungFor(one)).toEqual(tokens(admin));
      await propose([assigned]);
      const two = await request();
      expect(await rungFor(two)).toEqual([]);
      expect(await holdersOf(two, [admin])).toEqual([]);
      expect(await rows()).toHaveLength(2);
    });

    it("once no assignee of the job remains, the admin's page lists its proposal and every request rings the admin", async () => {
      const one = await request();
      expect(await rungFor(one)).toEqual(tokens(admin));
      await propose([assigned]);
      await t.db
        .delete(orgMemberships)
        .where(
          and(
            eq(orgMemberships.organizationId, organizationId),
            eq(orgMemberships.personId, employer.id),
          ),
        );
      const two = await request();
      expect(await rungFor(two)).toEqual(tokens(admin));
      expect(await rungFor(two)).toEqual(await holdersOf(two, [admin]));
    });
  });

  it("re-issuing the publish of a request adds no delivery after a later proposal every page lists", async () => {
    const one = await request();
    await propose([assigned]);
    const two = await request();
    await propose([visible]);
    const before = await deliveries();
    expect(before).toHaveLength(3);

    await publishProposalRequestNotifications(t.db, two);
    await publishProposalRequestNotifications(t.db, one);
    expect(await rungFor(two)).toEqual(tokens(employer));
    expect(await rungFor(one)).toEqual(tokens(employer, colleague));
    expect((await deliveries()).map((row) => row.id)).toEqual(before.map((row) => row.id));
  });
});
