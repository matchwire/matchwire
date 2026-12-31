import crypto from "node:crypto";
import {
  createCandidateProfile,
  createJobPosting,
  findOpenThreadForPair,
  notificationDeliveries,
  orgMemberships,
  organizations,
  persons,
  proposalRequests,
  publishJobPosting,
  saveJobPeople,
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
  employerThreadEntrySchema,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getConversationTool, listConversationsTool } from "./conversation-tools";
import { getEmployerThreadTool, listEmployerThreadsTool } from "./employer-thread-tools";
import { requestProposalTool } from "./proposal-request-tools";
import { proposeJobsTool } from "./proposal-tools";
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
  requestProposalTool,
  proposeJobsTool,
  listConversationsTool,
  getConversationTool,
  listEmployerThreadsTool,
  getEmployerThreadTool,
];

let t: TestDb;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let employerId: string;
let employerToken: string;
let jobId: string;
let anotherJobId: string;
let threadId: string;
let viewer: ViewerContext;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

async function seedPublishedJob(title: string): Promise<string> {
  const { jobId: id } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting(title),
  });
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId: id, expectedVersion: 1 },
  );
  await saveJobPeople(
    t.db,
    { organizationId },
    { jobId: id, actorPersonId: null, people: { owners: [employerId], interviewers: [] } },
  );
  return id;
}

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Hiring Inc." }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, { resume: candidateResume() }));
  ({ personId: employerId } = await createCandidateProfile(t.db, { resume: employerResume() }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  employerToken = first(
    await t.db.select().from(persons).where(eq(persons.id, employerId)),
  ).subjectToken;
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employerId, role: "member" });
  jobId = await seedPublishedJob("Role A");
  anotherJobId = await seedPublishedJob("Role B");
  // The pair became mutual: the composer opened the pair's ONE chat with the
  // job as its topic — the premise of a request.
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

/** Both faces in one test: the candidate asks, the employer proposes. */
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

async function requestRows() {
  return await t.db.select().from(proposalRequests);
}

async function candidateDetail(client: Client) {
  return conversationDetailSchema.parse(
    (await call(client, "get_conversation", { personId: candidateId, threadId })).structuredContent
      ?.conversation,
  );
}

async function employerDetail(client: Client) {
  return employerThreadDetailSchema.parse(
    (await call(client, "get_employer_thread", { threadId })).structuredContent?.thread,
  );
}

describe("request_proposal and proposalRequest in conversation tools", () => {
  it("the request is ONE row and ONE proposal_requested delivery; both realms read it open; propose_jobs from the chat closes it on both sides and history keeps the request", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      // Before: nothing open on either side.
      expect((await candidateDetail(candidate)).proposalRequest).toBeNull();
      const employerDetailBefore = await employerDetail(employer);
      expect(employerDetailBefore.proposalRequest).toBeNull();
      expect(employerDetailBefore.proposalRequestedAt).toBeNull();
      expect(employerDetailBefore.proposalRequests).toEqual([]);
      const kindsBefore = await deliveryKinds();

      const requested = await call(candidate, "request_proposal", {
        personId: candidateId,
        threadId,
      });
      expect(requested.isError).toBeUndefined();
      expect(requested.structuredContent).toMatchObject({ notificationsPublished: true });
      const requestId = requested.structuredContent?.requestId as string;
      const requestedAt = requested.structuredContent?.requestedAt as string;
      expect(typeof requestId).toBe("string");
      expect(await requestRows()).toHaveLength(1);
      expect(await deliveryKinds()).toEqual([...kindsBefore, "proposal_requested"].sort());

      // The candidate's own conversation: the chip's fact.
      const mine = await candidateDetail(candidate);
      expect(mine.proposalRequest).toEqual({ requestId, requestedAt });
      expect(mine.proposalRequests).toEqual([{ requestId, requestedAt }]);

      // The employer's inbox row and room: the same fold.
      const rows = (await call(employer, "list_employer_threads", { limit: 10 })).structuredContent
        ?.threads as unknown[];
      const row = employerThreadEntrySchema.parse(rows[0]);
      expect(row.threadId).toBe(threadId);
      expect(row.proposalRequestedAt).toBe(requestedAt);
      const theirs = await employerDetail(employer);
      expect(theirs.proposalRequest).toEqual({ requestId, requestedAt });
      expect(theirs.proposalRequestedAt).toBe(requestedAt);
      expect(theirs.proposalRequests).toEqual([{ requestId, requestedAt }]);

      // A second request while one is open: already_requested, zero writes.
      const again = await call(candidate, "request_proposal", { personId: candidateId, threadId });
      expect(again.isError).toBe(true);
      expect(refusalOf(again)).toMatchObject({ code: "refused", reason: "already_requested" });
      expect(await requestRows()).toHaveLength(1);

      // The company answers by proposing from the chat: the request closes.
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [anotherJobId],
      });
      expect(proposed.isError).toBeUndefined();
      const employerDetailAfter = await employerDetail(employer);
      expect(employerDetailAfter.proposalRequest).toBeNull();
      expect(employerDetailAfter.proposalRequestedAt).toBeNull();
      expect(employerDetailAfter.proposalRequests).toEqual([{ requestId, requestedAt }]);
      expect(employerDetailAfter.proposals).toHaveLength(1);
      const afterRows = (await call(employer, "list_employer_threads", { limit: 10 }))
        .structuredContent?.threads as unknown[];
      expect(employerThreadEntrySchema.parse(afterRows[0]).proposalRequestedAt).toBeNull();
      const mineAfter = await candidateDetail(candidate);
      expect(mineAfter.proposalRequest).toBeNull();
      expect(mineAfter.proposalRequests).toEqual([{ requestId, requestedAt }]);
      expect(mineAfter.proposals).toHaveLength(1);

      // Closed by the proposal, a new request lands.
      const second = await call(candidate, "request_proposal", { personId: candidateId, threadId });
      expect(second.isError).toBeUndefined();
      expect(await requestRows()).toHaveLength(2);
      expect((await candidateDetail(candidate)).proposalRequests).toHaveLength(2);
    } finally {
      await close();
    }
  });
});
