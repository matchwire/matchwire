import {
  addAvailabilitySlot,
  candidacies,
  createCandidateProfile,
  createJobPosting,
  interviewSlots,
  jobs,
  openThread,
  organizations,
  persons,
  publishJobPosting,
  recordInterest,
  requisitions,
  threads,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { proposeConversationInterviewSlotTool } from "./conversation-slot-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

const NO_SUCH_ENGAGEMENT = "no such chat with this candidate and topic in this organization";

// Relative slot instants: a fixed future date here expires
// and turns every propose call into a refusal at once.
const slotStart = futureSlotStart(30);
const slotStartIso = slotStart.toISOString();
const slotEndIso = new Date(slotStart.getTime() + 30 * 60 * 1000).toISOString();

const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Interview", summary: "Eight years in SRE." },
  openToWork: true,
});

let t: TestDb;
let viewer: ViewerContext;
let candidateId: string;
let candidateToken: string;
let employerId: string;
let employerToken: string;
let jobId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const organizationId = first(
    await t.db.insert(organizations).values({ name: "conversation-slot organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  const employer = first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Recruiter", resume: candidateResume() })
      .returning(),
  );
  employerId = employer.id;
  employerToken = employer.subjectToken;
  ({ jobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Founding Engineer"),
  }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
});

/** A scout thread on the job with the candidate as `candidate` participant. */
async function seedConversation(onJobId: string = jobId): Promise<void> {
  await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: viewer.organizationId,
    subject: { kind: "job", ref: onJobId },
    participants: [
      { personId: candidateId, role: "candidate" },
      { personId: employerId, role: "employer" },
    ],
  });
}

/** Both sides `interested` — the pair folds MUTUAL (ADR-0084). */
async function seedMutual(onJobId: string = jobId): Promise<void> {
  await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId: onJobId });
  await recordInterest(t.db, viewer, {
    actorToken: employerToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: candidateToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 120_000),
  });
  await recordInterest(t.db, viewer, {
    actorToken: candidateToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidateToken,
    jobId: onJobId,
    occurredAt: new Date(Date.now() - 60_000),
  });
}

async function seedEngagement(onJobId: string = jobId): Promise<void> {
  await seedConversation(onJobId);
  await seedMutual(onJobId);
}

function gateContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

async function connectedClient(ctx: ToolContext = gateContext()) {
  return await connectTools([proposeConversationInterviewSlotTool], ctx);
}

async function call(client: Client, args: Record<string, unknown>): Promise<ToolCallResult> {
  return (await client.callTool({
    name: "propose_conversation_interview_slot",
    arguments: args,
  })) as ToolCallResult;
}

async function slotRows() {
  return await t.db.select().from(interviewSlots);
}

const output = z.object(proposeConversationInterviewSlotTool.outputSchema);

describe("propose under the publish-state delegation", () => {
  it("opens the pair's selection record and writes a candidacy-parented slot on a published job", async () => {
    await seedEngagement();
    expect(await t.db.select().from(candidacies)).toHaveLength(0);
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
        endsAt: slotEndIso,
      });
      expect(result.isError).toBeUndefined();
      const out = output.parse(result.structuredContent);
      expect(out.slot.candidacyId).not.toBeNull();
      expect(out.slot.status).toBe("proposed");

      // ADR-0089: the first proposal on the mutual pair IS the entrance of
      // the selection record; no container is written.
      const records = await t.db.select().from(candidacies);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        id: out.slot.candidacyId,
        personId: candidateId,
        state: "applied",
      });
    } finally {
      await close();
    }
  });

  it("an UNPUBLISHED job refuses job_not_published on the real pair, filing NOTHING; zero writes", async () => {
    await seedEngagement();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/job not published/);
      expect(toolErrorEnvelopeOf(refused)).toMatchObject({
        error: {
          code: "refused",
          reason: "job_not_published",
        },
      });
      expect(await slotRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("one chat per company: the slot proposal reads the topic history", () => {
  it("an EARLIER topic's job still proposes — a later mutual on a second job turns the pair's chat to it, and the slot on the first job lands on that job's own record", async () => {
    await seedEngagement();
    const { jobId: jobB } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Second Role"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: jobB, expectedVersion: 1 },
    );
    // The second mutual re-topics the pair's one chat instead of opening another.
    await seedMutual(jobB);
    expect(await t.db.select().from(threads)).toHaveLength(1);
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
        endsAt: slotEndIso,
      });
      expect(result.isError).toBeUndefined();
      const out = output.parse(result.structuredContent);
      expect(out.slot.candidacyId).not.toBeNull();
      const records = await t.db.select().from(candidacies);
      expect(records).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("stable refusals, no existence oracle (AC9)", () => {
  it("an unresolvable person refuses the ONE engagement not-found BEFORE the gate — nothing filed", async () => {
    await seedEngagement();
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, {
        personId: crypto.randomUUID(),
        jobId,
        startsAt: slotStartIso,
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(NO_SUCH_ENGAGEMENT);
      expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });
      expect(await slotRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a non-MUTUAL pair refuses refused/pair_not_mutual", async () => {
    await seedConversation();
    // Employer-side interest only — never mutual.
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    await recordInterest(t.db, viewer, {
      actorToken: employerToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidateToken,
      jobId,
      occurredAt: new Date(),
    });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toMatchObject({
        error: { code: "refused", reason: "pair_not_mutual" },
      });
      expect(await slotRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a pair with a standing record adds the slot to THAT record; a seat that is not open refuses refused/not_accepting with zero writes", async () => {
    await seedEngagement();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidateId, jobId });
    const { client, close } = await connectedClient();
    try {
      const onRecord = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
      });
      expect(onRecord.isError).toBeUndefined();
      expect(output.parse(onRecord.structuredContent).slot.candidacyId).toBe(candidacy.id);
      expect(await t.db.select().from(candidacies)).toHaveLength(1);

      // The seat closes: the opening core refuses typed, nothing written.
      await t.db.update(requisitions).set({ state: "closed" }).where(eq(requisitions.jobId, jobId));
      const before = (await slotRows()).length;
      const refused = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotEndIso,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toMatchObject({
        error: { code: "refused", reason: "not_accepting" },
      });
      expect(await slotRows()).toHaveLength(before);
    } finally {
      await close();
    }
  });

  it("the stated day-of contact round-trips on the slot, null when omitted, and a note-only contact is an input refusal (ADR-0217)", async () => {
    await seedEngagement();
    const { client, close } = await connectedClient();
    try {
      const contact = { email: "interviewer@example.com", note: "Interviewer assigned" };
      const stated = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
        contact,
      });
      expect(stated.isError).toBeUndefined();
      expect(output.parse(stated.structuredContent).slot.contact).toEqual(contact);
      const silent = await call(client, { personId: candidateId, jobId, startsAt: slotEndIso });
      expect(output.parse(silent.structuredContent).slot.contact).toBeNull();
      const noteOnly = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
        contact: { note: "Interviewer assigned" },
      });
      expect(noteOnly.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("a reversed interval refuses refused/interview_slot_date_order with zero writes", async () => {
    await seedEngagement();
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotEndIso,
        endsAt: slotStartIso,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "interview_slot_date_order" },
      });
      expect(await slotRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a start at or before now refuses refused/interview_slot_in_past with zero writes and no structuredContent", async () => {
    await seedEngagement();
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toBeUndefined();
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "interview_slot_in_past" },
      });
      expect(await slotRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("the per-slot word beside the proposal", () => {
  it("answers unknown with nothing registered, within inside the candidate's availability, outside beyond it", async () => {
    await seedEngagement();
    const { client, close } = await connectedClient();
    try {
      const unknown = await call(client, { personId: candidateId, jobId, startsAt: slotStartIso });
      expect(output.parse(unknown.structuredContent).candidateAvailabilityFit).toBe("unknown");
      const start = new Date(slotStartIso);
      await addAvailabilitySlot(t.db, {
        personId: candidateId,
        startsAt: new Date(start.getTime() - 3_600_000),
        endsAt: new Date(start.getTime() + 2 * 3_600_000),
        source: "manual",
      });
      const within = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
        endsAt: slotEndIso,
      });
      expect(output.parse(within.structuredContent).candidateAvailabilityFit).toBe("within");
      const outside = await call(client, {
        personId: candidateId,
        jobId,
        startsAt: new Date(start.getTime() + 5 * 3_600_000).toISOString(),
      });
      expect(output.parse(outside.structuredContent).candidateAvailabilityFit).toBe("outside");
    } finally {
      await close();
    }
  });
});
