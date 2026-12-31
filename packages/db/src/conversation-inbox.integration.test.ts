import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  type RecordInterestInput,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getConversationReplyDraft, setConversationReplyDraft } from "./conversation-reply-drafts";
import { deletePerson } from "./delete-person";
import { getEngagementTimeline } from "./engagements";
import {
  answerProposal,
  listJobInterests,
  listPersonInterests,
  passMatchCard,
  proposeJobs,
  publishInterestNotifications,
  recordInterest,
} from "./interests";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage, switchThreadTopic } from "./messaging";
import { topicJobId } from "./thread-topics";
import {
  getConversationForPerson,
  listConversationsForPerson,
  conversationTriageState,
} from "./conversation-inbox";
import {
  agreements,
  interests,
  jobStaffAssignments,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  jobs,
  threads,
} from "./schema";
import {
  createTestDb,
  dissolveMutualForTest,
  first,
  openCandidacyForTest,
  seedEngineExposure,
  type TestDatabase,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * Real-database coverage of the read-only conversation-inbox model and the capture
 * effects of triage verbs submitted through `recordInterest`.
 */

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
  candidate = await seedPerson("Candidate");
  employer = await seedPerson("Scouting Employer");
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: employer.id, role: "admin" });
});

async function seedPerson(name: string): Promise<Person> {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

async function seedJob(
  overrides: { organizationId?: string; publishedAt?: Date | null; title?: string } = {},
): Promise<string> {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding Engineer";
  const jobId = first(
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
  if (owner === organizationId) {
    // The employer owns organization A's jobs so candidate replies route to them.
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId: owner, jobId, personId: employer.id, role: "owner" });
  }
  return jobId;
}

/** Open a job-subject thread (candidate + employer) and post the employer's pitch. */
async function seedConversation(
  input: {
    jobId?: string;
    candidateId?: string;
    employerId?: string;
    organizationId?: string;
    pitch?: string | null;
  } = {},
): Promise<{ threadId: string; jobId: string }> {
  const owner = input.organizationId ?? organizationId;
  const jobId = input.jobId ?? (await seedJob({ organizationId: owner }));
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: owner,
    subject: { kind: "job", ref: jobId },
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

function verb(
  person: Person,
  jobId: string,
  kind: RecordInterestInput["kind"],
  overrides: Partial<RecordInterestInput> = {},
): RecordInterestInput {
  return {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind,
    personToken: candidate.subjectToken,
    jobId,
    ...overrides,
  };
}

/** Keep same-pair verb timestamps ordered deterministically. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("listConversationsForPerson", () => {
  it("returns exactly the candidate-role threads — a topicless chat included, as topic: null / jobId: null (the employer side's posture)", async () => {
    const conversation = await seedConversation();

    const bare = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    // A job-subject thread where the person sits on the EMPLOYER side is not
    // their scout (they are the scouting side there).
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: await seedJob() },
      participants: [
        { personId: employer.id, role: "candidate" },
        { personId: candidate.id, role: "employer" },
      ],
    });
    const otherCandidate = await seedPerson("Other Candidate");
    await seedConversation({ candidateId: otherCandidate.id });
    // Another person's thread in another organization is not theirs either.
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    await seedConversation({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });

    const entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries.map((entry) => entry.threadId).sort()).toEqual(
      [conversation.threadId, bare.id].sort(),
    );
    expect(entries.find((entry) => entry.threadId === bare.id)).toMatchObject({
      jobId: null,
      jobTitle: null,
      topic: null,
      earlierTopics: [],
    });
    expect(
      await getConversationForPerson(t.db, {
        personId: candidate.id,
        threadId: bare.id,
      }),
    ).toMatchObject({ jobId: null, topic: null });
  });

  it("a person-subject chat lists with jobId: null — subject_ref is only a job when subject_kind says so", async () => {
    // The population is not narrowed to `subject_kind = 'job'` (one chat
    // per company admits a topicless one), so the KIND is the only thing that
    // makes `subject_ref` a job id. Without reading it, this row would hand a
    // PERSON id out under the name `jobId`.
    const personSubject = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "person", ref: candidate.id },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });

    const entries = await listConversationsForPerson(t.db, candidate.id);
    const entry = entries.find((row) => row.threadId === personSubject.id);
    expect(entry).toMatchObject({ jobId: null, jobTitle: null, topic: null, earlierTopics: [] });
    expect(entry?.jobId).not.toBe(candidate.id);
    expect(
      await getConversationForPerson(t.db, {
        personId: candidate.id,
        threadId: personSubject.id,
      }),
    ).toMatchObject({ jobId: null, topic: null });
  });

  it("spans employers: a scout from another organization is in the same inbox", async () => {
    const home = await seedConversation();
    const bEmployer = await seedPerson("B Employer");
    const foreign = await seedConversation({
      organizationId: otherOrganizationId,
      employerId: bEmployer.id,
    });

    const entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries.map((entry) => entry.threadId).sort()).toEqual(
      [home.threadId, foreign.threadId].sort(),
    );
    // Each row names its OWN employer, never the reader's anchor.
    const byThread = new Map(entries.map((entry) => [entry.threadId, entry.companyName]));
    expect(byThread.get(foreign.threadId)).not.toBe(byThread.get(home.threadId));

    // The detail read spans employers too, and carries the thread's own
    // organization so a server-side write files under the right counterpart.
    const detail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId: foreign.threadId,
    });
    expect(detail?.organizationId).toBe(otherOrganizationId);
  });

  it("unknown personId and a person with no scout threads yield []", async () => {
    await seedConversation();
    expect(await listConversationsForPerson(t.db, crypto.randomUUID())).toEqual([]);
    const bPerson = await seedPerson("B Person");
    expect(await listConversationsForPerson(t.db, bPerson.id)).toEqual([]);
  });

  it("returns job, counterpart, message, receipt, and shared triage fields", async () => {
    const { threadId, jobId } = await seedConversation({ pitch: "Would you like to join us?" });
    await recordInterest(t.db, context(), verb(candidate, jobId, "saved"));
    await tick();
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(
      t.db,
      context(),
      verb(employer, jobId, "offered", { direction: "job_to_person" }),
    );

    const [entry] = await listConversationsForPerson(t.db, candidate.id);
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error("unreachable");
    const [thread] = await t.db.select().from(threads).where(eq(threads.id, threadId));
    expect(entry.jobId).toBe(jobId);
    expect(entry.jobTitle).toBe("Founding Engineer");
    expect(entry.jobPublished).toBe(true);
    // counterpartName retains the sender-person fact required by the MCP
    // contract; companyName is the candidate UI label, which never identifies
    // the individual employer.
    expect(entry.counterpartName).toBe("Scouting Employer");
    expect(entry.companyName).toBe("organization A");
    expect(entry.messageCount).toBe(1);
    expect(entry.latestMessageAt).not.toBeNull();
    expect(entry.snippet).toBe("Would you like to join us?");
    expect(entry.receivedAt).toEqual(thread?.createdAt);

    // The fold is identical to listPersonInterests' for the same pair — the
    // shared adapter + resolveInterestState, never a second implementation.
    const [pair] = await listPersonInterests(t.db, candidate.id);
    expect(entry.triage).toEqual({
      mine: pair?.mine,
      employerInterested: pair?.employerInterested,
      mutual: pair?.mutual,
    });
    expect(entry.triage).toEqual({
      mine: { weak: "saved" },
      employerInterested: true,
      mutual: false,
    });
    expect(conversationTriageState(entry.triage.mine)).toBe("none");
  });

  it("truncates the snippet at read time by code point; bodies are never copied", async () => {
    await seedConversation({ pitch: "€".repeat(100) });
    const [entry] = await listConversationsForPerson(t.db, candidate.id);
    expect(entry?.snippet).toBe(`${"€".repeat(80)}…`);

    // Astral characters (surrogate pairs) never split into a lone surrogate.
    await tick();
    const emoji = await seedConversation({ pitch: "😀".repeat(100) });
    const entries = await listConversationsForPerson(t.db, candidate.id);
    const emojiEntry = entries.find((candidateEntry) => candidateEntry.threadId === emoji.threadId);
    expect(emojiEntry?.snippet).toBe(`${"😀".repeat(80)}…`);
  });

  it("unpublished job → jobPublished false; deleted job row → jobTitle null (capture outlives the job)", async () => {
    const unpublishedJob = await seedJob({ publishedAt: null });
    await seedConversation({ jobId: unpublishedJob });
    const [unpublished] = await listConversationsForPerson(t.db, candidate.id);
    expect(unpublished?.jobPublished).toBe(false);
    expect(unpublished?.jobTitle).toBe("Founding Engineer");

    await t.db.delete(jobs).where(eq(jobs.id, unpublishedJob));
    const [gone] = await listConversationsForPerson(t.db, candidate.id);
    expect(gone?.jobTitle).toBeNull();
    expect(gone?.jobPublished).toBe(false);
    expect(gone?.threadId).toBe(unpublished?.threadId);
  });

  it("one company chat switches jobs, sums messages and retains one history entry per job even after switching back", async () => {
    const first = await seedConversation();
    const second = await seedJob();
    await switchThreadTopic(t.db, {
      threadId: first.threadId,
      topic: { kind: "job", ref: second },
    });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: first.threadId,
        senderPersonId: employer.id,
        body: "Can we also discuss another role?",
      },
      "employer",
    );

    let entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      threadId: first.threadId,
      jobId: second,
      messageCount: 2,
      topic: { kind: "job", jobId: second, jobPublished: true },
      earlierTopics: [{ kind: "job", jobId: first.jobId }],
    });
    expect(topicJobId(entries[0]?.topic ?? null)).toBe(second);
    expect(entries[0]?.topic?.kind === "job" ? entries[0].topic.jobTitle : null).not.toBeNull();

    // Back to the first job: current = first, earlier = [second] — one entry
    // per job however many turns the history took.
    await switchThreadTopic(t.db, {
      threadId: first.threadId,
      topic: { kind: "job", ref: first.jobId },
    });
    entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries[0]).toMatchObject({
      jobId: first.jobId,
      topic: { jobId: first.jobId },
      earlierTopics: [{ jobId: second }],
    });
    // The detail carries the same two fields.
    const detail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId: first.threadId,
    });
    expect(topicJobId(detail?.topic ?? null)).toBe(first.jobId);
    expect(detail?.earlierTopics.map((topic) => topicJobId(topic))).toEqual([second]);
  });

  it("orders by latest activity descending and moves a replied-to thread up", async () => {
    const conversation1 = await seedConversation();
    await tick();
    const conversation2 = await seedConversation();
    let entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries.map((entry) => entry.threadId)).toEqual([
      conversation2.threadId,
      conversation1.threadId,
    ]);

    await tick();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: conversation1.threadId,
        senderPersonId: candidate.id,
        body: "Can I work remotely?",
      },
      "candidate",
    );
    entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries.map((entry) => entry.threadId)).toEqual([
      conversation1.threadId,
      conversation2.threadId,
    ]);
    expect(entries[0]?.messageCount).toBe(2);
    expect(entries[0]?.snippet).toBe("Can I work remotely?");
  });
});

describe("getConversationForPerson", () => {
  it("openedByMutualAt keeps the original mutual timestamp even after dissolution and stays null for accepted legacy outreach (ADR-0142)", async () => {
    // Mutual through the single writer alone: the completion auto-opens the
    // pair's conversation, so mutual already held at the thread's birth.
    const openedJob = await seedJob();
    await recordInterest(t.db, context(), verb(candidate, openedJob, "interested"));
    const completed = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: openedJob,
    });
    const openedThreadId = completed.openedThread?.id;
    if (openedThreadId === undefined) throw new Error("expected an auto-opened thread");
    const openedDetail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId: openedThreadId,
    });
    expect(openedDetail?.openedByMutualAt).toEqual(completed.interest.occurredAt);

    // The reason recorded when the room opened must survive a later decline.
    await dissolveMutualForTest(t.db, {
      personId: candidate.id,
      jobId: openedJob,
      employerToken: employer.subjectToken,
    });
    const dissolvedDetail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId: openedThreadId,
    });
    expect(dissolvedDetail?.openedByMutualAt).toEqual(completed.interest.occurredAt);

    // Scout-era: the thread predates the pair's mutual (accept lands after
    // birth) — the room keeps its arrival identity.
    const { threadId: conversationId, jobId: conversationJob } = await seedConversation();
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: conversationJob,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId: conversationJob,
    });
    await recordInterest(t.db, context(), verb(candidate, conversationJob, "interested"));
    const conversationDetail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId: conversationId,
    });
    expect(conversationDetail?.triage.mutual).toBe(true);
    expect(conversationDetail?.openedByMutualAt).toBeNull();
  });

  it("openedByMutualAt uses agreement chat creation time for job-independent proposals without consulting job pairs", async () => {
    const other = await seedPerson("Jiro Agreement");
    const job = await seedJob();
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
    const detail = await getConversationForPerson(t.db, {
      personId: other.id,
      threadId,
    });
    expect(detail?.topic).toMatchObject({ kind: "agreement" });
    expect(detail?.openedByMutualAt).toEqual(born.createdAt);
    expect(detail?.triage.mutual).toBe(false);
  });

  it("returns the entry plus messages in (created_at, id) ascending order", async () => {
    const { threadId, jobId } = await seedConversation({ pitch: "Outreach message." });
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

    const detail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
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

    // Actor labels use the same sender facets as the employer read
    // (`EmployerThreadMessage`): the candidate's own participant row says
    // candidate, every other sender is the company; name from persons.
    expect(
      detail?.messages.map((message) => ({
        senderRole: message.senderRole,
        senderName: message.senderName,
        origin: message.origin,
      })),
    ).toEqual([
      { senderRole: "employer", senderName: employer.name, origin: "human" },
      { senderRole: "candidate", senderName: candidate.name, origin: "human" },
      { senderRole: "employer", senderName: employer.name, origin: "human" },
    ]);
  });

  it("a job owner without a seat still appears as the employer instead of a deleted sender", async () => {
    const { threadId, jobId } = await seedConversation({ pitch: "Outreach message." });
    const owner = await seedPerson("Second Assignee");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: owner.id, role: "member" });
    await saveJobPeople(
      t.db,
      { organizationId },
      { jobId, actorPersonId: null, people: { owners: [owner.id], interviewers: [] } },
    );
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: owner.id,
        body: "A follow-up from the recruiter.",
      },
      "employer",
    );
    const detail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(
      detail?.messages.map((message) => ({
        senderRole: message.senderRole,
        senderName: message.senderName,
      })),
    ).toEqual([
      { senderRole: "employer", senderName: employer.name },
      { senderRole: "employer", senderName: owner.name },
    ]);
    // The seated participant's name is still the entry's record.
    expect(detail?.counterpartName).toBe(employer.name);
  });

  it("returns one identical null — no existence oracle; the person's OWN topicless chat reads back with topic: null", async () => {
    const subjectless = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    const employerSide = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: await seedJob() },
      participants: [
        { personId: employer.id, role: "candidate" },
        { personId: candidate.id, role: "employer" },
      ],
    });
    const otherCandidate = await seedPerson("Other Candidate");
    const notMine = await seedConversation({ candidateId: otherCandidate.id });
    const bCandidate = await seedPerson("B Candidate");
    const bEmployer = await seedPerson("B Employer");
    const crossOrg = await seedConversation({
      organizationId: otherOrganizationId,
      candidateId: bCandidate.id,
      employerId: bEmployer.id,
    });
    const own = await seedConversation();

    const personId = candidate.id;
    for (const threadId of [
      crypto.randomUUID(),
      "not-a-uuid",
      employerSide.id,
      notMine.threadId,
      crossOrg.threadId,
    ]) {
      expect(await getConversationForPerson(t.db, { personId, threadId })).toBeNull();
    }
    // An unknown person cannot probe either.
    expect(
      await getConversationForPerson(t.db, {
        personId: crypto.randomUUID(),
        threadId: own.threadId,
      }),
    ).toBeNull();
    // The pair's own topicless chat is readable (one chat per company,
    // whatever it is about) — not a miss.
    expect(
      await getConversationForPerson(t.db, {
        personId: candidate.id,
        threadId: subjectless.id,
      }),
    ).toMatchObject({ threadId: subjectless.id, jobId: null, topic: null });
  });

  it("erasure: the thread outlives the erased employer — counterpart null, company name survives, messages gone, snippet null", async () => {
    const replied = await seedConversation();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: replied.threadId,
        senderPersonId: candidate.id,
        body: "I will consider it.",
      },
      "candidate",
    );
    await tick();
    const pitchOnly = await seedConversation();

    await deletePerson(t.db, employer.id);

    const entries = await listConversationsForPerson(t.db, candidate.id);
    expect(entries).toHaveLength(2);
    const repliedEntry = entries.find((entry) => entry.threadId === replied.threadId);
    // counterpartName belongs to the erased person and becomes null as required
    // by the MCP contract. companyName belongs to the organization and survives
    // because it does not identify the erased person.
    expect(repliedEntry?.counterpartName).toBeNull();
    expect(repliedEntry?.companyName).toBe("organization A");
    expect(repliedEntry?.messageCount).toBe(1); // only the candidate's reply survives (CASCADE)
    expect(repliedEntry?.snippet).toBe("I will consider it.");
    const pitchOnlyEntry = entries.find((entry) => entry.threadId === pitchOnly.threadId);
    expect(pitchOnlyEntry?.counterpartName).toBeNull();
    expect(pitchOnlyEntry?.companyName).toBe("organization A");
    expect(pitchOnlyEntry?.messageCount).toBe(0);
    expect(pitchOnlyEntry?.latestMessageAt).toBeNull();
    expect(pitchOnlyEntry?.snippet).toBeNull();

    const detail = await getConversationForPerson(t.db, {
      personId: candidate.id,
      threadId: pitchOnly.threadId,
    });
    expect(detail?.messages).toEqual([]);
  });
});

describe("triage verb capture through recordInterest", () => {
  it("acceptance completes mutual interest with existing deduplication", async () => {
    const { jobId } = await seedConversation();
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(
      t.db,
      context(),
      verb(employer, jobId, "offered", { direction: "job_to_person" }),
    );
    await tick();

    const result = await recordInterest(t.db, context(), verb(candidate, jobId, "interested"));
    expect(result.state.mutual).toBe(true);
    expect(result.outcome?.kind).toBe("mutual_interest");

    // Dedupe holds on a re-publish.
    await publishInterestNotifications(t.db, context(), result.interest.id);
    expect(
      await t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.kind, "mutual_interest")),
    ).toHaveLength(2);

    const [entry] = await listConversationsForPerson(t.db, candidate.id);
    expect(entry?.triage).toEqual({
      mine: { strong: "interested", strongOccurredAt: expect.any(Date) },
      employerInterested: true,
      mutual: true,
    });
    expect(conversationTriageState(entry?.triage.mine ?? {})).toBe("accepted");
  });

  it("declining records withdrawal and the reason privately without notifying anyone or exposing it to employers", async () => {
    const { jobId } = await seedConversation();
    const before = (await t.db.select().from(notificationDeliveries)).length;

    await recordInterest(
      t.db,
      context(),
      verb(candidate, jobId, "withdrawn", { rationale: "The timing does not work now" }),
    );

    const rows = await t.db.select().from(interests);
    expect(rows).toHaveLength(1);
    expect(first(rows).kind).toBe("withdrawn");
    expect(first(rows).rationale).toBe("The timing does not work now");
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(before);

    // The employer-facing read reveals neither the verb nor the rationale:
    // ADR-0084 requires a withdrawn-only pair to be omitted entirely.
    expect(
      await listJobInterests(t.db, context(), { side: "staff", personId: null }, jobId),
    ).toEqual([]);

    const [entry] = await listConversationsForPerson(t.db, candidate.id);
    expect(conversationTriageState(entry?.triage.mine ?? {})).toBe("passed");
  });
});

/** Compile-only: a person-less scout read must not typecheck. */
export function personlessConversationReadsMustNotCompile(db: TestDatabase): void {
  // @ts-expect-error listConversationsForPerson requires a person id
  void listConversationsForPerson(db);
  // @ts-expect-error getConversationForPerson requires {personId, threadId}
  void getConversationForPerson(db);
  // @ts-expect-error the read is keyed on the person: an organization is not a key it takes
  void listConversationsForPerson(db, { organizationId: crypto.randomUUID() });
}

describe("group proposals by submission after chat creation", () => {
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
  /** The chat born from the pair's first proposal (interested first, then the offer completes mutual). */
  async function seedProposalBornChat(): Promise<{ threadId: string; bornAt: Date }> {
    const jobA = await seedJob({ title: "Job A" });
    // The pair's stream appends in order: the interested verb, then the
    // birth proposal, both before the chat's own clock whatever the two
    // clocks say about each other.
    await recordInterest(
      t.db,
      context(),
      verb(candidate, jobA, "interested", { occurredAt: new Date(Date.now() - 120_000) }),
    );
    const born = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobA],
      occurredAt: new Date(Date.now() - 60_000),
    });
    const threadId = born.openedThread?.id;
    if (threadId === undefined) throw new Error("expected the proposal to open the chat");
    const row = first(
      await t.db
        .select({ createdAt: threads.createdAt })
        .from(threads)
        .where(eq(threads.id, threadId)),
    );
    // Later proposals are stamped just after the birth and, after this
    // tick, in the past — the pair's stream refuses an answer that would
    // predate them.
    await tick();
    return { threadId, bornAt: row.createdAt };
  }

  const detailOf = async (threadId: string) =>
    await getConversationForPerson(t.db, { personId: candidate.id, threadId });

  it("excludes earlier proposals and keeps two jobs and terms in one group that closes after every answer", async () => {
    const { threadId, bornAt } = await seedProposalBornChat();
    expect((await detailOf(threadId))?.proposals).toEqual([]);

    const jobB = await seedJob({ title: "Job B" });
    const jobC = await seedJob({ title: "Job C" });
    const at = new Date(bornAt.getTime() + 1);
    const later = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobB, jobC],
      terms: true,
      occurredAt: at,
    });
    expect((await detailOf(threadId))?.proposals).toEqual([
      {
        occurredAt: at,
        actor: { personId: employer.id, name: employer.name },
        jobs: [
          { jobId: jobB, interestId: later.jobs[0]?.interestId, title: "Job B" },
          { jobId: jobC, interestId: later.jobs[1]?.interestId, title: "Job C" },
        ],
        terms: { agreementId: later.terms?.agreementId },
        open: true,
        termsOpen: true,
      },
    ]);

    // One answer leaves the bundle open (the seat's fold: any row unanswered).
    expect(await passMatchCard(t.db, { personId: candidate.id, jobId: jobB })).toMatchObject({
      proposalPassed: true,
    });
    expect((await detailOf(threadId))?.proposals.map((bundle) => bundle.open)).toEqual([true]);
    await answerProposal(t.db, {
      personToken: candidate.subjectToken,
      organizationId,
      agreementId: later.terms?.agreementId as string,
      answer: "pass",
    });
    // The terms answered, a job still waiting: open, and the waiting row is
    // the person's match card — not the company's seat.
    expect(
      (await detailOf(threadId))?.proposals.map((bundle) => [bundle.open, bundle.termsOpen]),
    ).toEqual([[true, false]]);
    await recordInterest(t.db, context(), verb(candidate, jobC, "interested"));
    const answered = await detailOf(threadId);
    expect(answered?.proposals.map((bundle) => [bundle.occurredAt, bundle.open])).toEqual([
      [at, false],
    ]);
    // The answer moved the topic (interested → mutual); the bundle says nothing of it.
    expect(answered?.jobId).toBe(jobC);
  });

  it("candidates see all proposals including those for restricted jobs (ADR-0149)", async () => {
    const { threadId, bornAt } = await seedProposalBornChat();
    const assigned = await seedJob({ title: "Assigned" });
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, assigned));
    const visible = await seedJob({ title: "Visible" });
    const viewer = { side: "staff" as const, personId: employer.id };
    const firstAt = new Date(bornAt.getTime() + 1);
    const secondAt = new Date(bornAt.getTime() + 2);
    const alone = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [assigned],
      viewer,
      occurredAt: firstAt,
    });
    const mixed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [visible],
      terms: true,
      viewer,
      occurredAt: secondAt,
    });
    const second = {
      occurredAt: secondAt,
      actor: { personId: employer.id, name: employer.name },
      jobs: [{ jobId: visible, interestId: mixed.jobs[0]?.interestId, title: "Visible" }],
      terms: { agreementId: mixed.terms?.agreementId },
      open: true,
      termsOpen: true,
    };
    expect((await detailOf(threadId))?.proposals).toEqual([
      {
        occurredAt: firstAt,
        actor: { personId: employer.id, name: employer.name },
        jobs: [{ jobId: assigned, interestId: alone.jobs[0]?.interestId, title: "Assigned" }],
        terms: null,
        open: true,
        termsOpen: false,
      },
      second,
    ]);
  });

  it("database created_at excludes the proposal that opened the chat even when the caller clock runs ahead", async () => {
    const jobA = await seedJob({ title: "Job A" });
    await recordInterest(t.db, context(), verb(candidate, jobA, "interested"));
    await tick();
    // A caller clock a minute AHEAD of the database's: on the caller's
    // occurred_at the offer would read as later than the chat it opened;
    // on the rows' own created_at it is the birth's transaction.
    const born = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobA],
      occurredAt: new Date(Date.now() + 60_000),
    });
    const threadId = born.openedThread?.id;
    if (threadId === undefined) throw new Error("expected the proposal to open the chat");
    expect((await detailOf(threadId))?.proposals).toEqual([]);
  });

  it("orders two proposal groups by occurredAt and retains them with null actor after departure", async () => {
    const { threadId, bornAt } = await seedProposalBornChat();
    const jobB = await seedJob({ title: "Job B" });
    const jobC = await seedJob({ title: "Job C" });
    const firstAt = new Date(bornAt.getTime() + 1);
    const second = new Date(bornAt.getTime() + 2);
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobB],
      occurredAt: firstAt,
    });
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobC],
      occurredAt: second,
    });
    expect(
      (await detailOf(threadId))?.proposals.map((bundle) => [
        bundle.occurredAt,
        bundle.jobs.map((job) => job.title),
        bundle.terms,
        bundle.actor?.name,
      ]),
    ).toEqual([
      [firstAt, ["Job B"], null, employer.name],
      [second, ["Job C"], null, employer.name],
    ]);

    await deletePerson(t.db, employer.id);
    expect((await detailOf(threadId))?.proposals.map((bundle) => bundle.actor)).toEqual([
      null,
      null,
    ]);
  });
  it("includes earlier terms only in the later group after reactivation following recorder deletion", async () => {
    const jobA = await seedJob({ title: "Job A" });
    // The interested verb admits the pair; then a terms proposal BEFORE any
    // chat: the row is born now, recorded two minutes ago.
    await recordInterest(
      t.db,
      context(),
      verb(candidate, jobA, "interested", { occurredAt: new Date(Date.now() - 180_000) }),
    );
    const early = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: new Date(Date.now() - 120_000),
    });
    const agreementId = early.terms?.agreementId;
    if (agreementId === undefined) throw new Error("expected the terms proposal to record a row");
    const born = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [jobA],
      occurredAt: new Date(Date.now() - 60_000),
    });
    const threadId = born.openedThread?.id;
    if (threadId === undefined) throw new Error("expected the proposal to open the chat");
    const bornAt = first(
      await t.db
        .select({ createdAt: threads.createdAt })
        .from(threads)
        .where(eq(threads.id, threadId)),
    ).createdAt;
    await tick();
    // Born and recorded before the chat: not a bundle of the chat.
    expect((await detailOf(threadId))?.proposals).toEqual([]);

    // The recorder goes (SET NULL); the next terms proposal re-arms the row
    // in place — both of its instants move past the birth.
    await deletePerson(t.db, employer.id);
    const successor = await seedPerson("Successor Employer");
    const rearmedAt = new Date(bornAt.getTime() + 1);
    const rearmed = await proposeJobs(t.db, context(), {
      actorToken: successor.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: rearmedAt,
    });
    expect(rearmed.terms?.agreementId).toBe(agreementId);
    const row = first(
      await t.db
        .select({ createdAt: agreements.createdAt, recordedAt: agreements.recordedAt })
        .from(agreements)
        .where(eq(agreements.id, agreementId)),
    );
    expect(row.createdAt.getTime()).toBeGreaterThan(bornAt.getTime());
    expect(row.recordedAt.getTime()).toBeGreaterThan(bornAt.getTime());
    expect((await detailOf(threadId))?.proposals).toEqual([
      {
        occurredAt: rearmedAt,
        actor: { personId: successor.id, name: successor.name },
        jobs: [],
        terms: { agreementId },
        open: true,
        termsOpen: true,
      },
    ]);
  });
});

describe("the reads of one chat's messages", () => {
  it("seek the chat's own index entries: the index condition binds the chat's organization and its id in all four reads", async () => {
    const { threadId, jobId } = await seedConversation({ pitch: null });
    // A second chat makes the list's filter a real IN list. With one chat,
    // PostgreSQL reads it as an equality and carries it across the join.
    await seedConversation({ organizationId: otherOrganizationId, pitch: null });
    const sent = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employer.id,
        body: "When are you available next week?",
      },
      "employer",
    );
    await setConversationReplyDraft(t.db, {
      threadId,
      personId: candidate.id,
      messageId: sent.message.id,
      body: "Thank you for reaching out.",
      generatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    // Other chats of another company, and fresh statistics. On a nearly empty
    // table the plan would depend on whether autovacuum has analyzed it yet.
    await t.pool.query(
      `WITH others AS (
         INSERT INTO threads (organization_id) SELECT $1 FROM generate_series(1, 200) RETURNING id
       )
       INSERT INTO messages (organization_id, thread_id, sender_person_id, body)
       SELECT $1, others.id, $2, 'Hello' FROM others, generate_series(1, 10)`,
      [otherOrganizationId, employer.id],
    );
    await t.pool.query("ANALYZE threads, messages");

    const statements: Array<{ query: string; params: unknown[] }> = [];
    const db = drizzle(t.pool, {
      logger: { logQuery: (query, params) => void statements.push({ query, params }) },
    });
    const reads = {
      list: () => listConversationsForPerson(db, candidate.id),
      chat: () => getConversationForPerson(db, { personId: candidate.id, threadId }),
      "reply draft": () => getConversationReplyDraft(db, { personId: candidate.id, threadId }),
      timeline: () => getEngagementTimeline(db, { personId: candidate.id, jobId }),
    };
    for (const [name, read] of Object.entries(reads)) {
      statements.length = 0;
      expect(await read(), name).toBeTruthy();
      const onMessages = statements.filter(({ query }) => /from "messages"/i.test(query));
      expect(onMessages.length, name).toBeGreaterThan(0);
      for (const { query, params } of onMessages) {
        const client = await t.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL enable_seqscan = off");
          const { rows } = await client.query(`EXPLAIN ${query}`, params);
          const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
          expect(plan, name).toMatch(
            /messages_organization_id_thread_id_created_at_idx[^\n]*\n\s*Index Cond: \(\(organization_id = [^\n]*thread_id = /,
          );
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      }
    }
  });
});
