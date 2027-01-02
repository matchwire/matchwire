import { staffLabels } from "./screen-labels";
import {
  addAvailabilitySlot,
  candidacies,
  candidacyTransitions,
  confirmInterviewSlot,
  createCandidateProfile,
  createJobPosting,
  employments,
  impressions,
  interviewSlots,
  jobs,
  matchOutcomes,
  openThread,
  organizations,
  orgMemberships,
  contactShareRecords,
  persons,
  saveJobPeople,
  proposeConversationInterviewSlot,
  proposeInterviewSlot,
  publishJobPosting,
  recordInterest,
  requisitions,
  respondToInterviewSlot,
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
  reachMutualForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  STRING_SHORT_MAX_LENGTH,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { proposeConversationInterviewSlotTool } from "./conversation-slot-tools";
import { getSelectionTool, listSelectionsTool } from "./selection-tools";
import { updateJobPostingTool } from "./job-posting-tools";
import {
  cancelInterviewSlotTool,
  confirmInterviewSlotTool,
  convertCandidacyTool,
  getPipelineCandidacyTool,
  listJobPipelinesTool,
  listPipelineCandidaciesTool,
  proposeInterviewSlotTool,
  transitionCandidacyTool,
  transitionRequisitionTool,
} from "./pipeline-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

// Relative slot instants (ADR-0140): the propose choke refuses a start at or
// before now, so a fixed calendar date here would expire and turn every
// proposal into a refusal at once. `futureSlotStart` pins 05:00Z.
const slotDay1 = futureSlotStart(10);
const slotDay2 = futureSlotStart(11);
const slotDay3 = futureSlotStart(12);
const hourAfter = (instant: Date) => new Date(instant.getTime() + 60 * 60 * 1000);

const NO_SUCH_CANDIDACY = "no such selection in this organization";
const NO_SUCH_SLOT = "no such selection or interview slot in this organization";
const NO_SUCH_JOB = "no such job posting in this organization";

const candidateResume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name, summary: "Eight years in SRE." },
  skills: [{ name: "TypeScript", provenance: "provided" }],
  // Work experience satisfies the readiness check.
  work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
  openToWork: true,
});

const ALL_TOOLS = [
  listJobPipelinesTool,
  listPipelineCandidaciesTool,
  getPipelineCandidacyTool,
  transitionCandidacyTool,
  convertCandidacyTool,
  proposeInterviewSlotTool,
  confirmInterviewSlotTool,
  cancelInterviewSlotTool,
  transitionRequisitionTool,
  updateJobPostingTool, // AC: ONE per-job scope shared with the posting writes
  proposeConversationInterviewSlotTool, // AC: not_accepting observable after a seat transition
];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let jobId: string;
let candidacyId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "pipeline organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume("Hana Smith"),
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
  // The mutual reach opens the name under the default identity policy.
  await reachMutualForTest(t.db, { personId: candidateId, jobId });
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

/** Sequential decisions and transitions must be strictly ordered in `(occurredAt, …)`. */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

async function transitionRowsOf(id: string) {
  return await t.db
    .select()
    .from(candidacyTransitions)
    .where(eq(candidacyTransitions.candidacyId, id));
}

/** Seed a second candidate + candidacy on the shared job. */
async function seedSecondCandidacy(): Promise<{ personId: string; candidacyId: string }> {
  const { personId } = await createCandidateProfile(t.db, {
    resume: candidateResume("Jiro Sato"),
  });
  await tick();
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  await reachMutualForTest(t.db, { personId, jobId });
  return { personId, candidacyId: candidacy.id };
}

/** Seed a published job + candidacy in ANOTHER organization; returns their ids. */
async function seedForeignPipeline(): Promise<{ jobId: string; candidacyId: string }> {
  const otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
  const otherViewer: ViewerContext = {
    organizationId: otherOrganizationId,
    viewerToken: crypto.randomUUID(),
  };
  const { personId } = await createCandidateProfile(t.db, {
    resume: candidateResume("Outside Candidate"),
  });
  const { jobId: foreignJobId } = await createJobPosting(t.db, otherViewer, {
    posting: publishablePosting("External posting"),
  });
  await publishJobPosting(
    t.db,
    otherViewer,
    { side: "staff", personId: null },
    {
      jobId: foreignJobId,
      expectedVersion: 1,
    },
  );
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId,
    jobId: foreignJobId,
  });
  return { jobId: foreignJobId, candidacyId: candidacy.id };
}

const listPipelinesOutput = z.object(listJobPipelinesTool.outputSchema);
const listCandidaciesOutput = z.object(listPipelineCandidaciesTool.outputSchema);
const detailOutput = z.object(getPipelineCandidacyTool.outputSchema);
const transitionOutput = z.object(transitionCandidacyTool.outputSchema);
const convertOutput = z.object(convertCandidacyTool.outputSchema);
const slotOutput = z.object({ slot: proposeInterviewSlotTool.outputSchema.slot });
const proposeOutput = z.object(proposeInterviewSlotTool.outputSchema);
const requisitionOutput = z.object(transitionRequisitionTool.outputSchema);

describe("list_job_pipelines", () => {
  it("includes the labels before the company posts its first job", async () => {
    const { id } = first(await t.db.insert(organizations).values({ name: "No jobs" }).returning());
    const { client, close } = await connectedClient({
      ...gateContext(),
      viewer: { ...viewer, organizationId: id },
    });
    try {
      const empty = await call(client, "list_job_pipelines", {});
      expect(empty.structuredContent?.pipelines).toEqual([]);
      expect(empty.structuredContent?.screenLabels).toEqual(staffLabels);
      expect(empty.content[0]?.text).toBe(JSON.stringify(empty.structuredContent));
    } finally {
      await close();
    }
  });

  it("returns the organization's jobs newest-first with zero-filled 8-state counts and the implicit open seat; another organization's jobs never appear; reads log no impressions", async () => {
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "screening_passed",
      actorToken: viewer.viewerToken,
    });
    await seedSecondCandidacy();
    const { jobId: draftJobId } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Draft job"),
    });
    const foreign = await seedForeignPipeline();

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_job_pipelines", {});
      expect(result.structuredContent?.screenLabels).toEqual(staffLabels);
      expect(result.content[0]?.text).toBe(JSON.stringify(result.structuredContent));
      expect(result.isError).toBeUndefined();
      const output = listPipelinesOutput.parse(result.structuredContent);
      // Newest job first; the foreign organization's job is absent.
      expect(output.pipelines.map((pipeline) => pipeline.jobId)).toEqual([draftJobId, jobId]);
      expect(output.pipelines.map((pipeline) => pipeline.jobId)).not.toContain(foreign.jobId);

      const draft = output.pipelines[0];
      expect(draft?.published).toBe(false);
      expect(draft?.requisitionState).toBe("open"); // implicit seat, no row yet
      expect(Object.values(draft?.counts ?? {})).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);

      const active = output.pipelines[1];
      expect(active?.published).toBe(true);
      expect(active?.title).toBe("Founding Engineer");
      expect(active?.counts).toEqual({
        applied: 1,
        screening_passed: 1,
        interviewing: 0,
        offered: 0,
        accepted: 0,
        converted: 0,
        withdrawn: 0,
        declined: 0,
      });

      // Pipeline reads are operational data — never ranked exposure.
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("walks pages by keyset cursor and refuses a bad cursor", async () => {
    await createJobPosting(t.db, viewer, { posting: publishablePosting("Second job") });
    await createJobPosting(t.db, viewer, { posting: publishablePosting("Third posting") });
    const { client, close } = await connectedClient();
    try {
      const callList = (args: Record<string, unknown>) => call(client, "list_job_pipelines", args);
      await expectPagedWalk({
        call: callList,
        itemsField: "pipelines",
        keyOf: (pipeline) => (pipeline as { jobId: string }).jobId,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_job_pipelines");
    } finally {
      await close();
    }
  });
});

describe("list_pipeline_candidacies", () => {
  it("returns entries (state_changed_at desc, id) with personName and confirmedSlotStartsAt; an invisible job yields the same empty list; no impressions", async () => {
    const second = await seedSecondCandidacy();
    const slot = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: slotDay1,
    });
    const foreign = await seedForeignPipeline();

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_pipeline_candidacies", { jobId });
      expect(result.isError).toBeUndefined();
      const output = listCandidaciesOutput.parse(result.structuredContent);
      // The second application changed state later — it leads.
      expect(output.candidacies.map((entry) => entry.candidacyId)).toEqual([
        second.candidacyId,
        candidacyId,
      ]);
      expect(output.candidacies[0]?.personName).toBe("Jiro Sato");
      expect(output.candidacies[1]?.personName).toBe("Hana Smith");
      expect(output.candidacies[1]?.endedBeforeStart).toBe(false);
      // A proposed (unconfirmed) slot does not surface as confirmed.
      expect(output.candidacies[1]?.confirmedSlotStartsAt).toBeNull();

      await confirmInterviewSlot(t.db, viewer, { slotId: slot.id });
      const confirmed = await call(client, "list_pipeline_candidacies", { jobId });
      const confirmedOutput = listCandidaciesOutput.parse(confirmed.structuredContent);
      expect(confirmedOutput.candidacies[1]?.confirmedSlotStartsAt).toBe(slotDay1.toISOString());

      // Nonexistent and cross-organization jobs are indistinguishable: `[]`.
      const nonexistent = await call(client, "list_pipeline_candidacies", {
        jobId: crypto.randomUUID(),
      });
      const crossOrg = await call(client, "list_pipeline_candidacies", {
        jobId: foreign.jobId,
      });
      expect(nonexistent.isError).toBeUndefined();
      expect(crossOrg.isError).toBeUndefined();
      expect(nonexistent.structuredContent).toEqual({
        otherPartyText: { fields: ["candidacies[].personName"], rule: OTHER_PARTY_TEXT_RULE },
        candidacies: [],
        nextCursor: null,
      });
      expect(crossOrg.structuredContent).toEqual({
        otherPartyText: { fields: ["candidacies[].personName"], rule: OTHER_PARTY_TEXT_RULE },
        candidacies: [],
        nextCursor: null,
      });

      expect(await t.db.select().from(impressions)).toHaveLength(0);

      // Exercise the keyset walk and central invalid-cursor refusal.
      const callList = (args: Record<string, unknown>) =>
        call(client, "list_pipeline_candidacies", { jobId, ...args });
      await expectPagedWalk({
        call: callList,
        itemsField: "candidacies",
        keyOf: (entry) => (entry as { candidacyId: string }).candidacyId,
        expectTotal: 2,
      });
      await expectInvalidCursorRefusal(callList, "list_pipeline_candidacies");
    } finally {
      await close();
    }
  });
});

describe("get_pipeline_candidacy", () => {
  it("returns the detail with the oldest-first timeline and ordered slots", async () => {
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "screening_passed",
      actorToken: viewer.viewerToken,
    });
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "interviewing",
      actorToken: viewer.viewerToken,
    });
    await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: slotDay3,
    });
    await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: slotDay1,
      endsAt: hourAfter(slotDay1),
    });

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_pipeline_candidacy", { candidacyId });
      expect(result.isError).toBeUndefined();
      const output = detailOutput.parse(result.structuredContent);
      expect(output.candidacy.candidacyId).toBe(candidacyId);
      expect(output.candidacy.jobId).toBe(jobId);
      expect(output.candidacy.jobTitle).toBe("Founding Engineer");
      expect(output.candidacy.jobPublished).toBe(true);
      expect(output.candidacy.endedBeforeStart).toBe(false);
      expect(output.candidacy.state).toBe("interviewing");
      expect(output.candidacy.transitions.map((event) => event.to)).toEqual([
        "screening_passed",
        "interviewing",
      ]);
      expect(output.candidacy.slots.map((slot) => slot.startsAt)).toEqual([
        slotDay1.toISOString(),
        slotDay3.toISOString(),
      ]);
      expect(output.candidacy.slots[0]?.endsAt).toBe(hourAfter(slotDay1).toISOString());
      expect(Object.keys(output.candidacy).filter((key) => /approv|permission/i.test(key))).toEqual(
        [],
      );
      // The db detail's personToken never crosses the boundary.
      expect(Object.keys(output.candidacy)).not.toContain("personToken");

      // The detail read logs no impressions either (operational data).
      expect(await t.db.select().from(impressions)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("carries the contact values the candidate shared — only the open channels, and no key at all before any share", async () => {
    await t.db
      .update(persons)
      .set({
        email: "hanako@example.com",
        phone: "+818012345678",
        phoneContactUse: true,
      })
      .where(eq(persons.id, candidateId));
    // The ledger rows are planted directly — the tests sit outside the
    // writer sweep, and the reader's contract is the row × the value.
    const plant = (subject: "email" | "phone") =>
      t.db.insert(contactShareRecords).values({
        provenance: "provided",
        occurredAt: new Date(),
        personToken: candidateToken,
        granteeOrganizationId: organizationId,
        subject,
        grantTrigger: "request",
      });
    const readDetail = async (client: Client) =>
      detailOutput.parse(
        (await call(client, "get_pipeline_candidacy", { candidacyId })).structuredContent,
      ).candidacy;

    const { client, close } = await connectedClient();
    try {
      expect(Object.keys(await readDetail(client))).not.toContain("sharedContacts");
      await plant("email");
      expect((await readDetail(client)).sharedContacts).toEqual({ email: "hanako@example.com" });
      await plant("phone");
      expect((await readDetail(client)).sharedContacts).toEqual({
        email: "hanako@example.com",
        phone: "+818012345678",
      });
    } finally {
      await close();
    }
  });

  it("carries cancelledInterview exactly while the no-schedule decision stands: absent before any cancellation, present after a confirmed interview is cancelled, absent again once a new slot is proposed", async () => {
    const readDetail = async (client: Client) =>
      detailOutput.parse(
        (await call(client, "get_pipeline_candidacy", { candidacyId })).structuredContent,
      ).candidacy;
    const slot = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: futureSlotStart(3),
      endsAt: new Date(futureSlotStart(3).getTime() + 60 * 60 * 1000),
    });
    const { client, close } = await connectedClient();
    try {
      expect(Object.keys(await readDetail(client))).not.toContain("cancelledInterview");
      await call(client, "confirm_interview_slot", { candidacyId, slotId: slot.id });
      expect(Object.keys(await readDetail(client))).not.toContain("cancelledInterview");

      // The company cancels the confirmed interview: the fact rides the read
      // — by either side, the next slots are the company's to propose.
      const cancelled = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: slot.id,
      });
      expect(cancelled.isError).toBeUndefined();
      const standing = await readDetail(client);
      expect(standing.cancelledInterview).toEqual({
        slotId: slot.id,
        startsAt: slot.startsAt.toISOString(),
        endsAt: slot.endsAt?.toISOString() ?? null,
        cancelledAt: expect.any(String),
        cancelledBy: "employer",
        candidateAvailabilityNote: null,
      });
      // The same slot's own snapshot agrees on the instant (one record, two views).
      expect(standing.slots.find((s) => s.slotId === slot.id)?.cancelledAt).toBe(
        standing.cancelledInterview?.cancelledAt,
      );

      // A new proposal closes it: the key is gone, not null.
      await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: futureSlotStart(5).toISOString(),
      });
      expect(Object.keys(await readDetail(client))).not.toContain("cancelledInterview");
    } finally {
      await close();
    }
  });

  it("refuses a nonexistent and a cross-organization candidacy with ONE identical stable message", async () => {
    const foreign = await seedForeignPipeline();
    const { client, close } = await connectedClient();
    try {
      const nonexistent = await call(client, "get_pipeline_candidacy", {
        candidacyId: crypto.randomUUID(),
      });
      const crossOrg = await call(client, "get_pipeline_candidacy", {
        candidacyId: foreign.candidacyId,
      });
      expect(nonexistent.isError).toBe(true);
      expect(crossOrg.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe(NO_SUCH_CANDIDACY);
      expect(first(crossOrg.content).text).toBe(first(nonexistent.content).text);
      // Every error result carries a machine-readable envelope with the same
      // code for nonexistent and cross-organization refs, so the
      // no-existence-oracle posture is preserved code-level too.
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
        code: "not_found",
      });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(crossOrg)).error).toEqual({
        code: "not_found",
      });
    } finally {
      await close();
    }
  });
});

describe("transition_candidacy on a job before an interview was proposed", () => {
  /** A person with mutual interest in the shared job and no selection record. */
  async function seedMutualPerson() {
    const { personId } = await createCandidateProfile(t.db, {
      resume: candidateResume("Mutual Only"),
    });
    const { interest } = await reachMutualForTest(t.db, {
      personId,
      jobId,
      occurredAt: new Date(Date.now() - 60_000),
    });
    return { personId, mutualAt: interest.occurredAt.toISOString() };
  }
  const recordsOf = async (personId: string) =>
    await t.db.select().from(candidacies).where(eq(candidacies.personId, personId));

  it("jobId with personId and to: declined ends it, records the credential as the actor, and a second call is refused", async () => {
    const { personId, mutualAt } = await seedMutualPerson();
    const candidate = await connectTools([listSelectionsTool, getSelectionTool], {
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId, realm: "candidate" },
    });
    const { client, close } = await connectedClient();
    try {
      const args = { jobId, personId, to: "declined" };
      const result = await call(client, "transition_candidacy", args);
      expect(result.isError).toBeUndefined();
      const output = transitionOutput.parse(result.structuredContent);
      expect(output).toMatchObject({
        candidacy: { jobId, agreementId: null, state: "declined" },
        transition: { from: "applied", to: "declined" },
        outcomeRecorded: true,
      });
      expect(await transitionRowsOf(output.candidacy.candidacyId)).toMatchObject([
        { toState: "declined", actorToken: viewer.viewerToken },
      ]);
      const id = output.candidacy.candidacyId;
      const stateChangedAt = output.transition.occurredAt;
      expect(stateChangedAt).not.toBe(mutualAt);
      const entry = {
        candidacyId: id,
        endedBeforeStart: true,
        appliedAt: mutualAt,
        stateChangedAt,
        state: "declined",
      };
      const detail = {
        ...entry,
        transitions: [{ from: "applied", to: "declined", occurredAt: stateChangedAt }],
        slots: [],
      };
      const pipeline = listCandidaciesOutput.parse(
        (await call(client, "list_pipeline_candidacies", { jobId })).structuredContent,
      );
      expect(pipeline.candidacies.find((item) => item.candidacyId === id)).toMatchObject(entry);
      expect(
        (await call(client, "get_pipeline_candidacy", { candidacyId: id })).structuredContent,
      ).toMatchObject({ candidacy: detail });
      expect(
        (await candidate.call("list_selections", { personId })).structuredContent,
      ).toMatchObject({ selections: [entry] });
      expect(
        (await candidate.call("get_selection", { personId, candidacyId: id })).structuredContent,
      ).toMatchObject({ selection: detail });

      const again = await call(client, "transition_candidacy", args);
      expect(again.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(again)).error).toMatchObject({
        code: "refused",
        reason: "invalid_candidacy_transition",
      });
      expect(await recordsOf(personId)).toHaveLength(1);
    } finally {
      await candidate.close();
      await close();
    }
  });

  it("refuses jobId without personId, personId without jobId, jobId beside another target and any other state, and writes nothing", async () => {
    const { personId } = await seedMutualPerson();
    const { client, close } = await connectedClient();
    try {
      for (const args of [
        { jobId, to: "declined" },
        { personId, to: "declined" },
        { jobId, personId, candidacyId, to: "declined" },
        { candidacyId, personId, to: "declined" },
        { jobId, personId, to: "screening_passed" },
      ]) {
        const refused = await call(client, "transition_candidacy", args);
        expect(refused.isError, JSON.stringify(args)).toBe(true);
      }
      expect(await recordsOf(personId)).toHaveLength(0);
      expect(await transitionRowsOf(candidacyId)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("answers a person without mutual interest and an unknown person alike, and another company's job as an unknown one", async () => {
    const { personId: oneSided } = await createCandidateProfile(t.db, {
      resume: candidateResume("One Sided"),
    });
    const { personId } = await seedMutualPerson();
    const foreign = await seedForeignPipeline();
    const { client, close } = await connectedClient();
    try {
      const answer = async (args: Record<string, unknown>) =>
        toolErrorEnvelopeSchema.parse(
          toolErrorEnvelopeOf(
            await call(client, "transition_candidacy", { ...args, to: "declined" }),
          ),
        ).error;
      const unknown = await answer({ jobId, personId: crypto.randomUUID() });
      expect(unknown).toMatchObject({ code: "not_found" });
      expect(await answer({ jobId, personId: oneSided })).toEqual(unknown);
      const noJob = await answer({ jobId: crypto.randomUUID(), personId });
      expect(noJob).toMatchObject({ code: "refused", reason: "job_not_published" });
      expect(await answer({ jobId: foreign.jobId, personId })).toEqual(noJob);
      expect(await recordsOf(oneSided)).toHaveLength(0);
      expect(await recordsOf(personId)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("transition_candidacy under the publish-state delegation", () => {
  it("ONE publish state covers the stage move AND the slot tools AND the seat transition for THAT job; job B's draft refuses; unpublish freezes the next write", async () => {
    const { client, close } = await connectedClient();
    try {
      // The published fixture job passes every pipeline write.
      const moved = await call(client, "transition_candidacy", {
        candidacyId,
        to: "screening_passed",
      });
      expect(moved.isError).toBeUndefined();
      const seat = await call(client, "transition_requisition", { jobId, to: "on_hold" });
      expect(seat.isError).toBeUndefined();
      const reopened = await call(client, "transition_requisition", { jobId, to: "open" });
      expect(reopened.isError).toBeUndefined();

      // Job B stays a DRAFT: its candidacy cannot move over MCP.
      const { jobId: jobB } = await createJobPosting(t.db, viewer, {
        posting: publishablePosting("Second Role"),
      });
      await publishJobPosting(
        t.db,
        viewer,
        { side: "staff", personId: null },
        { jobId: jobB, expectedVersion: 1 },
      );
      const { personId: personB } = await createCandidateProfile(t.db, {
        resume: candidateResume("Saburo Suzuki"),
      });
      const { candidacy: candidacyB } = await openCandidacyForTest(t.db, {
        personId: personB,
        jobId: jobB,
      });
      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobB));
      const refusedB = await call(client, "transition_candidacy", {
        candidacyId: candidacyB.id,
        to: "screening_passed",
      });
      expect(refusedB.isError).toBe(true);
      expect(first(refusedB.content).text).toMatch(/job not published/);

      // Unpublishing job A withdraws the delegation: its next write freezes.
      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
      const frozen = await call(client, "transition_candidacy", {
        candidacyId,
        to: "interviewing",
      });
      expect(frozen.isError).toBe(true);
      expect(first(frozen.content).text).toMatch(/job not published/);
    } finally {
      await close();
    }
  });
});

describe("employer moves", () => {
  it("forward moves land with the credential as actor and outcomeRecorded: false; declined lands terminal with the declined outcome row", async () => {
    const { client, close } = await connectedClient();
    try {
      const screened = await call(client, "transition_candidacy", {
        candidacyId,
        to: "screening_passed",
      });
      expect(screened.isError).toBeUndefined();
      const screenedOutput = transitionOutput.parse(screened.structuredContent);
      expect(screenedOutput.candidacy.state).toBe("screening_passed");
      expect(screenedOutput.candidacy.jobId).toBe(jobId);
      expect(screenedOutput.transition).toMatchObject({
        from: "applied",
        to: "screening_passed",
        actorToken: viewer.viewerToken,
      });
      expect(screenedOutput.outcomeRecorded).toBe(false);

      await tick();
      const interviewing = await call(client, "transition_candidacy", {
        candidacyId,
        to: "interviewing",
      });
      expect(interviewing.isError).toBeUndefined();
      expect(transitionOutput.parse(interviewing.structuredContent).outcomeRecorded).toBe(false);

      await tick();
      const declined = await call(client, "transition_candidacy", {
        candidacyId,
        to: "declined",
      });
      expect(declined.isError).toBeUndefined();
      expect(transitionOutput.parse(declined.structuredContent).outcomeRecorded).toBe(true);

      const rows = await transitionRowsOf(candidacyId);
      expect(rows.map((row) => row.toState).sort()).toEqual([
        "declined",
        "interviewing",
        "screening_passed",
      ]);
      for (const row of rows) {
        expect(row.actorToken).toBe(viewer.viewerToken);
      }
      const outcomes = await t.db
        .select()
        .from(matchOutcomes)
        .where(and(eq(matchOutcomes.personToken, candidateToken), eq(matchOutcomes.jobId, jobId)));
      // The pair's mutual outcome (the seed's reach) stands beside the move's own.
      expect(outcomes.map((row) => row.kind).sort()).toEqual(["declined", "mutual_interest"]);
      expect(first(await t.db.select().from(candidacies)).state).toBe("declined");
    } finally {
      await close();
    }
  });

  it("machine gates hold: an invalid edge refuses verbatim naming from/to; withdrawn and converted are Zod input rejects; an invisible candidacy refuses", async () => {
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "offered",
      actorToken: viewer.viewerToken,
    });
    const foreign = await seedForeignPipeline();
    const { client, close } = await connectedClient();
    try {
      const backward = await call(client, "transition_candidacy", {
        candidacyId,
        to: "screening_passed",
      });
      expect(backward.isError).toBe(true);
      expect(first(backward.content).text).toBe(
        "invalid selection transition: offered -> screening_passed",
      );

      // The candidate's verb and the conversion (convert_candidacy's own
      // surface) are input rejects: never resolved, nothing written.
      for (const to of ["withdrawn", "converted"]) {
        const rejected = await call(client, "transition_candidacy", { candidacyId, to });
        expect(rejected.isError).toBe(true);
        expect(toolErrorEnvelopeOf(rejected)).toBeUndefined();
      }
      expect((await transitionRowsOf(candidacyId)).map((row) => row.toState)).toEqual(["offered"]);

      // Cross-organization and nonexistent candidacies refuse identically, pre-gate.
      const crossOrg = await call(client, "transition_candidacy", {
        candidacyId: foreign.candidacyId,
        to: "screening_passed",
      });
      const nonexistent = await call(client, "transition_candidacy", {
        candidacyId: crypto.randomUUID(),
        to: "screening_passed",
      });
      expect(first(crossOrg.content).text).toBe(NO_SUCH_CANDIDACY);
      expect(first(nonexistent.content).text).toBe(NO_SUCH_CANDIDACY);
    } finally {
      await close();
    }
  });
});

describe("convert_candidacy", () => {
  /** Drive the shared candidacy to accepted. */
  async function acceptCandidacy(id: string = candidacyId) {
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId: id,
      to: "accepted",
      actorToken: viewer.viewerToken,
    });
    await tick();
  }

  async function employmentRows() {
    return await t.db.select().from(employments);
  }

  async function outcomeKinds() {
    const rows = await t.db
      .select()
      .from(matchOutcomes)
      .where(and(eq(matchOutcomes.personToken, candidateToken), eq(matchOutcomes.jobId, jobId)));
    return rows.map((row) => row.kind).sort();
  }

  it("discovers and replaces one employment only with an explicit, complete choice on a published job", async () => {
    await acceptCandidacy();
    const { jobId: next } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("New job"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: next, expectedVersion: 1 },
    );
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidateId, jobId: next });
    await reachMutualForTest(t.db, { personId: candidateId, jobId: next });
    await acceptCandidacy(candidacy.id);
    const staff = first(
      await t.db
        .insert(persons)
        .values({ name: "Hiring Staff", resume: candidateResume("Hiring Staff") })
        .returning({ id: persons.id }),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: staff.id, role: "member" });
    const context = gateContext();
    const { client, close } = await connectedClient({
      ...context,
      credential: { ...context.credential, personId: staff.id },
    });
    const unbound = await connectedClient();
    try {
      const startDate = "2025-02-28";
      await call(client, "convert_candidacy", { candidacyId, startDate });
      const target = { candidacyId: candidacy.id };
      const { id } = first(await employmentRows());
      const result = await call(client, "get_pipeline_candidacy", target);
      expect(detailOutput.parse(result.structuredContent).candidacy.priorEmployment).toEqual({
        id,
        startDate,
      });
      const endPriorEmployment = { id, reason: "internal_move", endDate: startDate };
      const hire = { ...target, startDate, endPriorEmployment };
      for (const input of [
        target,
        { ...target, endPriorEmployment },
        { ...hire, endPriorEmployment: { id } },
        { ...hire, endPriorEmployment: { ...endPriorEmployment, extra: true } },
      ]) {
        expect((await call(client, "convert_candidacy", input)).isError).toBe(true);
      }
      const undated = await call(client, "convert_candidacy", { ...target, endPriorEmployment });
      expect(toolErrorEnvelopeOf(undated)?.error).toEqual({
        code: "refused",
        reason: "start_date_required",
      });
      expect(undated.content[0]?.text).toContain("startDate is required");
      // An unbound key is not shown the employment, and is refused in the same
      // words for an ID that exists and for one that does not.
      const unboundRead = await call(unbound.client, "get_pipeline_candidacy", target);
      expect(detailOutput.parse(unboundRead.structuredContent).candidacy).not.toHaveProperty(
        "priorEmployment",
      );
      const refusals = [];
      for (const prior of [id, crypto.randomUUID()]) {
        refusals.push(
          await call(unbound.client, "convert_candidacy", {
            ...hire,
            endPriorEmployment: { ...endPriorEmployment, id: prior },
          }),
        );
      }
      expect(refusals[0]).toEqual(refusals[1]);
      expect(toolErrorEnvelopeOf(first(refusals))?.error).toEqual({
        code: "forbidden",
        reason: "binding_required",
      });
      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, next));
      expect((await call(client, "convert_candidacy", hire)).isError).toBe(true);
      expect(await employmentRows()).toHaveLength(1);
      await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, next));
      const converted = await call(client, "convert_candidacy", hire);
      expect(convertOutput.parse(converted.structuredContent).employment).toEqual({ startDate });
    } finally {
      await close();
      await unbound.close();
    }
  });

  it("happy path: converts an accepted candidacy with schema-valid output; converted state + history row (credential as actor) + hired outcome + employment row land in one call; startDate defaults to the conversion's UTC date and title/employmentType store verbatim", async () => {
    await acceptCandidacy();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "convert_candidacy", {
        candidacyId,
        title: "SRE",
        employmentType: "FULL_TIME",
      });
      expect(result.isError).toBeUndefined();
      const output = convertOutput.parse(result.structuredContent);
      expect(output.candidacy.state).toBe("converted");
      expect(output.candidacy.jobId).toBe(jobId);
      expect(output.transition).toMatchObject({
        from: "accepted",
        to: "converted",
        actorToken: viewer.viewerToken,
      });
      // startDate omitted → the seam's default: the conversion's UTC calendar
      // date; the provided tenure facts mirror back verbatim.
      const today = new Date().toISOString().slice(0, 10);
      expect(output.employment).toEqual({
        startDate: today,
        title: "SRE",
        employmentType: "FULL_TIME",
      });

      // The same four facts as the UI path are written in one transaction.
      expect(
        first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId))).state,
      ).toBe("converted");
      const rows = await transitionRowsOf(candidacyId);
      expect(rows.map((row) => row.toState).sort()).toEqual(["accepted", "converted"]);
      expect(rows.find((row) => row.toState === "converted")?.actorToken).toBe(viewer.viewerToken);
      expect(await outcomeKinds()).toEqual(["agreed", "hired", "mutual_interest"]);
      const stored = await employmentRows();
      expect(stored).toHaveLength(1);
      expect(first(stored)).toMatchObject({
        personId: candidateId,
        candidacyId,
        state: "active",
        source: "converted",
        startDate: today,
        title: "SRE",
        employmentType: "FULL_TIME",
      });
    } finally {
      await close();
    }
  });

  it("refuses conversion when an active employment already exists", async () => {
    await acceptCandidacy();
    await t.db.insert(employments).values({
      organizationId: organizationId,
      personId: candidateId,
      startDate: "2025-01-01",
      state: "active",
      source: "imported",
    });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "convert_candidacy", { candidacyId });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(
        "this person already has an active employment in this organization",
      );
      expect(
        first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId))).state,
      ).toBe("accepted");
      expect((await transitionRowsOf(candidacyId)).map((row) => row.toState)).toEqual(["accepted"]);
      expect(await outcomeKinds()).toEqual(["agreed", "mutual_interest"]);
      expect(await employmentRows()).toHaveLength(1); // only the seeded prior tenure
    } finally {
      await close();
    }
  });

  it("refuses job_not_published on an unpublished job; republish restores conversion", async () => {
    await acceptCandidacy();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "convert_candidacy", { candidacyId });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/job not published/);
      // The refusal performs no writes.
      expect((await transitionRowsOf(candidacyId)).map((row) => row.toState)).toEqual(["accepted"]);
      expect(await employmentRows()).toHaveLength(0);

      await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
      await tick();
      const landed = await call(client, "convert_candidacy", { candidacyId });
      expect(landed.isError).toBeUndefined();
      expect(convertOutput.parse(landed.structuredContent).candidacy.state).toBe("converted");
    } finally {
      await close();
    }
  });

  it("refuses conversion unless the candidacy is accepted and rejects repeated conversion", async () => {
    await tick();
    await transitionCandidacy(t.db, staffRecordViewer(viewer), {
      candidacyId,
      to: "interviewing",
      actorToken: viewer.viewerToken,
    });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "convert_candidacy", { candidacyId });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(
        "invalid selection transition: interviewing -> converted",
      );
      expect(await employmentRows()).toHaveLength(0);

      // Terminal hold: convert for real, then a second convert refuses too.
      await acceptCandidacy();
      const landed = await call(client, "convert_candidacy", { candidacyId });
      expect(landed.isError).toBeUndefined();
      const again = await call(client, "convert_candidacy", { candidacyId });
      expect(again.isError).toBe(true);
      expect(first(again.content).text).toBe(
        "invalid selection transition: converted -> converted",
      );
      expect(await employmentRows()).toHaveLength(1);
      expect((await transitionRowsOf(candidacyId)).map((row) => row.toState).sort()).toEqual([
        "accepted",
        "converted",
        "interviewing",
      ]);
    } finally {
      await close();
    }
  });

  it("uses one non-leaky refusal for nonexistent and cross-organization candidacies", async () => {
    const foreign = await seedForeignPipeline();
    const { client, close } = await connectedClient();
    try {
      for (const id of [foreign.candidacyId, crypto.randomUUID()]) {
        const refused = await call(client, "convert_candidacy", { candidacyId: id });
        expect(refused.isError).toBe(true);
        expect(first(refused.content).text).toBe(NO_SUCH_CANDIDACY);
      }
      expect(await employmentRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("rejects a malformed startDate before resolving anything", async () => {
    await acceptCandidacy();
    const { client, close } = await connectedClient();
    try {
      for (const startDate of ["2026/08/01", "not-a-date"]) {
        const rejected = await call(client, "convert_candidacy", { candidacyId, startDate });
        expect(rejected.isError).toBe(true);
        expect(toolErrorEnvelopeOf(rejected)).toBeUndefined();
      }
      expect((await transitionRowsOf(candidacyId)).map((row) => row.toState)).toEqual(["accepted"]);
      expect(await employmentRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("over-ceiling title is a Zod input reject BEFORE any resolution: nothing converted (ADR-0153)", async () => {
    await acceptCandidacy();
    const { client, close } = await connectedClient();
    try {
      const rejected = await call(client, "convert_candidacy", {
        candidacyId,
        title: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
      });
      expect(rejected.isError).toBe(true);
      expect(toolErrorEnvelopeOf(rejected)).toBeUndefined();
      expect((await transitionRowsOf(candidacyId)).map((row) => row.toState)).toEqual(["accepted"]);
      expect(await employmentRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

function expectWithdrawalUnstamped(withdrawn: ToolCallResult) {
  const withdrawnSlot = slotOutput.parse(withdrawn.structuredContent).slot;
  expect(withdrawnSlot.status).toBe("cancelled");
  expect(withdrawnSlot.cancelledBy).toBeNull();
  expect(withdrawnSlot.cancelledAt).toBeNull();
}

function expectConfirmUnblocked(confirmed: ToolCallResult) {
  expect(confirmed.isError).toBeUndefined();
  const output = slotOutput.parse(confirmed.structuredContent).slot;
  expect(output.status).toBe("confirmed");
  expect(output.candidateResponse).toBe("accepted");
}

function expectCancellationStamped(cancelledConfirmed: ToolCallResult) {
  expect(cancelledConfirmed.isError).toBeUndefined();
  const recorded = slotOutput.parse(cancelledConfirmed.structuredContent).slot;
  expect(recorded.status).toBe("cancelled");
  // Recorded with who and when: the side is stamped, the instant is
  // stamped, and a credential names no person (the confirm's posture).
  expect(recorded.cancelledBy).toBe("employer");
  expect(recorded.cancelledAt).not.toBeNull();
  expect(recorded.candidateAvailabilityNote).toBeNull();
}

describe("interview-slot tools", () => {
  it("refuses a busy time without identifying the other selection", async () => {
    const foreign = await seedForeignPipeline();
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: candidateId,
      jobId: foreign.jobId,
    });
    const other = { organizationId: candidacy.organizationId };
    const booked = await proposeInterviewSlot(t.db, other, {
      candidacyId: candidacy.id,
      startsAt: slotDay1,
    });
    await confirmInterviewSlot(t.db, other, { slotId: booked.id });
    const proposed = await proposeInterviewSlot(t.db, viewer, { candidacyId, startsAt: slotDay1 });
    const { client, close } = await connectedClient();
    try {
      const refusal = await call(client, "confirm_interview_slot", { slotId: proposed.id });
      expect(refusal.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refusal)).toEqual({
        error: { code: "refused", reason: "confirmed_slot_conflict" },
      });
      expect(first(refusal.content).text).toBe(
        "This interview time cannot be confirmed. Try another time.",
      );
    } finally {
      await close();
    }
  });

  it("propose_interview_slot writes a proposed row for an active candidacy; a terminal candidacy refuses verbatim; an invisible candidacy refuses", async () => {
    const { client, close } = await connectedClient();
    try {
      const proposed = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: slotDay1.toISOString(),
        endsAt: hourAfter(slotDay1).toISOString(),
      });
      expect(proposed.isError).toBeUndefined();
      const output = slotOutput.parse(proposed.structuredContent);
      expect(output.slot.candidacyId).toBe(candidacyId);
      expect(output.slot.status).toBe("proposed");
      expect(output.slot.startsAt).toBe(slotDay1.toISOString());
      expect(output.slot.endsAt).toBe(hourAfter(slotDay1).toISOString());
      const rows = await t.db.select().from(interviewSlots);
      expect(rows).toHaveLength(1);
      expect(first(rows).status).toBe("proposed");

      // A terminal candidacy cannot be scheduled — the seam's typed refusal.
      await tick();
      await transitionCandidacy(t.db, staffRecordViewer(viewer), {
        candidacyId,
        to: "declined",
        actorToken: viewer.viewerToken,
      });
      const terminal = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: slotDay2.toISOString(),
      });
      expect(terminal.isError).toBe(true);
      expect(first(terminal.content).text).toMatch(/declined is a final selection state/);

      const invisible = await call(client, "propose_interview_slot", {
        candidacyId: crypto.randomUUID(),
        startsAt: slotDay2.toISOString(),
      });
      expect(invisible.isError).toBe(true);
      expect(first(invisible.content).text).toBe(NO_SUCH_CANDIDACY);
      expect(await t.db.select().from(interviewSlots)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("propose_interview_slot carries the stated day-of contact: round-trips on the slot, null when omitted, a note-only contact is an input refusal with zero writes, and get_pipeline_candidacy reads the same value (ADR-0217)", async () => {
    const { client, close } = await connectedClient();
    try {
      const contact = {
        phone: "090-1234-5678",
        email: "interviewer@example.com",
        note: "Interviewer line",
      };
      const stated = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: slotDay1.toISOString(),
        contact,
      });
      expect(stated.isError).toBeUndefined();
      expect(slotOutput.parse(stated.structuredContent).slot.contact).toEqual(contact);
      const silent = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: slotDay2.toISOString(),
      });
      expect(slotOutput.parse(silent.structuredContent).slot.contact).toBeNull();

      const noteOnly = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: slotDay3.toISOString(),
        contact: { note: "Interviewer" },
      });
      expect(noteOnly.isError).toBe(true);
      expect(await t.db.select().from(interviewSlots)).toHaveLength(2);

      // The raw statement rides the employer's own read — null stays null,
      // never resolved against the posting here.
      const detail = await call(client, "get_pipeline_candidacy", { candidacyId });
      const slots = detailOutput.parse(detail.structuredContent).candidacy.slots;
      expect(slots.map((slot) => slot.contact)).toEqual([contact, null]);
    } finally {
      await close();
    }
  });

  it("propose_interview_slot accepts offset-bearing ISO 8601 and echoes the same instants in Z form", async () => {
    const { client, close } = await connectedClient();
    try {
      // 14:00+09:00 = 05:00Z, 15:00+09:00 = 06:00Z — the denoted instants
      // (the anchor's UTC day, read as a JST wall time).
      const day = slotDay1.toISOString().slice(0, 10);
      const proposed = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: `${day}T14:00:00+09:00`,
        endsAt: `${day}T15:00:00+09:00`,
      });
      expect(proposed.isError).toBeUndefined();
      const output = slotOutput.parse(proposed.structuredContent);
      expect(output.slot.startsAt).toBe(slotDay1.toISOString());
      expect(output.slot.endsAt).toBe(hourAfter(slotDay1).toISOString());
    } finally {
      await close();
    }
  });

  it("propose_interview_slot refuses a start at or before now — refused/interview_slot_in_past, no structuredContent, nothing written", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toBeUndefined();
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "interview_slot_in_past" },
      });
      expect(await t.db.select().from(interviewSlots)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("confirm_interview_slot confirms a proposed slot; a second confirm names the existing confirmed slot; a cancelled slot refuses; a mismatched (candidacy, slot) pair is the stable not-found", async () => {
    const slotA = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: slotDay1,
    });
    const slotB = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: slotDay2,
    });
    const second = await seedSecondCandidacy();
    const foreignSlot = await proposeInterviewSlot(t.db, viewer, {
      candidacyId: second.candidacyId,
      startsAt: slotDay3,
    });

    const { client, close } = await connectedClient();
    try {
      const confirmed = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: slotA.id,
      });
      expect(confirmed.isError).toBeUndefined();
      expect(slotOutput.parse(confirmed.structuredContent).slot.status).toBe("confirmed");

      // At most one confirmed per candidacy — the conflict names the holder.
      const conflicted = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: slotB.id,
      });
      expect(conflicted.isError).toBe(true);
      expect(first(conflicted.content).text).toContain(slotA.id);

      // Nothing leaves cancelled.
      const cancelled = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: slotB.id,
      });
      expect(cancelled.isError).toBeUndefined();
      const reconfirm = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: slotB.id,
      });
      expect(reconfirm.isError).toBe(true);
      expect(first(reconfirm.content).text).toBe(
        "invalid interview slot transition: cancelled -> confirmed",
      );

      // A missing candidacy, a missing slot, and ANOTHER candidacy's slot
      // under this candidacyId are ONE identical stable not-found (the
      // slot must belong to the candidacy that the call names).
      const missingCandidacy = await call(client, "confirm_interview_slot", {
        candidacyId: crypto.randomUUID(),
        slotId: slotA.id,
      });
      const missingSlot = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: crypto.randomUUID(),
      });
      const mismatched = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: foreignSlot.id,
      });
      for (const refusal of [missingCandidacy, missingSlot, mismatched]) {
        expect(refusal.isError).toBe(true);
        expect(first(refusal.content).text).toBe(NO_SUCH_SLOT);
      }
      // The foreign slot is untouched.
      expect(
        first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, foreignSlot.id)))
          .status,
      ).toBe("proposed");
    } finally {
      await close();
    }
  });

  it("cancel_interview_slot cancels proposed and not-yet-started confirmed slots; already-cancelled refuses; cancelling the confirmed slot frees a new confirm", async () => {
    // Future starts: a confirmed slot cancels only before its start.
    const slotA = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: futureSlotStart(1),
    });
    const slotB = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: futureSlotStart(2),
    });

    const { client, close } = await connectedClient();
    try {
      await call(client, "confirm_interview_slot", { candidacyId, slotId: slotA.id });

      // Cancel the CONFIRMED slot…
      const cancelledConfirmed = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: slotA.id,
      });
      expectCancellationStamped(cancelledConfirmed);
      const [recordedRow] = await t.db
        .select()
        .from(interviewSlots)
        .where(eq(interviewSlots.id, slotA.id));
      expect(recordedRow?.cancelledByPersonId).toBeNull();

      // …which frees the candidacy to confirm another.
      const reconfirmed = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: slotB.id,
      });
      expect(reconfirmed.isError).toBeUndefined();
      expect(slotOutput.parse(reconfirmed.structuredContent).slot.status).toBe("confirmed");

      // Cancel the (now confirmed) proposed-then-confirmed slot too, then
      // a second cancel refuses verbatim: nothing leaves cancelled.
      const cancelledB = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: slotB.id,
      });
      expect(cancelledB.isError).toBeUndefined();
      const again = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: slotB.id,
      });
      expect(again.isError).toBe(true);
      expect(first(again.content).text).toBe(
        "invalid interview slot transition: cancelled -> cancelled",
      );

      // A proposed slot's withdrawal records no side and no instant.
      const slotC = await proposeInterviewSlot(t.db, viewer, {
        candidacyId,
        startsAt: futureSlotStart(3),
      });
      const withdrawn = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: slotC.id,
      });
      expectWithdrawalUnstamped(withdrawn);
    } finally {
      await close();
    }
  });

  it("cancel_interview_slot refuses a confirmed slot whose start has passed — typed interview_started, one sentence, nothing written", async () => {
    const started = await seedInterviewSlotForTest(t.db, viewer, {
      candidacyId,
      startsAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    });
    const { client, close } = await connectedClient();
    try {
      // The confirm choke reads no clock: the slot confirms as before.
      const confirmed = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: started.id,
      });
      expect(confirmed.isError).toBeUndefined();

      const refused = await call(client, "cancel_interview_slot", {
        candidacyId,
        slotId: started.id,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toEqual({
        error: { code: "refused", reason: "interview_started" },
      });
      expect(first(refused.content).text).toBe(
        "The interview has started. It can no longer be changed or cancelled.",
      );
      expect(
        first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, started.id)))
          .status,
      ).toBe("confirmed");
    } finally {
      await close();
    }
  });

  it("includes the candidate response and refuses confirmation while a slot is declined", async () => {
    const slot = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: slotDay1,
    });
    await respondToInterviewSlot(t.db, {
      personId: candidateId,
      slotId: slot.id,
      response: "declined",
    });

    const { client, close } = await connectedClient();
    try {
      // The read model surfaces the response on every slot snapshot.
      const detail = await call(client, "get_pipeline_candidacy", { candidacyId });
      expect(detail.isError).toBeUndefined();
      const slots = detailOutput.parse(detail.structuredContent).candidacy.slots;
      expect(slots).toHaveLength(1);
      expect(first(slots).candidateResponse).toBe("declined");
      expect(first(slots).respondedAt).not.toBeNull();

      // The minimal mutuality gate: an explicit decline refuses, zero writes.
      const refused = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: slot.id,
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(
        "The candidate declined this slot. Propose another slot or wait for the candidate to change their response.",
      );
      expect(
        first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id)))
          .status,
      ).toBe("proposed");

      // Latest wins: an accepted response unblocks the confirm.
      await respondToInterviewSlot(t.db, {
        personId: candidateId,
        slotId: slot.id,
        response: "accepted",
      });
      const confirmed = await call(client, "confirm_interview_slot", {
        candidacyId,
        slotId: slot.id,
      });
      expectConfirmUnblocked(confirmed);
    } finally {
      await close();
    }
  });
});

describe("transition_requisition", () => {
  it("open → on_hold lands and the selection record's entrance refuses not_accepting; reopening restores; an invalid edge and an invisible job refuse", async () => {
    // A second candidate on a MUTUAL pair with a conversation — the one
    // entrance of a selection record (the employer's first slot proposal,
    // `docs/product-canon.md` §8) — to observe the seat through it.
    const { personId: applicantId } = await createCandidateProfile(t.db, {
      resume: candidateResume("Shiro Applicant"),
    });
    const applicantToken = first(
      await t.db.select().from(persons).where(eq(persons.id, applicantId)),
    ).subjectToken;
    const employer = first(
      await t.db
        .insert(persons)
        .values({ name: "Hana Recruiter", resume: candidateResume("Hana Recruiter") })
        .returning(),
    );
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: viewer.organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: applicantId, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    await seedEngineExposure(t.db, viewer, { personToken: applicantToken, jobId });
    await recordInterest(t.db, viewer, {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: applicantToken,
      jobId,
      occurredAt: new Date(Date.now() - 120_000),
    });
    await recordInterest(t.db, viewer, {
      actorToken: applicantToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: applicantToken,
      jobId,
      occurredAt: new Date(Date.now() - 60_000),
    });
    const foreign = await seedForeignPipeline();
    const proposal = {
      personId: applicantId,
      jobId,
      // Relative slot instants: fixed future dates expire.
      startsAt: futureSlotStart(30).toISOString(),
    };

    const { client, close } = await connectedClient();
    try {
      const held = await call(client, "transition_requisition", { jobId, to: "on_hold" });
      expect(held.isError).toBeUndefined();
      expect(requisitionOutput.parse(held.structuredContent).requisition).toEqual({
        jobId,
        state: "on_hold",
      });
      expect(
        first(await t.db.select().from(requisitions).where(eq(requisitions.jobId, jobId))).state,
      ).toBe("on_hold");

      // The seat effect is the seam's existing behavior — observed, not re-implemented.
      const refusedOpen = await call(client, "propose_conversation_interview_slot", proposal);
      expect(refusedOpen.isError).toBe(true);
      expect(first(refusedOpen.content).text).toBe("this job is not open for selection");
      expect(
        await t.db.select().from(candidacies).where(eq(candidacies.personId, applicantId)),
      ).toHaveLength(0);

      const reopened = await call(client, "transition_requisition", { jobId, to: "open" });
      expect(reopened.isError).toBeUndefined();
      const opened = await call(client, "propose_conversation_interview_slot", proposal);
      expect(opened.isError).toBeUndefined();
      expect(
        await t.db.select().from(candidacies).where(eq(candidacies.personId, applicantId)),
      ).toHaveLength(1);

      // Invalid edge, verbatim from/to.
      const filledResult = await call(client, "transition_requisition", { jobId, to: "filled" });
      expect(filledResult.isError).toBeUndefined();
      const invalid = await call(client, "transition_requisition", { jobId, to: "on_hold" });
      expect(invalid.isError).toBe(true);
      expect(first(invalid.content).text).toBe("invalid requisition transition: filled -> on_hold");

      // Invisible jobs refuse pre-gate with the read path's message.
      const nonexistent = await call(client, "transition_requisition", {
        jobId: crypto.randomUUID(),
        to: "on_hold",
      });
      const crossOrg = await call(client, "transition_requisition", {
        jobId: foreign.jobId,
        to: "on_hold",
      });
      expect(first(nonexistent.content).text).toBe(NO_SUCH_JOB);
      expect(first(crossOrg.content).text).toBe(NO_SUCH_JOB);
    } finally {
      await close();
    }
  });
});

describe("confirm/cancel with candidacyId omitted — the slot resolves through its own record", () => {
  /**
   * The room's seed: a SECOND published job (the beforeEach candidate
   * already applied to `jobId`) with a scout thread, a MUTUAL pair, and one
   * employer-proposed slot — the proposal opened this pair's record.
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
        .values({ name: "Hana Recruiter", resume: candidateResume("Hana Recruiter") })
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
    await seedEngineExposure(t.db, viewer, {
      personToken: candidateToken,
      jobId: conversationJobId,
    });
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
      // Relative slot instants: fixed future dates expire.
      startsAt: futureSlotStart(30),
    });
    return { conversationJobId, conversationSlotId };
  }

  async function conversationSlotRow(id: string) {
    return first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, id)));
  }

  it("confirms and cancels through the record under the SAME per-job scope", async () => {
    const { conversationSlotId } = await seedConversationSlot();
    const { client, close } = await connectedClient();
    try {
      const confirmed = await call(client, "confirm_interview_slot", {
        slotId: conversationSlotId,
      });
      expect(confirmed.isError).toBeUndefined();
      const out = z
        .object(confirmInterviewSlotTool.outputSchema)
        .parse(confirmed.structuredContent);
      expect(out.slot.candidacyId).not.toBeNull();
      expect(out.slot.status).toBe("confirmed");

      const cancelled = await call(client, "cancel_interview_slot", { slotId: conversationSlotId });
      expect(cancelled.isError).toBeUndefined();
      expect((await conversationSlotRow(conversationSlotId)).status).toBe("cancelled");
    } finally {
      await close();
    }
  });

  it("an unpublished job refuses job_not_published on the RECORD-derived per-job scope", async () => {
    const { conversationJobId, conversationSlotId } = await seedConversationSlot();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, conversationJobId));
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "confirm_interview_slot", { slotId: conversationSlotId });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeOf(refused)).toMatchObject({
        error: {
          code: "refused",
          reason: "job_not_published",
        },
      });
      expect((await conversationSlotRow(conversationSlotId)).status).toBe("proposed");
    } finally {
      await close();
    }
  });

  it("a pipeline-proposed slot with candidacyId omitted resolves through its record too; a garbage id is not-found", async () => {
    await seedConversationSlot();
    const { id: candidacySlotId } = await proposeInterviewSlot(t.db, viewer, {
      candidacyId,
      startsAt: futureSlotStart(21),
    });
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "confirm_interview_slot", { slotId: crypto.randomUUID() });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(NO_SUCH_SLOT);
      expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "not_found" } });

      const confirmed = await call(client, "confirm_interview_slot", { slotId: candidacySlotId });
      expect(confirmed.isError).toBeUndefined();
      expect(
        z.object(confirmInterviewSlotTool.outputSchema).parse(confirmed.structuredContent).slot
          .candidacyId,
      ).toBe(candidacyId);
    } finally {
      await close();
    }
  });

  it("the declined gate surfaces: confirm refuses, cancel stays the exit", async () => {
    const { conversationSlotId } = await seedConversationSlot();

    // The candidate declined — the lane-agnostic mutuality gate refuses.
    await respondToInterviewSlot(t.db, {
      personId: candidateId,
      slotId: conversationSlotId,
      response: "declined",
    });
    const { client, close } = await connectedClient();
    try {
      const declined = await call(client, "confirm_interview_slot", { slotId: conversationSlotId });
      expect(declined.isError).toBe(true);
      expect(toolErrorEnvelopeOf(declined)).toEqual({
        error: { code: "refused", reason: "interview_slot_declined" },
      });
      const cancelled = await call(client, "cancel_interview_slot", { slotId: conversationSlotId });
      expect(cancelled.isError).toBeUndefined();
      expect((await conversationSlotRow(conversationSlotId)).status).toBe("cancelled");
    } finally {
      await close();
    }
  });
});

describe("the slot-proposal overlap and the per-slot word", () => {
  const HOUR = 3_600_000;
  // Instants two days out: past the candidate's default one-day boundary.
  const base = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR);
  const at = (hours: number) => new Date(base.getTime() + hours * HOUR);

  it("get_pipeline_candidacy carries slotProposal with exactly three keys — the overlap with the interviewer, never the candidate's other interval; propose_interview_slot answers the fit", async () => {
    const interviewer = first(
      await t.db
        .insert(persons)
        .values({ name: "Kotani", resume: candidateResume("Kotani") })
        .returning(),
    );
    const owner = first(
      await t.db
        .insert(persons)
        .values({ name: "Assigned", resume: candidateResume("Assigned") })
        .returning(),
    );
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: interviewer.id, role: "member" },
      { organizationId, personId: owner.id, role: "member" },
    ]);
    await saveJobPeople(t.db, viewer, {
      jobId,
      actorPersonId: null,
      people: { owners: [owner.id], interviewers: [interviewer.id] },
    });
    await addAvailabilitySlot(t.db, {
      personId: candidateId,
      startsAt: at(0),
      endsAt: at(4),
      source: "manual",
    });
    // The candidate's evening: nobody on the company side shares it.
    const evening = await addAvailabilitySlot(t.db, {
      personId: candidateId,
      startsAt: at(10),
      endsAt: at(12),
      source: "manual",
    });
    await addAvailabilitySlot(t.db, {
      personId: interviewer.id,
      startsAt: at(2),
      endsAt: at(6),
      source: "manual",
    });
    const other = await seedSecondCandidacy();
    const booked = await proposeInterviewSlot(t.db, viewer, {
      candidacyId: other.candidacyId,
      startsAt: at(2),
      endsAt: at(3),
    });
    await confirmInterviewSlot(t.db, viewer, { slotId: booked.id });
    const { client, close } = await connectedClient();
    try {
      const read = await call(client, "get_pipeline_candidacy", { candidacyId });
      expect(read.isError).toBeUndefined();
      const output = detailOutput.parse(read.structuredContent);
      expect(Object.keys(output.candidacy.slotProposal ?? {}).sort()).toEqual([
        "basis",
        "basisNames",
        "overlap",
      ]);
      expect(output.candidacy.slotProposal).toEqual({
        basis: "interviewer",
        basisNames: ["Kotani"],
        overlap: [{ startsAt: at(3).toISOString(), endsAt: at(4).toISOString() }],
      });
      const wire = JSON.stringify(read.structuredContent);
      expect(wire).not.toContain(evening.startsAt.toISOString());
      expect(wire).not.toContain(evening.id);

      const inside = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: at(2).toISOString(),
        endsAt: at(3).toISOString(),
      });
      expect(proposeOutput.parse(inside.structuredContent).candidateAvailabilityFit).toBe("within");
      const outside = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: at(6).toISOString(),
        endsAt: at(7).toISOString(),
      });
      expect(proposeOutput.parse(outside.structuredContent).candidateAvailabilityFit).toBe(
        "outside",
      );
      await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId));
      const unpublished = await call(client, "get_pipeline_candidacy", { candidacyId });
      expect(detailOutput.parse(unpublished.structuredContent).candidacy.slotProposal).toEqual({
        basis: null,
        basisNames: [],
        overlap: [],
      });
      await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
      await t.db
        .update(candidacies)
        .set({ state: "declined" })
        .where(eq(candidacies.id, candidacyId));
      const ended = await call(client, "get_pipeline_candidacy", { candidacyId });
      expect(detailOutput.parse(ended.structuredContent).candidacy.slotProposal).toEqual({
        basis: null,
        basisNames: [],
        overlap: [],
      });
    } finally {
      await close();
    }
  });

  it("with no interviewer and a credential that is no person, slotProposal is basis null and empty; the fit is unknown while the candidate has nothing registered", async () => {
    const { client, close } = await connectedClient();
    try {
      const read = await call(client, "get_pipeline_candidacy", { candidacyId });
      expect(detailOutput.parse(read.structuredContent).candidacy.slotProposal).toEqual({
        basis: null,
        basisNames: [],
        overlap: [],
      });
      const proposed = await call(client, "propose_interview_slot", {
        candidacyId,
        startsAt: at(2).toISOString(),
      });
      expect(proposeOutput.parse(proposed.structuredContent).candidateAvailabilityFit).toBe(
        "unknown",
      );
    } finally {
      await close();
    }
  });
});
