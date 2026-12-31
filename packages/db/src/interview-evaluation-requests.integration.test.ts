import type { CandidateProfile, OrgMemberRole } from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { listEmployerDecisionsPage } from "./decision-queue";
import {
  cancelEvaluationRequest,
  getEvaluationRequest,
  interviewEvaluationProgressBySlot,
  interviewEvaluationsForSlot,
  saveEvaluationRequestItem,
} from "./evaluation-requests";
import { publishInterviewCompletionNotifications } from "./interview-completion-notifications";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  recordInterviewVerdict,
} from "./interview-slots";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { removeOrgMember } from "./org";
import { staffRecordViewer } from "./person-record-visibility";
import {
  candidacies,
  evaluationRequestItems,
  evaluationRequests,
  jobs,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

let t: TestDb;
let organizationId: string;
let owner: Person;
let interviewerA: Person;
let interviewerB: Person;
let candidate: Person;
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
    await t.db.insert(organizations).values({ name: "Post Interview Ltd." }).returning(),
  ).id;
  owner = await seedMember("Ichiro Job");
  interviewerA = await seedMember("Aki Interview");
  interviewerB = await seedMember("Ben Interview");
  candidate = await seedPerson("Taro Candidate");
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

async function seedJob(people: { owners: string[]; interviewers: string[] }): Promise<string> {
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE Lead",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE Lead",
          description: "Reliability design.",
          hiringOrganization: { name: "Post Interview Ltd." },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await saveJobPeople(t.db, context(), { jobId: id, actorPersonId: owner.id, people });
  return id;
}

/** A confirmed interview whose start already passed, on an interviewing candidacy. */
async function seedCompletedInterview(jobId: string, personId: string): Promise<string> {
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "interviewing",
  });
  const slot = await seedInterviewSlotForTest(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: daysFromNow(-1),
  });
  await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  return slot.id;
}

async function interviewRequests() {
  return await t.db
    .select()
    .from(evaluationRequests)
    .where(
      and(
        eq(evaluationRequests.organizationId, organizationId),
        eq(evaluationRequests.origin, "interview"),
      ),
    );
}

describe("the completion scan files interview evaluation requests for every attendee (AC4)", () => {
  it("one completed interview × owner + two interviewers → THREE origin=interview requests over the candidate (the owner-only decision-maker included), each with one evaluation_requested delivery; a rescan files nothing", async () => {
    const jobId = await seedJob({
      owners: [owner.id],
      interviewers: [interviewerA.id, interviewerB.id],
    });
    const slotId = await seedCompletedInterview(jobId, candidate.id);

    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(1);
    expect(scan.filed).toBe(3);
    const filed = await interviewRequests();
    expect(filed).toHaveLength(3);
    expect(new Set(filed.map((row) => row.evaluatorPersonId))).toEqual(
      new Set([owner.id, interviewerA.id, interviewerB.id]),
    );
    expect(filed.every((row) => row.requesterPersonId === null)).toBe(true);
    expect(filed.every((row) => row.interviewSlotId === slotId)).toBe(true);
    const items = await t.db.select().from(evaluationRequestItems);
    expect(items).toHaveLength(3);
    expect(items.every((item) => item.personId === candidate.id)).toBe(true);
    const deliveries = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "evaluation_requested",
    );
    expect(deliveries).toHaveLength(3);
    expect(new Set(deliveries.map((row) => row.recipientToken))).toEqual(
      new Set([owner.subjectToken, interviewerA.subjectToken, interviewerB.subjectToken]),
    );
    expect(new Set(deliveries.map((row) => row.dedupeKey))).toEqual(
      new Set(filed.map((row) => row.id)),
    );

    // Rescan: the partial unique and the dedupe ledger absorb it.
    const again = await publishInterviewCompletionNotifications(t.db);
    expect(again.scanned).toBe(1);
    expect(again.filed).toBe(0);
    expect(await interviewRequests()).toHaveLength(3);
    expect(
      (await t.db.select().from(notificationDeliveries)).filter(
        (row) => row.kind === "evaluation_requested",
      ),
    ).toHaveLength(3);

    // The request reads as the evaluator's own, with the interview attached.
    const mine = await getEvaluationRequest(t.db, context(), {
      requestId: filed[0]?.id ?? "",
      viewerPersonId: filed[0]?.evaluatorPersonId ?? "",
    });
    expect(mine).toMatchObject({
      origin: "interview",
      interviewSlotId: slotId,
      requesterPersonId: null,
      status: "open",
    });
  });

  it("an interviewer whose seat later became evaluator STILL gets the request — this path does not use the full-staff exclusion", async () => {
    // saveJobPeople refuses assigning an evaluator seat outright, so the
    // state under test is the assignment SURVIVING a later seat change.
    const eve = await seedMember("Sekiko Reviewer");
    const jobId = await seedJob({ owners: [owner.id], interviewers: [eve.id] });
    await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(
        and(eq(orgMemberships.organizationId, organizationId), eq(orgMemberships.personId, eve.id)),
      );
    await seedCompletedInterview(jobId, candidate.id);
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.filed).toBe(2);
    const filed = await interviewRequests();
    expect(new Set(filed.map((row) => row.evaluatorPersonId))).toEqual(new Set([owner.id, eve.id]));
    // Eve's request is readable as her own — the seat receives exactly this.
    const hers = filed.find((row) => row.evaluatorPersonId === eve.id);
    const mine = await getEvaluationRequest(t.db, context(), {
      requestId: hers?.id ?? "",
      viewerPersonId: eve.id,
    });
    expect(mine?.status).toBe("open");
  });

  it("a job with no assignments files nothing; an owner who is also an interviewer gets exactly one (deduped)", async () => {
    const bare = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "No assignment",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "No assignment",
            description: "d",
            hiringOrganization: { name: "Post Interview Ltd." },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await seedCompletedInterview(bare, candidate.id);
    const none = await publishInterviewCompletionNotifications(t.db);
    expect(none.scanned).toBe(1);
    expect(none.filed).toBe(0);
    expect(await interviewRequests()).toHaveLength(0);

    const other = await seedPerson("Hana Candidate");
    const both = await seedJob({ owners: [owner.id], interviewers: [owner.id] });
    await seedCompletedInterview(both, other.id);
    const one = await publishInterviewCompletionNotifications(t.db);
    expect(one.filed).toBe(1);
    const filed = await interviewRequests();
    expect(filed).toHaveLength(1);
    expect(filed[0]?.evaluatorPersonId).toBe(owner.id);
  });

  it("a slot cancelled before confirmation never files — the scan set is confirmed slots whose start passed", async () => {
    const jobId = await seedJob({ owners: [owner.id], interviewers: [interviewerA.id] });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    const scan = await publishInterviewCompletionNotifications(t.db);
    expect(scan.scanned).toBe(0);
    expect(scan.filed).toBe(0);
    expect(await interviewRequests()).toHaveLength(0);
  });
});

describe("interviewEvaluationsForSlot and interviewEvaluationProgressBySlot", () => {
  it("orders all reviewers by name, includes submitted answers, grade and note, and reports matching progress", async () => {
    const jobId = await seedJob({
      owners: [owner.id],
      interviewers: [interviewerA.id, interviewerB.id],
    });
    const slotId = await seedCompletedInterview(jobId, candidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const filed = await interviewRequests();
    const aRequest = filed.find((row) => row.evaluatorPersonId === interviewerA.id);
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: aRequest?.id ?? "",
      actorPersonId: interviewerA.id,
      personId: candidate.id,
      grade: "A",
      aspectAnswers: [{ aspect: "Design rationale", type: "choice", answer: "Clear" }],
      note: "Clear explanation of design.",
    });

    const board = await interviewEvaluationsForSlot(t.db, context(), {
      slotId,
      personId: owner.id,
    });
    // Return each person in ascending name order under database collation, including
    // pending reviewers whom the rail summarizes in one line.
    expect(board.map((entry) => entry.evaluatorName)).toEqual([
      "Aki Interview",
      "Ben Interview",
      "Ichiro Job",
    ]);
    const a = board.find((entry) => entry.evaluatorPersonId === interviewerA.id);
    expect(a).toMatchObject({
      evaluatorPersonId: interviewerA.id,
      grade: "A",
      note: "Clear explanation of design.",
      aspectAnswers: [{ aspect: "Design rationale", type: "choice", answer: "Clear" }],
    });
    expect(a?.evaluatedAt).not.toBeNull();
    const b = board.find((entry) => entry.evaluatorPersonId === interviewerB.id);
    expect(b).toMatchObject({
      grade: null,
      note: null,
      evaluatedAt: null,
      aspectAnswers: [],
    });
    expect(board.find((entry) => entry.evaluatorPersonId === owner.id)?.evaluatedAt).toBeNull();
    expect(board.every((entry) => entry.requestedAt instanceof Date)).toBe(true);

    const progress = await interviewEvaluationProgressBySlot(t.db, context(), [slotId]);
    expect(progress.get(slotId)).toEqual({ evaluated: 1, total: 3 });
  });

  it("excludes canceled requests from rows and totals and returns no entries for unassigned or invalid slots", async () => {
    const jobId = await seedJob({ owners: [owner.id], interviewers: [interviewerA.id] });
    const slotId = await seedCompletedInterview(jobId, candidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const filed = await interviewRequests();
    const aRequest = filed.find((row) => row.evaluatorPersonId === interviewerA.id);
    // Interview-origin requests name no requester — cancel is the admin's verb:
    // the evaluator reads the request and is told so, anyone else is told nothing.
    const admin = await seedMember("Yoshimi Admin", "admin");
    const refusal = (actorPersonId: string) =>
      cancelEvaluationRequest(t.db, context(), {
        requestId: aRequest?.id ?? "",
        actorPersonId,
      }).then(
        () => undefined,
        (error: unknown) => (error as { reason?: string }).reason,
      );
    expect(await refusal(interviewerA.id)).toBe("not_requester");
    expect(await refusal(interviewerB.id)).toBe("request_not_found");
    await cancelEvaluationRequest(t.db, context(), {
      requestId: aRequest?.id ?? "",
      actorPersonId: admin.id,
    });
    const board = await interviewEvaluationsForSlot(t.db, context(), {
      slotId,
      personId: owner.id,
    });
    expect(board.map((entry) => entry.evaluatorPersonId)).toEqual([owner.id]);
    expect(
      (await interviewEvaluationProgressBySlot(t.db, context(), [slotId])).get(slotId),
    ).toEqual({ evaluated: 0, total: 1 });
    // Unassigned slots have no review requests. Invalid IDs also yield no entries.
    // Insert an unassigned job directly because saveJobPeople rejects empty owners.
    const assignmentless = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "No assignment",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "No assignment",
            description: "Nobody owns this.",
            hiringOrganization: { name: "Post Interview Ltd." },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const bareCandidate = await seedPerson(`Candidate ${Math.random().toString(36).slice(2, 8)}`);
    const bareSlotId = await seedCompletedInterview(assignmentless, bareCandidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const map = await interviewEvaluationProgressBySlot(t.db, context(), [
      bareSlotId,
      "garbage",
      "00000000-0000-4000-8000-00000000dead",
    ]);
    expect(map.size).toBe(0);
    expect(
      await interviewEvaluationsForSlot(t.db, context(), { slotId: "garbage", personId: owner.id }),
    ).toEqual([]);
  });

  it("keeps the comparison empty for evaluators, nonmembers and other organizations", async () => {
    const jobId = await seedJob({ owners: [owner.id], interviewers: [interviewerA.id] });
    const slotId = await seedCompletedInterview(jobId, candidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const eve = await seedMember("Sekiko Reviewer", "evaluator");
    expect(
      await interviewEvaluationsForSlot(t.db, context(), { slotId, personId: eve.id }),
    ).toEqual([]);
    const stranger = await seedPerson("Soto Outsider");
    expect(
      await interviewEvaluationsForSlot(t.db, context(), { slotId, personId: stranger.id }),
    ).toEqual([]);
    const foreignOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Other Company" }).returning(),
    ).id;
    expect(
      await interviewEvaluationsForSlot(
        t.db,
        { organizationId: foreignOrganizationId },
        { slotId, personId: owner.id },
      ),
    ).toEqual([]);
  });

  it("restricted jobs allow assignees only and restore administrator access after the last assignee leaves (ADR-0149)", async () => {
    // The registry (`job-staff-visibility-coverage.ts`) claims this read
    // composes the VIEWER's `seatRecordVisibleSql` itself — this is the pin
    // that makes the claim checkable: deleting the predicate turns this red.
    // (`listItemEvaluationsForPerson`'s AC2 pin is the sibling this mirrors.)
    const jobId = await seedJob({ owners: [owner.id], interviewers: [interviewerA.id] });
    const slotId = await seedCompletedInterview(jobId, candidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const stranger = await seedMember("Mio Outsider");
    const admin = await seedMember("Miko Admin", "admin");
    const evaluators = async (personId: string) =>
      (await interviewEvaluationsForSlot(t.db, context(), { slotId, personId })).map(
        (entry) => entry.evaluatorPersonId,
      );
    const attendees = [owner.id, interviewerA.id].sort();
    // Normal job: every full member of the room reads the board.
    expect((await evaluators(owner.id)).sort()).toEqual(attendees);
    expect((await evaluators(stranger.id)).sort()).toEqual(attendees);

    await setJobAssigneeOnly(t.db, context(), {
      jobId,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    // Arm 1/2: the assignees still read; a non-assignee member AND an admin
    // (while an assignee is alive) read NOTHING — no row, no oracle.
    expect((await evaluators(owner.id)).sort()).toEqual(attendees);
    expect((await evaluators(interviewerA.id)).sort()).toEqual(attendees);
    expect(await evaluators(stranger.id)).toEqual([]);
    expect(await evaluators(admin.id)).toEqual([]);
    // Arm 3 (escheat): once the last active assignee leaves, the admin alone
    // regains it — a plain member still does not.
    await removeOrgMember(t.db, context(), { personId: owner.id });
    await removeOrgMember(t.db, context(), { personId: interviewerA.id });
    expect((await evaluators(admin.id)).sort()).toEqual(attendees);
    expect(await evaluators(stranger.id)).toEqual([]);
  });
});

describe("interview evaluation collection summary", () => {
  it("advance entries show evaluation progress or null for a slot without requests", async () => {
    const jobId = await seedJob({
      owners: [owner.id],
      interviewers: [interviewerA.id, interviewerB.id],
    });
    const slotId = await seedCompletedInterview(jobId, candidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const filed = await interviewRequests();
    const aRequest = filed.find((row) => row.evaluatorPersonId === interviewerA.id);
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: aRequest?.id ?? "",
      actorPersonId: interviewerA.id,
      personId: candidate.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });
    const page = await listEmployerDecisionsPage(t.db, context(), {
      personId: owner.id,
      limit: 10,
    });
    const advance = page.entries.find((entry) => entry.kind === "advance");
    expect(advance?.kind).toBe("advance");
    if (advance?.kind !== "advance") throw new Error("advance entry missing");
    expect(advance.doneSlot?.slotId).toBe(slotId);
    expect(advance.evaluationProgress).toEqual({ evaluated: 1, total: 3 });

    // A slot without requests yields null. The card only offers an entry point.
    const other = await seedPerson("Jiro Applicant");
    const bareJob = await seedJob({ owners: [owner.id], interviewers: [] });
    const bareSlot = await seedCompletedInterview(bareJob, other.id);
    // Create a slot that never had requests, distinct from canceling every request.
    // Skip the scan here to keep it free of requests.
    const barePage = await listEmployerDecisionsPage(t.db, context(), {
      personId: owner.id,
      limit: 10,
    });
    const bare = barePage.entries.find(
      (entry) => entry.kind === "advance" && entry.doneSlot?.slotId === bareSlot,
    );
    expect(bare?.kind).toBe("advance");
    if (bare?.kind !== "advance") throw new Error("bare advance entry missing");
    expect(bare.evaluationProgress).toBeNull();

    // AC2: recording an advance removes the decision card from the queue.
    // The candidacy stays at interviewing.
    await recordInterviewVerdict(t.db, context(), {
      slotId,
      verdict: "passed",
      decision: { decidingNote: "Decided after comparing" },
    });
    const verdictPage = await listEmployerDecisionsPage(t.db, context(), {
      personId: owner.id,
      limit: 10,
    });
    expect(
      verdictPage.entries.some(
        (entry) => entry.kind === "advance" && entry.doneSlot?.slotId === slotId,
      ),
    ).toBe(false);
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.personId, candidate.id)))
        .state,
    ).toBe("interviewing");
  });
});

describe("the queue's evaluate arm carries the single candidate (AC15)", () => {
  it("an evaluation request for a single candidate shows the candidate's ID and name", async () => {
    const jobId = await seedJob({ owners: [owner.id], interviewers: [interviewerA.id] });
    await seedCompletedInterview(jobId, candidate.id);
    await publishInterviewCompletionNotifications(t.db);
    const page = await listEmployerDecisionsPage(t.db, context(), {
      personId: interviewerA.id,
      limit: 10,
    });
    const single = page.entries.find((entry) => entry.kind === "evaluate");
    expect(single?.subject.personId).toBe(candidate.id);
    expect(single?.subject.candidateName).toBe("Taro Candidate");
  });
});
