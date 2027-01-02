import {
  type CandidacyState,
  type CandidateProfile,
  type DisclosureContext,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  CANDIDATE_PROFILE_VERSION,
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  JOB_POSTING_VERSION,
  OPEN_THREAD_INPUT_VERSION,
} from "@matchwire/schema";
import { behindUncommitted } from "./testing/lock-race";
import { staffRecordViewer } from "./person-record-visibility";
import { eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { CandidacyRefusedError, getCandidacyForPerson, transitionCandidacy } from "./candidacies";
import {
  CandidacyNotActiveError,
  cancelInterviewSlot,
  cancelInterviewSlotForPerson,
  ConfirmedSlotConflictError,
  confirmInterviewSlot,
  confirmInterviewSlotTx,
  countCandidaciesAwaitingSlotResponse,
  getInterviewSlotCalendarFacts,
  InterviewSlotActorNotFoundError,
  type InterviewSlotCalendarScope,
  InterviewSlotCancelledError,
  InterviewSlotConfirmedError,
  InterviewSlotContactInvalidError,
  InterviewSlotDeclinedError,
  InterviewSlotNoteNotAllowedError,
  InterviewSlotNotConfirmedError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  InvalidInterviewSlotTransitionError,
  InterviewSlotDateOrderError,
  InterviewSlotInPastError,
  listInterviewSlotsForPerson,
  NoProposedSlotsError,
  proposeInterviewSlot,
  publishInterviewCancelledToStaff,
  publishInterviewSlotNotification,
  recordInterviewVerdict,
  reproposeInterviewSlots,
  respondToInterviewSlot,
} from "./interview-slots";
import { setDisclosurePolicy } from "./disclosure-policy";
import { saveJobPeople } from "./job-staff";
import { declineMaterialRequest, fileMaterialRequest } from "./material-requests";
import { openThread } from "./messaging";
import { isUniqueViolation } from "./pg-errors";
import {
  interviewSlots,
  interviewConfirmations,
  jobs,
  contactShareRecords,
  materialRequests,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
} from "./schema";
import { recordLaneLatency } from "@matchwire/observability/lane-latency";
import {
  createTestDb,
  first,
  futureSlotStart,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";

// The observation seam is mocked so the latency records are ASSERTABLE calls;
// the seam→span half is covered in `@matchwire/observability`'s own tests.
vi.mock("@matchwire/observability/lane-latency", () => ({ recordLaneLatency: vi.fn() }));

/** Real-database tests for the interview scheduling seam, as required by ADR-0056. */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/** Relative slot instants because the freshness predicate reads real `now()`. */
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
let otherOrganizationId: string;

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
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: resume as CandidateProfile,
      })
      .returning(),
  );
}

async function seedJob(org = organizationId) {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: org,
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
  );
}

/** Apply a fresh person to a fresh (or given) job — one active candidacy. */
async function seedCandidacy(jobId?: string) {
  const person = await seedPerson({ name: `Applicant ${Math.random()}` });
  const job = jobId ?? (await seedJob()).id;
  const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: job });
  return { candidacy: applied.candidacy, person, jobId: job };
}

async function slotStatuses(candidacyId: string): Promise<string[]> {
  const rows = await t.db
    .select({ status: interviewSlots.status })
    .from(interviewSlots)
    .where(eq(interviewSlots.candidacyId, candidacyId))
    .orderBy(interviewSlots.createdAt, interviewSlots.id);
  return rows.map((row) => row.status);
}

function expectConstraintNameInCause(error: unknown) {
  const chain: string[] = [];
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    chain.push(cursor.message);
  }
  expect(chain.join(" | ")).toMatch(/interview_slots_date_order_check/);
}

describe("proposeInterviewSlot", () => {
  it("writes a proposed row for an active candidacy", async () => {
    const { candidacy } = await seedCandidacy();
    const startsAt = futureSlotStart(1);
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt,
      endsAt,
    });
    expect(slot.status).toBe("proposed");
    expect(slot.candidacyId).toBe(candidacy.id);
    expect(slot.startsAt).toEqual(startsAt);
    expect(slot.endsAt).toEqual(endsAt);

    const openEnded = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt,
    });
    expect(openEnded.endsAt).toBeNull();
  });

  it("writes the stated day-of contact verbatim, NULL when none, and refuses a note-only or over-ceiling contact typed with zero writes (ADR-0217)", async () => {
    const { candidacy } = await seedCandidacy();
    const contact = {
      phone: "090-1234-5678",
      email: "interviewer@example.com",
      note: "Interviewer line",
    };
    const stated = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
      contact,
    });
    expect(stated.contact).toEqual(contact);
    expect(
      first(
        await t.db
          .select({ contact: interviewSlots.contact })
          .from(interviewSlots)
          .where(eq(interviewSlots.id, stated.id)),
      ).contact,
    ).toEqual(contact);
    const silent = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    expect(silent.contact).toBeNull();
    for (const invalid of [{ note: "Interviewer" }, { phone: "1".repeat(33) }]) {
      await expect(
        proposeInterviewSlot(t.db, context(), {
          candidacyId: candidacy.id,
          startsAt: futureSlotStart(3),
          contact: invalid,
        }),
      ).rejects.toBeInstanceOf(InterviewSlotContactInvalidError);
    }
    expect(await slotStatuses(candidacy.id)).toEqual(["proposed", "proposed"]);
  });

  it("the stored status vocabulary is locked by CHECK: a near-miss spelling never reaches the column", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    // Drizzle wraps the pg error, so the constraint name lives on `cause`.
    const failure = await t.db
      .execute(sql`UPDATE interview_slots SET status = 'confirmed ' WHERE id = ${slot.id}`)
      .then(
        () => "",
        (e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`,
      );
    expect(failure).toMatch(/interview_slots_status_check/);
    expect(await slotStatuses(candidacy.id)).toEqual(["proposed"]);
  });

  it("refuses endsAt <= startsAt with InterviewSlotDateOrderError and zero writes", async () => {
    const { candidacy } = await seedCandidacy();
    const startsAt = futureSlotStart(1);
    const hourBefore = new Date(startsAt.getTime() - 60 * 60 * 1000);
    for (const endsAt of [startsAt, hourBefore]) {
      await expect(
        proposeInterviewSlot(t.db, context(), { candidacyId: candidacy.id, startsAt, endsAt }),
      ).rejects.toBeInstanceOf(InterviewSlotDateOrderError);
    }
    expect(await slotStatuses(candidacy.id)).toEqual([]);

    // The DB mirror: a direct insert violating the interval order trips
    // interview_slots_date_order_check even when the seam is bypassed
    // (drizzle wraps the pg error — the constraint name sits in the cause).
    const error = await t.db
      .execute(sql`
        INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at)
        VALUES (${organizationId}, ${candidacy.id}, ${startsAt.toISOString()}, ${hourBefore.toISOString()})
      `)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expectConstraintNameInCause(error);
  });

  it("refuses a start at or before now with InterviewSlotInPastError and zero writes; a future start inserts", async () => {
    const { candidacy } = await seedCandidacy();
    const minuteAgo = new Date(Date.now() - 60_000);
    await expect(
      proposeInterviewSlot(t.db, context(), { candidacyId: candidacy.id, startsAt: minuteAgo }),
    ).rejects.toBeInstanceOf(InterviewSlotInPastError);
    // The order guard runs first: a reversed past interval is the order refusal.
    await expect(
      proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: minuteAgo,
        endsAt: new Date(minuteAgo.getTime() - 60_000),
      }),
    ).rejects.toBeInstanceOf(InterviewSlotDateOrderError);
    expect(await slotStatuses(candidacy.id)).toEqual([]);

    const minuteAhead = new Date(Date.now() + 60_000);
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: minuteAhead,
    });
    expect(slot.startsAt).toEqual(minuteAhead);
    expect(await slotStatuses(candidacy.id)).toEqual(["proposed"]);
  });

  it("refuses an invisible candidacy — nonexistent, cross-organization, and garbage ids indistinguishable", async () => {
    const foreign = await seedCandidacy();
    for (const id of [
      "00000000-0000-4000-8000-00000000dead",
      foreign.candidacy.id, // visible only from organization A; probe from B below
      "not-a-uuid",
    ]) {
      const probeContext =
        id === foreign.candidacy.id ? { organizationId: otherOrganizationId } : context();
      const error = await proposeInterviewSlot(t.db, probeContext, {
        candidacyId: id,
        startsAt: futureSlotStart(1),
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(CandidacyRefusedError);
      expect((error as CandidacyRefusedError).reason).toBe("candidacy_not_found");
    }
    expect(await slotStatuses(foreign.candidacy.id)).toEqual([]);
  });

  it("refuses each terminal-state candidacy (typed, nothing written)", async () => {
    for (const terminal of ["withdrawn", "declined"] as CandidacyState[]) {
      const { candidacy, person } = await seedCandidacy();
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: terminal,
        actorToken: person.subjectToken,
      });
      const error = (await expectError(
        proposeInterviewSlot(t.db, context(), {
          candidacyId: candidacy.id,
          startsAt: futureSlotStart(1),
        }),
        CandidacyNotActiveError,
      )) as CandidacyNotActiveError;
      expect(error.state).toBe(terminal);
      expect(error.reason).toBe("candidacy_not_active");
      expect(await slotStatuses(candidacy.id)).toEqual([]);
    }
  });
});

describe("confirmInterviewSlot", () => {
  it.each(["candidate", "interviewer"])(
    "serializes different selections sharing the %s and frees the time on cancellation",
    async (shared) => {
      const firstSeat = await seedCandidacy();
      const samePerson = shared === "candidate";
      const second = { organizationId: samePerson ? otherOrganizationId : organizationId };
      const job = await seedJob(second.organizationId);
      const person = samePerson ? firstSeat.person : await seedPerson();
      const { candidacy } = await openCandidacyForTest(t.db, {
        personId: person.id,
        jobId: job.id,
      });
      if (!samePerson) {
        const interviewer = await seedPerson();
        await t.db
          .insert(orgMemberships)
          .values({ organizationId, personId: interviewer.id, role: "member" });
        for (const jobId of [firstSeat.jobId, job.id]) {
          await saveJobPeople(t.db, context(), {
            jobId,
            actorPersonId: null,
            people: { owners: [interviewer.id], interviewers: [interviewer.id] },
          });
        }
      }
      const time = { startsAt: daysFromNow(2), endsAt: daysFromNow(3) };
      const a = await proposeInterviewSlot(t.db, context(), {
        candidacyId: firstSeat.candidacy.id,
        ...time,
      });
      const b = await proposeInterviewSlot(t.db, second, {
        candidacyId: candidacy.id,
        startsAt: time.startsAt,
      });
      const { held, outcome } = await behindUncommitted(
        t,
        (tx) => confirmInterviewSlotTx(tx, context(), { slotId: a.id }),
        (db) => confirmInterviewSlot(db, second, { slotId: b.id }),
      );
      expect(held.updated.status).toBe("confirmed");
      expect(outcome.error).toBeInstanceOf(ConfirmedSlotConflictError);
      expect(outcome.error).toHaveProperty("confirmedSlotId", undefined);
      expect(await slotStatuses(candidacy.id)).toEqual(["proposed"]);
      expect(await t.db.select().from(interviewConfirmations)).toMatchObject([
        { candidacyRef: firstSeat.candidacy.id },
      ]);
      expect(
        await t.db.select().from(materialRequests).where(eq(materialRequests.jobId, job.id)),
      ).toEqual([]);
      expect(await deliveriesFor(b.id, "confirmed")).toEqual([]);
      await cancelInterviewSlot(t.db, context(), { slotId: a.id });
      expect((await confirmInterviewSlot(t.db, second, { slotId: b.id })).status).toBe("confirmed");
    },
  );

  it("confirms a proposed slot", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(confirmed.status).toBe("confirmed");
    expect(await slotStatuses(candidacy.id)).toEqual(["confirmed"]);
  });

  it("refuses a second confirm on the same candidacy, naming the existing slot id", async () => {
    const { candidacy } = await seedCandidacy();
    const a = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const b = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: a.id });
    const error = (await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: b.id }),
      ConfirmedSlotConflictError,
    )) as ConfirmedSlotConflictError;
    expect(error.confirmedSlotId).toBe(a.id);
    expect(await slotStatuses(candidacy.id)).toEqual(["confirmed", "proposed"]);
  });

  it("refuses cancelled and already-confirmed inputs (typed invalid transition)", async () => {
    const { candidacy } = await seedCandidacy();
    const cancelledSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: cancelledSlot.id });
    const fromCancelled = (await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: cancelledSlot.id }),
      InvalidInterviewSlotTransitionError,
    )) as InvalidInterviewSlotTransitionError;
    expect(fromCancelled.from).toBe("cancelled");

    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const fromConfirmed = (await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: slot.id }),
      InvalidInterviewSlotTransitionError,
    )) as InvalidInterviewSlotTransitionError;
    expect(fromConfirmed.from).toBe("confirmed");
  });

  it("refuses an invisible slot — cross-organization and garbage ids indistinguishable", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await expectError(
      confirmInterviewSlot(t.db, { organizationId: otherOrganizationId }, { slotId: slot.id }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: "not-a-uuid" }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: "00000000-0000-4000-8000-00000000dead" }),
      InterviewSlotNotFoundError,
    );
    expect(await slotStatuses(candidacy.id)).toEqual(["proposed"]);
  });

  it("partial unique holds under two concurrent confirms — one wins, one gets the typed conflict", async () => {
    const { candidacy } = await seedCandidacy();
    const a = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const b = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    const results = await Promise.allSettled([
      confirmInterviewSlot(t.db, context(), { slotId: a.id }),
      confirmInterviewSlot(t.db, context(), { slotId: b.id }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ConfirmedSlotConflictError,
    );
    expect((await slotStatuses(candidacy.id)).sort()).toEqual(["confirmed", "proposed"]);
  });

  it("recording the previous interview's result releases the next confirm; undecided slots — past or future — refuse (ADR-0122)", async () => {
    const { candidacy } = await seedCandidacy();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const done = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-2),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: done.id });

    // The interview happened but its result is unrecorded: the next confirm refuses.
    const next = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    const undecided = (await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: next.id }),
      ConfirmedSlotConflictError,
    )) as ConfirmedSlotConflictError;
    expect(undecided.confirmedSlotId).toBe(done.id);

    // Recording advancement allows a decided past slot and a confirmed future slot to coexist.
    await recordInterviewVerdict(t.db, context(), { slotId: done.id, verdict: "passed" });
    expect((await confirmInterviewSlot(t.db, context(), { slotId: next.id })).status).toBe(
      "confirmed",
    );
    expect((await slotStatuses(candidacy.id)).sort()).toEqual(["confirmed", "confirmed"]);

    // The future confirmed slot is itself undecided, so a third confirm refuses naming IT.
    const third = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(5),
    });
    const blocked = (await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: third.id }),
      ConfirmedSlotConflictError,
    )) as ConfirmedSlotConflictError;
    expect(blocked.confirmedSlotId).toBe(next.id);
  });

  it("the partial unique backstop allows decided+undecided coexistence and refuses a second undecided confirmed row", async () => {
    const { candidacy } = await seedCandidacy();
    // A decided past interview plus an undecided future one insert cleanly.
    await t.db.insert(interviewSlots).values([
      {
        organizationId: organizationId,
        candidacyId: candidacy.id,
        startsAt: daysFromNow(-7),
        status: "confirmed",
        employerVerdict: "passed",
        employerVerdictAt: daysFromNow(-6),
      },
      {
        organizationId: organizationId,
        candidacyId: candidacy.id,
        startsAt: daysFromNow(7),
        status: "confirmed",
      },
    ]);
    // A second UNDECIDED confirmed row violates the narrowed unique.
    const error = await t.db
      .insert(interviewSlots)
      .values({
        organizationId: organizationId,
        candidacyId: candidacy.id,
        startsAt: daysFromNow(9),
        status: "confirmed",
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(isUniqueViolation(error, "interview_slots_confirmed_unique")).toBe(true);
  });
});

describe("cancelInterviewSlot", () => {
  it("cancels proposed and confirmed; after cancelling the confirmed slot another can be confirmed", async () => {
    const { candidacy } = await seedCandidacy();
    const a = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const b = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    const c = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(3),
    });

    expect((await cancelInterviewSlot(t.db, context(), { slotId: a.id })).status).toBe("cancelled");

    await confirmInterviewSlot(t.db, context(), { slotId: b.id });
    expect((await cancelInterviewSlot(t.db, context(), { slotId: b.id })).status).toBe("cancelled");
    expect((await confirmInterviewSlot(t.db, context(), { slotId: c.id })).status).toBe(
      "confirmed",
    );
  });

  it("records a confirmed interview's cancellation with who and when — cancelled_at, cancelled_by='employer' and the stated actor; no actor leaves the person NULL; a proposed slot's withdrawal records nothing", async () => {
    const { candidacy } = await seedCandidacy();
    const actor = await seedPerson({ name: "Hana Staff" });
    const a = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const b = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    const c = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(3),
    });

    // A proposed slot's withdrawal: the status and updated_at only.
    const withdrawn = await cancelInterviewSlot(t.db, context(), {
      slotId: a.id,
      actorPersonId: actor.id,
    });
    expect(withdrawn.cancelledAt).toBeNull();
    expect(withdrawn.cancelledBy).toBeNull();
    expect(withdrawn.cancelledByPersonId).toBeNull();

    // The web hands pass the session person.
    await confirmInterviewSlot(t.db, context(), { slotId: b.id });
    const before = Date.now();
    const recorded = await cancelInterviewSlot(t.db, context(), {
      slotId: b.id,
      actorPersonId: actor.id,
    });
    expect(recorded.status).toBe("cancelled");
    expect(recorded.cancelledBy).toBe("employer");
    expect(recorded.cancelledByPersonId).toBe(actor.id);
    expect(recorded.cancelledAt?.getTime()).toBeGreaterThanOrEqual(before);
    expect(recorded.cancelledAt?.getTime()).toBe(recorded.updatedAt.getTime());
    expect(recorded.confirmedAt).not.toBeNull();

    // MCP passes nothing: the side and the instant are still recorded.
    await confirmInterviewSlot(t.db, context(), { slotId: c.id });
    const credential = await cancelInterviewSlot(t.db, context(), { slotId: c.id });
    expect(credential.cancelledBy).toBe("employer");
    expect(credential.cancelledAt).not.toBeNull();
    expect(credential.cancelledByPersonId).toBeNull();
  });

  it("refuses a stated actor that is not a person — typed, zero writes — only when the cancellation would be recorded", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await expectError(
      cancelInterviewSlot(t.db, context(), { slotId: slot.id, actorPersonId: "not-a-uuid" }),
      InterviewSlotActorNotFoundError,
    );
    await expectError(
      cancelInterviewSlot(t.db, context(), {
        slotId: slot.id,
        actorPersonId: "00000000-0000-4000-8000-000000000000",
      }),
      InterviewSlotActorNotFoundError,
    );
    expect(await slotStatuses(candidacy.id)).toEqual(["confirmed"]);
  });

  it("refuses already-cancelled (nothing leaves cancelled) and invisible slots", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    const error = (await expectError(
      cancelInterviewSlot(t.db, context(), { slotId: slot.id }),
      InvalidInterviewSlotTransitionError,
    )) as InvalidInterviewSlotTransitionError;
    expect(error.from).toBe("cancelled");

    await expectError(
      cancelInterviewSlot(t.db, { organizationId: otherOrganizationId }, { slotId: slot.id }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      cancelInterviewSlot(t.db, context(), { slotId: "not-a-uuid" }),
      InterviewSlotNotFoundError,
    );
  });

  it("refuses a confirmed slot whose start has passed — typed interview_started, zero writes, no notification; a proposed slot whose start passed still cancels", async () => {
    const { candidacy } = await seedCandidacy();
    const started = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: started.id });
    expect(confirmed.status).toBe("confirmed");
    const deliveriesBefore = (await deliveriesFor(started.id, "cancelled")).length;

    const error = (await expectError(
      cancelInterviewSlot(t.db, context(), { slotId: started.id }),
      InterviewStartedError,
    )) as InterviewStartedError;
    expect(error.reason).toBe("interview_started");
    const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, started.id));
    expect(row?.status).toBe("confirmed");
    expect(row?.updatedAt.getTime()).toBe(confirmed.updatedAt.getTime());
    expect(await deliveriesFor(started.id, "cancelled")).toHaveLength(deliveriesBefore);

    // The gate stands on CONFIRMED slots only: a proposed slot whose start
    // passed is the sweep's business and still cancels today.
    const pastProposed = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    expect((await cancelInterviewSlot(t.db, context(), { slotId: pastProposed.id })).status).toBe(
      "cancelled",
    );
  });
});

describe("cancelInterviewSlotForPerson — the person's own cancellation of a confirmed interview", () => {
  /** A confirmed interview on a job with two owners — the staff copy's addressees. */
  async function seedConfirmedInterview(startsAt: Date = futureSlotStart(1)) {
    const owner = await seedPerson({ name: "Ichiro Job" });
    const second = await seedPerson({ name: "Jiro Job" });
    for (const member of [owner, second]) {
      await t.db
        .insert(orgMemberships)
        .values({ organizationId, personId: member.id, role: "member" });
    }
    const job = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [owner.id, second.id], interviewers: [] },
    });
    const { candidacy, person } = await seedCandidacy(job.id);
    const slot = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt,
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "accepted",
    });
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    return { owners: [owner, second], job, candidacy, person, slot: confirmed };
  }

  async function slotRow(slotId: string) {
    return first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId)));
  }

  it("AC1: cancels a not-yet-started confirmed interview with who and when — cancelled_by='candidate', the person, the words; the earlier response stays; the owners get interview_cancelled once (dedupe :cancelled:staff) and the person gets nothing", async () => {
    const { owners, person, slot } = await seedConfirmedInterview();
    const before = Date.now();

    const cancelled = await cancelInterviewSlotForPerson(t.db, {
      personId: person.id,
      slotId: slot.id,
      availabilityNote: "  Weekdays after 7 pm or Saturday mornings  ",
    });
    expect(cancelled).toMatchObject({
      status: "cancelled",
      cancelledBy: "candidate",
      cancelledByPersonId: person.id,
      candidateAvailabilityNote: "Weekdays after 7 pm or Saturday mornings",
      candidateAvailabilityRegisteredAt: null,
      // Cancellation preserves the person's prior agreement in history.
      candidateResponse: "accepted",
      confirmedAt: slot.confirmedAt,
    });
    expect(cancelled.cancelledAt?.getTime()).toBeGreaterThanOrEqual(before);
    expect(await slotRow(slot.id)).toEqual(cancelled);

    // The company's copy, once per owner; the candidate's own kind never fires.
    const staff = await deliveriesFor(slot.id, "cancelled:staff");
    expect(staff.map((row) => row.recipientToken).sort()).toEqual(
      owners.map((owner) => owner.subjectToken).sort(),
    );
    for (const row of staff) {
      expect(row.kind).toBe("interview_cancelled");
      // The candidate cancelled: the notice is addressed to the owners as staff.
      expect(row.addressedTo).toBe("staff");
      expect(row.occurredAt.getTime()).toBe(cancelled.cancelledAt?.getTime());
    }
    expect(await deliveriesFor(slot.id, "cancelled")).toEqual([]);
    const candidateCopies = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.recipientToken === person.subjectToken && row.kind === "interview_cancelled",
    );
    expect(candidateCopies).toEqual([]);
    // Re-issuing the company's copy is idempotent.
    expect(
      (await publishInterviewCancelledToStaff(t.db, context(), slot.id)).map((r) => r.status),
    ).toEqual(["deduplicated", "deduplicated"]);
  });

  it("AC1: no words and an empty line both leave the note null; the slot's candidacy is free to confirm another", async () => {
    const { person, slot, candidacy } = await seedConfirmedInterview();
    const cancelled = await cancelInterviewSlotForPerson(t.db, {
      personId: person.id,
      slotId: slot.id,
      availabilityNote: "   ",
    });
    expect(cancelled.candidateAvailabilityNote).toBeNull();

    const next = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(3),
    });
    expect((await confirmInterviewSlot(t.db, context(), { slotId: next.id })).status).toBe(
      "confirmed",
    );
    const bare = await cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId: next.id });
    expect(bare).toMatchObject({ status: "cancelled", candidateAvailabilityNote: null });
  });

  it("AC2: refuses typed with zero writes and zero notifications — started, cancelled, proposed, terminal candidacy, someone else's / garbage ids; an over-ceiling line is zod's refusal", async () => {
    const { person, slot, candidacy } = await seedConfirmedInterview();
    const other = await seedPerson({ name: "Someone Else" });
    // A proposed slot is answered, never cancelled by the person (seeded
    // before the delivery count: proposing publishes its own notification).
    const proposed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    const untouched = async () => {
      expect(await slotRow(slot.id)).toEqual(slot);
      expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore);
    };

    // Someone else's slot and garbage are ONE not-found.
    await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: other.id, slotId: slot.id }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId: "not-a-uuid" }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: "garbage", slotId: slot.id }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId: crypto.randomUUID() }),
      InterviewSlotNotFoundError,
    );
    // A too-long line never opens the transaction.
    await expectError(
      cancelInterviewSlotForPerson(t.db, {
        personId: person.id,
        slotId: slot.id,
        availabilityNote: "a".repeat(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH + 1),
      }),
      ZodError,
    );
    const notConfirmed = (await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId: proposed.id }),
      InterviewSlotNotConfirmedError,
    )) as InterviewSlotNotConfirmedError;
    expect(notConfirmed.reason).toBe("interview_slot_not_confirmed");
    expect((await slotRow(proposed.id)).status).toBe("proposed");
    await untouched();

    // Started: the same gate and instant as the company's cancel.
    const started = await seedConfirmedInterview(daysFromNow(-1));
    const startedError = (await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: started.person.id, slotId: started.slot.id }),
      InterviewStartedError,
    )) as InterviewStartedError;
    expect(startedError.reason).toBe("interview_started");
    expect(await slotRow(started.slot.id)).toEqual(started.slot);
    expect(await deliveriesFor(started.slot.id, "cancelled:staff")).toEqual([]);

    // Cancelled: nothing leaves cancelled.
    const cancelled = await cancelInterviewSlotForPerson(t.db, {
      personId: person.id,
      slotId: slot.id,
    });
    await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId: slot.id }),
      InterviewSlotCancelledError,
    );
    expect(await slotRow(slot.id)).toEqual(cancelled);

    // A terminal candidacy always takes precedence.
    const ended = await seedConfirmedInterview();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: ended.candidacy.id,
      to: "declined",
    });
    const ending = await slotRow(ended.slot.id);
    await expectError(
      cancelInterviewSlotForPerson(t.db, { personId: ended.person.id, slotId: ended.slot.id }),
      CandidacyNotActiveError,
    );
    expect(await slotRow(ended.slot.id)).toEqual(ending);
  });
});

// Candidate-side scheduling behavior.

async function deliveriesFor(slotId: string, status: string) {
  return await t.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.dedupeKey, `${slotId}:${status}`));
}

describe("respondToInterviewSlot", () => {
  it("records accept and decline on a proposed slot, and overwrites — the latest response wins", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });

    const accepted = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "accepted",
    });
    expect(accepted.candidateResponse).toBe("accepted");
    expect(accepted.respondedAt).not.toBeNull();
    expect(accepted.status).toBe("proposed"); // responding never moves the machine

    const declined = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
    });
    expect(declined.candidateResponse).toBe("declined");
    expect(declined.respondedAt?.getTime()).toBeGreaterThanOrEqual(
      (accepted.respondedAt as Date).getTime(),
    );
  });

  it("a confirmed slot takes no response — accepted and declined alike refuse typed interview_slot_confirmed, zero writes, no notification; the still-proposed sibling keeps answering (D-139)", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const sibling = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;

    for (const response of ["declined", "accepted"] as const) {
      const error = (await expectError(
        respondToInterviewSlot(t.db, { personId: person.id, slotId: slot.id, response }),
        InterviewSlotConfirmedError,
      )) as InterviewSlotConfirmedError;
      expect(error.reason).toBe("interview_slot_confirmed");
    }
    // Words beside the refused decline never land either.
    await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response: "declined",
        availabilityNote: "Weekdays after 7 pm",
      }),
      InterviewSlotConfirmedError,
    );
    const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id));
    expect(row).toEqual(confirmed);
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore);

    // The proposed sibling's response is untouched by the rule.
    const answered = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: sibling.id,
      response: "declined",
      availabilityNote: "Saturday mornings",
    });
    expect(answered).toMatchObject({
      status: "proposed",
      candidateResponse: "declined",
      candidateAvailabilityNote: "Saturday mornings",
    });
  });

  it("carries the candidate's availability note beside a decline only — trimmed, empty is null, over-ceiling refused at the boundary, an accept refuses it typed with zero writes, latest wins", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const declined = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
      availabilityNote: "  Weekday evenings  ",
    });
    expect(declined.candidateAvailabilityNote).toBe("Weekday evenings");

    const noteless = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
      availabilityNote: "   ",
    });
    expect(noteless.candidateAvailabilityNote).toBeNull();

    await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response: "declined",
        availabilityNote: "a".repeat(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH + 1),
      }),
      ZodError,
    );

    const again = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
      availabilityNote: "Next week",
    });
    expect(again.candidateAvailabilityNote).toBe("Next week");
    const error = (await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response: "accepted",
        availabilityNote: "Mornings",
      }),
      InterviewSlotNoteNotAllowedError,
    )) as InterviewSlotNoteNotAllowedError;
    expect(error.reason).toBe("note_not_allowed");
    const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id));
    expect(row?.candidateResponse).toBe("declined");
    expect(row?.candidateAvailabilityNote).toBe("Next week");

    // An accept without words clears the earlier note — latest wins for the words too.
    const accepted = await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "accepted",
    });
    expect(accepted.candidateAvailabilityNote).toBeNull();
  });

  it("refuses a cancelled slot (typed, zero writes)", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response: "accepted",
      }),
      InterviewSlotCancelledError,
    );
    const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id));
    expect(row?.candidateResponse).toBeNull();
  });

  it("refuses someone else's slot and garbage ids — one indistinguishable not-found", async () => {
    const { candidacy, person } = await seedCandidacy();
    const stranger = await seedPerson({ name: "Stranger" });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });

    await expectError(
      respondToInterviewSlot(t.db, {
        personId: stranger.id,
        slotId: slot.id,
        response: "accepted",
      }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: "not-a-uuid",
        response: "accepted",
      }),
      InterviewSlotNotFoundError,
    );
    await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: "00000000-0000-4000-8000-00000000dead",
        response: "accepted",
      }),
      InterviewSlotNotFoundError,
    );
    const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id));
    expect(row?.candidateResponse).toBeNull();
  });

  it("the person on the candidacy accepts the proposed slot", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });

    // No organization is passed and none could be right: a candidate belongs
    // to none, and the employer that proposed the slot is a fact of the row.
    expect(
      await respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response: "accepted",
      }),
    ).toMatchObject({ id: slot.id, candidateResponse: "accepted" });
  });

  it("refuses a terminal candidacy (typed, zero writes)", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
    });
    const error = (await expectError(
      respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response: "accepted",
      }),
      CandidacyNotActiveError,
    )) as CandidacyNotActiveError;
    expect(error.state).toBe("withdrawn");
    const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slot.id));
    expect(row?.candidateResponse).toBeNull();
  });
});

describe("slot_proposal_to_response observations", () => {
  beforeEach(() => {
    vi.mocked(recordLaneLatency).mockClear();
  });

  it("the FIRST response records once — accepted and declined alike, eventAt=the proposal's createdAt", async () => {
    for (const response of ["accepted", "declined"] as const) {
      vi.mocked(recordLaneLatency).mockClear();
      const { candidacy, person } = await seedCandidacy();
      const slot = await proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: futureSlotStart(1),
      });

      const responded = await respondToInterviewSlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        response,
      });

      expect(recordLaneLatency).toHaveBeenCalledExactlyOnceWith("slot_proposal_to_response", {
        eventAt: slot.createdAt,
        outcomeAt: responded.respondedAt,
      });
    }
  });

  it("a RE-response (respondedAt already set) records nothing more", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "accepted",
    });
    vi.mocked(recordLaneLatency).mockClear();

    // A changed answer, not a new one.
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
    });

    expect(recordLaneLatency).not.toHaveBeenCalled();
  });

  it("a refusal that writes nothing (cancelled slot) records nothing", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });

    await expectError(
      respondToInterviewSlot(t.db, { personId: person.id, slotId: slot.id, response: "accepted" }),
      InterviewSlotCancelledError,
    );

    expect(recordLaneLatency).not.toHaveBeenCalled();
  });
});

describe("confirmInterviewSlot mutuality gate", () => {
  it("refuses a candidate-declined slot with InterviewSlotDeclinedError and zero writes", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
    });
    await expectError(
      confirmInterviewSlot(t.db, context(), { slotId: slot.id }),
      InterviewSlotDeclinedError,
    );
    expect(await slotStatuses(candidacy.id)).toEqual(["proposed"]);
  });

  it("confirms unresponded (null) and accepted slots as before; a changed response unblocks", async () => {
    const { candidacy, person } = await seedCandidacy();
    const unresponded = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    // Silence never blocks (backwards compatible with all shipped rows).
    const confirmed = await confirmInterviewSlot(t.db, context(), { slotId: unresponded.id });
    expect(confirmed.status).toBe("confirmed");
    await cancelInterviewSlot(t.db, context(), { slotId: unresponded.id });

    // declined → accepted unblocks (latest wins).
    const second = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: second.id,
      response: "declined",
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: second.id,
      response: "accepted",
    });
    expect((await confirmInterviewSlot(t.db, context(), { slotId: second.id })).status).toBe(
      "confirmed",
    );
  });
});

describe("interview_schedule_updated / interview_cancelled notifications", () => {
  it("propose and confirm publish interview_schedule_updated; a confirmed interview's cancellation publishes interview_cancelled at the recorded instant and never the schedule kind's :cancelled leg, deduped per slot+status", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });

    const proposed = await deliveriesFor(slot.id, "proposed");
    expect(proposed).toHaveLength(1);
    expect(proposed[0]?.kind).toBe("interview_schedule_updated");
    expect(proposed[0]?.recipientToken).toBe(person.subjectToken);
    expect(proposed[0]?.addressedTo).toBe("candidate");
    expect(proposed[0]?.subjectKind).toBe("candidacy");
    expect(proposed[0]?.subjectRef).toBe(candidacy.id);

    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(await deliveriesFor(slot.id, "confirmed")).toHaveLength(1);

    const cancelled = await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    const cancelRows = await deliveriesFor(slot.id, "cancelled");
    expect(cancelRows).toHaveLength(1);
    expect(cancelRows[0]?.kind).toBe("interview_cancelled");
    expect(cancelRows[0]?.recipientToken).toBe(person.subjectToken);
    // The company cancelled: the notice is addressed to the candidate.
    expect(cancelRows[0]?.addressedTo).toBe("candidate");
    expect(cancelRows[0]?.subjectRef).toBe(candidacy.id);
    expect(cancelRows[0]?.occurredAt.getTime()).toBe(cancelled.cancelledAt?.getTime());

    // Re-publishing the same event is idempotent (the retry path), and the
    // re-issue takes the same branch — no schedule-kind row appears.
    const results = await publishInterviewSlotNotification(t.db, context(), slot.id);
    expect(results).toEqual([{ status: "deduplicated" }]);
    expect((await deliveriesFor(slot.id, "cancelled")).map((row) => row.kind)).toEqual([
      "interview_cancelled",
    ]);
  });

  it("a proposed slot's withdrawal keeps publishing interview_schedule_updated", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    const rows = await deliveriesFor(slot.id, "cancelled");
    expect(rows.map((row) => row.kind)).toEqual(["interview_schedule_updated"]);
  });

  it("publishInterviewCancelledToStaff: a slot the CANDIDATE cancelled reaches every job owner once (dedupe :cancelled:staff, re-issue idempotent); the company's own cancellation and a live slot publish nothing", async () => {
    const owner = await seedPerson({ name: "Ichiro Job" });
    const second = await seedPerson({ name: "Jiro Job" });
    for (const member of [owner, second]) {
      await t.db
        .insert(orgMemberships)
        .values({ organizationId, personId: member.id, role: "member" });
    }
    const job = await seedJob();
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: null,
      people: { owners: [owner.id, second.id], interviewers: [] },
    });
    const { candidacy } = await seedCandidacy(job.id);
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    expect(await publishInterviewCancelledToStaff(t.db, context(), slot.id)).toEqual([]);

    // The company's own cancellation is the candidate's notification, not the owners'.
    const employerCancelled = await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    expect(employerCancelled.cancelledBy).toBe("employer");
    expect(await publishInterviewCancelledToStaff(t.db, context(), slot.id)).toEqual([]);

    // The candidate's cancellation, written straight to the row: one delivery
    // per owner.
    const cancelledAt = new Date("2026-08-05T00:00:00.000Z");
    await t.db
      .update(interviewSlots)
      .set({ cancelledBy: "candidate", cancelledAt, cancelledByPersonId: null })
      .where(eq(interviewSlots.id, slot.id));
    const results = await publishInterviewCancelledToStaff(t.db, context(), slot.id);
    expect(results.map((result) => result.status).sort()).toEqual(["published", "published"]);
    const rows = await deliveriesFor(slot.id, "cancelled:staff");
    expect(rows.map((row) => row.recipientToken).sort()).toEqual(
      [owner.subjectToken, second.subjectToken].sort(),
    );
    for (const row of rows) {
      expect(row.kind).toBe("interview_cancelled");
      expect(row.subjectKind).toBe("candidacy");
      expect(row.subjectRef).toBe(candidacy.id);
      expect(row.occurredAt.getTime()).toBe(cancelledAt.getTime());
    }
    expect(
      (await publishInterviewCancelledToStaff(t.db, context(), slot.id)).map((r) => r.status),
    ).toEqual(["deduplicated", "deduplicated"]);

    // Invisible and garbage ids are one indistinguishable not-found.
    await expectError(
      publishInterviewCancelledToStaff(t.db, { organizationId: otherOrganizationId }, slot.id),
      InterviewSlotNotFoundError,
    );
    await expectError(
      publishInterviewCancelledToStaff(t.db, context(), "not-a-uuid"),
      InterviewSlotNotFoundError,
    );
  });

  it("notifies nobody when responding on an owner-less job whose schedule decision is unroutable", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    const before = (await t.db.select().from(notificationDeliveries)).length;
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
    });
    // The seeded job has NO owner assignments — the ownerRouting forward set
    // is empty, so `interview_slot_responded` fans out to nobody (owner-routed
    // fire points are pinned in decision-notification-parity.integration.test.ts).
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(before);
  });
});

describe("reproposeInterviewSlots", () => {
  it("cancels every proposed slot with one timestamp and actor, preserves confirmed slots, and publishes per slot", async () => {
    const { candidacy, person } = await seedCandidacy();
    const actor = await seedPerson({ name: "Staff Actor" });
    const unresponded = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    const accepted = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: accepted.id,
      response: "accepted",
    });
    const confirmedSlot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: confirmedSlot.id });

    const cancelled = await reproposeInterviewSlots(t.db, context(), {
      candidacyId: candidacy.id,
      actorPersonId: actor.id,
    });
    expect(cancelled.map((slot) => slot.id).sort()).toEqual([unresponded.id, accepted.id].sort());
    // One shared instant groups the batch into one decision-log record.
    expect(new Set(cancelled.map((slot) => slot.cancelledAt?.getTime())).size).toBe(1);
    for (const slot of cancelled) {
      expect(slot.status).toBe("cancelled");
      expect(slot.cancelledByPersonId).toBe(actor.id);
      expect(slot.cancelledAt).not.toBeNull();
    }
    // The confirmed slot is untouched (proposed → cancelled only).
    const [confirmedRow] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, confirmedSlot.id));
    expect(confirmedRow?.status).toBe("confirmed");
    expect(confirmedRow?.cancelledAt).toBeNull();
    expect(confirmedRow?.cancelledByPersonId).toBeNull();
    // One delivery per cancelled slot, deduped by `<slotId>:cancelled`.
    expect(await deliveriesFor(unresponded.id, "cancelled")).toHaveLength(1);
    expect(await deliveriesFor(accepted.id, "cancelled")).toHaveLength(1);
    expect(await deliveriesFor(confirmedSlot.id, "cancelled")).toHaveLength(0);
  });

  it("refuses typed with zero writes: invisible candidacy, foreign actor, zero proposed slots, terminal candidacy", async () => {
    const { candidacy } = await seedCandidacy();
    const actor = await seedPerson({ name: "Staff Actor" });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });

    // Garbage and cross-organization candidacy ids produce one indistinguishable refusal.
    await expectError(
      reproposeInterviewSlots(t.db, context(), {
        candidacyId: "not-a-uuid",
        actorPersonId: actor.id,
      }),
      CandidacyRefusedError,
    );
    await expectError(
      reproposeInterviewSlots(
        t.db,
        { organizationId: otherOrganizationId },
        { candidacyId: candidacy.id, actorPersonId: actor.id },
      ),
      CandidacyRefusedError,
    );
    // A nonexistent stated actor refuses — never a silent NULL stamp.
    await expectError(
      reproposeInterviewSlots(t.db, context(), {
        candidacyId: candidacy.id,
        actorPersonId: "00000000-0000-4000-8000-00000000dead",
      }),
      InterviewSlotActorNotFoundError,
    );
    // Zero writes across all refusals so far.
    expect(await slotStatuses(candidacy.id)).toEqual(["proposed"]);

    // Zero proposed slots (all confirmed) → honest typed refusal, zero writes.
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    await expectError(
      reproposeInterviewSlots(t.db, context(), {
        candidacyId: candidacy.id,
        actorPersonId: actor.id,
      }),
      NoProposedSlotsError,
    );
    expect(await slotStatuses(candidacy.id)).toEqual(["confirmed"]);

    // Terminal candidacy refuses before touching slots.
    const terminal = await seedCandidacy();
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: terminal.candidacy.id,
      startsAt: daysFromNow(1),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: terminal.candidacy.id,
      to: "withdrawn",
      actorToken: terminal.person.subjectToken,
    });
    await expectError(
      reproposeInterviewSlots(t.db, context(), {
        candidacyId: terminal.candidacy.id,
        actorPersonId: actor.id,
      }),
      CandidacyNotActiveError,
    );
    expect(await slotStatuses(terminal.candidacy.id)).toEqual(["proposed"]);
  });

  it("stamps the employer side beside the shared instant and actor — the snapshot's who, the log's discriminator stays confirmed_at", async () => {
    const { candidacy } = await seedCandidacy();
    const actor = await seedPerson({ name: "Hana Staff" });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    const [cancelled] = await reproposeInterviewSlots(t.db, context(), {
      candidacyId: candidacy.id,
      actorPersonId: actor.id,
    });
    expect(cancelled?.cancelledBy).toBe("employer");
    expect(cancelled?.cancelledAt).not.toBeNull();
    expect(cancelled?.cancelledByPersonId).toBe(actor.id);
    expect(cancelled?.confirmedAt).toBeNull();
  });
});

describe("countCandidaciesAwaitingSlotResponse", () => {
  it("counts candidacies with unresponded proposed slots; responding / confirming / cancelling clears it", async () => {
    const { candidacy, person } = await seedCandidacy();
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(0);

    const a = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    const b = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
    });
    // Two unresponded slots on one candidacy still equal one badge unit.
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(1);

    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: a.id,
      response: "declined",
    });
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(1);
    await confirmInterviewSlot(t.db, context(), { slotId: b.id });
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(0);

    // Another person's slots never count.
    const other = await seedCandidacy();
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: other.candidacy.id,
      startsAt: daysFromNow(3),
    });
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(0);
    expect(await countCandidaciesAwaitingSlotResponse(t.db, other.person.id)).toBe(1);
  });

  it("drops past-only candidacies from the response badge while a mixed candidacy still counts once", async () => {
    const { candidacy, person } = await seedCandidacy();
    await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(-1),
    });
    // Past-only: the demand is stale by construction — badge 0.
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(0);
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
    });
    // Mixed past+future: the future slot keeps the candidacy counted (once).
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(1);
  });

  it("a candidacy going terminal clears the badge even with an unresponded proposed slot", async () => {
    // The candidate cannot respond on a terminal candidacy
    // (CandidacyNotActiveError), so it must never demand a response.
    const { candidacy, person } = await seedCandidacy();
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(1);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      actorToken: person.subjectToken,
    });
    expect(await countCandidaciesAwaitingSlotResponse(t.db, person.id)).toBe(0);
  });
});

describe("getCandidacyForPerson slots join", () => {
  it("returns the person's own slots (starts_at, id) ascending with responses; a stranger sees nothing", async () => {
    const { candidacy, person } = await seedCandidacy();
    const later = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    const earlier = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: later.id });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: earlier.id,
      response: "accepted",
    });

    const detail = await getCandidacyForPerson(t.db, {
      personId: person.id,
      candidacyId: candidacy.id,
    });
    expect(detail?.slots.map((slot) => slot.id)).toEqual([earlier.id, later.id]);
    expect(detail?.slots[0]?.candidateResponse).toBe("accepted");
    expect(detail?.slots[1]?.status).toBe("cancelled"); // all statuses surface

    // Someone else's candidacy stays one indistinguishable not-found.
    const stranger = await seedPerson({ name: "Stranger" });
    expect(
      await getCandidacyForPerson(t.db, {
        personId: stranger.id,
        candidacyId: candidacy.id,
      }),
    ).toBeNull();
  });
});

describe("getInterviewSlotCalendarFacts", () => {
  it("resolves the slot's counterpart facts with the candidacy as room key", async () => {
    const { candidacy, person, jobId } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
      endsAt: daysFromNow(3.1),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    const facts = await getInterviewSlotCalendarFacts(t.db, context(), slot.id);
    expect(facts).toMatchObject({
      jobId,
      jobTitle: "Founding Engineer",
      organizationName: "organization A",
      candidatePersonId: person.id,
      candidateName: person.name,
      candidacyId: candidacy.id,
    });
    // The candidacy is the slot's ONE parent: no lane key rides the facts, and
    // the seat's agreement (with its chat) is null on a job seat.
    expect(facts).not.toHaveProperty("lane");
    expect(facts?.agreementId).toBeNull();
    expect(facts?.threadId).toBeNull();
    // The slot row rides whole — status/confirmedAt are the surfaces'
    // eligibility inputs (the reader itself never filters status).
    expect(facts?.slot.id).toBe(slot.id);
    expect(facts?.slot.status).toBe("confirmed");
    expect(facts?.slot.confirmedAt).not.toBeNull();
  });

  it("person scope: the candidacy's own person resolves the slot with NO organization ambient; another person is one indistinguishable null", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    // Ownership is the candidacy's person — no organizationId in scope, so a
    // candidate session whose ambient org floats elsewhere still reads it.
    const own = await getInterviewSlotCalendarFacts(t.db, { personId: person.id }, slot.id);
    expect(own?.slot.id).toBe(slot.id);
    expect(own?.candidatePersonId).toBe(person.id);

    const stranger = await seedPerson({ name: "Stranger" });
    expect(
      await getInterviewSlotCalendarFacts(t.db, { personId: stranger.id }, slot.id),
    ).toBeNull();
  });

  it("person scope is the recipient's self-read: the slot's own candidate resolves it by slot id alone, unfolded, and no viewer-less scope exists", async () => {
    const { candidacy, person } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });

    // The notifications worker holds the slot id from the delivery row's
    // dedupe key and reads AS its recipient; the queued job's organization
    // never enters the read, and the self-read is the one read that skips
    // the fold.
    const facts = await getInterviewSlotCalendarFacts(t.db, { personId: person.id }, slot.id);
    expect(facts?.slot.id).toBe(slot.id);
    expect(facts?.candidatePersonId).toBe(person.id);
    expect(facts?.candidateName).toBe(person.name);
    // Exactly two scopes, each naming a viewer: a slot id alone is not one.
    expectTypeOf<InterviewSlotCalendarScope>().toEqualTypeOf<
      DisclosureContext | { personId: string }
    >();
    // @ts-expect-error — the retired delivery scope is not a scope.
    const viewerless: InterviewSlotCalendarScope = { delivery: true };
    void viewerless;
  });

  it("refuses nonexistent, cross-organization, and garbage slot ids as one indistinguishable null", async () => {
    const { candidacy } = await seedCandidacy();
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(1),
    });
    expect(
      await getInterviewSlotCalendarFacts(t.db, { organizationId: otherOrganizationId }, slot.id),
    ).toBeNull();
    expect(
      await getInterviewSlotCalendarFacts(t.db, context(), "00000000-0000-4000-8000-00000000dead"),
    ).toBeNull();
    expect(await getInterviewSlotCalendarFacts(t.db, context(), "not-a-uuid")).toBeNull();
  });
});

describe("listInterviewSlotsForPerson", () => {
  const hour = 60 * 60 * 1000;

  /**
   * A slot seeded directly on a fresh candidacy of the person (a new job each
   * call, so one person can hold several) — the read walks the candidacy
   * only, and the row bypasses the writer's freshness checks so the window
   * edges can sit anywhere.
   */
  async function seedDirectSlot(input: { personId: string; startsAt: Date; endsAt?: Date | null }) {
    const job = await seedJob();
    const applied = await openCandidacyForTest(t.db, { personId: input.personId, jobId: job.id });
    return first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId: applied.candidacy.id,
          startsAt: input.startsAt,
          endsAt:
            input.endsAt === undefined ? new Date(input.startsAt.getTime() + hour) : input.endsAt,
          status: "proposed",
        })
        .returning(),
    );
  }

  it("returns the person's proposed and confirmed slots across candidacies inside the window, minimal projection, start ascending", async () => {
    const { candidacy, person, jobId } = await seedCandidacy();
    const proposed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
      endsAt: new Date(daysFromNow(2).getTime() + hour),
    });
    const confirmedSeed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(3),
      endsAt: new Date(daysFromNow(3).getTime() + hour),
    });
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: confirmedSeed.id,
      response: "accepted",
    });
    await confirmInterviewSlot(t.db, context(), { slotId: confirmedSeed.id });
    // A second candidacy of the same person (another job) — the window is
    // the person's, not one candidacy's.
    const second = await seedDirectSlot({ personId: person.id, startsAt: daysFromNow(1) });

    const entries = await listInterviewSlotsForPerson(t.db, {
      personId: person.id,
      from: daysFromNow(0),
      to: daysFromNow(7),
    });
    expect(entries.map((entry) => entry.id)).toEqual([second.id, proposed.id, confirmedSeed.id]);
    expect(entries.map((entry) => entry.status)).toEqual(["proposed", "proposed", "confirmed"]);
    // Minimal disclosure: scheduling facts and the person's own seat doors —
    // the job the record sits on and the pair's chat; no organization keys.
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual([
      "endsAt",
      "id",
      "jobId",
      "startsAt",
      "status",
      "threadId",
    ]);
    expect(entries.map((entry) => entry.jobId)).toEqual([expect.any(String), jobId, jobId]);
    // No chat opened on either pair: the door is null, never a guess.
    expect(entries.map((entry) => entry.threadId)).toEqual([null, null, null]);
  });

  it("carries the pair's chat as the door when one stands — the person's candidate-role thread whose topic names the seat's job (D-139)", async () => {
    const { candidacy, person, jobId } = await seedCandidacy();
    const employer = await seedPerson({ name: "Hana Recruiter" });
    const thread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: person.id, role: "candidate" },
        { personId: employer.id, role: "employer" },
      ],
    });
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
      endsAt: new Date(daysFromNow(2).getTime() + hour),
    });
    const entries = await listInterviewSlotsForPerson(t.db, {
      personId: person.id,
      from: daysFromNow(0),
      to: daysFromNow(7),
    });
    expect(entries).toEqual([expect.objectContaining({ id: slot.id, jobId, threadId: thread.id })]);
  });

  it("excludes cancelled slots, other persons, the window's outside, and returns [] for garbage ids", async () => {
    const { candidacy, person } = await seedCandidacy();
    const inside = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
      endsAt: new Date(daysFromNow(2).getTime() + hour),
    });
    const cancelled = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(2),
      endsAt: new Date(daysFromNow(2).getTime() + hour),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: cancelled.id });
    // Outside the window on both sides.
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: daysFromNow(20),
      endsAt: new Date(daysFromNow(20).getTime() + hour),
    });
    // Someone else's slot in the same window.
    const other = await seedCandidacy();
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: other.candidacy.id,
      startsAt: daysFromNow(2),
      endsAt: new Date(daysFromNow(2).getTime() + hour),
    });

    const entries = await listInterviewSlotsForPerson(t.db, {
      personId: person.id,
      from: daysFromNow(1),
      to: daysFromNow(7),
    });
    expect(entries.map((entry) => entry.id)).toEqual([inside.id]);

    expect(
      await listInterviewSlotsForPerson(t.db, {
        personId: "not-a-uuid",
        from: daysFromNow(0),
        to: daysFromNow(7),
      }),
    ).toEqual([]);
    expect(
      await listInterviewSlotsForPerson(t.db, {
        personId: "00000000-0000-4000-8000-00000000dead",
        from: daysFromNow(0),
        to: daysFromNow(7),
      }),
    ).toEqual([]);
  });

  it("window overlap is half-open and an open-ended slot counts as a point at its start", async () => {
    const person = await seedPerson();
    // Pin the window edges ONCE — each `daysFromNow` call reads its own
    // now(), and a re-computed edge lands microseconds later.
    const from = daysFromNow(1);
    const to = daysFromNow(7);
    // Straddles `from`: starts before, ends inside — overlaps.
    const straddling = await seedDirectSlot({
      personId: person.id,
      startsAt: new Date(from.getTime() - hour),
      endsAt: new Date(from.getTime() + hour),
    });
    // Ends exactly AT `from` — touching, not overlapping.
    await seedDirectSlot({
      personId: person.id,
      startsAt: new Date(from.getTime() - hour),
      endsAt: from,
    });
    // Starts exactly AT `to` — outside the half-open window.
    await seedDirectSlot({ personId: person.id, startsAt: to });
    // Open-ended point inside the window.
    const openEnded = await seedDirectSlot({
      personId: person.id,
      startsAt: daysFromNow(2),
      endsAt: null,
    });
    // Open-ended point before the window.
    await seedDirectSlot({
      personId: person.id,
      startsAt: new Date(from.getTime() - hour),
      endsAt: null,
    });

    const entries = await listInterviewSlotsForPerson(t.db, { personId: person.id, from, to });
    expect(entries.map((entry) => entry.id)).toEqual([straddling.id, openEnded.id]);
    expect(entries[1]?.endsAt).toBeNull();
  });
});

describe("person-cycle enqueueing on slot proposals (candidacy lane)", () => {
  /** Pending `agent:person_cycle` rows for one person — task/payload/key straight off the queue. */
  async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return result.rows;
  }

  it("AC10: a successful proposal enqueues exactly one keyed ids-only cycle row for the candidacy's person", async () => {
    const { candidacy, person } = await seedCandidacy();
    // Isolate the propose from the seed's own queue traffic.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(1),
    });
    expect(await pendingCycleRows(person.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: person.id },
        key: personCycleJobKey(person.id),
      },
    ]);
  });

  it("AC12: a terminal-candidacy refusal writes no slot row and no cycle row", async () => {
    const { candidacy, person } = await seedCandidacy();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      actorToken: person.subjectToken,
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await expectError(
      proposeInterviewSlot(t.db, context(), {
        candidacyId: candidacy.id,
        startsAt: futureSlotStart(1),
      }),
      CandidacyNotActiveError,
    );
    expect(await slotStatuses(candidacy.id)).toEqual([]);
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });
});

describe("contact asks at confirmation — the candidacy lane", () => {
  async function seedPair() {
    const seeded = await seedCandidacy();
    await t.db
      .update(persons)
      .set({ email: "applicant@example.com" })
      .where(eq(persons.id, seeded.person.id));
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: seeded.candidacy.id,
      to: "interviewing",
    });
    return seeded;
  }

  async function registerPhone(personId: string, contactUse: boolean): Promise<void> {
    await t.db
      .update(persons)
      .set({ phone: "+818012345678", phoneContactUse: contactUse })
      .where(eq(persons.id, personId));
  }

  async function proposeAndConfirm(candidacyId: string, day = 1): Promise<string> {
    const slot = await proposeInterviewSlot(t.db, context(), {
      candidacyId,
      startsAt: futureSlotStart(day),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
    return slot.id;
  }

  async function interviewAsks() {
    return (await t.db.select().from(materialRequests))
      .filter((row) => row.origin === "interview")
      .map((row) => ({ kind: row.kind, status: row.status }));
  }

  async function receivedNotifications() {
    return (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_received" && row.channel === "in_app",
    );
  }

  it("files an open phone ask when the default email grant rode the proposal and no number exists — one receipt, nothing on the ledger", async () => {
    const { candidacy } = await seedPair();
    await proposeAndConfirm(candidacy.id);
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "open" }]);
    expect((await t.db.select().from(contactShareRecords)).map((row) => row.subject)).toEqual([
      "email",
    ]);
    const received = await receivedNotifications();
    expect(received).toHaveLength(1);
    const [ask] = await t.db.select().from(materialRequests);
    expect(received[0]?.dedupeKey).toBe(`material_request:${ask?.id}`);
  });

  it("files both channels when the email policy is private and no number exists; neither when the ledger already holds both", async () => {
    const { candidacy, person } = await seedPair();
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "email",
      policy: "private",
    });
    await proposeAndConfirm(candidacy.id);
    expect(await interviewAsks()).toEqual([
      { kind: "email", status: "open" },
      { kind: "phone", status: "open" },
    ]);
    expect(await receivedNotifications()).toHaveLength(2);

    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "Contacted Ltd." }).returning(),
    ).id;
    const covered = await seedPair();
    await registerPhone(covered.person.id, true);
    await proposeAndConfirm(covered.candidacy.id);
    expect(
      (await t.db.select().from(contactShareRecords)).map((row) => row.subject).sort(),
    ).toEqual(["email", "phone"]);
    expect(await interviewAsks()).toEqual([]);
    expect(await receivedNotifications()).toHaveLength(0);
  });

  it("an unanswered ask leaves with the cancelled interview and stands again at the next confirmation; an answered ask stays and is never re-filed (D-041)", async () => {
    const { candidacy, person } = await seedPair();
    const slotId = await proposeAndConfirm(candidacy.id);
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "open" }]);

    // The unanswered row is gone with the interview…
    await cancelInterviewSlot(t.db, context(), { slotId });
    expect(await interviewAsks()).toEqual([]);
    // …and the next confirmation files it afresh, with its own receipt.
    await proposeAndConfirm(candidacy.id, 2);
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "open" }]);
    expect(await receivedNotifications()).toHaveLength(2);

    // An answered row is the person's record: it survives the cancel, and
    // the re-confirm neither regenerates over it nor repeats the ask.
    const [ask] = await t.db.select().from(materialRequests);
    await declineMaterialRequest(t.db, { requestId: ask?.id ?? "", actorPersonId: person.id });
    const [second] = (await t.db.select().from(interviewSlots)).filter(
      (row) => row.status === "confirmed",
    );
    await cancelInterviewSlot(t.db, context(), { slotId: second?.id ?? "" });
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "declined" }]);
    await proposeAndConfirm(candidacy.id, 3);
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "declined" }]);
    expect(await receivedNotifications()).toHaveLength(2);
  });

  it("the person's own cancellation withdraws the unanswered ask and keeps the answered one — the company's cancel and the person's cancel are one rule (D-041)", async () => {
    const { candidacy, person } = await seedPair();
    const slotId = await proposeAndConfirm(candidacy.id);
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "open" }]);

    await cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId });
    expect(await interviewAsks()).toEqual([]);

    await proposeAndConfirm(candidacy.id, 2);
    const [ask] = await t.db.select().from(materialRequests);
    await declineMaterialRequest(t.db, { requestId: ask?.id ?? "", actorPersonId: person.id });
    const [second] = (await t.db.select().from(interviewSlots)).filter(
      (row) => row.status === "confirmed",
    );
    await cancelInterviewSlotForPerson(t.db, { personId: person.id, slotId: second?.id ?? "" });
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "declined" }]);
  });

  it("a proposed slot's withdrawal and a reschedule touch no ask — only the confirmed interview's cancellation withdraws", async () => {
    const { candidacy } = await seedPair();
    await proposeAndConfirm(candidacy.id);
    const proposed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: futureSlotStart(2),
    });
    await cancelInterviewSlot(t.db, context(), { slotId: proposed.id });
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "open" }]);
  });

  it("yields to an adhoc ask of the same channel already waiting — that row is the same door", async () => {
    const { candidacy, person, jobId } = await seedPair();
    const staff = await seedPerson({ name: "Hana Staff" });
    // The asker sits on the organization's roster — the seam refuses anyone
    // else (ADR-0185).
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: staff.id, role: "member" });
    await fileMaterialRequest(
      t.db,
      context(),
      { jobId, personId: person.id, kind: "phone" },
      staff.id,
    );
    await proposeAndConfirm(candidacy.id);
    const rows = await t.db.select().from(materialRequests);
    expect(rows.map((row) => [row.origin, row.kind, row.status])).toEqual([
      ["adhoc", "phone", "open"],
    ]);
  });

  it("registering a number or loosening a policy after the confirmation writes nothing — the open ask is the only door", async () => {
    const { candidacy, person } = await seedPair();
    await proposeAndConfirm(candidacy.id);
    await registerPhone(person.id, true);
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "phone",
      policy: "on_match",
    });
    expect((await t.db.select().from(contactShareRecords)).map((row) => row.subject)).toEqual([
      "email",
    ]);
    expect(await interviewAsks()).toEqual([{ kind: "phone", status: "open" }]);
  });
});
