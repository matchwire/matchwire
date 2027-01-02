import {
  agreements,
  answerAgreement,
  candidacies,
  candidacyTransitions,
  consentRecords,
  createCandidateProfile,
  createJobPosting,
  evaluationRequestItems,
  evaluationRequests,
  findOpenThreadForPair,
  interviewConfirmations,
  interviewSlots,
  jobs,
  matchDeclines,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
  recordAgreement,
  requisitions,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  reachMutualForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { recordInterviewIntentTool, respondInterviewSlotTool } from "./candidate-slot-tools";
import { proposeConversationInterviewSlotTool } from "./conversation-slot-tools";
import { getEmployerThreadTool } from "./employer-thread-tools";
import {
  declineMaterialRequestTool,
  listMaterialRequestsTool,
  requestMaterialTool,
  shareMaterialTool,
} from "./material-request-tools";
import {
  cancelEvaluationRequestTool,
  getEvaluationRequestTool,
  listEvaluationRequestsTool,
  getEvaluationRequestCandidateTool,
  requestEvaluationResumeTool,
  saveEvaluationRequestItemTool,
} from "./evaluation-request-tools";
import {
  cancelInterviewSlotTool,
  confirmInterviewSlotTool,
  convertCandidacyTool,
  getPipelineCandidacyTool,
  listPipelineCandidaciesTool,
  recordInterviewVerdictTool,
  transitionCandidacyTool,
} from "./pipeline-tools";
import { getSelectionTool, listSelectionsTool, withdrawFromSelectionTool } from "./selection-tools";
import { getCandidateEvaluationTool } from "./talent-pool-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

const slotStartIso = futureSlotStart(30).toISOString();

const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Agreement", summary: "Eight years in SRE." },
  openToWork: true,
});

const EMPLOYER_TOOLS = [
  proposeConversationInterviewSlotTool,
  confirmInterviewSlotTool,
  cancelInterviewSlotTool,
  transitionCandidacyTool,
  convertCandidacyTool,
  recordInterviewVerdictTool,
  getPipelineCandidacyTool,
  listPipelineCandidaciesTool,
  getEmployerThreadTool,
  requestMaterialTool,
  listEvaluationRequestsTool,
  getEvaluationRequestTool,
  saveEvaluationRequestItemTool,
  cancelEvaluationRequestTool,
  getEvaluationRequestCandidateTool,
  requestEvaluationResumeTool,
  getCandidateEvaluationTool,
];
const CANDIDATE_TOOLS = [
  respondInterviewSlotTool,
  recordInterviewIntentTool,
  withdrawFromSelectionTool,
  getSelectionTool,
  listSelectionsTool,
  listMaterialRequestsTool,
  shareMaterialTool,
  declineMaterialRequestTool,
];

let t: TestDb;
let viewer: ViewerContext;
let candidateId: string;
let candidateToken: string;
let jobId: string;
let agreementId: string;
/** The pair's chat — the agreed terms' room, which the two details name as `threadId`. */
let threadId: string;
/** The staff member who recorded the agreement — the seat's owner. */
let recorderId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const organizationId = first(
    await t.db.insert(organizations).values({ name: "agreement-seat organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  const recorder = first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Record", resume: candidateResume() })
      .returning(),
  );
  recorderId = recorder.id;
  // The recorder is not the job's staff: as an admin they hold the company's
  // voice in the chat while the seat's owner set stays the recorder.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: recorder.id, role: "admin" });
  ({ jobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Founding Engineer"),
  }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  // The pair's chat (the mutual on the job opened it), the agreed terms
  // recorded by the recorder and answered proceed — the chat's topic.
  await reachMutualForTest(t.db, {
    personId: candidateId,
    jobId,
    employerToken: recorder.subjectToken,
  });
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidateId });
  if (room === undefined) throw new Error("the mutual did not open the pair's chat");
  threadId = room.id;
  ({ agreementId } = await recordAgreement(
    t.db,
    { organizationId },
    { actorPersonId: recorder.id, threadId: room.id },
  ));
  await answerAgreement(t.db, { personToken: candidateToken, agreementId, answer: "proceed" });
});

function employerContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

function candidateContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: candidateId, realm: "candidate" },
  };
}

async function connectedClient(ctx: ToolContext) {
  return await connectTools(
    ctx.credential.realm === "employer" ? EMPLOYER_TOOLS : CANDIDATE_TOOLS,
    ctx,
  );
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const proposeOutput = z.object(proposeConversationInterviewSlotTool.outputSchema);
const selectionOutput = z.object(getSelectionTool.outputSchema);
const selectionsOutput = z.object(listSelectionsTool.outputSchema);
const pipelineDetailOutput = z.object(getPipelineCandidacyTool.outputSchema);
const threadDetailOutput = z.object(getEmployerThreadTool.outputSchema);
const materialRequestsOutput = z.object(listMaterialRequestsTool.outputSchema);
const transitionOutput = z.object(transitionCandidacyTool.outputSchema);
const convertOutput = z.object(convertCandidacyTool.outputSchema);
const withdrawOutput = z.object(withdrawFromSelectionTool.outputSchema);
const evaluationRequestsOutput = z.object(listEvaluationRequestsTool.outputSchema);
const evaluationRequestOutput = z.object(getEvaluationRequestTool.outputSchema);
const savedItemOutput = z.object(saveEvaluationRequestItemTool.outputSchema);
const candidateEvaluationOutput = z.object(getCandidateEvaluationTool.outputSchema);

const errorEnvelope = (result: ToolCallResult) => toolErrorEnvelopeOf(result)?.error;

/** The seat as every selection contract now carries it: the agreed terms, no job. */
const agreementSeat = () => ({ jobId: null, agreementId, jobTitle: null, jobPublished: false });

/**
 * Propose, accept, confirm, and move the slot into the past — the interview
 * is over, so the verdict verbs are reachable (the interview-verdict tools'
 * own fixture, on the agreed terms).
 */
async function doneInterviewOnAgreement(employer: Client, candidate: Client) {
  const slot = await proposeOnAgreement(employer);
  const responded = await call(candidate, "respond_interview_slot", {
    personId: candidateId,
    candidacyId: slot.candidacyId,
    slotId: slot.slotId,
    response: "accepted",
  });
  expect(responded.isError).toBeUndefined();
  const confirmed = await call(employer, "confirm_interview_slot", {
    candidacyId: slot.candidacyId,
    slotId: slot.slotId,
  });
  expect(confirmed.isError).toBeUndefined();
  const past = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await t.db
    .update(interviewSlots)
    .set({ startsAt: past, endsAt: new Date(past.getTime() + 60 * 60 * 1000) })
    .where(eq(interviewSlots.id, slot.slotId));
  return slot;
}

async function proposeOnAgreement(client: Client) {
  const result = await call(client, "propose_conversation_interview_slot", {
    personId: candidateId,
    agreementId,
    startsAt: slotStartIso,
  });
  expect(result.isError).toBeUndefined();
  return proposeOutput.parse(result.structuredContent).slot;
}

describe("propose_conversation_interview_slot on the agreed terms", () => {
  it("opens the record on the agreement seat {job_id: null, agreement_id} and passes the gate with the pair's job UNPUBLISHED; the jobId arm still refuses job_not_published", async () => {
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    const { client, close } = await connectedClient(employerContext());
    try {
      const slot = await proposeOnAgreement(client);
      expect(slot.status).toBe("proposed");
      const [seat] = await t.db.select().from(requisitions);
      expect(seat).toMatchObject({ jobId: null, agreementId });
      const [record] = await t.db.select().from(candidacies);
      expect(record).toMatchObject({
        id: slot.candidacyId,
        requisitionId: seat?.id,
        state: "applied",
      });

      const refused = await call(client, "propose_conversation_interview_slot", {
        personId: candidateId,
        jobId,
        startsAt: slotStartIso,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toMatchObject({
        error: { code: "refused", reason: "job_not_published" },
      });
      expect(await t.db.select().from(interviewSlots)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("both or neither of jobId / agreementId is a caller bug refused before the handler, with zero writes", async () => {
    const { client, close } = await connectedClient(employerContext());
    try {
      for (const args of [
        { personId: candidateId, jobId, agreementId, startsAt: slotStartIso },
        { personId: candidateId, startsAt: slotStartIso },
      ]) {
        const refused = await call(client, "propose_conversation_interview_slot", args);
        expect(refused.isError).toBe(true);
        expect(first(refused.content).text).toMatch(/exactly one of jobId or agreementId/);
      }
      expect(await t.db.select().from(interviewSlots)).toHaveLength(0);
      expect(await t.db.select().from(requisitions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("agreed terms that are not this person's proceed — another person's, a garbage id — refuse as one engagement miss with zero writes", async () => {
    const { personId: otherId } = await createCandidateProfile(t.db, { resume: candidateResume() });
    const { client, close } = await connectedClient(employerContext());
    try {
      for (const args of [
        { personId: otherId, agreementId, startsAt: slotStartIso },
        { personId: candidateId, agreementId: crypto.randomUUID(), startsAt: slotStartIso },
      ]) {
        const refused = await call(client, "propose_conversation_interview_slot", args);
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeOf(refused)).toMatchObject({ error: { code: "not_found" } });
      }
      expect(await t.db.select().from(requisitions)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("answer and confirm with candidacyId omitted — the slot resolves through its own record", () => {
  it("respond_interview_slot accepts, confirm_interview_slot confirms and the ledger row names the agreed terms; cancel works the same way", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const slot = await proposeOnAgreement(employer.client);
      const responded = await call(candidate.client, "respond_interview_slot", {
        personId: candidateId,
        slotId: slot.slotId,
        response: "accepted",
      });
      expect(responded.isError).toBeUndefined();
      const confirmed = await call(employer.client, "confirm_interview_slot", {
        slotId: slot.slotId,
      });
      expect(confirmed.isError).toBeUndefined();
      expect(first(await t.db.select().from(interviewSlots)).status).toBe("confirmed");
      const ledger = await t.db.select().from(interviewConfirmations);
      expect(ledger).toHaveLength(1);
      expect(first(ledger)).toMatchObject({
        jobId: null,
        agreementId,
        candidacyRef: slot.candidacyId,
      });

      const cancelled = await call(employer.client, "cancel_interview_slot", {
        slotId: slot.slotId,
      });
      expect(cancelled.isError).toBeUndefined();
      expect(first(await t.db.select().from(interviewSlots)).status).toBe("cancelled");
    } finally {
      await employer.close();
      await candidate.close();
    }
  });
});

describe("the selection reads say the seat", () => {
  it("get_selection, list_selections and get_pipeline_candidacy carry {jobId: null, agreementId, jobTitle: null, jobPublished: false}, the two details name the pair's chat, and get_pipeline_candidacy reads an empty materialRequests on the agreed terms", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const slot = await proposeOnAgreement(employer.client);
      const selection = selectionOutput.parse(
        (
          await call(candidate.client, "get_selection", {
            personId: candidateId,
            candidacyId: slot.candidacyId,
          })
        ).structuredContent,
      ).selection;
      expect(selection).toMatchObject({
        candidacyId: slot.candidacyId,
        ...agreementSeat(),
        endedBeforeStart: false,
        threadId,
        state: "applied",
        transitions: [],
      });
      expect(selection.slots.map((row) => row.slotId)).toEqual([slot.slotId]);

      const listed = selectionsOutput.parse(
        (await call(candidate.client, "list_selections", { personId: candidateId }))
          .structuredContent,
      );
      expect(listed.selections).toMatchObject([
        {
          candidacyId: slot.candidacyId,
          ...agreementSeat(),
          state: "applied",
          endedBeforeStart: false,
        },
      ]);
      expect(listed.nextCursor).toBeNull();

      const detail = pipelineDetailOutput.parse(
        (await call(employer.client, "get_pipeline_candidacy", { candidacyId: slot.candidacyId }))
          .structuredContent,
      ).candidacy;
      expect(detail).toMatchObject({
        candidacyId: slot.candidacyId,
        personId: candidateId,
        ...agreementSeat(),
        endedBeforeStart: false,
        threadId,
        requisitionState: "open",
        transitions: [],
      });
      expect(detail.slots.map((row) => row.slotId)).toEqual([slot.slotId]);
      // The candidacy on the seat IS the relationship container, so the ask
      // history is present and empty — the same shape a job seat gives; the
      // organization-axis fields keep their own absent-when-empty rule.
      expect(detail.materialRequests).toEqual([]);
      expect(Object.keys(detail)).not.toContain("personToken");
    } finally {
      await employer.close();
      await candidate.close();
    }
  });
});

describe("past the interview, the verdict verbs and the stage machine run on the agreed terms", () => {
  it("record_interview_verdict(passed) → record_interview_intent(continue) → transition_candidacy(interviewing, offered, accepted) → convert_candidacy pass with candidacyId: every snapshot says {jobId: null, agreementId}; the pre-interview verdict refuses interview_not_done, the same code as a job seat", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const early = await proposeOnAgreement(employer.client);
      const notDone = await call(employer.client, "record_interview_verdict", {
        candidacyId: early.candidacyId,
        slotId: early.slotId,
        verdict: "passed",
      });
      expect(notDone.isError).toBe(true);
      expect(errorEnvelope(notDone)).toMatchObject({
        code: "refused",
        reason: "interview_not_done",
      });
      await call(employer.client, "cancel_interview_slot", {
        candidacyId: early.candidacyId,
        slotId: early.slotId,
      });

      const slot = await doneInterviewOnAgreement(employer.client, candidate.client);
      const verdict = await call(employer.client, "record_interview_verdict", {
        candidacyId: slot.candidacyId,
        slotId: slot.slotId,
        verdict: "passed",
      });
      expect(verdict.isError).toBeUndefined();
      const intent = await call(candidate.client, "record_interview_intent", {
        personId: candidateId,
        candidacyId: slot.candidacyId,
        slotId: slot.slotId,
        verdict: "continue",
      });
      expect(intent.isError).toBeUndefined();
      const row = first(
        await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.slotId)),
      );
      expect(row).toMatchObject({ employerVerdict: "passed", candidateVerdict: "continue" });

      for (const to of ["interviewing", "offered", "accepted"] as const) {
        const moved = await call(employer.client, "transition_candidacy", {
          candidacyId: slot.candidacyId,
          to,
        });
        expect(moved.isError).toBeUndefined();
        const output = transitionOutput.parse(moved.structuredContent);
        expect(output.candidacy).toMatchObject({
          candidacyId: slot.candidacyId,
          jobId: null,
          agreementId,
          state: to,
        });
        expect(output.transition.to).toBe(to);
      }
      const converted = await call(employer.client, "convert_candidacy", {
        candidacyId: slot.candidacyId,
        startDate: "2026-08-01",
      });
      expect(converted.isError).toBeUndefined();
      expect(convertOutput.parse(converted.structuredContent)).toMatchObject({
        candidacy: { candidacyId: slot.candidacyId, jobId: null, agreementId, state: "converted" },
        transition: { from: "accepted", to: "converted" },
        employment: { startDate: "2026-08-01" },
      });
    } finally {
      await employer.close();
      await candidate.close();
    }
  });

  it("withdraw_from_selection on the agreed terms: the record moves to withdrawn, the snapshot and the history row say the seat", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const slot = await proposeOnAgreement(employer.client);
      const withdrawn = await call(candidate.client, "withdraw_from_selection", {
        personId: candidateId,
        candidacyId: slot.candidacyId,
      });
      expect(withdrawn.isError).toBeUndefined();
      const output = withdrawOutput.parse(withdrawn.structuredContent);
      expect(output.selection).toMatchObject({
        candidacyId: slot.candidacyId,
        jobId: null,
        agreementId,
        state: "withdrawn",
      });
      expect(output.transition).toMatchObject({ from: "applied", to: "withdrawn" });
      expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
        { candidacyId: slot.candidacyId, jobId: null, agreementId, toState: "withdrawn" },
      ]);
      // Terminal now: the stage machine refuses the invalid edge, the same
      // word a job seat gets.
      const again = await call(employer.client, "transition_candidacy", {
        candidacyId: slot.candidacyId,
        to: "interviewing",
      });
      expect(again.isError).toBe(true);
      expect(errorEnvelope(again)).toMatchObject({ code: "refused" });
    } finally {
      await employer.close();
      await candidate.close();
    }
  });
});

describe("ending agreed terms that have no selection record yet", () => {
  /** A second person with their own agreed terms at the same company. */
  async function seedNeighbourTerms() {
    const { personId } = await createCandidateProfile(t.db, { resume: candidateResume() });
    const token = first(
      await t.db.select().from(persons).where(eq(persons.id, personId)),
    ).subjectToken;
    const recorder = first(await t.db.select().from(persons).where(eq(persons.id, recorderId)));
    await reachMutualForTest(t.db, { personId, jobId, employerToken: recorder.subjectToken });
    const room = await findOpenThreadForPair(t.db, {
      organizationId: viewer.organizationId,
      personId,
    });
    if (room === undefined) throw new Error("the neighbour has no chat");
    const recorded = await recordAgreement(
      t.db,
      { organizationId: viewer.organizationId },
      { actorPersonId: recorderId, threadId: room.id },
    );
    await answerAgreement(t.db, {
      personToken: token,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    return { personId, agreementId: recorded.agreementId };
  }

  async function expectEarlyEnd(
    employer: Client,
    candidate: Client,
    candidacyId: string,
    state: "withdrawn" | "declined",
    stateChangedAt: string,
  ) {
    const { answeredAt } = first(
      await t.db
        .select({ answeredAt: agreements.answeredAt })
        .from(agreements)
        .where(eq(agreements.id, agreementId)),
    );
    const appliedAt = answeredAt?.toISOString();
    expect(appliedAt).toBeDefined();
    expect(appliedAt).not.toBe(stateChangedAt);
    const entry = {
      ...agreementSeat(),
      candidacyId,
      state,
      stateChangedAt,
      appliedAt,
      endedBeforeStart: true,
    };
    const detail = {
      ...entry,
      slots: [],
      transitions: [{ from: "applied", to: state, occurredAt: stateChangedAt }],
    };
    const own = { personId: candidateId };
    const listed = selectionsOutput.parse(
      (await call(candidate, "list_selections", own)).structuredContent,
    );
    expect(listed.selections).toMatchObject([entry]);
    expect(
      (await call(candidate, "get_selection", { ...own, candidacyId })).structuredContent,
    ).toMatchObject({ selection: detail });
    expect(
      (await call(employer, "get_pipeline_candidacy", { candidacyId })).structuredContent,
    ).toMatchObject({ candidacy: detail });
    expect(
      (await call(employer, "list_pipeline_candidacies", { jobId })).structuredContent,
    ).toMatchObject({ candidacies: [] });
  }

  it("withdraw_from_selection { agreementId } opens the record and withdraws it in one call; a repeat, another person's terms and both-or-neither ids refuse with nothing written; no interview can be proposed after", async () => {
    const neighbour = await seedNeighbourTerms();
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      for (const args of [
        { personId: candidateId },
        { personId: candidateId, agreementId, candidacyId: crypto.randomUUID() },
        { personId: candidateId, agreementId: neighbour.agreementId },
        { personId: candidateId, agreementId: crypto.randomUUID() },
      ]) {
        const refused = await call(candidate.client, "withdraw_from_selection", args);
        expect(refused.isError).toBe(true);
      }
      expect(await t.db.select().from(candidacies)).toHaveLength(0);
      expect(await t.db.select().from(requisitions)).toHaveLength(0);
      const missed = await call(candidate.client, "withdraw_from_selection", {
        personId: candidateId,
        agreementId: neighbour.agreementId,
      });
      expect(errorEnvelope(missed)).toMatchObject({ code: "not_found" });

      const withdrawn = await call(candidate.client, "withdraw_from_selection", {
        personId: candidateId,
        agreementId,
      });
      expect(withdrawn.isError).toBeUndefined();
      const output = withdrawOutput.parse(withdrawn.structuredContent);
      expect(output.selection).toMatchObject({ jobId: null, agreementId, state: "withdrawn" });
      expect(output.transition).toMatchObject({
        from: "applied",
        to: "withdrawn",
        actorToken: candidateToken,
      });
      expect(await t.db.select().from(candidacies)).toMatchObject([
        { id: output.selection.candidacyId, personId: candidateId, state: "withdrawn" },
      ]);

      const again = await call(candidate.client, "withdraw_from_selection", {
        personId: candidateId,
        agreementId,
      });
      expect(again.isError).toBe(true);
      expect(errorEnvelope(again)).toMatchObject({ code: "refused" });
      expect(await t.db.select().from(candidacyTransitions)).toHaveLength(1);

      const proposal = await call(employer.client, "propose_conversation_interview_slot", {
        personId: candidateId,
        agreementId,
        startsAt: slotStartIso,
      });
      expect(proposal.isError).toBe(true);
      expect(await t.db.select().from(interviewSlots)).toHaveLength(0);
      await expectEarlyEnd(
        employer.client,
        candidate.client,
        output.selection.candidacyId,
        "withdrawn",
        output.transition.occurredAt,
      );
    } finally {
      await employer.close();
      await candidate.close();
    }
  });

  it("withdraw_from_selection refuses a real record named together with the terms, and withdraws neither", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const { candidacyId } = await proposeOnAgreement(employer.client);
      const refused = await call(candidate.client, "withdraw_from_selection", {
        personId: candidateId,
        candidacyId,
        agreementId,
      });
      expect(refused.isError).toBe(true);
      expect(await t.db.select().from(candidacies)).toMatchObject([{ state: "applied" }]);
    } finally {
      await employer.close();
      await candidate.close();
    }
  });

  it("transition_candidacy { agreementId, to: declined } passes on the terms before any interview; any other target, both-or-neither ids, another company's key and unknown terms refuse with nothing written", async () => {
    const neighbour = await seedNeighbourTerms();
    const employer = await connectedClient(employerContext());
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "another organization" }).returning(),
    ).id;
    const outsider = await connectedClient({
      db: t.db,
      viewer: { organizationId: otherOrganizationId, viewerToken: crypto.randomUUID() },
      credential: { scopes: ["*"], personId: null, realm: "employer" },
    });
    try {
      for (const [client, args] of [
        [employer.client, { agreementId, to: "interviewing" }],
        [employer.client, { agreementId, to: "accepted" }],
        [employer.client, { to: "declined" }],
        [employer.client, { agreementId, candidacyId: crypto.randomUUID(), to: "declined" }],
        [employer.client, { agreementId: crypto.randomUUID(), to: "declined" }],
        [outsider.client, { agreementId, to: "declined" }],
      ] as const) {
        const refused = await call(client, "transition_candidacy", args);
        expect(refused.isError).toBe(true);
      }
      expect(await t.db.select().from(candidacies)).toHaveLength(0);
      expect(await t.db.select().from(requisitions)).toHaveLength(0);
      const foreign = await call(outsider.client, "transition_candidacy", {
        agreementId,
        to: "declined",
      });
      expect(errorEnvelope(foreign)).toMatchObject({ code: "not_found" });

      const passed = await call(employer.client, "transition_candidacy", {
        agreementId,
        to: "declined",
      });
      expect(passed.isError).toBeUndefined();
      const output = transitionOutput.parse(passed.structuredContent);
      expect(output.candidacy).toMatchObject({ jobId: null, agreementId, state: "declined" });
      expect(output.transition).toMatchObject({
        from: "applied",
        to: "declined",
        actorToken: viewer.viewerToken,
      });
      expect(output.outcomeRecorded).toBe(true);
      const candidate = await connectedClient(candidateContext());
      try {
        await expectEarlyEnd(
          employer.client,
          candidate.client,
          output.candidacy.candidacyId,
          "declined",
          output.transition.occurredAt,
        );
      } finally {
        await candidate.close();
      }
      // As the tool says of every decline from here: no reason record.
      expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
      expect(await t.db.select().from(candidacies)).toMatchObject([
        { personId: candidateId, state: "declined" },
      ]);

      const again = await call(employer.client, "transition_candidacy", {
        agreementId,
        to: "declined",
      });
      expect(again.isError).toBe(true);
      expect(errorEnvelope(again)).toMatchObject({ code: "refused" });
      expect(await t.db.select().from(candidacyTransitions)).toHaveLength(1);
      // The neighbour's terms were never touched and still take their own pass.
      const theirs = await call(employer.client, "transition_candidacy", {
        agreementId: neighbour.agreementId,
        to: "declined",
      });
      expect(theirs.isError).toBeUndefined();
      expect(transitionOutput.parse(theirs.structuredContent).candidacy).toMatchObject({
        agreementId: neighbour.agreementId,
        state: "declined",
      });
    } finally {
      await employer.close();
      await outsider.close();
    }
  });

  it("transition_candidacy refuses a real record named together with the terms, and declines neither", async () => {
    const employer = await connectedClient(employerContext());
    try {
      const { candidacyId } = await proposeOnAgreement(employer.client);
      const refused = await call(employer.client, "transition_candidacy", {
        candidacyId,
        agreementId,
        to: "declined",
      });
      expect(refused.isError).toBe(true);
      expect(await t.db.select().from(candidacies)).toMatchObject([{ state: "applied" }]);
    } finally {
      await employer.close();
    }
  });

  it("transition_candidacy { agreementId } answers a staff member the terms do not exist for as unknown terms, and takes the pass of the staff member who recorded them", async () => {
    // The chat's job is kept to its assignees, so the terms agreed there are too.
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    const as = (personId: string | null) =>
      connectedClient({
        ...employerContext(),
        credential: { ...employerContext().credential, personId },
      });
    const bystander = await as(null);
    const recorder = await as(recorderId);
    const args = { agreementId, to: "declined" };
    try {
      const refused = await call(bystander.client, "transition_candidacy", args);
      expect(errorEnvelope(refused)).toMatchObject({ code: "not_found" });
      expect(await t.db.select().from(requisitions)).toHaveLength(0);
      const passed = await call(recorder.client, "transition_candidacy", args);
      expect(passed.isError).toBeUndefined();
      expect(await t.db.select().from(candidacies)).toMatchObject([{ state: "declined" }]);
    } finally {
      await bystander.close();
      await recorder.close();
    }
  });
});

describe("the published-job gate on the two seats", () => {
  it("with the pair's job UNPUBLISHED, transition_candidacy and record_interview_intent pass on the agreed terms (the seat names no job) while the same person's job-seat record refuses job_not_published", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const slot = await doneInterviewOnAgreement(employer.client, candidate.client);
      const {
        candidacy: { id: jobSeatCandidacyId },
      } = await openCandidacyForTest(t.db, { personId: candidateId, jobId });
      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));

      const onJob = await call(employer.client, "transition_candidacy", {
        candidacyId: jobSeatCandidacyId,
        to: "interviewing",
      });
      expect(onJob.isError).toBe(true);
      expect(errorEnvelope(onJob)).toMatchObject({ code: "refused", reason: "job_not_published" });

      const onAgreement = await call(employer.client, "transition_candidacy", {
        candidacyId: slot.candidacyId,
        to: "interviewing",
      });
      expect(onAgreement.isError).toBeUndefined();
      expect(transitionOutput.parse(onAgreement.structuredContent).candidacy).toMatchObject({
        jobId: null,
        agreementId,
        state: "interviewing",
      });
      const intent = await call(candidate.client, "record_interview_intent", {
        personId: candidateId,
        candidacyId: slot.candidacyId,
        slotId: slot.slotId,
        verdict: "continue",
      });
      expect(intent.isError).toBeUndefined();

      const states = new Map(
        (await t.db.select().from(candidacies)).map((row) => [row.id, row.state]),
      );
      expect(states.get(jobSeatCandidacyId)).toBe("applied");
      expect(states.get(slot.candidacyId)).toBe("interviewing");
    } finally {
      await employer.close();
      await candidate.close();
    }
  });
});

describe("the material-request tools answer on the agreement seat", () => {
  async function nameAskOnAgreement() {
    return first(
      await t.db
        .insert(materialRequests)
        .values({
          organizationId: viewer.organizationId,
          jobId: null,
          agreementId,
          personId: candidateId,
          origin: "offer",
          kind: "identity",
        })
        .returning(),
    );
  }

  /** The seat's ask as every contract now carries it. */
  const seatAsk = (id: string) => ({
    id,
    jobId: null,
    agreementId,
    origin: "offer",
    kind: "identity",
  });

  async function employerReads(employer: Client, candidacyId: string) {
    const detail = pipelineDetailOutput.parse(
      (await call(employer, "get_pipeline_candidacy", { candidacyId })).structuredContent,
    ).candidacy;
    const thread = threadDetailOutput.parse(
      (await call(employer, "get_employer_thread", { threadId })).structuredContent,
    ).thread;
    expect(thread.topic).toMatchObject({ kind: "agreement", agreementId });
    // Both details read the same history on the seat.
    expect(thread.materialRequests).toEqual(detail.materialRequests);
    return detail.materialRequests;
  }

  it("list_material_requests carries the seat's ask, the arm check stays seat-blind, decline_material_request declines it, and both employer details read the declined row on the seat", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      // The seat's candidacy — the relationship container the reads ask under.
      const slot = await proposeOnAgreement(employer.client);
      const ask = await nameAskOnAgreement();

      const listed = materialRequestsOutput.parse(
        (await call(candidate.client, "list_material_requests", { personId: candidateId }))
          .structuredContent,
      );
      expect(listed.requests).toMatchObject([
        {
          ...seatAsk(ask.id),
          jobTitle: null,
          organizationName: "agreement-seat organization",
          status: "open",
          resolvedMaterialLabel: null,
        },
      ]);
      expect(listed.nextCursor).toBeNull();

      // The arm × row-kind match is seat-blind: materialId on a name row.
      const mismatch = await call(candidate.client, "share_material", {
        personId: candidateId,
        requestId: ask.id,
        materialId: crypto.randomUUID(),
      });
      expect(mismatch.isError).toBe(true);
      expect(errorEnvelope(mismatch)).toMatchObject({
        code: "refused",
        reason: "subject_mismatch",
      });

      const declined = await call(candidate.client, "decline_material_request", {
        personId: candidateId,
        requestId: ask.id,
        note: "No name before acceptance",
      });
      expect(declined.isError).toBeUndefined();
      expect(declined.structuredContent).toMatchObject({
        notificationsPublished: true,
        request: {
          ...seatAsk(ask.id),
          status: "declined",
          declinedNote: "No name before acceptance",
        },
      });
      expect(first(await t.db.select().from(materialRequests))).toMatchObject({
        id: ask.id,
        status: "declined",
        declineNote: "No name before acceptance",
      });

      expect(await employerReads(employer.client, slot.candidacyId)).toMatchObject([
        { ...seatAsk(ask.id), status: "declined", declinedNote: "No name before acceptance" },
      ]);
    } finally {
      await employer.close();
      await candidate.close();
    }
  });

  it("share_material { subject: identity } answers the seat's ask through the web's choke — fulfilled/grant with a granted/full consent row — and both employer details read the fulfilled row", async () => {
    const employer = await connectedClient(employerContext());
    const candidate = await connectedClient(candidateContext());
    try {
      const slot = await proposeOnAgreement(employer.client);
      const ask = await nameAskOnAgreement();
      const before = await t.db.select().from(consentRecords);
      const shared = await call(candidate.client, "share_material", {
        personId: candidateId,
        requestId: ask.id,
        subject: "identity",
      });
      expect(shared.isError).toBeUndefined();
      expect(shared.structuredContent).toMatchObject({
        notificationsPublished: true,
        request: {
          ...seatAsk(ask.id),
          status: "fulfilled",
          resolution: "grant",
          resolvedMaterialId: null,
        },
      });
      const after = await t.db.select().from(consentRecords);
      expect(after).toHaveLength(before.length + 1);
      expect(after.find((row) => !before.some((old) => old.id === row.id))).toMatchObject({
        personToken: candidateToken,
        granteeOrganizationId: viewer.organizationId,
        kind: "granted",
        level: "full",
      });
      // One-shot: the same answer again refuses already_resolved, the job seat's word.
      const again = await call(candidate.client, "share_material", {
        personId: candidateId,
        requestId: ask.id,
        subject: "identity",
      });
      expect(again.isError).toBe(true);
      expect(errorEnvelope(again)).toMatchObject({ code: "refused", reason: "already_resolved" });

      expect(await employerReads(employer.client, slot.candidacyId)).toMatchObject([
        { ...seatAsk(ask.id), status: "fulfilled", resolution: "grant" },
      ]);
    } finally {
      await employer.close();
      await candidate.close();
    }
  });

  it("request_material stays on the job's seat: a candidacy on the agreed terms and a chat whose topic is the agreed terms refuse not_found with zero writes", async () => {
    const employer = await connectedClient(employerContext());
    try {
      const slot = await proposeOnAgreement(employer.client);
      for (const anchor of [{ candidacyId: slot.candidacyId }, { threadId }]) {
        const refused = await call(employer.client, "request_material", {
          requesterPersonId: recorderId,
          ...anchor,
          kind: "resume",
        });
        expect(refused.isError).toBe(true);
        expect(errorEnvelope(refused)).toMatchObject({ code: "not_found" });
      }
      expect(await t.db.select().from(materialRequests)).toEqual([]);
    } finally {
      await employer.close();
    }
  });
});

describe("the evaluation-request tools answer on the agreement seat", () => {
  /**
   * The completion scan's filing on the seat (the post-interview workflow's
   * request for the interviewer, ADR-0229 4.), stood up directly: nobody's
   * name as the requester, the recorder as the evaluator, one candidate.
   */
  async function interviewRequestOnAgreement() {
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId: viewer.organizationId,
          jobId: null,
          agreementId,
          requesterPersonId: null,
          evaluatorPersonId: recorderId,
          origin: "interview",
        })
        .returning(),
    );
    await t.db.insert(evaluationRequestItems).values({
      organizationId: viewer.organizationId,
      requestId: request.id,
      personId: candidateId,
    });
    return request;
  }

  /** The seat's request as both read contracts now carry it. */
  const seatRequest = (id: string) => ({
    id,
    jobId: null,
    agreementId,
    requesterPersonId: null,
    evaluatorPersonId: recorderId,
    origin: "interview",
    interviewSlotId: null,
  });

  async function receivedByRecorder(employer: Client) {
    return evaluationRequestsOutput.parse(
      (
        await call(employer, "list_evaluation_requests", {
          direction: "received",
          personId: recorderId,
        })
      ).structuredContent,
    );
  }

  it("list_evaluation_requests and get_evaluation_request say the seat, and the agreed terms declare no aspects", async () => {
    const employer = await connectedClient(employerContext());
    try {
      const request = await interviewRequestOnAgreement();
      const listed = await receivedByRecorder(employer.client);
      expect(listed.requests).toMatchObject([
        {
          ...seatRequest(request.id),
          status: "open",
          canceledAt: null,
          itemCount: 1,
          evaluatedCount: 0,
        },
      ]);
      expect(listed.nextCursor).toBeNull();

      const read = evaluationRequestOutput.parse(
        (
          await call(employer.client, "get_evaluation_request", {
            requestId: request.id,
            viewerPersonId: recorderId,
          })
        ).structuredContent,
      );
      expect(read.request).toMatchObject({
        ...seatRequest(request.id),
        status: "open",
        canceledAt: null,
        items: [{ personId: candidateId, evaluated: false, evaluation: null }],
      });
      expect(read.aspects).toEqual([]);
    } finally {
      await employer.close();
    }
  });

  it("on the agreed terms the candidate read answers with no note and no ask, the request names no job, and request_evaluation_resume is the one not-found with nothing written", async () => {
    const employer = await connectedClient(employerContext());
    try {
      const request = await interviewRequestOnAgreement();
      const read = await call(employer.client, "get_evaluation_request", {
        requestId: request.id,
        viewerPersonId: recorderId,
      });
      expect(read.structuredContent).toMatchObject({
        jobTitle: null,
        requesterName: null,
        interviewStartsAt: null,
      });
      const candidate = await call(employer.client, "get_evaluation_request_candidate", {
        requestId: request.id,
        personId: candidateId,
        viewerPersonId: recorderId,
      });
      expect(candidate.isError).toBeUndefined();
      expect(candidate.structuredContent?.candidate).toMatchObject({
        resumeRequest: { state: "none", requestedAt: null },
        // No room to ask from: the read says so, as the write below does.
        resumeAsk: "not_now",
        handoff: null,
      });

      // The seat has no room to file a résumé ask from.
      const asked = await call(employer.client, "request_evaluation_resume", {
        requestId: request.id,
        personId: candidateId,
        actorPersonId: recorderId,
      });
      const unknown = await call(employer.client, "request_evaluation_resume", {
        requestId: crypto.randomUUID(),
        personId: candidateId,
        actorPersonId: recorderId,
      });
      expect(errorEnvelope(asked)).toMatchObject({ code: "not_found" });
      expect(JSON.stringify(asked)).toBe(JSON.stringify(unknown));
      expect(await t.db.select().from(materialRequests)).toEqual([]);
    } finally {
      await employer.close();
    }
  });

  it("save_evaluation_request_item grades the seat's request — the answers have no aspects to pair with and drop", async () => {
    const employer = await connectedClient(employerContext());
    try {
      const request = await interviewRequestOnAgreement();
      const saved = await call(employer.client, "save_evaluation_request_item", {
        requestId: request.id,
        personId: candidateId,
        actorPersonId: recorderId,
        grade: "A",
        aspectAnswers: [{ type: "text", answer: "We discussed the agreed terms" }],
        note: "Proceed as agreed",
      });
      expect(saved.isError).toBeUndefined();
      const output = savedItemOutput.parse(saved.structuredContent);
      expect(output.request).toMatchObject({
        ...seatRequest(request.id),
        status: "completed",
        items: [
          {
            personId: candidateId,
            evaluated: true,
            evaluation: { grade: "A", aspectAnswers: [], note: "Proceed as agreed" },
          },
        ],
      });
      expect(output.request.items[0]?.evaluation?.evaluatedAt).toEqual(expect.any(String));
      expect(first(await t.db.select().from(evaluationRequestItems)).evaluatedAt).not.toBeNull();

      const listed = await receivedByRecorder(employer.client);
      expect(listed.requests).toMatchObject([
        { id: request.id, status: "completed", itemCount: 1, evaluatedCount: 1 },
      ]);
    } finally {
      await employer.close();
    }
  });

  it("get_candidate_evaluation rolls the seat's saved grade up with the seat", async () => {
    const employer = await connectedClient(employerContext());
    try {
      const request = await interviewRequestOnAgreement();
      const saved = await call(employer.client, "save_evaluation_request_item", {
        requestId: request.id,
        personId: candidateId,
        actorPersonId: recorderId,
        grade: "A",
        aspectAnswers: [],
        note: "Proceed as agreed",
      });
      expect(saved.isError).toBeUndefined();
      // The credential is unbound, so the viewer is named: the recorder, a
      // member of the room and a reader of the seat's chat.
      const got = await call(employer.client, "get_candidate_evaluation", {
        personId: candidateId,
        viewerPersonId: recorderId,
      });
      expect(got.isError).toBeUndefined();
      const rollup = candidateEvaluationOutput.parse(got.structuredContent);
      expect(rollup.evaluated).toBe(false);
      expect(rollup.evaluation).toBeNull();
      expect(rollup.requestEvaluations).toMatchObject([
        {
          requestId: request.id,
          jobId: null,
          agreementId,
          evaluatorPersonId: recorderId,
          origin: "interview",
          interviewSlotId: null,
          evaluation: { grade: "A", aspectAnswers: [], note: "Proceed as agreed" },
        },
      ]);
      expect(rollup.requestEvaluations[0]?.evaluatedAt).toEqual(expect.any(String));
    } finally {
      await employer.close();
    }
  });

  it("cancel_evaluation_request on the seat keeps the seam's right — the evaluator of a requester-less seat request is refused not_requester", async () => {
    const employer = await connectedClient(employerContext());
    try {
      await interviewRequestOnAgreement();
      // A full-staff member who is neither the requester nor an admin (the
      // recorder is an admin).
      const bystander = first(
        await t.db
          .insert(persons)
          .values({ name: "Saburo Unrelated", resume: candidateResume() })
          .returning(),
      );
      await t.db
        .insert(orgMemberships)
        .values({ organizationId: viewer.organizationId, personId: bystander.id, role: "member" });

      // The same member as the evaluator of a second request on the seat:
      // they read that one, and are told the cancel right is not theirs.
      const theirs = first(
        await t.db
          .insert(evaluationRequests)
          .values({
            organizationId: viewer.organizationId,
            jobId: null,
            agreementId,
            requesterPersonId: null,
            evaluatorPersonId: bystander.id,
            origin: "interview",
          })
          .returning(),
      );
      const refused = await call(employer.client, "cancel_evaluation_request", {
        requestId: theirs.id,
        actorPersonId: bystander.id,
      });
      expect(refused.isError).toBe(true);
      expect(errorEnvelope(refused)).toMatchObject({ code: "refused", reason: "not_requester" });
      const rows = await t.db.select().from(evaluationRequests);
      expect(rows.map((row) => row.canceledAt)).toEqual([null, null]);
    } finally {
      await employer.close();
    }
  });
});
