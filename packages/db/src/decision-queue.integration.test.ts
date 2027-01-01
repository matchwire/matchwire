import { randomUUID } from "node:crypto";
import { staffRecordViewer } from "./person-record-visibility";
import {
  anonymousHandleOf,
  type CandidateProfile,
  cancelledInterviewOf,
  EMPLOYER_DECISION_KINDS,
  type EmployerDecidedRecord,
  type EmployerDecision,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantConsent, withdrawConsent } from "./consent";
import { transitionCandidacy } from "./candidacies";
import {
  countOpenDecisionsFor,
  countOpenDecisionsForJob,
  getEmployerDecisionDetail,
  listEmployerDecidedRecordsPage,
  listEmployerDecisionsForJob,
  listEmployerDecisionsPage,
  listEmployerDecisionsTop,
  listEmployerMatchedDecisions,
  openDecisionAggregatesByJob,
  openDecisionExistsForPerson,
} from "./decision-queue";
import {
  cancelEvaluationRequest,
  getEvaluationRequest,
  requestEvaluation,
  saveEvaluationRequestItem,
} from "./evaluation-requests";
import {
  confirmInterviewSlot,
  InterviewSlotActorNotFoundError,
  proposeInterviewSlot,
  recordInterviewVerdict,
  cancelInterviewSlot,
  reproposeInterviewSlots,
  respondToInterviewSlot,
} from "./interview-slots";
import { answerProposal, proposeJobs } from "./interests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage } from "./messaging";
import {
  agreements,
  candidacyTransitions,
  candidacies,
  evaluationRequests,
  impressions,
  interviewSlots,
  jobEvaluationForms,
  jobs,
  matchCards,
  messages,
  organizations,
  orgMemberships,
  type Person,
  persons,
  requisitions,
} from "./schema";
import { withTransaction } from "./transaction";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  futureSlotStart,
  seedInterviewSlotForTest,
  surfaceForTest,
} from "./testing/harness";
import { staffInboxViewer } from "./employer-inbox";
import { saveThreadWorkstate } from "./thread-workstates";

/**
 * Integration tests for the employer decision-queue read model: the supplied arms UNION-merged newest first
 * with addressee routing, the badge count, and the organization's decision log page. Real
 * database per ADR-0056; most fixtures are written through the existing choke points (the read model must agree
 * with what the writers actually produce), and some rows are inserted directly; arrival times pin via direct
 * UPDATE only on mutable working-state tables (capture rows pin at INSERT because the capture tables are
 * append-only).
 */

/**
 * The ADR-0149 write viewer these fixtures pass. Every job under test here is
 * ordinary (`assignee_only` false), so the axis is inert and an unbound
 * subject writes exactly as a bound one does — stating none says the case is
 * not about visibility, and leaves the gate's own pins to name a real
 * subject. A fixture job that ever becomes confidential refuses here, which
 * is the gate working.
 */
const fixtureWriter = () => staffInboxViewer(null);

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move",
  openToWork: true,
};

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
/** Full-staff owner #1. */
let hoshino: Person;
/** Full-staff owner #2. */
let sato: Person;
/** Full-staff member #1, an owner of no job unless a test says so. */
let memberA: Person;
/** Full-staff member #2, an owner of no job unless a test says so. */
let memberB: Person;
/** A limited evaluator seat with role `evaluator`. */
let eve: Person;
/** Candidate persons (no org membership). */
let taro: Person;
let hanako: Person;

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
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  hoshino = await seedMember("Hajime Hoshino", "member");
  // Sato can speak as an administrator without receiving the owner's notifications.
  sato = await seedMember("Minoru Sato", "admin");
  memberA = await seedMember("Aki Arai", "member");
  memberB = await seedMember("Ben Brown", "member");
  eve = await seedMember("Yoriko Reviewer", "evaluator");
  taro = await seedPerson("Taro Candidate");
  hanako = await seedPerson("Hana Candidate");
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole): Promise<Person> {
  const person = await seedPerson(name);
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: person.id, role });
  return person;
}

async function seedJob(
  overrides: { organizationId?: string; title?: string; owners?: string[] } = {},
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
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  if (overrides.owners !== undefined) {
    await saveJobPeople(
      t.db,
      { organizationId: owner },
      {
        jobId,
        actorPersonId: null,
        people: { owners: overrides.owners, interviewers: [] },
      },
    );
  }
  return jobId;
}

const at = (day: number, minute = 0) => new Date(Date.UTC(2026, 5, day, 9, minute));

/** Relative slot instants because the freshness predicate reads real `now()`. */
const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

/** An `advance` decision: an applied (or transitioned) candidacy, arrival pinned. */
async function seedAdvanceDecision(input: {
  personId: string;
  jobId: string;
  waitingSince: Date;
  to?: "interviewing";
}): Promise<string> {
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId: input.personId,
    jobId: input.jobId,
  });
  if (input.to === "interviewing") {
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: input.waitingSince,
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  }
  await t.db
    .update(candidacies)
    .set({ stateChangedAt: input.waitingSince })
    .where(eq(candidacies.id, candidacy.id));
  return candidacy.id;
}

/** A `schedule` decision: accepted unconfirmed FUTURE slot on a screening_passed candidacy, arrival pinned. */
async function seedScheduleDecision(input: {
  personId: string;
  jobId: string;
  waitingSince: Date;
  /** Slot start relative to real now; defaults to 14 days in the future. */
  startsAt?: Date;
}): Promise<{ candidacyId: string; slotId: string }> {
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId: input.personId,
    jobId: input.jobId,
  });
  // screening_passed: active, but OUTSIDE the advance arm's {applied,
  // interviewing}, so the fixture isolates the schedule arm.
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "screening_passed",
    actorToken: hoshino.subjectToken,
  });
  const slot = await seedInterviewSlotForTest(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: input.startsAt ?? daysFromNow(14),
  });
  await respondToInterviewSlot(t.db, {
    personId: input.personId,
    slotId: slot.id,
    response: "accepted",
  });
  await t.db
    .update(interviewSlots)
    .set({ respondedAt: input.waitingSince })
    .where(eq(interviewSlots.id, slot.id));
  return { candidacyId: candidacy.id, slotId: slot.id };
}

/** A `reply` decision: an open thread whose latest message is candidate-side, arrival pinned. */
async function seedReplyDecision(input: {
  personId: string;
  jobId: string;
  waitingSince: Date;
  employerId?: string;
  body?: string;
  organization?: string;
}): Promise<string> {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: input.organization ?? organizationId,
    subject: { kind: "job", ref: input.jobId },
    participants: [
      { personId: input.personId, role: "candidate" },
      { personId: input.employerId ?? hoshino.id, role: "employer" },
    ],
  });
  const message = await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: input.personId,
      body: input.body ?? "Thank you for the proposal. Can I clarify one point?",
    },
    "candidate",
  );
  await t.db
    .update(messages)
    .set({ createdAt: input.waitingSince })
    .where(eq(messages.id, message.message.id));
  return thread.id;
}

/** An `evaluate` decision: an open evaluation request to `evaluatorId`, arrival pinned. */
async function seedEvaluateDecision(input: {
  evaluatorId: string;
  jobId: string;
  waitingSince: Date;
  personIds?: string[];
  /** The requesting staff member — the viewer axis too (ADR-0149: requesting IS the disclosure, so the requester must see the job). */
  requesterId?: string;
}): Promise<string> {
  const requesterId = input.requesterId ?? sato.id;
  const personIds = input.personIds ?? [taro.id];
  // The candidates surfaced to the organization on the request's job.
  for (const personId of personIds) {
    await surfaceForTest(t.db, { organizationId, personId, jobId: input.jobId });
  }
  const { request } = await requestEvaluation(
    t.db,
    context(),
    { personId: requesterId },
    {
      jobId: input.jobId,
      requesterPersonId: requesterId,
      evaluatorPersonId: input.evaluatorId,
      personIds,
    },
  );
  await t.db
    .update(evaluationRequests)
    .set({ createdAt: input.waitingSince })
    .where(eq(evaluationRequests.id, request.id));
  return request.id;
}

/** One open decision of each kind the detail read serves, on one job; the request names `eve`. */
async function seedFourKinds(
  jobId: string,
): Promise<{ kind: "evaluate" | "advance" | "schedule" | "reply"; ref: string }[]> {
  const jiro = await seedPerson("Jiro Candidate");
  return [
    {
      kind: "evaluate",
      ref: await seedEvaluateDecision({ evaluatorId: eve.id, jobId, waitingSince: at(1) }),
    },
    {
      kind: "advance",
      ref: await seedAdvanceDecision({ personId: hanako.id, jobId, waitingSince: at(2) }),
    },
    {
      kind: "schedule",
      ref: (await seedScheduleDecision({ personId: jiro.id, jobId, waitingSince: at(3) }))
        .candidacyId,
    },
    {
      kind: "reply",
      ref: await seedReplyDecision({ personId: taro.id, jobId, waitingSince: at(4) }),
    },
  ];
}

const refs = (entries: EmployerDecision[]) =>
  entries.map((entry) => ({ kind: entry.kind, ref: entry.ref }));

const page = (personId: string, input: { limit?: number } = {}) =>
  listEmployerDecisionsPage(t.db, context(), { personId, ...input });

describe("supply rules", () => {
  it("evaluate: an open request appears to its evaluator only; grading every item (or cancel) clears it", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const requestId = await seedEvaluateDecision({
      evaluatorId: eve.id,
      jobId,
      waitingSince: at(1),
      personIds: [taro.id, hanako.id],
    });

    const { entries } = await page(eve.id);
    expect(refs(entries)).toEqual([{ kind: "evaluate", ref: requestId }]);
    const [entry] = entries;
    if (entry?.kind !== "evaluate") throw new Error("fixture broke");
    expect(entry.itemCount).toBe(2);
    expect(entry.evaluatedCount).toBe(0);
    expect(entry.addressees).toEqual([{ personId: eve.id, name: "Yoriko Reviewer" }]);
    // No single candidate on evaluate: the whole person facet is null.
    expect(entry.subject.personId).toBeNull();
    // Not the requester's, not the owners' — the evaluator's alone.
    expect((await page(sato.id)).entries).toEqual([]);
    expect((await page(hoshino.id)).entries).toEqual([]);

    // The evaluator saving every item removes the request from the queue;
    // the item's own evaluated_at, not the organization quick grade,
    // determines completion.
    for (const personId of [taro.id, hanako.id]) {
      await saveEvaluationRequestItem(t.db, context(), {
        requestId,
        personId,
        actorPersonId: eve.id,
        grade: "A",
        aspectAnswers: [],
        note: "",
      });
    }
    expect((await page(eve.id)).entries).toEqual([]);
    expect(await countOpenDecisionsFor(t.db, context(), eve.id)).toBe(0);

    // A canceled request never resurfaces either.
    const canceled = await seedEvaluateDecision({
      evaluatorId: eve.id,
      jobId,
      waitingSince: at(2),
      personIds: [await seedPerson("Saburo Unevaluated").then((p) => p.id)],
    });
    expect(refs((await page(eve.id)).entries)).toEqual([{ kind: "evaluate", ref: canceled }]);
    await cancelEvaluationRequest(t.db, context(), {
      requestId: canceled,
      actorPersonId: sato.id,
    });
    expect((await page(eve.id)).entries).toEqual([]);
  });

  it("schedule: accepted+unconfirmed appears to the owners; confirm clears it; unresponded/declined never appear", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    const seeded = await seedScheduleDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
    });

    for (const viewer of [hoshino, sato]) {
      const { entries } = await page(viewer.id);
      expect(refs(entries)).toEqual([{ kind: "schedule", ref: seeded.candidacyId }]);
    }
    const [entry] = (await page(hoshino.id)).entries;
    if (entry?.kind !== "schedule") throw new Error("fixture broke");
    expect(entry.slots.map((slot) => slot.slotId)).toEqual([seeded.slotId]);
    expect(entry.addressees.map((a) => a.personId).sort()).toEqual([hoshino.id, sato.id].sort());
    expect(entry.subject.personId).toBe(taro.id);

    // An unresponded slot elsewhere is NOT a schedule decision…
    const unresponded = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: unresponded.candidacy.id,
      startsAt: daysFromNow(15),
    });
    // …and hanako's applied candidacy rides the ADVANCE arm instead.
    expect(refs((await page(hoshino.id)).entries).filter((e) => e.kind === "schedule")).toEqual([
      { kind: "schedule", ref: seeded.candidacyId },
    ]);

    // The web confirm clears the schedule decision for every owner.
    await confirmInterviewSlot(t.db, context(), {
      slotId: seeded.slotId,
      actorPersonId: hoshino.id,
    });
    for (const viewer of [hoshino, sato]) {
      expect(refs((await page(viewer.id)).entries).filter((e) => e.kind === "schedule")).toEqual(
        [],
      );
    }
  });

  it("schedule re-supplies once the previous interview's result is recorded; an undecided done slot leaves only the advance arm", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    // A completed interview whose result is unrecorded…
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    const done = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: done.id });
    // …plus a candidate-accepted future proposal for the SECOND interview.
    const next = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(10),
    });
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: next.id,
      response: "accepted",
    });

    // While the result is unrecorded, ONLY the advance (record-the-result)
    // decision supplies — "confirm the next" never stacks alongside it.
    expect(refs((await page(hoshino.id)).entries)).toEqual([
      { kind: "advance", ref: candidacy.id },
    ]);

    // Recording advancement consumes that decision and restores scheduling.
    await recordInterviewVerdict(t.db, context(), { slotId: done.id, verdict: "passed" });
    expect(refs((await page(hoshino.id)).entries)).toEqual([
      { kind: "schedule", ref: candidacy.id },
    ]);

    // Confirming the second interview completes the schedule decision again.
    await confirmInterviewSlot(t.db, context(), { slotId: next.id });
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
  });

  it("removes past-only schedule decisions from every read while retaining future slots", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    // Past-only: the accepted slot's start already passed (boundary pin —
    // seconds before now): the decision is stale by construction and the arm
    // entry disappears entirely.
    const pastOnly = await seedScheduleDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
      startsAt: new Date(Date.now() - 5_000),
    });
    // Mixed: the same-shaped candidacy plus a SECOND accepted slot starting
    // just after now (boundary pin) — the entry lives on the future slot.
    const mixed = await seedScheduleDecision({
      personId: hanako.id,
      jobId,
      waitingSince: at(2),
      startsAt: daysFromNow(-1),
    });
    const futureSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: mixed.candidacyId,
      startsAt: new Date(Date.now() + 60_000),
    });
    await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: futureSlot.id,
      response: "accepted",
    });

    // Only the mixed candidacy and its future slot remain on the page.
    const { entries } = await page(hoshino.id);
    const scheduleEntries = entries.filter((entry) => entry.kind === "schedule");
    expect(refs(scheduleEntries)).toEqual([{ kind: "schedule", ref: mixed.candidacyId }]);
    const [entry] = scheduleEntries;
    if (entry?.kind !== "schedule") throw new Error("fixture broke");
    expect(entry.slots.map((slot) => slot.slotId)).toEqual([futureSlot.id]);

    // Page + badge count share the predicate — the numbers cannot disagree.
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(1);

    // The detail read returns null for the past-only ref while the mixed resolves
    // with the future slot only.
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "schedule",
        ref: pastOnly.candidacyId,
      }),
    ).toBeNull();
    const detail = await getEmployerDecisionDetail(t.db, context(), {
      viewerPersonId: hoshino.id,
      kind: "schedule",
      ref: mixed.candidacyId,
    });
    if (detail?.kind !== "schedule") throw new Error("detail fixture broke");
    expect(detail.slots.map((slot) => slot.slotId)).toEqual([futureSlot.id]);

    // Per-job list + job aggregates: one schedule decision, not two.
    const forJob = await listEmployerDecisionsForJob(t.db, context(), { jobId });
    expect(refs(forJob.entries).filter((e) => e.kind === "schedule")).toEqual([
      { kind: "schedule", ref: mixed.candidacyId },
    ]);
    const aggregates = await withTransaction(t.db, (tx) =>
      openDecisionAggregatesByJob(tx, context(), new Date()),
    );
    expect(aggregates.get(jobId)?.count).toBe(1);
  });

  it("the queue renders the consent fold: full grant → the name, withdrawal → the handle again (ADR-0200)", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    const threadId = await seedReplyDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
      employerId: sato.id,
      body: "Please consider it.",
    });
    expect(threadId).toBeTruthy();

    await grantConsent(t.db, {
      personId: taro.id,
      actorPersonId: taro.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const [opened] = (await page(hoshino.id)).entries;
    if (opened?.kind !== "reply") throw new Error("fixture broke");
    expect(opened.subject.candidateName).toBe("Taro Candidate");

    // Withdrawal wins the fold — the queue returns to the anonymous
    // projection with no per-surface exception.
    await withdrawConsent(t.db, {
      personId: taro.id,
      actorPersonId: taro.id,
      granteeOrganizationId: organizationId,
    });
    const [withdrawn] = (await page(hoshino.id)).entries;
    if (withdrawn?.kind !== "reply") throw new Error("fixture broke");
    expect(withdrawn.subject.candidateName).toBe(anonymousHandleOf(taro.id));
  });

  it("reply: an unhandled thread with a candidate-side latest message appears; an employer answer, a workstate change, or an assignment reroutes/clears it", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    // Sato is the employer-side participant — the later reply must come from a participant (the postMessage
    // seam's own wall).
    const threadId = await seedReplyDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
      employerId: sato.id,
      body: "€".repeat(120),
    });

    // An unassigned thread routes to the job owners.
    for (const viewer of [hoshino, sato]) {
      expect(refs((await page(viewer.id)).entries)).toEqual([{ kind: "reply", ref: threadId }]);
    }
    const [entry] = (await page(hoshino.id)).entries;
    if (entry?.kind !== "reply") throw new Error("fixture broke");
    // Read-time truncation: 80 code points + an ellipsis, never persisted (ADR-0069).
    expect(entry.preview).toBe(`${"€".repeat(80)}…`);
    // No grant on this pair → the queue row names the handle (ADR-0200).
    expect(entry.subject.candidateName).toBe(anonymousHandleOf(taro.id));
    expect(entry.subject.personId).toBe(taro.id);

    // Assigning reroutes to the single assignee.
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: sato.id },
      },
      fixtureWriter(),
    );
    expect((await page(hoshino.id)).entries).toEqual([]);
    const satosPage = await page(sato.id);
    expect(refs(satosPage.entries)).toEqual([{ kind: "reply", ref: threadId }]);
    const [assigned] = satosPage.entries;
    if (assigned?.kind !== "reply") throw new Error("fixture broke");
    expect(assigned.addressees).toEqual([{ personId: sato.id, name: "Minoru Sato" }]);

    // The employer's answer moves the latest message to the employer side —
    // the ball left the court, the decision clears.
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: sato.id,
        body: "Understood. I will send dates.",
      },
      "employer",
    );
    expect((await page(sato.id)).entries).toEqual([]);

    // A candidate follow-up RE-ARRIVES the decision (a new message is a new
    // arrival — the computed waiting key)…
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: taro.id,
        body: "Thank you. I will wait.",
      },
      "candidate",
    );
    expect(refs((await page(sato.id)).entries)).toEqual([{ kind: "reply", ref: threadId }]);
    // …and marking the thread handled (workstate ≠ open) clears it without
    // a message.
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { status: "in_progress" } },
      fixtureWriter(),
    );
    expect((await page(sato.id)).entries).toEqual([]);

    // A scout thread with NO candidate message yet is not a reply decision.
    const conversation = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: taro.id, role: "candidate" },
        { personId: hoshino.id, role: "employer" },
      ],
    });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: conversation.id,
        senderPersonId: hoshino.id,
        body: "I saw your profile and wanted to get in touch.",
      },
      "employer",
    );
    expect(refs((await page(hoshino.id)).entries)).not.toContainEqual({
      kind: "reply",
      ref: conversation.id,
    });
  });

  it("routes applied and interviewing candidacies to owners but excludes other states", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const applied = await seedAdvanceDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
    });

    let entries = (await page(hoshino.id)).entries;
    expect(refs(entries)).toEqual([{ kind: "advance", ref: applied }]);
    const [entry] = entries;
    if (entry?.kind !== "advance") throw new Error("fixture broke");
    expect(entry.state).toBe("applied");
    // The advance arm carries the candidacy's person id — the candidate
    // room's door key.
    expect(entry.subject.personId).toBe(taro.id);

    // Screening has passed, so the decision is complete and scheduling owns the next wait.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    expect((await page(hoshino.id)).entries).toEqual([]);

    // The interviewer must have completed the interview before recording a result.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    expect((await page(hoshino.id)).entries).toEqual([]);

    // A completed (past confirmed), employer-unverdicted slot re-arms it.
    const doneSlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: applied,
      startsAt: at(2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: doneSlot.id });
    entries = (await page(hoshino.id)).entries;
    expect(refs(entries)).toEqual([{ kind: "advance", ref: applied }]);
    const [interviewing] = entries;
    if (interviewing?.kind !== "advance") throw new Error("fixture broke");
    expect(interviewing.doneSlot?.slotId).toBe(doneSlot.id);
    expect(interviewing.subject.personId).toBe(taro.id);

    // A terminal state leaves the queue entirely.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: applied,
      to: "declined",
      actorToken: hoshino.subjectToken,
    });
    expect((await page(hoshino.id)).entries).toEqual([]);
  });

  it("an agreed-terms seat's completed, unverdicted interview supplies NO advance decision to anyone — the queue routes by the job's owners and the stance home is the chat (D-069)", async () => {
    // An owner of SOME job, so the viewer is routable in principle.
    await seedJob({ owners: [hoshino.id] });
    const record = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: taro.id,
          // Proposal-born (no chat required by the origin check) — the seat
          // reads the same either way.
          origin: "proposal",
          recordedByPersonId: hoshino.id,
          recordedAt: at(1),
          answer: "proceed",
          answeredAt: at(1, 30),
        })
        .returning(),
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId: record.id })
        .returning(),
    );
    const candidacy = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: seat.id,
          personId: taro.id,
          state: "applied",
          appliedAt: at(2),
          stateChangedAt: at(2),
        })
        .returning(),
    );
    await t.db.insert(interviewSlots).values({
      organizationId,
      candidacyId: candidacy.id,
      startsAt: at(3),
      endsAt: at(3, 60),
      status: "confirmed",
      candidateResponse: "accepted",
      confirmedAt: at(2, 30),
    });
    expect((await page(hoshino.id)).entries).toEqual([]);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(0);
  });
});

describe("shows a missing schedule card after cancellation while no active slot remains (D-139)", () => {
  /** A screening_passed candidacy with ONE confirmed future interview, owned by hoshino. */
  async function seedConfirmedInterview(personId = taro.id) {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(7),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id, actorPersonId: sato.id });
    return { jobId, candidacy, slot };
  }

  async function candidateCancels(slotId: string, note: string | null) {
    const cancelledAt = new Date();
    await t.db
      .update(interviewSlots)
      .set({
        status: "cancelled",
        cancelledAt,
        cancelledBy: "candidate",
        cancelledByPersonId: null,
        candidateAvailabilityNote: note,
      })
      .where(eq(interviewSlots.id, slotId));
    return cancelledAt;
  }

  const scheduleEntry = (entries: EmployerDecision[], ref: string) => {
    const entry = entries.find((e) => e.kind === "schedule" && e.ref === ref);
    return entry?.kind === "schedule" ? entry : null;
  };

  /** The person-scoped `decision_pending` supply the work states and pools read. */
  async function pendingFor(personId: string): Promise<boolean> {
    const result = await t.db.execute(
      sql`SELECT ${openDecisionExistsForPerson(organizationId, { personId: hoshino.id }, sql`${personId}::uuid`)} AS pending`,
    );
    return (result.rows[0] as { pending: boolean }).pending;
  }

  /** The TS rule over the candidacy's own slots — the SQL leg's twin (AC7). */
  async function ruleSays(candidacyId: string): Promise<boolean> {
    const slots = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.candidacyId, candidacyId));
    const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId));
    const ended = (TERMINAL_CANDIDACY_STATES as readonly string[]).includes(row?.state ?? "");
    return cancelledInterviewOf(slots, ended) !== null;
  }

  it("AC1: employer cancellation shows one consistent card across assignee lists, top results, counts, room and detail only", async () => {
    const { jobId, candidacy, slot } = await seedConfirmedInterview();
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);

    const cancelled = await cancelInterviewSlot(t.db, context(), {
      slotId: slot.id,
      actorPersonId: sato.id,
    });

    const expected = {
      startsAt: slot.startsAt,
      cancelledAt: cancelled.cancelledAt,
      cancelledBy: "employer",
      actorName: "Minoru Sato",
      candidateAvailabilityNote: null,
    };
    const listed = scheduleEntry((await page(hoshino.id)).entries, candidacy.id);
    expect(listed).not.toBeNull();
    expect(listed?.slots).toEqual([]);
    expect(listed?.cancelled).toEqual(expected);
    expect(listed?.waitingSince.getTime()).toBe(cancelled.cancelledAt?.getTime());
    expect(listed?.addressees.map((a) => a.personId)).toEqual([hoshino.id]);
    expect(listed?.subject).toEqual({
      candidateName: "Taro Candidate",
      personId: taro.id,
      jobTitle: "Founding Engineer",
    });
    // The same entry from every read.
    const top = await listEmployerDecisionsTop(t.db, context(), { personId: hoshino.id });
    expect(top.schedule.totalCount).toBe(1);
    expect(top.schedule.entries[0]?.cancelled).toEqual(expected);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(1);
    const room = await listEmployerDecisionsForJob(t.db, context(), { jobId });
    expect(scheduleEntry(room.entries, candidacy.id)?.cancelled).toEqual(expected);
    const detail = await getEmployerDecisionDetail(t.db, context(), {
      viewerPersonId: hoshino.id,
      kind: "schedule",
      ref: candidacy.id,
    });
    expect(detail?.kind === "schedule" ? detail.cancelled : null).toEqual(expected);
    // Owner routing: sato cancelled it but is not the job's owner.
    expect(refs((await page(sato.id)).entries)).toEqual([]);
    expect(await countOpenDecisionsFor(t.db, context(), sato.id)).toBe(0);
    expect(await pendingFor(taro.id)).toBe(true);
    expect(await ruleSays(candidacy.id)).toBe(true);
  });

  it("AC1: candidate cancellation shows the same card with candidate wording and no staff name", async () => {
    const { candidacy, slot } = await seedConfirmedInterview();
    const cancelledAt = await candidateCancels(slot.id, "Weekdays between noon and 2 pm");

    const listed = scheduleEntry((await page(hoshino.id)).entries, candidacy.id);
    expect(listed?.cancelled).toEqual({
      startsAt: slot.startsAt,
      cancelledAt,
      cancelledBy: "candidate",
      actorName: null,
      candidateAvailabilityNote: "Weekdays between noon and 2 pm",
    });
    expect(listed?.waitingSince.getTime()).toBe(cancelledAt.getTime());
    expect(await ruleSays(candidacy.id)).toBe(true);
  });

  it("AC2: pending, unavailable and past proposals suppress the card, an available answer restores the usual view and declining removes it", async () => {
    const { candidacy, slot } = await seedConfirmedInterview();
    await candidateCancels(slot.id, null);
    expect(scheduleEntry((await page(hoshino.id)).entries, candidacy.id)).not.toBeNull();

    // Proposing dates closes this step as soon as the proposal exists —
    // unanswered, declined, or already past, a proposed slot is a proposed slot.
    const proposed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(10),
    });
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
    expect(await pendingFor(taro.id)).toBe(false);
    expect(await ruleSays(candidacy.id)).toBe(false);
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: proposed.id,
      response: "declined",
    });
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
    await t.db
      .update(interviewSlots)
      .set({ startsAt: daysFromNow(-1) })
      .where(eq(interviewSlots.id, proposed.id));
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
    expect(await ruleSays(candidacy.id)).toBe(false);

    // The candidate accepts a fresh proposal: the confirm shape, slots filled.
    const next = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(12),
    });
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: next.id,
      response: "accepted",
    });
    const confirmShape = scheduleEntry((await page(hoshino.id)).entries, candidacy.id);
    expect(confirmShape?.slots.map((s) => s.slotId)).toEqual([next.id]);
    expect(confirmShape?.cancelled).toBeNull();

    // Declining ends selection and removes the seat.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "declined",
      actorToken: hoshino.subjectToken,
    });
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
    expect(await pendingFor(taro.id)).toBe(false);
    expect(await ruleSays(candidacy.id)).toBe(false);
  });

  it("AC2: a confirmed slot awaiting a verdict, a completed latest interview or a subsequent decline prevents the card", async () => {
    // A second confirmed interview after a cancelled one: the undecided
    // confirmation suppresses the seat (recording the pair comes first).
    const first = await seedConfirmedInterview();
    await candidateCancels(first.slot.id, null);
    const again = await proposeInterviewSlot(t.db, context(), {
      candidacyId: first.candidacy.id,
      startsAt: daysFromNow(9),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: again.id, actorPersonId: sato.id });
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
    expect(await ruleSays(first.candidacy.id)).toBe(false);

    // The interview happened and was judged: the LAST confirmed slot is a
    // decided one, not a cancellation — the evaluate/advance road, no seat here.
    const done = await seedConfirmedInterview(hanako.id);
    await t.db
      .update(interviewSlots)
      .set({ startsAt: daysFromNow(-2) })
      .where(eq(interviewSlots.id, done.slot.id));
    await recordInterviewVerdict(t.db, context(), { slotId: done.slot.id, verdict: "passed" });
    expect(
      (await page(hoshino.id)).entries.filter((e) => e.kind === "schedule").map((e) => e.ref),
    ).toEqual([]);
    expect(await ruleSays(done.candidacy.id)).toBe(false);

    // Cancelled, then declined: terminal always wins.
    await candidateCancels(again.id, null);
    expect(scheduleEntry((await page(hoshino.id)).entries, first.candidacy.id)).not.toBeNull();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: first.candidacy.id,
      to: "declined",
      actorToken: hoshino.subjectToken,
    });
    expect(scheduleEntry((await page(hoshino.id)).entries, first.candidacy.id)).toBeNull();
    expect(await ruleSays(first.candidacy.id)).toBe(false);
  });

  it("orders by cancellation time and counts older cancellations as stale behind recent arrivals", async () => {
    const older = await seedConfirmedInterview();
    const olderAt = await candidateCancels(older.slot.id, null);
    await t.db
      .update(interviewSlots)
      .set({ cancelledAt: at(1) })
      .where(eq(interviewSlots.id, older.slot.id));
    const newer = await seedConfirmedInterview(hanako.id);
    const newerAt = await candidateCancels(newer.slot.id, null);
    expect(newerAt.getTime()).toBeGreaterThan(olderAt.getTime());

    const { entries } = await page(hoshino.id);
    expect(refs(entries)).toEqual([
      { kind: "schedule", ref: newer.candidacy.id },
      { kind: "schedule", ref: older.candidacy.id },
    ]);
    expect(scheduleEntry(entries, older.candidacy.id)?.waitingSince.getTime()).toBe(
      at(1).getTime(),
    );
    const aggregates = await withTransaction(t.db, (tx) =>
      openDecisionAggregatesByJob(tx, context(), at(2)),
    );
    expect(aggregates.get(older.jobId)?.staleKindCounts).toEqual({ schedule: 1 });
    expect(aggregates.get(newer.jobId)?.staleKindCounts).toEqual({});
  });
});

describe("the advance arm's leg is the slot fact, not the interviewing stamp", () => {
  /** A completed, employer-unverdicted confirmed slot on the candidacy, backdated to `startsAt`. */
  async function seedDoneSlot(candidacyId: string, startsAt: Date): Promise<string> {
    const slot = await seedInterviewSlotForTest(t.db, context(), { candidacyId, startsAt });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    return slot.id;
  }

  it("applied + a completed unverdicted slot rides the post-interview leg (doneSlot set, waiting_since = starts_at, docAspectCount 0); applied without one stays document screening — page, count and detail alike", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    await t.db.insert(jobEvaluationForms).values({
      jobId,
      organizationId,
      aspects: {
        doc: [{ type: "text", label: "Screening feedback", required: false }],
        interview: [],
      },
    });
    // The record the room opens: applied, with the first interview done.
    const firstInterview = await seedAdvanceDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
    });
    const doneSlotId = await seedDoneSlot(firstInterview, at(3));
    // A plain applied record: document screening.
    const screening = await seedAdvanceDecision({
      personId: hanako.id,
      jobId,
      waitingSince: at(2),
    });

    const entries = (await page(hoshino.id)).entries;
    expect(refs(entries)).toEqual([
      { kind: "advance", ref: firstInterview },
      { kind: "advance", ref: screening },
    ]);
    const byRef = new Map(
      entries.flatMap((entry) => (entry.kind === "advance" ? [[entry.ref, entry]] : [])),
    );
    const interview = byRef.get(firstInterview);
    expect(interview?.state).toBe("applied");
    expect(interview?.doneSlot?.slotId).toBe(doneSlotId);
    expect(interview?.waitingSince.getTime()).toBe(at(3).getTime());
    // The post-interview leg carries no doc steer even though the state is applied.
    expect(interview?.docAspectCount).toBe(0);
    expect(interview?.evaluationProgress).toBeNull();
    const doc = byRef.get(screening);
    expect(doc?.state).toBe("applied");
    expect(doc?.doneSlot).toBeNull();
    expect(doc?.waitingSince.getTime()).toBe(at(2).getTime());
    expect(doc?.docAspectCount).toBe(1);
    // One candidacy, one leg: the badge counts each record once.
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(2);

    // The detail read, which lays no addressee predicate, resolves the same leg.
    const detail = await getEmployerDecisionDetail(t.db, context(), {
      viewerPersonId: hoshino.id,
      kind: "advance",
      ref: firstInterview,
    });
    if (detail?.kind !== "advance") throw new Error("fixture broke");
    expect(detail.doneSlot?.slotId).toBe(doneSlotId);
    expect(detail.waitingSince.getTime()).toBe(at(3).getTime());

    // Recording the interview's employer verdict consumes the post-interview
    // seat; the applied record then falls back to document screening.
    await recordInterviewVerdict(t.db, context(), { slotId: doneSlotId, verdict: "passed" });
    const after = (await page(hoshino.id)).entries.find(
      (entry) => entry.kind === "advance" && entry.ref === firstInterview,
    );
    if (after?.kind !== "advance") throw new Error("fixture broke");
    expect(after.doneSlot).toBeNull();
    expect(after.waitingSince.getTime()).toBe(at(1).getTime());
    expect(after.docAspectCount).toBe(1);
    // No machine hand moved the record.
    const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, firstInterview));
    expect(row?.state).toBe("applied");
  });

  it("screening_passed + a completed unverdicted slot rides the post-interview leg; offered + one does not supply (the offer stamps the verdict, ADR-0122 — the rare unstamped shape stays outside)", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const { candidacy: passedScreening } = await openCandidacyForTest(t.db, {
      personId: taro.id,
      jobId,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: passedScreening.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    // Neither leg before the interview happened: screening_passed belongs to scheduling.
    expect((await page(hoshino.id)).entries).toEqual([]);
    const doneSlotId = await seedDoneSlot(passedScreening.id, at(4));
    const entries = (await page(hoshino.id)).entries;
    expect(refs(entries)).toEqual([{ kind: "advance", ref: passedScreening.id }]);
    const [entry] = entries;
    if (entry?.kind !== "advance") throw new Error("fixture broke");
    expect(entry.state).toBe("screening_passed");
    expect(entry.doneSlot?.slotId).toBe(doneSlotId);
    expect(entry.waitingSince.getTime()).toBe(at(4).getTime());

    // An offered record with a completed, still-unverdicted slot (confirmed
    // after the offer): outside the post-interview leg, and too fresh for
    // the conversion nudge — no seat.
    const { candidacy: offered } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: offered.id,
      to: "offered",
      actorToken: hoshino.subjectToken,
    });
    await seedDoneSlot(offered.id, at(5));
    expect(refs((await page(hoshino.id)).entries)).toEqual([
      { kind: "advance", ref: passedScreening.id },
    ]);
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "advance",
        ref: offered.id,
      }),
    ).toBeNull();
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(1);
  });
});

describe("addressee routing", () => {
  it("routes schedule and advance decisions only to assigned job owners", async () => {
    const ownerlessJob = await seedJob({ title: "Ownerless Job" });
    await seedAdvanceDecision({ personId: taro.id, jobId: ownerlessJob, waitingSince: at(1) });
    await seedScheduleDecision({ personId: hanako.id, jobId: ownerlessJob, waitingSince: at(2) });

    // The spines hold the material, but no one's page or count carries it.
    for (const viewer of [hoshino, sato, memberA, memberB, eve]) {
      expect((await page(viewer.id)).entries).toEqual([]);
      expect(await countOpenDecisionsFor(t.db, context(), viewer.id)).toBe(0);
    }
  });

  it("fans out one decision to both owners until either owner resolves it", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    const candidacyId = await seedAdvanceDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
    });

    for (const viewer of [hoshino, sato]) {
      expect(refs((await page(viewer.id)).entries)).toEqual([
        { kind: "advance", ref: candidacyId },
      ]);
      expect(await countOpenDecisionsFor(t.db, context(), viewer.id)).toBe(1);
    }

    // One decision by Sato clears the shared fact for both owners.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId,
      to: "screening_passed",
      actorToken: sato.subjectToken,
    });
    for (const viewer of [hoshino, sato]) {
      expect((await page(viewer.id)).entries).toEqual([]);
      expect(await countOpenDecisionsFor(t.db, context(), viewer.id)).toBe(0);
    }
  });

  it("shows evaluators only their evaluation requests and owners their own decisions", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    // Material of every non-evaluate kind, all live:
    await seedAdvanceDecision({ personId: taro.id, jobId, waitingSince: at(2) });
    await seedScheduleDecision({ personId: hanako.id, jobId, waitingSince: at(3) });
    await seedReplyDecision({
      personId: await seedPerson("Saburo Candidate").then((p) => p.id),
      jobId,
      waitingSince: at(4),
    });
    const evaluateRef = await seedEvaluateDecision({
      evaluatorId: eve.id,
      jobId,
      waitingSince: at(5),
    });

    // The evaluator's page is the evaluate turn alone — the badge agrees, so
    // no other arm ever leaks into an evaluator seat.
    const { entries } = await page(eve.id);
    expect(refs(entries)).toEqual([{ kind: "evaluate", ref: evaluateRef }]);
    expect(await countOpenDecisionsFor(t.db, context(), eve.id)).toBe(1);
    // The full-staff owner still sees their turns and never the evaluator's
    // request.
    const ownersKinds = refs((await page(hoshino.id)).entries).map((e) => e.kind);
    expect(ownersKinds.sort()).toEqual(["advance", "reply", "schedule"]);
    expect((await page(memberA.id)).entries).toEqual([]);
  });
});

describe("the agreement recorder handles replies to job-independent proposals without an assignee", () => {
  /** A terms-only proposal by `recorder`, answered interested, then the candidate returns the ball. */
  async function seedJoblessReply(recorder: Person): Promise<string> {
    const anyJob = await seedJob({ title: "Any Role" });
    await seedEngineExposure(t.db, context(), { personToken: taro.subjectToken, jobId: anyJob });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: recorder.subjectToken,
      personToken: taro.subjectToken,
      jobIds: [],
      terms: true,
    });
    const answered = await answerProposal(t.db, {
      personToken: taro.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const threadId = answered.threadId as string;
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: taro.id,
        body: "One question about the terms.",
      },
      "candidate",
    );
    return threadId;
  }

  it("the page, the top read and the badge count carry the reply for the recorder alone, addressed to the recorder", async () => {
    const threadId = await seedJoblessReply(hoshino);

    const { entries } = await page(hoshino.id);
    expect(refs(entries)).toEqual([{ kind: "reply", ref: threadId }]);
    expect(entries[0]?.jobId).toBeNull();
    expect(entries[0]?.addressees).toEqual([{ personId: hoshino.id, name: hoshino.name }]);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(1);
    const top = await listEmployerDecisionsTop(t.db, context(), { personId: hoshino.id });
    expect(top.reply.totalCount).toBe(1);
    expect(top.reply.entries.map((entry) => entry.ref)).toEqual([threadId]);

    for (const viewer of [sato, memberA, eve]) {
      expect((await page(viewer.id)).entries).toEqual([]);
      expect(await countOpenDecisionsFor(t.db, context(), viewer.id)).toBe(0);
    }
  });
});

describe("matched — the derived kind", () => {
  /** One drawn card as a row — the shape the candidate's draw appends. */
  async function seedCard(personId: string, jobId: string, drawnAt: Date): Promise<string> {
    return first(
      await t.db
        .insert(matchCards)
        .values({ personId, jobId, organizationId, drawnAt, round: 1, position: 0 })
        .returning({ id: matchCards.id }),
    ).id;
  }

  it("all job assignees see the same card while reviewers and unassigned staff see no entries in counts, pages, details or filters", async () => {
    const shared = await seedJob({ title: "Shared", owners: [hoshino.id, sato.id] });
    const mine = await seedJob({ title: "Hoshino only", owners: [hoshino.id] });
    // Cards stand for seven days from their draw (real clock here), so the
    // draws sit inside the window.
    const drawnA = daysFromNow(-2);
    const cardA = await seedCard(taro.id, shared, drawnA);
    const cardB = await seedCard(hanako.id, mine, daysFromNow(-1));
    const advance = await seedAdvanceDecision({
      personId: taro.id,
      jobId: mine,
      waitingSince: at(3),
    });

    const top = await listEmployerDecisionsTop(t.db, context(), {
      personId: hoshino.id,
      perKind: 1,
    });
    expect(top.matched.totalCount).toBe(2);
    expect(top.matched.entries.map((entry) => entry.ref)).toEqual([cardA]);
    expect(top.advance).toMatchObject({ totalCount: 1 });
    expect(top.advance.entries.map((entry) => entry.ref)).toEqual([advance]);
    const [card] = top.matched.entries;
    expect(card).toMatchObject({
      kind: "matched",
      jobId: shared,
      identified: false,
      origin: { kind: "matched", at: drawnA },
      interestArrivedAt: null,
      note: null,
      subject: { candidateName: anonymousHandleOf(taro.id), personId: taro.id, jobTitle: "Shared" },
    });
    expect(card?.addressees.map((addressee) => addressee.personId).sort()).toEqual(
      [hoshino.id, sato.id].sort(),
    );
    // No exposure without a surface (a count-only read).
    expect(await t.db.select().from(impressions)).toHaveLength(0);

    // The other owner reads the shared card and not the other job's.
    const satoTop = await listEmployerDecisionsTop(t.db, context(), { personId: sato.id });
    expect(satoTop.matched.entries.map((entry) => entry.ref)).toEqual([cardA]);
    // An evaluator, a non-member and a missing person read nothing.
    expect((await listEmployerDecisionsTop(t.db, context(), { personId: eve.id })).matched).toEqual(
      { entries: [], totalCount: 0 },
    );
    expect(
      (await listEmployerDecisionsTop(t.db, context(), { personId: randomUUID() })).matched,
    ).toEqual({ entries: [], totalCount: 0 });

    // The offset window, and the shown slice's exposure under the face's surface.
    const window = await listEmployerMatchedDecisions(t.db, context(), {
      personId: hoshino.id,
      offset: 1,
      limit: 1,
      surface: "decisions:matched-candidates",
    });
    expect(window.totalCount).toBe(2);
    expect(window.entries.map((entry) => entry.ref)).toEqual([cardB]);
    const exposures = await t.db.select().from(impressions);
    expect(exposures.map((row) => [row.surface, row.itemRef])).toEqual([
      ["decisions:matched-candidates", hanako.subjectToken],
    ]);
    expect(
      (await listEmployerMatchedDecisions(t.db, context(), { personId: hoshino.id, offset: 5 }))
        .entries,
    ).toEqual([]);
    await expect(
      listEmployerMatchedDecisions(t.db, context(), { personId: hoshino.id, offset: -1 }),
    ).rejects.toThrow(RangeError);

    // The page filtered to one SQL kind carries that kind alone; the matched
    // kind has no arrival order and refuses there.
    const advanceOnly = await listEmployerDecisionsPage(t.db, context(), {
      personId: hoshino.id,
      kind: "advance",
    });
    expect(advanceOnly.entries.map((entry) => [entry.kind, entry.ref])).toEqual([
      ["advance", advance],
    ]);
    await expect(
      listEmployerDecisionsPage(t.db, context(), { personId: hoshino.id, kind: "matched" }),
    ).rejects.toThrow(RangeError);
    // No detail seat: the door is the candidate detail page.
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        kind: "matched",
        ref: cardA,
        viewerPersonId: hoshino.id,
      }),
    ).toBeNull();
  });

  it("badge totals include matches while the board counts only the four kinds awaiting our response (AC5)", async () => {
    const shared = await seedJob({ title: "Shared", owners: [hoshino.id, sato.id] });
    const mine = await seedJob({ title: "Hoshino only", owners: [hoshino.id] });
    await seedCard(taro.id, shared, daysFromNow(-2));
    await seedCard(hanako.id, mine, daysFromNow(-1));
    await seedAdvanceDecision({ personId: taro.id, jobId: mine, waitingSince: at(3) });
    await seedScheduleDecision({ personId: hanako.id, jobId: shared, waitingSince: at(2) });

    const top = await listEmployerDecisionsTop(t.db, context(), { personId: hoshino.id });
    const kindSum = EMPLOYER_DECISION_KINDS.reduce((sum, kind) => sum + top[kind].totalCount, 0);
    expect(top.matched.totalCount).toBe(2);
    expect(kindSum).toBe(4);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(kindSum);
    // The board excludes matched items from its pending decision count (R2).
    const aggregates = await withTransaction(t.db, (tx) =>
      openDecisionAggregatesByJob(tx, context(), new Date(0)),
    );
    const boardSum = [...aggregates.values()].reduce((sum, aggregate) => sum + aggregate.count, 0);
    expect(boardSum).toBe(kindSum - top.matched.totalCount);
  });

  it("matchingPaused omits matched candidates from Top and badges without exposure writes or other changes and clearing it restores behavior", async () => {
    const shared = await seedJob({ title: "Shared", owners: [hoshino.id, sato.id] });
    const mine = await seedJob({ title: "Hoshino only", owners: [hoshino.id] });
    await seedCard(taro.id, shared, daysFromNow(-2));
    await seedCard(hanako.id, mine, daysFromNow(-1));
    const advance = await seedAdvanceDecision({
      personId: taro.id,
      jobId: mine,
      waitingSince: at(3),
    });

    const paused = await listEmployerDecisionsTop(t.db, context(), {
      personId: hoshino.id,
      matchingPaused: true,
      surface: "decisions:matched-candidates",
    });
    expect(paused.matched).toEqual({ entries: [], totalCount: 0 });
    expect(paused.advance.totalCount).toBe(1);
    expect(paused.advance.entries.map((entry) => entry.ref)).toEqual([advance]);
    // A surface was given, yet nothing was drawn: no exposure at all.
    expect(await t.db.select().from(impressions)).toHaveLength(0);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id, { matchingPaused: true })).toBe(
      1,
    );

    // Without the flag the same reads carry the two cards and expose them.
    const open = await listEmployerDecisionsTop(t.db, context(), {
      personId: hoshino.id,
      surface: "decisions:matched-candidates",
    });
    expect(open.matched.totalCount).toBe(2);
    expect(open.advance.totalCount).toBe(1);
    expect(await t.db.select().from(impressions)).toHaveLength(2);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(3);
  });
});

describe("newest-first order and counts", () => {
  /**
   * Five decisions across four kinds, arrival times pinned — the expected
   * total order, `(waiting_since DESC, ref ASC)`: the newest arrival leads
   * across kinds and the longest wait sits at the tail.
   */
  async function seedMixedWeek(): Promise<{ kind: EmployerDecision["kind"]; ref: string }[]> {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const advanceA = await seedAdvanceDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
    });
    const schedule = await seedScheduleDecision({
      personId: hanako.id,
      jobId,
      waitingSince: at(2),
    });
    const reply = await seedReplyDecision({
      personId: await seedPerson("Shiro Candidate").then((p) => p.id),
      jobId,
      waitingSince: at(4),
    });
    const evaluate = await seedEvaluateDecision({
      evaluatorId: hoshino.id,
      jobId,
      waitingSince: at(5),
    });
    const advanceB = await seedAdvanceDecision({
      personId: await seedPerson("Goro Candidate").then((p) => p.id),
      jobId,
      waitingSince: at(6),
      to: "interviewing",
    });
    return [
      { kind: "advance", ref: advanceB },
      { kind: "evaluate", ref: evaluate },
      { kind: "reply", ref: reply },
      { kind: "schedule", ref: schedule.candidacyId },
      { kind: "advance", ref: advanceA },
    ];
  }

  it("pages the mixed week newest first — the latest decision leads across kinds — and every shorter page is the start of it", async () => {
    const expected = await seedMixedWeek();

    const single = await page(hoshino.id, { limit: 10 });
    expect(refs(single.entries)).toEqual(expected);
    for (let i = 1; i < single.entries.length; i += 1) {
      expect(single.entries[i]?.waitingSince.getTime() ?? 0).toBeLessThanOrEqual(
        single.entries[i - 1]?.waitingSince.getTime() ?? Number.POSITIVE_INFINITY,
      );
    }

    for (const limit of [1, 2, 3, 4]) {
      expect(refs((await page(hoshino.id, { limit })).entries), `limit ${limit}`).toEqual(
        expected.slice(0, limit),
      );
    }

    // The badge count equals the whole list because the predicates are shared.
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(expected.length);
  });

  it("cuts an over-limit arm on its NEWEST side: the newest rows fill the page, the longest wait comes last on a longer page", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const candidacies_: string[] = [];
    for (const day of [1, 2, 3, 4]) {
      candidacies_.push(
        await seedAdvanceDecision({
          personId: await seedPerson(`Candidate Limit ${day}`).then((p) => p.id),
          jobId,
          waitingSince: at(day),
        }),
      );
    }
    const [oldest, second, third, newest] = candidacies_;

    const firstPage = await page(hoshino.id, { limit: 2 });
    expect(refs(firstPage.entries)).toEqual([
      { kind: "advance", ref: newest },
      { kind: "advance", ref: third },
    ]);
    expect(firstPage.entries.map((entry) => entry.ref)).not.toContain(oldest);

    // A longer page still reaches the oldest row — dropped from the window,
    // never from the ledger.
    expect(refs((await page(hoshino.id, { limit: 4 })).entries)).toEqual(
      [newest, third, second, oldest].map((ref) => ({ kind: "advance", ref })),
    );
  });

  it("floats a reply re-arrival to the top: a new candidate message on the longest-waiting thread leads the page (R2)", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const candidate = await seedPerson("Nanami Candidate");
    const threadId = await seedReplyDecision({
      personId: candidate.id,
      jobId,
      waitingSince: at(1),
    });
    const schedule = await seedScheduleDecision({
      personId: await seedPerson("Yakumo Candidate").then((p) => p.id),
      jobId,
      waitingSince: at(3),
    });

    expect(refs((await page(hoshino.id)).entries)).toEqual([
      { kind: "schedule", ref: schedule.candidacyId },
      { kind: "reply", ref: threadId },
    ]);

    // The re-arrival: a fresh candidate message (real now(), later than every
    // pinned instant) recomputes the thread's waiting key.
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: candidate.id,
        body: "PS: I added more dates.",
      },
      "candidate",
    );
    const reread = await page(hoshino.id);
    expect(refs(reread.entries)).toEqual([
      { kind: "reply", ref: threadId },
      { kind: "schedule", ref: schedule.candidacyId },
    ]);
  });

  it("pages simultaneous replies by reference and rejects invalid offsets", async () => {
    const personId = hoshino.id;
    const jobId = await seedJob({ owners: [personId] });
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const candidate = await seedPerson(`Candidate ${i}`);
      ids.push(await seedReplyDecision({ personId: candidate.id, jobId, waitingSince: at(1) }));
    }
    ids.sort();
    for (const offset of [0, 2]) {
      const result = await listEmployerDecisionsPage(t.db, context(), {
        personId,
        kind: "reply",
        limit: 2,
        offset,
      });
      expect(result.entries.map((entry) => entry.ref)).toEqual(ids.slice(offset, offset + 2));
    }
    await expect(
      listEmployerDecisionsPage(t.db, context(), { personId, offset: 0 }),
    ).rejects.toThrow(RangeError);
    for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER]) {
      await expect(
        listEmployerDecisionsPage(t.db, context(), { personId, kind: "reply", offset }),
      ).rejects.toThrow(RangeError);
      await expect(
        listEmployerDecidedRecordsPage(t.db, context(), { viewerPersonId: personId, offset }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("refuses an out-of-range limit (cap 1..50), typed", async () => {
    for (const limit of [0, 51, 2.5]) {
      await expect(page(hoshino.id, { limit })).rejects.toThrow(RangeError);
      await expect(
        listEmployerDecidedRecordsPage(t.db, context(), { viewerPersonId: hoshino.id, limit }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("isolates by organization and person: foreign material is invisible, and a missing person reads one empty page", async () => {
    const expected = await seedMixedWeek();

    // A whole other organization's parallel world.
    const foreignStaff = await seedPerson("External Assignee");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: foreignStaff.id, role: "member" });
    const foreignCandidate = await seedPerson("External Candidate");
    const foreignJob = await seedJob({
      organizationId: otherOrganizationId,
      owners: [foreignStaff.id],
    });
    const { candidacy: foreignCandidacy } = await openCandidacyForTest(t.db, {
      personId: foreignCandidate.id,
      jobId: foreignJob,
    });
    // Pin the foreign arrival BEFORE every pinned instant so it sits on the
    // replayed boundary's passing side (DESC continues into OLDER rows) —
    // the replay must demonstrate a moved boundary, not an empty page.
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: at(0) })
      .where(eq(candidacies.id, foreignCandidacy.id));

    // Our viewer sees exactly our week — nothing foreign.
    expect(refs((await page(hoshino.id)).entries)).toEqual(expected);
    // The foreign owner sees exactly their one advance decision.
    expect(
      refs(
        (
          await listEmployerDecisionsPage(
            t.db,
            { organizationId: otherOrganizationId },
            { personId: foreignStaff.id },
          )
        ).entries,
      ),
    ).toEqual([{ kind: "advance", ref: foreignCandidacy.id }]);

    // Cross-organization person id, unknown id, garbage id: one indistinguishable
    // empty page and a zero count.
    for (const personId of [foreignStaff.id, randomUUID(), "not-a-uuid"]) {
      expect(await page(personId)).toEqual({ entries: [] });
      expect(await countOpenDecisionsFor(t.db, context(), personId)).toBe(0);
    }
  });
});

describe("the roster is who the reads answer (ADR-0185)", () => {
  it("a person whose roster row is gone reads empty and zero from every read — page, evaluate page, top, matched, count and the decided log — while a rostered evaluator still reads their one request and none of the log", async () => {
    const jobId = await seedJob({ owners: [hoshino.id], title: "Roster Job" });
    // The one open request names the evaluator; the organization holds one decided record.
    const requestId = await seedEvaluateDecision({
      evaluatorId: eve.id,
      jobId,
      waitingSince: at(1),
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });

    // With the row: the named evaluator's one request, counted once; the log is the team's.
    expect(refs((await page(eve.id)).entries)).toEqual([{ kind: "evaluate", ref: requestId }]);
    expect(await countOpenDecisionsFor(t.db, context(), eve.id)).toBe(1);
    const teamLog = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: sato.id,
    });
    expect(teamLog.total).toBe(1);
    expect(teamLog.entries).toHaveLength(1);
    // An evaluator seat is on the roster and still outside the team's log.
    expect(
      await listEmployerDecidedRecordsPage(t.db, context(), { viewerPersonId: eve.id }),
    ).toEqual({ entries: [], total: 0 });

    // The state no product action reaches: the roster rows deleted in place.
    // The evaluator stays named on the open request; the member stays a person.
    for (const person of [eve, memberA]) {
      await t.db
        .delete(orgMemberships)
        .where(
          and(
            eq(orgMemberships.organizationId, organizationId),
            eq(orgMemberships.personId, person.id),
          ),
        );
    }

    for (const person of [eve, memberA]) {
      expect(await page(person.id)).toEqual({ entries: [] });
      expect(
        await listEmployerDecisionsPage(t.db, context(), {
          personId: person.id,
          kind: "evaluate",
        }),
      ).toEqual({ entries: [] });
      const top = await listEmployerDecisionsTop(t.db, context(), { personId: person.id });
      for (const kind of EMPLOYER_DECISION_KINDS) {
        expect(top[kind]).toEqual({ entries: [], totalCount: 0 });
      }
      expect(
        await listEmployerMatchedDecisions(t.db, context(), { personId: person.id, offset: 0 }),
      ).toEqual({ entries: [], totalCount: 0 });
      expect(await countOpenDecisionsFor(t.db, context(), person.id)).toBe(0);
      expect(
        await listEmployerDecidedRecordsPage(t.db, context(), { viewerPersonId: person.id }),
      ).toEqual({ entries: [], total: 0 });
    }

    // A rostered member's log is untouched by the two missing rows.
    expect(
      (await listEmployerDecidedRecordsPage(t.db, context(), { viewerPersonId: sato.id })).total,
    ).toBe(1);
  });

  it("the detail read answers null for all four kinds to a reader the roster does not hold — a removed evaluator still named on the request, a removed member, another organization's member, nobody's id and a non-uuid", async () => {
    const jobId = await seedJob({ owners: [hoshino.id], title: "Roster Job" });
    const open = await seedFourKinds(jobId);
    const foreigner = await seedPerson("Outside Employee");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: foreigner.id, role: "member" });

    // The control: a rostered admin resolves each of the four.
    for (const { kind, ref } of open) {
      expect(
        (await getEmployerDecisionDetail(t.db, context(), { viewerPersonId: sato.id, kind, ref }))
          ?.kind,
      ).toBe(kind);
    }

    for (const person of [eve, memberA]) {
      await t.db
        .delete(orgMemberships)
        .where(
          and(
            eq(orgMemberships.organizationId, organizationId),
            eq(orgMemberships.personId, person.id),
          ),
        );
    }

    for (const viewerPersonId of [eve.id, memberA.id, foreigner.id, randomUUID(), "not-a-uuid"]) {
      for (const { kind, ref } of open) {
        expect(
          await getEmployerDecisionDetail(t.db, context(), { viewerPersonId, kind, ref }),
          `${kind} for ${viewerPersonId}`,
        ).toBeNull();
      }
    }
  });
});

describe("decision history", () => {
  it("lists member selection decisions and recorded schedule confirmers newest first", async () => {
    // Capture rows forbid updates, so seed chronologically through the real
    // verbs, a tick apart.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
    const jobId = await seedJob({ owners: [hoshino.id, sato.id], title: "Record Job" });

    // Selection: a member actor's transition is recorded; the candidate's own withdrawal by a non-member stays off
    // the team's record.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    await tick();
    const { candidacy: withdrawnCandidacy } = await openCandidacyForTest(t.db, {
      personId: hanako.id,
      jobId,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: withdrawnCandidacy.id,
      to: "withdrawn",
      actorToken: hanako.subjectToken,
    });
    await tick();

    // Scheduling: confirmation through the web path records its actor…
    const webSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: webSlot.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), {
      slotId: webSlot.id,
      actorPersonId: sato.id,
    });
    await tick();
    // A confirmation without an actor records nothing and remains absent
    // rather than appearing with an invented name.
    const rokuro = await seedPerson("Rokuro Candidate");
    const { candidacy: mcpCandidacy } = await openCandidacyForTest(t.db, {
      personId: rokuro.id,
      jobId,
    });
    const mcpSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: mcpCandidacy.id,
      startsAt: futureSlotStart(2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: mcpSlot.id });

    const { entries } = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
    });
    expect(
      entries.map((entry) => ({
        recordType: entry.recordType,
        outcome: entry.outcome,
        decidedByName: entry.decidedByName,
      })),
    ).toEqual([
      { recordType: "schedule", outcome: "confirmed", decidedByName: "Minoru Sato" },
      { recordType: "advance", outcome: "screening_passed", decidedByName: "Hajime Hoshino" },
    ]);
    // The schedule record carries its slot's start as a fact —
    // the reader judges "started" against its own clock; the advance arm
    // has no start to carry.
    const [scheduleRecord] = entries;
    if (scheduleRecord?.recordType !== "schedule") throw new Error("fixture broke");
    expect(scheduleRecord.interviewStartsAt?.getTime()).toBe(webSlot.startsAt.getTime());
    expect(scheduleRecord.slotStatus).toBe("confirmed");
    // Newest first across the list.
    for (let i = 1; i < entries.length; i += 1) {
      expect(entries[i]?.decidedAt.getTime() ?? 0).toBeLessThanOrEqual(
        entries[i - 1]?.decidedAt.getTime() ?? Number.POSITIVE_INFINITY,
      );
    }
    expect(entries[1]?.subject).toEqual({
      candidateName: "Taro Candidate",
      personId: null,
      jobTitle: "Record Job",
    });
  });

  it("all members see agreement declines and confirmed slots as advance and schedule rows with the agreement and no job title (ADR-0229)", async () => {
    // The agreement seat the chat's slot section records on:
    // one proceed-answered agreement, one requisition naming it and no job.
    await seedJob({ owners: [hoshino.id] });
    const agreement = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: taro.id,
          origin: "proposal",
          recordedByPersonId: hoshino.id,
          recordedAt: at(1),
          answer: "proceed",
          answeredAt: at(1, 30),
        })
        .returning(),
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId: agreement.id })
        .returning(),
    );
    const candidacy = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: seat.id,
          personId: taro.id,
          state: "applied",
          appliedAt: at(2),
          stateChangedAt: at(2),
        })
        .returning(),
    );
    // A completed interview, confirmed by a recorded actor — the schedule arm's leg.
    const slot = first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId: candidacy.id,
          startsAt: at(3),
          endsAt: at(3, 60),
          status: "confirmed",
          candidateResponse: "accepted",
          confirmedAt: at(2, 30),
          confirmedByPersonId: sato.id,
        })
        .returning(),
    );
    // The consent fold (ADR-0200) reads the record like any other surface:
    // the name renders only under an active full grant.
    await grantConsent(t.db, {
      personId: taro.id,
      actorPersonId: taro.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    // The chat decline and reason produce a combined transition that is a
    // `candidacy_transitions` row with `agreement_id` and no job — the advance arm.
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "declined",
      actorToken: hoshino.subjectToken,
      decline: { kind: "requirements_unmet" },
    });

    const shape = (entries: EmployerDecidedRecord[]) =>
      entries.map((entry) => ({
        recordType: entry.recordType,
        outcome: entry.outcome,
        decidedByName: entry.decidedByName,
        agreementId: entry.agreementId,
        subject: entry.subject,
      }));
    const expected = [
      {
        recordType: "advance",
        outcome: "declined",
        decidedByName: "Hajime Hoshino",
        agreementId: agreement.id,
        subject: { candidateName: "Taro Candidate", personId: null, jobTitle: null },
      },
      {
        recordType: "schedule",
        outcome: "confirmed",
        decidedByName: "Minoru Sato",
        agreementId: agreement.id,
        subject: { candidateName: "Taro Candidate", personId: null, jobTitle: null },
      },
    ];
    const { entries } = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
    });
    expect(shape(entries)).toEqual(expected);
    // The fold reads a record's own seat, and this seat's chat is one the
    // whole staff reads: a member who is assigned to no job reads the
    // team's record the same way.
    const forUnassigned = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: sato.id,
    });
    expect(shape(forUnassigned.entries)).toEqual(expected);
  });

  it("a confirmed interview's cancellation keeps the confirmation's row and adds its own, is never a reproposal, and a candidate's cancellation adds nothing (D-139)", async () => {
    const jobId = await seedJob({ owners: [hoshino.id], title: "Cancel Job" });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id, actorPersonId: sato.id });
    const cancelled = await cancelInterviewSlot(t.db, context(), {
      slotId: slot.id,
      actorPersonId: sato.id,
    });

    const { entries } = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
    });
    const schedule = entries.filter((record) => record.recordType === "schedule");
    expect(
      schedule.map((record) => ({
        ref: record.ref,
        outcome: record.outcome,
        decidedByName: record.decidedByName,
        decidedAt: record.decidedAt.getTime(),
        slotStatus: record.recordType === "schedule" ? record.slotStatus : undefined,
        starts: record.recordType === "schedule" ? record.interviewStartsAt?.getTime() : undefined,
      })),
    ).toEqual([
      {
        ref: slot.id,
        outcome: "cancelled",
        decidedByName: "Minoru Sato",
        decidedAt: cancelled.cancelledAt?.getTime(),
        slotStatus: "cancelled",
        starts: slot.startsAt.getTime(),
      },
      {
        ref: slot.id,
        outcome: "confirmed",
        decidedByName: "Minoru Sato",
        decidedAt: cancelled.confirmedAt?.getTime(),
        slotStatus: "cancelled",
        starts: slot.startsAt.getTime(),
      },
    ]);

    await t.db
      .update(interviewSlots)
      .set({ confirmedAt: cancelled.cancelledAt })
      .where(eq(interviewSlots.id, slot.id));
    for (const [offset, outcome] of ["cancelled", "confirmed"].entries()) {
      const page = await listEmployerDecidedRecordsPage(t.db, context(), {
        viewerPersonId: hoshino.id,
        limit: 1,
        offset,
      });
      expect(page.entries).toMatchObject([{ ref: slot.id, outcome }]);
      expect(page.total).toBe(2);
    }

    // The candidate's cancellation is the counterpart's fact: the confirmation
    // stays with its status, and no cancellation row lists.
    const second = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: second.id, actorPersonId: sato.id });
    await t.db
      .update(interviewSlots)
      .set({
        status: "cancelled",
        cancelledAt: new Date(),
        cancelledBy: "candidate",
        cancelledByPersonId: null,
      })
      .where(eq(interviewSlots.id, second.id));
    const after = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
    });
    expect(
      after.entries
        .filter((record) => record.recordType === "schedule" && record.ref === second.id)
        .map((record) => record.outcome),
    ).toEqual(["confirmed"]);
  });

  it("records one reproposal for multiple slots and removes the schedule queue entry", async () => {
    const jobId = await seedJob({ owners: [hoshino.id], title: "Repropose Job" });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    const slotA = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: slotA.id,
      response: "accepted",
    });
    const slotB = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
    });
    expect(refs((await page(hoshino.id)).entries)).toEqual([
      { kind: "schedule", ref: candidacy.id },
    ]);

    await reproposeInterviewSlots(t.db, context(), {
      candidacyId: candidacy.id,
      actorPersonId: sato.id,
    });

    // ONE record for the whole batch: outcome `reproposed`, the actor's
    // name, ref = the batch's min slot id (deterministic),
    // decided_at = the shared cancelled_at.
    const { entries } = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
    });
    const scheduleRecords = entries.filter((record) => record.recordType === "schedule");
    expect(scheduleRecords).toHaveLength(1);
    const [record] = scheduleRecords;
    if (record?.recordType !== "schedule") throw new Error("fixture broke");
    expect(record.outcome).toBe("reproposed");
    expect(record.decidedByName).toBe("Minoru Sato");
    expect(record.ref).toBe([slotA.id, slotB.id].sort()[0]);
    expect(record.subject).toEqual({
      candidateName: "Taro Candidate",
      personId: null,
      jobTitle: "Repropose Job",
    });
    const [slotRow] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, slotA.id));
    expect(record.decidedAt.getTime()).toBe(slotRow?.cancelledAt?.getTime());
    // A batch has no single start.
    expect(record.interviewStartsAt).toBeNull();

    // The queue's schedule entry is structurally gone because no accepted
    // proposed slot remains; no extra flag is needed.
    expect(refs((await page(hoshino.id)).entries)).toEqual([]);
  });

  it("counts a reproposed batch once and lists the batches newest first, on a shorter page too", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const reproposedCandidacies: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const person = await seedPerson(`Walking Candidate ${i}`);
      const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
      await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: daysFromNow(1 + i),
      });
      await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: daysFromNow(2 + i),
      });
      await reproposeInterviewSlots(t.db, context(), {
        candidacyId: candidacy.id,
        actorPersonId: sato.id,
      });
      reproposedCandidacies.push(candidacy.id);
      // Distinct shared instants produce three separate reschedule records.
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const whole = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
      limit: 50,
    });
    const batches = whole.entries.filter((entry) => entry.recordType === "schedule");
    expect(batches).toHaveLength(3);
    expect(new Set(batches.map((row) => row.ref)).size).toBe(3);
    // One reproposal is one record in the total too, whatever the limit.
    expect(whole.total).toBe(whole.entries.length);
    for (let i = 1; i < batches.length; i += 1) {
      expect(batches[i]?.decidedAt.getTime()).toBeLessThan(
        batches[i - 1]?.decidedAt.getTime() ?? 0,
      );
    }
    const start = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
      limit: 2,
    });
    expect(start).toEqual({ entries: whole.entries.slice(0, 2), total: whole.total });
  });

  it("orders by decided_at, newest first, at every limit, and holds the organization's own records alone", async () => {
    // Use candidacy transitions to seed decisions made by a member.
    for (let day = 1; day <= 5; day += 1) {
      await t.db.insert(candidacyTransitions).values({
        organizationId: organizationId,
        provenance: "provided",
        occurredAt: at(10 + day),
        candidacyId: randomUUID(),
        subjectToken: taro.subjectToken,
        jobId: randomUUID(),
        fromState: "applied",
        toState: "screening_passed",
        actorToken: hoshino.subjectToken,
      });
    }
    await t.db.insert(candidacyTransitions).values({
      organizationId: otherOrganizationId,
      provenance: "provided",
      occurredAt: at(20),
      candidacyId: randomUUID(),
      subjectToken: randomUUID(),
      jobId: randomUUID(),
      fromState: "applied",
      toState: "screening_passed",
      actorToken: randomUUID(),
    });

    const whole = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: hoshino.id,
      limit: 50,
    });
    expect(whole.entries.map((entry) => entry.decidedAt)).toEqual(
      [15, 14, 13, 12, 11].map((day) => at(day)),
    );
    // The total is the organization's own five at every limit — the other
    // organization's record never counts.
    expect(whole.total).toBe(5);
    for (const offset of [0, 2, 4]) {
      const page = await listEmployerDecidedRecordsPage(t.db, context(), {
        viewerPersonId: hoshino.id,
        limit: 2,
        offset,
      });
      expect(page).toEqual({ entries: whole.entries.slice(offset, offset + 2), total: 5 });
    }
    for (const limit of [1, 2, 3]) {
      const start = await listEmployerDecidedRecordsPage(t.db, context(), {
        viewerPersonId: hoshino.id,
        limit,
      });
      expect(start).toEqual({ entries: whole.entries.slice(0, limit), total: 5 });
    }
  });
});

describe("confirmInterviewSlot actor recording", () => {
  it("stamps confirmed_by_person_id only when an actor is stated, and refuses an invisible actor with zero writes", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const seeded = await seedScheduleDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(1),
    });

    // An unknown/garbage actor refuses BEFORE any write.
    for (const actorPersonId of [randomUUID(), "not-a-uuid"]) {
      await expect(
        confirmInterviewSlot(t.db, context(), { slotId: seeded.slotId, actorPersonId }),
      ).rejects.toThrow(InterviewSlotActorNotFoundError);
    }
    const [untouched] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, seeded.slotId));
    expect(untouched?.status).toBe("proposed");
    expect(untouched?.confirmedByPersonId).toBeNull();

    // The web path records the session person.
    const confirmed = await confirmInterviewSlot(t.db, context(), {
      slotId: seeded.slotId,
      actorPersonId: hoshino.id,
    });
    expect(confirmed.confirmedByPersonId).toBe(hoshino.id);
  });
});

describe("getEmployerDecisionDetail", () => {
  it("schedule: resolves the accepted slots and reads null once confirmed", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const seeded = await seedScheduleDecision({ personId: taro.id, jobId, waitingSince: at(2) });

    const detail = await getEmployerDecisionDetail(t.db, context(), {
      viewerPersonId: hoshino.id,
      kind: "schedule",
      ref: seeded.candidacyId,
    });
    if (detail?.kind !== "schedule") throw new Error("fixture broke");
    expect(detail.slots.map((slot) => slot.slotId)).toEqual([seeded.slotId]);
    expect(detail.addressees.map((a) => a.personId)).toEqual([hoshino.id]);

    await confirmInterviewSlot(t.db, context(), {
      slotId: seeded.slotId,
      actorPersonId: hoshino.id,
    });
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "schedule",
        ref: seeded.candidacyId,
      }),
    ).toBeNull();
  });

  it("an evaluator seat reads the evaluation request addressed to it and nothing else — not another evaluator's request, not the three other kinds — while a member who is nobody's addressee still reads all four", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const open = await seedFourKinds(jobId);
    const otherEvaluator = await seedMember("Tsugiko Reviewer", "evaluator");

    for (const { kind, ref } of open) {
      const forAddressee = await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: eve.id,
        kind,
        ref,
      });
      expect(forAddressee?.kind ?? null, `${kind} for the addressed evaluator`).toBe(
        kind === "evaluate" ? "evaluate" : null,
      );
      expect(
        await getEmployerDecisionDetail(t.db, context(), {
          viewerPersonId: otherEvaluator.id,
          kind,
          ref,
        }),
        `${kind} for another evaluator`,
      ).toBeNull();
      // The ordinary job's banner face: a member whose turn it is not.
      expect(
        (
          await getEmployerDecisionDetail(t.db, context(), {
            viewerPersonId: memberB.id,
            kind,
            ref,
          })
        )?.kind,
      ).toBe(kind);
    }
  });

  it("nonexistent / cross-organization / garbage / wrong-kind refs are one indistinguishable null", async () => {
    const foreignThreadId = await seedReplyDecision({
      personId: taro.id,
      jobId: await seedJob({ organizationId: otherOrganizationId }),
      waitingSince: at(1),
      organization: otherOrganizationId,
    });

    // Nonexistent uuid, another organization's row, garbage text, and a live ref
    // read through the WRONG kind — one answer, no oracle.
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "schedule",
        ref: randomUUID(),
      }),
    ).toBeNull();
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "reply",
        ref: foreignThreadId,
      }),
    ).toBeNull();
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "schedule",
        ref: "not-a-uuid",
      }),
    ).toBeNull();
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: hoshino.id,
        kind: "advance",
        ref: foreignThreadId,
      }),
    ).toBeNull();
  });
});

describe("listEmployerDecisionsForJob", () => {
  it("returns EVERY open decision of ONE job across the arms, newest first (the queue's one order), addressees resolved", async () => {
    const jobId = await seedJob({ owners: [hoshino.id, sato.id] });
    const otherJobId = await seedJob({ title: "Other Role", owners: [hoshino.id] });

    const candidacyId = await seedAdvanceDecision({
      personId: hanako.id,
      jobId,
      waitingSince: at(2),
    });
    const evaluateRef = await seedEvaluateDecision({
      evaluatorId: eve.id,
      jobId,
      waitingSince: at(3),
    });
    // Noise on the OTHER job — must not appear.
    await seedAdvanceDecision({ personId: taro.id, jobId: otherJobId, waitingSince: at(0) });

    const { entries } = await listEmployerDecisionsForJob(t.db, context(), { jobId });
    expect(refs(entries)).toEqual([
      { kind: "evaluate", ref: evaluateRef },
      { kind: "advance", ref: candidacyId },
    ]);
    // Addressee routing is REMOVED (the room shows the whole team's turns),
    // but every entry still carries its resolved addressees: advance routes
    // to the job's owners, evaluate to its evaluator.
    expect(entries[1]?.addressees.map((a) => a.personId).sort()).toEqual(
      [hoshino.id, sato.id].sort(),
    );
    expect(entries[0]?.addressees).toEqual([{ personId: eve.id, name: eve.name }]);
  });

  it("reply decisions scope by the thread's job subject", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const otherJobId = await seedJob({ title: "Other Role", owners: [hoshino.id] });
    const threadId = await seedReplyDecision({ personId: taro.id, jobId, waitingSince: at(4) });
    await seedReplyDecision({ personId: hanako.id, jobId: otherJobId, waitingSince: at(3) });

    const { entries } = await listEmployerDecisionsForJob(t.db, context(), { jobId });
    expect(refs(entries)).toEqual([{ kind: "reply", ref: threadId }]);
  });

  it("cross-organization, nonexistent, and garbage job ids read one indistinguishable empty list", async () => {
    const foreignOwner = await seedPerson("Other Owner");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: foreignOwner.id, role: "member" });
    const foreignJobId = await seedJob({
      organizationId: otherOrganizationId,
      owners: [foreignOwner.id],
    });
    const foreignRef = await seedAdvanceDecision({
      personId: taro.id,
      jobId: foreignJobId,
      waitingSince: at(1),
    });
    // The other organization itself reads the open decision.
    const foreignContext = { organizationId: otherOrganizationId };
    const theirs = await listEmployerDecisionsForJob(t.db, foreignContext, { jobId: foreignJobId });
    expect(refs(theirs.entries)).toEqual([{ kind: "advance", ref: foreignRef }]);
    expect(await countOpenDecisionsForJob(t.db, foreignContext, foreignJobId)).toBe(1);

    for (const jobId of [foreignJobId, randomUUID(), "not-a-uuid"]) {
      const { entries } = await listEmployerDecisionsForJob(t.db, context(), { jobId });
      expect(entries).toEqual([]);
      // The count ignores owners, so only the organization can hide the decision.
      expect(await countOpenDecisionsForJob(t.db, context(), jobId)).toBe(0);
    }
  });

  it("refuses a limit outside 1..50 (never a silent clamp)", async () => {
    const jobId = await seedJob();
    await expect(listEmployerDecisionsForJob(t.db, context(), { jobId, limit: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      listEmployerDecisionsForJob(t.db, context(), { jobId, limit: 51 }),
    ).rejects.toThrow(RangeError);
  });
});

describe("openDecisionAggregatesByJob routing eligibility", () => {
  // Cutoff = now: every open wait in these fixtures counts as stale.
  const aggregates = async () =>
    await withTransaction(t.db, (tx) => openDecisionAggregatesByJob(tx, context(), new Date()));

  it("schedule and advance requests become routable when an owner is assigned", async () => {
    const jobId = await seedJob({ title: "Ownerless Aggregate Job" });
    await seedAdvanceDecision({ personId: taro.id, jobId, waitingSince: at(1) });
    await seedScheduleDecision({ personId: hanako.id, jobId, waitingSince: at(2) });
    expect((await aggregates()).get(jobId)).toMatchObject({ count: 2, unroutableCount: 2 });

    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [hoshino.id], interviewers: [] },
    });
    expect((await aggregates()).get(jobId)).toMatchObject({ count: 2, unroutableCount: 0 });
  });

  it("restores reply routability when a full-staff assignee is added to an ownerless job", async () => {
    const jobId = await seedJob({ title: "Reply Aggregate Job" });
    const threadId = await seedReplyDecision({ personId: taro.id, jobId, waitingSince: at(1) });
    expect((await aggregates()).get(jobId)).toMatchObject({ count: 1, unroutableCount: 1 });
    // An addressee-less entry remains absent from every personal queue.
    expect((await page(hoshino.id)).entries).toEqual([]);

    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: sato.id },
      },
      fixtureWriter(),
    );
    expect((await aggregates()).get(jobId)).toMatchObject({ count: 1, unroutableCount: 0 });
  });

  it("replyNames omits invisible assignees for restricted jobs and increments unroutableCount", async () => {
    // The reply arm's addressee CASE is the SQL mirror of the routing rules. Gating the
    // routing without gating the mirror would make the board's bottleneck
    // number disagree with the queue it claims to summarize.
    const jobId = await seedJob({ title: "Mirror Aggregate Job", owners: [hoshino.id] });
    const threadId = await seedReplyDecision({ personId: taro.id, jobId, waitingSince: at(1) });
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { assigneePersonId: sato.id } },
      staffInboxViewer(hoshino.id),
    );
    // Measured before the flag: sato IS the named addressee, so the change
    // below is the gate rather than a fixture that never routed.
    expect((await aggregates()).get(jobId)).toMatchObject({
      count: 1,
      unroutableCount: 0,
      staleKindCounts: { reply: 1 },
      staleAddressees: [{ personId: sato.id, name: sato.name }],
    });

    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });

    expect((await aggregates()).get(jobId)).toMatchObject({
      count: 1,
      unroutableCount: 1,
      staleKindCounts: { reply: 1 },
      staleAddressees: [],
    });
  });
});

describe("conversion-nudge supply", () => {
  /** Move an applied candidacy to `offered` (or on to `accepted`) and pin the stall age. */
  async function seedStalledCandidacy(input: {
    personId: string;
    jobId: string;
    to: "offered" | "accepted";
    stalledDays: number;
  }): Promise<string> {
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: input.personId,
      jobId: input.jobId,
    });
    for (const to of ["screening_passed", "interviewing", "offered"] as const) {
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to,
        actorToken: hoshino.subjectToken,
      });
    }
    if (input.to === "accepted") {
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "accepted",
        actorToken: hoshino.subjectToken,
      });
    }
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: daysFromNow(-input.stalledDays) })
      .where(eq(candidacies.id, candidacy.id));
    return candidacy.id;
  }

  it("offered/accepted stalled past the threshold supply the advance arm (waitingSince = state_changed_at, doneSlot null); a fresher stall and a terminal state do not", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const offered = await seedStalledCandidacy({
      personId: taro.id,
      jobId,
      to: "offered",
      stalledDays: 15,
    });
    const accepted = await seedStalledCandidacy({
      personId: hanako.id,
      jobId,
      to: "accepted",
      stalledDays: 16,
    });
    // Below the threshold: no seat yet.
    const fresh = await seedStalledCandidacy({
      personId: (await seedPerson("Fresh Offer")).id,
      jobId,
      to: "offered",
      stalledDays: 13,
    });
    // Terminal always wins: an aged declined candidacy has no seat.
    const declined = await seedStalledCandidacy({
      personId: (await seedPerson("Shiro Terminal")).id,
      jobId,
      to: "offered",
      stalledDays: 20,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: declined,
      to: "declined",
      actorToken: hoshino.subjectToken,
    });
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: daysFromNow(-20) })
      .where(eq(candidacies.id, declined));

    const advanceEntries = (await page(hoshino.id)).entries.filter(
      (entry) => entry.kind === "advance",
    );
    expect(advanceEntries.map((entry) => entry.ref).sort()).toEqual([offered, accepted].sort());
    for (const entry of advanceEntries) {
      if (entry.kind !== "advance") throw new Error("fixture broke");
      expect(entry.doneSlot).toBeNull();
      const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, entry.ref));
      expect(entry.state).toBe(row?.state);
      // The waiting key is the state entry itself (the ADVANCE_WAITING_SINCE ELSE branch).
      expect(entry.waitingSince.getTime()).toBe(row?.stateChangedAt.getTime());
    }
    expect(refs((await page(hoshino.id)).entries).map((e) => e.ref)).not.toContain(fresh);
    expect(refs((await page(hoshino.id)).entries).map((e) => e.ref)).not.toContain(declined);
    // The badge and detail read ride the same shared predicate.
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(2);
    const detail = await getEmployerDecisionDetail(t.db, context(), {
      viewerPersonId: hoshino.id,
      kind: "advance",
      ref: offered,
    });
    expect(detail?.kind).toBe("advance");
  });

  it("sorts a stalled nudge BEHIND newer decisions: its waiting key is the past state entry, so the page leads with the fresh arrival", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const stalled = await seedStalledCandidacy({
      personId: taro.id,
      jobId,
      to: "offered",
      stalledDays: 15,
    });
    // A decision arriving today — real now(), later than the backdated stall.
    const fresh = await seedAdvanceDecision({
      personId: hanako.id,
      jobId,
      waitingSince: new Date(),
    });
    expect(refs((await page(hoshino.id)).entries)).toEqual([
      { kind: "advance", ref: fresh },
      { kind: "advance", ref: stalled },
    ]);
  });

  it("an undecided confirmed slot suppresses the seat — recording the interview pair comes first", async () => {
    const jobId = await seedJob({ owners: [hoshino.id] });
    const candidacyId = await seedStalledCandidacy({
      personId: taro.id,
      jobId,
      to: "offered",
      stalledDays: 15,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId,
      startsAt: daysFromNow(3),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect((await page(hoshino.id)).entries).toEqual([]);
    expect(await countOpenDecisionsFor(t.db, context(), hoshino.id)).toBe(0);
  });
});

describe("assignee-only jobs across the queue (ADR-0149)", () => {
  /** Confidential job owned by memberA, its one assignee. */
  async function seedConfidentialJob(): Promise<string> {
    const jobId = await seedJob({ title: "Private executive replacement", owners: [memberA.id] });
    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: memberA.id,
    });
    return jobId;
  }

  it("reply: the thread-assignee leg vanishes for a non-assignee assignee while the room decision zone keeps the entry", async () => {
    const jobId = await seedConfidentialJob();
    const threadId = await seedReplyDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(3),
      employerId: memberA.id,
    });
    // Assign the chat to Sato without granting access to the confidential job.
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId,
        patch: { assigneePersonId: sato.id },
      },
      staffInboxViewer(memberA.id),
    );
    expect((await page(sato.id)).entries).toEqual([]);
    expect(await countOpenDecisionsFor(t.db, context(), sato.id)).toBe(0);

    // Sato is no longer a resolvable addressee for this thread at
    // all — the assignee resolution intersects the confidential job's own
    // assignees, so the entry is UNROUTABLE and the module's standing rule
    // drops addressee-less entries. Identical to the state an evaluator
    // assignee already reaches; the room stays routing-free (it drops the
    // entry for everyone, not per viewer), and the board still counts the
    // wait through `unroutableCount`.
    expect(refs((await listEmployerDecisionsForJob(t.db, context(), { jobId })).entries)).toEqual(
      [],
    );

    // Re-assigning to one of the job's OWN assignees restores it — the drop is
    // about routability, not about the room losing sight of the job.
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { assigneePersonId: memberA.id } },
      staffInboxViewer(memberA.id),
    );
    expect(refs((await listEmployerDecisionsForJob(t.db, context(), { jobId })).entries)).toEqual([
      { kind: "reply", ref: threadId },
    ]);

    // A non-job (subject-less) thread assigned to sato keeps routing —
    // the gate is job-subject-only.
    const personThread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      participants: [
        { personId: taro.id, role: "candidate" },
        { personId: sato.id, role: "employer" },
      ],
    });
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: personThread.id,
        senderPersonId: taro.id,
        body: "A request without a subject.",
      },
      "candidate",
    );
    await saveThreadWorkstate(
      t.db,
      context(),
      {
        threadId: personThread.id,
        patch: { assigneePersonId: sato.id },
      },
      fixtureWriter(),
    );
    expect(refs((await page(sato.id)).entries)).toEqual([{ kind: "reply", ref: personThread.id }]);
  });

  it("administrator fallback gives the same routing and visibility for badges and lists", async () => {
    // The drift this pins: the reply arm's ROUTING predicate has an escheat
    // arm, so the badge counts an orphaned confidential job's reply for the
    // admin who took it over. If the ADDRESSEE resolution lacked that arm, the
    // page would drop the very row the badge counted — the disagreement
    // `countsSelect` declares structurally impossible.
    const jobId = await seedConfidentialJob();
    const threadId = await seedReplyDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(3),
      employerId: memberA.id,
    });
    const admin = await seedMember("Akira Admin", "admin");
    // Every assignee leaves: escheat opens and the admin takes the thread.
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, memberA.id),
        ),
      );
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { assigneePersonId: admin.id } },
      staffInboxViewer(admin.id),
    );

    expect(await countOpenDecisionsFor(t.db, context(), admin.id)).toBe(1);
    expect(refs((await page(admin.id)).entries)).toEqual([{ kind: "reply", ref: threadId }]);
  });

  it("replies assigned to invisible staff count as pending in the room but stay off the list", async () => {
    // A reply that is on nobody's list still counts toward the job's total.
    const jobId = await seedConfidentialJob();
    const threadId = await seedReplyDecision({
      personId: taro.id,
      jobId,
      waitingSince: at(3),
      employerId: memberA.id,
    });
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { assigneePersonId: sato.id } },
      staffInboxViewer(memberA.id),
    );

    expect(await countOpenDecisionsForJob(t.db, context(), jobId)).toBe(1);
    expect((await listEmployerDecisionsForJob(t.db, context(), { jobId })).entries).toEqual([]);
    expect(
      (
        await withTransaction(t.db, (tx) => openDecisionAggregatesByJob(tx, context(), new Date()))
      ).get(jobId),
    ).toMatchObject({ count: 1, unroutableCount: 1 });
  });

  it("detail: a non-assignee viewer reads null (byte-identical to nonexistent); the evaluate arm stays visible to its invited evaluator, its requester and an admin, never to a member outside the job", async () => {
    const jobId = await seedConfidentialJob();
    const candidacyRef = await seedAdvanceDecision({
      personId: hanako.id,
      jobId,
      waitingSince: at(4),
    });

    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: sato.id,
        kind: "advance",
        ref: candidacyRef,
      }),
    ).toBeNull();
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: memberA.id,
        kind: "advance",
        ref: candidacyRef,
      }),
    ).not.toBeNull();

    // The invitation exception: an evaluation request on the confidential
    // job stays readable by its evaluator (the request IS the disclosure).
    const evaluationRef = await seedEvaluateDecision({
      evaluatorId: eve.id,
      jobId,
      waitingSince: at(5),
      requesterId: memberA.id,
    });
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: eve.id,
        kind: "evaluate",
        ref: evaluationRef,
      }),
    ).not.toBeNull();
    // The request ledger's own read rule beside it: the requester (an
    // assignee here) and an admin outside the job read the request, and a
    // member outside the job reads what the ledger read gives them — nothing.
    for (const [viewer, reads] of [
      [memberA, true],
      [sato, true],
      [hoshino, false],
    ] as const) {
      const detail = await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: viewer.id,
        kind: "evaluate",
        ref: evaluationRef,
      });
      expect(detail !== null, viewer.name ?? viewer.id).toBe(reads);
      expect(
        (await getEvaluationRequest(t.db, context(), {
          requestId: evaluationRef,
          viewerPersonId: viewer.id,
        })) !== undefined,
      ).toBe(reads);
    }

    // Two doors the job's visibility does not open. A member outside the job
    // may be the one asked: they read the request addressed to them, and a
    // second member outside the job still reads nothing.
    const memberRef = await seedEvaluateDecision({
      evaluatorId: hoshino.id,
      jobId,
      waitingSince: at(6),
      requesterId: memberA.id,
      personIds: [hanako.id],
    });
    const evaluateDetail = (viewer: Person, ref: string) =>
      getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: viewer.id,
        kind: "evaluate",
        ref,
      });
    expect(await evaluateDetail(hoshino, memberRef)).not.toBeNull();
    expect(await evaluateDetail(memberB, memberRef)).toBeNull();
    // And the requester keeps the request after leaving the job: the job's
    // own decision is gone for them, the request they filed is not.
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: memberA.id,
      people: { owners: [memberB.id], interviewers: [] },
    });
    expect(
      await getEmployerDecisionDetail(t.db, context(), {
        viewerPersonId: memberA.id,
        kind: "advance",
        ref: candidacyRef,
      }),
    ).toBeNull();
    expect(await evaluateDetail(memberA, evaluationRef)).not.toBeNull();
  });

  it("hides completed selection records for restricted jobs from non-assignees", async () => {
    const jobId = await seedConfidentialJob();
    // A member-actor transition on the confidential job — the record arm.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: memberA.subjectToken,
    });

    const forAssignee = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: memberA.id,
    });
    expect(forAssignee.entries.map((entry) => entry.recordType)).toEqual(["advance"]);
    expect(forAssignee.total).toBe(1);

    const forStranger = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: sato.id,
    });
    expect(forStranger.entries).toEqual([]);
    // The count cannot leak what the fold hides.
    expect(forStranger.total).toBe(0);
  });
});

describe("docAspectCount availability", () => {
  it("only applied entries count screening criteria and missing definitions or interviewing entries yield zero", async () => {
    const day = 86_400_000;
    const jobId = await seedJob({ owners: [hoshino.id] });
    const bareJobId = await seedJob({ owners: [hoshino.id], title: "No Form Job" });
    await t.db.insert(jobEvaluationForms).values({
      jobId,
      organizationId,
      aspects: {
        doc: [
          {
            type: "choice",
            label: "Screening impression",
            required: true,
            options: ["Want to meet", "Decline"],
          },
          { type: "text", label: "Screening feedback", required: false },
        ],
        // The interview lane never counts into the doc steer.
        interview: [
          {
            type: "choice",
            label: "Design rationale",
            required: true,
            options: ["Clear", "Needs support"],
          },
        ],
      },
    });
    const appliedRef = await seedAdvanceDecision({
      personId: taro.id,
      jobId,
      waitingSince: new Date(Date.now() - day),
    });
    const bareRef = await seedAdvanceDecision({
      personId: hanako.id,
      jobId: bareJobId,
      waitingSince: new Date(Date.now() - 2 * day),
    });
    const interviewingRef = await seedAdvanceDecision({
      personId: await seedPerson("Saburo Interview").then((p) => p.id),
      jobId,
      waitingSince: new Date(Date.now() - 3 * day),
      to: "interviewing",
    });

    const result = await page(hoshino.id, { limit: 10 });
    const byRef = new Map(
      result.entries.flatMap((entry) => (entry.kind === "advance" ? [[entry.ref, entry]] : [])),
    );
    expect(byRef.get(appliedRef)?.docAspectCount).toBe(2);
    expect(byRef.get(bareRef)?.docAspectCount).toBe(0);
    expect(byRef.get(interviewingRef)?.docAspectCount).toBe(0);

    // The detail read, which lays no addressee predicate, supplies the same fact.
    const detail = await getEmployerDecisionDetail(t.db, context(), {
      kind: "advance",
      ref: appliedRef,
      viewerPersonId: hoshino.id,
    });
    expect(detail?.kind === "advance" ? detail.docAspectCount : null).toBe(2);
  });
});
