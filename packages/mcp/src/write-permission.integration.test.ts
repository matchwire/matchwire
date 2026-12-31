import {
  confirmInterviewSlot,
  createCandidateProfile,
  createJobPosting,
  jobs,
  openThread,
  organizations,
  orgMemberships,
  persons,
  proposeInterviewSlot,
  publishJobPosting,
  staffRecordViewer,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cancelConfirmedInterviewTool,
  recordInterviewIntentTool,
  respondInterviewSlotTool,
} from "./candidate-slot-tools";
import { replyToConversationTool } from "./conversation-tools";
import { expressInterestTool } from "./interest-tools";
import { proposeInterviewSlotTool } from "./pipeline-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  mobility: "actively_looking",
  openToWork: true,
});

const ALL_TOOLS = [
  expressInterestTool,
  replyToConversationTool,
  respondInterviewSlotTool,
  cancelConfirmedInterviewTool,
  recordInterviewIntentTool,
  proposeInterviewSlotTool,
];

let t: TestDb;
let viewer: ViewerContext;
let candidateId: string;
let candidateToken: string;
/** Published job with a conversation thread and engine exposure — the interest and reply targets. */
let openJobId: string;
let threadId: string;
/** Published job with an applied candidacy and one future proposed slot — the slot-response target. */
let slotCandidacyId: string;
let proposedSlotId: string;
/** Published job whose candidacy already interviewed (confirmed past slot) — the continue target. */
let doneCandidacyId: string;
let doneSlotId: string;
/** Published job whose candidacy holds a confirmed future slot — the cancel target. */
let confirmedSlotId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

async function seedPublishedJob(title: string): Promise<string> {
  const { jobId } = await createJobPosting(t.db, viewer, { posting: publishablePosting(title) });
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  return jobId;
}

beforeEach(async () => {
  await truncateAll(t.db);
  const organizationId = first(
    await t.db.insert(organizations).values({ name: "permission organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, { resume: candidateResume() }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  const staff = first(
    await t.db
      .insert(persons)
      .values({ name: "Hiring Staff", resume: candidateResume() })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role: "member" });

  openJobId = await seedPublishedJob("Founding Engineer");
  await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId: openJobId });
  threadId = (
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: openJobId },
      participants: [
        { personId: candidateId, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    })
  ).id;

  const slotJobId = await seedPublishedJob("Staff SRE");
  ({
    candidacy: { id: slotCandidacyId },
  } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: slotJobId }));
  const startsAt = futureSlotStart(14);
  ({ id: proposedSlotId } = await proposeInterviewSlot(t.db, viewer, {
    candidacyId: slotCandidacyId,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
  }));

  const doneJobId = await seedPublishedJob("Platform Engineer");
  ({
    candidacy: { id: doneCandidacyId },
  } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: doneJobId }));
  await transitionCandidacy(t.db, staffRecordViewer(viewer), {
    candidacyId: doneCandidacyId,
    to: "interviewing",
  });
  const done = await seedInterviewSlotForTest(t.db, viewer, {
    candidacyId: doneCandidacyId,
    startsAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
  });
  await confirmInterviewSlot(t.db, viewer, { slotId: done.id });
  doneSlotId = done.id;

  const confirmedJobId = await seedPublishedJob("Site Reliability Lead");
  const {
    candidacy: { id: confirmedCandidacyId },
  } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: confirmedJobId });
  const confirmedStartsAt = futureSlotStart(21);
  const confirmed = await proposeInterviewSlot(t.db, viewer, {
    candidacyId: confirmedCandidacyId,
    startsAt: confirmedStartsAt,
    endsAt: new Date(confirmedStartsAt.getTime() + 60 * 60 * 1000),
  });
  await confirmInterviewSlot(t.db, viewer, { slotId: confirmed.id });
  confirmedSlotId = confirmed.id;
});

/** A candidate's connected AI: the scopes the person granted, bound to the person. */
function connection(scopes: readonly string[]): ToolContext {
  const credential: ToolCredential = {
    scopes,
    personId: candidateId,
    realm: "candidate",
  };
  return { db: t.db, viewer, credential };
}

const WRITE_SCOPES = ["intent:write", "conversation:write", "application:write"] as const;

async function call(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const { client, close } = await connectTools(ALL_TOOLS, ctx);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await close();
  }
}

/** The five outward moves, each with the arguments its fixture prepared. */
function outwardMoves(): Array<{ name: string; args: Record<string, unknown> }> {
  return [
    {
      name: "express_interest",
      args: {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId: openJobId,
      },
    },
    {
      name: "reply_to_conversation",
      args: { personId: candidateId, threadId, body: "I would like to talk." },
    },
    {
      name: "respond_interview_slot",
      args: {
        personId: candidateId,
        candidacyId: slotCandidacyId,
        slotId: proposedSlotId,
        response: "accepted",
      },
    },
    {
      name: "record_interview_intent",
      args: {
        personId: candidateId,
        candidacyId: doneCandidacyId,
        slotId: doneSlotId,
        verdict: "continue",
      },
    },
    {
      name: "cancel_confirmed_interview",
      args: { personId: candidateId, slotId: confirmedSlotId },
    },
  ];
}

describe("a candidate's connected AI writes on its scopes alone (R1)", () => {
  it("with the write scopes, every outward move succeeds", async () => {
    const ctx = connection(WRITE_SCOPES);
    for (const move of outwardMoves()) {
      const result = await call(ctx, move.name, move.args);
      expect(result.isError, `${move.name}: ${result.content[0]?.text}`).toBeFalsy();
    }
  });
});

describe("the employer face keeps the published-job rule (R1)", () => {
  it("an outward move on an unpublished job is refused in publication vocabulary", async () => {
    const employer: ToolContext = {
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId: null, realm: "employer" },
    };
    const candidacyJob = first(await t.db.select().from(jobs).where(eq(jobs.title, "Staff SRE")));
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, candidacyJob.id));
    const startsAt = futureSlotStart(21);
    const refused = await call(employer, "propose_interview_slot", {
      candidacyId: slotCandidacyId,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000).toISOString(),
    });
    expect(refused.isError).toBe(true);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
      code: "refused",
      reason: "job_not_published",
    });
    const text = refused.content[0]?.text ?? "";
    expect(text).toMatch(/job not published/);
    expect(text).not.toMatch(/delegat|approv/i);

    // Republishing restores the move: the rule is the posting being live.
    await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, candidacyJob.id));
    const passed = await call(employer, "propose_interview_slot", {
      candidacyId: slotCandidacyId,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000).toISOString(),
    });
    expect(passed.isError, passed.content[0]?.text).toBeFalsy();
  });
});
