import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type OrgMemberRole,
} from "@matchwire/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { getEmployerActivitySummary, listJobFunnelSummaries } from "./analytics";
import { transitionCandidacy } from "./candidacies";
import { withdrawConsent } from "./consent";
import { erasePerson } from "./delete-person";
import { getEmployerDecisionDetail, listEmployerDecidedRecordsPage } from "./decision-queue";
import {
  interviewEvaluationsForSlot,
  listItemEvaluationsForPerson,
  openEvaluationRequestsFor,
  saveEvaluationRequestItemAnswers,
} from "./evaluation-requests";
import { confirmedTimes } from "./interview-busy-times";
import { publishInterviewCompletionNotifications } from "./interview-completion-notifications";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  reproposeInterviewSlots,
} from "./interview-slots";
import { answerProposal, proposeJobs } from "./interests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { agreementSeatRecipientSql, agreementSeatVisibleSql } from "./job-visibility";
import { listMatchDeclinesForPerson, releaseMatchDecline } from "./match-declines";
import { fulfillIdentityRequestByGrant } from "./material-requests";
import { findOpenThreadForPair } from "./messaging";
import { staffRecordViewer } from "./person-record-visibility";
import {
  agreements,
  evaluationRequestItems,
  evaluationRequests,
  jobs,
  matchDeclines,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  threadWorkstates,
} from "./schema";
import { readAgreementSeatAs } from "./seat-staff";
import {
  createTestDb,
  first,
  reachMutualForTest,
  recordingDb,
  seedConversationInterviewSlotForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * A record kept on a seat for agreed terms follows the seat (ADR-0149,
 * ADR-0229): the staff reads of a seat's evaluations, declines and recorded
 * decisions answer a staff member the seat does not exist for exactly as
 * they did before the record was made, and answer the seat's readers in
 * full. The list form of the seat's rule agrees with the keyed one.
 */

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move",
  openToWork: true,
};
const HOUR = 60 * 60 * 1000;
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * HOUR);

let t: TestDb;
let organizationId: string;
const context = () => ({ organizationId });

/** One seat on agreed terms with the records the suite hangs on it. */
interface Seat {
  agreementId: string;
  threadId: string;
  person: Person;
  doneSlotId?: string;
  openRequestId?: string;
  savedRequestId?: string;
  declineId?: string;
}

let owner: Person;
let interviewer: Person;
let secondInterviewer: Person;
/** Records the kept job's terms as its interviewer, then leaves the job's people. */
let leaving: Person;
let outsider: Person;
let admin: Person;
let blind: Person;
let openJobId: string;
let keptJobId: string;
/** Terms agreed in the chat of a job kept to its assignees. */
let kept: Seat;
/** Terms agreed in the chat of a job everyone sees. */
let open: Seat;
/** Terms a proposal started — the chat never had a job. */
let jobless: Seat;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string, role: OrgMemberRole = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(title: string, staff: { owners: string[]; interviewers: string[] }) {
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          contact: { email: "posting@example.com" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), { jobId: id, actorPersonId: null, people: staff });
  return id;
}

/** The pair's chat on `jobId`, then the terms recorded by `recorder` and answered `proceed`. */
async function agreeInChat(name: string, jobId: string, recorder: Person): Promise<Seat> {
  const person = await seedPerson(name);
  await reachMutualForTest(t.db, {
    personId: person.id,
    jobId,
    employerToken: recorder.subjectToken,
  });
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
  if (room === undefined) throw new Error("the mutual did not open the pair's chat");
  const recorded = await recordAgreement(t.db, context(), {
    actorPersonId: recorder.id,
    threadId: room.id,
  });
  await answerAgreement(t.db, {
    personToken: person.subjectToken,
    agreementId: recorded.agreementId,
    answer: "proceed",
  });
  return { agreementId: recorded.agreementId, threadId: room.id, person };
}

/**
 * Hang every kind of record on the seat as `actor`: a confirmed interview
 * later cancelled, a reproposal, a held interview with one saved evaluation
 * and (where the seat has a second interviewer) one still open, a stage
 * move and a reasoned decline.
 */
async function fillSeat(
  seat: Seat,
  actor: Person,
  interviewers: Person[],
  completedHour = -3,
): Promise<void> {
  const propose = (hours: number) =>
    seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId: seat.agreementId },
      personId: seat.person.id,
      startsAt: hoursFromNow(hours),
      endsAt: hoursFromNow(hours + 1),
    });
  const cancelled = await propose(48);
  await confirmInterviewSlot(t.db, context(), { slotId: cancelled.id, actorPersonId: actor.id });
  await cancelInterviewSlot(t.db, context(), { slotId: cancelled.id, actorPersonId: actor.id });
  const candidacyId = cancelled.candidacyId as string;
  await propose(72);
  await reproposeInterviewSlots(t.db, context(), { candidacyId, actorPersonId: actor.id });
  const done = await propose(completedHour);
  await confirmInterviewSlot(t.db, context(), { slotId: done.id, actorPersonId: actor.id });
  await publishInterviewCompletionNotifications(t.db);
  if (interviewers.length === 0) {
    // A chat that never had a job has no interviewer for the scan to ask.
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          agreementId: seat.agreementId,
          evaluatorPersonId: actor.id,
          origin: "interview",
          interviewSlotId: done.id,
        })
        .returning(),
    );
    await t.db
      .insert(evaluationRequestItems)
      .values({ organizationId, requestId: request.id, personId: seat.person.id });
  }
  const evaluators = interviewers.length === 0 ? [actor] : interviewers;
  const requestOf = async (evaluator: Person) =>
    first(
      await t.db
        .select()
        .from(evaluationRequests)
        .where(
          and(
            eq(evaluationRequests.agreementId, seat.agreementId),
            eq(evaluationRequests.evaluatorPersonId, evaluator.id),
          ),
        ),
    ).id;
  const [saving, waiting] = evaluators as [Person, Person | undefined];
  seat.savedRequestId = await requestOf(saving);
  await saveEvaluationRequestItemAnswers(t.db, context(), {
    requestId: seat.savedRequestId,
    personId: seat.person.id,
    actorPersonId: saving.id,
    grade: "A",
    aspectAnswers: [],
    note: "Seat evaluation",
  });
  if (waiting !== undefined) seat.openRequestId = await requestOf(waiting);
  const move = (to: "interviewing" | "declined", extra: Record<string, unknown> = {}) =>
    transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId,
      to,
      actorToken: actor.subjectToken,
      ...extra,
    });
  await move("interviewing");
  await move("declined", {
    decline: { kind: "company_unfit", note: "Cannot proceed with the agreed terms" },
  });
  seat.doneSlotId = done.id;
  seat.declineId = first(
    await t.db.select().from(matchDeclines).where(eq(matchDeclines.agreementId, seat.agreementId)),
  ).id;
}

beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Agreement Ltd." }).returning(),
  ).id;
  owner = await seedMember("Ichiro Job");
  interviewer = await seedMember("Jiro Interview");
  secondInterviewer = await seedMember("Saburo Interview");
  leaving = await seedMember("Record and Leave");
  outsider = await seedMember("Shiro Unassigned");
  admin = await seedMember("Goro Admin", "admin");
  blind = await seedMember("Rokuro Reviewer", "evaluator");
  openJobId = await seedJob("Founding Engineer", {
    owners: [owner.id],
    interviewers: [interviewer.id, secondInterviewer.id],
  });
  keptJobId = await seedJob("Confidential Role", {
    owners: [owner.id],
    interviewers: [interviewer.id, secondInterviewer.id, leaving.id],
  });
  open = await agreeInChat("Public Applicant", openJobId, owner);
  kept = await agreeInChat("Private Candidate One", keptJobId, leaving);
  // The recorder leaves the job's people, and the job is kept to its assignees.
  await saveJobPeople(t.db, context(), {
    jobId: keptJobId,
    actorPersonId: null,
    people: { owners: [owner.id], interviewers: [interviewer.id, secondInterviewer.id] },
  });
  await setJobAssigneeOnly(t.db, context(), {
    jobId: keptJobId,
    assigneeOnly: true,
    actorPersonId: owner.id,
  });
  const proposed = await seedPerson("Proposed Candidate");
  await seedEngineExposure(t.db, context(), {
    personToken: proposed.subjectToken,
    jobId: openJobId,
  });
  const terms = await proposeJobs(t.db, context(), {
    actorToken: admin.subjectToken,
    personToken: proposed.subjectToken,
    jobIds: [],
    terms: true,
  });
  const answered = await answerProposal(t.db, {
    personToken: proposed.subjectToken,
    organizationId,
    agreementId: terms.terms?.agreementId as string,
    answer: "interested",
  });
  jobless = {
    agreementId: terms.terms?.agreementId as string,
    threadId: answered.threadId as string,
    person: proposed,
  };
  // The same interviewers will also attend the later interviews on other seats.
  await fillSeat(open, owner, [interviewer, secondInterviewer], -7);
  await fillSeat(jobless, admin, [], -9);
});

it("checks staff on multiple agreements in one query after checking the candidate", async () => {
  const window = { startsAt: hoursFromNow(-10), endsAt: hoursFromNow(0) };
  const busy = async (...staff: Person[]) => {
    const { db, queries } = recordingDb(t.pool);
    const times = await confirmedTimes(db, kept.person.id, window, {
      organizationId,
      personIds: staff.map((person) => person.id),
    });
    expect(queries.length).toBeLessThanOrEqual(2);
    return times;
  };
  // The two interviewers share the public job. Only the admin
  // attends the jobless one, and the unassigned member attends neither.
  expect(await busy(outsider)).toEqual([]);
  expect(await busy(interviewer)).toHaveLength(1);
  expect(await busy(interviewer, secondInterviewer, admin)).toHaveLength(2);
});

/** Every staff read of a seat's records, as one reader — the reads whose answers the suite compares. */
async function answersFor(reader: Person, seats: Seat[]) {
  const decided = await listEmployerDecidedRecordsPage(t.db, context(), {
    viewerPersonId: reader.id,
    limit: 50,
  });
  const perSeat = [];
  for (const seat of seats) {
    perSeat.push({
      evaluations: await listItemEvaluationsForPerson(t.db, context(), {
        personId: seat.person.id,
        viewerPersonId: reader.id,
      }),
      openRequest:
        (
          await openEvaluationRequestsFor(t.db, context(), {
            personIds: [seat.person.id],
            viewerPersonId: reader.id,
          })
        ).get(seat.person.id) ?? null,
      requestDetail:
        seat.openRequestId === undefined
          ? null
          : await getEmployerDecisionDetail(t.db, context(), {
              kind: "evaluate",
              ref: seat.openRequestId,
              viewerPersonId: reader.id,
            }),
      board:
        seat.doneSlotId === undefined
          ? []
          : await interviewEvaluationsForSlot(t.db, context(), {
              slotId: seat.doneSlotId,
              personId: reader.id,
            }),
      declines: await listMatchDeclinesForPerson(
        t.db,
        context(),
        { personId: reader.id },
        seat.person.id,
      ),
    });
  }
  return { decided, perSeat };
}

const decidedOn = (answers: Awaited<ReturnType<typeof answersFor>>, seat: Seat) =>
  answers.decided.entries
    .filter((entry) => entry.agreementId === seat.agreementId)
    .map((entry) => `${entry.recordType}:${entry.outcome}`)
    .sort();

const ALL_DECIDED = [
  "advance:declined",
  "advance:interviewing",
  "schedule:cancelled",
  "schedule:confirmed",
  "schedule:confirmed",
  "schedule:reproposed",
];

const declineRow = async (seat: Seat) =>
  first(
    await t.db
      .select()
      .from(matchDeclines)
      .where(eq(matchDeclines.id, seat.declineId ?? "")),
  );

describe("a record on a seat for agreed terms follows the seat (ADR-0149, ADR-0229)", () => {
  it("a staff member the seat does not exist for reads what they read before its records were made, and releases nothing", async () => {
    const seats = [kept, open, jobless];
    const strangers = [outsider, admin];
    const before = new Map<string, unknown>();
    for (const reader of strangers) before.set(reader.id, await answersFor(reader, seats));
    const unboundBefore = await listMatchDeclinesForPerson(
      t.db,
      context(),
      { personId: null },
      kept.person.id,
    );

    await fillSeat(kept, owner, [interviewer, secondInterviewer]);

    for (const reader of strangers) {
      const after = await answersFor(reader, [
        // The request the kept seat now holds is asked for by its id too.
        kept,
        open,
        jobless,
      ]);
      // An admin reads every request of the organization on the ledger —
      // the request, never its seat's other records.
      if (reader === admin) {
        expect(after.perSeat[0]?.openRequest).toMatchObject({ requestId: kept.openRequestId });
        expect(after.perSeat[0]?.requestDetail).not.toBeNull();
        Object.assign(after.perSeat[0] ?? {}, { openRequest: null, requestDetail: null });
      }
      expect(after).toEqual(before.get(reader.id));
    }
    expect(
      await listMatchDeclinesForPerson(t.db, context(), { personId: null }, kept.person.id),
    ).toEqual(unboundBefore);

    const standing = await declineRow(kept);
    for (const personId of [outsider.id, admin.id, null]) {
      expect(
        await releaseMatchDecline(t.db, context(), { personId }, { declineId: standing.id }),
      ).toBeNull();
    }
    expect(await declineRow(kept)).toEqual(standing);
  });

  it("the seat's readers read its records, and its staff member who cannot read the chat is handed no reference to it", async () => {
    await fillSeat(kept, owner, [interviewer, secondInterviewer]);
    for (const reader of [owner, interviewer, secondInterviewer, leaving]) {
      const answers = await answersFor(reader, [kept]);
      expect(decidedOn(answers, kept)).toEqual(ALL_DECIDED);
      expect(answers.perSeat[0]).toMatchObject({
        evaluations: [{ requestId: kept.savedRequestId, agreementId: kept.agreementId }],
        openRequest: { requestId: kept.openRequestId },
        requestDetail: { kind: "evaluate" },
        declines: [{ id: kept.declineId, agreementId: kept.agreementId }],
      });
      expect(answers.perSeat[0]?.board.map((entry) => entry.requestId).sort()).toEqual(
        [kept.savedRequestId, kept.openRequestId].sort(),
      );
    }
    expect(JSON.stringify(await answersFor(leaving, [kept]))).not.toContain(kept.threadId);
    // The blind face reads no seat's records, as on a job's.
    const blindAnswers = await answersFor(blind, [kept]);
    expect(blindAnswers.decided.total).toBe(0);
    expect(blindAnswers.perSeat[0]).toMatchObject({ evaluations: [], board: [], declines: [] });
    // The seat's staff member releases its decline.
    expect(
      await releaseMatchDecline(
        t.db,
        context(),
        { personId: leaving.id },
        { declineId: kept.declineId ?? "" },
      ),
    ).toMatchObject({ releasedBy: leaving.id });
  });

  it("the records of a seat born in a chat everyone reads are every staff member's, as before", async () => {
    for (const reader of [outsider, admin, owner]) {
      const answers = await answersFor(reader, [open, jobless]);
      for (const [index, seat] of [open, jobless].entries()) {
        expect(decidedOn(answers, seat)).toEqual(ALL_DECIDED);
        expect(answers.perSeat[index]).toMatchObject({
          evaluations: [{ requestId: seat.savedRequestId }],
          declines: [{ id: seat.declineId }],
        });
        expect(answers.perSeat[index]?.board.map((entry) => entry.requestId)).toContain(
          seat.savedRequestId,
        );
      }
      expect(answers.perSeat[0]).toMatchObject({
        openRequest: { requestId: open.openRequestId },
        requestDetail: { kind: "evaluate" },
      });
    }
    // A caller bound to no person reads and releases them too.
    expect(
      await listMatchDeclinesForPerson(t.db, context(), { personId: null }, open.person.id),
    ).toMatchObject([{ id: open.declineId }]);
    const released = await releaseMatchDecline(
      t.db,
      context(),
      { personId: null },
      { declineId: jobless.declineId ?? "" },
    );
    expect(released).toMatchObject({ id: jobless.declineId, releasedBy: null });
    expect(released?.releasedAt).toBeInstanceOf(Date);
  });

  it("once every assignee of the kept job has left the organization, an admin reads the seat's records", async () => {
    await fillSeat(kept, owner, [interviewer, secondInterviewer]);
    for (const gone of [owner, interviewer, secondInterviewer, leaving]) {
      await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, gone.id));
    }
    const asAdmin = await answersFor(admin, [kept]);
    // The log lists a stage move while its actor is on the roster; the schedule records stay.
    expect(decidedOn(asAdmin, kept)).toEqual(
      ALL_DECIDED.filter((record) => record.startsWith("schedule:")),
    );
    expect(asAdmin.perSeat[0]).toMatchObject({
      evaluations: [{ requestId: kept.savedRequestId }],
      declines: [{ id: kept.declineId }],
    });
    const asOutsider = await answersFor(outsider, [kept]);
    expect(decidedOn(asOutsider, kept)).toEqual([]);
    expect(asOutsider.perSeat[0]).toMatchObject({ evaluations: [], board: [], declines: [] });
  });
});

describe("the list form of the seat's rule", () => {
  it("answers as the keyed read does, for every agreement and every reader, as the chat's staffing and topic change", async () => {
    // Two chats whose topic moved after the terms were agreed: onto the kept job, and off it.
    const movedOn = await agreeInChat("Moved Candidate", openJobId, owner);
    await reachMutualForTest(t.db, { personId: movedOn.person.id, jobId: keptJobId });
    const movedOff = await agreeInChat("Returning Candidate Again", keptJobId, interviewer);
    await reachMutualForTest(t.db, { personId: movedOff.person.id, jobId: openJobId });
    const seats = [kept, open, jobless, movedOn, movedOff];
    const readers = [owner, interviewer, secondInterviewer, leaving, outsider, admin, blind];
    const compare = async () => {
      for (const seat of seats) {
        for (const personId of [...readers.map((reader) => reader.id), null]) {
          const listForm = await t.db.execute(
            sql`SELECT ${agreementSeatVisibleSql(
              { personId },
              organizationId,
              sql`${seat.agreementId}::uuid`,
            )} AS visible`,
          );
          const keyed = await readAgreementSeatAs(t.db, organizationId, seat.agreementId, {
            personId,
          });
          expect(
            { seat: seat.person.name, personId, visible: listForm.rows[0]?.visible },
            "the list form and the keyed read disagree",
          ).toEqual({ seat: seat.person.name, personId, visible: keyed.visible });
          if (personId === null) continue;
          const recipientForm = await t.db.execute(
            sql`SELECT EXISTS (
              SELECT 1 FROM ${persons}
              WHERE ${persons.id} = ${personId}::uuid
                AND ${agreementSeatRecipientSql({
                  organizationId,
                  agreementId: sql`${seat.agreementId}::uuid`,
                  recipientPersonId: sql`${persons.id}`,
                  recipientToken: sql`${persons.subjectToken}`,
                })}
            ) AS visible`,
          );
          expect(
            { seat: seat.person.name, personId, visible: recipientForm.rows[0]?.visible },
            "the recipient form and the keyed read disagree",
          ).toEqual({ seat: seat.person.name, personId, visible: keyed.visible });
        }
      }
    };
    const assign = async (seat: Seat, assignee: Person | null) => {
      await t.db
        .insert(threadWorkstates)
        .values({ organizationId, threadId: seat.threadId, assigneePersonId: assignee?.id ?? null })
        .onConflictDoUpdate({
          target: [threadWorkstates.organizationId, threadWorkstates.threadId],
          set: { assigneePersonId: assignee?.id ?? null },
        });
    };
    await compare();
    // The kept seat exists for the recorder who left the job's people, and for nobody else outside it.
    expect(
      await readAgreementSeatAs(t.db, organizationId, kept.agreementId, {
        personId: leaving.id,
      }),
    ).toEqual({
      visible: true,
      chatReadable: false,
    });
    expect(
      (
        await readAgreementSeatAs(t.db, organizationId, kept.agreementId, {
          personId: outsider.id,
        })
      ).visible,
    ).toBe(false);
    // The chats take assignees: one of the job's people, one who is not, the blind face.
    await assign(kept, secondInterviewer);
    await assign(open, outsider);
    await assign(movedOn, blind);
    await compare();
    // The recorders stop being full staff: one leaves, one takes the evaluator seat.
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, leaving.id));
    await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(eq(orgMemberships.personId, owner.id));
    await compare();
    await assign(kept, outsider);
    await assign(open, null);
    await compare();
    await assign(kept, null);
    await compare();
  });
});

describe("what a seat for agreed terms sends and counts follows the seat (ADR-0149, ADR-0229)", () => {
  /** The seat's record reaches `offered` with the name closed, and the person answers the ask the offer filed. */
  async function answerIdentityAsk(
    seat: Seat,
    actor: Person,
    completedHour: number,
  ): Promise<string[]> {
    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId: seat.agreementId },
      personId: seat.person.id,
      startsAt: hoursFromNow(completedHour),
      endsAt: hoursFromNow(completedHour + 1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id, actorPersonId: actor.id });
    await withdrawConsent(t.db, {
      personId: seat.person.id,
      actorPersonId: seat.person.id,
      granteeOrganizationId: organizationId,
    });
    for (const to of ["interviewing", "offered"] as const) {
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: slot.candidacyId as string,
        to,
        actorToken: actor.subjectToken,
      });
    }
    const ask = first(
      await t.db
        .select()
        .from(materialRequests)
        .where(eq(materialRequests.agreementId, seat.agreementId)),
    );
    await fulfillIdentityRequestByGrant(t.db, {
      requestId: ask.id,
      actorPersonId: seat.person.id,
    });
    const tokens = (await t.db.select().from(notificationDeliveries))
      .filter((row) => row.kind === "material_request_resolved" && row.channel === "in_app")
      .filter((row) => row.subjectRef === seat.agreementId)
      .map((row) => row.recipientToken);
    return tokens.sort();
  }
  const tokensOf = (people: Person[]) => people.map((person) => person.subjectToken).sort();

  it("the receipt of an answered identity ask reaches the staff the seat exists for, and nobody else", async () => {
    expect(await answerIdentityAsk(kept, owner, -5)).toEqual(
      tokensOf([owner, interviewer, secondInterviewer, leaving]),
    );
    const everyone = await agreeInChat("All Candidates", openJobId, owner);
    expect(await answerIdentityAsk(everyone, owner, -3)).toEqual(
      tokensOf([owner, interviewer, secondInterviewer, leaving, outsider, admin]),
    );
  });

  it("the activity summary counts a seat's records only for the staff the seat exists for", async () => {
    const summaryAs = (personId: string | null) =>
      getEmployerActivitySummary(t.db, context(), { side: "staff", personId });
    const strangers = [outsider.id, admin.id, null];
    const before = new Map<string | null, unknown>();
    for (const personId of strangers) before.set(personId, await summaryAs(personId));
    const ownersBefore = await summaryAs(owner.id);

    await fillSeat(kept, owner, [interviewer, secondInterviewer]);

    for (const personId of strangers) {
      expect(await summaryAs(personId)).toEqual(before.get(personId));
    }
    for (const reader of [owner, leaving]) {
      const after = await summaryAs(reader.id);
      expect(after.total.applications).toBe(ownersBefore.total.applications + 1);
      expect(after.total.outcomes).not.toEqual(ownersBefore.total.outcomes);
    }
  });
});

describe("the candidate's erasure leaves a seat for agreed terms with the staff it had (ADR-0229)", () => {
  it("keeps a waiting selection on agreed terms visible only to the seat's readers and out of every job", async () => {
    const counts = async (personId: string) => {
      const viewer = { side: "staff", personId } as const;
      const { total, last30d } = await getEmployerActivitySummary(t.db, context(), viewer);
      const jobs = await listJobFunnelSummaries(t.db, context(), viewer);
      return { total: total.applications, recent: last30d.applications, jobs };
    };
    const before = await counts(owner.id);
    const stranger = await counts(outsider.id);
    await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId: kept.agreementId },
      personId: kept.person.id,
      startsAt: hoursFromNow(24),
      endsAt: hoursFromNow(25),
    });
    await erasePerson(t.db, kept.person.id, { deleteStoredObjects: async () => {} });
    expect(await counts(owner.id)).toEqual({
      ...before,
      total: before.total + 1,
      recent: before.recent + 1,
    });
    expect(await counts(outsider.id)).toEqual(stranger);
  });
  it("the stage records, the activity summary and the seat's rule answer every reader as before the erasure", async () => {
    await fillSeat(kept, owner, [interviewer, secondInterviewer]);
    const seats = [kept, open, jobless];
    // The job's people, the seat's staff member who cannot read its chat,
    // a member outside the kept job, an admin, and a caller bound to no person.
    const readers: Array<Person | null> = [owner, interviewer, leaving, outsider, admin, null];
    // The interview rows go with the slots, which erasure removes on a job's
    // seat too; the stage moves are the records the seat keeps.
    const stagesOn = (answers: Awaited<ReturnType<typeof answersFor>>, seat: Seat) =>
      decidedOn(answers, seat).filter((record) => record.startsWith("advance:"));
    const read = async () => {
      const byReader = [];
      for (const reader of readers) {
        const seen = [];
        for (const seat of seats) {
          seen.push(
            (
              await readAgreementSeatAs(t.db, organizationId, seat.agreementId, {
                personId: reader?.id ?? null,
              })
            ).visible,
          );
        }
        byReader.push({
          reader: reader?.name ?? null,
          stages:
            reader === null
              ? null
              : await (async () => {
                  const answers = await answersFor(reader, []);
                  return seats.map((seat) => stagesOn(answers, seat));
                })(),
          seen,
          summary: await getEmployerActivitySummary(t.db, context(), {
            side: "staff",
            personId: reader?.id ?? null,
          }),
        });
      }
      return byReader;
    };

    const before = await read();
    // The fixture says what it claims: the kept seat is its staff's alone,
    // the other two everyone's, each with its stage moves.
    const stages = ["advance:declined", "advance:interviewing"];
    expect(before.find((entry) => entry.reader === owner.name)?.stages).toEqual([
      stages,
      stages,
      stages,
    ]);
    expect(before.find((entry) => entry.reader === leaving.name)?.stages?.[0]).toEqual(stages);
    for (const stranger of [outsider, admin]) {
      expect(before.find((entry) => entry.reader === stranger.name)?.stages).toEqual([
        [],
        stages,
        stages,
      ]);
    }

    for (const seat of seats)
      await erasePerson(t.db, seat.person.id, { deleteStoredObjects: async () => {} });

    expect(await read()).toEqual(before);
    // The records the seats stand on are still there, naming nobody.
    const survivors = await t.db
      .select({ personId: agreements.personId })
      .from(agreements)
      .where(
        inArray(
          agreements.id,
          seats.map((seat) => seat.agreementId),
        ),
      );
    expect(survivors).toEqual(seats.map(() => ({ personId: null })));
  });
});
