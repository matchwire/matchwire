import {
  anonymousHandleOf,
  type DisclosureContext,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  type ThreadWorkStatus,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { InvalidCursorError } from "./candidate-profile";
import {
  countOpenDecisionsFor,
  countOpenDecisionsForJob,
  getEmployerDecisionDetail,
  listEmployerDecisionsForJob,
  listEmployerDecisionsPage,
} from "./decision-queue";
import { endSelection, listMutualJobSelections } from "./candidacies";
import { InterestPairNotMutualError, proposeConversationInterviewSlot } from "./interview-slots";
import { listJobLedgerRows } from "./job-board";
import { progressStatesFor } from "./work-states";
import { deletePerson } from "./delete-person";
import {
  countEmployerThreadsByStatus,
  type EmployerThreadEntry,
  getEmployerThread,
  isEmployerThreadMine,
  listEmployerThreadsPage,
  readEmployerThreadRecord,
  staffInboxViewer,
} from "./employer-inbox";
import { setJobAssigneeOnly } from "./job-posting";
import { answerProposal, passMatchCard, proposeJobs, recordInterest } from "./interests";
import { saveJobPeople } from "./job-staff";
import {
  findOpenThreadForPair,
  MessagingRefusedError,
  openThread,
  postMessage,
  switchThreadTopic,
} from "./messaging";
import { getConversationForPerson, listConversationsForPerson } from "./conversation-inbox";
import { requestProposal } from "./proposal-requests";
import { topicJobId } from "./thread-topics";
import {
  agreements,
  candidacies,
  impressions,
  interests,
  interviewSlots,
  jobs,
  matchOutcomes,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  requisitions,
  threadParticipants,
  threads,
  threadTopics,
  threadWorkstates,
} from "./schema";
import { ThreadWorkstateRefusedError, saveThreadWorkstate } from "./thread-workstates";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  reachMutualForTest,
  recordingDb,
  seedEngineExposure,
  type TestDatabase,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * Real-database coverage of the organization-wide employer inbox: the ADR-0100
 * keyset-paged read, its bounded status aggregate, and
 * `saveThreadWorkstate`, the single writer of `thread_workstates`.
 */

/**
 * The ADR-0149 write viewer these fixtures pass. Every job under test here is
 * ordinary (`assignee_only` false), so the axis is inert and an unbound
 * subject writes exactly as a bound one does — stating none says the case is
 * not about visibility, and leaves the gate's own pins to name a real
 * subject. A fixture job that ever becomes confidential refuses here, which
 * is the gate working.
 */
const fixtureWriter = () => staffInboxViewer(null);

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move" as const,
  openToWork: true,
};

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let candidate: Person;
let employer: Person;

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
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  candidate = await seedPerson("Inbox Candidate");
  employer = await seedPerson("Inbox Employer");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it, and an
  // admin routes nothing, so the owner-addressed assertions below stay as they are.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
});

async function seedPerson(name: string): Promise<Person> {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

/**
 * A person the fixture means as STAFF — roster row included, because `saveThreadWorkstate` asks
 * `org_memberships` whether an assignee belongs to the organization at all.
 */
async function seedStaff(name: string, role: "member" | "admin" = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: person.id, role })
    .onConflictDoNothing();
  return person;
}

async function seedJob(
  overrides: { organizationId?: string; publishedAt?: Date | null; title?: string } = {},
): Promise<string> {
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
        publishedAt: overrides.publishedAt === undefined ? new Date() : overrides.publishedAt,
      })
      .returning(),
  ).id;
}

/** Open a job-subject thread (candidate + employer) and post the employer's pitch. */
async function seedThread(
  input: {
    jobId?: string;
    candidateId?: string;
    employerId?: string;
    organizationId?: string;
    subjectless?: boolean;
    pitch?: string | null;
  } = {},
): Promise<{ threadId: string; jobId: string | null }> {
  const owner = input.organizationId ?? organizationId;
  const jobId = input.subjectless
    ? null
    : (input.jobId ?? (await seedJob({ organizationId: owner })));
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: owner,
    ...(jobId !== null && { subject: { kind: "job" as const, ref: jobId } }),
    participants: [
      { personId: input.candidateId ?? candidate.id, role: "candidate" },
      { personId: input.employerId ?? employer.id, role: "employer" },
    ],
  });
  if (input.pitch !== null) {
    // The pitching staff member holds the company's voice in the thread's own
    // organization as an admin — a foreign-organization seed seats a
    // person who is otherwise nobody there.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: owner, personId: input.employerId ?? employer.id, role: "admin" })
      .onConflictDoNothing();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: input.employerId ?? employer.id,
        body: input.pitch ?? "I saw your profile and wanted to get in touch.",
      },
      "employer",
    );
  }
  return { threadId: thread.id, jobId };
}

/** Keep ordered write timestamps distinct. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** One full page (the web tier's shape); most non-paging tests read through this. */
const listEntries = async (ctx = context()): Promise<EmployerThreadEntry[]> =>
  (await listEmployerThreadsPage(t.db, ctx, { viewer: staffInboxViewer(employer.id), limit: 100 }))
    .entries;

/**
 * Exhaust the cursor chain at a given page size — the pagination oracle: a
 * complete walk at ANY limit must reproduce the single-page sequence exactly
 * (no duplicates, no gaps), whatever µs-level ties the seed produced.
 */
async function walkPages(
  input: { limit: number; status?: ThreadWorkStatus; minePersonId?: string },
  ctx = context(),
): Promise<{ entries: EmployerThreadEntry[]; pages: number }> {
  const entries: EmployerThreadEntry[] = [];
  let cursor: string | undefined;
  let pageCount = 0;
  for (;;) {
    const page = await listEmployerThreadsPage(t.db, ctx, {
      viewer: staffInboxViewer(employer.id),
      ...input,
      ...(cursor !== undefined && { cursor }),
    });
    expect(page.entries.length).toBeLessThanOrEqual(input.limit);
    entries.push(...page.entries);
    pageCount += 1;
    if (page.nextCursor === null) return { entries, pages: pageCount };
    expect(page.entries.length).toBe(input.limit);
    cursor = page.nextCursor;
    if (pageCount > 50) throw new Error("cursor walk did not terminate");
  }
}

const encodeCursorPayload = (payload: unknown): string =>
  Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");

describe("listEmployerThreadsPage", () => {
  it("returns exactly the organization's threads — cross-organization absent, no-thread organization → []", async () => {
    const jobThread = await seedThread();
    const subjectless = await seedThread({ subjectless: true });
    // Another organization's thread is absent under this context (and vice versa).
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    const crossOrg = await seedThread({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });

    const entries = await listEntries();
    expect(entries.map((entry) => entry.threadId).sort()).toEqual(
      [jobThread.threadId, subjectless.threadId].sort(),
    );
    const otherEntries = await listEntries({ organizationId: otherOrganizationId });
    expect(otherEntries.map((entry) => entry.threadId)).toEqual([crossOrg.threadId]);

    const emptyOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization C" }).returning(),
    ).id;
    expect(
      await listEmployerThreadsPage(
        t.db,
        { organizationId: emptyOrganizationId },
        { viewer: staffInboxViewer(employer.id), limit: 50 },
      ),
    ).toEqual({ entries: [], nextCursor: null });
  });

  it("returns job, participant, message, receipt, and zero-filled workstate fields", async () => {
    const { threadId, jobId } = await seedThread({ pitch: "Would you like to join us?" });

    const [entry] = await listEntries();
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error("unreachable");
    const [thread] = await t.db.select().from(threads).where(eq(threads.id, threadId));
    expect(entry.threadId).toBe(threadId);
    expect(entry.jobId).toBe(jobId);
    expect(entry.jobTitle).toBe("Founding Engineer");
    expect(entry.jobPublished).toBe(true);
    expect(entry.candidatePersonId).toBe(candidate.id);
    // No grant on this pair -> the inbox names the handle (ADR-0200).
    expect(entry.candidateName).toBe(anonymousHandleOf(candidate.id));
    expect(entry.employerParticipantPersonId).toBe(employer.id);
    // The read-only note names this person (D-216 (b)): the same join's name column.
    expect(entry.employerParticipantName).toBe("Inbox Employer");
    expect(entry.messageCount).toBe(1);
    expect(entry.latestMessageAt).not.toBeNull();
    expect(entry.snippet).toBe("Would you like to join us?");
    expect(entry.receivedAt).toEqual(thread?.createdAt);
    // No workstate row exists, yet the entry reads as unanswered.
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
    expect(entry.workstate).toEqual({ status: "open", assigneePersonId: null, assigneeName: null });
  });

  it("unpublished → jobPublished false; deleted job row → jobTitle null; subjectless → jobId null", async () => {
    const unpublishedJob = await seedJob({ publishedAt: null });
    const unpublishedThread = await seedThread({ jobId: unpublishedJob });
    await tick();
    const subjectless = await seedThread({
      subjectless: true,
      pitch: "Conversation without a subject.",
    });

    let entries = await listEntries();
    const unpublished = entries.find((entry) => entry.threadId === unpublishedThread.threadId);
    expect(unpublished?.jobPublished).toBe(false);
    expect(unpublished?.jobTitle).toBe("Founding Engineer");
    const noSubject = entries.find((entry) => entry.threadId === subjectless.threadId);
    expect(noSubject?.jobId).toBeNull();
    expect(noSubject?.jobTitle).toBeNull();
    expect(noSubject?.jobPublished).toBe(false);
    expect(noSubject?.snippet).toBe("Conversation without a subject.");

    // Capture-outlives-job: the deleted job row nulls the title, the thread stays.
    await t.db.delete(jobs).where(eq(jobs.id, unpublishedJob));
    entries = await listEntries();
    const gone = entries.find((entry) => entry.threadId === unpublishedThread.threadId);
    expect(gone?.jobId).toBe(unpublishedJob);
    expect(gone?.jobTitle).toBeNull();
    expect(gone?.jobPublished).toBe(false);
  });

  it("one chat per candidate retains previous jobs in history when the topic changes and leaves subjectless chats without a topic", async () => {
    const first = await seedThread();
    const second = await seedJob();
    await switchThreadTopic(t.db, {
      threadId: first.threadId,
      topic: { kind: "job", ref: second },
    });
    const bare = await seedThread({
      subjectless: true,
      candidateId: (await seedPerson("Different Person")).id,
    });

    const entries = await listEntries();
    const byThread = new Map(entries.map((entry) => [entry.threadId, entry]));
    expect(byThread.get(first.threadId)).toMatchObject({
      jobId: second,
      topic: { kind: "job", jobId: second, jobPublished: true },
      earlierTopics: [{ kind: "job", jobId: first.jobId }],
    });
    expect(byThread.get(bare.threadId)).toMatchObject({
      jobId: null,
      topic: null,
      earlierTopics: [],
    });
  });

  it("orders by latest activity descending and moves a replied-to thread up", async () => {
    const thread1 = await seedThread();
    await tick();
    const thread2 = await seedThread();
    let entries = await listEntries();
    expect(entries.map((entry) => entry.threadId)).toEqual([thread2.threadId, thread1.threadId]);

    await tick();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread1.threadId,
        senderPersonId: candidate.id,
        body: "Can I work remotely?",
      },
      "candidate",
    );
    entries = await listEntries();
    expect(entries.map((entry) => entry.threadId)).toEqual([thread1.threadId, thread2.threadId]);
    expect(entries[0]?.messageCount).toBe(2);
    expect(entries[0]?.snippet).toBe("Can I work remotely?");
  });

  it("snippet boundary: exactly 80 code points stays whole; 81 truncates to 80 + an ellipsis, a surrogate pair counting as one", async () => {
    const exact = await seedThread({ pitch: "€".repeat(80) });
    await tick();
    const over = await seedThread({ pitch: "₹".repeat(81) });
    await tick();
    const emoji = await seedThread({ pitch: "😀".repeat(81) });
    const entries = await listEntries();
    const snippetOf = (threadId: string) =>
      entries.find((entry) => entry.threadId === threadId)?.snippet;
    expect(snippetOf(over.threadId)).toBe(`${"₹".repeat(80)}…`);
    expect(snippetOf(exact.threadId)).toBe("€".repeat(80));
    expect(snippetOf(emoji.threadId)).toBe(`${"😀".repeat(80)}…`);
  });
});

describe("keyset pagination", () => {
  /**
   * Mixed-shape corpus: messaged threads (distinct activity), a zero-message
   * thread (receivedAt fallback), a same-created_at pair with no messages
   * (total-order tie → threadId DESC breaks it), and a µs-apart pair (below
   * JS Date precision — the cursor's pg-text round-trip must not truncate).
   */
  async function seedCorpus(): Promise<void> {
    await seedThread({ pitch: "First conversation." });
    await tick();
    await seedThread({ pitch: null }); // zero-message → receivedAt fallback
    await tick();
    await seedThread({ pitch: "Second conversation." });
    await tick();
    const tiedAt = new Date(Date.now() - 60_000);
    await t.db.insert(threads).values([
      { organizationId: organizationId, createdAt: tiedAt },
      { organizationId: organizationId, createdAt: tiedAt },
    ]);
    // A pair whose activity differs ONLY in microseconds: a cursor that
    // ms-truncated the boundary would repeat or skip the second row. Fixed
    // ids keep the JS reference fold (ms precision → threadId tiebreak)
    // agreeing with the SQL µs order.
    await t.db.execute(
      sql`INSERT INTO threads (id, organization_id, created_at) VALUES
        ('99999999-9999-4999-8999-999999999999', ${organizationId}, '2026-01-02 00:00:00.000002+00'),
        ('11111111-1111-4111-8111-111111111111', ${organizationId}, '2026-01-02 00:00:00.000001+00')`,
    );
  }

  it("first page is ≤limit in (last_activity_at DESC, threadId DESC) order; nextCursor only while more pages exist", async () => {
    await seedCorpus();
    const single = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 100,
    });
    expect(single.entries).toHaveLength(7);
    expect(single.nextCursor).toBeNull();
    // Reference fold over the returned fields: activity desc (latest message falls back to
    // receivedAt), threadId desc on ties.
    const reference = [...single.entries].sort((a, b) => {
      const aAt = (a.latestMessageAt ?? a.receivedAt).getTime();
      const bAt = (b.latestMessageAt ?? b.receivedAt).getTime();
      if (aAt !== bAt) return bAt - aAt;
      return a.threadId < b.threadId ? 1 : a.threadId > b.threadId ? -1 : 0;
    });
    expect(single.entries.map((entry) => entry.threadId)).toEqual(
      reference.map((entry) => entry.threadId),
    );

    const firstPage = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 2,
    });
    expect(firstPage.entries.map((entry) => entry.threadId)).toEqual(
      single.entries.slice(0, 2).map((entry) => entry.threadId),
    );
    expect(firstPage.nextCursor).not.toBeNull();
  });

  it("a full cursor walk at any limit reproduces the single-page sequence — no duplicates, no gaps (ties included)", async () => {
    await seedCorpus();
    const single = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 100,
    });
    for (const limit of [1, 2, 3]) {
      const walk = await walkPages({ limit });
      expect(walk.entries.map((entry) => entry.threadId)).toEqual(
        single.entries.map((entry) => entry.threadId),
      );
      // Entries carry identical aggregates whichever page size fetched them.
      expect(walk.entries).toEqual(single.entries);
    }
    // Exact-multiple boundary: 7 threads at limit 7 — the +1 probe sees no
    // 8th row, so the FIRST page is already final.
    const exact = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 7,
    });
    expect(exact.entries).toHaveLength(7);
    expect(exact.nextCursor).toBeNull();
  });

  it("status filter pushes the zero-fill predicate into SQL and composes with the cursor", async () => {
    const open1 = await seedThread(); // No workstate row means unhandled.
    await tick();
    const inProgress = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: inProgress.threadId,
        patch: { status: "in_progress" },
      },
      fixtureWriter(),
    );
    await tick();
    const closed = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: closed.threadId,
        patch: { status: "closed" },
      },
      fixtureWriter(),
    );
    await tick();
    const open2 = await seedThread({ pitch: null }); // no workstate AND no messages

    // Rowless threads belong to the zero-filled `open` result set, filtered
    // in SQL with newest activity first.
    const openWalk = await walkPages({ limit: 1, status: "open" });
    expect(openWalk.entries.map((entry) => entry.threadId)).toEqual([
      open2.threadId,
      open1.threadId,
    ]);
    expect(openWalk.pages).toBe(2);

    const inProgressPage = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      status: "in_progress",
    });
    expect(inProgressPage.entries.map((entry) => entry.threadId)).toEqual([inProgress.threadId]);
    expect(inProgressPage.nextCursor).toBeNull();
  });

  // The "assigned to you" predicate keeps every assigned thread; unassigned or rowless threads without a
  // viewer-turn reply never match. These seeds' latest messages are all employer-side and no job has owners, so
  // the reply component is empty and this isolates the assignee component.
  it("filters to the viewer's assignments and composes with status and pagination", async () => {
    await seedThread(); // rowless workstate — never matches an assignee filter
    await tick();
    const mineOpen = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: mineOpen.threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    await tick();
    const mineClosed = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: mineClosed.threadId,
        patch: { status: "closed", assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    await tick();
    const otherAssignee = await seedThread();
    // Someone ELSE on the staff — not the candidate. Staff and candidates share
    // the person model, which is exactly why the seam asks the roster.
    const colleague = await seedStaff("Different Assignee");
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: otherAssignee.threadId,
        patch: { assigneePersonId: colleague.id },
      },
      fixtureWriter(),
    );
    await tick();
    const unassignedExplicit = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: unassignedExplicit.threadId,
        patch: { status: "in_progress" },
      },
      fixtureWriter(),
    );

    // The keyset walk at limit 1 reproduces the filtered set — no dupes, no gaps.
    const mineWalk = await walkPages({ limit: 1, minePersonId: employer.id });
    expect(mineWalk.entries.map((entry) => entry.threadId)).toEqual([
      mineClosed.threadId,
      mineOpen.threadId,
    ]);
    expect(mineWalk.pages).toBe(2);

    const mineOpenPage = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      status: "open",
      minePersonId: employer.id,
    });
    expect(mineOpenPage.entries.map((entry) => entry.threadId)).toEqual([mineOpen.threadId]);

    // A person with no assignments gets an empty set, not everything.
    const nobody = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      minePersonId: crypto.randomUUID(),
    });
    expect(nobody.entries).toEqual([]);

    await expect(
      listEmployerThreadsPage(t.db, context(), {
        viewer: staffInboxViewer(employer.id),
        limit: 50,
        minePersonId: "not-a-uuid",
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("malformed cursors refuse with the typed InvalidCursorError — raw JSON/SQL errors never escape", async () => {
    await seedThread();
    const malformed = [
      "not-base64url-json",
      encodeCursorPayload("just a string"),
      encodeCursorPayload(null),
      encodeCursorPayload({}),
      encodeCursorPayload({ lastActivityAt: "2026-07-10 12:00:00+00" }), // threadId missing
      encodeCursorPayload({ lastActivityAt: "yesterday", threadId: crypto.randomUUID() }),
      encodeCursorPayload({ lastActivityAt: "2026-07-10 12:00:00+00", threadId: "not-a-uuid" }),
      // Shape-valid but semantically impossible timestamp: passes the regex,
      // fails the ::timestamptz cast — must surface typed, not as a pg error.
      encodeCursorPayload({
        lastActivityAt: "2026-13-01 00:00:00+00",
        threadId: crypto.randomUUID(),
      }),
    ];
    for (const cursor of malformed) {
      await expect(
        listEmployerThreadsPage(t.db, context(), {
          viewer: staffInboxViewer(employer.id),
          limit: 50,
          cursor,
        }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    }
  });

  it("limit outside integer 1..100 is a RangeError", async () => {
    for (const limit of [0, -1, 101, 1.5, Number.NaN]) {
      await expect(
        listEmployerThreadsPage(t.db, context(), { viewer: staffInboxViewer(employer.id), limit }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it("a foreign organization's cursor replayed under this context only ever selects this organization's rows", async () => {
    const mine1 = await seedThread();
    await tick();
    const mine2 = await seedThread();
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    await seedThread({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });
    await tick();
    await seedThread({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });

    const foreign = await listEmployerThreadsPage(
      t.db,
      { organizationId: otherOrganizationId },
      { viewer: staffInboxViewer(employer.id), limit: 1 },
    );
    expect(foreign.nextCursor).not.toBeNull();
    if (foreign.nextCursor === null) throw new Error("unreachable");
    const replayed = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      cursor: foreign.nextCursor,
    });
    // The token is only a keyset position — every returned row is organization
    // A's, and BOTH A rows are in range (B's boundary is newer than both).
    const mine = new Set([mine1.threadId, mine2.threadId]);
    expect(replayed.entries).toHaveLength(2);
    for (const entry of replayed.entries) {
      expect(mine.has(entry.threadId)).toBe(true);
    }
  });

  it("transfers only the latest message's first 81 code points per thread", async () => {
    await seedThread({ pitch: "€".repeat(500) });
    await tick();
    await seedThread({ pitch: "₹".repeat(500) });

    const { db: spyDb, queries: statements } = recordingDb(t.pool);
    const page = await listEmployerThreadsPage(spyDb, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
    });
    expect(page.entries).toHaveLength(2);
    expect(page.entries[0]?.snippet).toBe(`${"₹".repeat(80)}…`);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      // Any statement touching message bodies must go through left(…, 81).
      if (statement.includes('"messages"."body"')) {
        expect(statement).toContain('left("messages"."body"');
      }
    }
  });
});

describe("offset pagination (the staff face's numbered pager)", () => {
  /** Exhaust the offset walk at a page size; stops at the first short page. */
  async function walkOffsets(
    input: { limit: number; status?: ThreadWorkStatus; minePersonId?: string },
    viewerPersonId = employer.id,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let offset = 0; ; offset += input.limit) {
      const page = await listEmployerThreadsPage(t.db, context(), {
        viewer: staffInboxViewer(viewerPersonId),
        ...input,
        offset,
      });
      ids.push(...page.entries.map((entry) => entry.threadId));
      if (page.entries.length < input.limit) return ids;
      if (offset > 100) throw new Error("offset walk did not terminate");
    }
  }

  /** Five threads, two of them tied on the activity instant; statuses and assignments mixed. */
  async function seedFive(): Promise<void> {
    const mineOpen = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: mineOpen.threadId, patch: { assigneePersonId: employer.id } },
      fixtureWriter(),
    );
    await tick();
    const mineClosed = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: mineClosed.threadId, patch: { status: "closed", assigneePersonId: employer.id } },
      fixtureWriter(),
    );
    await tick();
    const inProgress = await seedThread({ pitch: null });
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: inProgress.threadId, patch: { status: "in_progress" } },
      fixtureWriter(),
    );
    const tiedAt = new Date(Date.now() - 60_000);
    await t.db.insert(threads).values([
      { organizationId: organizationId, createdAt: tiedAt },
      { organizationId: organizationId, createdAt: tiedAt },
    ]);
  }

  it("offsets 0, 2, 4 joined reproduce the single read — no duplicates, no gaps (ties included); past the end is empty", async () => {
    await seedFive();
    const single = await listEntries();
    expect(single).toHaveLength(5);
    const pages = await Promise.all(
      [0, 2, 4].map((offset) =>
        listEmployerThreadsPage(t.db, context(), {
          viewer: staffInboxViewer(employer.id),
          limit: 2,
          offset,
        }),
      ),
    );
    expect(pages.flatMap((page) => page.entries.map((entry) => entry.threadId))).toEqual(
      single.map((entry) => entry.threadId),
    );
    // The output shape is the keyset walk's: the last page has no continuation.
    expect(pages.map((page) => page.nextCursor === null)).toEqual([false, false, true]);

    const past = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 2,
      offset: 5,
    });
    expect(past).toEqual({ entries: [], nextCursor: null });
  });

  it("the rows an offset walk reaches equal the tab's count — all, mine, and each status; an invisible job's thread is in neither", async () => {
    await seedFive();
    const stranger = await seedStaff("External Staff");
    const confidentialJob = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: confidentialJob,
      actorPersonId: employer.id,
      people: { owners: [employer.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialJob,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });
    const confidential = await seedThread({ jobId: confidentialJob });

    for (const viewerPersonId of [employer.id, stranger.id]) {
      const counts = await countEmployerThreadsByStatus(
        t.db,
        context(),
        staffInboxViewer(viewerPersonId),
      );
      const all = await walkOffsets({ limit: 2 }, viewerPersonId);
      expect(all).toHaveLength(counts.total);
      expect(all.includes(confidential.threadId)).toBe(viewerPersonId === employer.id);
      expect(
        await walkOffsets({ limit: 2, minePersonId: viewerPersonId }, viewerPersonId),
      ).toHaveLength(counts.mine);
      for (const status of ["open", "in_progress", "closed"] as const) {
        expect(await walkOffsets({ limit: 2, status }, viewerPersonId)).toHaveLength(
          counts[status],
        );
      }
    }
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id))).total,
    ).toBe(6);
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(stranger.id))).total,
    ).toBe(5);
  });

  it("a negative or fractional offset is a RangeError; cursor and offset together refuse before the cursor is read", async () => {
    for (const offset of [-1, 1.5, Number.NaN]) {
      await expect(
        listEmployerThreadsPage(t.db, context(), {
          viewer: staffInboxViewer(employer.id),
          limit: 2,
          offset,
        }),
      ).rejects.toBeInstanceOf(RangeError);
    }
    await seedFive();
    const first = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 2,
    });
    for (const cursor of [first.nextCursor ?? "", "%%%not-a-cursor%%%"]) {
      const error = await listEmployerThreadsPage(t.db, context(), {
        viewer: staffInboxViewer(employer.id),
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
});

describe("countEmployerThreadsByStatus", () => {
  it("ONE aggregate statement returns zero-filled per-status counts with total = their sum", async () => {
    await seedThread(); // rowless workstate → open
    await seedThread({ pitch: null }); // rowless, zero messages → still open
    const inProgress = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: inProgress.threadId,
        patch: { status: "in_progress" },
      },
      fixtureWriter(),
    );
    const explicitOpen = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: explicitOpen.threadId,
        patch: { status: "in_progress" },
      },
      fixtureWriter(),
    );
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: explicitOpen.threadId,
        patch: { status: "open" },
      },
      fixtureWriter(),
    );

    const { db: spyDb, queries: statements } = recordingDb(t.pool);
    const counts = await countEmployerThreadsByStatus(
      spyDb,
      context(),
      staffInboxViewer(employer.id),
    );
    expect(counts).toEqual({ total: 4, mine: 0, open: 3, in_progress: 1, closed: 0 });
    expect(statements.filter((statement) => statement.includes("count(*)"))).toHaveLength(1);

    // The counts agree with the filter predicate by construction: the
    // rowless threads and the explicit-open row are the same `open` set.
    const openPage = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      status: "open",
    });
    expect(openPage.entries).toHaveLength(counts.open);
  });

  it("cross-organization rows never count; a threadless organization zero-fills everything", async () => {
    await seedThread();
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    await seedThread({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });

    expect(
      await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id)),
    ).toEqual({
      total: 1,
      mine: 0,
      open: 1,
      in_progress: 0,
      closed: 0,
    });
    const emptyOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization C" }).returning(),
    ).id;
    expect(
      await countEmployerThreadsByStatus(
        t.db,
        { organizationId: emptyOrganizationId },
        staffInboxViewer(employer.id),
      ),
    ).toEqual({
      total: 0,
      mine: 0,
      open: 0,
      in_progress: 0,
      closed: 0,
    });
  });

  it("counts the viewer's assigned threads across statuses in one statement", async () => {
    await seedThread(); // rowless → open, unassigned
    const assignedOpen = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: assignedOpen.threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    const assignedClosed = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: assignedClosed.threadId,
        patch: { status: "closed", assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    const assignedToOther = await seedThread();
    const colleague = await seedStaff("Different Assignee");
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: assignedToOther.threadId,
        patch: { assigneePersonId: colleague.id },
      },
      fixtureWriter(),
    );

    const { db: spyDb, queries: statements } = recordingDb(t.pool);
    const counts = await countEmployerThreadsByStatus(
      spyDb,
      context(),
      staffInboxViewer(employer.id),
    );
    // mine spans statuses (open + closed); the histogram itself is untouched.
    expect(counts).toEqual({ total: 4, mine: 2, open: 3, in_progress: 0, closed: 1 });
    expect(statements.filter((statement) => statement.includes("count(*)"))).toHaveLength(1);

    // A person-less viewer (the unbound MCP counts caller) counts mine 0,
    // everything else equal (no assignee-only fixture in this seed).
    const anonymous = await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(null));
    expect(anonymous).toEqual({ ...counts, mine: 0 });

    // The count agrees with the list predicate by construction.
    const minePage = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      minePersonId: employer.id,
    });
    expect(minePage.entries).toHaveLength(counts.mine);

    await expect(
      countEmployerThreadsByStatus(t.db, context(), staffInboxViewer("not-a-uuid")),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

/**
 * "Assigned to you" = assigned threads ∪ pending replies for your turn. The inbox page and pill compose the
 * decision queue's reply-arm predicate verbatim, so /messages and /org/decisions cannot disagree on whose turn a
 * reply is.
 */
describe("my assignments combine assigned threads with pending replies on my turn", () => {
  /** The candidate returns the ball — the thread becomes a reply decision. */
  async function candidateReplies(threadId: string) {
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "Thank you for reaching out. One question.",
      },
      "candidate",
    );
  }

  /** A job whose reply-arm owner fallback routes to the viewer (`employer`). */
  async function seedOwnedJob(): Promise<string> {
    // Owners must be on the team (saveJobPeople's wall) — and the decision
    // queue's non-evaluate arms exist only for full staff.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: employer.id, role: "admin" })
      .onConflictDoNothing();
    const jobId = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    });
    return jobId;
  }

  const minePage = () =>
    listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      minePersonId: employer.id,
    });

  it("includes an unassigned open thread awaiting the owner-viewer's reply in page and count", async () => {
    const jobId = await seedOwnedJob();
    const { threadId } = await seedThread({ jobId });
    await tick();
    await candidateReplies(threadId);
    // The reproduced state: NO workstate row (zero-fill open, unassigned).
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);

    const page = await minePage();
    expect(page.entries.map((entry) => entry.threadId)).toEqual([threadId]);
    const counts = await countEmployerThreadsByStatus(
      t.db,
      context(),
      staffInboxViewer(employer.id),
    );
    expect(counts.mine).toBe(1);
  });

  it("excludes an employer-answered thread whose latest message is employer-side", async () => {
    const jobId = await seedOwnedJob();
    const { threadId } = await seedThread({ jobId });
    await tick();
    await candidateReplies(threadId);
    await tick();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        body: "Understood. I will suggest dates.",
      },
      "employer",
    );

    expect((await minePage()).entries).toEqual([]);
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id))).mine,
    ).toBe(0);
  });

  it("excludes a thread assigned to someone else even when it awaits a reply", async () => {
    const jobId = await seedOwnedJob();
    const other = await seedStaff("Other Assignee");
    const { threadId } = await seedThread({ jobId });
    await tick();
    await candidateReplies(threadId);
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: other.id },
      },
      fixtureWriter(),
    );

    // The owner fallback fires only while unassigned — assignment reroutes
    // the turn to the assignee, out of the owner-viewer's mine.
    expect((await minePage()).entries).toEqual([]);
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id))).mine,
    ).toBe(0);
    // …and into the assignee's (the assignee leg of the routing).
    const othersPage = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
      minePersonId: other.id,
    });
    expect(othersPage.entries.map((entry) => entry.threadId)).toEqual([threadId]);
  });

  it("limits the reply component to unassigned open threads", async () => {
    const jobId = await seedOwnedJob();
    for (const status of ["in_progress", "closed"] as const) {
      const { threadId } = await seedThread({ jobId });
      await tick();
      await candidateReplies(threadId);
      await saveThreadWorkstate(t.db, context(), { threadId, patch: { status } }, fixtureWriter());
      await tick();
    }

    expect((await minePage()).entries).toEqual([]);
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id))).mine,
    ).toBe(0);
  });

  /** A mixed seed of reply-arm members, assignee-only members, and non-members. */
  async function seedMixedState(): Promise<{ replyExpected: string[]; mineExpected: string[] }> {
    const jobId = await seedOwnedJob();
    const other = await seedStaff("Other Assignee");

    // A: unassigned + candidate-latest → reply arm via owner fallback.
    const a = await seedThread({ jobId });
    await tick();
    await candidateReplies(a.threadId);
    await tick();
    // B: assigned to viewer + candidate-latest → reply arm via assignee.
    const b = await seedThread({ jobId });
    await tick();
    await candidateReplies(b.threadId);
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: b.threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    await tick();
    // C: assigned to the viewer + employer-latest → included only through assignment.
    const c = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: c.threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    await tick();
    // D: unassigned + employer-latest → neither component.
    await seedThread({ jobId });
    await tick();
    // E: assigned to someone else + candidate-latest → their turn, not ours.
    const e = await seedThread({ jobId });
    await tick();
    await candidateReplies(e.threadId);
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: e.threadId,
        patch: { assigneePersonId: other.id },
      },
      fixtureWriter(),
    );
    return {
      replyExpected: [a.threadId, b.threadId],
      mineExpected: [a.threadId, b.threadId, c.threadId],
    };
  }

  it("includes every /org/decisions reply-arm thread in the mine page set", async () => {
    const { replyExpected } = await seedMixedState();

    const decisions = await listEmployerDecisionsPage(t.db, context(), {
      personId: employer.id,
      limit: 50,
    });
    const replyRefs = decisions.entries
      .filter((entry) => entry.kind === "reply")
      .map((entry) => entry.ref);
    expect(replyRefs.sort()).toEqual([...replyExpected].sort());

    // The ⊇ pin: the shared predicate makes membership structurally identical.
    const mineIds = new Set((await minePage()).entries.map((entry) => entry.threadId));
    for (const ref of replyRefs) {
      expect(mineIds.has(ref)).toBe(true);
    }
  });

  it("keeps counts.mine equal to the mine page size for a mixed state", async () => {
    const { mineExpected } = await seedMixedState();

    const page = await minePage();
    expect(page.entries.map((entry) => entry.threadId).sort()).toEqual([...mineExpected].sort());
    const counts = await countEmployerThreadsByStatus(
      t.db,
      context(),
      staffInboxViewer(employer.id),
    );
    expect(counts.mine).toBe(page.entries.length);
  });
});

/**
 * `isEmployerThreadMine` uses one EXISTS over the same `minePredicate` as
 * the page and pill, so deep-link tab resolution cannot disagree with list
 * membership. Exercise both predicate legs and the assignee boundary.
 */
describe("isEmployerThreadMine", () => {
  /** A job whose reply-arm owner fallback routes to the viewer (`employer`). */
  async function seedOwnedJob(): Promise<string> {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: employer.id, role: "admin" })
      .onConflictDoNothing();
    const jobId = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    });
    return jobId;
  }

  /** The candidate returns the ball — the thread becomes a reply decision. */
  async function candidateReplies(threadId: string) {
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "Thank you for reaching out. One question.",
      },
      "candidate",
    );
  }

  it("matches threads assigned to me and excludes other assignees", async () => {
    const { threadId } = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    expect(
      await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(employer.id)),
    ).toBe(true);

    // Assigned to someone else plus awaiting a reply means their turn, not
    // ours; owner fallback fires only while unassigned.
    const other = await seedStaff("Other Assignee");
    const jobId = await seedOwnedJob();
    const otherAssignedThread = await seedThread({ jobId });
    await tick();
    await candidateReplies(otherAssignedThread.threadId);
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: otherAssignedThread.threadId,
        patch: { assigneePersonId: other.id },
      },
      fixtureWriter(),
    );
    expect(
      await isEmployerThreadMine(
        t.db,
        context(),
        otherAssignedThread.threadId,
        staffInboxViewer(employer.id),
      ),
    ).toBe(false);
    expect(
      await isEmployerThreadMine(
        t.db,
        context(),
        otherAssignedThread.threadId,
        staffInboxViewer(other.id),
      ),
    ).toBe(true);
  });

  it("includes unassigned replies due from the fallback owner after the candidate spoke last", async () => {
    const jobId = await seedOwnedJob();
    const { threadId } = await seedThread({ jobId });
    await tick();
    await candidateReplies(threadId);
    // The reproduced state: NO workstate row (zero-fill open, unassigned).
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
    expect(
      await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(employer.id)),
    ).toBe(true);
  });

  it("neither leg (unassigned, employer-latest) → false", async () => {
    const jobId = await seedOwnedJob();
    const { threadId } = await seedThread({ jobId });
    expect(
      await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(employer.id)),
    ).toBe(false);
  });

  it("a malformed personId is a RangeError — the session person is machine-minted", async () => {
    const { threadId } = await seedThread();
    await expect(
      isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer("not-a-uuid")),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe("getEmployerThread", () => {
  it("returns the entry plus messages in (created_at, id) ascending order", async () => {
    const { threadId, jobId } = await seedThread({ pitch: "Outreach message." });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "Thank you.",
      },
      "candidate",
    );
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        body: "Let us talk soon.",
      },
      "employer",
    );

    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(detail).not.toBeNull();
    expect(detail?.jobId).toBe(jobId);
    expect(detail?.messageCount).toBe(3);
    expect(detail?.messages.map((message) => message.body)).toEqual([
      "Outreach message.",
      "Thank you.",
      "Let us talk soon.",
    ]);
    const at = detail?.messages.map((message) => message.createdAt.getTime()) ?? [];
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("carries the slot's verdict pair and the seat's candidacy on a job seat and on the agreed terms; a subjectless chat has none (D-069)", async () => {
    // The job seat: the candidacy the room opened, one confirmed slot with
    // the company's verdict recorded.
    const { threadId, jobId } = await seedThread();
    if (jobId === null) throw new Error("unreachable: seeded with a job subject");
    const seat = first(
      await t.db.insert(requisitions).values({ organizationId, jobId }).returning(),
    );
    const applied = new Date("2026-06-01T00:00:00Z");
    const candidacy = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: seat.id,
          personId: candidate.id,
          state: "applied",
          appliedAt: applied,
          stateChangedAt: applied,
        })
        .returning(),
    );
    const verdictAt = new Date("2026-06-11T01:00:00Z");
    await t.db.insert(interviewSlots).values({
      organizationId,
      candidacyId: candidacy.id,
      startsAt: new Date("2026-06-10T10:00:00Z"),
      endsAt: new Date("2026-06-10T11:00:00Z"),
      status: "confirmed",
      candidateResponse: "accepted",
      confirmedAt: new Date("2026-06-05T00:00:00Z"),
      employerVerdict: "passed",
      employerVerdictAt: verdictAt,
    });
    const onJob = await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), threadId);
    expect(onJob?.candidacy).toEqual({ id: candidacy.id, state: "applied" });
    expect(onJob?.interviewSlots).toEqual([
      expect.objectContaining({
        employerVerdict: "passed",
        employerVerdictAt: verdictAt,
        candidateVerdict: null,
        candidateVerdictAt: null,
        cancelledAt: null,
        cancelledBy: null,
        cancelledByName: null,
        candidateAvailabilityNote: null,
      }),
    ]);
    // The cancellation record rides the row with the staff member's name
    // resolved intra-organization, and the candidate's words verbatim.
    const cancelledAt = new Date("2026-06-06T00:00:00Z");
    await t.db
      .update(interviewSlots)
      .set({
        status: "cancelled",
        cancelledAt,
        cancelledBy: "employer",
        cancelledByPersonId: employer.id,
        candidateAvailabilityNote: "Weekday evenings",
      })
      .where(eq(interviewSlots.organizationId, organizationId));
    const cancelledRead = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(cancelledRead?.interviewSlots[0]).toMatchObject({
      status: "cancelled",
      cancelledAt,
      cancelledBy: "employer",
      cancelledByName: employer.name,
      candidateAvailabilityNote: "Weekday evenings",
    });

    // The agreed terms: the topic moved to the agreement; the seat names it and no job.
    const agreement = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: candidate.id,
          threadId,
          origin: "chat",
          recordedByPersonId: employer.id,
          recordedAt: new Date(),
          answer: "proceed",
          answeredAt: new Date(),
        })
        .returning(),
    );
    // The topic change lands AFTER the chat's birth topic (the fold reads them in order).
    await t.db.insert(threadTopics).values({
      organizationId,
      threadId,
      kind: "agreement",
      ref: agreement.id,
      openedAt: new Date(Date.now() + 1_000),
    });
    await t.db
      .update(threads)
      .set({ subjectKind: "agreement", subjectRef: agreement.id })
      .where(eq(threads.id, threadId));
    const agreedSeat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId: agreement.id })
        .returning(),
    );
    const onTerms = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: agreedSeat.id,
          personId: candidate.id,
          state: "applied",
          appliedAt: new Date("2026-06-13T00:00:00Z"),
          stateChangedAt: new Date("2026-06-13T00:00:00Z"),
        })
        .returning(),
    );
    const agreed = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(agreed?.topic).toMatchObject({ kind: "agreement", agreementId: agreement.id });
    expect(agreed?.candidacy).toEqual({ id: onTerms.id, state: "applied" });
    // The job's slot belongs to the earlier topic's seat — not this one's.
    expect(agreed?.interviewSlots).toEqual([]);

    const subjectless = await seedThread({ subjectless: true });
    const bare = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      subjectless.threadId,
    );
    expect(bare?.candidacy).toBeNull();
    expect(bare?.interviewSlots).toEqual([]);
  });

  // Each message carries its stored origin plus the read-time sender facets
  // used to derive actor labels.
  it("returns origin, senderName, and senderRole for each message", async () => {
    const { threadId } = await seedThread({ pitch: "Outreach message." }); // employer, human
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        origin: "agent",
        body: "My agent will respond.",
      },
      "candidate",
    );
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        origin: "agent",
        body: "My agent has a question too.",
      },
      "employer",
    );

    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(
      detail?.messages.map((message) => ({
        origin: message.origin,
        senderName: message.senderName,
        senderRole: message.senderRole,
      })),
    ).toEqual([
      { origin: "human", senderName: "Inbox Employer", senderRole: "employer" },
      // A candidate-role sender folds to the handle below full (ADR-0200).
      { origin: "agent", senderName: anonymousHandleOf(candidate.id), senderRole: "candidate" },
      { origin: "agent", senderName: "Inbox Employer", senderRole: "employer" },
    ]);
  });

  it("fetches messages once and derives entry aggregates from the detail set", async () => {
    const { threadId } = await seedThread({ pitch: "Outreach message." });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "Thank you.",
      },
      "candidate",
    );

    const { db: spyDb, queries: statements } = recordingDb(t.pool);
    const detail = await getEmployerThread(
      spyDb,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(detail?.messageCount).toBe(2);
    expect(detail?.snippet).toBe("Thank you.");
    expect(detail?.latestMessageAt).toEqual(detail?.messages.at(-1)?.createdAt);
    expect(statements.filter((statement) => statement.includes('from "messages"'))).toHaveLength(1);
  });
});

describe("saveThreadWorkstate", () => {
  it("upserts lazily, patches partially, latest-wins, explicit null clears — visible in both reads", async () => {
    const { threadId } = await seedThread();
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);

    // First write creates the row (lazy upsert).
    const created = await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "in_progress" },
      },
      fixtureWriter(),
    );
    expect(created.status).toBe("in_progress");
    expect(created.assigneePersonId).toBeNull();
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(1);

    // Assignee-only patch preserves the status…
    const assigned = await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    expect(assigned.status).toBe("in_progress");
    expect(assigned.assigneePersonId).toBe(employer.id);

    // …and a status-only patch preserves the assignee (any→any, latest-wins).
    const closed = await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "closed" },
      },
      fixtureWriter(),
    );
    expect(closed.status).toBe("closed");
    expect(closed.assigneePersonId).toBe(employer.id);
    const reopened = await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "open" },
      },
      fixtureWriter(),
    );
    expect(reopened.status).toBe("open");

    // Both reads see the result (with the assignee's name resolved).
    const [entry] = await listEntries();
    expect(entry?.workstate).toEqual({
      status: "open",
      assigneePersonId: employer.id,
      assigneeName: "Inbox Employer",
    });
    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(detail?.workstate).toEqual(entry?.workstate);

    // Explicit null clears the assignment while preserving status and the single row.
    const cleared = await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: null },
      },
      fixtureWriter(),
    );
    expect(cleared.assigneePersonId).toBeNull();
    expect(cleared.status).toBe("open");
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(1);
  });

  it("refuses a status outside the vocabulary with a ZodError and zero writes", async () => {
    const { threadId } = await seedThread();
    await expect(
      saveThreadWorkstate(
        t.db,
        context(),
        {
          threadId,
          patch: { status: "resolved" as ThreadWorkStatus },
        },
        fixtureWriter(),
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
  });

  it("publishes no notifications and writes no capture rows", async () => {
    const { threadId } = await seedThread();
    // Compare against the rows produced by this test's seed identities.
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    const interestsBefore = (await t.db.select().from(interests)).length;
    const impressionsBefore = (await t.db.select().from(impressions)).length;
    const outcomesBefore = (await t.db.select().from(matchOutcomes)).length;

    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "in_progress", assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );

    expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore);
    expect((await t.db.select().from(interests)).length).toBe(interestsBefore);
    expect((await t.db.select().from(impressions)).length).toBe(impressionsBefore);
    expect((await t.db.select().from(matchOutcomes)).length).toBe(outcomesBefore);
  });
});

describe("reply over the shared messaging seam", () => {
  it("the employer participant's reply is recorded as human and leaves the workstate zero-filled", async () => {
    const { threadId } = await seedThread();

    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        body: "Thank you for replying. Let us talk.",
      },
      "employer",
    );

    // The web reply path omits origin, so the seam records it as human.
    const replyRow = (
      await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), threadId)
    )?.messages.at(-1);
    expect(replyRow?.origin).toBe("human");

    // A reply never changes the workstate, which remains zero-filled.
    const [entry] = await listEntries();
    expect(entry?.workstate.status).toBe("open");
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
  });
});

/**
 * The company's voice on the read side: `viewerCanReply` is the
 * same predicate the writer applies, and a message written by staff who were
 * never seated reads as the company's (`senderRole: "employer"`), never as an
 * erased stranger's.
 */
describe("viewerCanReply and the sender's side", () => {
  const detailFor = async (viewerId: string | null, threadId: string) =>
    await getEmployerThread(t.db, context(), staffInboxViewer(viewerId), threadId);

  it("AC10: true for the job's owner and interviewer and for an unassigned admin, false for an outside member, an evaluator and a person-less viewer", async () => {
    const { threadId, jobId } = await seedThread();
    if (jobId === null) throw new Error("job thread expected");
    const owner = await seedStaff("Second Assignee");
    const interviewer = await seedStaff("Interviewing Person");
    const admin = await seedStaff("Admin Person", "admin");
    const member = await seedStaff("Unrelated Colleague");
    const evaluator = await seedPerson("Eve Reviewer");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: evaluator.id, role: "evaluator" });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id, owner.id], interviewers: [interviewer.id] },
    });
    expect((await detailFor(employer.id, threadId))?.viewerCanReply).toBe(true);
    expect((await detailFor(owner.id, threadId))?.viewerCanReply).toBe(true);
    expect((await detailFor(interviewer.id, threadId))?.viewerCanReply).toBe(true);
    expect((await detailFor(admin.id, threadId))?.viewerCanReply).toBe(true);
    expect((await detailFor(member.id, threadId))?.viewerCanReply).toBe(false);
    expect((await detailFor(evaluator.id, threadId))?.viewerCanReply).toBe(false);
    expect((await detailFor(null, threadId))?.viewerCanReply).toBe(false);
    // The seated participant is still a record on the entry, not the judgement.
    expect((await detailFor(member.id, threadId))?.employerParticipantPersonId).toBe(employer.id);
    // A chat with no routing job and no agreement (a subject-less thread): the
    // recorder arm resolves NULL, and the answer is still a boolean — false for
    // the member, true for the admin — never SQL NULL leaking into the detail.
    const { threadId: subjectless } = await seedThread({ subjectless: true });
    expect((await detailFor(member.id, subjectless))?.viewerCanReply).toBe(false);
    expect((await detailFor(admin.id, subjectless))?.viewerCanReply).toBe(true);
  });

  it("AC4: on an assignee-only job the unassigned admin reads null and is refused not_thread_staff while an assignee remains; once every assignee is gone the same admin reads the thread, may reply, and does", async () => {
    const { threadId, jobId } = await seedThread();
    if (jobId === null) throw new Error("job thread expected");
    const admin = await seedStaff("Admin Person", "admin");
    // The seated employer owns the job (the fixture's jobs are ownerless), so
    // they may raise the flag and the admin is the unassigned probe.
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });
    expect(await detailFor(admin.id, threadId)).toBeNull();
    const send = () =>
      postMessage(
        t.db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId,
          senderPersonId: admin.id,
          body: "A message from the administrator.",
        },
        "employer",
      );
    const refusal = await send().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(refusal).toBeInstanceOf(MessagingRefusedError);
    expect((refusal as MessagingRefusedError).reason).toBe("not_thread_staff");
    expect((await detailFor(employer.id, threadId))?.messageCount).toBe(1);

    // Every assignee leaves the organization (removal is DELETE, ADR-0091): the
    // escheat arm (ADR-0149) opens sight and voice together.
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, employer.id),
        ),
      );
    const visible = await detailFor(admin.id, threadId);
    expect(visible?.viewerCanReply).toBe(true);
    await send();
    expect((await detailFor(admin.id, threadId))?.messages.at(-1)).toMatchObject({
      senderPersonId: admin.id,
      senderRole: "employer",
      senderName: admin.name,
    });
  });
});

describe("erasure behavior", () => {
  it("deletePerson on the assignee → assignment NULL, status preserved, inbox lists fine", async () => {
    const { threadId } = await seedThread();
    const assignee = await seedStaff("Leaving Member");
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "in_progress", assigneePersonId: assignee.id },
      },
      fixtureWriter(),
    );

    await deletePerson(t.db, assignee.id);

    const [row] = await t.db.select().from(threadWorkstates);
    expect(row?.assigneePersonId).toBeNull();
    expect(row?.status).toBe("in_progress");
    const [entry] = await listEntries();
    expect(entry?.workstate).toEqual({
      status: "in_progress",
      assigneePersonId: null,
      assigneeName: null,
    });
  });

  it("erasing the candidate participant → thread lists with candidate null, messages gone, snippet null", async () => {
    const { threadId } = await seedThread({ pitch: null });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "I will consider it.",
      },
      "candidate",
    );

    await deletePerson(t.db, candidate.id);

    const entries = await listEntries();
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry?.candidatePersonId).toBeNull();
    expect(entry?.candidateName).toBeNull();
    expect(entry?.employerParticipantPersonId).toBe(employer.id);
    expect(entry?.messageCount).toBe(0);
    expect(entry?.latestMessageAt).toBeNull();
    expect(entry?.snippet).toBeNull();

    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(detail?.messages).toEqual([]);
  });

  it("deleting the thread CASCADEs its workstate row; no read throws", async () => {
    const { threadId } = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "closed", assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(1);

    await t.db.delete(threads).where(eq(threads.id, threadId));

    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
    expect(await listEntries()).toEqual([]);
    expect(
      await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), threadId),
    ).toBeNull();
  });
});

describe("privacy boundaries", () => {
  it("does not expose employer workstate in candidate-facing reads", async () => {
    const { threadId } = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { status: "in_progress", assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );

    const [conversationEntry] = await listConversationsForPerson(t.db, candidate.id);
    expect(conversationEntry).toBeDefined();
    expect(Object.keys(conversationEntry ?? {}).sort()).toEqual(
      [
        "threadId",
        "jobId",
        "jobTitle",
        "jobPublished",
        "counterpartName",
        "companyName",
        "messageCount",
        "latestMessageAt",
        "snippet",
        "receivedAt",
        // The chat's topic and its history ride both realms (product canon §5).
        "topic",
        "earlierTopics",
        "birthTopic",
        "triage",
        // The pair's own at-birth fold (ADR-0142) — a candidate-side fact
        // about their own relation, not employer workstate.
        "openedByMutualAt",
      ].sort(),
    );
  });

  it("the employer reads expose no interest-derived fields — candidate negatives stay invisible (ADR-0084)", async () => {
    const { threadId, jobId } = await seedThread();
    if (jobId === null) throw new Error("unreachable: seeded with a job subject");
    // The candidate privately declines with a rationale…
    const privateReason = "The timing does not work";
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "withdrawn",
      personToken: candidate.subjectToken,
      jobId,
      rationale: `${privateReason} this time`,
    });

    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(detail).not.toBeNull();
    expect(detail?.pairMutual).toBe(false);
    expect(Object.keys(detail ?? {}).sort()).toEqual(
      [
        "threadId",
        "viewerCanReply",
        "jobId",
        "jobTitle",
        "jobPublished",
        "candidatePersonId",
        "candidateName",
        "employerParticipantPersonId",
        "employerParticipantName",
        "messageCount",
        "latestMessageAt",
        "snippet",
        "receivedAt",
        // The chat's topic and its history ride both realms (product canon §5).
        "topic",
        "earlierTopics",
        "birthTopic",
        // The room's own close instant: the sharing-end clock's
        // verdict on the pair, not an interest-derived fact.
        "closedAt",
        "workstate",
        "messages",
        "interviewSlots",
        // The seat's candidacy (D-069): its stance is the agreed-terms chat's to say.
        "candidacy",
        "pairMutual",
        // The chat's birth fact (the room's opening row) — the at-birth fold
        // of the first topic, never the current one's.
        "openedByMutualAt",
        // The pair's latest agreement record (ADR-0229): the company's own
        // move and the candidate's answer to it, never an interest verb.
        "agreement",
        // The chat's agreed terms and where the selection on each stands: a
        // withdrawal from them is the person's act on the selection, which
        // staff read as its state, never an interest verb.
        "agreedTerms",
        // The jobs of the chat that both sides want to talk about and where the
        // selection on each stands, plus whether a withdrawn one waits for the
        // person: the end of a selection, never an interest verb.
        "mutualJobs",
        "awaitsRenewedInterest",
        // The company's proposals after the chat opened: its own
        // rows, plus the seat's open/closed fold — the same reveal the
        // proposal picker's standing state already makes.
        "proposals",
        // The candidate's open proposal request (ADR-0231) — a fact the
        // candidate made for the company to see.
        "proposalRequestedAt",
        "proposalRequest",
        "proposalRequests",
      ].sort(),
    );
    // A scout's first message opened this chat: no mutual at birth.
    expect(detail?.openedByMutualAt).toBeNull();
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("withdrawn");
    expect(serialized).not.toContain(privateReason);
  });

  it("the room's opening fact: a chat the mutual composer opened carries openedByMutualAt = the later winning verb; a scout-opened chat stays null even after a later mutual turns its topic", async () => {
    // Mutual-opened: the pair completes on a threadless job and the composer
    // opens the pair's chat in the same transaction (ADR-0142).
    const other = await seedPerson("Hana Reciprocal");
    const job = await seedJob({ title: "Platform Engineer" });
    await recordInterest(t.db, context(), {
      actorToken: other.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: other.subjectToken,
      jobId: job,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: other.subjectToken,
      jobId: job,
    });
    const opened = await findOpenThreadForPair(t.db, { organizationId, personId: other.id });
    if (opened === undefined) throw new Error("the mutual did not open the pair's chat");
    const completing = first(
      await t.db
        .select({ occurredAt: interests.occurredAt })
        .from(interests)
        .where(
          and(
            eq(interests.personToken, other.subjectToken),
            eq(interests.jobId, job),
            eq(interests.direction, "job_to_person"),
          ),
        ),
    );
    const mutualOpened = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      opened.id,
    );
    expect(mutualOpened?.openedByMutualAt).toEqual(completing.occurredAt);
    expect(mutualOpened?.pairMutual).toBe(true);

    // Scout-opened, then a later mutual on a second job turns the SAME chat's
    // topic: the current fold is mutual, the birth stays a scout's.
    const scouted = await seedThread();
    const jobB = await seedJob({ title: "Second Role" });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: jobB,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: jobB,
    });
    const turned = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      scouted.threadId,
    );
    expect(topicJobId(turned?.topic ?? null)).toBe(jobB);
    expect(turned?.earlierTopics.map((topic) => topicJobId(topic))).toEqual([scouted.jobId]);
    expect(turned?.pairMutual).toBe(true);
    expect(turned?.openedByMutualAt).toBeNull();
  });

  it("the room's opening fact on a chat born on the agreed terms (the jobless proposal's interested answer): openedByMutualAt = the birth topic's instant, pairMutual stays the job fold", async () => {
    const other = await seedPerson("Hana Agreement");
    const job = await seedJob({ title: "Any Role" });
    await seedEngineExposure(t.db, context(), { personToken: other.subjectToken, jobId: job });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: other.subjectToken,
      jobIds: [],
      terms: true,
    });
    const answered = await answerProposal(t.db, {
      personToken: other.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const threadId = answered.threadId as string;
    const born = first(
      await t.db
        .select({ createdAt: threads.createdAt })
        .from(threads)
        .where(eq(threads.id, threadId)),
    );
    const detail = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(detail?.topic).toMatchObject({ kind: "agreement" });
    expect(detail?.earlierTopics).toEqual([]);
    expect(detail?.openedByMutualAt).toEqual(born.createdAt);
    expect(detail?.pairMutual).toBe(false);

    // A later job mutual turns the SAME chat to that job: the current fold
    // is mutual, the topic is the job, and the birth stays the agreement's
    // instant — never re-derived from the job fold (spec R6's residue).
    await recordInterest(t.db, context(), {
      actorToken: other.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: other.subjectToken,
      jobId: job,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: other.subjectToken,
      jobId: job,
    });
    const turned = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    expect(turned?.topic).toMatchObject({ kind: "job", jobId: job });
    expect(turned?.earlierTopics).toMatchObject([{ kind: "agreement" }]);
    expect(turned?.pairMutual).toBe(true);
    expect(turned?.openedByMutualAt).toEqual(born.createdAt);
  });
});

/** Compile-only: an unscoped read or write must not typecheck. */
export function unscopedEmployerReadsMustNotCompile(
  db: TestDatabase,
  employerContext: DisclosureContext,
): void {
  // @ts-expect-error listEmployerThreadsPage requires a DisclosureContext
  void listEmployerThreadsPage(db, { limit: 50 });
  // @ts-expect-error countEmployerThreadsByStatus requires a DisclosureContext
  void countEmployerThreadsByStatus(db);
  // @ts-expect-error getEmployerThread requires a DisclosureContext
  void getEmployerThread(db, crypto.randomUUID());
  // @ts-expect-error saveThreadWorkstate requires a DisclosureContext
  void saveThreadWorkstate(db, { threadId: crypto.randomUUID(), patch: {} });
  // A SEPARATE call, because the pin above already fails on the missing
  // context and would absorb this one silently. Fully scoped except for the
  // ADR-0149 viewer, so it goes red for that reason and no other — the writer
  // must never regain a person-less arm that writes past the gate.
  // @ts-expect-error saveThreadWorkstate requires an ADR-0149 visibility subject
  void saveThreadWorkstate(db, employerContext, { threadId: crypto.randomUUID(), patch: {} });
  // @ts-expect-error a bare object is not a DisclosureContext (organizationId is required)
  void listEmployerThreadsPage(db, {}, { viewer: staffInboxViewer(employer.id), limit: 50 });
  // @ts-expect-error a bare person id is not an EmployerInboxViewer
  void listEmployerThreadsPage(db, employerContext, { viewer: employer.id, limit: 50 });
  // @ts-expect-error a bare person id is not an EmployerInboxViewer
  void getEmployerThread(db, employerContext, employer.id, crypto.randomUUID());
  // @ts-expect-error a bare person id is not an EmployerInboxViewer
  void countEmployerThreadsByStatus(db, employerContext, employer.id);
  // @ts-expect-error the mine probe has no person-less arm — its set would be empty
  void isEmployerThreadMine(db, employerContext, crypto.randomUUID(), staffInboxViewer(null));
}

describe("disclosure context seam", () => {
  it("exposes the organization-scoped read/write paths", () => {
    for (const fn of [
      listEmployerThreadsPage,
      countEmployerThreadsByStatus,
      getEmployerThread,
      saveThreadWorkstate,
    ]) {
      expect(typeof fn).toBe("function");
    }
  });
});

describe("the jobs with mutual interest of a chat", () => {
  const MUTUAL_AT = new Date("2026-06-01T09:00:00Z");
  const mutualOn = async (jobId: string, minutes: number, person: Person = candidate) =>
    (
      await reachMutualForTest(t.db, {
        personId: person.id,
        jobId,
        employerToken: employer.subjectToken,
        occurredAt: new Date(MUTUAL_AT.getTime() + minutes * 60_000),
      })
    ).interest.occurredAt;
  const chatOf = async (person: Person = candidate) =>
    first(
      await t.db
        .select({ id: threads.id })
        .from(threads)
        .innerJoin(threadParticipants, eq(threadParticipants.threadId, threads.id))
        .where(eq(threadParticipants.personId, person.id)),
    ).id;
  const read = async (threadId: string, viewer: Person = employer) => {
    const detail = await getEmployerThread(t.db, context(), staffInboxViewer(viewer.id), threadId);
    if (detail === null) throw new Error("the chat is not readable");
    return detail;
  };
  const pass = (jobId: string) =>
    endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "job", jobId, personId: candidate.id } },
    );

  it("lists the current and the earlier job topics, keeps a job whose selection ended before an interview with its end, and drops one that an interview was proposed on", async () => {
    const earlier = await seedJob({ title: "Earlier Job" });
    const current = await seedJob({ title: "Current Job" });
    const earlierSince = await mutualOn(earlier, 0);
    const currentSince = await mutualOn(current, 10);
    // Another person's mutual interest on the same job is no row of this chat.
    const stranger = await seedPerson("Another Candidate");
    await mutualOn(earlier, 20, stranger);
    const threadId = await chatOf();
    const row = (jobId: string, jobTitle: string, mutualSince: Date, state: string | null) => ({
      jobId,
      jobTitle,
      mutualSince,
      state,
    });
    expect((await read(threadId)).mutualJobs).toEqual([
      row(current, "Current Job", currentSince, null),
      row(earlier, "Earlier Job", earlierSince, null),
    ]);

    await pass(earlier);
    expect((await read(threadId)).mutualJobs).toEqual([
      row(current, "Current Job", currentSince, null),
      row(earlier, "Earlier Job", earlierSince, "declined"),
    ]);
    expect((await read(await chatOf(stranger))).mutualJobs).toMatchObject([
      { jobId: earlier, state: null },
    ]);

    await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId: current },
      personId: candidate.id,
      startsAt: futureSlotStart(24),
    });
    expect((await read(threadId)).mutualJobs).toMatchObject([{ jobId: earlier }]);

    await deletePerson(t.db, candidate.id);
    expect((await read(threadId)).mutualJobs).toEqual([]);
  });

  it("leaves out a job whose record runs without an interview: its own page ends it", async () => {
    const jobId = await seedJob();
    await mutualOn(jobId, 0);
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    expect((await read(await chatOf())).mutualJobs).toEqual([]);
  });

  it("shows an earlier job of an assignee-only job to its staff alone (ADR-0149)", async () => {
    const hidden = await seedJob({ title: "Hidden Job" });
    await saveJobPeople(t.db, context(), {
      jobId: hidden,
      actorPersonId: employer.id,
      people: { owners: [employer.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: hidden,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });
    const open = await seedJob({ title: "Open Job" });
    await mutualOn(hidden, 0);
    await mutualOn(open, 10);
    const threadId = await chatOf();
    const outsider = await seedStaff("Not On The Job", "admin");
    const titles = async (viewer: Person) =>
      (await read(threadId, viewer)).mutualJobs.map((entry) => entry.jobTitle);
    expect(await titles(employer)).toEqual(["Open Job", "Hidden Job"]);
    expect(await titles(outsider)).toEqual(["Open Job"]);
    // The list's own check, for a caller that names the hidden job itself.
    const named = async (viewer: Person) =>
      (
        await listMutualJobSelections(
          t.db,
          { personId: viewer.id },
          { organizationId, personId: candidate.id, jobIds: [hidden, open] },
        )
      ).map((entry) => entry.jobTitle);
    expect(await named(employer)).toEqual(["Hidden Job", "Open Job"]);
    expect(await named(outsider)).toEqual(["Open Job"]);
  });

  it("says that a withdrawn job waits for the person exactly while an interview proposal is refused for it", async () => {
    const jobId = await seedJob();
    await mutualOn(jobId, 0);
    const threadId = await chatOf();
    const propose = () =>
      proposeConversationInterviewSlot(t.db, context(), {
        topic: { kind: "job", jobId },
        personId: candidate.id,
        startsAt: futureSlotStart(24),
      });
    expect((await read(threadId)).awaitsRenewedInterest).toBe(false);
    await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      { seat: { kind: "job", jobId, personId: candidate.id } },
    );
    expect(await read(threadId)).toMatchObject({
      awaitsRenewedInterest: true,
      mutualJobs: [{ jobId, state: "withdrawn" }],
    });
    await expect(propose()).rejects.toBeInstanceOf(InterestPairNotMutualError);

    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: new Date(Date.now() + 1_000),
    });
    expect((await read(threadId)).awaitsRenewedInterest).toBe(false);
    await propose();
    expect((await read(threadId)).mutualJobs).toEqual([]);
  });

  it("a pass does not wait for the person", async () => {
    const jobId = await seedJob();
    await mutualOn(jobId, 0);
    await pass(jobId);
    expect((await read(await chatOf())).awaitsRenewedInterest).toBe(false);
  });
});

describe("assignee-only jobs and the inbox (ADR-0149)", () => {
  it("a confidential job's thread vanishes from page, status counts, and detail for a non-assignee viewer; person-side and assignee views are untouched", async () => {
    const stranger = await seedStaff("External Staff");
    // `employer` is on the roster from the fixture's beforeEach; this line
    // states the same fact locally and must not fight it.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" })
      .onConflictDoNothing();

    const confidentialJob = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: confidentialJob,
      actorPersonId: employer.id,
      people: { owners: [employer.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialJob,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });
    const { threadId } = await seedThread({ jobId: confidentialJob });
    const { threadId: subjectlessId } = await seedThread({ subjectless: true });

    // The assignee sees both; the non-assignee sees only the subject-less one.
    const forAssignee = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(employer.id),
      limit: 50,
    });
    expect(forAssignee.entries.map((entry) => entry.threadId).sort()).toEqual(
      [threadId, subjectlessId].sort(),
    );
    const forStranger = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(stranger.id),
      limit: 50,
    });
    expect(forStranger.entries.map((entry) => entry.threadId)).toEqual([subjectlessId]);

    // The status histogram derives from the same gated set.
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id))).total,
    ).toBe(2);
    expect(
      (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(stranger.id))).total,
    ).toBe(1);

    // Detail: not-found-equivalent for the stranger, intact for the assignee.
    expect(
      await getEmployerThread(t.db, context(), staffInboxViewer(stranger.id), threadId),
    ).toBeNull();
    expect(
      await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), threadId),
    ).not.toBeNull();
    expect(
      await getEmployerThread(t.db, context(), staffInboxViewer(stranger.id), subjectlessId),
    ).not.toBeNull();
  });
});

// Participants provide names for display. Staff can read a thread without joining it,
// but a job restricted to its assignees also restricts its threads.
describe("organization-wide read scope (ADR-0177)", () => {
  /** A staff member of the organization who holds no `thread_participants` row anywhere. */
  async function seedColleague(): Promise<Person> {
    const colleague = await seedPerson("Colleague Staff");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: colleague.id, role: "member" })
      .onConflictDoNothing();
    return colleague;
  }

  /** The premise these tests rest on, measured rather than assumed. */
  async function participantRole(threadId: string, personId: string): Promise<string | null> {
    const rows = await t.db
      .select({ role: threadParticipants.role })
      .from(threadParticipants)
      .where(
        and(eq(threadParticipants.threadId, threadId), eq(threadParticipants.personId, personId)),
      );
    return rows[0]?.role ?? null;
  }

  /** A job assigned to `employer`, so `setJobAssigneeOnly` has an active owner to accept. */
  async function seedAssignedJob(): Promise<string> {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" })
      .onConflictDoNothing();
    const jobId = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    });
    return jobId;
  }

  it("a nonparticipating colleague sees byte-identical thread details", async () => {
    const colleague = await seedColleague();
    const { threadId } = await seedThread();

    expect(await participantRole(threadId, employer.id)).toBe("employer");
    expect(await participantRole(threadId, colleague.id)).toBeNull();

    const asParticipant = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(employer.id),
      threadId,
    );
    const asColleague = await getEmployerThread(
      t.db,
      context(),
      staffInboxViewer(colleague.id),
      threadId,
    );
    if (asParticipant === null || asColleague === null) throw new Error("detail expected");
    // The ability to speak for the company does not change which messages are visible.
    const { viewerCanReply: participantVoice, ...participantRest } = asParticipant;
    const { viewerCanReply: colleagueVoice, ...colleagueRest } = asColleague;
    expect(colleagueRest).toEqual(participantRest);
    expect(participantVoice).toBe(true);
    expect(colleagueVoice).toBe(false);
  });

  it("lists and counts agree with only the personal assignment indicator varying", async () => {
    const colleague = await seedColleague();
    const { threadId } = await seedThread();
    await tick();
    await seedThread({ subjectless: true });

    const viewerArgs = { limit: 50 } as const;
    expect(
      await listEmployerThreadsPage(t.db, context(), {
        viewer: staffInboxViewer(colleague.id),
        ...viewerArgs,
      }),
    ).toEqual(
      await listEmployerThreadsPage(t.db, context(), {
        viewer: staffInboxViewer(employer.id),
        ...viewerArgs,
      }),
    );
    expect(
      await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(colleague.id)),
    ).toEqual(await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(employer.id)));

    // Assigning one thread moves the pill, and NOTHING else: the scope-bearing
    // numbers stay equal, so "assigned to you" is a view filter, not a fence.
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );
    const forEmployer = await countEmployerThreadsByStatus(
      t.db,
      context(),
      staffInboxViewer(employer.id),
    );
    const forColleague = await countEmployerThreadsByStatus(
      t.db,
      context(),
      staffInboxViewer(colleague.id),
    );
    expect(forEmployer.mine).toBe(1);
    expect(forColleague.mine).toBe(0);
    expect(forColleague.total).toBe(forEmployer.total);
    expect(forColleague.open).toBe(forEmployer.open);
    expect(forColleague.in_progress).toBe(forEmployer.in_progress);
    expect(forColleague.closed).toBe(forEmployer.closed);
  });

  it("returns indistinguishable null results for all four denial reasons", async () => {
    const colleague = await seedColleague();
    const jobId = await seedAssignedJob();
    const { threadId: confidential } = await seedThread({ jobId });
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });
    const { threadId: foreign } = await seedThread({ organizationId: otherOrganizationId });

    const grounds: [string, string][] = [
      ["nonexistent id", crypto.randomUUID()],
      ["a real thread of another organization", foreign],
      ["a malformed id", "not-a-uuid"],
      ["an assignee-only job's thread, viewer is not an assignee", confidential],
    ];
    const answers = await Promise.all(
      grounds.map(async ([label, id]) => [
        label,
        await getEmployerThread(t.db, context(), staffInboxViewer(colleague.id), id),
      ]),
    );
    // One value, one type, one shape — nothing tells the four grounds apart.
    // Labelled so a regression names the ground it broke on.
    expect(answers).toEqual(grounds.map(([label]) => [label, null]));
    // The foreign thread really exists, so the null above is concealment, not absence.
    expect(
      await getEmployerThread(
        t.db,
        { organizationId: otherOrganizationId },
        staffInboxViewer(colleague.id),
        foreign,
      ),
    ).not.toBeNull();
  });
});

/**
 * The membership probe composes the SAME organization + ADR-0149 scope
 * helper as the list, the counts, and the detail. Before it did, a workstate
 * assignment made before the job's `assignee_only` flag was raised kept answering
 * `true` for a staff member who could no longer see the job — the one employer
 * read that was still an existence oracle. These pin the four-surface agreement
 * and the indistinguishability of all four refusal grounds.
 */
describe("assignment checks follow job visibility (ADR-0149)", () => {
  /** A staff member of the organization who is not any job's assignee. */
  async function seedColleague(): Promise<Person> {
    const colleague = await seedPerson("Outside Staff");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: colleague.id, role: "member" })
      .onConflictDoNothing();
    return colleague;
  }

  /** A job owned by `employer`, so `setJobAssigneeOnly` has an active owner to accept. */
  async function seedAssignedJob(): Promise<string> {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" })
      .onConflictDoNothing();
    const jobId = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    });
    return jobId;
  }

  const raiseFlag = async (jobId: string) =>
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });

  it("returns false for a prior assignee who loses job visibility when restrictions start", async () => {
    const colleague = await seedColleague();
    const jobId = await seedAssignedJob();
    const { threadId } = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: colleague.id },
      },
      fixtureWriter(),
    );

    // The premise, measured: the assignment really does make it theirs today.
    expect(
      await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(colleague.id)),
    ).toBe(true);

    await raiseFlag(jobId);

    // The workstate row is untouched — the predicate is evaluated at read time.
    expect(
      await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(colleague.id)),
    ).toBe(false);
    expect(
      first(
        await t.db
          .select({ assignee: threadWorkstates.assigneePersonId })
          .from(threadWorkstates)
          .where(eq(threadWorkstates.threadId, threadId)),
      ).assignee,
    ).toBe(colleague.id);
  });

  it("keeps assignment true for the authorized job assignee", async () => {
    const colleague = await seedColleague();
    const jobId = await seedAssignedJob();
    // AC1's thread is assigned to the colleague, so the assignee would read
    // `false` on it for a reason that predates the gate. A second thread of the
    // SAME job, assigned to the assignee, is the only way to measure the gate.
    const { threadId: colleagues } = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: colleagues,
        patch: { assigneePersonId: colleague.id },
      },
      fixtureWriter(),
    );
    await tick();
    const { threadId: assignees } = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: assignees,
        patch: { assigneePersonId: employer.id },
      },
      fixtureWriter(),
    );

    await raiseFlag(jobId);

    expect(
      await isEmployerThreadMine(t.db, context(), assignees, staffInboxViewer(employer.id)),
    ).toBe(true);
    expect(
      await isEmployerThreadMine(t.db, context(), colleagues, staffInboxViewer(colleague.id)),
    ).toBe(false);
  });

  it("assignment, list, personal count and detail gain or lose visibility together", async () => {
    const colleague = await seedColleague();
    const jobId = await seedAssignedJob();
    const { threadId } = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: colleague.id },
      },
      fixtureWriter(),
    );

    const viewer = staffInboxViewer(colleague.id);
    /** All four employer reads' answer for THIS thread, as one comparable shape. */
    const surfaces = async () => ({
      mine: await isEmployerThreadMine(t.db, context(), threadId, viewer),
      inMinePage: (
        await listEmployerThreadsPage(t.db, context(), {
          viewer,
          limit: 50,
          minePersonId: colleague.id,
        })
      ).entries.some((entry) => entry.threadId === threadId),
      mineCount: (await countEmployerThreadsByStatus(t.db, context(), viewer)).mine,
      hasDetail: (await getEmployerThread(t.db, context(), viewer, threadId)) !== null,
    });

    expect(await surfaces()).toEqual({
      mine: true,
      inMinePage: true,
      mineCount: 1,
      hasDetail: true,
    });

    await raiseFlag(jobId);

    expect(await surfaces()).toEqual({
      mine: false,
      inMinePage: false,
      mineCount: 0,
      hasDetail: false,
    });
  });

  it("returns false without throwing for all four denial reasons", async () => {
    const colleague = await seedColleague();
    const jobId = await seedAssignedJob();
    const { threadId: confidential } = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: confidential,
        patch: { assigneePersonId: colleague.id },
      },
      fixtureWriter(),
    );
    // Measured before the flag: this thread IS the colleague's, so the `false`
    // it returns afterwards is concealment rather than genuine non-membership.
    expect(
      await isEmployerThreadMine(t.db, context(), confidential, staffInboxViewer(colleague.id)),
    ).toBe(true);
    await raiseFlag(jobId);

    // A real thread of the other organization, assigned to the same colleague
    // there — so its `false` below is concealment, not genuine non-membership.
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    const { threadId: foreign } = await seedThread({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });
    await t.db.insert(threadWorkstates).values({
      organizationId: otherOrganizationId,
      threadId: foreign,
      status: "open",
      assigneePersonId: colleague.id,
    });

    const grounds: [string, string][] = [
      ["nonexistent id", crypto.randomUUID()],
      ["a real thread of another organization", foreign],
      ["a malformed id", "not-a-uuid"],
      ["an assignee-only job's thread, viewer is not an assignee", confidential],
    ];
    // Labelled so a regression names the ground it broke on. One value, one
    // type — and every ground RESOLVES, so a throw cannot leak the difference.
    const answers = await Promise.all(
      grounds.map(async ([label, id]) => [
        label,
        await isEmployerThreadMine(t.db, context(), id, staffInboxViewer(colleague.id)),
      ]),
    );
    expect(answers).toEqual(grounds.map(([label]) => [label, false]));

    // The foreign thread really is the colleague's too, read in the scope that can see it.
    expect(
      await isEmployerThreadMine(
        t.db,
        { organizationId: otherOrganizationId },
        foreign,
        staffInboxViewer(colleague.id),
      ),
    ).toBe(true);
  });
});

describe("work state writes follow job visibility (ADR-0149)", () => {
  const NOT_FOUND = {
    reason: "thread_not_found",
    message: "no such thread in this organization",
  };
  const NO_ASSIGNEE = {
    reason: "assignee_not_found",
    message: "no such assignee in this organization",
  };

  async function seedMember(
    name: string,
    role: "member" | "admin" | "evaluator" = "member",
  ): Promise<Person> {
    const person = await seedPerson(name);
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: person.id, role })
      .onConflictDoNothing();
    return person;
  }

  /** A job owned by `employer`, so `setJobAssigneeOnly` has an active owner to accept. */
  async function seedAssignedJob(): Promise<string> {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" })
      .onConflictDoNothing();
    const jobId = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    });
    return jobId;
  }

  const raiseFlag = async (jobId: string) =>
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: employer.id,
    });

  const workstateRows = async () =>
    await t.db
      .select({
        threadId: threadWorkstates.threadId,
        status: threadWorkstates.status,
        assignee: threadWorkstates.assigneePersonId,
      })
      .from(threadWorkstates)
      .orderBy(threadWorkstates.threadId);

  /**
   * One write attempt as ONE comparable value: the refusal's `(reason,
   * message)` pair, or the fact that it wrote. Every ground RESOLVES to a
   * value of the same shape, so no ground can leak through a difference in
   * how it fails.
   */
  const attempt = async (
    threadId: string,
    viewer: { personId: string | null },
    patch: { status?: ThreadWorkStatus; assigneePersonId?: string | null } = {
      status: "in_progress",
    },
  ): Promise<{ wrote: true } | { reason: string; message: string }> => {
    try {
      await saveThreadWorkstate(t.db, context(), { threadId, patch }, viewer);
      return { wrote: true };
    } catch (error) {
      if (error instanceof ThreadWorkstateRefusedError) {
        return { reason: error.reason, message: error.message };
      }
      throw error;
    }
  };

  it("AC2: missing, foreign, malformed and inaccessible thread IDs produce identical reasons and messages without writes", async () => {
    const colleague = await seedMember("Outside Staff");
    const jobId = await seedAssignedJob();
    const { threadId: confidential } = await seedThread({ jobId });
    await raiseFlag(jobId);

    // A REAL thread of the other organization — so its refusal is concealment
    // rather than genuine absence.
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    const { threadId: foreign } = await seedThread({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });

    const grounds: [string, string][] = [
      ["nonexistent id", crypto.randomUUID()],
      ["a real thread of another organization", foreign],
      ["a malformed id", "not-a-uuid"],
      ["an assignee-only job's thread, writer is not an assignee", confidential],
    ];
    const before = await workstateRows();
    // Labelled so a regression names the ground it broke on; ONE toEqual fixes
    // the agreement of all four at once.
    const answers = await Promise.all(
      grounds.map(async ([label, id]) => [
        label,
        await attempt(id, staffInboxViewer(colleague.id)),
      ]),
    );
    expect(answers).toEqual(grounds.map(([label]) => [label, NOT_FOUND]));
    expect(await workstateRows()).toEqual(before);
  });

  it("AC3: rejects unauthorized writes regardless of whether assignment precedes restriction", async () => {
    const colleague = await seedMember("Outside Staff");
    const jobId = await seedAssignedJob();

    // Order A: the workstate row exists BEFORE the flag is raised.
    const { threadId: assignedFirst } = await seedThread({ jobId });
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: assignedFirst, patch: { assigneePersonId: colleague.id } },
      staffInboxViewer(colleague.id),
    );
    // Order B: a thread that gets its FIRST workstate write after the flag.
    const { threadId: flagFirst } = await seedThread({ jobId });
    await raiseFlag(jobId);

    const before = await workstateRows();
    expect([
      await attempt(assignedFirst, staffInboxViewer(colleague.id), { status: "closed" }),
      await attempt(flagFirst, staffInboxViewer(colleague.id), {
        assigneePersonId: colleague.id,
      }),
    ]).toEqual([NOT_FOUND, NOT_FOUND]);
    // The pre-flag row survives untouched — the predicate is a write prologue,
    // not a cleanup (the read side already neutralizes the stale row).
    expect(await workstateRows()).toEqual(before);
  });

  it("AC4: permits job assignees and fallback administrators when no active assignee remains", async () => {
    const jobId = await seedAssignedJob();
    const { threadId } = await seedThread({ jobId });
    await raiseFlag(jobId);

    expect(await attempt(threadId, staffInboxViewer(employer.id))).toEqual({ wrote: true });

    // Escheat: the only assignee leaves the organization, and an active admin
    // becomes the sole remaining door (ADR-0149's third arm).
    const admin = await seedMember("Admin Staff", "admin");
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, employer.id),
        ),
      );
    expect(await attempt(threadId, staffInboxViewer(admin.id), { status: "closed" })).toEqual({
      wrote: true,
    });
  });

  it("AC4: denies an unassigned administrator while an active assignee remains", async () => {
    const jobId = await seedAssignedJob();
    const { threadId } = await seedThread({ jobId });
    await raiseFlag(jobId);
    // `employer` is still an active assignee, so escheat has not opened. An
    // admin is NOT a pass condition on its own (ADR-0149: role != capability);
    // without this the escheat case above could pass for the wrong reason.
    const admin = await seedMember("Admin Staff", "admin");
    expect(await attempt(threadId, staffInboxViewer(admin.id))).toEqual(NOT_FOUND);
  });

  it("AC5: preserves writes on person and subjectless threads regardless of the flag", async () => {
    const colleague = await seedMember("Outside Staff");
    const jobId = await seedAssignedJob();
    await raiseFlag(jobId);

    const { threadId: subjectless } = await seedThread({ subjectless: true });
    const personThread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "person", ref: candidate.id },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });

    expect([
      await attempt(subjectless, staffInboxViewer(colleague.id)),
      await attempt(personThread.id, staffInboxViewer(colleague.id)),
    ]).toEqual([{ wrote: true }, { wrote: true }]);
  });

  it("AC6: credentials with null personId cannot write hidden jobs but retain unrestricted access", async () => {
    const jobId = await seedAssignedJob();
    const { threadId: confidential } = await seedThread({ jobId });
    const { threadId: ordinary } = await seedThread();
    await raiseFlag(jobId);

    // Not a new policy: ADR-0149 gives an unbound credential only the
    // not-confidential arm, and names write prologues among the surfaces a
    // non-assignee's reference resolves not-found-equivalent on.
    expect([
      await attempt(confidential, staffInboxViewer(null)),
      await attempt(ordinary, staffInboxViewer(null)),
    ]).toEqual([NOT_FOUND, { wrote: true }]);
  });

  it("AC7: returns assignee_not_found for another organization's person and accepts local members including evaluators", async () => {
    const { threadId } = await seedThread();
    const foreign = await seedPerson("Company B Employee");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: foreign.id, role: "member" });
    const evaluator = await seedMember("Reviewer Staff", "evaluator");

    // Measured, not assumed: the rejected person really EXISTS. The old check
    // asked `persons` alone, which carries no organization column, so this row
    // was accepted and filed an assignment nothing could ever route to.
    expect(
      first(await t.db.select({ id: persons.id }).from(persons).where(eq(persons.id, foreign.id)))
        .id,
    ).toBe(foreign.id);

    expect([
      await attempt(threadId, fixtureWriter(), { assigneePersonId: foreign.id }),
      await attempt(threadId, fixtureWriter(), { assigneePersonId: crypto.randomUUID() }),
      await attempt(threadId, fixtureWriter(), { assigneePersonId: "not-a-uuid" }),
      await attempt(threadId, fixtureWriter(), { assigneePersonId: evaluator.id }),
    ]).toEqual([NO_ASSIGNEE, NO_ASSIGNEE, NO_ASSIGNEE, { wrote: true }]);
  });

  it("R4a: permits assignment to a current member even without job visibility", async () => {
    const colleague = await seedMember("Outside Staff");
    const jobId = await seedAssignedJob();
    const { threadId } = await seedThread({ jobId });
    await raiseFlag(jobId);

    // The WRITER sees the job (they are its assignee); the ASSIGNEE does not.
    // Assignee visibility is not this identity seam's axis — the notification
    // side closes that separately.
    expect(
      await attempt(threadId, staffInboxViewer(employer.id), {
        assigneePersonId: colleague.id,
      }),
    ).toEqual({ wrote: true });
  });
});

describe("employers read the same proposal groups", () => {
  // The engine's eligibility predicate admits the person only with profile
  // material, a desired location and an intention — the proposal's own gate
  // (`cannot_propose`).
  beforeEach(async () => {
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume,
          work: [{ name: "Acme", position: "Developer", provenance: "provided" as const }],
          desiredLocations: ["JP-13"],
          mobility: "open_to_move",
          openToWork: true,
        },
      })
      .where(eq(persons.id, candidate.id));
  });
  it("excludes proposals before chat creation, mirrors later candidate groups and returns an empty list after candidate deletion", async () => {
    const jobA = await seedJob({ title: "Job A" });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: jobA,
      // The pair's stream appends in order: the verb, then the birth
      // proposal, both before the chat's own clock.
      occurredAt: new Date(Date.now() - 120_000),
    });
    const born = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobA],
      occurredAt: new Date(Date.now() - 60_000),
    });
    const threadId = born.openedThread?.id;
    if (threadId === undefined) throw new Error("expected the proposal to open the chat");
    const read = async () =>
      await getEmployerThread(t.db, context(), staffInboxViewer(employer.id), threadId);
    expect((await read())?.proposals).toEqual([]);

    const bornAt = first(
      await t.db
        .select({ createdAt: threads.createdAt })
        .from(threads)
        .where(eq(threads.id, threadId)),
    ).createdAt;
    const jobB = await seedJob({ title: "Job B" });
    await tick();
    const at = new Date(bornAt.getTime() + 1);
    const later = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobB],
      terms: true,
      occurredAt: at,
    });
    const employerSide = (await read())?.proposals;
    expect(employerSide).toEqual([
      {
        occurredAt: at,
        actor: { personId: employer.id, name: employer.name },
        jobs: [{ jobId: jobB, interestId: later.jobs[0]?.interestId, title: "Job B" }],
        terms: { agreementId: later.terms?.agreementId },
        open: true,
        termsOpen: true,
      },
    ]);
    // Parity: the candidate's room reads the very same bundles.
    const candidateSide = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(candidateSide?.proposals).toEqual(employerSide);

    await deletePerson(t.db, candidate.id);
    const erased = await read();
    expect(erased?.candidatePersonId).toBeNull();
    expect(erased?.proposals).toEqual([]);
  });
});

describe("conversation proposals include only jobs visible to the staff reader (ADR-0149)", () => {
  let assignee: Person;
  let member: Person;
  let threadId: string;
  let bornAt: Date;

  beforeEach(async () => {
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume,
          work: [{ name: "Acme", position: "Developer", provenance: "provided" as const }],
          desiredLocations: ["JP-13"],
          mobility: "open_to_move",
          openToWork: true,
        },
      })
      .where(eq(persons.id, candidate.id));
    assignee = await seedStaff("Assigned Employee");
    member = await seedStaff("Unassigned Employee");
    // The chat is born on a job the whole staff reads.
    const openJob = await seedJob({ title: "Open job" });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: openJob,
      occurredAt: new Date(Date.now() - 120_000),
    });
    const born = await proposeJobs(t.db, context(), {
      actorToken: assignee.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [openJob],
      viewer: staffInboxViewer(assignee.id),
      occurredAt: new Date(Date.now() - 60_000),
    });
    if (born.openedThread === undefined) throw new Error("expected the proposal to open the chat");
    threadId = born.openedThread.id;
    bornAt = first(
      await t.db
        .select({ createdAt: threads.createdAt })
        .from(threads)
        .where(eq(threads.id, threadId)),
    ).createdAt;
    await tick();
  });

  /** A job only `assignee` is assigned to, read by its assignees alone. */
  async function seedAssigneeOnlyJob(title: string): Promise<string> {
    const jobId = await seedJob({ title });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: assignee.id,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    return jobId;
  }

  /** The assignee's proposal at the chat's birth + `offsetMs`. */
  async function propose(offsetMs: number, jobIds: string[], terms = false) {
    const at = new Date(bornAt.getTime() + offsetMs);
    const written = await proposeJobs(t.db, context(), {
      actorToken: assignee.subjectToken,
      personToken: candidate.subjectToken,
      jobIds,
      ...(terms && { terms: true }),
      viewer: staffInboxViewer(assignee.id),
      occurredAt: at,
    });
    return { at, written };
  }

  const proposalsFor = async (personId: string | null) =>
    (await getEmployerThread(t.db, context(), staffInboxViewer(personId), threadId))?.proposals;

  /** The readers the assignee-only job does not exist for: a member, the admin while an assignee remains, a person-less caller. */
  const others = () => [member.id, employer.id, null];

  const actor = () => ({ personId: assignee.id, name: assignee.name });

  it("omits hidden-only proposals and keeps only visible jobs or independent terms in mixed groups while assignees see everything", async () => {
    const before = await Promise.all(others().map(proposalsFor));
    expect(before).toEqual([[], [], []]);

    const hiddenAlone = await seedAssigneeOnlyJob("Assigned A");
    const alone = await propose(1, [hiddenAlone]);
    expect(await Promise.all(others().map(proposalsFor))).toEqual(before);

    const hiddenMixed = await seedAssigneeOnlyJob("Assigned B");
    const visible = await seedJob({ title: "Visible" });
    const mixed = await propose(2, [hiddenMixed, visible]);
    const visibleRow = {
      jobId: visible,
      interestId: mixed.written.jobs.find((job) => job.jobId === visible)?.interestId,
      title: "Visible",
    };
    const mixedForOthers = {
      occurredAt: mixed.at,
      actor: actor(),
      jobs: [visibleRow],
      terms: null,
      open: true,
      termsOpen: false,
    };
    for (const reader of others()) expect(await proposalsFor(reader)).toEqual([mixedForOthers]);

    const hiddenWithTerms = await seedAssigneeOnlyJob("Assigned C");
    const withTerms = await propose(3, [hiddenWithTerms], true);
    const terms = { agreementId: withTerms.written.terms?.agreementId };
    const termsForOthers = {
      occurredAt: withTerms.at,
      actor: actor(),
      jobs: [],
      terms,
      open: true,
      termsOpen: true,
    };
    for (const reader of others()) {
      expect(await proposalsFor(reader)).toEqual([mixedForOthers, termsForOthers]);
    }

    // The assignee reads every row of the three proposals.
    expect(await proposalsFor(assignee.id)).toEqual([
      {
        occurredAt: alone.at,
        actor: actor(),
        jobs: [
          {
            jobId: hiddenAlone,
            interestId: alone.written.jobs[0]?.interestId,
            title: "Assigned A",
          },
        ],
        terms: null,
        open: true,
        termsOpen: false,
      },
      {
        occurredAt: mixed.at,
        actor: actor(),
        jobs: [
          {
            jobId: hiddenMixed,
            interestId: mixed.written.jobs.find((job) => job.jobId === hiddenMixed)?.interestId,
            title: "Assigned B",
          },
          visibleRow,
        ],
        terms: null,
        open: true,
        termsOpen: false,
      },
      {
        occurredAt: withTerms.at,
        actor: actor(),
        jobs: [
          {
            jobId: hiddenWithTerms,
            interestId: withTerms.written.jobs[0]?.interestId,
            title: "Assigned C",
          },
        ],
        terms,
        open: true,
        termsOpen: true,
      },
    ]);
  });

  it("computes pending replies from the remaining visible entries", async () => {
    const hiddenMixed = await seedAssigneeOnlyJob("Assigned B");
    const visible = await seedJob({ title: "Visible" });
    await propose(1, [hiddenMixed, visible]);
    const hiddenWithTerms = await seedAssigneeOnlyJob("Assigned C");
    const withTerms = await propose(2, [hiddenWithTerms], true);
    await tick();

    // The person answers the rows the whole staff reads; the assignee-only
    // jobs' rows still wait.
    expect(await passMatchCard(t.db, { personId: candidate.id, jobId: visible })).toMatchObject({
      proposalPassed: true,
    });
    await answerProposal(t.db, {
      personToken: candidate.subjectToken,
      organizationId,
      agreementId: withTerms.written.terms?.agreementId as string,
      answer: "pass",
    });

    const flags = async (personId: string | null) =>
      (await proposalsFor(personId))?.map((bundle) => [bundle.open, bundle.termsOpen]);
    expect(await flags(assignee.id)).toEqual([
      [true, false],
      [true, false],
    ]);
    for (const reader of others()) {
      expect(await flags(reader)).toEqual([
        [false, false],
        [false, false],
      ]);
    }
  });

  it("administrators inherit the departing assignee's rows without changing other readers' responses", async () => {
    const hidden = await seedAssigneeOnlyJob("Assigned A");
    const visible = await seedJob({ title: "Visible" });
    await propose(1, [hidden]);
    await propose(2, [visible]);
    const asAssignee = await proposalsFor(assignee.id);
    expect(asAssignee?.map((bundle) => bundle.jobs.map((job) => job.title))).toEqual([
      ["Assigned A"],
      ["Visible"],
    ]);
    const memberBefore = await proposalsFor(member.id);
    const unboundBefore = await proposalsFor(null);
    expect(await proposalsFor(employer.id)).toEqual(memberBefore);

    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, assignee.id),
        ),
      );

    expect(await proposalsFor(employer.id)).toEqual(asAssignee);
    expect(await proposalsFor(member.id)).toEqual(memberBefore);
    expect(await proposalsFor(null)).toEqual(unboundBefore);
  });

  it("closed chats retain viewer-specific rows, deleted jobs leave untitled proposals and deleted candidates leave empty lists", async () => {
    const hidden = await seedAssigneeOnlyJob("Assigned A");
    const visible = await seedJob({ title: "Visible" });
    const gone = await seedJob({ title: "Gone" });
    await propose(1, [hidden]);
    await propose(2, [visible]);
    const third = await propose(3, [gone]);
    const readers = () => [assignee.id, ...others()];
    const open = await Promise.all(readers().map(proposalsFor));
    expect(open.map((rows) => rows?.length)).toEqual([3, 2, 2, 2]);

    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    expect(await Promise.all(readers().map(proposalsFor))).toEqual(open);

    await t.db.delete(jobs).where(eq(jobs.id, gone));
    for (const reader of readers()) {
      expect((await proposalsFor(reader))?.at(-1)?.jobs).toEqual([
        { jobId: gone, interestId: third.written.jobs[0]?.interestId, title: null },
      ]);
    }

    await deletePerson(t.db, candidate.id);
    expect(await Promise.all(readers().map(proposalsFor))).toEqual([[], [], [], []]);
  });
});

describe("assigns job-independent chats to the agreement recorder without an assignee", () => {
  /** A terms-only proposal by `recorder`, answered interested, then the candidate returns the ball. */
  async function seedJoblessReply(recorder: Person): Promise<string> {
    const job = await seedJob({ title: "Any Role" });
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId: job });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: recorder.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
    });
    const answered = await answerProposal(t.db, {
      personToken: candidate.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const threadId = answered.threadId as string;
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "One question about the terms.",
      },
      "candidate",
    );
    return threadId;
  }

  /** The three reads of ONE predicate, for one viewer. */
  async function mineReadings(viewer: Person, threadId: string) {
    const page = await listEmployerThreadsPage(t.db, context(), {
      viewer: staffInboxViewer(viewer.id),
      limit: 50,
      minePersonId: viewer.id,
    });
    const counts = await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(viewer.id));
    return {
      page: page.entries.map((entry) => entry.threadId),
      mine: counts.mine,
      isMine: await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(viewer.id)),
    };
  }

  it("the page, the count and the probe agree: true for the recorder, false for a colleague — and an assignment hands it over", async () => {
    const recorder = await seedStaff("Proposing Person");
    const colleague = await seedStaff("Other Handler");
    const threadId = await seedJoblessReply(recorder);
    // The reproduced state: NO workstate row (zero-fill open, unassigned).
    expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);

    expect(await mineReadings(recorder, threadId)).toEqual({
      page: [threadId],
      mine: 1,
      isMine: true,
    });
    expect(await mineReadings(colleague, threadId)).toEqual({ page: [], mine: 0, isMine: false });

    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { assigneePersonId: colleague.id } },
      fixtureWriter(),
    );
    expect(await mineReadings(colleague, threadId)).toEqual({
      page: [threadId],
      mine: 1,
      isMine: true,
    });
    expect(await mineReadings(recorder, threadId)).toEqual({ page: [], mine: 0, isMine: false });
  });
});

/**
 * ADR-0149 / ADR-0229: a chat whose topic is the agreed terms is
 * read by the staff who can read the job the chat last had as a topic. The
 * page, the counts, the detail, the mine probe and the workstate write all
 * ride the one thread→job expression, so they move together.
 */
describe("restricts agreed-terms conversations to readers of the original job (ADR-0149, ADR-0229)", () => {
  /** The job's one assignee, an outside member, and `employer` — an admin who is not on the job. */
  let assignee: Person;
  let outsider: Person;

  /** A job owned by `assignee`; its chat with a fresh candidate, the terms recorded there and answered proceed. */
  async function seedAgreedChatOnJob(
    name: string,
    assigneeOnly: boolean,
  ): Promise<{ threadId: string; jobId: string }> {
    const person = await seedPerson(name);
    const jobId = await seedJob({ title: name });
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
    if (assigneeOnly) {
      await setJobAssigneeOnly(t.db, context(), {
        jobId,
        assigneeOnly: true,
        actorPersonId: assignee.id,
      });
    }
    const { threadId } = await seedThread({
      jobId,
      candidateId: person.id,
      employerId: assignee.id,
    });
    const recorded = await recordAgreement(t.db, context(), {
      actorPersonId: assignee.id,
      threadId,
    });
    const answered = await answerAgreement(t.db, {
      personToken: person.subjectToken,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    expect(answered.topicSwitched).toBe(true);
    return { threadId, jobId };
  }

  /** Every read of the one scope, for one viewer, as one comparable value. */
  async function readings(personId: string | null, threadId: string) {
    const viewer = staffInboxViewer(personId);
    const page = await listEmployerThreadsPage(t.db, context(), { viewer, limit: 50 });
    return {
      listed: page.entries.some((entry) => entry.threadId === threadId),
      total: (await countEmployerThreadsByStatus(t.db, context(), viewer)).total,
      detail: (await getEmployerThread(t.db, context(), viewer, threadId)) !== null,
      // The probe serves a person; a caller bound to nobody has no "mine".
      mine:
        personId === null
          ? false
          : await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(personId)),
    };
  }

  beforeEach(async () => {
    assignee = await seedStaff("Job Assignee");
    outsider = await seedStaff("Outside Staff");
  });

  it("lists, counts, details and assignment checks hide the chat from unassigned staff, administrators with active assignees and unbound callers", async () => {
    const hidden = await seedAgreedChatOnJob("Private Job Candidate", true);
    const open = await seedAgreedChatOnJob("Public Job Candidate", false);
    // A chat assignment alone does not give access to the job.
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: hidden.threadId, patch: { assigneePersonId: outsider.id } },
      staffInboxViewer(assignee.id),
    );
    const topic = first(
      await t.db
        .select({ kind: threads.subjectKind })
        .from(threads)
        .where(eq(threads.id, hidden.threadId)),
    );
    expect(topic.kind).toBe("agreement");

    expect(await readings(assignee.id, hidden.threadId)).toEqual({
      listed: true,
      total: 2,
      detail: true,
      mine: false,
    });
    const absent = { listed: false, total: 1, detail: false, mine: false };
    expect(await readings(outsider.id, hidden.threadId)).toEqual(absent);
    expect(await readings(employer.id, hidden.threadId)).toEqual(absent);
    expect(await readings(null, hidden.threadId)).toEqual(absent);
    // The same absence a thread nothing holds reads as.
    expect(await readings(outsider.id, "00000000-0000-4000-8000-000000000000")).toEqual(absent);

    // Terms agreed in a chat about a job everyone sees stay with everyone.
    for (const personId of [assignee.id, outsider.id, employer.id]) {
      expect(await readings(personId, open.threadId)).toMatchObject({ listed: true, detail: true });
    }
    expect(await readings(null, open.threadId)).toMatchObject({ listed: true, detail: true });
  });

  it("administrators inherit assignee access when no assignees remain", async () => {
    const hidden = await seedAgreedChatOnJob("Private Job Candidate", true);
    expect(await readings(employer.id, hidden.threadId)).toMatchObject({
      listed: false,
      detail: false,
    });
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, assignee.id),
        ),
      );
    expect(await readings(employer.id, hidden.threadId)).toMatchObject({
      listed: true,
      total: 1,
      detail: true,
    });
    expect(await readings(outsider.id, hidden.threadId)).toMatchObject({
      listed: false,
      total: 0,
      detail: false,
    });
  });

  it("rejects unauthorized work state writes with thread_not_found and no changes", async () => {
    const hidden = await seedAgreedChatOnJob("Private Job Candidate", true);
    const rows = async () =>
      await t.db
        .select({
          threadId: threadWorkstates.threadId,
          status: threadWorkstates.status,
          assignee: threadWorkstates.assigneePersonId,
        })
        .from(threadWorkstates);
    const before = await rows();
    for (const personId of [outsider.id, employer.id, null]) {
      const refusal = await saveThreadWorkstate(
        t.db,
        context(),
        { threadId: hidden.threadId, patch: { status: "in_progress" } },
        staffInboxViewer(personId),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(ThreadWorkstateRefusedError);
      expect((refusal as ThreadWorkstateRefusedError).reason).toBe("thread_not_found");
    }
    expect(await rows()).toEqual(before);

    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: hidden.threadId, patch: { status: "in_progress" } },
      staffInboxViewer(assignee.id),
    );
    expect((await rows()).map((row) => row.status)).toEqual(["in_progress"]);
  });
});

describe("staff read only conversation periods whose job topic they can access (ADR-0149, ADR-0177)", () => {
  /** The staff of both jobs, a member on neither, and `employer` — an admin on neither. */
  let assignee: Person;
  let member: Person;
  let openJob: string;
  let assignedJob: string;

  const OPEN_TITLE = "Open role";
  const ASSIGNED_TITLE = "Assigned role";

  /** The readers the assigned job does not exist for: a member, the admin while an assignee remains, a person-less caller. */
  const others = () => [member.id, employer.id, null];

  beforeEach(async () => {
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume,
          work: [{ name: "Acme", position: "Developer", provenance: "provided" as const }],
          desiredLocations: ["JP-13"],
          mobility: "open_to_move",
          openToWork: true,
        },
      })
      .where(eq(persons.id, candidate.id));
    assignee = await seedStaff("Job Assignee");
    member = await seedStaff("Outside Staff");
    openJob = await seedJob({ title: OPEN_TITLE });
    assignedJob = await seedJob({ title: ASSIGNED_TITLE });
    for (const jobId of [openJob, assignedJob]) {
      await saveJobPeople(t.db, context(), {
        jobId,
        actorPersonId: null,
        people: { owners: [assignee.id], interviewers: [] },
      });
    }
    await setJobAssigneeOnly(t.db, context(), {
      jobId: assignedJob,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
  });

  async function say(
    threadId: string,
    sender: Person,
    side: "candidate" | "employer",
    body: string,
  ) {
    await tick();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: sender.id,
        body,
      },
      side,
    );
  }

  async function turnTo(threadId: string, jobId: string) {
    await tick();
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: jobId } });
  }

  /** A chat on `first` with one line from each side, turned to `second`. */
  async function seedTurnedChat(first: string, second: string, person = candidate) {
    const { threadId } = await seedThread({
      jobId: first,
      candidateId: person.id,
      employerId: assignee.id,
      pitch: "before: company",
    });
    await say(threadId, person, "candidate", "before: candidate");
    await turnTo(threadId, second);
    return threadId;
  }

  /** Every read of the chat for one viewer, as one comparable value. */
  async function reading(personId: string | null, threadId: string) {
    const viewer = staffInboxViewer(personId);
    const page = await listEmployerThreadsPage(t.db, context(), { viewer, limit: 50 });
    const counts = await countEmployerThreadsByStatus(t.db, context(), viewer);
    const record = await readEmployerThreadRecord(t.db, context(), viewer, threadId);
    return {
      order: page.entries.map((entry) => entry.threadId),
      entry: page.entries.find((entry) => entry.threadId === threadId) ?? null,
      counts,
      record,
      acting: await getEmployerThread(t.db, context(), viewer, threadId),
      mine:
        personId === null
          ? false
          : await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(personId)),
    };
  }

  const bodies = (record: Awaited<ReturnType<typeof reading>>["record"]) =>
    record?.thread.messages.map((message) => message.body);

  it("moving to a hidden job preserves earlier history in lists, counts and details without exposing the new job or messages", async () => {
    const threadId = await seedTurnedChat(openJob, assignedJob);
    await say(threadId, candidate, "candidate", "after: candidate");
    await say(threadId, assignee, "employer", "after: company");

    for (const personId of others()) {
      const read = await reading(personId, threadId);
      expect(read.counts.total).toBe(1);
      expect(read.entry).not.toBeNull();
      expect(bodies(read.record)).toEqual(["before: company", "before: candidate"]);
      expect(read.record?.readsCurrentTopic).toBe(false);
      expect(read.record?.thread).toMatchObject({
        jobId: openJob,
        jobTitle: OPEN_TITLE,
        messageCount: 2,
        snippet: "before: candidate",
        earlierTopics: [],
        viewerCanReply: false,
      });
      expect(topicJobId(read.record?.thread.topic ?? null)).toBe(openJob);
      expect(topicJobId(read.record?.thread.birthTopic ?? null)).toBe(openJob);
      expect(read.entry).toMatchObject({ jobId: openJob, messageCount: 2, earlierTopics: [] });
      // The read every write checks first does not return a record.
      expect(read.acting).toBeNull();
      expect(read.mine).toBe(false);
      const answer = JSON.stringify([read.entry, read.record]);
      for (const absent of [assignedJob, ASSIGNED_TITLE, "after:"]) {
        expect(answer).not.toContain(absent);
      }
    }
  });

  it("freezes historical threads as completed and unassigned despite later messages, assignments, state changes or proposal requests", async () => {
    const other = await seedPerson("Different Candidate");
    const neighbour = await seedThread({
      jobId: openJob,
      candidateId: other.id,
      employerId: assignee.id,
    });
    const threadId = await seedTurnedChat(openJob, assignedJob);
    const fixed = await Promise.all(others().map((personId) => reading(personId, threadId)));
    for (const read of fixed) {
      expect(read.entry?.workstate).toEqual({
        status: "closed",
        assigneePersonId: null,
        assigneeName: null,
      });
      expect(read.counts).toMatchObject({ total: 2, open: 1, closed: 1, mine: 0 });
      expect(read.entry?.proposalRequestedAt).toBeNull();
    }

    await say(threadId, candidate, "candidate", "after: candidate");
    await say(threadId, assignee, "employer", "after: company");
    // The current topic's staff triage the chat and hand it to someone who does not read it.
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { status: "in_progress", assigneePersonId: member.id } },
      staffInboxViewer(assignee.id),
    );
    await requestProposal(t.db, { personId: candidate.id, threadId });
    await say(threadId, candidate, "candidate", "after: candidate again");

    expect(await Promise.all(others().map((personId) => reading(personId, threadId)))).toEqual(
      fixed,
    );
    // Filters place the record under completed and outside everyone's assignments.
    const page = (input: { status?: ThreadWorkStatus; minePersonId?: string }) =>
      listEmployerThreadsPage(t.db, context(), {
        viewer: staffInboxViewer(member.id),
        limit: 50,
        ...input,
      }).then((result) => result.entries.map((entry) => entry.threadId));
    expect(await page({ status: "closed" })).toEqual([threadId]);
    expect(await page({ status: "in_progress" })).toEqual([]);
    expect(await page({ minePersonId: member.id })).toEqual([]);

    // The staff of the current topic read the live chat, first in the list.
    const live = await reading(assignee.id, threadId);
    expect(live.order).toEqual([threadId, neighbour.threadId]);
    expect(live.entry?.workstate).toMatchObject({
      status: "in_progress",
      assigneePersonId: member.id,
    });
    expect(live.entry?.proposalRequestedAt).not.toBeNull();
    expect(live.counts).toMatchObject({ total: 2, open: 1, in_progress: 1, closed: 0 });
  });

  it("moving to a visible job starts readable history at the new topic", async () => {
    const threadId = await seedTurnedChat(assignedJob, openJob);
    await say(threadId, candidate, "candidate", "after: candidate");
    const turnedAt = first(
      await t.db
        .select({ openedAt: threadTopics.openedAt })
        .from(threadTopics)
        .where(and(eq(threadTopics.threadId, threadId), eq(threadTopics.ref, openJob))),
    ).openedAt;

    for (const personId of others()) {
      const read = await reading(personId, threadId);
      expect(bodies(read.record)).toEqual(["after: candidate"]);
      expect(read.record?.readsCurrentTopic).toBe(true);
      expect(read.acting).toEqual(read.record?.thread);
      expect(read.record?.thread).toMatchObject({
        jobId: openJob,
        messageCount: 1,
        earlierTopics: [],
        receivedAt: turnedAt,
      });
      expect(topicJobId(read.record?.thread.birthTopic ?? null)).toBe(openJob);
      expect(read.entry).toMatchObject({
        messageCount: 1,
        snippet: "after: candidate",
        earlierTopics: [],
        receivedAt: turnedAt,
      });
      const answer = JSON.stringify([read.entry, read.record]);
      for (const absent of [assignedJob, ASSIGNED_TITLE, "before:"]) {
        expect(answer).not.toContain(absent);
      }
    }
    // A reader of the current topic triages the chat as before.
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { status: "in_progress" } },
      staffInboxViewer(member.id),
    );
    expect((await reading(member.id, threadId)).entry?.workstate.status).toBe("in_progress");
  });

  it("assignees and fallback administrators see the complete conversation in either direction", async () => {
    const forward = await seedTurnedChat(openJob, assignedJob);
    await say(forward, candidate, "candidate", "after: candidate");
    const returning = await seedPerson("Returning Applicant");
    const backward = await seedTurnedChat(assignedJob, openJob, returning);
    await say(backward, returning, "candidate", "after: candidate");

    const whole = async (personId: string) => {
      for (const [threadId, current, earlier] of [
        [forward, assignedJob, openJob],
        [backward, openJob, assignedJob],
      ] as const) {
        const read = await reading(personId, threadId);
        expect(bodies(read.record)).toEqual([
          "before: company",
          "before: candidate",
          "after: candidate",
        ]);
        expect(read.record?.readsCurrentTopic).toBe(true);
        expect(read.acting).toEqual(read.record?.thread);
        expect(read.record?.thread.jobId).toBe(current);
        expect(read.record?.thread.earlierTopics.map((topic) => topicJobId(topic))).toEqual([
          earlier,
        ]);
        expect(read.entry?.workstate.status).toBe("open");
        expect(read.counts).toMatchObject({ total: 2, open: 2 });
      }
    };
    await whole(assignee.id);
    expect((await reading(employer.id, forward)).record?.readsCurrentTopic).toBe(false);
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, assignee.id),
        ),
      );
    await whole(employer.id);
    expect(bodies((await reading(member.id, forward)).record)).toEqual([
      "before: company",
      "before: candidate",
    ]);
  });

  it("hides threads without visible periods and joins visible intervals across hidden periods", async () => {
    const hidden = await seedThread({
      jobId: assignedJob,
      candidateId: candidate.id,
      employerId: assignee.id,
    });
    const visitor = await seedPerson("Moving Candidate");
    const threadId = await seedTurnedChat(openJob, assignedJob, visitor);
    await say(threadId, visitor, "candidate", "between: candidate");
    await turnTo(threadId, openJob);
    await say(threadId, visitor, "candidate", "after: candidate");

    for (const personId of others()) {
      const absent = await reading(personId, hidden.threadId);
      expect(absent).toMatchObject({ entry: null, record: null, acting: null, mine: false });
      expect(absent.counts.total).toBe(1);
      const read = await reading(personId, threadId);
      expect(bodies(read.record)).toEqual([
        "before: company",
        "before: candidate",
        "after: candidate",
      ]);
      expect(read.record?.readsCurrentTopic).toBe(true);
      // One topic, read twice: nothing names the period between, and the
      // topic stands as opened when the chat was born.
      expect(read.record?.thread.earlierTopics).toEqual([]);
      expect(read.record?.thread.topic).toEqual(read.record?.thread.birthTopic);
      expect(read.record?.thread.topic?.openedAt).toEqual(read.record?.thread.receivedAt);
      expect(read.record?.thread.messageCount).toBe(3);
      expect(JSON.stringify(read)).not.toContain("between:");
      expect(JSON.stringify(read)).not.toContain(assignedJob);
    }
  });

  it("pending reply decisions and counts require visibility at message time and exclude other restricted topics from job rooms and lists", async () => {
    // The open job is the member's to answer on; the assigned job is not theirs to read.
    await saveJobPeople(t.db, context(), {
      jobId: openJob,
      actorPersonId: null,
      people: { owners: [assignee.id, member.id], interviewers: [] },
    });
    const threadId = await seedTurnedChat(assignedJob, openJob);
    const turn = async (personId: string) => ({
      decisions: (await listEmployerDecisionsPage(t.db, context(), { personId })).entries.map(
        (entry) => entry.kind,
      ),
      count: await countOpenDecisionsFor(t.db, context(), personId),
      detail:
        (await getEmployerDecisionDetail(t.db, context(), {
          kind: "reply",
          ref: threadId,
          viewerPersonId: personId,
        })) !== null,
      pending: (await progressStatesFor(t.db, context(), [candidate.id], { personId })).get(
        candidate.id,
      )?.decisionPending,
      mine: (await countEmployerThreadsByStatus(t.db, context(), staffInboxViewer(personId))).mine,
      isMine: await isEmployerThreadMine(t.db, context(), threadId, staffInboxViewer(personId)),
    });
    /** The open job's own faces, which answer whoever opened the job. */
    const room = async () => ({
      listed: (await listEmployerDecisionsForJob(t.db, context(), { jobId: openJob })).entries.map(
        (entry) => entry.kind,
      ),
      count: await countOpenDecisionsForJob(t.db, context(), openJob),
      board: (await listJobLedgerRows(t.db, context(), staffInboxViewer(member.id))).find(
        (row) => row.jobId === openJob,
      )?.hasPendingDecisions,
    });
    const nobodys = {
      decisions: [],
      count: 0,
      detail: false,
      pending: false,
      mine: 0,
      isMine: false,
    };
    const theirs = {
      decisions: ["reply"],
      count: 1,
      detail: true,
      pending: true,
      mine: 1,
      isMine: true,
    };
    // The candidate's line was written before the chat turned.
    expect(await turn(member.id)).toEqual(nobodys);
    expect(await turn(assignee.id)).toEqual(theirs);
    expect(await room()).toEqual({ listed: [], count: 0, board: false });
    expect(
      JSON.stringify(await listEmployerDecisionsForJob(t.db, context(), { jobId: openJob })),
    ).not.toContain("before:");

    await say(threadId, candidate, "candidate", "after: candidate");
    expect(await turn(member.id)).toEqual(theirs);
    expect(await room()).toEqual({ listed: ["reply"], count: 1, board: true });
    for (const shown of [
      await listEmployerDecisionsPage(t.db, context(), { personId: member.id }),
      await listEmployerDecisionsForJob(t.db, context(), { jobId: openJob }),
    ]) {
      expect(JSON.stringify(shown)).toContain("after: candidate");
      expect(JSON.stringify(shown)).not.toContain("before:");
    }
  });

  it("reads agreement responses and job-independent proposals according to their original topic period", async () => {
    const { threadId } = await seedThread({
      jobId: openJob,
      candidateId: candidate.id,
      employerId: assignee.id,
      pitch: "before: company",
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: openJob,
    });
    // Recorded while everyone reads the chat; answered after it turned.
    const recorded = await recordAgreement(t.db, context(), {
      actorPersonId: assignee.id,
      threadId,
    });
    await turnTo(threadId, assignedJob);
    await tick();
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId: recorded.agreementId,
      answer: "decline",
    });
    for (const personId of others()) {
      expect((await reading(personId, threadId)).record?.thread.agreement).toMatchObject({
        id: recorded.agreementId,
        answer: null,
        answeredAt: null,
      });
    }
    expect((await reading(assignee.id, threadId)).record?.thread.agreement).toMatchObject({
      id: recorded.agreementId,
      answer: "decline",
    });

    // Terms proposed after the chat turned: a row, and a record, of that period.
    await tick();
    await proposeJobs(t.db, context(), {
      actorToken: assignee.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
      viewer: staffInboxViewer(assignee.id),
    });
    const live = (await reading(assignee.id, threadId)).record?.thread;
    expect(live?.proposals.map((bundle) => bundle.terms !== null)).toEqual([true]);
    expect(live?.agreement).toMatchObject({ origin: "proposal", answer: null });
    for (const personId of others()) {
      const read = (await reading(personId, threadId)).record?.thread;
      expect(read?.proposals).toEqual([]);
      expect(read?.agreement).toMatchObject({ id: recorded.agreementId, answer: null });
    }
  });

  it("reactivating orphaned terms in a hidden period moves both the proposal and record into that period", async () => {
    const { threadId } = await seedThread({
      jobId: openJob,
      candidateId: candidate.id,
      employerId: assignee.id,
      pitch: "before: company",
    });
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: openJob,
    });
    const proposeTerms = async (actor: Person) => {
      await tick();
      await proposeJobs(t.db, context(), {
        actorToken: actor.subjectToken,
        personToken: candidate.subjectToken,
        jobIds: [],
        terms: true,
        viewer: staffInboxViewer(actor.id),
      });
    };
    const leaving = await seedStaff("Departing Staff");
    await proposeTerms(leaving);
    for (const personId of others()) {
      const read = (await reading(personId, threadId)).record?.thread;
      expect(read?.proposals).toHaveLength(1);
      expect(read?.agreement).not.toBeNull();
    }
    // The proposer is gone; the row stands with no one behind it.
    await deletePerson(t.db, leaving.id);
    await turnTo(threadId, assignedJob);
    await proposeTerms(assignee);

    const live = (await reading(assignee.id, threadId)).record?.thread;
    expect(live?.proposals).toHaveLength(1);
    expect(live?.agreement).toMatchObject({ origin: "proposal", answer: null });
    for (const personId of others()) {
      const read = (await reading(personId, threadId)).record?.thread;
      expect(read?.proposals).toEqual([]);
      expect(read?.agreement).toBeNull();
    }
  });

  it("preserves topic boundaries after conversation closure or candidate deletion", async () => {
    const threadId = await seedTurnedChat(openJob, assignedJob);
    await say(threadId, candidate, "candidate", "after: candidate");
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    for (const personId of others()) {
      const read = await reading(personId, threadId);
      expect(bodies(read.record)).toEqual(["before: company", "before: candidate"]);
      expect(read.record?.thread.closedAt).not.toBeNull();
    }
    await deletePerson(t.db, candidate.id);
    for (const personId of others()) {
      const read = await reading(personId, threadId);
      expect(bodies(read.record)).toEqual(["before: company"]);
      expect(read.record?.thread.candidatePersonId).toBeNull();
      expect(JSON.stringify(read)).not.toContain(assignedJob);
    }
  });
});

describe("counts agreements from other conversations only for staff with access to the record's seat (ADR-0149, ADR-0229)", () => {
  /** The staff of both jobs, a member on neither, and `employer` — an admin on neither. */
  let assignee: Person;
  let member: Person;
  let openJob: string;
  let assignedJob: string;
  /** The chat every staff member reads — the one whose detail is read below. */
  let read: string;

  /** The readers a record of the assigned job's chat does not exist for. */
  const others = () => [member.id, employer.id, null];

  beforeEach(async () => {
    assignee = await seedStaff("Job Assignee");
    member = await seedStaff("Outside Staff");
    openJob = await seedJob({ title: "Open role" });
    assignedJob = await seedJob({ title: "Assigned role" });
    for (const jobId of [openJob, assignedJob]) {
      await saveJobPeople(t.db, context(), {
        jobId,
        actorPersonId: null,
        people: { owners: [assignee.id], interviewers: [] },
      });
    }
    await setJobAssigneeOnly(t.db, context(), {
      jobId: assignedJob,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    read = (
      await seedThread({ jobId: openJob, candidateId: candidate.id, employerId: assignee.id })
    ).threadId;
  });

  /** The pair's other chat: the one being read ends, and a chat on `topic` begins. */
  async function seedOtherChat(topic: { jobId: string } | { subjectless: true }) {
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, read));
    await tick();
    return (
      await seedThread({
        ...topic,
        candidateId: candidate.id,
        employerId: assignee.id,
        pitch: null,
      })
    ).threadId;
  }

  async function record(threadId: string, actor = assignee) {
    await tick();
    return await recordAgreement(t.db, context(), { actorPersonId: actor.id, threadId });
  }

  async function answer(agreementId: string, given: "proceed" | "decline") {
    await tick();
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId,
      answer: given,
    });
  }

  /** The agreement line of the chat being read, through both entrances of the detail. */
  async function line(personId: string | null) {
    const viewer = staffInboxViewer(personId);
    const acting = await getEmployerThread(t.db, context(), viewer, read);
    const shown = await readEmployerThreadRecord(t.db, context(), viewer, read);
    expect(acting).not.toBeNull();
    expect(shown?.thread.agreement).toEqual(acting?.agreement);
    return acting?.agreement;
  }

  it("returns record ID, state, time and conversation ID to readers of the other thread and fallback administrators", async () => {
    const other = await seedOtherChat({ jobId: assignedJob });
    const recorded = await record(other);
    expect(await line(assignee.id)).toEqual({
      id: recorded.agreementId,
      origin: "chat",
      recordedAt: recorded.recordedAt,
      answer: null,
      answeredAt: null,
      threadId: other,
    });
    await answer(recorded.agreementId, "proceed");
    const whole = await line(assignee.id);
    expect(whole).toMatchObject({ id: recorded.agreementId, answer: "proceed", threadId: other });
    expect(whole?.answeredAt).toBeInstanceOf(Date);

    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, assignee.id),
        ),
      );
    expect(await line(employer.id)).toEqual(whole);
    expect(await line(member.id)).toBeNull();
    expect(await line(null)).toBeNull();
  });

  it("former job assignees who recorded an agreement retain record ID, state and time without the conversation ID", async () => {
    const recorder = await seedStaff("Recording Staff");
    await saveJobPeople(t.db, context(), {
      jobId: assignedJob,
      actorPersonId: assignee.id,
      people: { owners: [assignee.id, recorder.id], interviewers: [] },
    });
    const other = await seedOtherChat({ jobId: assignedJob });
    const recorded = await record(other, recorder);
    await answer(recorded.agreementId, "proceed");
    const whole = await line(recorder.id);
    expect(whole).toMatchObject({ id: recorded.agreementId, answer: "proceed", threadId: other });

    await saveJobPeople(t.db, context(), {
      jobId: assignedJob,
      actorPersonId: assignee.id,
      people: { owners: [assignee.id], interviewers: [] },
    });
    expect(await line(recorder.id)).toEqual({ ...whole, threadId: null });
    expect(await line(assignee.id)).toEqual(whole);
  });

  it("returns the local older record without seat access and the newer record to readers of the other conversation", async () => {
    const earlier = await record(read);
    await answer(earlier.agreementId, "decline");
    const other = await seedOtherChat({ jobId: assignedJob });
    const later = await record(other);
    for (const personId of others()) {
      expect(await line(personId)).toMatchObject({
        id: earlier.agreementId,
        answer: "decline",
        threadId: read,
      });
    }
    expect(await line(assignee.id)).toMatchObject({
      id: later.agreementId,
      answer: null,
      threadId: other,
    });
  });

  it("all staff see the same agreement from a public job or job-independent conversation", async () => {
    const visibleJob = await seedJob({ title: "Another open role" });
    await saveJobPeople(t.db, context(), {
      jobId: visibleJob,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
    for (const topic of [{ jobId: visibleJob }, { subjectless: true }] as const) {
      const other = await seedOtherChat(topic);
      // A chat that never had a job is spoken in by an admin.
      const recorded = await record(other, "jobId" in topic ? assignee : employer);
      await answer(recorded.agreementId, "decline");
      const whole = await line(assignee.id);
      expect(whole).toMatchObject({
        id: recorded.agreementId,
        answer: "decline",
        threadId: other,
      });
      for (const personId of others()) expect(await line(personId)).toEqual(whole);
      await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, other));
    }
  });
});
