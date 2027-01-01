import { randomUUID } from "node:crypto";
import { staffRecordViewer } from "./person-record-visibility";
import type { CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { endSelection, transitionCandidacy } from "./candidacies";
import { getCandidateReport } from "./candidate-report";
import { recordInterest } from "./interests";
import { cancelInterviewSlot, proposeInterviewSlot } from "./interview-slots";
import {
  agentActivityEvents,
  availabilitySignals,
  interviewSlots,
  jobs,
  organizations,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  futureSlotStart,
} from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the `agent_activity_events` writer choke point and the `getCandidateReport` read
 * model — cohort entry-side window, the shared window cut of status, events and the highlight, status derivation, and
 * capture discipline. Real database per ADR-0056; fixtures go through the EXISTING choke points wherever the
 * write time is not part of the fixture — where an arrival/decision INSTANT must be pinned, the row
 * inserts/updates directly with the same values the choke point writes. Capture forbids UPDATE, so the pin must
 * ride the insert).
 */

/** The fixed "today": 2026-07-14 12:00 UTC (a Tuesday). */
const NOW = new Date("2026-07-14T12:00:00Z");
/** m1 (UTC): first Monday on/after 2026-06-14 → 2026-06-15T00:00Z. */
const M1_START = new Date("2026-06-15T00:00:00Z");

const at = (iso: string) => new Date(iso);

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
  candidate = await seedPerson("Taro Report");
  employer = await seedPerson("Hana Recruiter");
});

async function seedPerson(
  name: string,
  overrides: { mobility?: string; sideJobDesire?: string } = {},
): Promise<Person> {
  const resume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    // openToWork derives from mobility; default to a deriving level.
    mobility: overrides.mobility ?? "actively_looking",
    ...(overrides.sideJobDesire === undefined ? {} : { sideJobDesire: overrides.sideJobDesire }),
  };
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: resume as unknown as CandidateProfile,
      })
      .returning(),
  );
}

async function seedJob(title = "Founding Engineer"): Promise<string> {
  return first(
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
}

/** An agent-activity event through THE choke point, time pinned via input. */
async function seedActivity(input: {
  kind: "considered" | "frame_matched";
  jobId: string;
  occurredAt: Date;
}): Promise<void> {
  await recordAgentActivityEventsIfNew(t.db, context(), [
    {
      personId: candidate.id,
      kind: input.kind,
      jobId: input.jobId,
      occurredAt: input.occurredAt,
      provenance: "inferred",
    },
  ]);
}

/** The candidate's own interested verb, then the record (the applied stage's two rows). */
async function seedApply(jobId: string, occurredAt: Date): Promise<string> {
  await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId,
    occurredAt,
  });
  const { candidacy } = await openCandidacyForTest(t.db, {
    personId: candidate.id,
    jobId,
    occurredAt,
  });
  return candidacy.id;
}

/** Keep the reply and last edit a day apart from the company's confirmation. */
async function seedConfirmedSlot(candidacyId: string, confirmedAt: Date, daysAhead = 7) {
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId,
    startsAt: futureSlotStart(daysAhead),
  });
  await t.db
    .update(interviewSlots)
    .set({
      status: "confirmed",
      candidateResponse: "accepted",
      respondedAt: new Date(confirmedAt.getTime() - 86_400_000),
      confirmedAt,
      updatedAt: new Date(confirmedAt.getTime() + 86_400_000),
    })
    .where(eq(interviewSlots.id, slot.id));
  return slot.id;
}

/** A slot the person answered without confirming it — a decision, never a stage event. */
async function seedDeclinedSlotResponse(candidacyId: string, respondedAt: Date): Promise<void> {
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId,
    startsAt: futureSlotStart(7),
  });
  await t.db
    .update(interviewSlots)
    .set({ candidateResponse: "declined", respondedAt })
    .where(eq(interviewSlots.id, slot.id));
}

/** A mobility capture signal, instant pinned at INSERT (capture forbids UPDATE). */
async function seedMobilitySignal(kind: string, occurredAt: Date): Promise<void> {
  await t.db.insert(availabilitySignals).values({
    provenance: "provided",
    occurredAt,
    personToken: candidate.subjectToken,
    kind,
  });
}

/** The mutation must fail with the forbid_mutation message (rides `cause`). */
async function expectAppendOnly(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(error, "mutation should have failed").toBeDefined();
  expect(`${error?.message} ${error?.cause?.message ?? ""}`).toMatch(/append-only/);
}

async function report(window: "m1" | "m3" | "m6" = "m1", personId = candidate.id) {
  return await getCandidateReport(t.db, {
    personId,
    window,
    timeZone: "UTC",
    now: NOW,
  });
}

describe("recordAgentActivityEventsIfNew as the report's single-fact source", () => {
  it("rejects UPDATE and DELETE to preserve append-only capture", async () => {
    const jobId = await seedJob();
    await recordAgentActivityEventsIfNew(t.db, context(), [
      { personId: candidate.id, kind: "frame_matched", jobId, provenance: "inferred" },
    ]);
    // Drizzle wraps the PG error, so the trigger message is carried by `cause`.
    await expectAppendOnly(
      t.db.execute(sql.raw("UPDATE agent_activity_events SET kind = 'considered'")),
    );
    await expectAppendOnly(t.db.execute(sql.raw("DELETE FROM agent_activity_events")));
    const rows = await t.db.select().from(agentActivityEvents);
    expect(rows.map((row) => row.kind)).toEqual(["frame_matched"]);
  });
});

describe("getCandidateReport", () => {
  it("answers null for a missing or garbage person — one answer", async () => {
    expect(await report("m1", randomUUID())).toBeNull();
    expect(await report("m1", "garbage")).toBeNull();
  });

  it("cuts status, events and the highlight on the same window: out-of-window history is quiet, a wider window shows it", async () => {
    const oldJob = await seedJob("Old");
    await seedActivity({
      kind: "considered",
      jobId: oldJob,
      occurredAt: at("2024-05-01T09:00:00Z"),
    });
    const candidacyId = await seedApply(oldJob, at("2024-05-10T09:00:00Z"));
    await seedConfirmedSlot(candidacyId, at("2024-05-20T09:00:00Z"));
    // Two months old: outside m1, inside m3 and m6.
    const jobId = await seedJob("Recent");
    await seedActivity({ kind: "considered", jobId, occurredAt: at("2026-05-10T09:00:00Z") });

    const m1 = await report("m1");
    expect(m1?.windowStart).toEqual(M1_START);
    expect(m1?.status).toBe("quiet");
    expect(m1?.events.items).toHaveLength(0);
    // The quiet invariant: a quiet read carries zero in-window events.
    expect(m1?.events.totalCount).toBe(0);
    expect(m1?.highlight).toBeNull();

    for (const window of ["m3", "m6"] as const) {
      const wide = await report(window);
      expect(wide?.status).toBe("normal");
      expect(wide?.highlight?.jobId).toBe(jobId);
      expect(wide?.highlight?.entries.map((entry) => entry.stage)).toEqual(["considered"]);
      // The 2024 history stays outside every window.
      expect(wide?.events.totalCount).toBe(0);
    }
  });

  it("uses entry-side windows for the highlight while events and status count later in-window stages", async () => {
    const jobB = await seedJob("B");
    // Pair B entered BEFORE the window (considered 06-01 < 06-15) and reaches
    // applied INSIDE it (07-01): the event and the status count it, the cohort
    // — and so the highlight — refuses the pair.
    await seedActivity({ kind: "considered", jobId: jobB, occurredAt: at("2026-06-01T09:00:00Z") });
    await seedApply(jobB, at("2026-07-01T09:00:00Z"));

    const entered = await report("m1");
    expect(entered?.status).toBe("normal");
    expect(entered?.events.items.map((item) => item.jobId)).toEqual([jobB]);
    expect(entered?.highlight).toBeNull();

    // Pair A enters the m1 window (considered 06-20) and reaches applied by
    // today (07-10): it is the one the highlight can choose.
    const jobA = await seedJob("A");
    await seedActivity({ kind: "considered", jobId: jobA, occurredAt: at("2026-06-20T09:00:00Z") });
    await seedApply(jobA, at("2026-07-10T09:00:00Z"));
    const result = await report("m1");
    expect(result?.highlight?.jobId).toBe(jobA);
    expect(result?.events.totalCount).toBe(2);
  });

  it("folds mutual per pair, lists dated events newest first, and picks the furthest pair as the highlight", async () => {
    const jobId = await seedJob();
    await seedActivity({ kind: "considered", jobId, occurredAt: at("2026-06-20T09:00:00Z") });
    await seedActivity({
      kind: "frame_matched",
      jobId,
      occurredAt: at("2026-06-22T09:00:00Z"),
    });
    // The employer's offer comes first; `seedApply` writes the person's own
    // `interested` with the apply (07-01), so the fold establishes mutual at
    // the LATER of the two strong verbs = 07-01.
    await seedEngineExposure(t.db, context(), { personToken: candidate.subjectToken, jobId });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: candidate.subjectToken,
      jobId,
      occurredAt: at("2026-06-25T09:00:00Z"),
    });
    const candidacyId = await seedApply(jobId, at("2026-07-01T09:00:00Z"));
    const confirmedAt = at("2026-07-05T09:00:00Z");
    await seedConfirmedSlot(candidacyId, confirmedAt);

    const result = await report("m1");
    expect(result).not.toBeNull();
    expect(result?.status).toBe("normal");

    // Events: newest first — interview (07-05), then mutual (07-01) + the
    // applied transition (07-01).
    const kinds = result?.events.items.map((item) => item.kind);
    expect(result?.events.items[0]).toEqual({
      kind: "interview_confirmed",
      occurredAt: confirmedAt,
      jobId,
      candidacyId,
      toState: null,
    });
    expect(kinds).toContain("candidacy_transition");
    expect(kinds).toContain("mutual");
    expect(result?.events.items).toHaveLength(3);
    expect(result?.events.totalCount).toBe(3);
    const transition = result?.events.items.find((item) => item.kind === "candidacy_transition");
    expect(transition?.toState).toBe("applied");
    expect(transition?.candidacyId).toBe(candidacyId);

    // Highlight: the pair reached interview_confirmed; entries ascend and carry the application-detail target.
    expect(result?.highlight?.jobId).toBe(jobId);
    expect(result?.highlight?.stage).toBe("interview_confirmed");
    expect(result?.highlight?.candidacyId).toBe(candidacyId);
    expect(result?.highlight?.entries.at(-1)).toEqual({
      stage: "interview_confirmed",
      occurredAt: confirmedAt,
    });
    const entryTimes = result?.highlight?.entries.map((entry) => entry.occurredAt.getTime()) ?? [];
    expect([...entryTimes].sort((a, b) => a - b)).toEqual(entryTimes);
    expect(result?.highlight?.entries.map((entry) => entry.stage)).toContain("considered");
  });

  it("counts confirmation at the start of the window, even if the candidate answered earlier", async () => {
    const jobId = await seedJob();
    const candidacyId = await seedApply(jobId, at("2026-06-01T09:00:00Z"));
    const slotId = await seedConfirmedSlot(candidacyId, M1_START);

    const result = await report();
    expect(result?.status).toBe("normal");
    expect(result?.highlight).toBeNull();
    expect(result?.events).toEqual({
      items: [
        { kind: "interview_confirmed", occurredAt: M1_START, jobId, candidacyId, toState: null },
      ],
      totalCount: 1,
    });

    // Only the edit remains in the window.
    await t.db
      .update(interviewSlots)
      .set({ confirmedAt: new Date(M1_START.getTime() - 1) })
      .where(eq(interviewSlots.id, slotId));
    const earlier = await report();
    expect(earlier?.status).toBe("quiet");
    expect(earlier?.events).toEqual({ items: [], totalCount: 0 });
  });

  it("keeps both confirmations after rescheduling and highlights the first one only", async () => {
    const jobId = await seedJob();
    const candidacyId = await seedApply(jobId, at("2026-07-01T09:00:00Z"));
    const original = at("2026-07-05T09:00:00Z");
    const slotId = await seedConfirmedSlot(candidacyId, original);
    await cancelInterviewSlot(t.db, context(), { slotId });
    await seedConfirmedSlot(candidacyId, NOW, 8);

    const result = await report();
    expect(
      result?.events.items
        .filter((item) => item.kind === "interview_confirmed")
        .map((item) => item.occurredAt),
    ).toEqual([NOW, original]);
    expect(
      result?.highlight?.entries.filter((entry) => entry.stage === "interview_confirmed"),
    ).toEqual([{ stage: "interview_confirmed", occurredAt: original }]);
    expect((await report("m1", employer.id))?.events.totalCount).toBe(0);
  });

  it("a person with only decisions in the window is quiet", async () => {
    const jobA = await seedJob("A");
    const jobC = await seedJob("C");
    // A strong interest verb nobody answered (07-01)…
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: jobA,
      occurredAt: at("2026-07-01T09:00:00Z"),
    });
    // …and a slot answered without confirming it (07-03) on an apply that predates the window.
    const candidacyId = await seedApply(jobC, at("2026-06-01T09:00:00Z"));
    await seedDeclinedSlotResponse(candidacyId, at("2026-07-03T09:00:00Z"));
    // Even a confirmed status without a timestamp cannot establish when it happened.
    const slotId = await seedConfirmedSlot(candidacyId, at("2026-07-05T09:00:00Z"));
    await t.db
      .update(interviewSlots)
      .set({ confirmedAt: null })
      .where(eq(interviewSlots.id, slotId));

    const result = await report("m1");
    expect(result?.status).toBe("quiet");
    expect(result?.events.totalCount).toBe(0);
  });

  it("derives paused, quiet, and normal presentation states", async () => {
    const jobId = await seedJob();

    // paused: derived openToWork false (mobility below open_to_move) — even
    // with an in-window transition, which would otherwise make it normal.
    const pausedPerson = await seedPerson("Jiro Paused", { mobility: "not_looking" });
    const { candidacy: pausedCandidacy } = await openCandidacyForTest(t.db, {
      personId: pausedPerson.id,
      jobId,
      occurredAt: at("2026-05-20T09:00:00Z"),
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: pausedCandidacy.id,
      to: "declined",
      occurredAt: at("2026-07-01T09:00:00Z"),
    });
    const paused = await report("m1", pausedPerson.id);
    expect(paused?.status).toBe("paused");
    expect(paused?.events.totalCount).toBe(1);

    // quiet: openToWork true, zero in-window flow and zero in-window events.
    expect((await report("m1"))?.status).toBe("quiet");

    // Switching job search off and back on within the window adds no separate state.
    // with no movement the report stays quiet…
    await seedMobilitySignal("not_looking", at("2026-07-02T09:00:00Z"));
    await seedMobilitySignal("open_to_move", at("2026-07-03T09:00:00Z"));
    expect((await report("m1"))?.status).toBe("quiet");

    // …and in-window activity makes it normal.
    await seedActivity({ kind: "considered", jobId, occurredAt: at("2026-07-05T09:00:00Z") });
    expect((await report("m1"))?.status).toBe("normal");
  });

  it("an application before the window with a decline inside it shows normal activity including the decline", async () => {
    const jobId = await seedJob();
    // Applied BEFORE m1 (05-20 < 06-15): no in-window stage flow.
    const candidacyId = await seedApply(jobId, at("2026-05-20T09:00:00Z"));
    // Declined INSIDE m1 (06-28): a transition, never a stage event.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId,
      to: "declined",
      occurredAt: at("2026-06-28T09:00:00Z"),
    });

    const result = await report("m1");
    expect(result?.status).toBe("normal");
    expect(result?.events.totalCount).toBe(1);
    expect(result?.events.items[0]).toMatchObject({
      kind: "candidacy_transition",
      jobId,
      candidacyId,
      toState: "declined",
    });
    // No pair entered the window, so nothing to highlight; the breakdown is a
    // quiet-only reading.
    expect(result?.highlight).toBeNull();
    expect(result?.quietBreakdown).toBeNull();
  });

  it("a selection that ended before an interview was proposed shows mutual interest and the end, and no move into selection", async () => {
    const jobId = await seedJob();
    await reachMutualForTest(t.db, {
      personId: candidate.id,
      jobId,
      occurredAt: at("2026-06-20T09:00:00Z"),
    });
    await endSelection(
      t.db,
      { side: "staff", ...context() },
      {
        seat: { kind: "job", jobId, personId: candidate.id },
        occurredAt: at("2026-06-28T09:00:00Z"),
      },
    );
    const result = await report("m1");
    expect(result?.events.items.map((item) => [item.kind, item.toState ?? null])).toEqual([
      ["candidacy_transition", "declined"],
      ["mutual", null],
    ]);
    expect(result?.highlight?.entries.map((entry) => entry.stage)).toEqual(["mutual"]);
  });

  it.each([["withdrawn"], ["screening_passed"]] as const)(
    "a single %s transition inside the window appears in events and makes the report normal",
    async (toState) => {
      const jobId = await seedJob();
      const candidacyId = await seedApply(jobId, at("2026-05-20T09:00:00Z"));
      await transitionCandidacy(t.db, staffRecordViewer(context()), {
        candidacyId,
        to: toState,
        occurredAt: at("2026-06-28T09:00:00Z"),
      });

      const result = await report("m1");
      expect(result?.status).toBe("normal");
      expect(result?.events.items.map((item) => item.toState)).toEqual([toState]);
      expect(result?.highlight).toBeNull();
    },
  );

  it("side-job-only intent avoids paused status (ADR-0165)", async () => {
    const sideJobOnly = await seedPerson("Hana Sidework", {
      mobility: "not_looking",
      sideJobDesire: "open",
    });
    expect((await report("m1", sideJobOnly.id))?.status).toBe("quiet");
    const bothOff = await seedPerson("Saburo Inactive", {
      mobility: "not_looking",
      sideJobDesire: "not_open",
    });
    expect((await report("m1", bothOff.id))?.status).toBe("paused");
  });

  it.each([["open_to_move"], ["ready_to_move"], ["open_to_side_job"]])(
    "retains earlier events after disabling intent and reopening with %s in the window",
    async (reopenKind) => {
      const jobA = await seedJob("A");
      const jobB = await seedJob("B");
      // An apply on 06-18…
      await seedApply(jobA, at("2026-06-18T09:00:00Z"));
      // …then job search closes on 06-20 and reopens on 07-03, both within m1…
      await seedMobilitySignal("not_looking", at("2026-06-20T09:00:00Z"));
      await seedMobilitySignal(reopenKind, at("2026-07-03T09:00:00Z"));
      // …then another apply on 07-05.
      await seedApply(jobB, at("2026-07-05T09:00:00Z"));

      const result = await report("m1");
      expect(result?.status).toBe("normal");
      expect(result?.events.totalCount).toBe(2);
      expect(result?.events.items.map((item) => item.jobId).sort()).toEqual([jobA, jobB].sort());
      // The one case from the period may be the earlier pair: its entries are intact.
      const highlight = result?.highlight;
      expect([jobA, jobB]).toContain(highlight?.jobId);
      expect(highlight?.entries.length).toBeGreaterThan(0);
    },
  );
});

describe("getCandidateReport highlight choice and quiet breakdown", () => {
  it("highlights the pair that advanced furthest, even when a declined pair moved later", async () => {
    const jobFar = await seedJob("Far");
    const jobDeclined = await seedJob("Declined");
    // jobFar advances furthest (interview confirmed)…
    const farCandidacy = await seedApply(jobFar, at("2026-06-20T09:00:00Z"));
    await seedConfirmedSlot(farCandidacy, at("2026-06-25T09:00:00Z"));
    // …jobDeclined only applies, then gets declined — a later move, but a shallower stage.
    const declinedCandidacy = await seedApply(jobDeclined, at("2026-06-21T09:00:00Z"));
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: declinedCandidacy,
      to: "declined",
      occurredAt: at("2026-06-28T09:00:00Z"),
    });

    const result = await report("m1");
    expect(result?.highlight?.jobId).toBe(jobFar);
    expect(result?.highlight?.candidacyId).toBe(farCandidacy);
  });

  it("breaks a same-stage tie by the newer last move", async () => {
    const jobOlder = await seedJob("Older");
    const jobNewer = await seedJob("Newer");
    await seedApply(jobOlder, at("2026-06-20T09:00:00Z"));
    const newerCandidacy = await seedApply(jobNewer, at("2026-06-22T09:00:00Z"));

    const result = await report("m1");
    expect(result?.highlight?.jobId).toBe(jobNewer);
    expect(result?.highlight?.candidacyId).toBe(newerCandidacy);
  });

  it("derives the quiet breakdown from active candidacies — every ongoing pair waits on the counterpart", async () => {
    const jobA = await seedJob("A");
    const jobB = await seedJob("B");
    const jobDone = await seedJob("Done");
    // All movement PRE-window (applies in May) → m1 is quiet, candidacies stay active.
    await seedApply(jobA, at("2026-05-01T09:00:00Z"));
    await seedApply(jobB, at("2026-05-02T09:00:00Z"));
    const doneCandidacy = await seedApply(jobDone, at("2026-05-03T09:00:00Z"));
    // A terminal pair is not in progress.
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: doneCandidacy,
      to: "declined",
      occurredAt: at("2026-05-10T09:00:00Z"),
    });

    const result = await report("m1");
    expect(result?.status).toBe("quiet");
    // The pre-window decline is outside m1, so the read stays quiet with no events.
    expect(result?.events.totalCount).toBe(0);
    expect(result?.quietBreakdown).toEqual({ active: 2 });
  });

  it("quietBreakdown is null for normal and paused reports", async () => {
    const jobId = await seedJob();
    await seedApply(jobId, at("2026-07-01T09:00:00Z"));
    const normal = await report("m1");
    expect(normal?.status).toBe("normal");
    expect(normal?.quietBreakdown).toBeNull();

    const pausedPerson = await seedPerson("Saburo Paused", { mobility: "not_looking" });
    const paused = await report("m1", pausedPerson.id);
    expect(paused?.status).toBe("paused");
    expect(paused?.quietBreakdown).toBeNull();
  });

  it("quiet with zero ongoing pairs reports an all-zero breakdown (the UI keeps the plain quiet note)", async () => {
    const result = await report("m1");
    expect(result?.status).toBe("quiet");
    expect(result?.quietBreakdown).toEqual({ active: 0 });
  });
});
