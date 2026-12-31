import type { CandidateProfile, OrgMemberRole } from "@matchwire/schema";
import { ZodError } from "zod";
import { staffRecordViewer } from "./person-record-visibility";
import { and, asc, eq } from "drizzle-orm";
import { vi, onTestFinished, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DeclineInputError,
  InvalidCandidacyTransitionError,
  latestDecisionRecordForCandidacy,
  transitionCandidacy,
} from "./candidacies";
import {
  CandidacyNotActiveError,
  cancelInterviewSlot,
  confirmInterviewSlot,
  InterviewNotDoneError,
  InterviewSlotNotFoundError,
  proposeInterviewSlot,
  recordCandidateInterviewVerdict,
  recordInterviewVerdict,
} from "./interview-slots";
import { observe } from "./testing/lock-race";
import { waitForLockWaiters } from "./testing/lock-waiters";
import { saveJobPeople } from "./job-staff";
import {
  candidacies,
  candidacyDecisionRecords,
  candidacyTransitions,
  type InterviewSlot,
  interviewSlots,
  jobs,
  matchDeclines,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  return error;
}

let t: TestDb;
let organizationId: string;
/** Full-staff owners of the seeded job. */
let hoshino: Person;
let sato: Person;
/** The applicant. */
let taro: Person;
/** A second candidate (the someone-else's-slot case). */
let hanako: Person;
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
    await t.db.insert(organizations).values({ name: "Result Pair Ltd." }).returning(),
  ).id;
  hoshino = await seedMember("Hajime Hoshino", "member");
  sato = await seedMember("Minoru Sato", "member");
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

async function seedMember(name: string, role: OrgMemberRole = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: person.id, role });
  return person;
}

async function seedJob(overrides: { owners?: string[] } = {}): Promise<string> {
  const id = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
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

/**
 * A candidacy at `interviewing` whose confirmed slot is already PAST — the
 * INTERVIEW_DONE shape both verdict verbs operate on.
 */
async function seedDoneInterview(input: { person?: Person; jobId?: string } = {}) {
  const person = input.person ?? taro;
  const job = input.jobId ?? jobId;
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId: job });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "interviewing",
  });
  const slot = await seedInterviewSlotForTest(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: daysFromNow(-1),
  });
  const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  return { candidacy, slot: confirmed, person, jobId: job };
}

async function reloadSlot(slotId: string): Promise<InterviewSlot> {
  return first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId)));
}

async function candidacyState(candidacyId: string): Promise<string> {
  return first(
    await t.db
      .select({ state: candidacies.state })
      .from(candidacies)
      .where(eq(candidacies.id, candidacyId)),
  ).state;
}

/** The stored side of each interview_result_recorded delivery for one dedupe key, by recipient token. */
async function resultSides(dedupeKey: string): Promise<Record<string, string | null>> {
  const rows = await t.db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      addressedTo: notificationDeliveries.addressedTo,
    })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.kind, "interview_result_recorded"),
        eq(notificationDeliveries.dedupeKey, dedupeKey),
      ),
    );
  return Object.fromEntries(rows.map((row) => [row.recipientToken, row.addressedTo]));
}

/** interview_result_recorded deliveries for one dedupe key (recipient tokens, sorted). */
async function resultRecipients(dedupeKey: string): Promise<string[]> {
  const rows = await t.db
    .select({ recipientToken: notificationDeliveries.recipientToken })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.kind, "interview_result_recorded"),
        eq(notificationDeliveries.dedupeKey, dedupeKey),
      ),
    );
  return rows.map((row) => row.recipientToken).sort();
}

async function resultDeliveryCount(): Promise<number> {
  return (
    await t.db
      .select({ id: notificationDeliveries.id })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "interview_result_recorded"))
  ).length;
}

describe("recordInterviewVerdict (employer)", () => {
  it("passed: records the verdict, leaves the candidacy state untouched, and notifies the candidate once", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const written = await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "passed",
    });
    expect(written.employerVerdict).toBe("passed");
    expect(written.employerVerdictAt).not.toBeNull();
    expect(await candidacyState(candidacy.id)).toBe("interviewing");
    // Positive → ONE in_app delivery to the candidate; re-record dedupes.
    expect(await resultRecipients(`result:${slot.id}:employer`)).toEqual([taro.subjectToken]);
    expect(await resultSides(`result:${slot.id}:employer`)).toEqual({
      [taro.subjectToken]: "candidate",
    });
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    expect(await resultRecipients(`result:${slot.id}:employer`)).toEqual([taro.subjectToken]);
  });

  it("records a decline verdict and transition atomically without result notifications", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const before = await resultDeliveryCount();
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "declined",
      actorToken: hoshino.subjectToken,
    });
    const reloaded = await reloadSlot(slot.id);
    expect(reloaded.employerVerdict).toBe("declined");
    expect(await candidacyState(candidacy.id)).toBe("declined");
    const [transition] = await t.db
      .select()
      .from(candidacyTransitions)
      .where(
        and(
          eq(candidacyTransitions.candidacyId, candidacy.id),
          eq(candidacyTransitions.toState, "declined"),
        ),
      );
    expect(transition?.fromState).toBe("interviewing");
    expect(transition?.actorToken).toBe(hoshino.subjectToken);
    // Negative verdicts ride ONLY the terminal transition surfaces (ADR-0084).
    expect(await resultDeliveryCount()).toBe(before);
  });

  it("declined with a reason: the verdict, the transition, and the suppression record are one atomic write (ADR-0137)", async () => {
    const { candidacy, slot, person, jobId: seatJobId } = await seedDoneInterview();
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "declined",
      actorToken: hoshino.subjectToken,
      decline: {
        kind: "timing_not_now",
        resumeAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });
    expect((await reloadSlot(slot.id)).employerVerdict).toBe("declined");
    expect(await candidacyState(candidacy.id)).toBe("declined");
    const declineRows = await t.db.select().from(matchDeclines);
    expect(declineRows).toHaveLength(1);
    expect(declineRows[0]).toMatchObject({
      personId: person.id,
      jobId: seatJobId,
      kind: "timing_not_now",
      decidedBy: hoshino.id,
    });
    expect(declineRows[0]?.resumeAt).toBeInstanceOf(Date);
  });

  it("a reason on a passed verdict throws DeclineInputError with zero writes — never a silent ignore", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    await expectError(
      recordInterviewVerdict(t.db, context(), {
        slotId: slot.id,
        verdict: "passed",
        decline: { kind: "requirements_unmet" },
      }),
      DeclineInputError,
    );
    expect((await reloadSlot(slot.id)).employerVerdict).toBeNull();
    expect(await candidacyState(candidacy.id)).toBe("interviewing");
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });

  it("refuses a slot that is not a completed interview — future confirmed, past proposed, cancelled — with zero writes", async () => {
    const { candidacy } = await seedDoneInterview();
    // Future confirmed on a second candidacy (confirmed unique is per
    // candidacy), opened without a done slot: a started confirmed slot can no
    // longer be cancelled to make room.
    const { candidacy: other } = await openCandidacyForTest(t.db, {
      personId: hanako.id,
      jobId,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: other.id,
      to: "interviewing",
    });
    const future = await proposeInterviewSlot(t.db, context(), {
      candidacyId: other.id,
      startsAt: daysFromNow(2),
    });
    const futureConfirmed = await confirmInterviewSlot(t.db, context(), { slotId: future.id });
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: futureConfirmed.id, verdict: "passed" }),
      InterviewNotDoneError,
    );
    const pastProposed = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-2),
    });
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: pastProposed.id, verdict: "passed" }),
      InterviewNotDoneError,
    );
    // Cancelled (before its start) = the interview did not happen; a
    // cancelled slot is never INTERVIEW_DONE.
    const cancelled = await cancelInterviewSlot(t.db, context(), { slotId: futureConfirmed.id });
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: cancelled.id, verdict: "passed" }),
      InterviewNotDoneError,
    );
    for (const slotId of [futureConfirmed.id, pastProposed.id]) {
      const row = await reloadSlot(slotId);
      expect(row.employerVerdict).toBeNull();
      expect(row.employerVerdictAt).toBeNull();
    }
  });

  it("refuses an invisible slot and a terminal candidacy", async () => {
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: "garbage", verdict: "passed" }),
      InterviewSlotNotFoundError,
    );
    const { candidacy, slot } = await seedDoneInterview();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
    });
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" }),
      CandidacyNotActiveError,
    );
    expect((await reloadSlot(slot.id)).employerVerdict).toBeNull();
  });
});

describe("ends_at-based completion boundary on both verdict verbs", () => {
  const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);

  /** An interviewing candidacy with a confirmed slot at the given instants. */
  async function seedConfirmed(person: Person, startsAt: Date, endsAt?: Date) {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt,
      endsAt,
    });
    return { candidacy, slot: await confirmInterviewSlot(t.db, context(), { slotId: slot.id }) };
  }

  it("refuses BOTH sides mid-interview (started, effective end ahead) with zero writes", async () => {
    const { slot } = await seedConfirmed(taro, minutesFromNow(-5));
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" }),
      InterviewNotDoneError,
    );
    await expectError(
      recordCandidateInterviewVerdict(t.db, {
        personId: taro.id,
        slotId: slot.id,
        verdict: "continue",
      }),
      InterviewNotDoneError,
    );
    const row = await reloadSlot(slot.id);
    expect(row.employerVerdict).toBeNull();
    expect(row.candidateVerdict).toBeNull();
  });

  it("records BOTH sides once the default window passed (no ends_at)", async () => {
    const { slot } = await seedConfirmed(taro, minutesFromNow(-61));
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    await recordCandidateInterviewVerdict(t.db, {
      personId: taro.id,
      slotId: slot.id,
      verdict: "continue",
    });
    const row = await reloadSlot(slot.id);
    expect(row.employerVerdict).toBe("passed");
    expect(row.candidateVerdict).toBe("continue");
  });

  it("ends_at wins over the default in BOTH directions — an early end records, a late end refuses", async () => {
    // Shorter than the default: ends_at passed while starts_at + 60min is ahead.
    const early = await seedConfirmed(taro, minutesFromNow(-30), minutesFromNow(-1));
    await recordInterviewVerdict(t.db, context(), { slotId: early.slot.id, verdict: "passed" });
    expect((await reloadSlot(early.slot.id)).employerVerdict).toBe("passed");
    // Longer than the default: starts_at + 60min passed but ends_at is ahead.
    const late = await seedConfirmed(hanako, minutesFromNow(-90), minutesFromNow(10));
    await expectError(
      recordInterviewVerdict(t.db, context(), { slotId: late.slot.id, verdict: "passed" }),
      InterviewNotDoneError,
    );
    expect((await reloadSlot(late.slot.id)).employerVerdict).toBeNull();
  });
});

describe("interview decision ledger records accompany verdicts", () => {
  const ledgerRows = async (candidacyId: string) =>
    await t.db
      .select()
      .from(candidacyDecisionRecords)
      .where(eq(candidacyDecisionRecords.candidacyId, candidacyId))
      .orderBy(asc(candidacyDecisionRecords.createdAt), asc(candidacyDecisionRecords.id));

  it("passing with a deciding factor writes one row with empty aspect_answers and null handoff atomically", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const written = await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "passed",
      actorToken: hoshino.subjectToken,
      decision: { decidingNote: "Explains design decisions clearly" },
    });
    expect(written.employerVerdict).toBe("passed");
    expect(await candidacyState(candidacy.id)).toBe("interviewing");
    const rows = await ledgerRows(candidacy.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stage: "interview",
      aspectAnswers: [],
      decidingNote: "Explains design decisions clearly",
      handoffNote: null,
    });
    expect(rows[0]?.createdAt.getTime()).toBe(written.employerVerdictAt?.getTime());
  });

  it("declining with a deciding factor commits the verdict, terminal transition and decision row together", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "declined",
      actorToken: hoshino.subjectToken,
      decline: { kind: "requirements_unmet" },
      decision: { decidingNote: "Below required skill level" },
    });
    expect(await candidacyState(candidacy.id)).toBe("declined");
    const rows = await ledgerRows(candidacy.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stage: "interview",
      aspectAnswers: [],
      decidingNote: "Below required skill level",
      handoffNote: null,
    });
  });

  it("omits records for absent or empty decisions without a deciding factor", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    expect(await ledgerRows(candidacy.id)).toHaveLength(0);
    const second = await seedDoneInterview({ person: hanako });
    await recordInterviewVerdict(t.db, context(), {
      slotId: second.slot.id,
      verdict: "passed",
      decision: {},
    });
    expect(await ledgerRows(second.candidacy.id)).toHaveLength(0);
  });

  it("rejects empty, blank or 501-character deciding factors with typed errors and no verdict writes", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    for (const decidingNote of ["", "   ", "a".repeat(501)]) {
      await expectError(
        recordInterviewVerdict(t.db, context(), {
          slotId: slot.id,
          verdict: "passed",
          decision: { decidingNote },
        }),
        ZodError,
      );
    }
    expect((await reloadSlot(slot.id)).employerVerdict).toBeNull();
    expect(await ledgerRows(candidacy.id)).toHaveLength(0);
  });

  it("appends revised decisions and returns the same latest row with or without the interview stage filter", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "passed",
      decision: { decidingNote: "First deciding factor" },
    });
    // The verdict is latest-wins operational state; a re-decision APPENDS.
    await recordInterviewVerdict(t.db, context(), {
      slotId: slot.id,
      verdict: "passed",
      decision: { decidingNote: "Reconsidered deciding factor" },
    });
    const rows = await ledgerRows(candidacy.id);
    expect(rows.map((row) => row.decidingNote)).toEqual([
      "First deciding factor",
      "Reconsidered deciding factor",
    ]);
    const latest = await latestDecisionRecordForCandidacy(t.db, context(), candidacy.id);
    expect(latest?.decidingNote).toBe("Reconsidered deciding factor");
    const interviewLatest = await latestDecisionRecordForCandidacy(
      t.db,
      context(),
      candidacy.id,
      "interview",
    );
    expect(interviewLatest?.id).toBe(latest?.id);
    // Reads for stage='doc' exclude interview rows.
    expect(await latestDecisionRecordForCandidacy(t.db, context(), candidacy.id, "doc")).toBeNull();
  });
});

describe("recordCandidateInterviewVerdict", () => {
  it("keeps both answers to the same slot distinct through withdrawal", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const calls = await recordSelectionCommits(onTestFinished);
    const input = { personId: taro.id, slotId: slot.id, verdict: "continue", gpc: false } as const;
    await expect(
      t.db.transaction(async (tx) => {
        await recordCandidateInterviewVerdict(tx, input);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(calls).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const written = await Promise.all([
      recordCandidateInterviewVerdict(t.db, input),
      recordCandidateInterviewVerdict(t.db, input),
    ]);
    await recordCandidateInterviewVerdict(t.db, { ...input, verdict: "withdraw" });
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((f) => f.occurrenceId)).size).toBe(2);
    expect(calls.map((f) => f.occurredAt).sort()).toEqual(
      written.map((s) => s.candidateVerdictAt?.toISOString()).sort(),
    );
    expect(calls).toEqual(
      expect.arrayContaining(
        [false, true].map((previouslyContinued) => ({
          event: "interview_continued",
          personId: taro.id,
          organizationId,
          slotId: slot.id,
          candidacyId: candidacy.id,
          previouslyContinued,
          occurredAt: expect.any(String),
          occurrenceId: expect.any(String),
        })),
      ),
    );
  });

  it("separates slots and candidacies while the employer verdict is silent", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const calls = await recordSelectionCommits(onTestFinished);
    const answer = (slotId: string) =>
      recordCandidateInterviewVerdict(t.db, {
        personId: taro.id,
        slotId,
        verdict: "continue",
        gpc: false,
      });
    await answer(slot.id);
    await recordInterviewVerdict(t.db, context(), { slotId: slot.id, verdict: "passed" });
    const next = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-0.5),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: next.id });
    await answer(next.id);
    const other = await seedDoneInterview({ jobId: await seedJob() });
    await answer(other.slot.id);
    expect(calls).toMatchObject(
      [slot, next, other.slot].map((s) => ({
        slotId: s.id,
        candidacyId: s.candidacyId,
        previouslyContinued: false,
      })),
    );
  });

  it("returns the committed answer when publication fails and the subscriber throws or stalls", async () => {
    const { slot } = await seedDoneInterview();
    const delivered: string[] = [];
    const calls = await recordSelectionCommits(onTestFinished, {
      after: {
        id: "unavailable",
        run: async (fact) => {
          delivered.push("hook");
          if (fact.event === "interview_continued" && !fact.previouslyContinued)
            throw new Error("subscriber unavailable");
          return new Promise<void>(() => {});
        },
      },
    });
    for (const previouslyContinued of [false, true]) {
      const written = await recordCandidateInterviewVerdict(
        t.db,
        { personId: taro.id, slotId: slot.id, verdict: "continue", gpc: false },
        [
          {
            name: "in_app",
            async deliver() {
              delivered.push("notification");
              throw new Error("offline");
            },
          },
        ],
      );
      expect(delivered.splice(0)).toEqual(["notification", "hook"]);
      expect(written.candidateVerdict).toBe("continue");
      expect(calls.at(-1)).toMatchObject({
        previouslyContinued,
        occurredAt: written.candidateVerdictAt?.toISOString(),
      });
    }
  });
  it("continue: records the intent and notifies every job owner once (dedupe on re-issue paths)", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const written = await recordCandidateInterviewVerdict(t.db, {
      personId: taro.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(written.candidateVerdict).toBe("continue");
    expect(written.candidateVerdictAt).not.toBeNull();
    // The state machine is untouched — continue is a signal, not a stage.
    expect(await candidacyState(candidacy.id)).toBe("interviewing");
    expect(await resultRecipients(`result:${slot.id}:candidate`)).toEqual(
      [hoshino.subjectToken, sato.subjectToken].sort(),
    );
    expect(await resultSides(`result:${slot.id}:candidate`)).toEqual({
      [hoshino.subjectToken]: "staff",
      [sato.subjectToken]: "staff",
    });
  });

  it("continue on an owner-less job notifies nobody (parity with an unroutable advance decision)", async () => {
    const ownerless = await seedJob();
    const { slot } = await seedDoneInterview({ jobId: ownerless });
    const before = await resultDeliveryCount();
    await recordCandidateInterviewVerdict(t.db, {
      personId: taro.id,
      slotId: slot.id,
      verdict: "continue",
    });
    expect(await resultDeliveryCount()).toBe(before);
  });

  it("records withdrawal intent and transition atomically without result notifications", async () => {
    const { candidacy, slot } = await seedDoneInterview();
    const before = await resultDeliveryCount();
    await recordCandidateInterviewVerdict(t.db, {
      personId: taro.id,
      slotId: slot.id,
      verdict: "withdraw",
    });
    expect((await reloadSlot(slot.id)).candidateVerdict).toBe("withdraw");
    expect(await candidacyState(candidacy.id)).toBe("withdrawn");
    const [transition] = await t.db
      .select()
      .from(candidacyTransitions)
      .where(
        and(
          eq(candidacyTransitions.candidacyId, candidacy.id),
          eq(candidacyTransitions.toState, "withdrawn"),
        ),
      );
    // The actor is the person themselves — the existing withdraw attribution.
    expect(transition?.actorToken).toBe(taro.subjectToken);
    expect(await resultDeliveryCount()).toBe(before);
  });

  it("refuses someone else's slot, an incomplete interview, and a terminal candidacy — zero writes", async () => {
    const calls = await recordSelectionCommits(onTestFinished);
    const { candidacy, slot } = await seedDoneInterview();
    await expectError(
      recordCandidateInterviewVerdict(t.db, {
        personId: hanako.id,
        slotId: slot.id,
        verdict: "continue",
        gpc: false,
      }),
      InterviewSlotNotFoundError,
    );
    const futureProposed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    await expectError(
      recordCandidateInterviewVerdict(t.db, {
        personId: taro.id,
        slotId: futureProposed.id,
        verdict: "continue",
        gpc: false,
      }),
      InterviewNotDoneError,
    );
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "declined",
    });
    await expectError(
      recordCandidateInterviewVerdict(t.db, {
        personId: taro.id,
        slotId: slot.id,
        verdict: "continue",
        gpc: false,
      }),
      CandidacyNotActiveError,
    );
    expect((await reloadSlot(slot.id)).candidateVerdict).toBeNull();
    expect(calls).toEqual([]);
  });
});

it.each(["declined", "withdraw", "passed"] as const)(
  "serializes %s before an offer when both wait on a completed interview",
  async (verdict) => {
    const { candidacy, slot } = await seedDoneInterview();
    const jobs: Promise<unknown>[] = [];
    try {
      // Queue the verdict first. The offer must wait for that verdict without
      // holding the candidacy lock that the verdict needs to finish.
      const writers = await t.other.transaction(async (tx) => {
        await tx
          .select({ id: interviewSlots.id })
          .from(interviewSlots)
          .where(eq(interviewSlots.id, slot.id))
          .for("update");
        const decision = observe(
          jobs,
          verdict !== "withdraw"
            ? recordInterviewVerdict(t.db, context(), {
                slotId: slot.id,
                verdict,
                ...(verdict === "passed" && { decision: { decidingNote: "Clear reasoning" } }),
              })
            : recordCandidateInterviewVerdict(t.db, {
                personId: taro.id,
                slotId: slot.id,
                verdict,
              }),
        );
        await waitForLockWaiters(t.db, 1);
        const offer = observe(
          jobs,
          transitionCandidacy(t.db, staffRecordViewer(context()), {
            candidacyId: candidacy.id,
            to: "offered",
          }),
        );
        await waitForLockWaiters(t.db, 2);
        return { decision, offer };
      });
      const [decision, offer] = await Promise.all([writers.decision, writers.offer]);
      if (decision.error) throw decision.error;
      if (verdict === "passed") {
        if (offer.error) throw offer.error;
        expect(await candidacyState(candidacy.id)).toBe("offered");
        expect(await reloadSlot(slot.id)).toMatchObject({
          employerVerdict: "passed",
          employerVerdictAt: decision.value?.employerVerdictAt,
        });
        return;
      }
      const state = verdict === "declined" ? "declined" : "withdrawn";
      if (!(offer.error instanceof InvalidCandidacyTransitionError))
        throw offer.error ?? new Error("offer unexpectedly succeeded");
      expect(offer.error).toMatchObject({ from: state, to: "offered" });
      expect(await candidacyState(candidacy.id)).toBe(state);
      expect(await reloadSlot(slot.id)).toMatchObject({
        employerVerdict: verdict === "declined" ? verdict : null,
        candidateVerdict: verdict === "withdraw" ? verdict : null,
      });
    } finally {
      await Promise.all(jobs);
    }
  },
);

describe("offered/accepted entry stamps passed (the pair always closes on the slot row)", () => {
  it("never overwrites an already-recorded verdict and never stamps a future interview", async () => {
    // Already recorded: the manual verdict's timestamp survives the offered entry.
    const done = await seedDoneInterview();
    const manual = await recordInterviewVerdict(t.db, context(), {
      slotId: done.slot.id,
      verdict: "passed",
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: done.candidacy.id,
      to: "offered",
    });
    expect((await reloadSlot(done.slot.id)).employerVerdictAt?.getTime()).toBe(
      manual.employerVerdictAt?.getTime(),
    );
    // Future confirmed slot: offered is legal, but the interview has not
    // happened — nothing to stamp.
    const { candidacy: futureCandidacy } = await openCandidacyForTest(t.db, {
      personId: hanako.id,
      jobId,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: futureCandidacy.id,
      to: "interviewing",
    });
    const future = await proposeInterviewSlot(t.db, context(), {
      candidacyId: futureCandidacy.id,
      startsAt: daysFromNow(5),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: future.id });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: futureCandidacy.id,
      to: "offered",
    });
    expect((await reloadSlot(future.id)).employerVerdict).toBeNull();
  });

  it("closes the pair on every completed slot: multiple past interviews, only the undecided one stamped", async () => {
    // First interview passed, second completed and awaiting a verdict — the
    // multi-interview shape the undecided-confirmed unique permits.
    const { candidacy, slot: firstSlot } = await seedDoneInterview();
    const manual = await recordInterviewVerdict(t.db, context(), {
      slotId: firstSlot.id,
      verdict: "passed",
    });
    const second = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: second.id });
    // The second interview happened too (mutable row moves into the past).
    await t.db
      .update(interviewSlots)
      .set({ startsAt: daysFromNow(-0.5) })
      .where(eq(interviewSlots.id, second.id));

    const result = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "offered",
      actorToken: hoshino.subjectToken,
    });
    // The undecided completed slot is stamped; the decided one keeps its
    // original verdict timestamp (never overwritten).
    const stamped = await reloadSlot(second.id);
    expect(stamped.employerVerdict).toBe("passed");
    expect(stamped.employerVerdictAt?.getTime()).toBe(result.transition.occurredAt.getTime());
    expect((await reloadSlot(firstSlot.id)).employerVerdictAt?.getTime()).toBe(
      manual.employerVerdictAt?.getTime(),
    );
  });
});
