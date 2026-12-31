import { readAvailabilityNoteOutcome } from "@matchwire/agent";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  createCandidateProfile,
  createJobPosting,
  interviewSlots,
  listAvailabilitySlots,
  llmSpendByLaneForDay,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
  publishJobPosting,
  recordInterest,
  respondToInterviewSlot,
  saveJobPeople,
  setPersonInterviewLeadTime,
  setPersonTimeZone,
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
  utcNoonOf,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  DEFAULT_INTERVIEW_LEAD_TIME,
  leadTimeBoundary,
  OPEN_THREAD_INPUT_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getSelectionTool } from "./selection-tools";
import { cancelConfirmedInterviewTool, respondInterviewSlotTool } from "./candidate-slot-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the candidate slot-response write preserves the
 * `respondToInterviewSlot` choke-point behavior. On the candidate face it is
 * decided by the credential alone (scope + persona binding, ADR-0105) and is
 * pre-checked for slot→candidacy attribution so a call naming one candidacy
 * can never write another candidacy's slot.
 */

// The reading seam behind the two tools' conversion (the LLM read): mocked at
// the module so the tool path itself — the entrance the handler calls after a
// write with words — is what the tests observe, with no provider configured.
vi.mock("@matchwire/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/agent")>()),
  readAvailabilityNoteOutcome: vi.fn(async () => ({
    kind: "read" as const,
    value: {
      readable: true,
      bands: [{ kind: "weekly" as const, weekdays: [6], start: "09:00", end: "12:00" }],
    },
  })),
}));

const NO_SUCH_SLOT = "no such interview slot";
const NO_SUCH_SELECTION = "no such person or selection record";

const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  mobility: "actively_looking",
  openToWork: true,
});

const ALL_TOOLS = [respondInterviewSlotTool, cancelConfirmedInterviewTool, getSelectionTool];

let t: TestDb;
let viewer: ViewerContext;
let candidateId: string;
let candidateToken: string;
let jobId: string;
let candidacyId: string;
let slotId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.mocked(readAvailabilityNoteOutcome).mockClear();
  await truncateAll(t.db);
  const organizationId = first(
    await t.db.insert(organizations).values({ name: "slot-response organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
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
  // Relative slot instants: fixed future dates expire.
  const startsAt = futureSlotStart(14);
  ({ id: slotId } = await proposeInterviewSlot(t.db, viewer, {
    candidacyId,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
  }));
});

function candidateContext(personId: string = candidateId): ToolContext {
  return {
    db: t.db,
    viewer,
    // The candidate face: the response is the person's own write, decided by
    // the credential alone — no published-job check stands before it.
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function connectedClient(ctx: ToolContext = candidateContext()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/** One call under a credential bound to the person it names — any person, unknown ones included. */
async function callAs(
  name: string,
  args: Record<string, unknown> & { personId: string },
): Promise<ToolCallResult> {
  const { client, close } = await connectedClient(candidateContext(args.personId));
  try {
    return await call(client, name, args);
  } finally {
    await close();
  }
}

/**
 * The room's seed: a SECOND published job with a scout thread, a
 * MUTUAL pair, and one slot the employer proposed from the room — a distinct
 * pair from the beforeEach candidacy, whose candidacy the proposal opens.
 */
async function seedConversationSlot(): Promise<{
  conversationJobId: string;
  conversationSlotId: string;
}> {
  const { jobId: conversationJobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Staff SRE"),
  });
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId: conversationJobId, expectedVersion: 1 },
  );
  const employer = first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Recruiter", resume: candidateResume() })
      .returning(),
  );
  await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: viewer.organizationId,
    subject: { kind: "job", ref: conversationJobId },
    participants: [
      { personId: candidateId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId: conversationJobId });
  await recordInterest(t.db, viewer, {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: candidateToken,
    jobId: conversationJobId,
    occurredAt: new Date(Date.now() - 120_000),
  });
  await recordInterest(t.db, viewer, {
    actorToken: candidateToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidateToken,
    jobId: conversationJobId,
    occurredAt: new Date(Date.now() - 60_000),
  });
  const { id: conversationSlotId } = await proposeConversationInterviewSlot(t.db, viewer, {
    topic: { kind: "job", jobId: conversationJobId },
    personId: candidateId,
    startsAt: futureSlotStart(30),
  });
  return { conversationJobId, conversationSlotId };
}

async function slotRow(id: string) {
  return first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, id)));
}

const respondOutput = z.object(respondInterviewSlotTool.outputSchema);
const cancelOutput = z.object(cancelConfirmedInterviewTool.outputSchema);
const getOutput = z.object(getSelectionTool.outputSchema);

/** The company's copies of one slot event, by the seam's dedupe key. */
async function staffCopies(id: string, event: string) {
  return (await t.db.select().from(notificationDeliveries)).filter(
    (row) => row.dedupeKey === `${id}:${event}`,
  );
}

describe("cancel_confirmed_interview — the person's own cancel of a confirmed interview (D-139)", () => {
  it("cancels the person's confirmed slot with words: who and when and the words on the row, the company's copy once, the person's none, and the words read ONCE into registered availability through the tool's own path", async () => {
    // The company's copy goes to the job's owners: one staff member owns the job.
    const owner = first(
      await t.db
        .insert(persons)
        .values({ name: "Taro Recruiter", resume: candidateResume() })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: viewer.organizationId, personId: owner.id, role: "member" });
    await saveJobPeople(t.db, viewer, {
      jobId,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [] },
    });
    await confirmInterviewSlot(t.db, viewer, { slotId });
    await setPersonTimeZone(t.db, { personId: candidateId, timeZone: "Asia/Tokyo" });
    const { client, close } = await connectedClient();
    try {
      const cancelled = await call(client, "cancel_confirmed_interview", {
        personId: candidateId,
        slotId,
        availabilityNote: "Saturday mornings",
      });
      expect(cancelled.isError, cancelled.content[0]?.text).toBeUndefined();
      const out = cancelOutput.parse(cancelled.structuredContent);
      expect(out.slot).toMatchObject({
        slotId,
        status: "cancelled",
        cancelledBy: "candidate",
        candidateAvailabilityNote: "Saturday mornings",
      });
      expect(out.slot.cancelledAt).not.toBeNull();
      const row = await slotRow(slotId);
      expect(row).toMatchObject({
        status: "cancelled",
        cancelledBy: "candidate",
        cancelledByPersonId: candidateId,
        candidateAvailabilityNote: "Saturday mornings",
      });
      // The company's copy, once; nothing addressed to the person's own token.
      expect(await staffCopies(slotId, "cancelled:staff")).toHaveLength(1);
      expect(
        (await t.db.select().from(notificationDeliveries)).filter(
          (delivery) =>
            delivery.recipientToken === candidateToken && delivery.kind === "interview_cancelled",
        ),
      ).toEqual([]);
      // The words were read once, on the person's own clock zone, into `note` rows.
      expect(readAvailabilityNoteOutcome).toHaveBeenCalledTimes(1);
      expect(vi.mocked(readAvailabilityNoteOutcome).mock.calls[0]?.[0]).toMatchObject({
        text: "Saturday mornings",
      });
      expect(row.candidateAvailabilityRegisteredAt).not.toBeNull();
      const availability = await listAvailabilitySlots(t.db, candidateId);
      expect(availability.length).toBeGreaterThanOrEqual(12);
      expect(new Set(availability.map((entry) => entry.source))).toEqual(new Set(["note"]));
      expect((await llmSpendByLaneForDay(t.db, new Date())).map((lane) => lane.lane)).toEqual([
        "availability_note",
      ]);
    } finally {
      await close();
    }
  });

  it("without words, nothing is read and the note stays null", async () => {
    await confirmInterviewSlot(t.db, viewer, { slotId });
    const { client, close } = await connectedClient();
    try {
      const cancelled = await call(client, "cancel_confirmed_interview", {
        personId: candidateId,
        slotId,
      });
      expect(cancelled.isError, cancelled.content[0]?.text).toBeUndefined();
      expect(await slotRow(slotId)).toMatchObject({
        status: "cancelled",
        cancelledBy: "candidate",
        candidateAvailabilityNote: null,
        candidateAvailabilityRegisteredAt: null,
      });
      expect(readAvailabilityNoteOutcome).not.toHaveBeenCalled();
      expect(await listAvailabilitySlots(t.db, candidateId)).toEqual([]);
    } finally {
      await close();
    }
  });

  it("refuses typed with zero writes and no company copy: started (interview_started, the catalog sentence), proposed (interview_slot_not_confirmed), cancelled (interview_slot_cancelled), someone else's slot (not_found), a terminal candidacy (candidacy_not_active)", async () => {
    // The started interview: a confirmed slot whose start has passed, on its
    // own record (the beforeEach slot stays proposed for the not-confirmed arm).
    const { jobId: startedJobId } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Started Interview"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: startedJobId, expectedVersion: 1 },
    );
    const {
      candidacy: { id: startedCandidacyId },
    } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: startedJobId });
    const started = await seedInterviewSlotForTest(t.db, viewer, {
      candidacyId: startedCandidacyId,
      startsAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    await confirmInterviewSlot(t.db, viewer, { slotId: started.id });
    const cancelledSlotId = (
      await proposeInterviewSlot(t.db, viewer, {
        candidacyId,
        startsAt: futureSlotStart(20),
      })
    ).id;
    await cancelInterviewSlot(t.db, viewer, { slotId: cancelledSlotId });
    const other = first(
      await t.db
        .insert(persons)
        .values({ name: "Jiro Other", resume: candidateResume() })
        .returning(),
    );
    const before = {
      started: await slotRow(started.id),
      proposed: await slotRow(slotId),
      cancelled: await slotRow(cancelledSlotId),
      deliveries: (await t.db.select().from(notificationDeliveries)).length,
    };
    const { client, close } = await connectedClient();
    try {
      const startedResult = await call(client, "cancel_confirmed_interview", {
        personId: candidateId,
        slotId: started.id,
      });
      expect(startedResult.isError).toBe(true);
      expect(toolErrorEnvelopeOf(startedResult)).toEqual({
        error: { code: "refused", reason: "interview_started" },
      });
      expect(startedResult.content[0]?.text).toBe(
        "The interview has started. It can no longer be changed or cancelled.",
      );

      const proposed = await call(client, "cancel_confirmed_interview", {
        personId: candidateId,
        slotId,
      });
      expect(proposed.isError).toBe(true);
      expect(toolErrorEnvelopeOf(proposed)).toEqual({
        error: { code: "refused", reason: "interview_slot_not_confirmed" },
      });
      expect(proposed.content[0]?.text).toBe(
        "This slot is still proposed. If it does not fit, answer it declined instead of cancelling.",
      );

      const dead = await call(client, "cancel_confirmed_interview", {
        personId: candidateId,
        slotId: cancelledSlotId,
      });
      expect(dead.isError).toBe(true);
      expect(toolErrorEnvelopeOf(dead)).toEqual({
        error: { code: "refused", reason: "interview_slot_cancelled" },
      });

      for (const args of [
        { personId: other.id, slotId: started.id },
        { personId: candidateId, slotId: crypto.randomUUID() },
      ]) {
        const refused = await callAs("cancel_confirmed_interview", args);
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });
        expect(refused.content[0]?.text).toBe(NO_SUCH_SLOT);
      }

      // A confirmed, not-yet-started slot on a terminal record.
      const future = await proposeInterviewSlot(t.db, viewer, {
        candidacyId,
        startsAt: futureSlotStart(25),
      });
      await confirmInterviewSlot(t.db, viewer, { slotId: future.id });
      await transitionCandidacy(t.db, staffRecordViewer(viewer), {
        candidacyId,
        to: "withdrawn",
        actorToken: candidateToken,
      });
      const terminal = await call(client, "cancel_confirmed_interview", {
        personId: candidateId,
        slotId: future.id,
      });
      expect(terminal.isError).toBe(true);
      expect(toolErrorEnvelopeOf(terminal)).toMatchObject({
        error: { code: "refused", reason: "candidacy_not_active" },
      });

      expect(await slotRow(started.id)).toEqual(before.started);
      expect(await slotRow(slotId)).toEqual(before.proposed);
      expect(await slotRow(cancelledSlotId)).toEqual(before.cancelled);
      expect(await staffCopies(started.id, "cancelled:staff")).toEqual([]);
      expect(readAvailabilityNoteOutcome).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });
});

describe("respond_interview_slot carries the words beside a decline", () => {
  it("declined + availabilityNote lands on the row and is read once through the tool's own path; accepted + words refuses interview_slot_note_not_allowed with zero writes", async () => {
    const before = await slotRow(slotId);
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "accepted",
        availabilityNote: "Weekdays after 7 pm",
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "interview_slot_note_not_allowed" },
      });
      expect(refused.content[0]?.text).toBe(
        "The time bands that suit the person ride only a declined response.",
      );
      expect(await slotRow(slotId)).toEqual(before);
      expect(readAvailabilityNoteOutcome).not.toHaveBeenCalled();

      const declined = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "declined",
        availabilityNote: "Weekdays after 7 pm",
      });
      expect(declined.isError, declined.content[0]?.text).toBeUndefined();
      expect(respondOutput.parse(declined.structuredContent).slot).toMatchObject({
        candidateResponse: "declined",
        candidateAvailabilityNote: "Weekdays after 7 pm",
      });
      const row = await slotRow(slotId);
      expect(row.candidateAvailabilityNote).toBe("Weekdays after 7 pm");
      expect(row.candidateAvailabilityRegisteredAt).not.toBeNull();
      expect(readAvailabilityNoteOutcome).toHaveBeenCalledTimes(1);
      expect(
        new Set((await listAvailabilitySlots(t.db, candidateId)).map((e) => e.source)),
      ).toEqual(new Set(["note"]));
      // The two writes take the words on ONE wire shape.
      expect(cancelConfirmedInterviewTool.inputSchema.availabilityNote).toBe(
        respondInterviewSlotTool.inputSchema.availabilityNote,
      );
    } finally {
      await close();
    }
  });
});

describe("read and respond on the candidate face", () => {
  it("get_selection returns the slot; respond writes accepted at once, then a second response overwrites to declined", async () => {
    const { client, close } = await connectedClient();
    try {
      const read = await call(client, "get_selection", {
        personId: candidateId,
        candidacyId,
      });
      expect(read.isError).toBeUndefined();
      const detail = getOutput.parse(read.structuredContent);
      expect(detail.selection.slots).toHaveLength(1);
      expect(detail.selection.slots[0]).toMatchObject({
        slotId,
        status: "proposed",
        candidateResponse: null,
      });

      const accepted = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "accepted",
      });
      expect(accepted.isError).toBeUndefined();
      const acceptedOut = respondOutput.parse(accepted.structuredContent);
      expect(acceptedOut.slot).toMatchObject({
        slotId,
        candidacyId,
        status: "proposed",
        candidateResponse: "accepted",
      });
      expect(acceptedOut.slot.respondedAt).not.toBeNull();

      // Latest wins: responding again overwrites — a mutable attribute,
      // never a status move.
      const declined = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "declined",
      });
      expect(declined.isError).toBeUndefined();
      expect(respondOutput.parse(declined.structuredContent).slot.candidateResponse).toBe(
        "declined",
      );
      expect((await slotRow(slotId)).candidateResponse).toBe("declined");
    } finally {
      await close();
    }
  });

  it("a CONFIRMED slot takes no response — accepted and declined both refuse interview_slot_confirmed with the four-locale sentence, zero writes (D-139)", async () => {
    await confirmInterviewSlot(t.db, viewer, { slotId });
    const before = await slotRow(slotId);
    for (const response of ["declined", "accepted"] as const) {
      const { client, close } = await connectedClient();
      try {
        const result = await call(client, "respond_interview_slot", {
          personId: candidateId,
          candidacyId,
          slotId,
          response,
        });
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toMatchObject({
          error: { code: "refused", reason: "interview_slot_confirmed" },
        });
        // The harness speaks the catalog's default locale; the four locales
        // are pinned by the catalog's own test.
        expect(result.content[0]?.text).toBe(
          "This interview is confirmed. If the person can no longer attend, cancel the interview.",
        );
      } finally {
        await close();
      }
    }
    expect(await slotRow(slotId)).toEqual(before);
  });
});

describe("the candidacy axis", () => {
  it("a garbage candidacy/person axis refuses with ONE stable not_found and writes nothing", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId: crypto.randomUUID(),
        slotId,
        response: "accepted",
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(NO_SUCH_SELECTION);
      expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });
      expect((await slotRow(slotId)).candidateResponse).toBeNull();
    } finally {
      await close();
    }
  });
});

describe("choke-point refusals surface verbatim for slot and terminal-candidacy failures", () => {
  it("a cancelled slot refuses as refused/interview_slot_cancelled (the new mapping)", async () => {
    await cancelInterviewSlot(t.db, viewer, { slotId });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "accepted",
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(
        "you can no longer respond to this slot because it was cancelled",
      );
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "interview_slot_cancelled" },
      });
    } finally {
      await close();
    }
  });

  it("a terminal candidacy refuses as refused/candidacy_not_active", async () => {
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "withdrawn",
      actorToken: candidateToken,
    });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "accepted",
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toMatchObject({
        error: { code: "refused", reason: "candidacy_not_active" },
      });
      expect((await slotRow(slotId)).candidateResponse).toBeNull();
    } finally {
      await close();
    }
  });
});

describe("slot→candidacy attribution", () => {
  it("another candidacy's slot named under candidacy A refuses not_found with zero writes", async () => {
    // A second job + candidacy for the SAME person — a different pair.
    const { jobId: otherJobId } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Staff Engineer"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: otherJobId, expectedVersion: 1 },
    );
    const {
      candidacy: { id: otherCandidacyId },
    } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: otherJobId });
    const { id: otherSlotId } = await proposeInterviewSlot(t.db, viewer, {
      candidacyId: otherCandidacyId,
      startsAt: futureSlotStart(21),
    });

    // Name candidacy A, aim at B's slot.
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId: otherSlotId,
        response: "accepted",
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(NO_SUCH_SLOT);
      expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });
      expect((await slotRow(otherSlotId)).candidateResponse).toBeNull();
      expect((await slotRow(slotId)).candidateResponse).toBeNull();
    } finally {
      await close();
    }
  });
});

describe("candidacyId omitted — the slot resolves through its own record", () => {
  it("responds to the person's own room-proposed slot, and to the pipeline-proposed one alike", async () => {
    const { conversationSlotId } = await seedConversationSlot();
    const { client, close } = await connectedClient();
    try {
      const accepted = await call(client, "respond_interview_slot", {
        personId: candidateId,
        slotId: conversationSlotId,
        response: "accepted",
      });
      expect(accepted.isError).toBeUndefined();
      const out = respondOutput.parse(accepted.structuredContent);
      expect(out.slot.candidacyId).not.toBeNull();
      expect(out.slot.candidateResponse).toBe("accepted");

      // The beforeEach slot hangs off the applied record: omitting
      // candidacyId resolves it the same way (one parent shape).
      const pipeline = await call(client, "respond_interview_slot", {
        personId: candidateId,
        slotId,
        response: "declined",
      });
      expect(pipeline.isError).toBeUndefined();
      expect(respondOutput.parse(pipeline.structuredContent).slot.candidacyId).toBe(candidacyId);
    } finally {
      await close();
    }
  });

  it("someone else's person and garbage are ONE not-found; nothing written", async () => {
    const { conversationSlotId } = await seedConversationSlot();
    const other = first(
      await t.db
        .insert(persons)
        .values({ name: "Jiro Other", resume: candidateResume() })
        .returning(),
    );
    for (const args of [
      // Someone else's principal aimed at the candidate's slot.
      { personId: other.id, slotId: conversationSlotId, response: "accepted" },
      // Garbage slot id.
      { personId: candidateId, slotId: crypto.randomUUID(), response: "accepted" },
    ]) {
      const refused = await callAs("respond_interview_slot", args);
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(NO_SUCH_SLOT);
      expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });
    }
    expect((await slotRow(conversationSlotId)).candidateResponse).toBeNull();
    expect((await slotRow(slotId)).candidateResponse).toBeNull();
  });
});

describe("no lead-time gate: the agent's accept is the screen's accept", () => {
  const hour = 60 * 60 * 1000;

  /** A further proposed slot on the beforeEach candidacy, starting at `startsAt`. */
  async function proposeCloseSlot(startsAt: Date): Promise<string> {
    const { id } = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + hour),
    });
    return id;
  }

  /** The person's 14-day short-notice period in their saved zone — every 2-day slot below sits inside it. */
  async function saveFourteenDayLeadInTokyo(): Promise<void> {
    await setPersonInterviewLeadTime(t.db, {
      personId: candidateId,
      leadTime: { value: 14, unit: "day" },
    });
    await setPersonTimeZone(t.db, { personId: candidateId, timeZone: "Asia/Tokyo" });
  }

  it("AC1: accepted inside the person's own period passes and lands the same row as the screen's choke; declined passes too", async () => {
    await saveFourteenDayLeadInTokyo();
    const agentSlotId = await proposeCloseSlot(futureSlotStart(2));
    const screenSlotStartMs = futureSlotStart(2).getTime() + 2 * hour;
    const screenSlotId = await proposeCloseSlot(new Date(screenSlotStartMs));
    const declinedSlotStartMs = futureSlotStart(2).getTime() + 4 * hour;
    const declinedSlotId = await proposeCloseSlot(new Date(declinedSlotStartMs));
    const { client, close } = await connectedClient();
    try {
      const accepted = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId: agentSlotId,
        response: "accepted",
      });
      expect(accepted.isError).toBeUndefined();
      expect(respondOutput.parse(accepted.structuredContent).slot.candidateResponse).toBe(
        "accepted",
      );
      // The screen's seat (decisions.tsx → respondToSlotForPerson) is the same
      // choke called with the same input; the two rows must take ONE shape.
      await respondToInterviewSlot(t.db, {
        personId: candidateId,
        slotId: screenSlotId,
        response: "accepted",
      });
      const agentRow = await slotRow(agentSlotId);
      const screenRow = await slotRow(screenSlotId);
      expect(agentRow.candidateResponse).toBe("accepted");
      expect(screenRow.candidateResponse).toBe("accepted");
      expect(agentRow.respondedAt).not.toBeNull();
      expect(screenRow.respondedAt).not.toBeNull();
      expect(agentRow.status).toBe("proposed");
      expect(screenRow.status).toBe("proposed");

      const declined = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId: declinedSlotId,
        response: "declined",
      });
      expect(declined.isError).toBeUndefined();
      expect((await slotRow(declinedSlotId)).candidateResponse).toBe("declined");
    } finally {
      await close();
    }
  });

  it("AC2: the conversation arm (candidacyId omitted) accepts inside the period; the default {1, day} refuses nothing a minute before its instant", async () => {
    const { conversationSlotId } = await seedConversationSlot();
    await saveFourteenDayLeadInTokyo();
    // Move the scout slot to 2 days out by reproposing directly at the store
    // tier: the container and slot remain the same person's own.
    await t.db
      .update(interviewSlots)
      .set({ startsAt: futureSlotStart(2), endsAt: new Date(futureSlotStart(2).getTime() + hour) })
      .where(eq(interviewSlots.id, conversationSlotId));
    const { client, close } = await connectedClient();
    try {
      const accepted = await call(client, "respond_interview_slot", {
        personId: candidateId,
        slotId: conversationSlotId,
        response: "accepted",
      });
      expect(accepted.isError).toBeUndefined();
      expect((await slotRow(conversationSlotId)).candidateResponse).toBe("accepted");
    } finally {
      await close();
    }

    // A second person with no setting and no saved zone, on the same job: the
    // product default period ends at the next UTC midnight, and a slot a
    // minute before that instant passes. Frozen at noon: on the real clock
    // that minute is already past between 23:59Z and midnight, and the
    // propose choke refuses an already-started slot.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(utcNoonOf());
    const { personId: unsetPersonId } = await createCandidateProfile(t.db, {
      resume: candidateResume(),
    });
    const {
      candidacy: { id: unsetCandidacyId },
    } = await openCandidacyForTest(t.db, { personId: unsetPersonId, jobId });
    const defaultBoundary = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "UTC");
    const insideStartsAt = new Date(defaultBoundary.getTime() - 60_000);
    const { id: insideSlotId } = await proposeInterviewSlot(t.db, viewer, {
      candidacyId: unsetCandidacyId,
      startsAt: insideStartsAt,
      endsAt: new Date(insideStartsAt.getTime() + hour),
    });
    const accepted = await callAs("respond_interview_slot", {
      personId: unsetPersonId,
      candidacyId: unsetCandidacyId,
      slotId: insideSlotId,
      response: "accepted",
    });
    expect(accepted.isError).toBeUndefined();
    expect((await slotRow(insideSlotId)).candidateResponse).toBe("accepted");
  });

  it("AC3: inside the period the refusal set is exactly the screen's — cancelled, terminal candidacy, someone else's slot, another parent's slot; zero writes", async () => {
    await saveFourteenDayLeadInTokyo();
    const cancelledSlotId = await proposeCloseSlot(futureSlotStart(2));
    await cancelInterviewSlot(t.db, viewer, { slotId: cancelledSlotId });
    const otherPersonSlotStartMs = futureSlotStart(2).getTime() + 2 * hour;
    const otherPersonSlotId = await proposeCloseSlot(new Date(otherPersonSlotStartMs));
    const other = first(
      await t.db
        .insert(persons)
        .values({ name: "Jiro Other", resume: candidateResume() })
        .returning(),
    );
    // Another parent for the same person: a second job + candidacy.
    const { jobId: otherJobId } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Staff Engineer"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: otherJobId, expectedVersion: 1 },
    );
    const {
      candidacy: { id: otherCandidacyId },
    } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: otherJobId });
    const { client, close } = await connectedClient();
    try {
      const cancelled = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId: cancelledSlotId,
        response: "accepted",
      });
      expect(cancelled.isError).toBe(true);
      expect(toolErrorEnvelopeOf(cancelled)).toEqual({
        error: { code: "refused", reason: "interview_slot_cancelled" },
      });

      for (const args of [
        // Someone else's principal aimed at the person's slot.
        { personId: other.id, candidacyId, slotId: otherPersonSlotId, response: "accepted" },
        // The person's own slot named under their OTHER parent.
        {
          personId: candidateId,
          candidacyId: otherCandidacyId,
          slotId: otherPersonSlotId,
          response: "accepted",
        },
      ]) {
        const refused = await callAs("respond_interview_slot", args);
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });
      }

      await transitionCandidacy(t.db, staffRecordViewer(viewer), {
        candidacyId,
        to: "withdrawn",
        actorToken: candidateToken,
      });
      const terminal = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId: otherPersonSlotId,
        response: "accepted",
      });
      expect(terminal.isError).toBe(true);
      expect(toolErrorEnvelopeOf(terminal)).toMatchObject({
        error: { code: "refused", reason: "candidacy_not_active" },
      });

      expect((await slotRow(cancelledSlotId)).candidateResponse).toBeNull();
      expect((await slotRow(otherPersonSlotId)).candidateResponse).toBeNull();
    } finally {
      await close();
    }
  });
});

describe("the words beside a decline become registered availability", () => {
  it("a decline without words reads nothing: no availability, no spend row", async () => {
    const { client, close } = await connectedClient();
    try {
      const declined = await call(client, "respond_interview_slot", {
        personId: candidateId,
        candidacyId,
        slotId,
        response: "declined",
      });
      expect(declined.isError).toBeUndefined();
      expect(await listAvailabilitySlots(t.db, candidateId)).toEqual([]);
      expect(await llmSpendByLaneForDay(t.db, new Date())).toEqual([]);
      expect((await slotRow(slotId)).candidateAvailabilityRegisteredAt).toBeNull();
    } finally {
      await close();
    }
  });
});
