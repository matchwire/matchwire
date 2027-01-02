import {
  anonymousHandleOf,
  type CandidacyState,
  type CandidateProfile,
  JOB_FIT_REJUDGE_TASK,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { CANDIDATE_VIEWER, staffRecordViewer } from "./person-record-visibility";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CandidacyRefusedError,
  DeclineInputError,
  EmploymentConflictError,
  endSelection,
  listMutualJobSelections,
  ensureCandidacyCore,
  EmploymentInputError,
  getCandidacyForPerson,
  InvalidCandidacyTransitionError,
  jobCounterpartOrganizationId,
  listActiveCandidacyPairsForOrganization,
  listCandidaciesForPerson,
  publishCandidacyTransitionNotifications,
  transitionCandidacy,
} from "./candidacies";
import { getCandidateProfileForOrganization } from "./candidate-profile";
import { resolveCandidateIdentities } from "./candidate-visibility";
import { grantConsent, withdrawConsent } from "./consent";
import { deletePerson } from "./delete-person";
import { EvaluationRequestRefusedError } from "./evaluation-requests";
import { setDisclosurePolicy } from "./disclosure-policy";
import { recordInterest } from "./interests";
import { MatchDeclineRefusedError } from "./match-declines";
import { declineMaterialRequest, fulfillIdentityRequestByGrant } from "./material-requests";
import {
  agreements,
  candidacies,
  candidacyTransitions,
  consentRecords,
  employments,
  interests,
  jobEvaluationForms,
  jobs,
  matchDeclines,
  matchOutcomes,
  materialRequests,
  notificationDeliveries,
  organizations,
  persons,
  requisitions,
} from "./schema";
import {
  createTestDb,
  dissolveMutualForTest,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
} from "./testing/harness";
import { withTransaction } from "./transaction";

/** Real-database tests for the candidacy write seam, as required by ADR-0056. */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/** Drizzle wraps the pg error; the constraint/trigger text lives on `cause`. */
async function expectDbError(
  promise: Promise<unknown>,
  pattern: RegExp,
  label?: string,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(error, `${label ?? "write"} should have failed`).toBeDefined();
  expect(`${error?.message} ${error?.cause?.message ?? ""}`, label).toMatch(pattern);
}

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
  reason?: string,
): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  if (reason !== undefined) {
    expect((error as CandidacyRefusedError).reason).toBe(reason);
  }
  return error;
}

/** Reject after 5 seconds so a leaked lock reads as `label`, not as a suite hang. */
function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), 5_000);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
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

async function seedPerson(overrides: { name?: string; resume?: CandidateProfile } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: overrides.resume ?? resume,
      })
      .returning(),
  );
}

async function seedJob(overrides: { organizationId?: string; title?: string } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  const title = overrides.title ?? "Founding Engineer";
  return first(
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
  );
}

interface TableCounts {
  requisitions: number;
  candidacies: number;
  transitions: number;
  interests: number;
  outcomes: number;
  employments: number;
  activeEmployments: number;
}

async function tableCounts(): Promise<TableCounts> {
  const [row] = (
    await t.db.execute(sql`
      SELECT
        (SELECT count(*) FROM requisitions)::int AS "requisitions",
        (SELECT count(*) FROM candidacies)::int AS "candidacies",
        (SELECT count(*) FROM candidacy_transitions)::int AS "transitions",
        (SELECT count(*) FROM interests)::int AS "interests",
        (SELECT count(*) FROM match_outcomes)::int AS "outcomes",
        (SELECT count(*) FROM employments)::int AS "employments",
        (SELECT count(*) FROM employments WHERE state = 'active')::int AS "activeEmployments"
    `)
  ).rows as unknown as TableCounts[];
  if (row === undefined) throw new Error("count query returned no row");
  return row;
}

describe("ensureCandidacyCore", () => {
  it("serializes two concurrent opens on one pair on the seat's row lock: the second waits for the first's commit and REUSES its record — one candidacy, no unique-backstop error", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    // The seat STANDS before the race: on a seat's very first creation the
    // insert-if-absent itself parks the second opener (PostgreSQL waits on
    // the uncommitted twin key), so only a standing seat — the everyday case
    // once anyone has opened a record on the job — exposes the row lock.
    await t.db.insert(requisitions).values({ organizationId, jobId: job.id });
    const input = {
      personId: person.id,
      seat: { kind: "job" as const, jobId: job.id },
      occurredAt: new Date(),
    };

    // Opener A takes the seat's `FOR NO KEY UPDATE` lock and opens the record —
    // then HOLDS the transaction open until released, so B arrives while
    // the lock is held. Every wait below is bounded, the cleanup included: a
    // leaked lock or a refusal inside A must surface as its own error, never
    // as a hang that also parks the suite's teardown behind A's open
    // transaction.
    let releaseA!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let lockTaken!: () => void;
    const locked = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    let aFailed = false;
    const openA = withTransaction(t.db, async (tx) => {
      let result: Awaited<ReturnType<typeof ensureCandidacyCore>>;
      try {
        result = await ensureCandidacyCore(tx, context(), input);
      } catch (error) {
        aFailed = true;
        throw error;
      } finally {
        // Signal as soon as the core returns — success or refusal — and
        // BEFORE parking on `held`: the gate must never depend on the
        // release that itself waits for the gate.
        lockTaken();
      }
      await held;
      return result;
    });
    let openB: Promise<Awaited<ReturnType<typeof ensureCandidacyCore>>> | undefined;
    try {
      await withDeadline(locked, "opener A never reached the seat lock");
      if (aFailed) await openA; // rethrows A's own refusal instead of a misread race

      // Opener B on the SAME pair: the seat's row lock parks it before the
      // live-candidacy read, so it neither sees an empty pair (and inserts a
      // twin that `candidacies_active_unique` would reject on commit) nor
      // returns while A is uncommitted.
      let settledB = false;
      openB = withTransaction(t.db, async (tx) => {
        const result = await ensureCandidacyCore(tx, context(), input);
        settledB = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Parked is necessary, not sufficient: without the row lock B parks on
      // the unique index instead and this still reads false — the proof of
      // the lock is the reuse assertion after A commits.
      expect(settledB, "opener B must still be parked while A is uncommitted").toBe(false);

      releaseA();
      const [a, b] = await withDeadline(
        Promise.all([openA, openB]),
        "openers did not settle after A committed",
      );
      expect(a.opened).toBe(true);
      expect(b.opened).toBe(false);
      expect(b.candidacy.id).toBe(a.candidacy.id);
      expect(b.requisition.id).toBe(a.requisition.id);
    } finally {
      // On any failure above, A's transaction would otherwise stay open on
      // `held` and block the truncation in `beforeEach` forever. The settle
      // wait is bounded too, and never throws, so the failure that brought
      // us here stays the one reported.
      releaseA();
      await Promise.race([
        Promise.allSettled([openA, openB]),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
    }
    expect(await t.db.select().from(candidacies)).toHaveLength(1);
    expect(await t.db.select().from(requisitions)).toHaveLength(1);
  });
});

describe("transitionCandidacy", () => {
  async function seedCandidacy(personName = "Test Person") {
    const person = await seedPerson({ name: personName });
    const job = await seedJob({ title: `Role ${personName}` });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    return { person, job, candidacy };
  }

  async function seedAccepted(personName: string) {
    const seeded = await seedCandidacy(personName);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: seeded.candidacy.id,
      to: "accepted",
    });
    return seeded;
  }

  it("valid transitions append exactly one history row with the correct axes; pipeline moves emit no capture", async () => {
    const actor = await seedPerson({ name: "Pipeline Actor" });
    const { person, job, candidacy } = await seedCandidacy();

    const step = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      actorToken: actor.subjectToken,
    });
    expect(step.candidacy.state).toBe("screening_passed");
    expect(step.candidacy.stateChangedAt.getTime()).toBe(step.transition.occurredAt.getTime());
    expect(step.transition).toMatchObject({
      candidacyId: candidacy.id,
      subjectToken: person.subjectToken,
      jobId: job.id,
      fromState: "applied",
      toState: "screening_passed",
      actorToken: actor.subjectToken,
      provenance: "provided",
    });
    expect(step.outcome).toBeNull();
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);

    // Forward jump (a scout can go applied → offered) on a fresh candidacy.
    const jumped = await seedCandidacy("Jumper");
    const jump = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: jumped.candidacy.id,
      to: "offered",
    });
    expect(jump.transition).toMatchObject({
      fromState: "applied",
      toState: "offered",
      actorToken: null,
    });
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(2);
  });

  it("refuses backward / self / from-terminal / nonexistent / cross-organization, typed, zero writes", async () => {
    const { candidacy } = await seedCandidacy();
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
    });

    const before = await tableCounts();
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "applied",
      }),
      InvalidCandidacyTransitionError,
    );
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "screening_passed",
      }),
      InvalidCandidacyTransitionError,
    );

    const terminal = await seedCandidacy("Terminal Person");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: terminal.candidacy.id,
      to: "withdrawn",
    });
    const afterTerminal = await tableCounts();
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: terminal.candidacy.id,
        to: "interviewing",
      }),
      InvalidCandidacyTransitionError,
    );

    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
        to: "interviewing",
      }),
      CandidacyRefusedError,
      "candidacy_not_found",
    );
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: "garbage",
        to: "interviewing",
      }),
      CandidacyRefusedError,
      "candidacy_not_found",
    );
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer({ organizationId: otherOrganizationId }), {
        candidacyId: candidacy.id,
        to: "interviewing",
      }),
      CandidacyRefusedError,
      "candidacy_not_found",
    );

    expect(await tableCounts()).toEqual(afterTerminal);
    expect(before.candidacies).toBe(afterTerminal.candidacies - 1);
  });

  it("accepted → converted atomically writes history, hired outcome, and employment", async () => {
    const { person, job, candidacy } = await seedAccepted("Convert Person");
    const before = await tableCounts();

    const result = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "converted",
      actorToken: person.subjectToken,
      employment: { startDate: "2026-08-01" },
    });

    expect(result.candidacy.state).toBe("converted");
    expect(result.transition).toMatchObject({ fromState: "accepted", toState: "converted" });
    expect(result.outcome).toMatchObject({
      kind: "hired",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    expect(result.employment).toMatchObject({
      state: "active",
      source: "converted",
      candidacyId: candidacy.id,
      personId: person.id,
      organizationId: organizationId,
      startDate: "2026-08-01",
      title: null,
      employmentType: null,
      endDate: null,
      endReason: null,
    });
    expect(await tableCounts()).toEqual({
      ...before,
      transitions: before.transitions + 1,
      outcomes: before.outcomes + 1,
      employments: before.employments + 1,
      activeEmployments: before.activeEmployments + 1,
    });
  });

  it("rejects a malformed start or unknown employment type before insertion and rolls back the hire", async () => {
    const { candidacy } = await seedAccepted("Invalid Hire");
    const before = await tableCounts();
    const viewer = staffRecordViewer(context());
    for (const employment of [{ startDate: "2025-2-1" }, { employmentType: "UNKNOWN" }] as const) {
      await expect(
        transitionCandidacy(t.db, viewer, {
          candidacyId: candidacy.id,
          to: "converted",
          // @ts-expect-error Exercise a caller that bypassed the type check.
          employment,
        }),
      ).rejects.toThrow(ZodError);
    }
    expect(await tableCounts()).toEqual(before);
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id))).state,
    ).toBe("accepted");
  });

  it("refuses conversion from every non-accepted state as an invalid machine edge", async () => {
    const nonAccepted: Array<CandidacyState | null> = [
      null, // stay at applied
      "screening_passed",
      "interviewing",
      "offered",
      "withdrawn",
      "declined",
    ];
    for (const via of nonAccepted) {
      const { candidacy } = await seedCandidacy(`NonAccepted ${via ?? "applied"}`);
      if (via !== null) {
        await transitionCandidacy(t.db, staffRecordViewer(context()), {
          candidacyId: candidacy.id,
          to: via,
        });
      }
      await expectError(
        transitionCandidacy(t.db, staffRecordViewer(context()), {
          candidacyId: candidacy.id,
          to: "converted",
        }),
        InvalidCandidacyTransitionError,
      );
    }

    // The terminal itself: a second conversion refuses the invalid edge too.
    const done = await seedAccepted("Twice Converted");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: done.candidacy.id,
      to: "converted",
    });
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: done.candidacy.id,
        to: "converted",
      }),
      InvalidCandidacyTransitionError,
    );
  });

  it("refuses conversion with a prior active tenure, writes nothing, and keeps the candidacy accepted", async () => {
    const { person, candidacy } = await seedAccepted("Conflicted");
    await t.db.insert(employments).values({
      organizationId: organizationId,
      personId: person.id,
      startDate: "2025-01-01",
      state: "active",
      source: "imported",
    });

    const before = await tableCounts();
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "converted",
      }),
      EmploymentConflictError,
    );
    expect(await tableCounts()).toEqual(before);
    const [row] = await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id));
    expect(row?.state).toBe("accepted");
  });

  async function repeatHire() {
    const { person, candidacy } = await seedAccepted("Returning");
    const staff = await seedPerson({ name: "Hiring Staff" });
    const viewer = { side: "staff" as const, organizationId, personId: staff.id };
    const firstHire = await transitionCandidacy(t.db, viewer, {
      candidacyId: candidacy.id,
      to: "converted",
      employment: { startDate: "2024-02-29" },
    });
    const prior = firstHire.employment;
    if (!prior) throw new Error("missing first hire");
    async function next() {
      const job = await seedJob();
      const { candidacy } = await openCandidacyForTest(t.db, {
        jobId: job.id,
        personId: person.id,
      });
      await transitionCandidacy(t.db, viewer, { candidacyId: candidacy.id, to: "accepted" });
      return candidacy.id;
    }
    const candidacyId = await next();
    const endPriorEmployment = {
      id: prior.id,
      reason: "resignation" as const,
      endDate: "2025-02-28",
    };
    const employment = { startDate: "2025-03-01", endPriorEmployment };
    return { viewer, prior, next, input: { candidacyId, to: "converted" as const, employment } };
  }

  it.each(["resignation", "termination", "internal_move"] as const)(
    "records only the chosen end (%s) and one new hire",
    async (reason) => {
      const { viewer, prior, input } = await repeatHire();
      const before = await tableCounts();
      await expectError(
        transitionCandidacy(t.db, viewer, { candidacyId: input.candidacyId, to: "converted" }),
        EmploymentConflictError,
      );
      const endDate =
        reason === "internal_move"
          ? input.employment.startDate
          : input.employment.endPriorEmployment.endDate;
      const command = {
        ...input,
        employment: { ...input.employment, endPriorEmployment: { id: prior.id, reason, endDate } },
      };
      const hired = await transitionCandidacy(t.db, viewer, command);
      expect(hired.employment).toMatchObject({
        state: "active",
        startDate: input.employment.startDate,
      });
      await expectError(
        transitionCandidacy(t.db, viewer, command),
        InvalidCandidacyTransitionError,
      );
      expect(await tableCounts()).toEqual({
        ...before,
        employments: 2,
        activeEmployments: 1,
        transitions: before.transitions + 1,
        outcomes: before.outcomes + 1,
      });
      expect(
        first(await t.db.select().from(employments).where(eq(employments.id, prior.id))),
      ).toEqual({ ...prior, state: "ended", endDate, endReason: reason });
      expect((await t.db.select().from(candidacies)).map((c) => c.state)).toEqual([
        "converted",
        "converted",
      ]);
    },
  );

  it("rejects wrong records and dates and rolls back an invalid new hire after the update", async () => {
    const { viewer, prior, input } = await repeatHire();
    const imported = {
      startDate: prior.startDate,
      state: "active" as const,
      source: "imported" as const,
    };
    const foreign = await t.db
      .insert(employments)
      .values([
        { ...imported, organizationId: otherOrganizationId, personId: prior.personId },
        { ...imported, organizationId, personId: (await seedPerson()).id },
      ])
      .returning();
    const end = input.employment.endPriorEmployment;
    const before = await tableCounts();
    for (const employment of [
      { endPriorEmployment: end },
      { ...input.employment, title: "" },
      ...[
        ...foreign.map(({ id }) => ({ id })),
        { endDate: "2024-02-28" },
        { endDate: "2025-02-29" },
        { endDate: "0000-12-31" },
        { endDate: "2025-03-01" },
        { id: crypto.randomUUID() },
      ].map((change) => ({ ...input.employment, endPriorEmployment: { ...end, ...change } })),
    ])
      await expect(transitionCandidacy(t.db, viewer, { ...input, employment })).rejects.toThrow();
    await expectError(transitionCandidacy(t.db, CANDIDATE_VIEWER, input), EmploymentConflictError);
    expect(await tableCounts()).toEqual(before);
    expect(
      first(await t.db.select().from(employments).where(eq(employments.id, prior.id))),
    ).toEqual(prior);
  });

  it("refuses an unbound key that ends an employment, whether or not one is active, and still takes its ordinary hire", async () => {
    const { viewer, prior, input } = await repeatHire();
    const unbound = { ...viewer, personId: null };
    const fresh = await seedAccepted("First Hire");
    const candidacyId = fresh.candidacy.id;
    const before = await tableCounts();
    await expectError(transitionCandidacy(t.db, unbound, input), EmploymentConflictError);
    await expectError(
      transitionCandidacy(t.db, unbound, { ...input, candidacyId }),
      EmploymentConflictError,
    );
    expect(await tableCounts()).toEqual(before);
    expect(
      first(await t.db.select().from(employments).where(eq(employments.id, prior.id))),
    ).toEqual(prior);
    const hired = await transitionCandidacy(t.db, unbound, { candidacyId, to: "converted" });
    expect(hired.employment?.state).toBe("active");
  });

  it("two simultaneous conversions cannot both end one observed employment", async () => {
    const { viewer, input, next } = await repeatHire();
    const ids = [input.candidacyId, await next()];
    const results = await Promise.allSettled(
      ids.map((candidacyId) => transitionCandidacy(t.db, viewer, { ...input, candidacyId })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(
      EmploymentConflictError,
    );
    expect(await tableCounts()).toMatchObject({ employments: 2, activeEmployments: 1 });
  });

  it("defaults startDate to occurredAt and refuses employment input on a non-converted transition", async () => {
    const dated = await seedAccepted("Default Date");
    const result = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: dated.candidacy.id,
      to: "converted",
      occurredAt: new Date("2026-07-05T15:00:00Z"),
    });
    expect(result.employment?.startDate).toBe("2026-07-05");

    const misuse = await seedCandidacy("Employment Misuse");
    const before = await tableCounts();
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: misuse.candidacy.id,
        to: "screening_passed",
        employment: { startDate: "2026-08-01" },
      }),
      EmploymentInputError,
    );
    expect(await tableCounts()).toEqual(before);
  });

  it("accepted lands the agreed outcome", async () => {
    const { candidacy } = await seedCandidacy();
    const accepted = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "accepted",
    });
    expect(accepted.outcome).toMatchObject({ kind: "agreed" });
  });

  it("withdrawn succeeds from each of the five active states (+ declined) with the mapped outcome row", async () => {
    const reachable: Array<CandidacyState | null> = [
      null, // stay at applied
      "screening_passed",
      "interviewing",
      "offered",
      "accepted",
    ];
    for (const [i, via] of reachable.entries()) {
      const { person, candidacy } = await seedCandidacy(`Withdrawer ${i}`);
      if (via !== null) {
        await transitionCandidacy(t.db, staffRecordViewer(context()), {
          candidacyId: candidacy.id,
          to: via,
        });
      }
      const result = await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "withdrawn",
        actorToken: person.subjectToken,
      });
      expect(result.candidacy.state).toBe("withdrawn");
      expect(result.transition.fromState).toBe(via ?? "applied");
      expect(result.outcome).toMatchObject({ kind: "withdrawn", personToken: person.subjectToken });
    }

    const rejected = await seedCandidacy("Declined Person");
    const declined = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: rejected.candidacy.id,
      to: "declined",
    });
    expect(declined.outcome).toMatchObject({ kind: "declined" });
  });

  it("candidacy_transitions is append-only: UPDATE and DELETE raise", async () => {
    const { candidacy } = await seedCandidacy();
    const { transition } = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
    });
    await expectDbError(
      t.db
        .update(candidacyTransitions)
        .set({ toState: "declined" })
        .where(eq(candidacyTransitions.id, transition.id)),
      /append-only/i,
      "UPDATE",
    );
    await expectDbError(
      t.db.delete(candidacyTransitions).where(eq(candidacyTransitions.id, transition.id)),
      /append-only/i,
      "DELETE",
    );
  });
});

describe("ending a selection on a job before an interview", () => {
  const MINUTE = 60_000;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

  /** Two people and a second job, all mutual with the company, plus the staff member who acts. */
  async function seedMutual() {
    const person = await seedPerson({ name: "Mia Mutual" });
    const neighbour = await seedPerson({ name: "Nao Neighbour" });
    const staffMember = await seedPerson({ name: "Sora Staff" });
    const job = await seedJob({ title: "Platform Engineer" });
    const otherJob = await seedJob({ title: "Data Engineer" });
    const at = minutesAgo(600);
    for (const pair of [
      { personId: person.id, jobId: job.id },
      { personId: person.id, jobId: otherJob.id },
      { personId: neighbour.id, jobId: job.id },
    ]) {
      await reachMutualForTest(t.db, {
        ...pair,
        occurredAt: at,
        employerToken: staffMember.subjectToken,
      });
    }
    // `reachMutualForTest` writes the company's answer a millisecond after the person's.
    return { person, neighbour, staffMember, job, otherJob, mutualAt: new Date(at.getTime() + 1) };
  }

  const recordsOf = async (personId: string) =>
    await t.db
      .select({
        id: candidacies.id,
        jobId: requisitions.jobId,
        state: candidacies.state,
        appliedAt: candidacies.appliedAt,
        stateChangedAt: candidacies.stateChangedAt,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(eq(candidacies.personId, personId));

  const everyWrittenRow = async () => ({
    counts: await tableCounts(),
    declines: (await t.db.select().from(matchDeclines)).length,
    deliveries: (await t.db.select().from(notificationDeliveries)).length,
    states: (
      await t.db
        .select({
          id: candidacies.id,
          state: candidacies.state,
          stateChangedAt: candidacies.stateChangedAt,
        })
        .from(candidacies)
    ).sort((a, b) => a.id.localeCompare(b.id)),
  });

  const companyEnds = (jobId: string, personId: string, ofOrganizationId = organizationId) =>
    endSelection(
      t.db,
      { side: "staff", organizationId: ofOrganizationId },
      { seat: { kind: "job", jobId, personId } },
    );
  const personEnds = (jobId: string, personId: string, asPersonId = personId) =>
    endSelection(
      t.db,
      { side: "candidate", personId: asPersonId },
      { seat: { kind: "job", jobId, personId } },
    );

  it("the company ends mutual interest that holds no record: one record from the instant it became mutual, declined, with the staff member and the reason, the person told, and the interest rows as they were", async () => {
    const { person, neighbour, staffMember, job, otherJob, mutualAt } = await seedMutual();
    // The person says interested once more: that answer completed nothing.
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: minutesAgo(300),
    });
    const interestsBefore = await t.db.select().from(interests).orderBy(interests.id);
    const deliveriesBefore = new Set(
      (await t.db.select().from(notificationDeliveries)).map((row) => row.id),
    );
    const outcomesBefore = (await t.db.select().from(matchOutcomes)).length;
    const at = minutesAgo(5);

    const ended = await endSelection(
      t.db,
      { side: "staff", organizationId },
      {
        seat: { kind: "job", jobId: job.id, personId: person.id },
        actorToken: staffMember.subjectToken,
        occurredAt: at,
        decline: { kind: "company_unfit", note: "The role was withdrawn" },
      },
    );

    expect(ended.opened).toBe(true);
    expect(await recordsOf(person.id)).toEqual([
      {
        id: ended.candidacy.id,
        jobId: job.id,
        state: "declined",
        appliedAt: mutualAt,
        stateChangedAt: at,
      },
    ]);
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      {
        candidacyId: ended.candidacy.id,
        fromState: "applied",
        toState: "declined",
        actorToken: staffMember.subjectToken,
        subjectToken: person.subjectToken,
        occurredAt: at,
        jobId: job.id,
        agreementId: null,
      },
    ]);
    expect(await t.db.select().from(matchDeclines)).toMatchObject([
      {
        personId: person.id,
        jobId: job.id,
        kind: "company_unfit",
        note: "The role was withdrawn",
        decidedBy: staffMember.id,
      },
    ]);
    const outcomes = await t.db.select().from(matchOutcomes);
    expect(outcomes).toHaveLength(outcomesBefore + 1);
    expect(outcomes.filter((row) => row.kind === "declined")).toMatchObject([
      { jobId: job.id, personToken: person.subjectToken },
    ]);
    // Mutual interest is never undone: no row is added, changed or removed.
    expect(await t.db.select().from(interests).orderBy(interests.id)).toEqual(interestsBefore);
    // Opening tells nobody; the end tells the person.
    // By id, not by position: the table is partitioned by month, so a read
    // without an order can return the new rows before the old ones.
    const sent = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => !deliveriesBefore.has(row.id),
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(
      new Set(sent.map((row) => `${row.kind}|${row.addressedTo}|${row.recipientToken}`)),
    ).toEqual(new Set([`candidacy_stage_changed|candidate|${person.subjectToken}`]));
    // The other person on this job and this person's other job are untouched.
    expect(await recordsOf(neighbour.id)).toEqual([]);
    expect((await recordsOf(person.id)).map((row) => row.jobId)).not.toContain(otherJob.id);
  });

  it.each(["on_hold", "filled", "closed", "unpublished", "required questions"] as const)(
    "the company ends mutual interest on a job that is %s",
    async (hindrance) => {
      const { person, job } = await seedMutual();
      if (hindrance === "unpublished") {
        await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, job.id));
      } else if (hindrance === "required questions") {
        await t.db.insert(jobEvaluationForms).values({
          jobId: job.id,
          organizationId,
          aspects: { doc: [{ type: "text", label: "Impression", required: true }], interview: [] },
        });
      } else {
        await t.db.insert(requisitions).values({ organizationId, jobId: job.id, state: hindrance });
      }
      await companyEnds(job.id, person.id);
      expect((await recordsOf(person.id)).map((row) => [row.jobId, row.state])).toEqual([
        [job.id, "declined"],
      ]);
    },
  );

  it("a record that already ran keeps the required questions of the document screening, and without them it is ended in place", async () => {
    const { person, job } = await seedMutual();
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    await t.db.insert(jobEvaluationForms).values({
      jobId: job.id,
      organizationId,
      aspects: { doc: [{ type: "text", label: "Impression", required: true }], interview: [] },
    });
    const before = await everyWrittenRow();
    const refused = await expectError(
      companyEnds(job.id, person.id),
      EvaluationRequestRefusedError,
      "required_unanswered",
    );
    expect(refused).toBeInstanceOf(EvaluationRequestRefusedError);
    expect(await everyWrittenRow()).toEqual(before);

    await t.db.delete(jobEvaluationForms);
    const ended = await companyEnds(job.id, person.id);
    expect(ended.opened).toBe(false);
    expect((await recordsOf(person.id)).map((row) => [row.id, row.state])).toEqual([
      [candidacy.id, "declined"],
    ]);
  });

  it("a repeated end and an end by the other side refuse and write nothing, so the instant of the end does not move", async () => {
    const { person, job } = await seedMutual();
    await companyEnds(job.id, person.id);
    const before = await everyWrittenRow();
    await expectError(companyEnds(job.id, person.id), InvalidCandidacyTransitionError);
    await expectError(personEnds(job.id, person.id), InvalidCandidacyTransitionError);
    expect(await everyWrittenRow()).toEqual(before);
  });

  it("after the person withdrew and showed interest again the job has no selection state, and the company's pass opens a record from that instant", async () => {
    const { person, job, mutualAt } = await seedMutual();
    await endSelection(
      t.db,
      { side: "candidate", personId: person.id },
      {
        seat: { kind: "job", jobId: job.id, personId: person.id },
        occurredAt: new Date(mutualAt.getTime() + 60 * MINUTE),
      },
    );
    const [withdrawn] = await recordsOf(person.id);
    const renewedAt = new Date(mutualAt.getTime() + 120 * MINUTE);
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: renewedAt,
    });
    const listed = () =>
      listMutualJobSelections(
        t.db,
        { personId: null },
        { organizationId, personId: person.id, jobIds: [job.id] },
      );
    expect(await listed()).toMatchObject([{ jobId: job.id, mutualSince: renewedAt, state: null }]);

    const passed = await companyEnds(job.id, person.id);
    expect(passed.opened).toBe(true);
    const records = await recordsOf(person.id);
    expect(records).toHaveLength(2);
    expect(records.find((row) => row.id === withdrawn?.id)).toEqual(withdrawn);
    expect(records.find((row) => row.id !== withdrawn?.id)).toMatchObject({
      state: "declined",
      appliedAt: renewedAt,
    });
    await expectError(companyEnds(job.id, person.id), InvalidCandidacyTransitionError);
  });

  it("a pair that is not mutual, another company's job, another person's selection, an unknown job and garbage are one refusal with zero writes", async () => {
    const { person, neighbour, job, otherJob } = await seedMutual();
    const oneSided = await seedJob({ title: "One Sided" });
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: oneSided.id,
    });
    // A company's undo from before the refusal existed: the pair is not mutual any more.
    await dissolveMutualForTest(t.db, { personId: person.id, jobId: otherJob.id });
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "Foreign" });
    await reachMutualForTest(t.db, { personId: person.id, jobId: foreignJob.id });
    const before = await everyWrittenRow();
    const unknown = "11111111-1111-4111-8111-111111111111";
    for (const attempt of [
      () => companyEnds(oneSided.id, person.id),
      () => companyEnds(otherJob.id, person.id),
      () => companyEnds(foreignJob.id, person.id),
      () => companyEnds(job.id, person.id, otherOrganizationId),
      () => companyEnds(unknown, person.id),
      () => companyEnds(job.id, unknown),
      () => companyEnds("garbage", person.id),
      () => companyEnds(job.id, "garbage"),
      () => personEnds(job.id, neighbour.id, person.id),
      () => personEnds(oneSided.id, person.id),
    ]) {
      await expectError(attempt(), CandidacyRefusedError, "job_not_available");
    }
    expect(await everyWrittenRow()).toEqual(before);
  });
});

describe("counterpart resolution", () => {
  it("names the job's OWN employer, and null for a job that is not there", async () => {
    const foreignJob = await seedJob({ organizationId: otherOrganizationId });
    expect(await jobCounterpartOrganizationId(t.db, foreignJob.id)).toBe(otherOrganizationId);
    expect(await jobCounterpartOrganizationId(t.db, (await seedJob()).id)).toBe(organizationId);
    // Absent and garbage ids answer `null` — the room renders nothing rather
    // than substituting a guess, which is what keeps a material grant from
    // reaching the wrong employer.
    expect(await jobCounterpartOrganizationId(t.db, crypto.randomUUID())).toBeNull();
    expect(await jobCounterpartOrganizationId(t.db, "not-a-uuid")).toBeNull();
  });
});

describe("candidacy reads", () => {
  it("listCandidaciesForPerson returns own rows only, state_changed_at desc, with job title + published flag", async () => {
    const person = await seedPerson();
    const stranger = await seedPerson({ name: "Someone Else" });
    const jobA = await seedJob({ title: "Role A" });
    const jobB = await seedJob({ title: "Role B" });

    const a = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: jobA.id,
      occurredAt: new Date("2026-07-01T00:00:00Z"),
    });
    await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: jobB.id,
      occurredAt: new Date("2026-07-02T00:00:00Z"),
    });
    await openCandidacyForTest(t.db, { personId: stranger.id, jobId: jobA.id });
    // A later transition moves A to the top of the list.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: a.candidacy.id,
      to: "screening_passed",
      occurredAt: new Date("2026-07-03T00:00:00Z"),
    });

    const entries = await listCandidaciesForPerson(t.db, staffRecordViewer(context()), person.id);
    expect(entries.map((entry) => entry.jobTitle)).toEqual(["Role A", "Role B"]);
    expect(entries[0]).toMatchObject({ state: "screening_passed", jobPublished: true });

    // The STAFF arm stays org-scoped: another employer's staff sees nothing.
    expect(
      await listCandidaciesForPerson(
        t.db,
        staffRecordViewer({ organizationId: otherOrganizationId }),
        person.id,
      ),
    ).toEqual([]);

    // The CANDIDATE arm is the person's own list across employers.
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "Role C" });
    await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: foreignJob.id,
      occurredAt: new Date("2026-07-04T00:00:00Z"),
    });
    const own = await listCandidaciesForPerson(t.db, CANDIDATE_VIEWER, person.id);
    expect(own.map((entry) => entry.jobTitle).sort()).toEqual(["Role A", "Role B", "Role C"]);
    // Each row names its employer, so per-organization views can group rows.
    expect(new Set(own.map((entry) => entry.organizationId))).toEqual(
      new Set([organizationId, otherOrganizationId]),
    );
    // …and the staff arm did not move.
    expect(
      (await listCandidaciesForPerson(t.db, staffRecordViewer(context()), person.id)).map(
        (entry) => entry.jobTitle,
      ),
    ).toEqual(["Role A", "Role B"]);
  });

  it("getCandidacyForPerson includes the ordered timeline; someone else's / nonexistent / garbage are one identical not-found, and another employer's is the person's own", async () => {
    const person = await seedPerson();
    const stranger = await seedPerson({ name: "Someone Else" });
    const job = await seedJob();
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      occurredAt: new Date("2026-07-02T00:00:00Z"),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      occurredAt: new Date("2026-07-03T00:00:00Z"),
    });

    const detail = await getCandidacyForPerson(t.db, {
      personId: person.id,
      candidacyId: candidacy.id,
    });
    expect(detail).not.toBeNull();
    expect(detail?.state).toBe("withdrawn");
    expect(detail?.transitions.map((row) => row.toState)).toEqual([
      "screening_passed",
      "withdrawn",
    ]);
    // The slots join is always present and returns [] when nothing is scheduled.
    expect(detail?.slots).toEqual([]);

    for (const miss of [
      getCandidacyForPerson(t.db, {
        personId: stranger.id,
        candidacyId: candidacy.id,
      }),
      getCandidacyForPerson(t.db, {
        personId: person.id,
        candidacyId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      }),
      getCandidacyForPerson(t.db, {
        personId: person.id,
        candidacyId: "garbage",
      }),
    ]) {
      expect(await miss).toBeNull();
    }

    // The person owns applications across employers. Each candidacy ID scopes its own
    // transitions and slots.
    const foreignJob = await seedJob({ organizationId: otherOrganizationId, title: "Foreign" });
    const foreign = await openCandidacyForTest(t.db, { personId: person.id, jobId: foreignJob.id });
    const foreignDetail = await getCandidacyForPerson(t.db, {
      personId: person.id,
      candidacyId: foreign.candidacy.id,
    });
    expect(foreignDetail).toMatchObject({ jobTitle: "Foreign" });
  });
});

describe("erasure (ADR-0064)", () => {
  it("deletePerson removes candidacies; the seat and every capture row persist", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    // The candidate's own expression of interest must persist.
    await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
    });

    await deletePerson(t.db, person.id);

    expect(await t.db.select().from(candidacies)).toHaveLength(0);
    expect(await t.db.select().from(requisitions)).toHaveLength(1);
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(1);
    expect(await t.db.select().from(interests)).toHaveLength(1);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(1);
  });
});

describe("candidacy_stage_changed fire point", () => {
  const stageRows = () =>
    t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "candidacy_stage_changed"));

  async function seedApplied(name = "Stage Person") {
    const person = await seedPerson({ name });
    const job = await seedJob({ title: `Role ${name}` });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    return { person, job, candidacy };
  }

  it("publishes one candidacy_stage_changed delivery per committed transition and deduplicates re-publish", async () => {
    const { person, candidacy } = await seedApplied();
    const step = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
    });
    expect(step.notificationsPublished).toBe(true);
    expect(step.notifications.map((r) => r.status)).toEqual(["published"]);

    const deliveries = await stageRows();
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).recipientToken).toBe(person.subjectToken);
    expect(first(deliveries).addressedTo).toBe("candidate");
    expect(first(deliveries).subjectKind).toBe("candidacy");
    expect(first(deliveries).subjectRef).toBe(candidacy.id);
    expect(first(deliveries).dedupeKey).toBe(step.transition.id);

    const again = await publishCandidacyTransitionNotifications(
      t.db,
      context(),
      step.transition.id,
    );
    expect(again.map((r) => r.status)).toEqual(["deduplicated"]);
    expect(await stageRows()).toHaveLength(1);

    // A SECOND transition is its own event (dedupe key = its transition id).
    const next = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    expect(next.notifications.map((r) => r.status)).toEqual(["published"]);
    expect(await stageRows()).toHaveLength(2);
  });

  it("a channel failure flags notificationsPublished:false with the transition standing, and the re-publish recovers", async () => {
    const { candidacy } = await seedApplied("Broken Channel");
    const broken = {
      name: "in_app" as const,
      async deliver() {
        throw new Error("channel down");
      },
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const step = await transitionCandidacy(
        t.db,
        staffRecordViewer(context()),
        { candidacyId: candidacy.id, to: "screening_passed" },
        [broken],
      );
      // Row-first: the transition committed, only the notify step failed.
      expect(step.candidacy.state).toBe("screening_passed");
      expect(step.notificationsPublished).toBe(false);
      expect(step.notifications).toEqual([]);
      expect(await stageRows()).toHaveLength(0);

      const reissued = await publishCandidacyTransitionNotifications(
        t.db,
        context(),
        step.transition.id,
      );
      expect(reissued.map((r) => r.status)).toEqual(["published"]);
      expect(await stageRows()).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("composing decline reasons (ADR-0137)", () => {
  async function seedApplied(personName = "Decline target") {
    const person = await seedPerson({ name: personName });
    const job = await seedJob({ title: `Role ${personName}` });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    return { person, job, candidacy };
  }

  it("records the decline transition and suppression atomically and resolves the actor to decided_by", async () => {
    const staff = await seedPerson({ name: "Decision maker" });
    const { person, job, candidacy } = await seedApplied();
    const result = await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "declined",
      actorToken: staff.subjectToken,
      decline: { kind: "company_unfit", note: "Culture fit concern" },
    });
    expect(result.candidacy.state).toBe("declined");
    const rows = await t.db.select().from(matchDeclines);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId,
      personId: person.id,
      jobId: job.id,
      kind: "company_unfit",
      note: "Culture fit concern",
      decidedBy: staff.id,
      releasedAt: null,
      lapsedAt: null,
    });
  });

  it("rolls back the transition and suppression together when a required reason is missing", async () => {
    const { candidacy } = await seedApplied("Rollback on missing input");
    const before = await tableCounts();
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "declined",
        decline: { kind: "company_unfit" },
      }),
      MatchDeclineRefusedError,
    );
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacy.id))).state,
    ).toBe("applied");
    expect(await tableCounts()).toEqual(before);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });

  it("preserves immediate release without a suppression row when declined carries no decline input (ADR-0136)", async () => {
    const { candidacy } = await seedApplied("Decline without reason");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "declined",
    });
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });

  it("throws DeclineInputError without writes for decline input on any other transition", async () => {
    const { candidacy } = await seedApplied("Invalid selection");
    const before = await tableCounts();
    await expectError(
      transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId: candidacy.id,
        to: "screening_passed",
        decline: { kind: "requirements_unmet" },
      }),
      DeclineInputError,
    );
    expect(await tableCounts()).toEqual(before);
    expect(await t.db.select().from(matchDeclines)).toHaveLength(0);
  });
});

describe("enqueue fit reassessment events", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function pendingRejudgeRows() {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    return result.rows;
  }

  it("opening a position leaves zero job rejudge rows in the core and delegates enqueueing to the entry point after the consent lock", async () => {
    const person = await seedPerson();
    const job = await seedJob();

    const opened = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    expect(opened.opened).toBe(true);

    expect(await pendingRejudgeRows()).toHaveLength(0);
  });

  it("reusing an open position skips rejudge", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const again = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    expect(again.opened).toBe(false);

    expect(await pendingRejudgeRows()).toHaveLength(0);
  });
});

describe("the mutual-interest grant and the organization read choke (ADR-0200)", () => {
  it("the organization read choke opens on the pair's mutual grant, stays anonymous for another organization, and a later withdrawal wins the fold", async () => {
    const person = await seedPerson({
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Test Person" },
        skills: [{ name: "TypeScript" }],
        // Work experience satisfies the readiness check.
        work: [{ name: "Acme", position: "Engineer" }],
      } as CandidateProfile,
    });
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();

    // Before the pair is mutual: the fold has no grant — the anonymous arm, no basics seat.
    const before = await getCandidateProfileForOrganization(t.db, context(), person.id);
    expect(before?.level).toBe("anonymous");
    expect(before !== null && "basics" in before.resume).toBe(false);
    if (before?.level === "anonymous") {
      expect(before.handle).toBe(anonymousHandleOf(person.id));
    }

    // The candidate's own interest forms the pair. The employer's proposal
    // completes it — the mutual reach is the identity grant's trigger.
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    const grants = await t.db.select().from(consentRecords);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      personToken: person.subjectToken,
      granteeOrganizationId: organizationId,
      kind: "granted",
      level: "full",
      grantTrigger: "mutual_interest",
    });

    // The mutual grant opens THIS organization only.
    const opened = await getCandidateProfileForOrganization(t.db, context(), person.id);
    expect(opened?.level).toBe("full");
    if (opened?.level === "full") {
      expect(opened.resume.basics.name).toBe("Test Person");
    }
    const other = await getCandidateProfileForOrganization(
      t.db,
      { organizationId: otherOrganizationId },
      person.id,
    );
    expect(other?.level).toBe("anonymous");

    // Withdrawal is the newest event and wins the fold — the read returns to
    // the anonymous projection with no per-surface exception.
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    const after = await getCandidateProfileForOrganization(t.db, context(), person.id);
    expect(after?.level).toBe("anonymous");
    expect(after !== null && "basics" in after.resume).toBe(false);
  });
});

describe("resolveCandidateIdentities — the batch fold (ADR-0200)", () => {
  it("resolves many tokens in one read: full/anonymous/no-grant arms, per-viewer isolation, dedupe, and the fail-closed default", async () => {
    const fully = await seedPerson({ name: "Open Alpha" });
    const partly = await seedPerson({ name: "Anonymous Beta" });
    const silent = await seedPerson({ name: "Silent Gamma" });
    await grantConsent(t.db, {
      personId: fully.id,
      actorPersonId: fully.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    await grantConsent(t.db, {
      personId: partly.id,
      actorPersonId: partly.id,
      granteeOrganizationId: organizationId,
      level: "anonymous",
    });

    const decisions = await resolveCandidateIdentities(t.db, context(), [
      fully.subjectToken,
      partly.subjectToken,
      silent.subjectToken,
      // Duplicates collapse: one entry per token.
      fully.subjectToken,
    ]);
    expect(decisions.size).toBe(3);
    expect(decisions.get(fully.subjectToken)).toMatchObject({ level: "full" });
    expect(decisions.get(partly.subjectToken)).toEqual({ level: "anonymous" });
    expect(decisions.get(silent.subjectToken)).toEqual({ level: "anonymous" });

    // The grant names ONE grantee: another organization reads anonymous.
    const other = await resolveCandidateIdentities(t.db, { organizationId: otherOrganizationId }, [
      fully.subjectToken,
    ]);
    expect(other.get(fully.subjectToken)).toEqual({ level: "anonymous" });

    // A token with no persons/consent rows still lands in the map (fail closed).
    const ghost = crypto.randomUUID();
    const withGhost = await resolveCandidateIdentities(t.db, context(), [ghost]);
    expect(withGhost.get(ghost)).toEqual({ level: "anonymous" });
  });
});

describe("the floor under acceptance — offer reach files the name ask, accepted needs the name", () => {
  type IdentityPolicy = "private" | "on_match" | "on_scheduling" | "on_interview_passed";

  async function seedPair(policy: IdentityPolicy) {
    const person = await seedPerson({ name: `Name ${policy}` });
    await setDisclosurePolicy(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      subject: "identity",
      policy,
    });
    const job = await seedJob({ title: `Role ${policy}` });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    // The match reach: the pair's mutual fires the identity policy.
    await reachMutualForTest(t.db, { personId: person.id, jobId: job.id });
    return { person, job, candidacy };
  }

  async function move(candidacyId: string, to: CandidacyState) {
    return await transitionCandidacy(t.db, staffRecordViewer(context()), { candidacyId, to });
  }

  async function offerRequests() {
    return (await t.db.select().from(materialRequests)).filter((row) => row.origin === "offer");
  }

  async function receivedNotifications() {
    return (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "material_request_received" && row.channel === "in_app",
    );
  }

  it("reaching offered with the name closed files ONE origin=offer identity ask; accepted refuses identity_closed writing nothing; the person's answer opens the way", async () => {
    const { person, job, candidacy } = await seedPair("private");
    await move(candidacy.id, "screening_passed");
    await move(candidacy.id, "interviewing");
    expect(await offerRequests()).toHaveLength(0);

    await move(candidacy.id, "offered");
    const filed = await offerRequests();
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({
      organizationId,
      jobId: job.id,
      personId: person.id,
      origin: "offer",
      kind: "identity",
      detail: null,
      stage: null,
      note: null,
      requestedByPersonId: null,
      status: "open",
    });
    expect(await receivedNotifications()).toHaveLength(1);

    const transitionsBefore = (await t.db.select().from(candidacyTransitions)).length;
    const consentBefore = (await t.db.select().from(consentRecords)).length;
    await expectError(move(candidacy.id, "accepted"), CandidacyRefusedError, "identity_closed");
    expect(first(await t.db.select().from(candidacies)).state).toBe("offered");
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(transitionsBefore);
    expect(await t.db.select().from(consentRecords)).toHaveLength(consentBefore);
    expect(await offerRequests()).toHaveLength(1);

    await fulfillIdentityRequestByGrant(t.db, {
      requestId: first(filed).id,
      actorPersonId: person.id,
    });
    const accepted = await move(candidacy.id, "accepted");
    expect(accepted.candidacy.state).toBe("accepted");

    // converted re-reads no floor — accepted already passed it (even after
    // the person later withdraws the name again).
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    const converted = await move(candidacy.id, "converted");
    expect(converted.candidacy.state).toBe("converted");
  });

  it("a forward jump applied → offered files the ask too, and the offer ask is filed once per pair × job", async () => {
    const { person, job, candidacy } = await seedPair("private");
    await move(candidacy.id, "offered");
    const [filed] = await offerRequests();
    expect(filed).toMatchObject({ origin: "offer", status: "open" });

    // Declined, withdrawn, applied again, offered again: the offer is one
    // event per pair × job — no second ask (a re-ask is a staff member's
    // adhoc round), and accepted still refuses.
    await declineMaterialRequest(t.db, {
      requestId: first(await offerRequests()).id,
      actorPersonId: person.id,
    });
    await move(candidacy.id, "withdrawn");
    const { candidacy: again } = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: job.id,
    });
    await move(again.id, "offered");
    expect(await offerRequests()).toHaveLength(1);
    expect(await receivedNotifications()).toHaveLength(1);
    await expectError(move(again.id, "accepted"), CandidacyRefusedError, "identity_closed");
  });

  it.each<IdentityPolicy>(["on_match", "on_interview_passed"])(
    "a policy the reach satisfies opens the name first (%s): no offer ask, accepted passes",
    async (policy) => {
      const { person, candidacy } = await seedPair(policy);
      await move(candidacy.id, "offered");
      expect(await offerRequests()).toHaveLength(0);
      const grants = (await t.db.select().from(consentRecords)).filter(
        (row) => row.personToken === person.subjectToken && row.kind === "granted",
      );
      expect(grants).toHaveLength(1);
      expect(grants[0]?.grantTrigger).toBe(
        policy === "on_match" ? "mutual_interest" : "interview_passed",
      );
      const accepted = await move(candidacy.id, "accepted");
      expect(accepted.candidacy.state).toBe("accepted");
    },
  );

  it("the interviewing → accepted jump of an on_interview_passed person passes: the seam opens the name in the same transaction", async () => {
    const { person, candidacy } = await seedPair("on_interview_passed");
    await move(candidacy.id, "interviewing");
    expect(await t.db.select().from(consentRecords)).toHaveLength(0);
    const accepted = await move(candidacy.id, "accepted");
    expect(accepted.candidacy.state).toBe("accepted");
    const grants = (await t.db.select().from(consentRecords)).filter(
      (row) => row.personToken === person.subjectToken,
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      kind: "granted",
      level: "full",
      grantTrigger: "interview_passed",
    });
    expect(await offerRequests()).toHaveLength(0);
  });

  it("the person's own standing withdrawal keeps the floor: offered files the ask, accepted refuses", async () => {
    const { person, candidacy } = await seedPair("on_match");
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    await move(candidacy.id, "offered");
    expect(await offerRequests()).toHaveLength(1);
    await expectError(move(candidacy.id, "accepted"), CandidacyRefusedError, "identity_closed");
  });
});

describe("listActiveCandidacyPairsForOrganization limits fit scans to seats with a job", () => {
  /**
   * The agreement seat (ADR-0229): a `requisitions` row naming the agreed
   * terms and no job, with an `applied` candidacy on it — the shape
   * `ensureCandidacyCore` opens on the seat, planted directly so the test
   * controls `state_changed_at`.
   */
  async function seedAgreementSeatCandidacy(personId: string, stateChangedAt: Date): Promise<void> {
    const agreementId = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId,
          origin: "proposal",
          recordedAt: stateChangedAt,
          answer: "proceed",
          answeredAt: stateChangedAt,
        })
        .returning(),
    ).id;
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, agreementId, state: "open" })
        .returning(),
    );
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId: seat.id,
      personId,
      state: "applied",
      appliedAt: stateChangedAt,
      stateChangedAt,
    });
  }

  it("AC1: the agreement seat's applied candidate is not a pair — every returned jobId is a string", async () => {
    const jobSeatPerson = await seedPerson({ name: "Job seat" });
    const agreementPerson = await seedPerson({ name: "Agreement seat" });
    const job = await seedJob();
    await openCandidacyForTest(t.db, {
      personId: jobSeatPerson.id,
      jobId: job.id,
      occurredAt: new Date("2026-07-02T00:00:00Z"),
    });
    await seedAgreementSeatCandidacy(agreementPerson.id, new Date("2026-07-02T00:00:00Z"));

    const pairs = await listActiveCandidacyPairsForOrganization(t.db, context(), { limit: 10 });
    expect(pairs.map((pair) => ({ personId: pair.personId, jobId: pair.jobId }))).toEqual([
      { personId: jobSeatPerson.id, jobId: job.id },
    ]);
    expect(pairs.every((pair) => typeof pair.jobId === "string")).toBe(true);
  });

  it("AC2: an older agreement seat does not take the window — limit 1 still returns the job seat's pair", async () => {
    const jobSeatPerson = await seedPerson({ name: "Job seat" });
    const agreementPerson = await seedPerson({ name: "Agreement seat" });
    const job = await seedJob();
    await openCandidacyForTest(t.db, {
      personId: jobSeatPerson.id,
      jobId: job.id,
      occurredAt: new Date("2026-07-05T00:00:00Z"),
    });
    await seedAgreementSeatCandidacy(agreementPerson.id, new Date("2026-07-01T00:00:00Z"));

    const pairs = await listActiveCandidacyPairsForOrganization(t.db, context(), { limit: 1 });
    expect(pairs.map((pair) => ({ personId: pair.personId, jobId: pair.jobId }))).toEqual([
      { personId: jobSeatPerson.id, jobId: job.id },
    ]);
  });
});
