import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  SHARING_END_GRACE_DAYS,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  answerAgreement,
  answerProposalTermsCore,
  recordAgreement,
  recordProposalTermsCore,
} from "./agreements";
import { endSelection, transitionCandidacy } from "./candidacies";
import { getConsentOverviewForPerson, recordIdentityAutoOpen, withdrawConsent } from "./consent";
import { getEngagementTimeline } from "./engagements";
import { answerProposal, proposeJobs, recordInterest } from "./interests";
import {
  grantMaterialShare,
  withdrawMaterialShare,
  listMaterialConsentHistoryForPerson,
  resolveMaterialMilestone,
} from "./material-disclosure";
import {
  findOpenThreadForPair,
  MessagingRefusedError,
  openThread,
  postMessage,
  switchThreadTopic,
} from "./messaging";
import { staffRecordViewer } from "./person-record-visibility";
import {
  candidacies,
  consentRecords,
  contactShareRecords,
  interests,
  jobs,
  materialConsentRecords,
  organizations,
  orgMemberships,
  type Person,
  persons,
  profileImportSources,
  threads,
} from "./schema";
import { resolvePairSharingClock, sweepEndedSharing } from "./sharing-end";
import {
  queueBehindPairLock,
  createTestDb,
  dissolveMutualForTest,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
  seedConversationInterviewSlotForTest,
} from "./testing/harness";
import { withTransaction } from "./transaction";

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Clock Person" },
  mobility: "open_to_move",
  openToWork: true,
};
const DAY = 24 * 60 * 60 * 1000;
/** N days ago, minute-offset for strict ordering. */
const daysAgo = (days: number, minutes = 0) => new Date(Date.now() - days * DAY + minutes * 60_000);

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;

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
  candidate = first(
    await t.db
      .insert(persons)
      .values({ name: "Taro Clock", resume: resume as CandidateProfile })
      .returning(),
  );
  employer = first(
    await t.db
      .insert(persons)
      .values({ name: "Hana Recruiter", resume: resume as CandidateProfile })
      .returning(),
  );
});

async function seedJob(title = "Founding Engineer"): Promise<string> {
  return first(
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
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** The record + the mutual reach (the full-grant fire point), then withdraw, then backdate the end. */
async function seedEndedCandidacy(jobId: string, endedAt: Date): Promise<string> {
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
  await reachMutualForTest(t.db, {
    personId: candidate.id,
    jobId,
    occurredAt: new Date(endedAt.getTime() - 5 * 60_000),
  });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: applied.candidacy.id,
    to: "withdrawn",
  });
  await t.db
    .update(candidacies)
    .set({
      appliedAt: new Date(endedAt.getTime() - 10 * 60_000),
      stateChangedAt: endedAt,
    })
    .where(eq(candidacies.id, applied.candidacy.id));
  return applied.candidacy.id;
}

/** A job at a named organization (the multi-organization cases). */
async function seedJobAt(orgId: string, title: string): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: orgId,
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
}

/** The record + mutual reach, then withdraw at a named organization, with the end instant pinned. */
async function seedEndedCandidacyAt(orgId: string, jobId: string, endedAt: Date): Promise<void> {
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
  await reachMutualForTest(t.db, {
    personId: candidate.id,
    jobId,
    occurredAt: new Date(endedAt.getTime() - 5 * 60_000),
  });
  await transitionCandidacy(t.db, staffRecordViewer({ organizationId: orgId }), {
    candidacyId: applied.candidacy.id,
    to: "withdrawn",
  });
  await t.db
    .update(candidacies)
    .set({ appliedAt: new Date(endedAt.getTime() - 10 * 60_000), stateChangedAt: endedAt })
    .where(eq(candidacies.id, applied.candidacy.id));
}

/** A person-owned stored-original material. */
async function seedMaterial(): Promise<string> {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId: candidate.id,
        kind: "file_document",
        ref: "imports/test/resume.pdf",
        label: "Resume.pdf",
        status: "drafted",
      })
      .returning(),
  ).id;
}

// A decline ends the mutual relationship.
async function seedDissolvedMutual(jobId: string, endedDaysAgo: number): Promise<string> {
  await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
  const mutualDaysAgo = endedDaysAgo + 1;
  await recordInterest(t.db, context(), {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: candidate.subjectToken,
    jobId,
    occurredAt: daysAgo(mutualDaysAgo),
  });
  const completed = await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId,
    occurredAt: daysAgo(mutualDaysAgo, 1),
  });
  const threadId = completed.openedThread?.id;
  if (threadId === undefined) throw new Error("mutual did not open a thread");
  await dissolveMutualForTest(t.db, {
    personId: candidate.id,
    jobId,
    employerToken: employer.subjectToken,
    occurredAt: daysAgo(endedDaysAgo, 2),
  });
  return threadId;
}

describe("sweepEndedSharing (the deterministic closure, AC1/AC2/AC8/AC12)", () => {
  it("one transaction closes consent, materials, and rooms together; the re-run writes nothing; contacts are untouched", async () => {
    const jobId = await seedJob();
    const materialId = await seedMaterial();
    const graceElapsedDays = SHARING_END_GRACE_DAYS + 1;
    await seedEndedCandidacy(jobId, daysAgo(graceElapsedDays));
    await grantMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    // A delivered contact — the clock's explicit non-subject (negative pin).
    await t.db.insert(contactShareRecords).values({
      provenance: "provided",
      occurredAt: daysAgo(graceElapsedDays),
      personToken: candidate.subjectToken,
      granteeOrganizationId: organizationId,
      subject: "email",
      grantTrigger: "application",
    });
    const contactsBefore = await t.db.select().from(contactShareRecords);
    expect(contactsBefore).toHaveLength(1);

    const result = await sweepEndedSharing(t.db);
    expect(result).toEqual({
      closedPairs: 1,
      withdrawnConsents: 1,
      closedMaterialShares: 1,
      closedThreads: 0,
      reachedLimit: false,
    });

    // (a) The clock's withdrawn row carries end_trigger; the fold reads none.
    const consentRows = await t.db.select().from(consentRecords);
    const withdrawnRows = consentRows.filter((row) => row.kind === "withdrawn");
    expect(withdrawnRows).toHaveLength(1);
    expect(withdrawnRows[0]).toMatchObject({ endTrigger: "engagement_ended", level: null });
    const overview = await getConsentOverviewForPerson(t.db, candidate.id);
    expect(overview?.grantees).toEqual([
      expect.objectContaining({ organizationId, activeLevel: "none" }),
    ]);
    // The ledger read carries the trigger for the record rail (AC12's data).
    expect(overview?.history[0]).toMatchObject({
      kind: "withdrawn",
      endTrigger: "engagement_ended",
    });

    // (b) The material share closed with the same trigger, same instant.
    const materialRows = await t.db.select().from(materialConsentRecords);
    const materialWithdrawn = materialRows.filter((row) => row.kind === "company_withdrawn");
    expect(materialWithdrawn).toHaveLength(1);
    expect(materialWithdrawn[0]).toMatchObject({
      materialId,
      granteeOrganizationId: organizationId,
      endTrigger: "engagement_ended",
    });
    expect(materialWithdrawn[0]?.occurredAt).toEqual(withdrawnRows[0]?.occurredAt);
    // The ledger read exposes the trigger, so the /privacy record can fold
    // the pair's closure into the consent side's one sentence.
    const materialHistory = await listMaterialConsentHistoryForPerson(t.db, candidate.id);
    expect(materialHistory?.filter((row) => row.kind === "company_withdrawn")).toMatchObject([
      { endTrigger: "engagement_ended" },
    ]);

    // (AC8) Contacts: grant-only ledger, unchanged in count and content.
    expect(await t.db.select().from(contactShareRecords)).toEqual(contactsBefore);

    // (AC2) Idempotence: the second sweep writes nothing anywhere.
    const rerun = await sweepEndedSharing(t.db);
    expect(rerun).toEqual({
      closedPairs: 0,
      withdrawnConsents: 0,
      closedMaterialShares: 0,
      closedThreads: 0,
      reachedLimit: false,
    });
    expect(await t.db.select().from(consentRecords)).toHaveLength(consentRows.length);
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(materialRows.length);
  });

  it("AC1: ONE pair carrying all three holdings closes all three at ONE instant", async () => {
    // The AC1 case above has no room; this one carries a grant, a material
    // share AND a room, so the three legs are proved to land together rather
    // than in three separate fixtures.
    const jobId = await seedJob();
    const materialId = await seedMaterial();
    const threadId = await seedDissolvedMutual(jobId, SHARING_END_GRACE_DAYS + 1);
    await grantMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId,
      granteeOrganizationId: organizationId,
    });

    const result = await sweepEndedSharing(t.db);
    expect(result).toEqual({
      closedPairs: 1,
      withdrawnConsents: 1,
      closedMaterialShares: 1,
      closedThreads: 1,
      reachedLimit: false,
    });

    // ONE instant across all three legs — the closure is a single moment, not
    // three writes that merely happened in one call.
    const [consentRow] = (await t.db.select().from(consentRecords)).filter(
      (row) => row.endTrigger !== null,
    );
    const [materialRow] = (await t.db.select().from(materialConsentRecords)).filter(
      (row) => row.endTrigger !== null,
    );
    const [thread] = await t.db.select().from(threads).where(eq(threads.id, threadId));
    expect(consentRow?.occurredAt).toBeDefined();
    expect(materialRow?.occurredAt).toEqual(consentRow?.occurredAt);
    expect(thread?.closedAt).toEqual(consentRow?.occurredAt);
  });

  it("closes the room of a dissolved candidacy-less mutual — dissolution trigger", async () => {
    const jobId = await seedJob();
    const threadId = await seedDissolvedMutual(jobId, SHARING_END_GRACE_DAYS + 1);

    const result = await sweepEndedSharing(t.db);
    expect(result.closedThreads).toBe(1);
    const [thread] = await t.db.select().from(threads).where(eq(threads.id, threadId));
    expect(thread?.closedAt).not.toBeNull();

    // The employer's decline that dissolved the mutual is a row of the
    // interests stream, never a consent row — the clock's consent leg wrote a
    // withdrawn row only because the mutual's fire point had granted full.
    const consentRows = await t.db.select().from(consentRecords);
    for (const row of consentRows.filter((row) => row.kind === "withdrawn")) {
      expect(row.endTrigger).toBe("engagement_ended");
    }
  });

  it("the closure ceiling bounds WRITES and still advances: a live pair never occupies the window", async () => {
    // The organization ids are FIXED so the resident sorts first: under a
    // query-side ceiling the window would return this pair every run and the
    // closable ones behind it would never be reached. Random ids would make
    // that a coin flip, and a starvation pin that only sometimes fires is no
    // pin at all.
    const liveOrg = first(
      await t.db
        .insert(organizations)
        .values({ id: "00000000-0000-4000-8000-000000000001", name: "Persistent Co." })
        .returning(),
    ).id;
    const closableOrg = first(
      await t.db
        .insert(organizations)
        .values({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff", name: "Closing Co." })
        .returning(),
    ).id;
    // The resident is an UNTRIAGED SCOUT: an open room whose pair the clock
    // reads as "not an engagement", so it is enumerated forever and closes
    // never. A pair with an ACTIVE candidacy is NOT the hazard — the
    // enumeration SQL excludes those outright, so a pin on one would prove nothing.
    const liveJob = await seedJobAt(liveOrg, "Live");
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: liveOrg,
      subject: { kind: "job", ref: liveJob },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    const closableJob = await seedJobAt(closableOrg, "Closable");
    await seedEndedCandidacyAt(closableOrg, closableJob, daysAgo(SHARING_END_GRACE_DAYS + 2));

    // Budget of one: the run must spend it on the pair it can actually close,
    // not on the resident it merely looked at.
    const firstRun = await sweepEndedSharing(t.db, { maxPairs: 1 });
    expect(firstRun.closedPairs).toBe(1);
    expect(firstRun.reachedLimit).toBe(true);

    // Nothing closable is left; the resident was read and skipped both times.
    const secondRun = await sweepEndedSharing(t.db, { maxPairs: 1 });
    expect(secondRun.closedPairs).toBe(0);
    expect(secondRun.reachedLimit).toBe(false);

    // The resident's room is untouched by either run — read and skipped.
    const [liveRoom] = await t.db.select().from(threads).where(eq(threads.organizationId, liveOrg));
    expect(liveRoom?.closedAt).toBeNull();
  });

  it("boundaries (AC3): grace not elapsed → no writes; a new engagement in grace stops the clock", async () => {
    // Pair A: ended, but inside the grace window.
    const jobA = await seedJob("Job A");
    await seedEndedCandidacy(jobA, daysAgo(SHARING_END_GRACE_DAYS - 1));
    expect(await sweepEndedSharing(t.db)).toEqual({
      closedPairs: 0,
      withdrawnConsents: 0,
      closedMaterialShares: 0,
      closedThreads: 0,
      reachedLimit: false,
    });

    // Pair regains an ACTIVE engagement: another job of the SAME organization.
    const jobB = await seedJob("Job B");
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: daysAgo(SHARING_END_GRACE_DAYS + 2) })
      .where(eq(candidacies.state, "withdrawn"));
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: jobB });
    expect(await sweepEndedSharing(t.db)).toEqual({
      closedPairs: 0,
      withdrawnConsents: 0,
      closedMaterialShares: 0,
      closedThreads: 0,
      reachedLimit: false,
    });
    expect((await t.db.select().from(consentRecords)).every((row) => row.kind === "granted")).toBe(
      true,
    );
  });

  it("edge (AC4): a pair the person already withdrew still gets its rooms and materials closed, with no second withdrawn row", async () => {
    const jobId = await seedJob();
    const materialId = await seedMaterial();
    const threadId = await seedDissolvedMutual(jobId, SHARING_END_GRACE_DAYS + 1);
    await grantMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    // The person's own explicit consent withdrawal — no end trigger.
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });

    const result = await sweepEndedSharing(t.db);
    expect(result).toEqual({
      closedPairs: 1,
      withdrawnConsents: 0,
      closedMaterialShares: 1,
      closedThreads: 1,
      reachedLimit: false,
    });
    const withdrawnRows = (await t.db.select().from(consentRecords)).filter(
      (row) => row.kind === "withdrawn",
    );
    expect(withdrawnRows).toHaveLength(1);
    expect(withdrawnRows[0]?.endTrigger).toBeNull();
    const [thread] = await t.db.select().from(threads).where(eq(threads.id, threadId));
    expect(thread?.closedAt).not.toBeNull();
  });
});

describe("closed rooms (AC5)", () => {
  it("postMessage refuses thread_closed on BOTH sides", async () => {
    const jobId = await seedJob();
    const threadId = await seedDissolvedMutual(jobId, SHARING_END_GRACE_DAYS + 1);
    await sweepEndedSharing(t.db);

    for (const [sender, side] of [
      [candidate, "candidate"],
      [employer, "employer"],
    ] as const) {
      const error = await postMessage(
        t.db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId,
          senderPersonId: sender.id,
          body: "closed?",
        },
        side,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(MessagingRefusedError);
      expect((error as MessagingRefusedError).reason).toBe("thread_closed");
    }
  });
});

describe("epoch re-arming (AC6/AC7)", () => {
  it("after a clock closure the identity arm re-fires on a new reach; a pair whose latest act is the person's own withdrawal stays blocked", async () => {
    const jobId = await seedJob();
    await seedEndedCandidacy(jobId, daysAgo(SHARING_END_GRACE_DAYS + 1));
    await sweepEndedSharing(t.db);

    // New epoch: a fresh reach re-arms the seam (default identity policy is
    // on_match) and grants full again.
    const rearmed = await withTransaction(t.db, (tx) =>
      recordIdentityAutoOpen(tx, {
        personId: candidate.id,
        granteeOrganizationId: organizationId,
        reachedMilestone: "match",
        trigger: "mutual_interest",
      }),
    );
    expect(rearmed).toEqual({ granted: true });
    const overview = await getConsentOverviewForPerson(t.db, candidate.id);
    expect(overview?.grantees[0]).toMatchObject({ activeLevel: "full" });

    // The person then withdraws by hand — the next reach must NOT re-fire.
    await withdrawConsent(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
    const blocked = await withTransaction(t.db, (tx) =>
      recordIdentityAutoOpen(tx, {
        personId: candidate.id,
        granteeOrganizationId: organizationId,
        reachedMilestone: "match",
        trigger: "mutual_interest",
      }),
    );
    expect(blocked).toEqual({ granted: false });
  });

  it("milestone reach restarts from the closure (AC7): pre-close reach stops counting, a newly opened record counts again", async () => {
    const jobId = await seedJob();
    await seedEndedCandidacy(jobId, daysAgo(SHARING_END_GRACE_DAYS + 1));
    expect(await resolveMaterialMilestone(t.db, context(), candidate.id)).toBe("match");

    await sweepEndedSharing(t.db);
    expect(await resolveMaterialMilestone(t.db, context(), candidate.id)).toBe("none");

    // The reunion opens a fresh record — the new epoch starts from match.
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    expect(await resolveMaterialMilestone(t.db, context(), candidate.id)).toBe("match");
  });
});

describe("the timeline's clock fields (R5 data)", () => {
  it("shareEndsAt is the last end + grace, only when the WHOLE pair ended", async () => {
    const jobA = await seedJob("Job A");
    const endedAt = daysAgo(5);
    await seedEndedCandidacy(jobA, endedAt);
    const timeline = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId: jobA,
    });
    expect(timeline?.ended).toBe(true);
    expect(timeline?.shareEndsAt).toEqual(
      new Date(endedAt.getTime() + SHARING_END_GRACE_DAYS * DAY),
    );

    // A second, ACTIVE engagement at the same organization silences the clock.
    const jobB = await seedJob("Job B");
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: jobB });
    const partial = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId: jobA,
    });
    expect(partial?.ended).toBe(true);
    expect(partial?.shareEndsAt).toBeNull();
    const active = await getEngagementTimeline(t.db, {
      personId: candidate.id,
      jobId: jobB,
    });
    expect(active?.ended).toBe(false);
    expect(active?.shareEndsAt).toBeNull();
  });
});

describe("resolvePairSharingClock (the sweep's and the reads' shared judgment)", () => {
  it("an untriaged scout is not an engagement and starts no clock", async () => {
    const jobId = await seedJob();
    // Employer-only interest, no person verb, no thread triage.
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: daysAgo(SHARING_END_GRACE_DAYS + 5),
    });
    const clock = await withTransaction(t.db, (tx) =>
      resolvePairSharingClock(tx, {
        personId: candidate.id,
        personToken: candidate.subjectToken,
        organizationId,
      }),
    );
    expect(clock).toEqual({
      allEnded: false,
      lastEndedAt: null,
      shareEndsAt: null,
      lastEnded: null,
    });
    expect(await sweepEndedSharing(t.db)).toEqual({
      closedPairs: 0,
      withdrawnConsents: 0,
      closedMaterialShares: 0,
      closedThreads: 0,
      reachedLimit: false,
    });
  });
});

describe("a job whose selection ended before an interview was proposed", () => {
  it.each([
    ["the person withdraws", "candidate"],
    ["the company passes", "staff"],
  ] as const)(
    "closes the pair 14 days after %s, and not a millisecond earlier",
    async (_name, side) => {
      const jobId = await seedJob();
      await reachMutualForTest(t.db, {
        personId: candidate.id,
        jobId,
        employerToken: employer.subjectToken,
        occurredAt: daysAgo(SHARING_END_GRACE_DAYS + 30),
      });
      // Mutual interest that nobody ends has no last day, however old it is.
      expect(await sweepEndedSharing(t.db)).toMatchObject({ closedPairs: 0 });

      const endedAt = daysAgo(3);
      await endSelection(
        t.db,
        side === "candidate" ? { side, personId: candidate.id } : { side, organizationId },
        { seat: { kind: "job", jobId, personId: candidate.id }, occurredAt: endedAt },
      );
      const closesAt = new Date(endedAt.getTime() + SHARING_END_GRACE_DAYS * DAY);
      expect(
        await withTransaction(t.db, (tx) =>
          resolvePairSharingClock(tx, {
            organizationId,
            personId: candidate.id,
            personToken: candidate.subjectToken,
          }),
        ),
      ).toEqual({
        allEnded: true,
        lastEndedAt: endedAt,
        shareEndsAt: closesAt,
        lastEnded: { kind: "job", jobId },
      });
      expect(
        await sweepEndedSharing(t.db, { now: () => new Date(closesAt.getTime() - 1) }),
      ).toMatchObject({ closedPairs: 0, withdrawnConsents: 0, closedThreads: 0 });
      expect(await sweepEndedSharing(t.db, { now: () => closesAt })).toMatchObject({
        closedPairs: 1,
        withdrawnConsents: 1,
        closedThreads: 1,
      });
    },
  );

  it("a second job with mutual interest keeps the name open after the company passed on the first", async () => {
    const passedOn = await seedJob("Job A");
    const standing = await seedJob("Job B");
    for (const jobId of [passedOn, standing]) {
      await reachMutualForTest(t.db, { personId: candidate.id, jobId, occurredAt: daysAgo(40) });
    }
    await endSelection(
      t.db,
      { side: "staff", organizationId },
      {
        seat: { kind: "job", jobId: passedOn, personId: candidate.id },
        occurredAt: daysAgo(SHARING_END_GRACE_DAYS + 5),
      },
    );
    expect(await sweepEndedSharing(t.db)).toMatchObject({ closedPairs: 0 });
    await endSelection(
      t.db,
      { side: "staff", organizationId },
      {
        seat: { kind: "job", jobId: standing, personId: candidate.id },
        occurredAt: daysAgo(SHARING_END_GRACE_DAYS + 1),
      },
    );
    expect(await sweepEndedSharing(t.db)).toMatchObject({ closedPairs: 1, withdrawnConsents: 1 });
  });
});

describe("interest shown again after a withdrawal", () => {
  const showInterest = (jobId: string, occurredAt: Date) =>
    recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt,
    });
  const clock = () =>
    withTransaction(t.db, (tx) =>
      resolvePairSharingClock(tx, {
        personId: candidate.id,
        personToken: candidate.subjectToken,
        organizationId,
      }),
    );
  const closed = {
    closedPairs: 0,
    withdrawnConsents: 0,
    closedMaterialShares: 0,
    closedThreads: 0,
  };

  it("stops the 14 days that the withdrawal started, and the company's later pass starts them anew", async () => {
    const jobId = await seedJob();
    const withdrawnAt = daysAgo(60);
    const dayAfter = (days: number) => new Date(withdrawnAt.getTime() + days * DAY);
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
      occurredAt: daysAgo(70),
    });
    await endSelection(
      t.db,
      { side: "candidate", personId: candidate.id },
      { seat: { kind: "job", jobId, personId: candidate.id }, occurredAt: withdrawnAt },
    );
    expect((await clock()).shareEndsAt).toEqual(dayAfter(SHARING_END_GRACE_DAYS));

    await showInterest(jobId, dayAfter(10));
    expect(await clock()).toMatchObject({ allEnded: false, shareEndsAt: null });
    expect(await sweepEndedSharing(t.db, { now: () => dayAfter(15) })).toMatchObject(closed);

    await endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "job", jobId, personId: candidate.id }, occurredAt: dayAfter(20) },
    );
    const closesAt = dayAfter(20 + SHARING_END_GRACE_DAYS);
    expect(
      await sweepEndedSharing(t.db, { now: () => new Date(closesAt.getTime() - 1) }),
    ).toMatchObject(closed);
    expect(await sweepEndedSharing(t.db, { now: () => closesAt })).toMatchObject({
      closedPairs: 1,
      withdrawnConsents: 1,
      closedThreads: 1,
    });
  });

  it("does not stop the 14 days for an interest row that renewed nothing", async () => {
    const jobId = await seedJob();
    const endedAt = daysAgo(5);
    await seedEndedCandidacy(jobId, endedAt);
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: daysAgo(4),
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      personToken: candidate.subjectToken,
      jobId,
      kind: "interested",
    });
    expect((await clock()).shareEndsAt).toEqual(
      new Date(endedAt.getTime() + SHARING_END_GRACE_DAYS * DAY),
    );
  });
});

describe("a selection on agreed terms in the pair's clock", () => {
  const NOTHING_CLOSED = {
    closedPairs: 0,
    withdrawnConsents: 0,
    closedMaterialShares: 0,
    closedThreads: 0,
    reachedLimit: false,
  };

  const readClock = async () =>
    await withTransaction(t.db, (tx) =>
      resolvePairSharingClock(tx, {
        personId: candidate.id,
        personToken: candidate.subjectToken,
        organizationId,
      }),
    );

  const nameLevel = async () =>
    (await getConsentOverviewForPerson(t.db, candidate.id))?.grantees.map(
      (grantee) => grantee.activeLevel,
    );

  const chatClosedAts = async () =>
    (await t.db.select().from(threads).where(eq(threads.organizationId, organizationId))).map(
      (row) => row.closedAt,
    );

  /** The company's voice: recording terms takes a member of the organization. */
  async function makeEmployerAdmin(): Promise<void> {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
  }

  /** A selection on a job with the pair's chat open (the company's side of the mutual is a person). */
  async function seedJobSelection(jobId: string): Promise<string> {
    const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      employerToken: employer.subjectToken,
      // Before every end a test here gives the selection.
      occurredAt: daysAgo(70),
    });
    return applied.candidacy.id;
  }

  async function endJobSelection(candidacyId: string, endedAt: Date): Promise<void> {
    await transitionCandidacy(t.db, staffRecordViewer(context()), { candidacyId, to: "withdrawn" });
    await t.db
      .update(candidacies)
      .set({ appliedAt: new Date(endedAt.getTime() - 10 * 60_000), stateChangedAt: endedAt })
      .where(eq(candidacies.id, candidacyId));
  }

  /** Terms proposed without a job and answered with interest: the pair has no job at all. */
  async function seedProposedTerms(): Promise<{ agreementId: string; threadId: string }> {
    await makeEmployerAdmin();
    const exposureJobId = await seedJob("Exposure only");
    await seedEngineExposure(t.db, context(), {
      personToken: candidate.subjectToken,
      jobId: exposureJobId,
    });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: candidate.subjectToken,
      jobIds: [],
      terms: true,
    });
    const agreementId = proposed.terms?.agreementId;
    if (agreementId === undefined) throw new Error("the proposal recorded no terms");
    await answerProposal(t.db, {
      personToken: candidate.subjectToken,
      organizationId,
      agreementId,
      answer: "interested",
    });
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
    if (room === undefined) throw new Error("the answer did not open the pair's chat");
    return { agreementId, threadId: room.id };
  }

  /** Terms recorded in the pair's open chat; `answer` null leaves them unanswered. */
  async function seedChatTerms(
    answer: "proceed" | "decline" | null,
  ): Promise<{ agreementId: string; threadId: string }> {
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
    if (room === undefined) throw new Error("the pair has no open chat");
    const recorded = await recordAgreement(t.db, context(), {
      actorPersonId: employer.id,
      threadId: room.id,
    });
    if (answer !== null) {
      await answerAgreement(t.db, {
        personToken: candidate.subjectToken,
        agreementId: recorded.agreementId,
        answer,
      });
    }
    return { agreementId: recorded.agreementId, threadId: room.id };
  }

  /** The first interview proposal opens the selection on the terms; then it ends at `endedAt`. */
  async function seedEndedTermsSelection(agreementId: string, endedAt: Date): Promise<void> {
    const startsAt = new Date(Date.now() + 2 * DAY);
    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: slot.candidacyId,
      to: "withdrawn",
    });
    await t.db
      .update(candidacies)
      .set({ appliedAt: new Date(endedAt.getTime() - 10 * 60_000), stateChangedAt: endedAt })
      .where(eq(candidacies.id, slot.candidacyId));
  }

  /** Agreed terms without an interview between any person and any company: alive, no end. */
  async function seedOpenTermsBetween(orgId: string, personId: string): Promise<void> {
    const { agreementId } = await withTransaction(t.db, (tx) =>
      recordProposalTermsCore(tx, {
        organizationId: orgId,
        personId,
        actorPersonId: employer.id,
        occurredAt: daysAgo(30),
      }),
    );
    await withTransaction(t.db, (tx) =>
      answerProposalTermsCore(tx, {
        agreementId,
        personId,
        answer: "interested",
        occurredAt: daysAgo(29),
      }),
    );
  }

  it("the open agreed terms of another person or another company do not hold this pair open", async () => {
    const { agreementId } = await seedProposedTerms();
    const endedAt = daysAgo(SHARING_END_GRACE_DAYS + 1);
    await seedEndedTermsSelection(agreementId, endedAt);
    const bystander = first(
      await t.db
        .insert(persons)
        .values({ name: "Jiro Bystander", resume: resume as CandidateProfile })
        .returning(),
    );
    const otherOrgId = first(
      await t.db.insert(organizations).values({ name: "Other Ltd." }).returning(),
    ).id;
    await seedOpenTermsBetween(organizationId, bystander.id);
    await seedOpenTermsBetween(otherOrgId, candidate.id);

    expect((await readClock()).allEnded).toBe(true);
    expect((await sweepEndedSharing(t.db)).closedPairs).toBe(1);
  });

  it("a seat on agreed terms that ran twice ends at the later of its two ends", async () => {
    const { agreementId, threadId } = await seedProposedTerms();
    const laterEnd = daysAgo(3);
    await seedEndedTermsSelection(agreementId, laterEnd);
    // An earlier run of the same seat, written after the later one: only the
    // active record of a seat is unique, so a seat can hold both.
    const [ran] = await t.db
      .select()
      .from(candidacies)
      .where(eq(candidacies.personId, candidate.id));
    if (ran === undefined) throw new Error("the selection on the terms is missing");
    const { id: _id, ...earlierRun } = ran;
    await t.db.insert(candidacies).values({
      ...earlierRun,
      appliedAt: daysAgo(10),
      stateChangedAt: daysAgo(9),
    });

    expect(await readClock()).toEqual({
      allEnded: true,
      lastEndedAt: laterEnd,
      shareEndsAt: new Date(laterEnd.getTime() + SHARING_END_GRACE_DAYS * DAY),
      lastEnded: { kind: "agreement", agreementId, threadId },
    });
  });

  it("keeps the deadline and revoked documents until a fresh yes starts another selection", async () => {
    const { agreementId } = await seedProposedTerms();
    await seedEndedTermsSelection(agreementId, daysAgo(3));
    const before = await readClock();
    const consent = {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId: await seedMaterial(),
      granteeOrganizationId: organizationId,
    };
    await grantMaterialShare(t.db, consent);
    await withdrawMaterialShare(t.db, consent);
    const grants = await t.db.select().from(consentRecords);
    const documents = await t.db.select().from(materialConsentRecords);
    await seedChatTerms("decline");
    expect(await readClock()).toEqual(before);
    const pending = await seedChatTerms(null);
    expect(await readClock()).toEqual(before);
    await answerAgreement(t.db, {
      personToken: candidate.subjectToken,
      agreementId: pending.agreementId,
      answer: "proceed",
    });
    expect(await readClock()).toMatchObject({ allEnded: false });
    expect(await t.db.select().from(consentRecords)).toEqual(grants);
    expect(await t.db.select().from(materialConsentRecords)).toEqual(documents);
    const endedAt = daysAgo(1);
    await seedEndedTermsSelection(pending.agreementId, endedAt);
    expect(await readClock()).toMatchObject({ allEnded: true, lastEndedAt: endedAt });
  });

  it("lapses a fresh chat question when closure wins the race to answer", async () => {
    const { agreementId } = await seedProposedTerms();
    const personToken = candidate.subjectToken;
    await seedEndedTermsSelection(agreementId, daysAgo(SHARING_END_GRACE_DAYS + 1));
    const pending = await seedChatTerms(null);
    const [closed, answered] = await queueBehindPairLock(t.db, { organizationId, personToken }, [
      () => sweepEndedSharing(t.db),
      () =>
        answerAgreement(t.db, { personToken, agreementId: pending.agreementId, answer: "proceed" }),
    ]);
    expect(closed).toMatchObject({ status: "fulfilled", value: { closedThreads: 1 } });
    expect(answered).toMatchObject({ status: "rejected", reason: { reason: "no_open_agreement" } });
    expect(await nameLevel()).toEqual(["none"]);
  });

  it("keeps an unbound proposal through closure and opens a separate chat only on interest", async () => {
    const { agreementId, threadId } = await seedProposedTerms();
    const personToken = candidate.subjectToken;
    await seedEndedTermsSelection(agreementId, daysAgo(SHARING_END_GRACE_DAYS + 1));
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken,
      jobIds: [],
      terms: true,
    });
    expect(await sweepEndedSharing(t.db)).toMatchObject({ closedThreads: 1 });
    expect(await nameLevel()).toEqual(["none"]);
    const grants = await t.db.select().from(consentRecords);
    const result = await answerProposal(t.db, {
      organizationId,
      personToken,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    expect(result.threadId).not.toBe(threadId);
    expect(await chatClosedAts()).toEqual(expect.arrayContaining([null, expect.any(Date)]));
    expect(await nameLevel()).toEqual(["full"]);
    expect(await t.db.select().from(consentRecords)).toEqual(expect.arrayContaining(grants));
  });

  it("a pair only on agreed terms closes 14 days after that selection ended, and not a millisecond earlier", async () => {
    const { agreementId, threadId } = await seedProposedTerms();
    const materialId = await seedMaterial();
    await grantMaterialShare(t.db, {
      personId: candidate.id,
      actorPersonId: candidate.id,
      materialId,
      granteeOrganizationId: organizationId,
    });
    const endedAt = daysAgo(3);
    await seedEndedTermsSelection(agreementId, endedAt);
    const closesAt = new Date(endedAt.getTime() + SHARING_END_GRACE_DAYS * DAY);

    expect(await readClock()).toEqual({
      allEnded: true,
      lastEndedAt: endedAt,
      shareEndsAt: closesAt,
      lastEnded: { kind: "agreement", agreementId, threadId },
    });

    const before = await sweepEndedSharing(t.db, { now: () => new Date(closesAt.getTime() - 1) });
    expect(before).toEqual(NOTHING_CLOSED);
    expect(await nameLevel()).toEqual(["full"]);

    const at = await sweepEndedSharing(t.db, { now: () => closesAt });
    expect(at).toEqual({
      closedPairs: 1,
      withdrawnConsents: 1,
      closedMaterialShares: 1,
      closedThreads: 1,
      reachedLimit: false,
    });
    expect(await nameLevel()).toEqual(["none"]);
    expect(await chatClosedAts()).toEqual([closesAt]);
  });

  it("agreed terms without an interview keep the pair open after the selection on a job ended", async () => {
    await makeEmployerAdmin();
    const jobId = await seedJob();
    await endJobSelection(await seedJobSelection(jobId), daysAgo(5));
    await seedChatTerms("proceed");

    expect(await readClock()).toEqual({
      allEnded: false,
      lastEndedAt: null,
      shareEndsAt: null,
      lastEnded: null,
    });
    const swept = await sweepEndedSharing(t.db, {
      now: () => new Date(Date.now() + (SHARING_END_GRACE_DAYS + 30) * DAY),
    });
    expect(swept).toEqual(NOTHING_CLOSED);
    expect(await nameLevel()).toEqual(["full"]);
    expect(await chatClosedAts()).toEqual([null]);
  });

  it.each([
    ["the person withdraws", "candidate"],
    ["the company passes", "staff"],
  ] as const)(
    "agreed terms that never had an interview end when %s, and the pair closes 14 days after that end, not a millisecond earlier",
    async (_name, side) => {
      await makeEmployerAdmin();
      const jobId = await seedJob();
      await endJobSelection(await seedJobSelection(jobId), daysAgo(20));
      const { agreementId, threadId } = await seedChatTerms("proceed");
      // Another person's open terms here, and this person's at another company, are not this pair's.
      const bystander = first(
        await t.db
          .insert(persons)
          .values({ name: "Jiro Bystander", resume: resume as CandidateProfile })
          .returning(),
      );
      const otherOrgId = first(
        await t.db.insert(organizations).values({ name: "Other Ltd." }).returning(),
      ).id;
      await seedOpenTermsBetween(organizationId, bystander.id);
      await seedOpenTermsBetween(otherOrgId, candidate.id);
      expect((await readClock()).allEnded).toBe(false);

      const endedAt = daysAgo(3);
      await endSelection(
        t.db,
        side === "candidate" ? { side, personId: candidate.id } : { side, organizationId },
        { seat: { kind: "agreement", agreementId }, occurredAt: endedAt },
      );
      const closesAt = new Date(endedAt.getTime() + SHARING_END_GRACE_DAYS * DAY);
      expect(await readClock()).toEqual({
        allEnded: true,
        lastEndedAt: endedAt,
        shareEndsAt: closesAt,
        lastEnded: { kind: "agreement", agreementId, threadId },
      });
      expect(
        await sweepEndedSharing(t.db, { now: () => new Date(closesAt.getTime() - 1) }),
      ).toEqual(NOTHING_CLOSED);
      expect(await nameLevel()).toEqual(["full"]);
      expect(await sweepEndedSharing(t.db, { now: () => closesAt })).toMatchObject({
        closedPairs: 1,
        withdrawnConsents: 1,
        closedThreads: 1,
      });
      expect(await nameLevel()).toEqual(["none"]);
    },
  );

  it("an interview in progress on agreed terms keeps the pair open after the selection on a job ended", async () => {
    await makeEmployerAdmin();
    const jobId = await seedJob();
    await endJobSelection(await seedJobSelection(jobId), daysAgo(SHARING_END_GRACE_DAYS + 5));
    const { agreementId } = await seedChatTerms("proceed");
    const startsAt = new Date(Date.now() + 2 * DAY);
    await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
    });

    expect((await readClock()).allEnded).toBe(false);
    expect(await sweepEndedSharing(t.db)).toEqual(NOTHING_CLOSED);
    expect(await chatClosedAts()).toEqual([null]);
  });

  it("the period starts at the later end when the job ended first and the terms second", async () => {
    await makeEmployerAdmin();
    const jobId = await seedJob();
    await endJobSelection(await seedJobSelection(jobId), daysAgo(20));
    const { agreementId, threadId } = await seedChatTerms("proceed");
    const termsEndedAt = daysAgo(3);
    await seedEndedTermsSelection(agreementId, termsEndedAt);

    expect(await readClock()).toEqual({
      allEnded: true,
      lastEndedAt: termsEndedAt,
      shareEndsAt: new Date(termsEndedAt.getTime() + SHARING_END_GRACE_DAYS * DAY),
      lastEnded: { kind: "agreement", agreementId, threadId },
    });
    expect(await sweepEndedSharing(t.db)).toEqual(NOTHING_CLOSED);
    expect(await nameLevel()).toEqual(["full"]);
  });

  it("the period starts at the later end when the terms ended first and the job second", async () => {
    await makeEmployerAdmin();
    const jobId = await seedJob();
    const candidacyId = await seedJobSelection(jobId);
    const { agreementId } = await seedChatTerms("proceed");
    await seedEndedTermsSelection(agreementId, daysAgo(20));
    const jobEndedAt = daysAgo(3);
    await endJobSelection(candidacyId, jobEndedAt);

    expect(await readClock()).toEqual({
      allEnded: true,
      lastEndedAt: jobEndedAt,
      shareEndsAt: new Date(jobEndedAt.getTime() + SHARING_END_GRACE_DAYS * DAY),
      lastEnded: { kind: "job", jobId },
    });
  });

  it.each([
    ["unanswered", null],
    ["passed on", "decline"],
  ] as const)(
    "terms that are %s are no selection: the job's end alone closes the pair",
    async (_label, answer) => {
      await makeEmployerAdmin();
      const jobId = await seedJob();
      const endedAt = daysAgo(SHARING_END_GRACE_DAYS + 1);
      await endJobSelection(await seedJobSelection(jobId), endedAt);
      await seedChatTerms(answer);

      expect(await readClock()).toEqual({
        allEnded: true,
        lastEndedAt: endedAt,
        shareEndsAt: new Date(endedAt.getTime() + SHARING_END_GRACE_DAYS * DAY),
        lastEnded: { kind: "job", jobId },
      });
      expect((await sweepEndedSharing(t.db)).closedPairs).toBe(1);
      expect(await nameLevel()).toEqual(["none"]);
    },
  );

  it("agreed terms whose chat is closed do not hold a later period open", async () => {
    await makeEmployerAdmin();
    const firstJobId = await seedJob("First job");
    const firstCandidacyId = await seedJobSelection(firstJobId);
    const { threadId } = await seedChatTerms("proceed");
    // The chat of those terms is closed; no interview was ever proposed on them.
    await endJobSelection(firstCandidacyId, daysAgo(60));
    await t.db
      .update(threads)
      .set({ closedAt: daysAgo(40) })
      .where(eq(threads.id, threadId));

    const laterJobId = await seedJob("Later job");
    const laterEndedAt = daysAgo(SHARING_END_GRACE_DAYS + 1);
    await seedEndedCandidacyAt(organizationId, laterJobId, laterEndedAt);

    expect(await readClock()).toEqual({
      allEnded: true,
      lastEndedAt: laterEndedAt,
      shareEndsAt: new Date(laterEndedAt.getTime() + SHARING_END_GRACE_DAYS * DAY),
      lastEnded: { kind: "job", jobId: laterJobId },
    });
    expect((await sweepEndedSharing(t.db)).closedPairs).toBe(1);
  });

  it("agreed terms that are an earlier topic of the chat keep the pair open after the chat turned to a job", async () => {
    const { agreementId, threadId } = await seedProposedTerms();
    const jobId = await seedJob("The job the chat turned to");
    await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: jobId } });
    await endJobSelection(await seedJobSelection(jobId), daysAgo(SHARING_END_GRACE_DAYS + 6));

    expect(await sweepEndedSharing(t.db)).toEqual(NOTHING_CLOSED);
    expect(await nameLevel()).toEqual(["full"]);
    expect(await chatClosedAts()).toEqual([null]);

    // The reason: the company can still propose an interview on the earlier topic.
    const startsAt = new Date(Date.now() + 2 * DAY);
    const slot = await seedConversationInterviewSlotForTest(t.db, context(), {
      topic: { kind: "agreement", agreementId },
      personId: candidate.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
    });
    expect(slot.candidacyId).not.toBeNull();
  });
});
