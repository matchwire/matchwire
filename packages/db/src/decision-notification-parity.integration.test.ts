import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { staffRecordViewer } from "./person-record-visibility";
import { oneNotificationChannel } from "@matchwire/edition/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishCandidacyTransitionNotifications, transitionCandidacy } from "./candidacies";
import { listCandidateDecisionsPage } from "./candidate-decisions";
import { publishConversionNudgeNotifications } from "./conversion-nudge-notifications";
import { answerAgreement, recordAgreement } from "./agreements";
import {
  countOpenDecisionsFor,
  getEmployerDecisionDetail,
  listEmployerDecisionsForJob,
  listEmployerDecisionsPage,
} from "./decision-queue";
import { createEmailChannel } from "./email-channel";
import { answerProposal, proposeJobs, recordInterest } from "./interests";
import { publishInterviewCompletionNotifications } from "./interview-completion-notifications";
import { publishInterviewSlotNudges } from "./interview-slot-nudges";
import {
  confirmInterviewSlot,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
  publishInterviewCancelledToStaff,
  publishSlotResponseNotification,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
  respondToInterviewSlot,
} from "./interview-slots";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { declineMaterialRequest } from "./material-requests";
import { openThread, postMessage, publishMessageNotifications } from "./messaging";
import { inAppChannel } from "./notifications";
import { requestProposal } from "./proposal-requests";
import { createPushChannel } from "./push-channel";
import { registerPushSubscription } from "./push-subscriptions";
import {
  agreements,
  candidacies,
  candidateAuthUsers,
  interviewSlots,
  jobs,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  threads,
  threadTopics,
} from "./schema";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { staffInboxViewer } from "./employer-inbox";
import { saveThreadWorkstate } from "./thread-workstates";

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

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

let t: TestDb;
let organizationId: string;
/** Full-staff owner #1. */
let hoshino: Person;
/** Full-staff owner #2. */
let sato: Person;
/** Full-staff member — the thread-assignee case. */
let akira: Person;
/** The evaluator seat, excluded from full-staff routing. */
let eve: Person;
/** Candidate persons (no org membership). */
let taro: Person;
let hanako: Person;
/** The seeded job, owned by hoshino + sato. */
let jobId: string;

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
    await t.db.insert(organizations).values({ name: "Parity Ltd." }).returning(),
  ).id;
  // Hoshino owns the jobs and administers the organization: the
  // pitch in an ownerless-job fixture needs the company's voice, and an admin
  // routes nothing, so every addressee assertion below stands.
  hoshino = await seedMember("Hajime Hoshino", "admin");
  sato = await seedMember("Minoru Sato", "member");
  // Akira records agreed terms without owning any job: an admin holds the
  // company's voice and routes nothing, so the owner-addressed
  // assertions stand.
  akira = await seedMember("Akira Assignee", "admin");
  eve = await seedMember("Yoriko Reviewer", "evaluator");
  taro = await seedPerson("Taro Candidate");
  hanako = await seedPerson("Hana Candidate");
  jobId = await seedJob({ owners: [hoshino.id, sato.id] });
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

async function seedJob(overrides: { owners?: string[]; title?: string } = {}): Promise<string> {
  const title = overrides.title ?? "Founding Engineer";
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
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
    await saveJobPeople(t.db, context(), {
      jobId: id,
      actorPersonId: null,
      people: { owners: overrides.owners, interviewers: [] },
    });
  }
  return id;
}

/** A job-subject thread: candidate + one employer participant (the scout shape). */
async function seedThread(
  input: { jobRef?: string | null; employerId?: string; candidateId?: string } = {},
) {
  const subject =
    input.jobRef === null ? undefined : { kind: "job" as const, ref: input.jobRef ?? jobId };
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    ...(subject === undefined ? {} : { subject }),
    participants: [
      { personId: input.candidateId ?? taro.id, role: "candidate" },
      { personId: input.employerId ?? hoshino.id, role: "employer" },
    ],
  });
  // The employer's pitch — the thread's first message; every message (the
  // opener included) classifies as message_received (ADR-0142).
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: input.employerId ?? hoshino.id,
      body: "Would you like to talk?",
    },
    "employer",
  );
  return thread;
}

async function candidateReply(
  threadId: string,
  body = "Thank you.",
  senderPersonId: string = taro.id,
) {
  return await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId,
      senderPersonId,
      body,
    },
    "candidate",
  );
}

/** The stored side of each delivery for one dedupe key, by recipient token. */
async function sidesOf(dedupeKey: string): Promise<Record<string, string | null>> {
  const rows = await t.db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      addressedTo: notificationDeliveries.addressedTo,
    })
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.dedupeKey, dedupeKey));
  return Object.fromEntries(rows.map((row) => [row.recipientToken, row.addressedTo]));
}

/** Delivery recipient tokens for one dedupe key (sorted for set comparison). */
async function recipientsOf(dedupeKey: string): Promise<string[]> {
  const rows = await t.db
    .select({ recipientToken: notificationDeliveries.recipientToken })
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.dedupeKey, dedupeKey));
  return rows.map((row) => row.recipientToken).sort();
}

/** The queue's addressees for one (kind, ref), projected to subject tokens. */
async function decisionAddresseeTokens(
  kind: "reply" | "advance" | "schedule",
  ref: string,
  forJobId: string = jobId,
): Promise<string[]> {
  const { entries } = await listEmployerDecisionsForJob(t.db, context(), { jobId: forJobId });
  const entry = entries.find((decision) => decision.kind === kind && decision.ref === ref);
  if (entry === undefined) return [];
  const tokens: string[] = [];
  for (const addressee of entry.addressees) {
    const [person] = await t.db.select().from(persons).where(eq(persons.id, addressee.personId));
    if (person !== undefined) tokens.push(person.subjectToken);
  }
  return tokens.sort();
}

describe("reply notification and decision-addressee parity", () => {
  it("excludes former assignments on restricted jobs from notifications and visible recipients without owner fallback", async () => {
    // hoshino is the job's only assignee; akira is full staff but NOT one.
    const confidential = await seedJob({
      title: "Private executive replacement",
      owners: [hoshino.id],
    });
    const thread = await seedThread({ jobRef: confidential, employerId: hoshino.id });
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: thread.id, patch: { assigneePersonId: akira.id } },
      staffInboxViewer(hoshino.id),
    );

    // Measured BEFORE the flag: akira really is the routed recipient today, so
    // the empty set afterwards is concealment rather than a fixture that never
    // routed anywhere.
    const before = await candidateReply(thread.id, "Reply before flag.");
    expect(await recipientsOf(`message:${before.message.id}`)).toEqual([akira.subjectToken]);
    expect(await decisionAddresseeTokens("reply", thread.id, confidential)).toEqual([
      akira.subjectToken,
    ]);

    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidential,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });

    const posted = await candidateReply(thread.id, "Reply after flag.");
    expect(posted.notificationsPublished).toBe(true);
    // Unroutable — NOT a fallback to hoshino. The reply arm never re-routes an
    // assigned thread, and falling back would hand a hidden job's reply to the
    // owner set the flag exists to shrink.
    expect(posted.notifications).toEqual([]);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    // AC14: the parity equation still holds — the notification recipient set
    // and the queue's displayed addressees move together, because both read
    // `threadAssigneesByThread`.
    expect(await decisionAddresseeTokens("reply", thread.id, confidential)).toEqual([]);
  });

  it("an unroutable job without owners or assignee produces zero notifications like its dropped queue entry", async () => {
    const ownerlessJob = await seedJob({ title: "Ownerless Role" });
    const thread = await seedThread({ jobRef: ownerlessJob });
    const posted = await candidateReply(thread.id);

    expect(posted.notificationsPublished).toBe(true);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    const { entries } = await listEmployerDecisionsForJob(t.db, context(), {
      jobId: ownerlessJob,
    });
    expect(entries.filter((decision) => decision.kind === "reply")).toEqual([]);
  });

  it("routes employer messages (the opener included) to the candidate and preserves recipients on reissue", async () => {
    const thread = await seedThread();
    const pitch = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "message_received"));
    expect(pitch).toHaveLength(1);
    expect(first(pitch).recipientToken).toBe(taro.subjectToken);
    expect(first(pitch).subjectKind).toBe("thread");

    const employerReply = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: hoshino.id,
        body: "I look forward to your reply.",
      },
      "employer",
    );
    expect(await recipientsOf(`message:${employerReply.message.id}`)).toEqual([taro.subjectToken]);

    // Same function on the re-issue path: re-publishing a candidate reply dedupes against the
    // predicate-routed rows.
    const candidatePost = await candidateReply(thread.id, "I will consider it.");
    const reissued = await publishMessageNotifications(t.db, candidatePost.message.id);
    expect(reissued.map((entry) => entry.status).sort()).toEqual(["deduplicated", "deduplicated"]);
    expect(await recipientsOf(`message:${candidatePost.message.id}`)).toEqual(
      [hoshino.subjectToken, sato.subjectToken].sort(),
    );
  });
});

describe("advance notification and decision-addressee parity", () => {
  it("interviewing transition fires NO advance leg before the interview happens (the queue has no entry either); the completion scan fires candidacy_advance_pending == the queue's advance addressees; re-scan dedupes", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    const step = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    expect(step.notificationsPublished).toBe(true);

    // The candidate leg still rides the SAME transition with its own key…
    expect(await recipientsOf(step.transition.id)).toEqual([taro.subjectToken]);
    // …but the advance leg is silent, in parity with the (empty) queue: the
    // post-interview judgment does not exist until the interview happened.
    expect(await recipientsOf(`advance:${step.transition.id}`)).toEqual([]);
    expect(await decisionAddresseeTokens("advance", candidacy.id)).toEqual([]);
    // The transition re-issue path re-publishes only the candidate leg.
    const reissued = await publishCandidacyTransitionNotifications(
      t.db,
      context(),
      step.transition.id,
    );
    expect(reissued.map((entry) => entry.status)).toEqual(["deduplicated"]);

    // The interview happens (a confirmed slot whose start passed): the
    // periodic scan owns the fire, keyed on the SLOT, == the queue addressees.
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    const notified = await recipientsOf(`advance:${slot.id}`);
    expect(notified).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await decisionAddresseeTokens("advance", candidacy.id)).toEqual(notified);
    // The completion ping reaches BOTH sides (candidate + owners), one key.
    expect(await recipientsOf(`interview_completed:${slot.id}`)).toEqual(
      [taro.subjectToken, hoshino.subjectToken, sato.subjectToken].sort(),
    );
    // Each row keeps the side it was addressed to.
    expect(await sidesOf(`interview_completed:${slot.id}`)).toEqual({
      [taro.subjectToken]: "candidate",
      [hoshino.subjectToken]: "staff",
      [sato.subjectToken]: "staff",
    });
    expect(await sidesOf(`advance:${slot.id}`)).toEqual({
      [hoshino.subjectToken]: "staff",
      [sato.subjectToken]: "staff",
    });

    // A re-scan re-publishes nothing (the dedupe ledger absorbs the replay).
    const second = await publishInterviewCompletionNotifications(t.db);
    expect(second.scanned).toBe(1);
    expect(second.published).toBe(0);
  });

  it("the scan fires NOTHING mid-interview: 5 minutes after the start reads scanned=0/published=0/filed=0, one past the default effective end it fires (injectable now)", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    // Inside the interview (started, no ends_at → effective end = +60min).
    const mid = await publishInterviewCompletionNotifications(t.db, {
      now: () => new Date(slot.startsAt.getTime() + 5 * 60_000),
    });
    expect(mid).toEqual({ scanned: 0, published: 0, filed: 0 });
    expect(await recipientsOf(`interview_completed:${slot.id}`)).toEqual([]);
    expect(await recipientsOf(`advance:${slot.id}`)).toEqual([]);

    // One minute past the default effective end: completion, advance, and the evaluation requests
    // all fire.
    const done = await publishInterviewCompletionNotifications(t.db, {
      now: () => new Date(slot.startsAt.getTime() + 61 * 60_000),
    });
    expect(done.scanned).toBe(1);
    expect(done.published).toBeGreaterThan(0);
    expect(done.filed).toBeGreaterThan(0);
    expect((await recipientsOf(`interview_completed:${slot.id}`)).length).toBeGreaterThan(0);
  });

  it("ends_at wins over the default in BOTH directions on the scan", async () => {
    const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    // Shorter than the default: ends_at passed while starts_at + 60min is ahead.
    const early = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: early.candidacy.id,
      to: "interviewing",
    });
    const earlySlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: early.candidacy.id,
      startsAt: minutesFromNow(-30),
      endsAt: minutesFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: earlySlot.id });
    // Longer than the default: starts_at + 60min long passed, ends_at ahead.
    const late = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: late.candidacy.id,
      to: "interviewing",
    });
    const lateSlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: late.candidacy.id,
      startsAt: daysFromNow(-1),
      endsAt: minutesFromNow(10),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: lateSlot.id });

    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect((await recipientsOf(`interview_completed:${earlySlot.id}`)).length).toBeGreaterThan(0);
    expect(await recipientsOf(`interview_completed:${lateSlot.id}`)).toEqual([]);
    expect(await recipientsOf(`advance:${lateSlot.id}`)).toEqual([]);
  });

  it("the scan set is the OPEN PAIR with no time cliff: a month-old completed interview still fires (at-least-once), and a fully recorded pair leaves the set", async () => {
    const aged = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: aged.candidacy.id,
      to: "interviewing",
    });
    const agedSlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: aged.candidacy.id,
      startsAt: daysFromNow(-30),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: agedSlot.id });
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect((await recipientsOf(`interview_completed:${agedSlot.id}`)).length).toBeGreaterThan(0);

    await recordCandidateInterviewVerdict(t.db, {
      personId: taro.id,
      slotId: agedSlot.id,
      verdict: "continue",
    });
    await recordInterviewVerdict(t.db, context(), { slotId: agedSlot.id, verdict: "passed" });
    const after = await publishInterviewCompletionNotifications(t.db);
    expect(after.scanned).toBe(0);
  });

  it("completion skips terminal candidacies and settled employer verdicts while preserving the pre-offer notification guard", async () => {
    // Withdrawn before the scan: nothing fires at all.
    const withdrawn = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: withdrawn.candidacy.id,
      to: "interviewing",
    });
    const withdrawnSlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: withdrawn.candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: withdrawnSlot.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: withdrawn.candidacy.id,
      to: "withdrawn",
      actorToken: taro.subjectToken,
    });

    // Employer verdict (passed) before the scan: the advance seat is consumed,
    // so only the completion ping fires.
    const passed = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: passed.candidacy.id,
      to: "interviewing",
    });
    const passedSlot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: passed.candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: passedSlot.id });
    await recordInterviewVerdict(t.db, context(), { slotId: passedSlot.id, verdict: "passed" });

    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect(await recipientsOf(`interview_completed:${withdrawnSlot.id}`)).toEqual([]);
    expect(await recipientsOf(`advance:${withdrawnSlot.id}`)).toEqual([]);
    expect(await recipientsOf(`interview_completed:${passedSlot.id}`)).toEqual(
      [hanako.subjectToken, hoshino.subjectToken, sato.subjectToken].sort(),
    );
    expect(await recipientsOf(`advance:${passedSlot.id}`)).toEqual([]);
  });

  it("the first interview on an applied record (no interviewing stamp): the completion scan fires candidacy_advance_pending == the queue's advance addressees; a later interviewing stamp fires no transition-driven advance leg", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    const notified = await recipientsOf(`advance:${slot.id}`);
    expect(notified).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await decisionAddresseeTokens("advance", candidacy.id)).toEqual(notified);
    expect(await recipientsOf(`interview_completed:${slot.id}`)).toEqual(
      [taro.subjectToken, hoshino.subjectToken, sato.subjectToken].sort(),
    );

    // The employer stamps interviewing afterwards: the candidacy was already
    // in the advance set, so the transition fires the candidate's stage
    // ping only — no second candidacy_advance_pending under any key.
    const step = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    expect(await recipientsOf(step.transition.id)).toEqual([taro.subjectToken]);
    expect(await recipientsOf(`advance:${step.transition.id}`)).toEqual([]);
    const advanceRows = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "candidacy_advance_pending"));
    expect(advanceRows.map((row) => row.dedupeKey)).toEqual([
      `advance:${slot.id}`,
      `advance:${slot.id}`,
    ]);
    // The queue still names the same addressees on the same seat.
    expect(await decisionAddresseeTokens("advance", candidacy.id)).toEqual(notified);
  });

  it("screening_passed is outside the advance supply set and fires no candidacy_advance_pending", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    const advanceRows = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "candidacy_advance_pending"));
    expect(advanceRows).toEqual([]);
  });
});

describe("conversion-nudge notification and decision-addressee parity", () => {
  /** Walk taro's candidacy to `offered` through the choke transitions. */
  async function seedOfferedCandidacy(): Promise<{ candidacyId: string; transitionIds: string[] }> {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    const transitionIds: string[] = [];
    for (const to of ["screening_passed", "interviewing", "offered"] as const) {
      const step = await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to,
        actorToken: hoshino.subjectToken,
      });
      transitionIds.push(step.transition.id);
    }
    return { candidacyId: candidacy.id, transitionIds };
  }

  async function ageStall(candidacyId: string, days: number): Promise<void> {
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) })
      .where(eq(candidacies.id, candidacyId));
  }

  it("the offered transition fires NO transition-driven advance leg (the queue has no entry either); the stalled scan fires candidacy_advance_pending == the queue's advance addressees; re-scan dedupes", async () => {
    const { candidacyId, transitionIds } = await seedOfferedCandidacy();
    const offeredTransition = transitionIds.at(-1);
    if (offeredTransition === undefined) throw new Error("fixture broke");

    // At transition time the stall threshold is unreachable: the transition-
    // driven leg is silent and the queue is empty, in parity.
    expect(await recipientsOf(`advance:${offeredTransition}`)).toEqual([]);
    expect(await decisionAddresseeTokens("advance", candidacyId)).toEqual([]);
    const early = await publishConversionNudgeNotifications(t.db);
    expect(early.scanned).toBe(0);

    // Past the threshold, the periodic scan owns the fire — keyed per state
    // entry, recipients == the queue's advance addressees, from one seed.
    await ageStall(candidacyId, 15);
    const scan = await publishConversionNudgeNotifications(t.db);
    expect(scan.scanned).toBe(1);
    const notified = await recipientsOf(`advance:${candidacyId}:offered`);
    expect(notified).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await decisionAddresseeTokens("advance", candidacyId)).toEqual(notified);

    // A re-scan re-publishes nothing (the dedupe ledger absorbs the replay).
    const second = await publishConversionNudgeNotifications(t.db);
    expect(second.scanned).toBe(1);
    expect(second.published).toBe(0);
  });

  it("a later accepted stall is a NEW state entry: one more notification under its own key, and recording the hire empties the set", async () => {
    const { candidacyId } = await seedOfferedCandidacy();
    await ageStall(candidacyId, 15);
    await publishConversionNudgeNotifications(t.db);

    // Accepting the offer ends the stall.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId,
      to: "accepted",
      actorToken: hoshino.subjectToken,
    });
    expect((await publishConversionNudgeNotifications(t.db)).scanned).toBe(0);

    // The accepted stall is a new milestone: exactly one more ping, own key.
    await ageStall(candidacyId, 15);
    const scan = await publishConversionNudgeNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect(await recipientsOf(`advance:${candidacyId}:accepted`)).toEqual(
      [hoshino.subjectToken, sato.subjectToken].sort(),
    );
    expect(await sidesOf(`advance:${candidacyId}:accepted`)).toEqual({
      [hoshino.subjectToken]: "staff",
      [sato.subjectToken]: "staff",
    });
    expect(await decisionAddresseeTokens("advance", candidacyId)).toEqual(
      [hoshino.subjectToken, sato.subjectToken].sort(),
    );

    // Recording the conversion removes seat and supply together (parity).
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId,
      to: "converted",
      actorToken: hoshino.subjectToken,
      // clock-free: the employment start date is stored without comparison to the real clock
      employment: { startDate: "2026-09-01" },
    });
    expect(await decisionAddresseeTokens("advance", candidacyId)).toEqual([]);
    expect((await publishConversionNudgeNotifications(t.db)).scanned).toBe(0);
  });
});

describe("schedule notification and decision-addressee parity", () => {
  async function seedProposedSlot() {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(14),
    });
    return { candidacy, slot };
  }

  it("accepted response: interview_slot_responded recipients == the queue's schedule addressees, from one seed; re-issue dedupes", async () => {
    const { candidacy, slot } = await seedProposedSlot();
    const responded = await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: slot.id,
      response: "accepted",
    });
    expect(responded.respondedAt).not.toBeNull();
    const dedupeKey = `${slot.id}:response:${responded.respondedAt?.toISOString()}`;

    const notified = await recipientsOf(dedupeKey);
    expect(notified).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await decisionAddresseeTokens("schedule", candidacy.id)).toEqual(notified);

    const reissued = await publishSlotResponseNotification(t.db, context(), slot.id);
    expect(reissued.map((entry) => entry.status)).toEqual(["deduplicated", "deduplicated"]);
    expect(await recipientsOf(dedupeKey)).toEqual(notified);
  });

  it("a declined response also signals, and a re-press creates a new respondedAt event", async () => {
    const { slot } = await seedProposedSlot();
    const declined = await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: slot.id,
      response: "declined",
    });
    const declinedKey = `${slot.id}:response:${declined.respondedAt?.toISOString()}`;
    expect(await recipientsOf(declinedKey)).toEqual(
      [hoshino.subjectToken, sato.subjectToken].sort(),
    );

    const repressed = await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: slot.id,
      response: "accepted",
    });
    const repressedKey = `${slot.id}:response:${repressed.respondedAt?.toISOString()}`;
    expect(repressedKey).not.toBe(declinedKey);
    expect(await recipientsOf(repressedKey)).toEqual(
      [hoshino.subjectToken, sato.subjectToken].sort(),
    );
  });
});

describe("the missing schedule card and cancellation notification share recipients", () => {
  it("candidate's cancellation: interview_cancelled's staff recipients == the no-schedule decision's addressees, from one seed; re-issue dedupes", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: hoshino.subjectToken,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(7),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id, actorPersonId: hoshino.id });
    await t.db
      .update(interviewSlots)
      .set({
        status: "cancelled",
        cancelledAt: new Date(),
        cancelledBy: "candidate",
        cancelledByPersonId: null,
        candidateAvailabilityNote: "Weekday evenings only",
      })
      .where(eq(interviewSlots.id, slot.id));
    await publishInterviewCancelledToStaff(t.db, context(), slot.id);

    const notified = await recipientsOf(`${slot.id}:cancelled:staff`);
    expect(notified).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await decisionAddresseeTokens("schedule", candidacy.id)).toEqual(notified);

    const reissued = await publishInterviewCancelledToStaff(t.db, context(), slot.id);
    expect(reissued.map((entry) => entry.status)).toEqual(["deduplicated", "deduplicated"]);
  });
});

describe("slot-nudge notification and decision-supply parity", () => {
  const HOUR = 60 * 60 * 1000;
  /** The nudge scan pinned 2h forward, so a slot 25h out sits inside the 24h window and stays freshness-clean. */
  const pinned = { now: () => new Date(Date.now() + 2 * HOUR) };

  /** The refs of the person's slot-arm decisions (the candidacies). */
  async function candidateSlotArmRefs(personId: string): Promise<string[]> {
    const { entries } = await listCandidateDecisionsPage(t.db, { personId });
    return entries
      .filter((decision) => decision.kind === "slot")
      .map((decision) => decision.ref)
      .sort();
  }

  it("the response nudge reaches exactly the person whose candidate slot arm supplies the seat, from one seed", async () => {
    // hanako's candidacy with an unresponded future slot.
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    const candidacySlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() + 25 * HOUR),
    });
    // The scout room: taro's engagement (thread + mutual pair).
    await seedThread();
    await seedEngineExposure(t.db, context(), { personToken: taro.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: hoshino.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: taro.subjectToken,
      jobId,
      occurredAt: new Date(Date.now() - 120_000),
    });
    await recordInterest(t.db, context(), {
      actorToken: taro.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: taro.subjectToken,
      jobId,
      occurredAt: new Date(Date.now() - 60_000),
    });
    const conversationSlot = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId },
      personId: taro.id,
      startsAt: new Date(Date.now() + 25 * HOUR),
    });

    const scan = await publishInterviewSlotNudges(t.db, pinned);
    expect(scan.published).toBe(2);

    // The candidacy-lane nudge reaches hanako, whose slot arm holds the unit…
    expect(await recipientsOf(`interview_slot_response_nudge:${candidacySlot.id}:24h`)).toEqual([
      hanako.subjectToken,
    ]);
    expect(await candidateSlotArmRefs(hanako.id)).toEqual([candidacy.id]);
    // …and the conversation-lane nudge reaches taro, whose slot arm holds the
    // interviews container (the same decision-unit granularity).
    const conversationRecipients = await recipientsOf(
      `interview_slot_response_nudge:${conversationSlot.id}:24h`,
    );
    expect(conversationRecipients).toEqual([taro.subjectToken]);
    expect((await candidateSlotArmRefs(taro.id)).length).toBe(1);
    // Cross-parity: taro's slot arm does not hold hanako's unit.
    expect(await candidateSlotArmRefs(taro.id)).not.toContain(candidacy.id);
  });

  it("the confirmation nudge recipients == the queue's schedule addressees, from one seed", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: hoshino.subjectToken,
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() + 25 * HOUR),
    });
    await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: slot.id,
      response: "accepted",
    });
    // The acceptance freshness guard keys off responded_at: backdate it past
    // the window point so the seed reads as a long-stalled confirmation.
    await t.db
      .update(interviewSlots)
      .set({ respondedAt: new Date(Date.now() - 2 * HOUR) })
      .where(eq(interviewSlots.id, slot.id));

    const scan = await publishInterviewSlotNudges(t.db, pinned);
    expect(scan.published).toBe(2);
    const notified = await recipientsOf(`interview_slot_confirmation_nudge:${slot.id}:24h`);
    expect(notified).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await decisionAddresseeTokens("schedule", candidacy.id)).toEqual(notified);
  });
});

describe("candidacy_stage_changed arm-selected channels (ADR-0147)", () => {
  // Whether the job has a webhook endpoint, as the EE module's channel would
  // read it: the stand-in below participates exactly then.
  let webhookSubscribed = false;
  beforeEach(() => {
    webhookSubscribed = false;
  });

  /** All four channels, with email/push bound to a configured env. */
  function allChannels() {
    return [
      inAppChannel,
      // The EE module's job webhook channel, stood in for by a machine
      // channel under its name that takes every event of a subscribed job.
      oneNotificationChannel({ name: "webhook", participates: async () => webhookSubscribed }),
      createEmailChannel(() => t.db, {
        MW_SMTP_URL: "smtp://mail.example.com",
        MW_SMTP_FROM: "no-reply@example.com",
      }),
      createPushChannel(() => t.db, {
        MW_VAPID_PUBLIC_KEY: "pub",
        MW_VAPID_PRIVATE_KEY: "priv",
        MW_VAPID_SUBJECT: "mailto:ops@example.com",
      }),
    ];
  }

  /** Make the person externally reachable: verified sign-in + push subscription. */
  async function makeReachable(person: Person): Promise<void> {
    await t.db.insert(candidateAuthUsers).values({
      name: person.name,
      email: `cand-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
    });
    await registerPushSubscription(t.db, {
      personId: person.id,
      endpoint: `https://push.example.com/${crypto.randomUUID()}`,
      p256dh: "key-p256dh",
      auth: "key-auth",
    });
  }

  /** The stage_changed delivery channels for one transition id (sorted). */
  async function stageChannelsOf(transitionId: string): Promise<string[]> {
    const rows = await t.db
      .select({ channel: notificationDeliveries.channel })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.dedupeKey, transitionId));
    return rows.map((row) => row.channel).sort();
  }

  it("announcement arms drop email/push while offered/declined keep every channel — for an externally reachable candidate", async () => {
    // A subscribed job: the machine channel takes every kind — webhook must stay full-width.
    webhookSubscribed = true;
    await makeReachable(hanako);
    const channels = allChannels();

    const { candidacy } = await openCandidacyForTest(t.db, { personId: hanako.id, jobId });
    const walk = async (to: "screening_passed" | "interviewing" | "offered") =>
      (
        await transitionCandidacy(
          t.db,
          staffRecordViewer(context()),
          { candidacyId: candidacy.id, to, actorToken: hoshino.subjectToken },
          channels,
        )
      ).transition.id;

    // Progress arms: the announcement class publishes machine channels only.
    expect(await stageChannelsOf(await walk("screening_passed"))).toEqual(["in_app", "webhook"]);
    expect(await stageChannelsOf(await walk("interviewing"))).toEqual(["in_app", "webhook"]);
    // The offer asks a decision — every channel, including email/push.
    expect(await stageChannelsOf(await walk("offered"))).toEqual([
      "email",
      "in_app",
      "push",
      "webhook",
    ]);

    // Acceptance and conversion notify through the app and webhook only.
    const accepted = await transitionCandidacy(
      t.db,
      staffRecordViewer(context()),
      { candidacyId: candidacy.id, to: "accepted", actorToken: hanako.subjectToken },
      channels,
    );
    expect(await stageChannelsOf(accepted.transition.id)).toEqual(["in_app", "webhook"]);
    const converted = await transitionCandidacy(
      t.db,
      staffRecordViewer(context()),
      {
        candidacyId: candidacy.id,
        to: "converted",
        actorToken: hoshino.subjectToken,
        // clock-free: the employment start date is stored without comparison to the real clock
        employment: { startDate: "2026-09-01" },
      },
      channels,
    );
    expect(await stageChannelsOf(converted.transition.id)).toEqual(["in_app", "webhook"]);
  });

  it("declined (the exception arm) keeps email/push; withdrawn (own action) drops them", async () => {
    await makeReachable(taro);
    const channels = allChannels();

    const declinedRun = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    const declined = await transitionCandidacy(
      t.db,
      staffRecordViewer(context()),
      {
        candidacyId: declinedRun.candidacy.id,
        to: "declined",
        actorToken: hoshino.subjectToken,
      },
      channels,
    );
    expect(await stageChannelsOf(declined.transition.id)).toEqual(["email", "in_app", "push"]);

    const secondJobId = await seedJob({ owners: [hoshino.id], title: "Platform Engineer" });
    const withdrawnRun = await openCandidacyForTest(t.db, {
      personId: taro.id,
      jobId: secondJobId,
    });
    const withdrawn = await transitionCandidacy(
      t.db,
      staffRecordViewer(context()),
      {
        candidacyId: withdrawnRun.candidacy.id,
        to: "withdrawn",
        actorToken: taro.subjectToken,
      },
      channels,
    );
    expect(await stageChannelsOf(withdrawn.transition.id)).toEqual(["in_app"]);
  });
});

describe("assignee-only jobs and the full-staff fan-outs (ADR-0149)", () => {
  // `material_request_resolved`'s declaration arm (a resolved ask no standing staff member filed)
  // is a full-staff fan-out, so it observes the intersection (`jobAssigneeRecipientSql`).
  //
  // A declaration row is planted raw at the milestone the reach machinery
  // would generate it at (`requested_by_person_id` NULL — the full-staff
  // audience, not a requester) and the candidate declines it: the resolve
  // verb publishes to the full staff, intersected with the job's assignees
  // only when the job is assignee-only.
  async function resolveDeclaration(targetJobId: string, candidate: Person): Promise<string> {
    const requestId = first(
      await t.db
        .insert(materialRequests)
        .values({
          organizationId,
          jobId: targetJobId,
          personId: candidate.id,
          origin: "declaration",
          kind: "portfolio",
          stage: "match",
          requestedByPersonId: null,
        })
        .returning(),
    ).id;
    await declineMaterialRequest(t.db, { requestId, actorPersonId: candidate.id });
    return `material_request:${requestId}:resolved`;
  }

  it("material_request_resolved intersects the full staff with the job's active assignees; normal jobs keep the org-wide audience", async () => {
    // Only hoshino is on the confidential job — the intersection's one
    // survivor among the three full-staff members (eve is an evaluator and
    // outside the full-staff audience on both jobs).
    const confidentialJob = await seedJob({ owners: [hoshino.id], title: "Private replacement" });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialJob,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });
    expect(await recipientsOf(await resolveDeclaration(confidentialJob, taro))).toEqual([
      hoshino.subjectToken,
    ]);

    expect(await recipientsOf(await resolveDeclaration(jobId, hanako))).toEqual(
      [hoshino.subjectToken, sato.subjectToken, akira.subjectToken].sort(),
    );
  });

  it("an empty intersection writes NO human delivery (the confidential job's resolution stays silent)", async () => {
    // The sole assignee's membership lapses after assignment: no remaining
    // full-staff member is an assignee, so the intersection is empty.
    const confidentialJob = await seedJob({ owners: [hoshino.id], title: "Silent private job" });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialJob,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, hoshino.id),
        ),
      );
    expect(await recipientsOf(await resolveDeclaration(confidentialJob, taro))).toEqual([]);
  });
});

describe("proposal_requested and candidate-originated message_received share recipients", () => {
  // The request opens no seat, so the parity pinned here is between the two
  // NOTIFICATIONS: both read `threadStaffAddressees`, and the queue's reply
  // addressees are the same set's display — one seed, three equal readings.
  async function requestRecipients(threadId: string): Promise<string[]> {
    const request = await requestProposal(t.db, { personId: taro.id, threadId });
    expect(request.notificationsPublished).toBe(true);
    return await recipientsOf(`proposal_request:${request.requestId}`);
  }

  it("no assignee → the request notifies exactly the job owners = the reply's recipients = the queue's reply addressees", async () => {
    const thread = await seedThread();
    const posted = await candidateReply(thread.id);
    expect(posted.notificationsPublished).toBe(true);
    const replied = await recipientsOf(`message:${posted.message.id}`);
    expect(replied).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await requestRecipients(thread.id)).toEqual(replied);
    expect(await decisionAddresseeTokens("reply", thread.id)).toEqual(replied);
  });

  it("full-staff assignee → the assignee alone, on both notifications", async () => {
    const thread = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: thread.id, patch: { assigneePersonId: akira.id } },
      fixtureWriter(),
    );
    const posted = await candidateReply(thread.id);
    const replied = await recipientsOf(`message:${posted.message.id}`);
    expect(replied).toEqual([akira.subjectToken]);
    expect(await requestRecipients(thread.id)).toEqual(replied);
    expect(await decisionAddresseeTokens("reply", thread.id)).toEqual(replied);
  });

  it("an evaluator assignee makes both unroutable without falling back to owners", async () => {
    const thread = await seedThread();
    await saveThreadWorkstate(
      t.db,
      context(),
      { threadId: thread.id, patch: { assigneePersonId: eve.id } },
      fixtureWriter(),
    );
    const posted = await candidateReply(thread.id);
    expect(posted.notificationsPublished).toBe(true);
    expect(posted.notifications).toEqual([]);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    expect(await requestRecipients(thread.id)).toEqual([]);
    expect(await decisionAddresseeTokens("reply", thread.id)).toEqual([]);
  });

  it("an ownerless job without an assignee → zero deliveries on both, like the dropped queue entry", async () => {
    const ownerlessJob = await seedJob({ title: "Ownerless Role" });
    const thread = await seedThread({ jobRef: ownerlessJob });
    const posted = await candidateReply(thread.id);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    expect(await requestRecipients(thread.id)).toEqual([]);
    expect(await decisionAddresseeTokens("reply", thread.id, ownerlessJob)).toEqual([]);
  });
});

describe("routes job-independent chat replies through assignee, previous job owner and agreement recorder", () => {
  // The chat the product really opens: a terms-only proposal answered
  // `interested` — born with the agreed terms as its topic, no job topic ever.
  // `akira` records by default: full staff, and an owner of NO job, so a
  // delivery to akira can only have come through the recorder step.
  async function seedJoblessChat(recorder: Person = akira): Promise<string> {
    await seedEngineExposure(t.db, context(), { personToken: taro.subjectToken, jobId });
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
    return answered.threadId as string;
  }

  async function tokensOf(personIds: string[]): Promise<string[]> {
    const tokens: string[] = [];
    for (const personId of personIds) {
      const [person] = await t.db.select().from(persons).where(eq(persons.id, personId));
      if (person !== undefined) tokens.push(person.subjectToken);
    }
    return tokens.sort();
  }

  /** The reply entry's displayed addressees on `viewer`'s page; `null` = the entry is not on the page. */
  async function pageAddressees(viewer: Person, threadId: string): Promise<string[] | null> {
    const { entries } = await listEmployerDecisionsPage(t.db, context(), {
      personId: viewer.id,
      limit: 50,
    });
    const entry = entries.find(
      (decision) => decision.kind === "reply" && decision.ref === threadId,
    );
    return entry === undefined ? null : await tokensOf(entry.addressees.map((a) => a.personId));
  }

  /** The same entry through the detail read (any organization member may open it); `null` = dropped. */
  async function detailAddressees(viewer: Person, threadId: string): Promise<string[] | null> {
    const entry = await getEmployerDecisionDetail(t.db, context(), {
      kind: "reply",
      ref: threadId,
      viewerPersonId: viewer.id,
    });
    return entry === null ? null : await tokensOf(entry.addressees.map((a) => a.personId));
  }

  async function requestRecipients(threadId: string): Promise<string[]> {
    const request = await requestProposal(t.db, { personId: taro.id, threadId });
    expect(request.notificationsPublished).toBe(true);
    return await recipientsOf(`proposal_request:${request.requestId}`);
  }

  const assign = (threadId: string, assignee: Person) =>
    saveThreadWorkstate(
      t.db,
      context(),
      { threadId, patch: { assigneePersonId: assignee.id } },
      fixtureWriter(),
    );

  it("no assignee → the reply notifies exactly the recorder = the request's recipients = the queue's displayed addressee on the page and in the detail, from one seed", async () => {
    const threadId = await seedJoblessChat();
    const posted = await candidateReply(threadId);
    expect(posted.notificationsPublished).toBe(true);

    const replied = await recipientsOf(`message:${posted.message.id}`);
    expect(replied).toEqual([akira.subjectToken]);
    expect(await requestRecipients(threadId)).toEqual(replied);
    expect(await pageAddressees(akira, threadId)).toEqual(replied);
    // The detail is openable by a colleague too, and names the same one person.
    expect(await detailAddressees(akira, threadId)).toEqual(replied);
    expect(await detailAddressees(sato, threadId)).toEqual(replied);
    // Nobody else's turn — the job owners of the exposure's job included.
    for (const other of [hoshino, sato, eve]) {
      expect(await pageAddressees(other, threadId)).toBeNull();
    }
  });

  it("a full-staff assignee takes the chat over: the assignee alone, the recorder silent", async () => {
    const threadId = await seedJoblessChat();
    await assign(threadId, sato);
    const posted = await candidateReply(threadId);

    const replied = await recipientsOf(`message:${posted.message.id}`);
    expect(replied).toEqual([sato.subjectToken]);
    expect(await requestRecipients(threadId)).toEqual(replied);
    expect(await pageAddressees(sato, threadId)).toEqual(replied);
    expect(await detailAddressees(akira, threadId)).toEqual(replied);
    expect(await pageAddressees(akira, threadId)).toBeNull();
  });

  it("an evaluator assignee makes the chat unroutable — never a fallback to the recorder", async () => {
    const threadId = await seedJoblessChat();
    await assign(threadId, eve);
    const posted = await candidateReply(threadId);

    expect(posted.notificationsPublished).toBe(true);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    expect(await requestRecipients(threadId)).toEqual([]);
    for (const viewer of [akira, eve, hoshino, sato]) {
      expect(await pageAddressees(viewer, threadId)).toBeNull();
    }
    expect(await detailAddressees(akira, threadId)).toBeNull();
  });

  it("a chat that HAD a job topic keeps routing on that job: its owners when the recorder is not one, and nobody when the job has no owner", async () => {
    // Owned job → agreed terms recorded by akira (the chat's employer side, not an owner).
    const owned = await seedThread({ employerId: akira.id });
    const recorded = await recordAgreement(t.db, context(), {
      actorPersonId: akira.id,
      threadId: owned.id,
    });
    await answerAgreement(t.db, {
      personToken: taro.subjectToken,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    const posted = await candidateReply(owned.id);
    const replied = await recipientsOf(`message:${posted.message.id}`);
    expect(replied).toEqual([hoshino.subjectToken, sato.subjectToken].sort());
    expect(await requestRecipients(owned.id)).toEqual(replied);
    expect(await pageAddressees(hoshino, owned.id)).toEqual(replied);
    expect(await pageAddressees(akira, owned.id)).toBeNull();

    // Ownerless job → agreed terms: still nobody, the recorder included.
    // (A second candidate: the first pair's chat above is still open.)
    const ownerlessJob = await seedJob({ title: "Ownerless Role" });
    const ownerless = await seedThread({
      jobRef: ownerlessJob,
      employerId: akira.id,
      candidateId: hanako.id,
    });
    const second = await recordAgreement(t.db, context(), {
      actorPersonId: akira.id,
      threadId: ownerless.id,
    });
    await answerAgreement(t.db, {
      personToken: hanako.subjectToken,
      agreementId: second.agreementId,
      answer: "proceed",
    });
    const silent = await candidateReply(ownerless.id, "Best regards!", hanako.id);
    expect(await recipientsOf(`message:${silent.message.id}`)).toEqual([]);
    expect(await pageAddressees(akira, ownerless.id)).toBeNull();
    expect(await detailAddressees(akira, ownerless.id)).toBeNull();
  });

  it("a topicless chat without an assignee stays nobody's: zero deliveries, nobody's turn", async () => {
    const thread = await seedThread({ jobRef: null, employerId: akira.id });
    const posted = await candidateReply(thread.id);

    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    expect(await requestRecipients(thread.id)).toEqual([]);
    for (const viewer of [akira, hoshino, sato]) {
      expect(await pageAddressees(viewer, thread.id)).toBeNull();
    }
    expect(await detailAddressees(akira, thread.id)).toBeNull();
  });

  const akirasMembership = () =>
    and(eq(orgMemberships.organizationId, organizationId), eq(orgMemberships.personId, akira.id));

  it.each([
    ["left the organization", () => t.db.delete(orgMemberships).where(akirasMembership())],
    [
      "became an evaluator",
      () => t.db.update(orgMemberships).set({ role: "evaluator" }).where(akirasMembership()),
    ],
  ])(
    "a recorder who %s leaves the chat unroutable until somebody is assigned",
    async (_label, demote) => {
      const threadId = await seedJoblessChat();
      // Measured BEFORE: the recorder really is the routed recipient, so the
      // empty set afterwards is the membership change and not a dead fixture.
      const before = await candidateReply(threadId, "Reply before the recorder leaves.");
      expect(await recipientsOf(`message:${before.message.id}`)).toEqual([akira.subjectToken]);

      await demote();
      const posted = await candidateReply(threadId, "Reply after the recorder leaves.");
      expect(posted.notificationsPublished).toBe(true);
      expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
      expect(await requestRecipients(threadId)).toEqual([]);
      for (const viewer of [akira, hoshino, sato]) {
        expect(await pageAddressees(viewer, threadId)).toBeNull();
      }
      expect(await detailAddressees(sato, threadId)).toBeNull();

      // Assigning the chat restores the first step.
      await assign(threadId, sato);
      const restored = await candidateReply(threadId, "Reply after assignment.");
      expect(await recipientsOf(`message:${restored.message.id}`)).toEqual([sato.subjectToken]);
      expect(await pageAddressees(sato, threadId)).toEqual([sato.subjectToken]);
      expect(await detailAddressees(sato, threadId)).toEqual([sato.subjectToken]);
    },
  );

  /**
   * Point a chat on agreed terms at another record, as the one writer of a
   * topic would have left it: the history row and the chat row's copy move
   * together. The queue reads the copy and a line's notification reads the
   * history, so a state with only one of them moved is no state of a chat.
   */
  async function pointChatAtAgreement(threadId: string, agreementId: string): Promise<void> {
    const moved = await t.db
      .update(threadTopics)
      .set({ ref: agreementId })
      .where(and(eq(threadTopics.threadId, threadId), eq(threadTopics.kind, "agreement")))
      .returning({ id: threadTopics.id });
    expect(moved).toHaveLength(1);
    await t.db.update(threads).set({ subjectRef: agreementId }).where(eq(threads.id, threadId));
  }

  it("an agreement of ANOTHER organization never routes, even when its recorder is full staff in both", async () => {
    const threadId = await seedJoblessChat();
    // No writer points a chat at another organization's record; the row is
    // written directly to pin the fragment's own organization equality.
    const elsewhere = first(
      await t.db.insert(organizations).values({ name: "Outside Ltd." }).returning(),
    ).id;
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: elsewhere, personId: akira.id, role: "member" });
    const [foreign] = await t.db
      .insert(agreements)
      .values({
        organizationId: elsewhere,
        personId: taro.id,
        origin: "proposal",
        recordedByPersonId: akira.id,
        recordedAt: new Date(),
        answer: "proceed",
        answeredAt: new Date(),
      })
      .returning({ id: agreements.id });
    await pointChatAtAgreement(threadId, foreign?.id as string);

    const posted = await candidateReply(threadId);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    expect(await pageAddressees(akira, threadId)).toBeNull();
    expect(await detailAddressees(akira, threadId)).toBeNull();
  });

  it("the recorder is the CURRENT topic's agreement's, never an earlier agreement of the same chat", async () => {
    const threadId = await seedJoblessChat();
    // No writer produces this state today, and the test says so rather than
    // pretending otherwise: while a chat's topic is the agreed terms both
    // doors refuse a second record (asserted right here), and the only thing
    // that moves the topic off an agreement is a job mutual, after which the
    // chat has a routing job for good. The rows are written directly to pin
    // WHICH agreement the fragment reads — `threads.subject_ref`, not
    // "some agreement recorded in this chat" — so a later door that lets a
    // colleague re-record inherits the right addressee.
    await expect(
      proposeJobs(t.db, context(), {
        actorToken: sato.subjectToken,
        personToken: taro.subjectToken,
        jobIds: [],
        terms: true,
      }),
    ).rejects.toMatchObject({ reason: "already_proposed" });
    await expect(
      recordAgreement(t.db, context(), { actorPersonId: akira.id, threadId }),
    ).rejects.toMatchObject({ reason: "already_agreed" });

    const [second] = await t.db
      .insert(agreements)
      .values({
        organizationId,
        personId: taro.id,
        threadId,
        origin: "chat",
        recordedByPersonId: sato.id,
        recordedAt: new Date(),
        answer: "proceed",
        answeredAt: new Date(),
      })
      .returning({ id: agreements.id });
    await pointChatAtAgreement(threadId, second?.id as string);

    const posted = await candidateReply(threadId);
    const replied = await recipientsOf(`message:${posted.message.id}`);
    expect(replied).toEqual([sato.subjectToken]);
    expect(await requestRecipients(threadId)).toEqual(replied);
    expect(await pageAddressees(sato, threadId)).toEqual(replied);
    expect(await pageAddressees(akira, threadId)).toBeNull();
  });
  it("hides reply notifications and decisions from an assignee without original job access and skips owner fallback", async () => {
    // hoshino is the job's only assignee; sato is full staff but not one.
    const confidential = await seedJob({
      title: "Private executive replacement",
      owners: [hoshino.id],
    });
    const thread = await seedThread({ jobRef: confidential, employerId: hoshino.id });
    const recorded = await recordAgreement(t.db, context(), {
      actorPersonId: hoshino.id,
      threadId: thread.id,
    });
    await answerAgreement(t.db, {
      personToken: taro.subjectToken,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    await assign(thread.id, sato);

    // Measured BEFORE the flag: sato really is the routed recipient, so the
    // empty set afterwards is the rule rather than a fixture that never routed.
    const before = await candidateReply(thread.id, "Reply before flag.");
    expect(await recipientsOf(`message:${before.message.id}`)).toEqual([sato.subjectToken]);
    expect(await pageAddressees(sato, thread.id)).toEqual([sato.subjectToken]);
    expect(await detailAddressees(sato, thread.id)).toEqual([sato.subjectToken]);
    expect(await countOpenDecisionsFor(t.db, context(), sato.id)).toBe(1);

    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidential,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });

    const posted = await candidateReply(thread.id, "Reply after flag.");
    expect(posted.notificationsPublished).toBe(true);
    expect(await recipientsOf(`message:${posted.message.id}`)).toEqual([]);
    expect(await pageAddressees(sato, thread.id)).toBeNull();
    expect(await detailAddressees(sato, thread.id)).toBeNull();
    // The badge counts what the page lists: the chat is no longer this member's turn.
    expect(await countOpenDecisionsFor(t.db, context(), sato.id)).toBe(0);
    // Unroutable, as on a job topic: the assigned chat is not re-routed to
    // the job's owner, and an entry addressed to nobody is dropped.
    expect(await detailAddressees(hoshino, thread.id)).toBeNull();
    expect(await pageAddressees(hoshino, thread.id)).toBeNull();
  });
});
