import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getConversationForPerson } from "./conversation-inbox";
import { deletePerson } from "./delete-person";
import { getEmployerThread, listEmployerThreadsPage, staffInboxViewer } from "./employer-inbox";
import { proposeJobs } from "./interests";
import { saveJobPeople } from "./job-staff";
import { CANDIDATE_OR_ENGINE_VIEWER } from "./job-visibility";
import {
  closeThreadsForSharingEnd,
  findOpenThreadForPair,
  openThread,
  switchThreadTopic,
} from "./messaging";
import { listProposalRequests, openProposalRequestForPair } from "./proposal-requests";
import {
  agreements,
  jobs,
  organizations,
  orgMemberships,
  type Person,
  persons,
  proposalRequests,
} from "./schema";
import {
  createTestDb,
  first,
  reachMutualForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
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
const viewer = () => staffInboxViewer(null);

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

/** The record as `requestProposal` lands it, seeded directly here. */
async function seedRequest(requestedAt: Date, inThread: string = threadId) {
  return first(
    await t.db
      .insert(proposalRequests)
      .values({ organizationId, personId: candidate.id, threadId: inThread, requestedAt })
      .returning({ requestId: proposalRequests.id, requestedAt: proposalRequests.requestedAt }),
  );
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

const pair = () => ({ organizationId, personId: candidate.id });
const later = (base: Date, ms: number) => new Date(base.getTime() + ms);

describe("proposal_requests — the record and its predicate", () => {
  it("a request in the pair's open chat reads as open; a chat with none reads null / []", async () => {
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toBeNull();
    await expect(
      listProposalRequests(t.db, { ...pair(), threadId }, CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual([]);
    const request = await seedRequest(new Date());
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual(request);
    await expect(
      listProposalRequests(t.db, { ...pair(), threadId }, CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual([request]);
  });

  it("the company's next JOB proposal closes the request without writing to it: open reads null, a later request is open again, history keeps both", async () => {
    const requestedAt = new Date();
    const firstRequest = await seedRequest(requestedAt);
    const another = await seedJob("Staff Engineer", [employer.id]);
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [another],
      occurredAt: later(requestedAt, 1000),
    });
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toBeNull();
    // Nothing touched the request row.
    expect(await rows()).toEqual([
      expect.objectContaining({ id: firstRequest.requestId, requestedAt }),
    ]);

    const second = await seedRequest(later(requestedAt, 2000));
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual(second);
    expect(
      (await listProposalRequests(t.db, { ...pair(), threadId }, CANDIDATE_OR_ENGINE_VIEWER)).map(
        (row) => row.requestId,
      ),
    ).toEqual([firstRequest.requestId, second.requestId]);
  });

  it("the company's next TERMS proposal closes the request the same way (agreements.recorded_at against requested_at)", async () => {
    const requestedAt = new Date();
    await seedRequest(requestedAt);
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: later(requestedAt, 1000),
    });
    expect(proposed.terms).not.toBeNull();
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toBeNull();
    const second = await seedRequest(later(requestedAt, 2000));
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual(second);
    expect(await rows()).toHaveLength(2);
  });

  it("a proposal made BEFORE the request does not close it", async () => {
    const proposedAt = new Date();
    const another = await seedJob("Staff Engineer", [employer.id]);
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [another],
      occurredAt: proposedAt,
    });
    const request = await seedRequest(later(proposedAt, 1000));
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual(request);
  });

  it("closing the chat closes the request (open reads null) while the row stays", async () => {
    const request = await seedRequest(new Date());
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: candidate.id,
        organizationId,
        closedAt: new Date(),
      }),
    );
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toBeNull();
    expect((await rows()).map((row) => row.id)).toEqual([request.requestId]);
  });

  it("another pair's request never reads as this pair's", async () => {
    const other = await seedPerson("Jiro Candidate");
    const otherThread = await seedPairChat(other);
    await t.db.insert(proposalRequests).values({
      organizationId,
      personId: other.id,
      threadId: otherThread,
      requestedAt: new Date(),
    });
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toBeNull();
    await expect(
      listProposalRequests(t.db, { ...pair(), threadId }, CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual([]);
  });

  it("a request in the pair's LATER chat never lights the earlier, closed chat: the rooms and the inbox read per chat, the writer's gate per pair", async () => {
    // The sharing-end clock closed the first chat; the pair re-formed and a
    // second chat opened, and the candidate asked there.
    await withTransaction(t.db, (tx) =>
      closeThreadsForSharingEnd(tx, {
        personId: candidate.id,
        organizationId,
        closedAt: new Date(),
      }),
    );
    const reopened = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    const request = await seedRequest(new Date(), reopened.id);
    // Per pair: open (the writer's already_requested reads this).
    await expect(
      openProposalRequestForPair(t.db, pair(), CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toEqual(request);
    // Per chat: the later chat carries it, the closed one does not.
    await expect(
      openProposalRequestForPair(
        t.db,
        { ...pair(), threadId: reopened.id },
        CANDIDATE_OR_ENGINE_VIEWER,
      ),
    ).resolves.toEqual(request);
    await expect(
      openProposalRequestForPair(t.db, { ...pair(), threadId }, CANDIDATE_OR_ENGINE_VIEWER),
    ).resolves.toBeNull();
    const page = await listEmployerThreadsPage(t.db, context(), { limit: 10, viewer: viewer() });
    expect(
      page.entries.map((entry) => [entry.threadId, entry.proposalRequestedAt !== null]).sort(),
    ).toEqual(
      [
        [reopened.id, true],
        [threadId, false],
      ].sort(),
    );
    expect(
      (await getEmployerThread(t.db, context(), viewer(), threadId))?.proposalRequest,
    ).toBeNull();
    expect(
      (await getEmployerThread(t.db, context(), viewer(), reopened.id))?.proposalRequest,
    ).toEqual(request);
  });

  it("the row dies with the candidate (person_id CASCADE — no trigger stands in the way)", async () => {
    await seedRequest(new Date());
    expect(await rows()).toHaveLength(1);
    await deletePerson(t.db, candidate.id);
    expect(await rows()).toHaveLength(0);
  });
});

describe("the two inboxes read the record's predicate", () => {
  it("candidate room: proposalRequest is the open request and proposalRequests keeps every request of this chat", async () => {
    const request = await seedRequest(new Date());
    const room = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(room?.proposalRequest).toEqual(request);
    expect(room?.proposalRequests).toEqual([request]);
  });

  it("employer inbox row and room: proposalRequestedAt / proposalRequest while open, null after the company proposes a job its reader can see — the candidate's room closes with it", async () => {
    const requestedAt = new Date();
    const request = await seedRequest(requestedAt);
    const page = await listEmployerThreadsPage(t.db, context(), { limit: 10, viewer: viewer() });
    expect(page.entries.map((entry) => [entry.threadId, entry.proposalRequestedAt])).toEqual([
      [threadId, requestedAt],
    ]);
    const room = await getEmployerThread(t.db, context(), viewer(), threadId);
    expect(room?.proposalRequestedAt).toEqual(requestedAt);
    expect(room?.proposalRequest).toEqual(request);
    expect(room?.proposalRequests).toEqual([request]);

    const another = await seedJob("Staff Engineer", [employer.id]);
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [another],
      occurredAt: later(requestedAt, 1000),
    });
    const afterPage = await listEmployerThreadsPage(t.db, context(), {
      limit: 10,
      viewer: viewer(),
    });
    expect(afterPage.entries[0]?.proposalRequestedAt).toBeNull();
    const afterRoom = await getEmployerThread(t.db, context(), viewer(), threadId);
    expect(afterRoom?.proposalRequest).toBeNull();
    expect(afterRoom?.proposalRequests).toEqual([request]);
    const candidateRoom = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(candidateRoom?.proposalRequest).toBeNull();
    expect(candidateRoom?.proposalRequests).toHaveLength(1);
  });

  it("a chat with no request reads null / [] on both sides", async () => {
    const room = await getEmployerThread(t.db, context(), viewer(), threadId);
    expect(room?.proposalRequestedAt).toBeNull();
    expect(room?.proposalRequest).toBeNull();
    expect(room?.proposalRequests).toEqual([]);
    const candidateRoom = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(candidateRoom?.proposalRequest).toBeNull();
    expect(candidateRoom?.proposalRequests).toEqual([]);
  });
});

describe("a staff reader's open request is answered by the proposals that exist for that reader (ADR-0149, ADR-0231)", () => {
  let outsider: Person;
  let admin: Person;
  let assigned: string;
  let requestedAt: Date;

  const assignee = () => staffInboxViewer(employer.id);
  const nobody = () => staffInboxViewer(null);
  /** The staff readers the assignee-only job does not exist for. */
  const unseeing = () => [staffInboxViewer(outsider.id), staffInboxViewer(admin.id), nobody()];

  /** The mark as one staff reader's two reads carry it: the inbox row's instant and the room's. */
  async function markOf(reader: ReturnType<typeof staffInboxViewer>) {
    const page = await listEmployerThreadsPage(t.db, context(), { limit: 10, viewer: reader });
    const room = await getEmployerThread(t.db, context(), reader, threadId);
    return {
      row: page.entries.find((entry) => entry.threadId === threadId)?.proposalRequestedAt ?? null,
      room: room?.proposalRequest?.requestedAt ?? null,
    };
  }
  const closed = { row: null, room: null };

  async function propose(jobIds: string[], ms: number, terms = false) {
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds,
      terms,
      viewer: assignee(),
      occurredAt: later(requestedAt, ms),
    });
  }

  beforeEach(async () => {
    outsider = await seedMember("Jiro Recruiter", "member");
    admin = await seedMember("Saburo Admin", "admin");
    assigned = await seedJob("Assigned", [employer.id]);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, assigned));
    requestedAt = new Date();
    await seedRequest(requestedAt);
  });

  it("a proposal of terms names no job and closes the mark for the whole staff", async () => {
    await propose([assigned], 1000);
    await propose([], 2000, true);
    expect(await Promise.all([...unseeing(), assignee()].map(markOf))).toEqual([
      closed,
      closed,
      closed,
      closed,
    ]);
  });

  it("one proposal of an assignee-only job and a job the whole staff reads closes the mark for the whole staff", async () => {
    const visible = await seedJob("Visible", [employer.id]);
    await propose([assigned, visible], 1000);
    expect(await Promise.all([...unseeing(), assignee()].map(markOf))).toEqual([
      closed,
      closed,
      closed,
      closed,
    ]);
  });

  it("a proposal whose job is gone still counts and closes the mark for the whole staff", async () => {
    await propose([assigned], 1000);
    await t.db.delete(jobs).where(eq(jobs.id, assigned));
    // The chat is still every reader's row: a closed mark is read off it, not off its absence.
    for (const reader of unseeing()) {
      const page = await listEmployerThreadsPage(t.db, context(), { limit: 10, viewer: reader });
      expect(page.entries.map((entry) => entry.threadId)).toContain(threadId);
    }
    expect(await Promise.all(unseeing().map(markOf))).toEqual([closed, closed, closed]);
  });

  it("in the person's own room any proposal the company wrote to them answers the request", async () => {
    await propose([assigned], 1000);
    const own = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(own?.proposalRequest).toBeNull();
  });
});

describe("a staff reader's mark is folded from the request lines and the proposal rows of that reader's page of the chat (ADR-0149, ADR-0231)", () => {
  let outsider: Person;
  let admin: Person;
  let assigned: string;
  let visible: string;
  let clock: Date;

  type Reader = ReturnType<typeof staffInboxViewer>;
  const assignee = (): Reader => staffInboxViewer(employer.id);
  /** The staff readers the assignee-only job, and so its periods of the chat, do not exist for. */
  const unseeing = (): Reader[] => [
    staffInboxViewer(outsider.id),
    staffInboxViewer(admin.id),
    staffInboxViewer(null),
  ];
  const everyone = (): Reader[] => [...unseeing(), assignee()];

  /**
   * The next instant of the callers' clock, read off the database's, so the
   * instants the callers pass and the rows' own stay in one order. Strictly
   * later than every instant before it.
   */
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
  const turnTo = async (ref: string) => {
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref } });
  };
  async function propose(jobIds: string[], terms = false) {
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds,
      terms,
      viewer: assignee(),
      occurredAt: await tick(),
    });
  }

  /** One reader's page of the chat: the two marks, and the rows the room lists. */
  async function pageOf(reader: Reader) {
    const page = await listEmployerThreadsPage(t.db, context(), { limit: 10, viewer: reader });
    const room = await getEmployerThread(t.db, context(), reader, threadId);
    return {
      row: page.entries.find((entry) => entry.threadId === threadId)?.proposalRequestedAt ?? null,
      room: room?.proposalRequest?.requestedAt ?? null,
      requests: (room?.proposalRequests ?? []).map((line) => line.requestedAt),
      proposals: (room?.proposals ?? []).map((bundle) => bundle.occurredAt),
    };
  }
  const markOf = async (reader: Reader) => {
    const { row, room } = await pageOf(reader);
    return { row, room };
  };
  const open = (at: Date) => ({ row: at, room: at });
  const closed = { row: null, room: null };

  /**
   * The rule itself, for every reader at this moment: the room's mark is the
   * earliest request line with no proposal row at or after it, and the inbox
   * row carries the same instant.
   */
  async function expectMarksFoldedFromRows() {
    for (const reader of everyone()) {
      const page = await pageOf(reader);
      const folded =
        page.requests.find(
          (requestedAt) => !page.proposals.some((proposedAt) => proposedAt >= requestedAt),
        ) ?? null;
      expect({ reader: reader.personId, room: page.room, row: page.row }).toEqual({
        reader: reader.personId,
        room: folded,
        row: folded,
      });
    }
  }

  beforeEach(async () => {
    outsider = await seedMember("Jiro Recruiter", "member");
    admin = await seedMember("Saburo Admin", "admin");
    assigned = await seedJob("Assigned", [employer.id]);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, assigned));
    visible = await seedJob("Visible", [employer.id]);
    clock = new Date(0);
  });

  it("the instant a reader is shown is the instant of a request line on their page", async () => {
    await turnTo(assigned);
    const unread = await seedRequest(await tick());
    await turnTo(jobId);
    const read = await seedRequest(await tick());

    for (const reader of unseeing()) {
      const page = await pageOf(reader);
      expect(page.requests).toEqual([read.requestedAt]);
      expect({ row: page.row, room: page.room }).toEqual(open(read.requestedAt));
    }
    // Seeded past the writer: no proposal stands between the two, so the
    // reader of both periods lists the first and is shown its instant.
    const own = await pageOf(assignee());
    expect(own.requests).toEqual([unread.requestedAt]);
    expect({ row: own.row, room: own.room }).toEqual(open(unread.requestedAt));
    await expectMarksFoldedFromRows();
  });

  it("while the chat is on the job a reader does not see, that reader holds the record and no mark, whatever is written there", async () => {
    await seedRequest(await tick());
    await turnTo(assigned);
    expect(await Promise.all(unseeing().map(markOf))).toEqual([closed, closed, closed]);
    await seedRequest(await tick());
    await propose([assigned, visible]);
    expect(await Promise.all(unseeing().map(markOf))).toEqual([closed, closed, closed]);
    expect(await markOf(assignee())).toEqual(closed);
  });

  const linesOf = async (reader: Reader) => (await pageOf(reader)).requests;
  const linesOfEach = async (readers: Reader[]) => await Promise.all(readers.map(linesOf));

  it("a request is a line of a reader's page when it is the first there or a proposal row of that page stands between it and the request before it; the reader of every row lists every request", async () => {
    const one = (await seedRequest(await tick())).requestedAt;
    await propose([assigned]);
    const two = (await seedRequest(await tick())).requestedAt;
    expect(await linesOfEach(unseeing())).toEqual([[one], [one], [one]]);
    expect(await linesOf(assignee())).toEqual([one, two]);
    await expectMarksFoldedFromRows();

    await propose([visible]);
    const three = (await seedRequest(await tick())).requestedAt;
    expect(await linesOfEach(unseeing())).toEqual([
      [one, three],
      [one, three],
      [one, three],
    ]);
    expect(await linesOf(assignee())).toEqual([one, two, three]);
    await expectMarksFoldedFromRows();
  });

  it("a proposal of a job written in a period a reader does not read is no row of their page, so the request after it is no line of it; one written in a period they read makes the next request a line", async () => {
    const one = (await seedRequest(await tick())).requestedAt;
    await turnTo(assigned);
    await propose([visible]);
    await turnTo(jobId);
    const two = (await seedRequest(await tick())).requestedAt;
    expect(await linesOfEach(unseeing())).toEqual([[one], [one], [one]]);
    expect(await linesOf(assignee())).toEqual([one, two]);
    await expectMarksFoldedFromRows();

    const another = await seedJob("Another", [employer.id]);
    await propose([another]);
    const three = (await seedRequest(await tick())).requestedAt;
    expect(await linesOfEach(unseeing())).toEqual([
      [one, three],
      [one, three],
      [one, three],
    ]);
    expect(await linesOf(assignee())).toEqual([one, two, three]);
    await expectMarksFoldedFromRows();
  });

  it("a proposal of terms is read by its period for the lines too: written in a period a reader does not read, the request after it is no line of their page", async () => {
    const one = (await seedRequest(await tick())).requestedAt;
    await turnTo(assigned);
    await propose([], true);
    await turnTo(jobId);
    const two = (await seedRequest(await tick())).requestedAt;
    expect(await linesOfEach(unseeing())).toEqual([[one], [one], [one]]);
    expect(await linesOf(assignee())).toEqual([one, two]);
    await expectMarksFoldedFromRows();
  });

  it("a proposal of terms that is re-armed stands at its new instant on every page that lists it, and the request lines follow the row: no staff page lists two requests with no proposal row between them", async () => {
    const one = (await seedRequest(await tick())).requestedAt;
    await propose([], true);
    const two = (await seedRequest(await tick())).requestedAt;
    expect(await linesOfEach(everyone())).toEqual([
      [one, two],
      [one, two],
      [one, two],
      [one, two],
    ]);
    // The proposal's recorder is gone, and the next proposal of terms re-arms the row in place.
    await t.db.update(agreements).set({ recordedByPersonId: null });
    await propose([], true);
    for (const reader of everyone()) {
      const page = await pageOf(reader);
      expect(page.proposals).toHaveLength(1);
      expect(page.proposals[0]?.getTime()).toBeGreaterThan(two.getTime());
      expect(page.requests).toEqual([one]);
    }
    await expectMarksFoldedFromRows();
    const own = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(own?.proposalRequests.map((line) => line.requestedAt)).toEqual([one, two]);
  });

  it("once no assignee of the job remains, the admin's page lists the lines the assignee's did; a member's stays", async () => {
    const one = (await seedRequest(await tick())).requestedAt;
    await propose([assigned]);
    const two = (await seedRequest(await tick())).requestedAt;
    expect(await linesOf(staffInboxViewer(admin.id))).toEqual([one]);

    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, employer.id),
        ),
      );
    expect(await linesOf(staffInboxViewer(admin.id))).toEqual([one, two]);
    expect(await linesOf(staffInboxViewer(outsider.id))).toEqual([one]);
    expect(await linesOf(staffInboxViewer(null))).toEqual([one]);
  });

  it("the person's own room lists every request they made in the chat", async () => {
    const ownLines = async () =>
      (
        (await getConversationForPerson(t.db, { personId: candidate.id, threadId }))
          ?.proposalRequests ?? []
      ).map((line) => line.requestedAt);

    const one = (await seedRequest(await tick())).requestedAt;
    await propose([assigned]);
    const two = (await seedRequest(await tick())).requestedAt;
    expect(await ownLines()).toEqual([one, two]);

    await propose([visible]);
    const three = (await seedRequest(await tick())).requestedAt;
    expect(await ownLines()).toEqual([one, two, three]);
  });
});
