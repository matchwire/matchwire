import {
  agreements,
  createCandidateProfile,
  createJobPosting,
  findOpenThreadForPair,
  jobStaffAssignments,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
  threadTopics,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  reachMutualForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  conversationDetailSchema,
  employerThreadDetailSchema,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreementTool, getAgreementTool, recordAgreementTool } from "./agreement-tools";
import { getConversationTool, listConversationsTool } from "./conversation-tools";
import { getEmployerThreadTool, listEmployerThreadsTool } from "./employer-thread-tools";
import { withdrawFromSelectionTool } from "./selection-tools";
import { getPatrolDigestTool } from "./patrol-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  work: [{ name: "Acme", position: "SRE", provenance: "provided" }],
  desiredLocations: ["JP-13"],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  mobility: "open_to_move",
  openToWork: true,
});

const employerResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Recruiter", summary: "Recruiter." },
});

const ALL_TOOLS = [
  withdrawFromSelectionTool,
  recordAgreementTool,
  getAgreementTool,
  answerAgreementTool,
  getPatrolDigestTool,
  listConversationsTool,
  getConversationTool,
  listEmployerThreadsTool,
  getEmployerThreadTool,
];

let t: TestDb;
let organizationId: string;
let candidateId: string;
let employerId: string;
let employerToken: string;
let jobId: string;
let threadId: string;
let viewer: ViewerContext;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Agreement Inc." }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, { resume: candidateResume() }));
  ({ personId: employerId } = await createCandidateProfile(t.db, { resume: employerResume() }));
  employerToken = first(
    await t.db.select().from(persons).where(eq(persons.id, employerId)),
  ).subjectToken;
  await t.db.insert(orgMemberships).values({ organizationId, personId: employerId, role: "admin" });
  ({ jobId } = await createJobPosting(t.db, viewer, { posting: publishablePosting("Role A") }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  // The pair became mutual: the composer opened the pair's ONE chat with the
  // job as its topic — the premise of a record.
  await reachMutualForTest(t.db, { personId: candidateId, jobId, employerToken });
  const opened = await findOpenThreadForPair(t.db, { organizationId, personId: candidateId });
  if (opened === undefined) throw new Error("the mutual did not open the pair's chat");
  threadId = opened.id;
});

const employerContext = (): ToolContext => ({
  db: t.db,
  viewer,
  credential: { scopes: ["*"], personId: employerId, realm: "employer" },
});
const candidateContext = (): ToolContext => ({
  db: t.db,
  viewer,
  credential: { scopes: ["*"], personId: candidateId, realm: "candidate" },
});

async function connectedClient(ctx: ToolContext) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/** Both faces in one test: the employer records, the candidate answers. */
async function bothFaces() {
  const employer = await connectedClient(employerContext());
  const candidate = await connectedClient(candidateContext());
  return {
    employer: employer.client,
    candidate: candidate.client,
    async close() {
      await employer.close();
      await candidate.close();
    },
  };
}

const refusalOf = (result: ToolCallResult) =>
  toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;

async function deliveryKinds(): Promise<string[]> {
  return (await t.db.select().from(notificationDeliveries)).map((d) => d.kind).sort();
}

async function messageCount(): Promise<number> {
  return (await t.db.select({ id: messages.id }).from(messages)).length;
}

async function topicRows() {
  return await t.db
    .select()
    .from(threadTopics)
    .where(eq(threadTopics.threadId, threadId))
    .orderBy(asc(threadTopics.openedAt), asc(threadTopics.id));
}

describe("record_agreement → get_patrol_digest → get_agreement → answer_agreement (AC3 a)", () => {
  it("the record is ONE row and ONE candidate item; proceed turns the chat's topic into the agreement and both realms' conversation reads carry the same fold", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const deliveryKindsBefore = await deliveryKinds();
      const messagesBefore = await messageCount();
      const recorded = await call(employer, "record_agreement", {
        actorPersonId: employerId,
        threadId,
      });
      expect(recorded.isError).toBeUndefined();
      expect(recorded.structuredContent).toMatchObject({ notificationsPublished: true });
      const agreementId = recorded.structuredContent?.agreementId as string;
      expect(typeof agreementId).toBe("string");
      expect(await deliveryKinds()).toEqual([...deliveryKindsBefore, "agreement_recorded"].sort());

      // The candidate's patrol digest: one open item of kind agreement, keyed by the record.
      const digest = await call(candidate, "get_patrol_digest", { personId: candidateId });
      expect(digest.isError).toBeUndefined();
      const needsBefore = digest.structuredContent?.needs_person as {
        entries: { kind: string; ref: string; url: string; companyName: string }[];
        totalCounts: Record<string, number>;
      };
      expect(needsBefore.totalCounts.agreement).toBe(1);
      expect(needsBefore.entries.find((entry) => entry.kind === "agreement")).toMatchObject({
        ref: agreementId,
        companyName: "Agreement Inc.",
        url: `/decisions/agreement/${agreementId}`,
      });

      const read = await call(candidate, "get_agreement", { personId: candidateId, agreementId });
      expect(read.isError).toBeUndefined();
      expect(read.structuredContent?.agreement).toMatchObject({
        agreementId,
        companyName: "Agreement Inc.",
        threadId,
        answered: false,
        answer: null,
        answeredAt: null,
      });
      // AC2: the wire carries nothing of the terms — the key set is exactly this.
      expect(Object.keys(read.structuredContent?.agreement as object).sort()).toEqual(
        ["agreementId", "companyName", "threadId", "recordedAt", "answered", "answer", "answeredAt"]
          .slice()
          .sort(),
      );

      // The employer thread shows the record awaiting the answer.
      const waiting = employerThreadDetailSchema.parse(
        (await call(employer, "get_employer_thread", { threadId })).structuredContent?.thread,
      );
      expect(waiting.agreement).toMatchObject({ id: agreementId, answer: null });
      expect(waiting.topic).toMatchObject({ kind: "job", jobId });

      const proceeded = await call(candidate, "answer_agreement", {
        personId: candidateId,
        agreementId,
        answer: "proceed",
      });
      expect(proceeded.isError).toBeUndefined();
      expect(proceeded.structuredContent).toMatchObject({
        answer: "proceed",
        topicSwitched: true,
        threadId,
        notificationsPublished: true,
      });
      expect(await deliveryKinds()).toEqual(
        [...deliveryKindsBefore, "agreement_recorded", "agreement_answered"].sort(),
      );

      // The candidate's conversation: the topic IS the agreement, the job under earlierTopics.
      const detail = conversationDetailSchema.parse(
        (await call(candidate, "get_conversation", { personId: candidateId, threadId }))
          .structuredContent?.conversation,
      );
      expect(detail.topic).toEqual({
        kind: "agreement",
        agreementId,
        openedAt: expect.any(String),
      });
      expect(detail.earlierTopics).toMatchObject([{ kind: "job", jobId }]);
      expect(detail.jobId).toBeNull();
      // The company still names itself on a jobless chat.
      expect(detail.companyName).toBe("Agreement Inc.");

      // The employer side reads the same fold (parity).
      const listed = await call(employer, "list_employer_threads", {});
      const entries = listed.structuredContent?.threads as { threadId: string; topic: unknown }[];
      expect(entries.find((entry) => entry.threadId === threadId)?.topic).toMatchObject({
        kind: "agreement",
        agreementId,
      });
      const agreed = employerThreadDetailSchema.parse(
        (await call(employer, "get_employer_thread", { threadId })).structuredContent?.thread,
      );
      expect(agreed.topic).toMatchObject({ kind: "agreement", agreementId });
      expect(agreed.agreement).toMatchObject({ id: agreementId, answer: "proceed" });
      expect(agreed.jobId).toBeNull();

      // The seat is answered: the item left the queue, the read still resolves.
      const after = await call(candidate, "get_patrol_digest", { personId: candidateId });
      const needsAfter = after.structuredContent?.needs_person as typeof needsBefore;
      expect(needsAfter.totalCounts.agreement).toBe(0);
      expect(
        (await call(candidate, "get_agreement", { personId: candidateId, agreementId }))
          .structuredContent?.agreement,
      ).toMatchObject({ answered: true, answer: "proceed" });

      // AC2 history pin: no message was written, one topic row was.
      expect(await messageCount()).toBe(messagesBefore);
      const topics = await topicRows();
      expect(topics).toHaveLength(2);
      expect(topics[1]).toMatchObject({ kind: "agreement", ref: agreementId });
      // Nothing on the conversation wire holds terms: the detail's key set is pinned.
      expect(Object.keys(detail).sort()).toEqual(
        [
          "threadId",
          "jobId",
          "jobTitle",
          "jobPublished",
          "counterpartName",
          "messageCount",
          "latestMessageAt",
          "snippet",
          "receivedAt",
          "companyName",
          "topic",
          "earlierTopics",
          "triage",
          "triageState",
          "messages",
          "proposals",
          "proposalRequest",
          "proposalRequests",
          "replyDraft",
        ].sort(),
      );
      await call(candidate, "withdraw_from_selection", { personId: candidateId, agreementId });
      const fresh = await call(employer, "record_agreement", {
        actorPersonId: employerId,
        threadId,
      });
      const next = fresh.structuredContent?.agreementId;
      expect(next).toEqual(expect.any(String));
      expect(next).not.toBe(agreementId);
      expect(
        (
          await call(candidate, "answer_agreement", {
            personId: candidateId,
            agreementId: next,
            answer: "proceed",
          })
        ).structuredContent,
      ).toMatchObject({ topicSwitched: true, threadId });
      expect((await topicRows()).map((row) => row.ref)).toEqual([jobId, agreementId, next]);
    } finally {
      await close();
    }
  });
});

describe("decline (AC3 b)", () => {
  it("writes the answer: topicSwitched false", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const recorded = await call(employer, "record_agreement", {
        actorPersonId: employerId,
        threadId,
      });
      const agreementId = recorded.structuredContent?.agreementId as string;
      const declined = await call(candidate, "answer_agreement", {
        personId: candidateId,
        agreementId,
        answer: "decline",
      });
      expect(declined.isError).toBeUndefined();
      expect(declined.structuredContent).toMatchObject({
        answer: "decline",
        topicSwitched: false,
        threadId,
      });
    } finally {
      await close();
    }
  });
});

describe("the company's voice records", () => {
  it("the job's owner who was never seated records the agreed terms through an unbound staff key", async () => {
    const owner = first(
      await t.db
        .insert(persons)
        .values({ name: "Second Assignee", resume: employerResume() as never })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: owner.id, role: "member" });
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId, personId: owner.id, role: "owner" });
    const unbound = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId: null, realm: "employer" },
    });
    try {
      const recorded = await call(unbound.client, "record_agreement", {
        actorPersonId: owner.id,
        threadId,
      });
      expect(recorded.isError, JSON.stringify(recorded.structuredContent)).toBeUndefined();
      const [row] = await t.db.select().from(agreements);
      expect(row).toMatchObject({
        id: recorded.structuredContent?.agreementId,
        recordedByPersonId: owner.id,
      });
    } finally {
      await unbound.close();
    }
  });
});

describe("refusals write nothing (AC3 c)", () => {
  it("thread_not_found / not_thread_staff", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const rowCount = async () => (await t.db.select().from(agreements)).length;
      const stranger = first(
        await t.db
          .insert(persons)
          .values({ name: "Another Assignee", resume: employerResume() as never })
          .returning(),
      );
      await t.db
        .insert(orgMemberships)
        .values({ organizationId, personId: stranger.id, role: "member" });

      const garbage = await call(employer, "record_agreement", {
        actorPersonId: employerId,
        threadId: crypto.randomUUID(),
      });
      expect(garbage.isError).toBe(true);
      expect(refusalOf(garbage)).toMatchObject({ code: "refused", reason: "thread_not_found" });

      // A member who is neither the job's staff nor an admin, reached through
      // an UNBOUND staff key: a bound key hears the registry's persona_mismatch
      // first, and the seam's not_thread_staff is only reachable
      // past the roster fence.
      const unbound = await connectedClient({
        db: t.db,
        viewer,
        credential: { scopes: ["*"], personId: null, realm: "employer" },
      });
      try {
        const offChat = await call(unbound.client, "record_agreement", {
          actorPersonId: stranger.id,
          threadId,
        });
        expect(offChat.isError).toBe(true);
        expect(refusalOf(offChat)).toMatchObject({ code: "refused", reason: "not_thread_staff" });
      } finally {
        await unbound.close();
      }
      // A bound key naming another person is refused by the registry, before the seam.
      const mismatched = await call(employer, "record_agreement", {
        actorPersonId: stranger.id,
        threadId,
      });
      expect(refusalOf(mismatched)).toMatchObject({
        code: "forbidden",
        reason: "persona_mismatch",
      });
      expect(await rowCount()).toBe(0);

      // Another person's record, a garbage id: one refusal, no oracle.
      const notMine = await call(candidate, "get_agreement", {
        personId: candidateId,
        agreementId: crypto.randomUUID(),
      });
      expect(notMine.isError).toBe(true);
      expect(refusalOf(notMine)).toMatchObject({ code: "not_found" });
    } finally {
      await close();
    }
  });
});
