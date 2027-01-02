import { randomUUID } from "node:crypto";
import { staffRecordViewer } from "./person-record-visibility";
import type { CandidateProfile, OrgMemberRole } from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setJobAssigneeOnly } from "./job-posting";
import { transitionCandidacy } from "./candidacies";
import {
  countOpenDecisionsFor,
  countOpenDecisionsForJob,
  listEmployerDecisionsForJob,
  listEmployerDecisionsPage,
  openDecisionAggregatesByJob,
} from "./decision-queue";
import { requestEvaluation, saveEvaluationRequestItem } from "./evaluation-requests";
import { saveCandidateEvaluation } from "./evaluations";
import { answerProposal, proposeJobs } from "./interests";
import { proposeInterviewSlot, respondToInterviewSlot } from "./interview-slots";
import { listJobLedgerRows, listJobSwitcherRows } from "./job-board";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage, switchThreadTopic } from "./messaging";
import {
  agreements,
  interests,
  jobs,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import {
  addTalentPoolMember,
  listPoolMembersForViewer,
  listTalentPools,
  saveTalentPool,
  workStateCountsForPool,
} from "./talent-pools";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  surfaceForTest,
  seedEngineExposure,
} from "./testing/harness";
import { withTransaction } from "./transaction";
import { progressStatesFor } from "./work-states";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";

/**
 * The work-state derivation seam: the three progress predicates
 * (`considering` / `in_contact` / `decision_pending`), and the one-ledger
 * equalities the employer lists must keep — pool per-state counts, the room's
 * job count, and the queue/badge/board counts plus the jobs-ledger marker, all
 * from the same predicate fragments. Real database per ADR-0056.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
/** The full-staff member that every test starts with: evaluator, and owner of this organization's jobs. */
let hoshino: Person;
let taro: Person;
let hanako: Person;
let jiro: Person;
let saburo: Person;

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
  taro = await seedPerson("Taro Candidate");
  hanako = await seedPerson("Hana Candidate");
  jiro = await seedPerson("Jiro Applicant");
  saburo = await seedPerson("Saburo Candidate");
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
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedJob(
  overrides: { organizationId?: string; title?: string } = {},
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
  if (owner === organizationId) {
    await saveJobPeople(
      t.db,
      { organizationId: owner },
      {
        jobId,
        actorPersonId: null,
        people: { owners: [hoshino.id], interviewers: [] },
      },
    );
  }
  return jobId;
}

/** One employer/candidate interest verb, straight into the append-only stream. */
async function seedInterest(input: {
  personToken: string;
  jobId: string;
  direction: "person_to_job" | "job_to_person";
  kind: string;
  organization?: string;
}): Promise<void> {
  await t.db.insert(interests).values({
    organizationId: input.organization ?? organizationId,
    provenance: "provided",
    occurredAt: new Date(),
    actorToken: randomUUID(),
    direction: input.direction,
    personToken: input.personToken,
    jobId: input.jobId,
    kind: input.kind,
  });
}

/** A candidate-role, job-subject thread — the `in_contact` thread leg. */
async function seedThread(personId: string, jobId: string): Promise<string> {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId, role: "candidate" },
      { personId: hoshino.id, role: "employer" },
    ],
  });
  return thread.id;
}

/** A `reply` decision: the thread's latest message is candidate-side. */
async function seedReplyDecision(personId: string, jobId: string): Promise<void> {
  const threadId = await seedThread(personId, jobId);
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId,
      senderPersonId: personId,
      body: "Thank you for the proposal. Can I clarify one point?",
    },
    "candidate",
  );
}

/** A `schedule` decision: screening_passed candidacy with an accepted future slot. */
async function seedScheduleDecision(personId: string, jobId: string): Promise<void> {
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "screening_passed",
    actorToken: hoshino.subjectToken,
  });
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
  });
  await respondToInterviewSlot(t.db, {
    personId,
    slotId: slot.id,
    response: "accepted",
  });
}

const flagsOf = async (personIds: string[]) =>
  await progressStatesFor(
    t.db,
    context(),
    personIds,
    // The full-staff member who owns this organization's jobs, so the viewer
    // axis is pass-through here (the gate's own cases pin it below).
    { personId: hoshino.id },
  );

describe("considering derivation (the interests fold in SQL)", () => {
  it("the employer's 'offered' sets considering whether the candidate is silent or records 'interested'", async () => {
    const jobId = await seedJob();
    await seedInterest({
      personToken: taro.subjectToken,
      jobId,
      direction: "job_to_person",
      kind: "offered",
    });
    await seedInterest({
      personToken: hanako.subjectToken,
      jobId,
      direction: "job_to_person",
      kind: "offered",
    });
    await seedInterest({
      personToken: hanako.subjectToken,
      jobId,
      direction: "person_to_job",
      kind: "interested",
    });
    const flags = await flagsOf([taro.id, hanako.id, jiro.id]);
    expect(flags.get(taro.id)).toEqual({
      considering: true,
      inContact: false,
      decisionPending: false,
    });
    expect(flags.get(hanako.id)?.considering).toBe(true);
    expect(flags.get(jiro.id)?.considering).toBe(false);
  });

  it("stays inside the organization: another organization's interest never leaks", async () => {
    const foreignJob = await seedJob({ organizationId: otherOrganizationId });
    await seedInterest({
      personToken: taro.subjectToken,
      jobId: foreignJob,
      direction: "job_to_person",
      kind: "offered",
      organization: otherOrganizationId,
    });
    const flags = await flagsOf([taro.id]);
    expect(flags.get(taro.id)?.considering).toBe(false);
  });
});

describe("in_contact derivation and the considering exclusion", () => {
  it("holds on an active candidacy and on a job-thread participation, and excludes considering", async () => {
    const jobId = await seedJob();
    await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await seedThread(hanako.id, jobId);
    // Both are also employer-interested — in_contact must win, considering must drop.
    for (const person of [taro, hanako]) {
      await seedInterest({
        personToken: person.subjectToken,
        jobId,
        direction: "job_to_person",
        kind: "offered",
      });
    }
    const flags = await flagsOf([taro.id, hanako.id, jiro.id]);
    expect(flags.get(taro.id)).toEqual({
      considering: false,
      inContact: true,
      decisionPending: true, // applied = an open advance decision
    });
    expect(flags.get(hanako.id)?.inContact).toBe(true);
    expect(flags.get(hanako.id)?.considering).toBe(false);
    expect(flags.get(jiro.id)?.inContact).toBe(false);
  });
});

describe("decision_pending derivation (person-scoped arms only)", () => {
  it("holds on schedule, advance, and reply supplies", async () => {
    const jobId = await seedJob();
    await seedScheduleDecision(taro.id, jobId);
    await openCandidacyForTest(t.db, {
      personId: hanako.id,
      jobId: await seedJob({ title: "2nd" }),
    });
    await seedReplyDecision(jiro.id, jobId);
    const flags = await flagsOf([taro.id, hanako.id, jiro.id, saburo.id]);
    expect(flags.get(taro.id)?.decisionPending).toBe(true);
    expect(flags.get(hanako.id)?.decisionPending).toBe(true);
    expect(flags.get(jiro.id)?.decisionPending).toBe(true);
    expect(flags.get(saburo.id)?.decisionPending).toBe(false);
  });

  it("evaluate pends per ITEM: only the still-ungraded person waits", async () => {
    const jobId = await seedJob();
    for (const person of [taro, hanako]) {
      await surfaceForTest(t.db, { organizationId, personId: person.id, jobId });
    }
    const { request: pending } = await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId,
        requesterPersonId: hoshino.id,
        evaluatorPersonId: hoshino.id,
        personIds: [taro.id, hanako.id],
      },
    );
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: pending.id,
      personId: taro.id,
      actorPersonId: hoshino.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });
    const flags = await flagsOf([taro.id, hanako.id]);
    expect(flags.get(taro.id)?.decisionPending).toBe(false);
    expect(flags.get(hanako.id)?.decisionPending).toBe(true);
  });
});

describe("proposals of terms in talent pools", () => {
  async function poolFor(...people: Person[]) {
    const jobId = await seedJob();
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: hoshino.id },
      { name: "Design" },
    );
    for (const person of people) {
      await t.db
        .update(persons)
        .set({ resume: { ...person.resume, mobility: "open_to_move", openToWork: true } })
        .where(eq(persons.id, person.id));
      await surfaceForTest(t.db, { organizationId, personId: person.id, jobId });
      await addTalentPoolMember(t.db, context(), {
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }
    return { poolId: pool.id, jobId };
  }

  async function proposeTerms(person: Person, jobId: string, org = organizationId) {
    await seedEngineExposure(
      t.db,
      { organizationId: org },
      { personToken: person.subjectToken, jobId },
    );
    const proposal = await proposeJobs(
      t.db,
      { organizationId: org },
      {
        actorToken: hoshino.subjectToken,
        personToken: person.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    if (!proposal.terms) throw new Error("Expected a proposal of terms");
    return proposal.terms.agreementId;
  }

  it("moves the candidate from considering to in contact as soon as they accept, before any message or interview", async () => {
    const { poolId, jobId } = await poolFor(taro, hanako);
    const viewer = { personId: hoshino.id };
    const members = async (filter: "considering" | "in_contact") =>
      (
        await listPoolMembersForViewer(t.db, context(), viewer, {
          poolId,
          filter,
          viewerToken: hoshino.subjectToken,
          surface: "web:talent-pool",
        })
      ).map(({ personId, contacted }) => ({ personId, contacted }));
    const counts = () => workStateCountsForPool(t.db, context(), viewer, poolId);
    const uncontacted = async () =>
      first(await listTalentPools(t.db, context(), viewer)).aggregates.uncontacted;
    const agreementId = await proposeTerms(taro, jobId);
    expect((await flagsOf([taro.id])).get(taro.id)).toEqual({
      considering: true,
      inContact: false,
      decisionPending: false,
    });
    expect(await members("considering")).toEqual([{ personId: taro.id, contacted: false }]);
    expect(await members("in_contact")).toEqual([]);
    expect(await counts()).toMatchObject({ considering: 1, inContact: 0 });
    expect(await uncontacted()).toBe(2);

    await answerProposal(t.db, {
      personToken: taro.subjectToken,
      organizationId,
      agreementId,
      answer: "interested",
    });
    expect((await flagsOf([taro.id])).get(taro.id)).toEqual({
      considering: false,
      inContact: true,
      decisionPending: false,
    });
    expect(await members("considering")).toEqual([]);
    expect(await members("in_contact")).toEqual([{ personId: taro.id, contacted: true }]);
    expect(await counts()).toMatchObject({ considering: 0, inContact: 1 });
    expect(await uncontacted()).toBe(1);

    await seedInterest({
      personToken: taro.subjectToken,
      jobId,
      direction: "job_to_person",
      kind: "offered",
    });
    expect(await counts()).toMatchObject({ considering: 0, inContact: 1 });
  });

  it("ignores a pass, a missing recorder and another company's proposal and chat", async () => {
    const { poolId, jobId } = await poolFor(taro, hanako, jiro);
    await answerProposal(t.db, {
      personToken: taro.subjectToken,
      organizationId,
      agreementId: await proposeTerms(taro, jobId),
      answer: "pass",
    });
    const orphan = await proposeTerms(hanako, jobId);
    await t.db
      .update(agreements)
      .set({ recordedByPersonId: null })
      .where(eq(agreements.id, orphan));

    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: hoshino.id, role: "member" });
    const otherJob = await seedJob({ organizationId: otherOrganizationId });
    const agreementId = await proposeTerms(jiro, otherJob, otherOrganizationId);
    const counts = () => workStateCountsForPool(t.db, context(), { personId: hoshino.id }, poolId);
    expect(await counts()).toMatchObject({ members: 3, considering: 0, inContact: 0 });
    await answerProposal(t.db, {
      personToken: jiro.subjectToken,
      organizationId: otherOrganizationId,
      agreementId,
      answer: "interested",
    });
    expect(await counts()).toMatchObject({ members: 3, considering: 0, inContact: 0 });
    for (const flags of (await flagsOf([taro.id, hanako.id, jiro.id])).values()) {
      expect(flags).toMatchObject({ considering: false, inContact: false });
    }
  });

  it("keeps prior readable contact when the topic turns to terms and hides confidential periods", async () => {
    const { poolId, jobId } = await poolFor(taro, hanako);
    const stranger = await seedMember("Another Staff Member", "member");
    const privateJob = await seedJob({ title: "Restricted" });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: privateJob,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });
    const threadId = await seedThread(taro.id, jobId);
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: privateJob } });
    const privateThread = await seedThread(hanako.id, privateJob);
    const terms = await proposeTerms(taro, jobId);
    const hidden = await proposeTerms(hanako, jobId);
    const viewer = { personId: stranger.id };
    const counts = () => workStateCountsForPool(t.db, context(), viewer, poolId);
    // A proposal has no period before it is linked to a chat. Only Taro has readable contact.
    expect(await counts()).toMatchObject({ considering: 1, inContact: 1 });
    // Model an open proposal restricted to a chat period. The normal writer
    // attaches the chat only on acceptance, so exercise this boundary directly.
    await t.db.update(agreements).set({ threadId: privateThread }).where(eq(agreements.id, hidden));
    expect(await counts()).toMatchObject({ considering: 0, inContact: 1 });
    for (const [person, agreementId] of [
      [taro, terms],
      [hanako, hidden],
    ] as const) {
      await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        answer: "interested",
      });
    }
    const flags = await progressStatesFor(t.db, context(), [taro.id, hanako.id], viewer);
    expect(flags.get(taro.id)?.inContact).toBe(true);
    expect(flags.get(hanako.id)).toMatchObject({ inContact: false, considering: false });
    expect(await counts()).toMatchObject({ considering: 0, inContact: 1 });
    expect(first(await listTalentPools(t.db, context(), viewer)).aggregates.uncontacted).toBe(1);
    expect(
      await workStateCountsForPool(t.db, context(), { personId: hoshino.id }, poolId),
    ).toMatchObject({ considering: 0, inContact: 2 });
  });
});

describe("one ledger, three lists", () => {
  it("pool per-state counts equal the members' own derived flags (decision_pending = distinct members with open items)", async () => {
    const jobA = await seedJob({ title: "Job A" });
    const jobB = await seedJob({ title: "Job B" });
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    for (const person of [taro, hanako, jiro, saburo]) {
      await surfaceForTest(t.db, { organizationId, personId: person.id, jobId: jobA });
      await addTalentPoolMember(t.db, context(), {
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }
    await openCandidacyForTest(t.db, { personId: taro.id, jobId: jobA }); // advance + in_contact
    await seedScheduleDecision(hanako.id, jobB); // schedule + in_contact
    await seedInterest({
      personToken: jiro.subjectToken,
      jobId: jobA,
      direction: "job_to_person",
      kind: "offered",
    }); // considering only
    await saveCandidateEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        personId: saburo.id,
        grade: "S",
      },
    );

    const counts = await workStateCountsForPool(t.db, context(), { personId: hoshino.id }, pool.id);
    const flags = await flagsOf([taro.id, hanako.id, jiro.id, saburo.id]);
    const memberCount = (predicate: (personId: string) => boolean) =>
      [taro.id, hanako.id, jiro.id, saburo.id].filter(predicate).length;
    expect(counts).toEqual({
      members: 4,
      unevaluated: 3,
      evaluated: 1,
      considering: memberCount((id) => flags.get(id)?.considering === true),
      inContact: memberCount((id) => flags.get(id)?.inContact === true),
      decisionPending: memberCount((id) => flags.get(id)?.decisionPending === true),
    });
    expect(counts.decisionPending).toBe(2);
    expect(counts.inContact).toBe(2);
    expect(counts.considering).toBe(1);
  });

  it("the room's job count, the board aggregate, the ledger marker, the switcher rows, the queue page, and the one ledger badge agree on one seed", async () => {
    const jobA = await seedJob({ title: "Job A" });
    const jobB = await seedJob({ title: "Job B" });
    // A job with ZERO open decisions — the marker's negative face.
    const jobC = await seedJob({ title: "Job C" });
    await openCandidacyForTest(t.db, { personId: hanako.id, jobId: jobA });
    await surfaceForTest(t.db, { organizationId, personId: taro.id, jobId: jobA });
    await requestEvaluation(
      t.db,
      context(),
      { personId: null },
      {
        jobId: jobA,
        requesterPersonId: hoshino.id,
        evaluatorPersonId: hoshino.id,
        personIds: [taro.id],
      },
    );
    await seedScheduleDecision(jiro.id, jobB);
    await seedReplyDecision(saburo.id, jobB);

    // Job-scoped: the room's ledger count = the board's per-job aggregate.
    const aggregates = await withTransaction(t.db, async (tx) =>
      openDecisionAggregatesByJob(tx, context(), new Date()),
    );
    const countA = await countOpenDecisionsForJob(t.db, context(), jobA);
    const countB = await countOpenDecisionsForJob(t.db, context(), jobB);
    expect(countA).toBe(2); // advance + evaluate
    expect(countB).toBe(2); // schedule + reply
    expect(aggregates.get(jobA)?.count).toBe(countA);
    expect(aggregates.get(jobB)?.count).toBe(countB);

    // The jobs-ledger marker: hasPendingDecisions ⇔ the board's
    // count>0 ⇔ the room's count>0 — three faces of the SAME arm predicates,
    // pinned per job including the zero-decision negative.
    const ledgerRows = await listJobLedgerRows(t.db, context(), { side: "staff", personId: null });
    const ledger = new Map(ledgerRows.map((entry) => [entry.jobId, entry]));
    // The switcher rows are the marker's fourth face: the ledger's set and
    // order verbatim, with the same per-job flag.
    const switcher = await listJobSwitcherRows(t.db, context(), { side: "staff", personId: null });
    expect(switcher.map((row) => row.jobId)).toEqual(ledgerRows.map((row) => row.jobId));
    for (const [jobId, count] of [
      [jobA, countA],
      [jobB, countB],
      [jobC, await countOpenDecisionsForJob(t.db, context(), jobC)],
    ] as const) {
      const hasPendingDecisions = count > 0;
      expect(ledger.get(jobId)?.hasPendingDecisions).toBe(hasPendingDecisions);
      expect((aggregates.get(jobId)?.count ?? 0) > 0).toBe(hasPendingDecisions);
      expect(switcher.find((row) => row.jobId === jobId)?.hasPendingDecisions).toBe(
        hasPendingDecisions,
      );
    }
    expect(ledger.get(jobC)?.hasPendingDecisions).toBe(false);

    // The room list itself carries the same entries (under the cap).
    const room = await listEmployerDecisionsForJob(t.db, context(), { jobId: jobA });
    expect(room.entries).toHaveLength(countA);

    // Viewer-scoped (the sole full-staff owner+evaluator sees
    // everything): the ONE ledger count `countOpenDecisionsFor` — which the
    // queue tab and the shell badge both display — equals the page's
    // real row count and the board sum.
    const badge = await countOpenDecisionsFor(t.db, context(), hoshino.id);
    const pageRows = await listEmployerDecisionsPage(t.db, context(), { personId: hoshino.id });
    const boardSum = [...aggregates.values()].reduce((sum, entry) => sum + entry.count, 0);
    expect(badge).toBe(4);
    expect(pageRows.entries).toHaveLength(badge);
    expect(boardSum).toBe(badge);
  });

  it("the room count is ledger arithmetic past the render cap: 21 open decisions list 20 but count 21", async () => {
    const jobId = await seedJob();
    for (let index = 0; index < 21; index += 1) {
      const person = await seedPerson(`Candidate ${index}`);
      await openCandidacyForTest(t.db, { personId: person.id, jobId });
    }
    const { entries } = await listEmployerDecisionsForJob(t.db, context(), { jobId });
    expect(entries).toHaveLength(20);
    expect(await countOpenDecisionsForJob(t.db, context(), jobId)).toBe(21);
  });
});

describe("the assignee-only viewer gate on the thread leg (ADR-0149)", () => {
  /**
   * The core fixture: hoshino is the confidential job's sole assignee
   * (seedJob's owner), stranger is a full member NOT assigned to it, admin
   * is an active `admin` member — the escheat audience.
   */
  async function seedConfidentialJob() {
    const stranger = await seedMember("External Staff", "member");
    const admin = await seedMember("Admin Person", "admin");
    const confidentialJob = await seedJob({ title: "Confidential Role" });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: confidentialJob,
      assigneeOnly: true,
      actorPersonId: hoshino.id,
    });
    return { stranger, admin, confidentialJob };
  }

  const viewerFlags = async (personId: string | null, personIds: string[]) =>
    await progressStatesFor(t.db, context(), personIds, { personId });

  it("in_contact whose ONLY basis is an assignee-only job's thread holds for the assignee and vanishes for a non-assignee and an unbound viewer; a flag-off job's thread rides through for all (AC1, AC8)", async () => {
    const { stranger, confidentialJob } = await seedConfidentialJob();
    // taro's only contact basis: candidate participation in the confidential
    // job's thread. hanako is the flag-off control on an ordinary job.
    await seedThread(taro.id, confidentialJob);
    const openJob = await seedJob({ title: "Open Role" });
    await seedThread(hanako.id, openJob);

    const forAssignee = await viewerFlags(hoshino.id, [taro.id, hanako.id]);
    expect(forAssignee.get(taro.id)?.inContact).toBe(true);
    expect(forAssignee.get(hanako.id)?.inContact).toBe(true);

    const forStranger = await viewerFlags(stranger.id, [taro.id, hanako.id]);
    expect(forStranger.get(taro.id)?.inContact).toBe(false);
    expect(forStranger.get(hanako.id)?.inContact).toBe(true);

    const forUnbound = await viewerFlags(null, [taro.id, hanako.id]);
    expect(forUnbound.get(taro.id)?.inContact).toBe(false);
    expect(forUnbound.get(hanako.id)?.inContact).toBe(true);
  });

  it("counts prior contact on a visible job after the chat turns to an assignee-only job", async () => {
    const { stranger, confidentialJob } = await seedConfidentialJob();
    const openJob = await seedJob({ title: "Open Role" });
    // taro was contacted on the open job before the chat turned; hanako only ever on the confidential one.
    const threadId = await seedThread(taro.id, openJob);
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: confidentialJob } });
    await seedThread(hanako.id, confidentialJob);

    const inContact = async (personId: string | null) => {
      const flags = await viewerFlags(personId, [taro.id, hanako.id]);
      return [flags.get(taro.id)?.inContact, flags.get(hanako.id)?.inContact];
    };
    for (const personId of [stranger.id, null]) {
      expect(await inContact(personId)).toEqual([true, false]);
    }
    expect(await inContact(hoshino.id)).toEqual([true, true]);
  });

  it("a reply decision on an assignee-only job's thread pends for the assignee, never for a non-assignee or an unbound viewer (AC2)", async () => {
    const { stranger, confidentialJob } = await seedConfidentialJob();
    await seedReplyDecision(taro.id, confidentialJob);
    expect((await viewerFlags(hoshino.id, [taro.id])).get(taro.id)?.decisionPending).toBe(true);
    expect((await viewerFlags(stranger.id, [taro.id])).get(taro.id)?.decisionPending).toBe(false);
    expect((await viewerFlags(null, [taro.id])).get(taro.id)?.decisionPending).toBe(false);
  });

  it("escheat: once every assignee departs, the admin's chips show the thread again; a plain member's still do not (AC7)", async () => {
    const { stranger, admin, confidentialJob } = await seedConfidentialJob();
    await seedThread(taro.id, confidentialJob);
    // The sole assignee departs — membership removal is DELETE (ADR-0091),
    // which opens the predicate's escheat arm for active admins only.
    await t.db
      .delete(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, organizationId),
          eq(orgMemberships.personId, hoshino.id),
        ),
      );
    expect((await viewerFlags(admin.id, [taro.id])).get(taro.id)?.inContact).toBe(true);
    expect((await viewerFlags(stranger.id, [taro.id])).get(taro.id)?.inContact).toBe(false);
    // The departed assignee holds no active membership, so their own view
    // closes too — the same standing rule the seam applies everywhere.
    expect((await viewerFlags(hoshino.id, [taro.id])).get(taro.id)?.inContact).toBe(false);
  });
});
