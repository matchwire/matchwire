import {
  candidacies,
  confirmInterviewSlot,
  createCandidateProfile,
  createJobPosting,
  interviewSlots,
  jobs,
  listCandidateDecisionsTop,
  organizations,
  proposeInterviewSlot,
  publishJobPosting,
  staffRecordViewer,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { onTestFinished, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { recordInterviewIntentTool } from "./candidate-slot-tools";
import { recordInterviewVerdictTool } from "./pipeline-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  mobility: "actively_looking",
  openToWork: true,
});

const ALL_TOOLS = [recordInterviewVerdictTool, recordInterviewIntentTool];

let t: TestDb;
let viewer: ViewerContext;
let candidateId: string;
let jobId: string;
let candidacyId: string;
/** The COMPLETED confirmed slot (starts_at in the past). */
let doneSlotId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const organizationId = first(
    await t.db.insert(organizations).values({ name: "verdict organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  ({ jobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Founding Engineer"),
  }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  ({
    candidacy: { id: candidacyId },
  } = await openCandidacyForTest(t.db, { personId: candidateId, jobId }));
  await transitionCandidacy(t.db, staffRecordViewer(viewer), { candidacyId, to: "interviewing" });
  const proposed = await seedInterviewSlotForTest(t.db, viewer, {
    candidacyId,
    startsAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
  });
  await confirmInterviewSlot(t.db, viewer, { slotId: proposed.id });
  doneSlotId = proposed.id;
});

function gateContext(credentialPersonId: string | null = null): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: {
      scopes: ["*"],
      personId: credentialPersonId,
      realm: credentialPersonId === null ? "employer" : "candidate",
    },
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

async function slotRow(id: string) {
  return first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, id)));
}

async function candidacyState(): Promise<string> {
  return first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId))).state;
}

const verdictOutput = z.object(recordInterviewVerdictTool.outputSchema);
const intentOutput = z.object(recordInterviewIntentTool.outputSchema);

const errorEnvelope = (result: ToolCallResult) => toolErrorEnvelopeOf(result)?.error;

describe("record_interview_verdict (employer)", () => {
  it("refuses on an UNPUBLISHED job writing nothing; on the published job it records with the state untouched (output type-pinned)", async () => {
    const { client, close } = await connectedClient();
    try {
      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
      const forbidden = await call(client, "record_interview_verdict", {
        candidacyId,
        slotId: doneSlotId,
        verdict: "passed",
      });
      expect(forbidden.isError).toBe(true);
      expect(errorEnvelope(forbidden)?.code).toBe("refused");
      expect(errorEnvelope(forbidden)?.reason).toBe("job_not_published");
      expect((await slotRow(doneSlotId)).employerVerdict).toBeNull();

      await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
      const passed = await call(client, "record_interview_verdict", {
        candidacyId,
        slotId: doneSlotId,
        verdict: "passed",
      });
      expect(passed.isError).toBeUndefined();
      const out = verdictOutput.parse(passed.structuredContent);
      expect(out.slot).toMatchObject({
        slotId: doneSlotId,
        candidacyId,
        employerVerdict: "passed",
      });
      expect(out.slot.employerVerdictAt).not.toBeNull();
      expect(await candidacyState()).toBe("interviewing");
    } finally {
      await close();
    }
  });

  it("refuses a not-yet-happened interview with the interview_not_done envelope, and a slot of another candidacy as one not-found", async () => {
    const future = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    const { client, close } = await connectedClient();
    try {
      const notDone = await call(client, "record_interview_verdict", {
        candidacyId,
        slotId: future.id,
        verdict: "passed",
      });
      expect(notDone.isError).toBe(true);
      expect(errorEnvelope(notDone)).toMatchObject({
        code: "refused",
        reason: "interview_not_done",
      });
      expect((await slotRow(future.id)).employerVerdict).toBeNull();

      const foreign = await call(client, "record_interview_verdict", {
        candidacyId,
        slotId: crypto.randomUUID(),
        verdict: "passed",
      });
      expect(foreign.isError).toBe(true);
      expect(errorEnvelope(foreign)?.code).toBe("not_found");
    } finally {
      await close();
    }
  });
});

describe("record_interview_intent (candidate)", () => {
  it("a foreign-person credential is forbidden (persona binding) and writes nothing", async () => {
    // Credential bound to a DIFFERENT person than the acting personId.
    const other = await createCandidateProfile(t.db, {
      resume: {
        ...candidateResume(),
        basics: { name: "Ichiro Other" },
      },
    });
    const { client, close } = await connectedClient(gateContext(other.personId));
    try {
      const result = await call(client, "record_interview_intent", {
        personId: candidateId,
        candidacyId,
        slotId: doneSlotId,
        verdict: "continue",
      });
      expect(result.isError).toBe(true);
      expect(errorEnvelope(result)?.code).toBe("forbidden");
      expect((await slotRow(doneSlotId)).candidateVerdict).toBeNull();
    } finally {
      await close();
    }
  });

  it("reports re-answers only when request GPC is known off", async () => {
    const calls = await recordSelectionCommits(onTestFinished);
    for (const profileGpc of [undefined, true, false, false]) {
      const { client, close } = await connectedClient({ ...gateContext(candidateId), profileGpc });
      try {
        const recorded = await call(client, "record_interview_intent", {
          personId: candidateId,
          candidacyId,
          slotId: doneSlotId,
          verdict: "continue",
        });
        expect(recorded.isError).toBeUndefined();
        if (profileGpc !== false) expect(calls).toEqual([]);
        else
          expect(calls.at(-1)).toStrictEqual({
            event: "interview_continued",
            personId: candidateId,
            organizationId: viewer.organizationId,
            occurrenceId: expect.any(String),
            candidacyId,
            slotId: doneSlotId,
            occurredAt: (await slotRow(doneSlotId)).candidateVerdictAt?.toISOString(),
            previouslyContinued: true,
          });
      } finally {
        await close();
      }
    }
    expect(calls).toHaveLength(2);
  });

  it("continue records the affirmative intent at once (output type-pinned) with the candidacy state untouched", async () => {
    const { client, close } = await connectedClient(gateContext(candidateId));
    try {
      const recorded = await call(client, "record_interview_intent", {
        personId: candidateId,
        candidacyId,
        slotId: doneSlotId,
        verdict: "continue",
      });
      expect(recorded.isError).toBeUndefined();
      const out = intentOutput.parse(recorded.structuredContent);
      expect(out.slot).toMatchObject({
        slotId: doneSlotId,
        candidateVerdict: "continue",
      });
      expect(out.slot.candidateVerdictAt).not.toBeNull();
      expect((await slotRow(doneSlotId)).candidateVerdict).toBe("continue");
      expect(await candidacyState()).toBe("interviewing");
    } finally {
      await close();
    }
  });

  it("recording continue closes the candidate continue seat and leaves the employer chip material behind", async () => {
    const before = await listCandidateDecisionsTop(t.db, { personId: candidateId });
    expect(before.continue.totalCount).toBe(1);

    const { client, close } = await connectedClient(gateContext(candidateId));
    try {
      const passed = await call(client, "record_interview_intent", {
        personId: candidateId,
        candidacyId,
        slotId: doneSlotId,
        verdict: "continue",
      });
      expect(passed.isError).toBeUndefined();
    } finally {
      await close();
    }

    // The candidate's continue seat is consumed by the record…
    const after = await listCandidateDecisionsTop(t.db, { personId: candidateId });
    expect(after.continue.totalCount).toBe(0);
    // …and the slot row now carries EXACTLY the material the employer advance
    // entry's intent to continue comes from (`doneSlot.candidateVerdict[At]`,
    // pinned end-to-end in packages/db's interview-supply integration suite —
    // the queue read itself is walled out of this package, ADR-0108).
    const slot = await slotRow(doneSlotId);
    expect(slot.candidateVerdict).toBe("continue");
    expect(slot.candidateVerdictAt).not.toBeNull();
  });
});
