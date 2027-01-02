import {
  addAvailabilitySlot,
  answerAgreement,
  answerProposal,
  contactShareRecords,
  confirmInterviewSlot,
  proposeInterviewSlot,
  setPersonTimeZone,
  createCandidateProfile,
  createJobPosting,
  deletePerson,
  getConversationForPerson,
  getEmployerThread,
  impressions,
  interests,
  listPersonMatchCards,
  jobStaffAssignments,
  materialRequests,
  messages,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  proposeConversationInterviewSlot,
  proposeJobs,
  publishJobPosting,
  recordAgreement,
  saveJobPeople,
  setJobAssigneeOnly,
  staffInboxViewer,
  switchThreadTopic,
  threads,
  threadWorkstates,
  unpublishJobPosting,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  interviewDraftText,
  MESSAGE_BODY_MAX_LENGTH,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  getEmployerThreadTool,
  listEmployerThreadsTool,
  replyToCandidateTool,
  saveThreadWorkstateTool,
} from "./employer-thread-tools";
import { requestMaterialTool } from "./material-request-tools";
import { getPipelineCandidacyTool } from "./pipeline-tools";
import { listProposalOptionsTool, proposeJobsTool } from "./proposal-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { toolErrorEnvelopeOf } from "./tool-error";
import type { ToolContext } from "./tool";
import { refusalResult } from "./testing/tool-refusal";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

const NO_SUCH_THREAD = "no such chat in this organization";
const NO_REPLYABLE_THREAD =
  "no such chat with a candidate participant and a job subject in this organization";
const INVALID_CURSOR =
  "invalid cursor: pass a nextCursor returned by a previous list_employer_threads call " +
  "with the same other arguments, or omit it to start from the first page";

// Match-ready (structured material, a desired location and an intention): the engine's
// eligibility predicate admits the person, so the employer's proposal lands.
const candidateResume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  skills: [{ name: "TypeScript", provenance: "provided" }],
  // Work experience satisfies the readiness check.
  work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
  desiredLocations: ["JP-13"],
  mobility: "open_to_move",
  openToWork: true,
  ...overrides,
});

const employerResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Recruiter", summary: "Recruiter." },
});

const ALL_TOOLS = [
  listEmployerThreadsTool,
  getEmployerThreadTool,
  replyToCandidateTool,
  saveThreadWorkstateTool,
  getPipelineCandidacyTool,
  listProposalOptionsTool,
  proposeJobsTool, // The candidate and employer see the same proposal bundles.
  requestMaterialTool, // A reply can proceed without a job topic. A material request cannot.
];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let employerId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "inbox organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  ({ personId: employerId } = await createCandidateProfile(t.db, {
    resume: employerResume(),
  }));
  // Staff tools verify the acting person's membership in the organization.
  await t.db.insert(orgMemberships).values({ organizationId, personId: employerId, role: "admin" });
});

function gateContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

async function connectedClient(ctx: ToolContext = gateContext()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/**
 * Sequential writes on one thread must be strictly ordered in the
 * `(created_at, id)` total order; two calls inside one
 * millisecond would tie-break on the random uuid.
 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

async function seedPublishedJob(title = "Founding Engineer"): Promise<string> {
  const { jobId } = await createJobPosting(t.db, viewer, { posting: publishablePosting(title) });
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  return jobId;
}

/** Open a job-subject thread and post the employer's opening message. */
async function seedThread(
  input: { jobId?: string; pitch?: string } = {},
): Promise<{ threadId: string; jobId: string }> {
  const jobId = input.jobId ?? (await seedPublishedJob());
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: candidateId, role: "candidate" },
      { personId: employerId, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employerId,
      body: input.pitch ?? "Would you like to talk?",
    },
    "employer",
  );
  return { threadId: thread.id, jobId };
}

/** The employer's OWN messages in one thread beyond the seeded pitch. */
async function employerMessages(threadId: string) {
  return await t.db
    .select()
    .from(messages)
    .where(and(eq(messages.threadId, threadId), eq(messages.senderPersonId, employerId)));
}

/** A thread about nothing: `openThread` with no subject, plus the employer's opening message. */
async function seedTopiclessThread(): Promise<{ threadId: string }> {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    participants: [
      { personId: candidateId, role: "candidate" },
      { personId: employerId, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employerId,
      body: "Can we talk first?",
    },
    "employer",
  );
  await expectThreadAboutNoJob(thread.id, null);
  return { threadId: thread.id };
}

/**
 * A thread whose topic turned from a job to the agreed terms (ADR-0229): the
 * staff member records the agreement on the job thread and the person answers
 * proceed — from there the thread names no job. `jobId` is the EARLIER topic.
 */
async function seedAgreementThread(): Promise<{
  threadId: string;
  jobId: string;
}> {
  const seeded = await seedThread();
  const { agreementId } = await recordAgreement(
    t.db,
    { organizationId },
    { actorPersonId: employerId, threadId: seeded.threadId },
  );
  await answerAgreement(t.db, {
    personToken: candidateToken,
    agreementId,
    answer: "proceed",
  });
  await expectThreadAboutNoJob(seeded.threadId, "agreement");
  return seeded;
}

async function seedBornAgreementThread(): Promise<{ threadId: string; agreementId: string }> {
  // The engine showed the person under one of the organization's jobs: the
  // organization may see them, which the proposal's own gate asks.
  const jobId = await seedPublishedJob("Exposure Only");
  await seedEngineExposure(t.db, viewer, {
    personToken: candidateToken,
    jobId,
  });
  const employerToken = first(
    await t.db.select().from(persons).where(eq(persons.id, employerId)),
  ).subjectToken;
  const proposed = await proposeJobs(t.db, viewer, {
    actorToken: employerToken,
    personToken: candidateToken,
    jobIds: [],
    terms: true,
  });
  const agreementId = proposed.terms?.agreementId;
  if (agreementId === undefined) throw new Error("the terms proposal filed no agreement row");
  const answered = await answerProposal(t.db, {
    personToken: candidateToken,
    organizationId,
    agreementId,
    answer: "interested",
  });
  if (answered.threadId === null) throw new Error("the interested answer opened no thread");
  await expectThreadAboutNoJob(answered.threadId, "agreement");
  return { threadId: answered.threadId, agreementId };
}

async function expectThreadAboutNoJob(
  threadId: string,
  topicKind: "agreement" | null,
): Promise<void> {
  const detail = await getEmployerThread(
    t.db,
    { organizationId },
    staffInboxViewer(null),
    threadId,
  );
  expect(detail).not.toBeNull();
  expect(detail?.jobId).toBeNull();
  expect(detail?.topic?.kind ?? null).toBe(topicKind);
}

/** The deliveries one message published — kind and recipient, in a stable order. */
async function messageDeliveries(
  messageId: string,
): Promise<{ kind: string; recipientToken: string }[]> {
  const rows = await t.db
    .select({
      kind: notificationDeliveries.kind,
      recipientToken: notificationDeliveries.recipientToken,
    })
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.dedupeKey, `message:${messageId}`));
  return rows.sort((a, b) => a.recipientToken.localeCompare(b.recipientToken));
}

const listOutput = z.object(listEmployerThreadsTool.outputSchema);
const getOutput = z.object(getEmployerThreadTool.outputSchema);
const replyOutput = z.object(replyToCandidateTool.outputSchema);
const workstateOutput = z.object(saveThreadWorkstateTool.outputSchema);

describe("list_employer_threads (read, no gate, no impressions)", () => {
  it("returns one page latest-activity first with zero-filled workstates and organization-wide counts; empty organization yields empty page + zero counts", async () => {
    const empty = await (async () => {
      const { client, close } = await connectedClient();
      try {
        return await call(client, "list_employer_threads", {});
      } finally {
        await close();
      }
    })();
    expect(empty.isError).toBeUndefined();
    expect(empty.structuredContent).toEqual({
      otherPartyText: {
        fields: ["threads[].candidateName", "threads[].snippet"],
        rule: OTHER_PARTY_TEXT_RULE,
      },
      threads: [],
      nextCursor: null,
      counts: { total: 0, open: 0, in_progress: 0, closed: 0 },
    });

    const { threadId: threadA, jobId: jobA } = await seedThread({ pitch: "Thread A" });
    await tick();
    const { threadId: threadB } = await seedThread({
      jobId: await seedPublishedJob("Second Role"),
      pitch: "Thread B",
    });

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_employer_threads", {});
      expect(result.isError).toBeUndefined();
      const output = listOutput.parse(result.structuredContent);
      expect(output.threads.map((thread) => thread.threadId)).toEqual([threadB, threadA]);
      expect(output.nextCursor).toBeNull();
      expect(output.counts).toEqual({ total: 2, open: 2, in_progress: 0, closed: 0 });

      const entryA = output.threads[1];
      expect(entryA?.jobId).toBe(jobA);
      expect(entryA?.jobTitle).toBe("Founding Engineer");
      expect(entryA?.jobPublished).toBe(true);
      expect(entryA?.candidatePersonId).toBe(candidateId);
      // No grant on this pair -> the handle (ADR-0200).
      expect(entryA?.candidateName).toMatch(/^[0-9A-Z]{4}$/);
      expect(entryA?.employerParticipantPersonId).toBe(employerId);
      expect(entryA?.messageCount).toBe(1);
      expect(entryA?.snippet).toBe("Thread A");
      // Zero-fill: no workstate row was ever written for these threads.
      expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
      expect(entryA?.workstate).toEqual({
        status: "open",
        assigneePersonId: null,
        assigneeName: null,
      });

      // Reads log NO impressions.
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("paginates by keyset cursor: limit is honored, pages never overlap, the final page's nextCursor is null; 0 and 51 are input rejects", async () => {
    const { threadId: threadA } = await seedThread({ pitch: "Entry one" });
    await tick();
    const { threadId: threadB } = await seedThread({
      jobId: await seedPublishedJob("Role B"),
      pitch: "Entry two",
    });
    await tick();
    const { threadId: threadC } = await seedThread({
      jobId: await seedPublishedJob("Role C"),
      pitch: "Entry three",
    });

    const { client, close } = await connectedClient();
    try {
      const page1 = await call(client, "list_employer_threads", { limit: 2 });
      const output1 = listOutput.parse(page1.structuredContent);
      expect(output1.threads.map((thread) => thread.threadId)).toEqual([threadC, threadB]);
      expect(output1.nextCursor).not.toBeNull();
      // counts are organization-wide regardless of the page cut.
      expect(output1.counts.total).toBe(3);

      const page2 = await call(client, "list_employer_threads", {
        limit: 2,
        cursor: output1.nextCursor as string,
      });
      const output2 = listOutput.parse(page2.structuredContent);
      expect(output2.threads.map((thread) => thread.threadId)).toEqual([threadA]);
      expect(output2.nextCursor).toBeNull();

      for (const limit of [0, 51]) {
        const rejected = await call(client, "list_employer_threads", { limit });
        expect(rejected.isError).toBe(true);
      }
    } finally {
      await close();
    }
  });

  it("a malformed cursor refuses with ONE stable message (never a raw decode error)", async () => {
    await seedThread();
    const { client, close } = await connectedClient();
    try {
      for (const cursor of ["garbage", "eyJ4IjoxfQ", "!!!"]) {
        const result = await call(client, "list_employer_threads", { cursor });
        expect(result.isError).toBe(true);
        expect(first(result.content).text).toBe(INVALID_CURSOR);
      }
    } finally {
      await close();
    }
  });
});

describe("get_employer_thread (read, no gate)", () => {
  it("shares the same confirmation draft only with the confirmer's connection", async () => {
    const { threadId, jobId } = await seedThread();
    const { personId: colleague } = await createCandidateProfile(t.db, {
      resume: employerResume(),
    });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: colleague, role: "admin" });
    await setPersonTimeZone(t.db, { personId: employerId, timeZone: "Asia/Tokyo" });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidateId, jobId });
    const startsAt = futureSlotStart(5);
    const slot = await proposeInterviewSlot(t.db, viewer, { candidacyId: candidacy.id, startsAt });
    const { confirmedAt } = await confirmInterviewSlot(t.db, viewer, {
      slotId: slot.id,
      actorPersonId: employerId,
    });
    for (const personId of [employerId, colleague, null]) {
      const { client, close } = await connectedClient({
        ...gateContext(),
        locale: "ja",
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      try {
        const { thread } = getOutput.parse(
          (await call(client, "get_employer_thread", { threadId })).structuredContent,
        );
        if (personId === employerId)
          expect(thread.interviewDraft).toEqual({
            body: interviewDraftText(startsAt, "ja", "Asia/Tokyo"),
            source: { kind: "interview_confirmed", occurredAt: confirmedAt?.toISOString() },
          });
        else expect(thread).not.toHaveProperty("interviewDraft");
      } finally {
        await close();
      }
    }
  });
  it("the job's owner who was never seated replies through reply_to_candidate, reads senderSide employer, and a member who is neither staff nor admin reads viewerCanReply false", async () => {
    const { threadId, jobId } = await seedThread();
    const owner = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Second Assignee" } }),
    });
    const member = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Unrelated Colleague" } }),
    });
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: owner.personId, role: "member" },
      { organizationId, personId: member.personId, role: "member" },
    ]);
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId, personId: owner.personId, role: "owner" });

    const { client, close } = await connectedClient();
    try {
      await tick();
      const replied = await call(client, "reply_to_candidate", {
        senderPersonId: owner.personId,
        threadId,
        body: "Following up as the assignee.",
      });
      expect(replied.isError, JSON.stringify(replied.structuredContent)).toBeUndefined();
      const output = getOutput.parse(
        (await call(client, "get_employer_thread", { threadId })).structuredContent,
      );
      expect(
        output.thread.messages.map((message) => [message.senderPersonId, message.senderSide]),
      ).toEqual([
        [employerId, "employer"],
        [owner.personId, "employer"],
      ]);
      // The seated participant is still the entry's record, not the judgement.
      expect(output.thread.employerParticipantPersonId).toBe(employerId);
      // A person-less (unbound) credential is nobody in the chat, so its
      // viewerCanReply is false.
      expect(output.thread.viewerCanReply).toBe(false);
    } finally {
      await close();
    }

    // viewerCanReply is evaluated for the credential's OWN person: the seated
    // employer (the fixture's admin) and the never-seated owner read true, the
    // member who is neither staff nor admin reads false.
    for (const [personId, expected] of [
      [employerId, true],
      [owner.personId, true],
      [member.personId, false],
    ] as const) {
      const bound = await connectedClient({
        ...gateContext(),
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      try {
        const output = getOutput.parse(
          (await call(bound.client, "get_employer_thread", { threadId })).structuredContent,
        );
        expect(output.thread.viewerCanReply, personId).toBe(expected);
      } finally {
        await bound.close();
      }
    }
  });

  it("carries the shared contact values only while the candidate stands — none before a share, none after erasure", async () => {
    const { threadId } = await seedThread();
    await t.db
      .update(persons)
      .set({ email: "hanako@example.com" })
      .where(eq(persons.id, candidateId));
    const readThread = async (client: Client) =>
      getOutput.parse((await call(client, "get_employer_thread", { threadId })).structuredContent)
        .thread;

    const { client, close } = await connectedClient();
    try {
      expect(Object.keys(await readThread(client))).not.toContain("sharedContacts");
      // Planted directly — the tests sit outside the writer sweep.
      await t.db.insert(contactShareRecords).values({
        provenance: "provided",
        occurredAt: new Date(),
        personToken: candidateToken,
        granteeOrganizationId: organizationId,
        subject: "email",
        grantTrigger: "scheduling",
      });
      expect((await readThread(client)).sharedContacts).toEqual({ email: "hanako@example.com" });
      // Erasure takes the candidate axis away; the value-free ledger row
      // survives unlinkably and resolves to nothing.
      await deletePerson(t.db, candidateId);
      const erased = await readThread(client);
      expect(erased.candidatePersonId).toBeNull();
      expect(Object.keys(erased)).not.toContain("sharedContacts");
    } finally {
      await close();
    }
  });

  it("nonexistent and cross-organization threads refuse with ONE identical message", async () => {
    await seedThread();
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignCandidate = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Hana External" } }),
    });
    const foreignEmployer = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Taro External" } }),
    });
    const foreignThread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: otherOrganizationId,
      participants: [
        { personId: foreignCandidate.personId, role: "candidate" },
        { personId: foreignEmployer.personId, role: "employer" },
      ],
    });

    const { client, close } = await connectedClient();
    try {
      for (const threadId of [crypto.randomUUID(), foreignThread.id]) {
        const result = await call(client, "get_employer_thread", { threadId });
        expect(result.isError).toBe(true);
        expect(first(result.content).text).toBe(NO_SUCH_THREAD);
      }
    } finally {
      await close();
    }
  });
});

describe("reply_to_candidate under the publish-state delegation", () => {
  it("a reply on an UNPUBLISHED job refuses job_not_published", async () => {
    const { threadId, jobId } = await seedThread();
    await unpublishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    const { client, close } = await connectedClient();
    try {
      const args = { senderPersonId: employerId, threadId, body: "Following up." };
      const refused = await call(client, "reply_to_candidate", args);
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/job not published/);

      expect(await employerMessages(threadId)).toHaveLength(1); // the seeded pitch only
    } finally {
      await close();
    }
  });

  it("the published-job gate reads the chat's CURRENT topic: an unpublished earlier topic no longer blocks the reply, and an unpublished current one does", async () => {
    const { threadId, jobId: jobA } = await seedThread();
    await unpublishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: jobA, expectedVersion: 1 },
    );
    const jobB = await seedPublishedJob("Second Role");
    // A later mutual on job B turned the pair's chat to it.
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: jobB } });
    const { client, close } = await connectedClient();
    try {
      const args = { senderPersonId: employerId, threadId, body: "Following up about Job B." };
      const admitted = await call(client, "reply_to_candidate", args);
      expect(admitted.isError).toBeUndefined();
      expect(await employerMessages(threadId)).toHaveLength(2);

      await unpublishJobPosting(
        t.db,
        viewer,
        { side: "staff", personId: null },
        { jobId: jobB, expectedVersion: 1 },
      );
      const refused = await call(client, "reply_to_candidate", args);
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/job not published/);
      expect(await employerMessages(threadId)).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("one publish state, shared spine: the delegation that admits propose_jobs admits the continuation reply on the SAME job", async () => {
    const { threadId, jobId } = await seedThread();
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    const { client, close } = await connectedClient();
    try {
      // The employer's proposal opens the engagement (ADR-0135).
      const proposed = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobId],
      });
      expect(proposed.isError, JSON.stringify(proposed.structuredContent)).toBeUndefined();

      // …and the SAME published job admits the continuation reply:
      // one rule.
      await tick();
      const replied = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "Excuse the additional message.",
      });
      expect(replied.isError).toBeUndefined();
      const output = replyOutput.parse(replied.structuredContent);
      expect(output.message.body).toBe("Excuse the additional message.");
      expect(output.message.senderPersonId).toBe(employerId); // the person, never the credential
      expect(output.notificationsPublished).toBe(true);
      const rows = await employerMessages(threadId);
      expect(rows).toHaveLength(2);
      // The MCP reply is agent-authored, while the seeded opening message
      // rides postMessage's human-default origin.
      expect(rows.map((row) => row.origin).sort()).toEqual(["agent", "human"]);
      expect(rows.find((row) => row.body === "Excuse the additional message.")?.origin).toBe(
        "agent",
      );

      // Unpublish withdraws the delegation: the next reply freezes.
      await unpublishJobPosting(
        t.db,
        viewer,
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      );
      const frozen = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "One more line.",
      });
      expect(frozen.isError).toBe(true);
      expect(first(frozen.content).text).toMatch(/job not published/);
      expect(await employerMessages(threadId)).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("round-trips agent and human origins through the reply and thread outputs", async () => {
    // Both seeded messages ride postMessage's origin DEFAULT — the web
    // human path exactly; only agent write paths pass `origin: "agent"`.
    const { threadId } = await seedThread({ pitch: "Outreach from a person." });
    await tick();
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidateId,
        body: "Reply from a person.",
      },
      "candidate",
    );

    const { client, close } = await connectedClient();
    try {
      await tick();
      const replied = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "Update from the agent.",
      });
      expect(replied.isError).toBeUndefined();
      expect(replyOutput.parse(replied.structuredContent).message.origin).toBe("agent");

      const detail = await call(client, "get_employer_thread", { threadId });
      expect(detail.isError).toBeUndefined();
      const thread = getOutput.parse(detail.structuredContent).thread;
      expect(
        thread.messages.map((message) => ({
          sender: message.senderPersonId,
          origin: message.origin,
        })),
      ).toEqual([
        { sender: employerId, origin: "human" },
        { sender: candidateId, origin: "human" },
        { sender: employerId, origin: "agent" },
      ]);
    } finally {
      await close();
    }
  });

  it("pre-gate scope refusals: a nonexistent thread, another organization's thread (about a job, the agreed terms, or nothing) and an erased candidate (on a job thread and a topicless one) refuse IDENTICALLY — every byte of the result — write nothing", async () => {
    const { threadId } = await seedThread();
    const { threadId: topiclessThreadId } = await seedTopiclessThread();

    // Another organization's threads with the same two people, in every shape
    // this tool answers on at home: about a job, the agreed terms, and nothing.
    const home = { organizationId, viewer };
    organizationId = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    viewer = { organizationId, viewerToken: crypto.randomUUID() };
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employerId, role: "admin" });
    const foreignJob = await seedThread();
    const foreignAgreement = await seedAgreementThread();
    const foreignTopicless = await seedTopiclessThread();
    ({ organizationId, viewer } = home);

    const REFUSAL = refusalResult(NO_REPLYABLE_THREAD, { code: "not_found" });
    const messageIds = async () =>
      (await t.db.select({ id: messages.id }).from(messages)).map((row) => row.id).sort();
    const rowsBefore = await messageIds();
    expect(rowsBefore.length).toBeGreaterThan(0);

    const { client, close } = await connectedClient();
    try {
      const reply = (id: string) =>
        call(client, "reply_to_candidate", {
          senderPersonId: employerId,
          threadId: id,
          body: "x",
        });
      const nonexistent = await reply(crypto.randomUUID());
      expect(nonexistent).toEqual(REFUSAL);
      for (const foreign of [foreignJob, foreignAgreement, foreignTopicless]) {
        const refused = await reply(foreign.threadId);
        expect(refused).toEqual(nonexistent);
        expect(JSON.stringify(refused)).toBe(JSON.stringify(nonexistent));
      }

      // Erase the candidate: their participant row CASCADEs away, so neither
      // thread has a candidate to answer anymore — with a job or without one.
      await deletePerson(t.db, candidateId);
      const rowsAfterErasure = await messageIds();
      for (const erased of [threadId, topiclessThreadId]) {
        const refused = await reply(erased);
        expect(refused).toEqual(nonexistent);
        expect(JSON.stringify(refused)).toBe(JSON.stringify(nonexistent));
      }

      // Pre-gate refusals: no message writes anywhere — the id set of the
      // whole table is what it was (the erasure aside).
      expect(rowsAfterErasure.every((id) => rowsBefore.includes(id))).toBe(true);
      expect(await messageIds()).toEqual(rowsAfterErasure);
    } finally {
      await close();
    }
  });

  it("refuses a member who is neither the job's staff nor an admin without writing", async () => {
    const { threadId } = await seedThread();
    const third = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Jiro Thirdparty" } }),
    });
    // On this organization's roster, so the sender clears the roster fence
    // and the refusal below is the seam's voice check — the
    // axis this test is actually about, kept isolated.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: third.personId, role: "member" });

    const { client, close } = await connectedClient();
    try {
      await tick();
      const result = await call(client, "reply_to_candidate", {
        senderPersonId: third.personId,
        threadId,
        body: "Send without participating.",
      });
      expect(result.isError).toBe(true);
      expect(first(result.content).text).toBe(
        "the sender is neither assigned staff (owner or interviewer) of the chat's job nor an admin who can see it",
      );
      const rows = await t.db.select().from(messages).where(eq(messages.threadId, threadId));
      expect(rows).toHaveLength(1); // the seeded pitch only
    } finally {
      await close();
    }
  });

  it("whitespace-only / empty body is a Zod input reject BEFORE any resolution: nothing written", async () => {
    const { threadId } = await seedThread();
    const { client, close } = await connectedClient();
    try {
      for (const body of ["", "   ", "\n\t "]) {
        const result = await call(client, "reply_to_candidate", {
          senderPersonId: employerId,
          threadId,
          body,
        });
        expect(result.isError).toBe(true);
        expect(first(result.content).text).not.toBe(NO_REPLYABLE_THREAD);
        expect(first(result.content).text).not.toMatch(/pending|approv/i);
      }
      expect(await employerMessages(threadId)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("over-ceiling body is a Zod input reject BEFORE any resolution: nothing written (ADR-0153)", async () => {
    const { threadId } = await seedThread();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "a".repeat(MESSAGE_BODY_MAX_LENGTH + 1),
      });
      expect(result.isError).toBe(true);
      expect(first(result.content).text).not.toBe(NO_REPLYABLE_THREAD);
      expect(first(result.content).text).not.toMatch(/pending|approv/i);
      expect(await employerMessages(threadId)).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("reply_to_candidate on a thread about no job", () => {
  /**
   * The web reply first (the staff member as the sender, the default human
   * origin — exactly what `replyToThread` in apps/web writes), then the agent's
   * reply on the very same thread: one agent-origin row, and the same
   * deliveries — compared, not only counted, so a later change to whom such a
   * thread notifies moves both sides together.
   */
  async function expectReplyLikeTheWeb(threadId: string): Promise<void> {
    await tick();
    const web = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: employerId,
        body: "Reply from the screen.",
      },
      "employer",
    );
    const webDeliveries = await messageDeliveries(web.message.id);
    // Not an empty-to-empty comparison: the candidate is really notified.
    expect(webDeliveries).toEqual([{ kind: "message_received", recipientToken: candidateToken }]);
    const countDeliveryRows = async () =>
      (await t.db.select({ id: notificationDeliveries.id }).from(notificationDeliveries)).length;
    const deliveriesBefore = await countDeliveryRows();
    const employerRowsBefore = (await employerMessages(threadId)).length;

    const { client, close } = await connectedClient();
    try {
      await tick();
      const replied = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "Reply from the AI agent.",
      });
      expect(replied.isError, JSON.stringify(replied.structuredContent)).toBeUndefined();
      const output = replyOutput.parse(replied.structuredContent);
      expect(output.message.senderPersonId).toBe(employerId);
      expect(output.message.origin).toBe("agent");
      expect(output.notificationsPublished).toBe(true);

      const rows = await employerMessages(threadId);
      expect(rows).toHaveLength(employerRowsBefore + 1);
      const written = rows.find((row) => row.id === output.message.messageId);
      expect(written?.origin).toBe("agent");
      expect(written?.body).toBe("Reply from the AI agent.");

      expect(await messageDeliveries(output.message.messageId)).toEqual(webDeliveries);
      // And nothing else: the whole table grew by exactly the web reply's count.
      expect((await countDeliveryRows()) - deliveriesBefore).toBe(webDeliveries.length);
    } finally {
      await close();
    }
  }

  /** `request_material` anchored on the same thread still refuses, and files nothing. */
  async function expectMaterialAskStillRefuses(threadId: string): Promise<void> {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "request_material", {
        requesterPersonId: employerId,
        threadId,
        kind: "resume",
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "not_found" },
      });
      expect(await t.db.select().from(materialRequests)).toEqual([]);
    } finally {
      await close();
    }
  }

  it("a thread whose topic turned to the agreed terms takes the reply like the web reply box — and request_material still refuses there", async () => {
    const { threadId } = await seedAgreementThread();
    await expectReplyLikeTheWeb(threadId);
    await expectMaterialAskStillRefuses(threadId);
  });

  it("a thread about the agreed terms from birth (a terms-only proposal answered interested) takes the reply like the web reply box", async () => {
    const { threadId } = await seedBornAgreementThread();
    await expectReplyLikeTheWeb(threadId);
  });

  it("a topicless thread takes the reply like the web reply box — and request_material still refuses there", async () => {
    const { threadId } = await seedTopiclessThread();
    await expectReplyLikeTheWeb(threadId);
    await expectMaterialAskStillRefuses(threadId);
  });

  it("the published-job check reads the CURRENT topic only: once the thread is about the agreed terms, unpublishing the earlier job does not block the reply", async () => {
    const { threadId, jobId } = await seedAgreementThread();
    await unpublishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    const { client, close } = await connectedClient();
    try {
      await tick();
      const replied = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "Following up on the terms.",
      });
      expect(replied.isError, JSON.stringify(replied.structuredContent)).toBeUndefined();
      expect(replyOutput.parse(replied.structuredContent).notificationsPublished).toBe(true);
      expect(await employerMessages(threadId)).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("the seam's refusals stand on a topicless thread exactly as on a job thread: not_thread_staff, not_employer_participant, thread_closed — zero writes each", async () => {
    const { threadId } = await seedTopiclessThread();
    const third = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Jiro Thirdparty" } }),
    });
    // Both on the roster, so each clears the roster fence and the
    // refusal is the seam's own — the internal-applicant shape for the candidate.
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: third.personId, role: "member" },
      { organizationId, personId: candidateId, role: "member" },
    ]);
    const threadRows = async () =>
      (await t.db.select({ id: messages.id }).from(messages).where(eq(messages.threadId, threadId)))
        .map((row) => row.id)
        .sort();
    const rowsBefore = await threadRows();
    expect(rowsBefore).toHaveLength(1); // the seeded opening message only

    const { client, close } = await connectedClient();
    try {
      const outsider = await call(client, "reply_to_candidate", {
        senderPersonId: third.personId,
        threadId,
        body: "Send without participating.",
      });
      expect(outsider.isError).toBe(true);
      expect(toolErrorEnvelopeOf(outsider)?.error).toEqual({
        code: "refused",
        reason: "not_thread_staff",
      });

      const candidateSeat = await call(client, "reply_to_candidate", {
        senderPersonId: candidateId,
        threadId,
        body: "Write as a candidate using an employer key.",
      });
      expect(candidateSeat.isError).toBe(true);
      expect(toolErrorEnvelopeOf(candidateSeat)?.error).toEqual({
        code: "refused",
        reason: "not_employer_participant",
      });

      await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
      const closed = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "Send to a closed chat.",
      });
      expect(closed.isError).toBe(true);
      expect(toolErrorEnvelopeOf(closed)?.error).toEqual({
        code: "refused",
        reason: "thread_closed",
      });

      expect(await threadRows()).toEqual(rowsBefore);
    } finally {
      await close();
    }
  });
});

describe("reply_to_candidate cannot write as the candidate side", () => {
  /** Every message on the thread, whoever sent it — the pitch included. */
  async function threadMessages(threadId: string) {
    return await t.db.select().from(messages).where(eq(messages.threadId, threadId));
  }

  /** The internal-applicant shape: the thread's candidate is also on the roster. */
  async function seedInternalApplicantThread(): Promise<string> {
    const { threadId } = await seedThread();
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidateId, role: "member" });
    return threadId;
  }

  it("bound key on the same person: the persona fence passes, the side fence refuses — zero writes", async () => {
    const threadId = await seedInternalApplicantThread();

    const { client, close } = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId: candidateId, realm: "employer" },
    });
    try {
      await tick();
      const result = await call(client, "reply_to_candidate", {
        senderPersonId: candidateId,
        threadId,
        body: "Binding leaves the seat unchanged.",
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)?.error).toEqual({
        code: "refused",
        reason: "not_employer_participant",
      });
      expect(await threadMessages(threadId)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("the employer participant still replies normally on the same thread (the fence is per-seat, not a freeze)", async () => {
    const threadId = await seedInternalApplicantThread();

    const { client, close } = await connectedClient();
    try {
      await tick();
      const result = await call(client, "reply_to_candidate", {
        senderPersonId: employerId,
        threadId,
        body: "Write from the employer seat.",
      });
      expect(result.isError).toBeUndefined();
      expect(await employerMessages(threadId)).toHaveLength(2);
    } finally {
      await close();
    }
  });
});

describe("save_thread_workstate (the ungated arm)", () => {
  it("patches status and assignee independently, preserving omitted fields and clearing assignment on explicit null", async () => {
    const { threadId } = await seedThread();
    const { client, close } = await connectedClient();
    try {
      const assigned = await call(client, "save_thread_workstate", {
        threadId,
        status: "in_progress",
        assigneePersonId: employerId,
      });
      expect(assigned.isError).toBeUndefined();
      expect(workstateOutput.parse(assigned.structuredContent).workstate).toMatchObject({
        status: "in_progress",
        assigneePersonId: employerId,
      });

      // A status-only patch preserves the assignee.
      await tick();
      const closed = await call(client, "save_thread_workstate", { threadId, status: "closed" });
      expect(workstateOutput.parse(closed.structuredContent).workstate).toMatchObject({
        status: "closed",
        assigneePersonId: employerId,
      });

      // Explicit null clears the assignee while preserving the status.
      await tick();
      const cleared = await call(client, "save_thread_workstate", {
        threadId,
        assigneePersonId: null,
      });
      expect(workstateOutput.parse(cleared.structuredContent).workstate).toMatchObject({
        status: "closed",
        assigneePersonId: null,
      });

      // The list surface reflects the saved state through the same read model.
      const list = await call(client, "list_employer_threads", {});
      const entry = first(listOutput.parse(list.structuredContent).threads);
      expect(entry.workstate).toEqual({
        status: "closed",
        assigneePersonId: null,
        assigneeName: null,
      });
    } finally {
      await close();
    }
  });

  it("typed refusals map verbatim: unknown thread and unknown assignee; an empty patch is an input reject — zero writes each", async () => {
    const { threadId } = await seedThread();

    const { client, close } = await connectedClient();
    try {
      const noThread = await call(client, "save_thread_workstate", {
        threadId: crypto.randomUUID(),
        status: "closed",
      });
      expect(noThread.isError).toBe(true);
      expect(first(noThread.content).text).toBe("no such chat in this organization");

      // Persons are service-global: only a nonexistent assignee refuses.
      const noAssignee = await call(client, "save_thread_workstate", {
        threadId,
        assigneePersonId: crypto.randomUUID(),
      });
      expect(noAssignee.isError).toBe(true);
      expect(first(noAssignee.content).text).toBe("no such assignee in this organization");

      const emptyPatch = await call(client, "save_thread_workstate", { threadId });
      expect(emptyPatch.isError).toBe(true);
      expect(first(emptyPatch.content).text).toContain("empty patch");

      expect(await t.db.select().from(threadWorkstates)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("get_employer_thread carries the proposals made after the chat opened", () => {
  it("lists options for the chat returned by a selection", async () => {
    const { threadId, agreementId } = await seedBornAgreementThread();
    const { candidacyId } = await proposeConversationInterviewSlot(t.db, viewer, {
      topic: { kind: "agreement", agreementId },
      personId: candidateId,
      startsAt: futureSlotStart(30),
    });
    const { call, close } = await connectedClient();
    try {
      const detail = await call("get_pipeline_candidacy", { candidacyId });
      const { candidacy: selection } = z
        .object(getPipelineCandidacyTool.outputSchema)
        .parse(detail.structuredContent);
      expect(selection.threadId).toBe(threadId);
      const options = await call("list_proposal_options", {
        actorPersonId: employerId,
        threadId: selection.threadId,
      });
      expect(options.structuredContent?.terms).toMatchObject({
        current: { state: "mutual", threadId },
      });
    } finally {
      await close();
    }
  });

  it("checks the current chat on both calls and refuses missing, foreign, closed and erased targets alike", async () => {
    const { threadId, jobId } = await seedThread();
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Another company" }).returning(),
    );
    const foreign = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: otherOrg.id,
      participants: [
        { personId: candidateId, role: "candidate" },
        { personId: employerId, role: "employer" },
      ],
    });
    const { call, close } = await connectedClient();
    try {
      const options = (id: string) =>
        call("list_proposal_options", { actorPersonId: employerId, threadId: id });
      const propose = (id: string) =>
        call("propose_jobs", { actorPersonId: employerId, threadId: id, jobIds: [jobId] });
      const rows = async () => ({
        proposals: await t.db.select().from(interests),
        notifications: await t.db
          .select({ id: notificationDeliveries.id })
          .from(notificationDeliveries)
          .orderBy(notificationDeliveries.id),
      });
      const absent = crypto.randomUUID();
      const missing = await options(absent);
      expect(toolErrorEnvelopeOf(missing)?.error).toEqual({ code: "not_found" });
      const rejected = async (id: string) => {
        const before = await rows();
        expect(await options(id)).toEqual(missing);
        expect(await propose(id)).toEqual(missing);
        expect(await rows()).toEqual(before);
      };
      await rejected(absent);
      await rejected(foreign.id);
      expect((await options(threadId)).isError).toBeUndefined();
      await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
      await rejected(threadId);
      const next = await seedThread({ jobId });
      await deletePerson(t.db, candidateId);
      await rejected(next.threadId);
    } finally {
      await close();
    }
  });

  it.each(["job", "agreed terms"])(
    "uses the chat that started on %s to propose a different job to its candidate",
    async (topic) => {
      if (topic === "job") {
        const { jobId } = await seedThread();
        await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
      } else {
        await seedBornAgreementThread();
      }
      const { client, close } = await connectedClient();
      try {
        const { threads } = listOutput.parse(
          (await call(client, "list_employer_threads", {})).structuredContent,
        );
        const { threadId } = first(threads);
        const before = getOutput.parse(
          (await call(client, "get_employer_thread", { threadId })).structuredContent,
        );
        expect(before.thread.proposals).toEqual([]);

        await tick();
        const jobB = await seedPublishedJob("Job B");
        const target = { actorPersonId: employerId, threadId: before.thread.threadId };
        const options = await call(client, "list_proposal_options", target);
        expect(options.isError, JSON.stringify(options.content)).toBeUndefined();
        const { jobs } = z
          .object(listProposalOptionsTool.outputSchema)
          .parse(options.structuredContent);
        const other = first(jobs.filter((job) => job.title === "Job B"));
        expect(other).toMatchObject({ jobId: jobB, proposable: true });
        const proposed = await call(client, "propose_jobs", { ...target, jobIds: [other.jobId] });
        expect(proposed.isError, JSON.stringify(proposed.content)).toBeUndefined();
        expect(await listPersonMatchCards(t.db, { personId: candidateId })).toContainEqual(
          expect.objectContaining({ jobId: jobB, proposalOfferedAt: expect.any(Date) }),
        );
        const after = getOutput.parse(
          (await call(client, "get_employer_thread", { threadId })).structuredContent,
        );
        expect(after.thread.proposals).toEqual([
          {
            occurredAt: expect.any(String),
            actor: { personId: employerId, name: "Taro Recruiter" },
            jobs: [{ jobId: jobB, interestId: expect.any(String), title: "Job B" }],
            terms: null,
            open: true,
            termsOpen: false,
          },
        ]);
        const candidateSide = await getConversationForPerson(t.db, {
          personId: candidateId,
          threadId,
        });
        expect(candidateSide?.proposals).toEqual(
          after.thread.proposals.map((bundle) => ({
            ...bundle,
            occurredAt: new Date(bundle.occurredAt),
          })),
        );
      } finally {
        await close();
      }
    },
  );
});

describe("get_employer_thread lists the proposals the credential's person can see (ADR-0149)", () => {
  it("a job read by its assignees alone is in the assignee's answer and nowhere in a non-assignee's or a person-less credential's", async () => {
    const { threadId, jobId } = await seedThread();
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    const seedStaff = async (name: string) => {
      const { personId } = await createCandidateProfile(t.db, {
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      });
      await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
      return personId;
    };
    const assigneeId = await seedStaff("Jiro Handler");
    const memberId = await seedStaff("Saburo NotAssigned");
    const assigneeToken = first(
      await t.db.select().from(persons).where(eq(persons.id, assigneeId)),
    ).subjectToken;
    const assignedTitle = "Assigned Role 7c1e";
    const assignedJob = await seedPublishedJob(assignedTitle);
    await saveJobPeople(t.db, viewer, {
      jobId: assignedJob,
      actorPersonId: assigneeId,
      people: { owners: [assigneeId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: assignedJob,
      assigneeOnly: true,
      actorPersonId: assigneeId,
    });
    const visibleJob = await seedPublishedJob("Visible Role");
    await tick();
    await proposeJobs(t.db, viewer, {
      actorToken: assigneeToken,
      personToken: candidateToken,
      jobIds: [assignedJob, visibleJob],
      viewer: staffInboxViewer(assigneeId),
    });

    const read = async (personId: string | null) => {
      const { client, close } = await connectedClient({
        ...gateContext(),
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      try {
        const result = await call(client, "get_employer_thread", { threadId });
        return {
          text: JSON.stringify(result),
          jobs: getOutput
            .parse(result.structuredContent)
            .thread.proposals.map((bundle) => bundle.jobs.map((job) => job.jobId)),
        };
      } finally {
        await close();
      }
    };

    const asAssignee = await read(assigneeId);
    expect(asAssignee.jobs).toEqual([[assignedJob, visibleJob]]);
    expect(asAssignee.text).toContain(assignedTitle);
    for (const personId of [memberId, employerId, null]) {
      const answer = await read(personId);
      expect(answer.jobs).toEqual([[visibleJob]]);
      expect(answer.text).not.toContain(assignedTitle);
      expect(answer.text).not.toContain(assignedJob);
    }
  });
});

describe("the thread tools read a chat by the topic periods the credential's person can see (ADR-0149, ADR-0177)", () => {
  it("a chat that turned to or from a job read by its assignees alone answers with the other periods only; a chat read as a record lists as closed and takes no write", async () => {
    const seedStaff = async (name: string) => {
      const { personId } = await createCandidateProfile(t.db, {
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      });
      await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
      return personId;
    };
    const assigneeId = await seedStaff("Jiro Handler");
    const memberId = await seedStaff("Saburo NotAssigned");
    const assignedTitle = "Assigned Role 4b9d";
    const assignedJob = await seedPublishedJob(assignedTitle);
    await saveJobPeople(t.db, viewer, {
      jobId: assignedJob,
      actorPersonId: assigneeId,
      people: { owners: [assigneeId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: assignedJob,
      assigneeOnly: true,
      actorPersonId: assigneeId,
    });
    const openJob = await seedPublishedJob("Open Role");
    const say = async (threadId: string, personId: string, body: string) => {
      await tick();
      await postMessage(
        t.db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId,
          senderPersonId: personId,
          body,
        },
        "candidate",
      );
    };
    // One chat turns from the open job to the assigned one, the other the opposite way.
    const forward = await seedThread({ jobId: openJob, pitch: "before: company" });
    await say(forward.threadId, candidateId, "before: candidate");
    await tick();
    await switchThreadTopic(t.db, {
      threadId: forward.threadId,
      topic: { kind: "job", ref: assignedJob },
    });
    await say(forward.threadId, candidateId, "after: candidate");

    const { personId: secondId } = await createCandidateProfile(t.db, {
      resume: candidateResume({ basics: { name: "Jiro Sato" } }),
    });
    const backward = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: assignedJob },
      participants: [
        { personId: secondId, role: "candidate" },
        { personId: assigneeId, role: "employer" },
      ],
    });
    await say(backward.id, secondId, "before: candidate");
    await tick();
    await switchThreadTopic(t.db, { threadId: backward.id, topic: { kind: "job", ref: openJob } });
    await say(backward.id, secondId, "after: candidate");

    const read = async (personId: string | null) => {
      const { client, close } = await connectedClient({
        ...gateContext(),
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      try {
        const listed = await call(client, "list_employer_threads", {});
        const list = listOutput.parse(listed.structuredContent);
        const detail = async (threadId: string) => {
          const result = await call(client, "get_employer_thread", { threadId });
          const { thread } = getOutput.parse(result.structuredContent);
          return {
            bodies: thread.messages.map((message) => message.body),
            jobId: thread.jobId,
            earlier: thread.earlierTopics.length,
            hasSlotProposal: thread.slotProposal !== undefined,
            text: JSON.stringify(result),
          };
        };
        const refusal = async (name: string, args: Record<string, unknown>) => {
          const result = await call(client, name, args);
          return result.isError === true ? first(result.content).text : null;
        };
        return {
          total: list.counts.total,
          closed: list.counts.closed,
          status: Object.fromEntries(
            list.threads.map((thread) => [thread.threadId, thread.workstate.status]),
          ),
          listText: JSON.stringify(listed),
          forward: await detail(forward.threadId),
          backward: await detail(backward.id),
          reply: await refusal("reply_to_candidate", {
            senderPersonId: personId ?? memberId,
            threadId: forward.threadId,
            body: "Reply to the record.",
          }),
          triage: await refusal("save_thread_workstate", {
            threadId: forward.threadId,
            status: "in_progress",
          }),
        };
      } finally {
        await close();
      }
    };

    const messagesBefore = await t.db.select().from(messages);
    for (const personId of [memberId, employerId, null]) {
      const answer = await read(personId);
      expect(answer.total).toBe(2);
      expect(answer.closed).toBe(1);
      expect(answer.status).toEqual({ [forward.threadId]: "closed", [backward.id]: "open" });
      expect(answer.forward).toMatchObject({
        bodies: ["before: company", "before: candidate"],
        jobId: openJob,
        earlier: 0,
        hasSlotProposal: false,
      });
      expect(answer.backward).toMatchObject({
        bodies: ["after: candidate"],
        jobId: openJob,
        earlier: 0,
      });
      expect(answer.reply).toBe(NO_REPLYABLE_THREAD);
      expect(answer.triage).toBe(NO_SUCH_THREAD);
      for (const text of [answer.listText, answer.forward.text, answer.backward.text]) {
        expect(text).not.toContain(assignedTitle);
        expect(text).not.toContain(assignedJob);
      }
      expect(answer.forward.text).not.toContain("after:");
      expect(answer.backward.text).not.toContain("before:");
    }
    expect(await t.db.select().from(messages)).toEqual(messagesBefore);
    expect(await t.db.select().from(threadWorkstates)).toEqual([]);

    const asAssignee = await read(assigneeId);
    expect(asAssignee.status).toEqual({ [forward.threadId]: "open", [backward.id]: "open" });
    expect(asAssignee.forward.bodies).toEqual([
      "before: company",
      "before: candidate",
      "after: candidate",
    ]);
    expect(asAssignee.backward.bodies).toEqual(["before: candidate", "after: candidate"]);
    expect(asAssignee.forward.text).toContain(assignedTitle);
    expect(asAssignee.triage).toBeNull();
  });
});

describe("get_employer_thread counts a record of the pair's other chat only for the credential's person its seat exists for (ADR-0149, ADR-0229)", () => {
  it("terms recorded in a chat about a job read by its assignees alone are in the assignee's answer and nowhere in a non-assignee's or a person-less credential's", async () => {
    const { threadId } = await seedThread();
    const seedStaff = async (name: string) => {
      const { personId } = await createCandidateProfile(t.db, {
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      });
      await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
      return personId;
    };
    const assigneeId = await seedStaff("Jiro Handler");
    const memberId = await seedStaff("Saburo NotAssigned");
    const assignedJob = await seedPublishedJob("Assigned Role");
    await saveJobPeople(t.db, viewer, {
      jobId: assignedJob,
      actorPersonId: assigneeId,
      people: { owners: [assigneeId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: assignedJob,
      assigneeOnly: true,
      actorPersonId: assigneeId,
    });
    // The chat being read ends, and the pair's next chat is about the assigned job.
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    await tick();
    const other = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: assignedJob },
      participants: [
        { personId: candidateId, role: "candidate" },
        { personId: assigneeId, role: "employer" },
      ],
    });
    const { agreementId } = await recordAgreement(t.db, viewer, {
      actorPersonId: assigneeId,
      threadId: other.id,
    });

    const read = async (personId: string | null) => {
      const { client, close } = await connectedClient({
        ...gateContext(),
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
      try {
        const result = await call(client, "get_employer_thread", { threadId });
        return {
          text: JSON.stringify(result),
          agreement: getOutput.parse(result.structuredContent).thread.agreement,
        };
      } finally {
        await close();
      }
    };
    const everyAnswer = async () => {
      const asAssignee = await read(assigneeId);
      for (const personId of [memberId, employerId, null]) {
        const answer = await read(personId);
        expect(answer.agreement).toBeNull();
        expect(answer.text).not.toContain(agreementId);
        expect(answer.text).not.toContain(other.id);
      }
      return asAssignee.agreement;
    };

    expect(await everyAnswer()).toMatchObject({ id: agreementId, answer: null });
    await answerAgreement(t.db, { personToken: candidateToken, agreementId, answer: "proceed" });
    expect(await everyAnswer()).toMatchObject({ id: agreementId, answer: "proceed" });
  });
});

describe("get_employer_thread carries the slot-proposal overlap", () => {
  it("slotProposal has exactly three keys, bounded by the credential's person's own availability; the candidate's other interval never leaves, and a personless credential gets basis null", async () => {
    const { threadId, jobId } = await seedThread();
    const HOUR = 3_600_000;
    const base = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR);
    const at = (hours: number) => new Date(base.getTime() + hours * HOUR);
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employerId, role: "admin" })
      .onConflictDoNothing();
    await addAvailabilitySlot(t.db, {
      personId: candidateId,
      startsAt: at(0),
      endsAt: at(4),
      source: "manual",
    });
    const evening = await addAvailabilitySlot(t.db, {
      personId: candidateId,
      startsAt: at(10),
      endsAt: at(12),
      source: "manual",
    });
    await addAvailabilitySlot(t.db, {
      personId: employerId,
      startsAt: at(2),
      endsAt: at(6),
      source: "manual",
    });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidateId,
      jobId: await seedPublishedJob("Another job"),
    });
    const other = await proposeInterviewSlot(t.db, viewer, {
      candidacyId: candidacy.id,
      startsAt: at(3),
      endsAt: at(4),
    });
    await confirmInterviewSlot(t.db, viewer, { slotId: other.id });
    const asPerson = await connectedClient({
      ...gateContext(),
      credential: { scopes: ["*"], personId: employerId, realm: "employer" },
    });
    try {
      const initial = await call(asPerson.client, "get_employer_thread", { threadId });
      expect(getOutput.parse(initial.structuredContent).thread.slotProposal).toBeUndefined();
      await reachMutualForTest(t.db, { personId: candidateId, jobId });
      const read = await call(asPerson.client, "get_employer_thread", { threadId });
      expect(read.isError).toBeUndefined();
      const output = getOutput.parse(read.structuredContent);
      expect(Object.keys(output.thread.slotProposal ?? {}).sort()).toEqual([
        "basis",
        "basisNames",
        "overlap",
      ]);
      expect(output.thread.slotProposal).toEqual({
        basis: "viewer",
        basisNames: [],
        overlap: [{ startsAt: at(2).toISOString(), endsAt: at(3).toISOString() }],
      });
      const wire = JSON.stringify(read.structuredContent);
      expect(wire).not.toContain(evening.startsAt.toISOString());
      expect(wire).not.toContain(evening.id);
      const actor = { side: "staff", personId: null } as const;
      const posting = { jobId, expectedVersion: 1 };
      await unpublishJobPosting(t.db, viewer, actor, posting);
      const unpublished = await call(asPerson.client, "get_employer_thread", { threadId });
      expect(getOutput.parse(unpublished.structuredContent).thread.slotProposal).toBeUndefined();
      await publishJobPosting(t.db, viewer, actor, posting);
    } finally {
      await asPerson.close();
    }
    const personless = await connectedClient();
    try {
      const read = await call(personless.client, "get_employer_thread", { threadId });
      expect(getOutput.parse(read.structuredContent).thread.slotProposal).toEqual({
        basis: null,
        basisNames: [],
        overlap: [],
      });
    } finally {
      await personless.close();
    }
  });
});
