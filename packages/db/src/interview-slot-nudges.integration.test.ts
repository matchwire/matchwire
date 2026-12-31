import {
  type CandidateProfile,
  type NotificationChannel,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { staffRecordViewer } from "./person-record-visibility";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { listEmployerDecidedRecordsPage, listEmployerDecisionsForJob } from "./decision-queue";
import { publishInterviewSlotNudges } from "./interview-slot-nudges";
import {
  confirmInterviewSlot,
  countCandidaciesAwaitingSlotResponse,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
  respondToInterviewSlot,
  sweepExpiredProposedInterviewSlots,
} from "./interview-slots";
import { recordInterest } from "./interests";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage } from "./messaging";
import { inAppChannel } from "./notifications";
import {
  candidacies,
  interviewSlots,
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
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "./testing/harness";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const HOUR = 60 * 60 * 1000;

let t: TestDb;
let organizationId: string;
/** Full-staff owners of the seeded job. */
let owner: Person;
let secondOwner: Person;
/** Full-staff interviewer of the seeded job (never a confirmation recipient). */
let interviewer: Person;
/** The employer-side scout sender (room-proposed slots). */
let employer: Person;
/** Candidate persons. */
let taro: Person;
let hanako: Person;
let jiro: Person;
let jobId: string;
/** The seed instant every window offset is computed from. */
let t0: Date;

const context = () => ({ organizationId });
const at = (offsetMs: number) => ({ now: () => new Date(t0.getTime() + offsetMs) });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  t0 = new Date();
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Repin Ltd." }).returning(),
  ).id;
  owner = await seedMember("Ichiro Assignee");
  secondOwner = await seedMember("Jiro Assignee");
  interviewer = await seedMember("Jiro Interview");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it, and an
  // admin routes nothing, so the owner-addressed assertions below stay as they are.
  employer = await seedMember("Saburo Sender", "admin");
  taro = await seedPerson("Taro Candidate");
  hanako = await seedPerson("Hana Candidate");
  jiro = await seedPerson("Jiro Candidate");
  jobId = await seedJob({ owners: [owner.id, secondOwner.id], interviewers: [interviewer.id] });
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

async function seedJob(staff: { owners: string[]; interviewers: string[] }): Promise<string> {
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
  await saveJobPeople(t.db, context(), {
    jobId: id,
    actorPersonId: null,
    people: { owners: staff.owners, interviewers: staff.interviewers },
  });
  return id;
}

/** An interviewing-state candidacy with one PROPOSED slot starting at t0+startsInMs. */
async function seedProposedSlot(startsInMs: number, person: Person = taro, job: string = jobId) {
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId: job });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "interviewing",
    actorToken: owner.subjectToken,
  });
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: new Date(t0.getTime() + startsInMs),
  });
  return { candidacy, slot };
}

/** The scout engagement prerequisites (thread + MUTUAL pair), then a room-proposed slot. */
async function seedConversationSlot(
  startsInMs: number,
  person: Person = taro,
  job: string = jobId,
) {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: job },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  await seedEngineExposure(t.db, context(), { personToken: person.subjectToken, jobId: job });
  await recordInterest(t.db, context(), {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: person.subjectToken,
    jobId: job,
    occurredAt: new Date(t0.getTime() - 120_000),
  });
  await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId: job,
    occurredAt: new Date(t0.getTime() - 60_000),
  });
  return await proposeConversationInterviewSlot(t.db, context(), {
    topic: { kind: "job", jobId: job },
    personId: person.id,
    startsAt: new Date(t0.getTime() + startsInMs),
  });
}

/** Delivery rows for one nudge kind, optionally per slot×window key. */
async function nudgeRows(kind: string, dedupeKey?: string) {
  return await t.db
    .select()
    .from(notificationDeliveries)
    .where(
      and(
        sql`${notificationDeliveries.kind} = ${kind}`,
        ...(dedupeKey === undefined ? [] : [eq(notificationDeliveries.dedupeKey, dedupeKey)]),
      ),
    );
}

describe("publishInterviewSlotNudges — response arm (candidacy lane)", () => {
  it("AC1: an unresponded future slot crossing the 24h boundary nudges the candidate once; re-scan publishes 0", async () => {
    const { candidacy, slot } = await seedProposedSlot(25 * HOUR);

    // Before the boundary: nothing is due yet.
    const early = await publishInterviewSlotNudges(t.db, at(30 * 60 * 1000));
    expect(early.scanned).toBe(0);
    expect(early.published).toBe(0);

    // Inside the window (propose predates the point).
    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(1);
    expect(scan.published).toBe(1);
    const rows = await nudgeRows(
      "interview_slot_response_nudge",
      `interview_slot_response_nudge:${slot.id}:24h`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recipientToken).toBe(taro.subjectToken);
    expect(rows[0]?.addressedTo).toBe("candidate");
    expect(rows[0]?.subjectKind).toBe("candidacy");
    expect(rows[0]?.subjectRef).toBe(candidacy.id);
    // occurredAt is the window's point, stable across re-scans.
    expect(rows[0]?.occurredAt).toEqual(new Date(slot.startsAt.getTime() - 24 * HOUR));

    // Same-window re-scan: the dedupe ledger absorbs the replay.
    const replay = await publishInterviewSlotNudges(t.db, at(3 * HOUR));
    expect(replay.scanned).toBe(1);
    expect(replay.published).toBe(0);
  });

  it("AC2: several in-window slots on one candidacy nudge only the earliest; after it lapses and sweeps, the next re-pins under its own key", async () => {
    const { candidacy } = await seedProposedSlot(25 * HOUR);
    const second = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(t0.getTime() + 28 * HOUR),
    });
    const [firstSlot] = await t.db
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.candidacyId, candidacy.id),
          sql`${interviewSlots.id} <> ${second.id}`,
        ),
      );
    if (firstSlot === undefined) throw new Error("fixture broke");

    // Both slots are inside the window at t0+7h — only the earliest fires.
    const scan = await publishInterviewSlotNudges(t.db, at(7 * HOUR));
    expect(scan.scanned).toBe(1);
    expect(scan.published).toBe(1);
    expect(
      await nudgeRows(
        "interview_slot_response_nudge",
        `interview_slot_response_nudge:${firstSlot.id}:24h`,
      ),
    ).toHaveLength(1);
    expect(
      await nudgeRows(
        "interview_slot_response_nudge",
        `interview_slot_response_nudge:${second.id}:24h`,
      ),
    ).toHaveLength(0);

    // The first slot lapses and the sweep terminates it: the SECOND slot is
    // now the unit's deadline — a new dedupe key, a new nudge.
    const afterFirstLapseMs = 25 * HOUR + 30 * 60 * 1000;
    await sweepExpiredProposedInterviewSlots(t.db, at(afterFirstLapseMs));
    const rescan = await publishInterviewSlotNudges(t.db, at(afterFirstLapseMs));
    expect(rescan.published).toBe(1);
    expect(
      await nudgeRows(
        "interview_slot_response_nudge",
        `interview_slot_response_nudge:${second.id}:24h`,
      ),
    ).toHaveLength(1);
  });

  it("AC4: a slot proposed inside the window is not nudged, and neither is a responded slot", async () => {
    // Proposed NOW for a start 5h out: created_at > starts_at − 24h.
    await seedProposedSlot(5 * HOUR);
    const inside = await publishInterviewSlotNudges(t.db, at(HOUR));
    expect(inside.scanned).toBe(0);
    expect(inside.published).toBe(0);

    // Responded slots (either answer) leave the response supply.
    const accepted = await seedProposedSlot(25 * HOUR, hanako);
    await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: accepted.slot.id,
      response: "declined",
    });
    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR));
    expect(await nudgeRows("interview_slot_response_nudge")).toHaveLength(0);
    expect(scan.published).toBe(0);
  });

  it("never nudges slots for terminal candidacies", async () => {
    const { candidacy } = await seedProposedSlot(25 * HOUR);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      actorToken: taro.subjectToken,
    });
    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(0);
    expect(await nudgeRows("interview_slot_response_nudge")).toHaveLength(0);
  });
});

describe("publishInterviewSlotNudges — confirmation arm", () => {
  it("AC5: an accepted unconfirmed slot crossing the boundary nudges each job owner once (never the interviewer); re-scan publishes 0", async () => {
    const { candidacy, slot } = await seedProposedSlot(25 * HOUR);
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: slot.id,
      response: "accepted",
    });

    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(1);
    expect(scan.published).toBe(2);
    const rows = await nudgeRows(
      "interview_slot_confirmation_nudge",
      `interview_slot_confirmation_nudge:${slot.id}:24h`,
    );
    expect(rows.map((row) => row.recipientToken).sort()).toEqual(
      [owner.subjectToken, secondOwner.subjectToken].sort(),
    );
    expect(rows.every((row) => row.addressedTo === "staff")).toBe(true);
    expect(rows.every((row) => row.subjectKind === "candidacy")).toBe(true);
    expect(rows.every((row) => row.subjectRef === candidacy.id)).toBe(true);

    const replay = await publishInterviewSlotNudges(t.db, at(3 * HOUR));
    expect(replay.published).toBe(0);
  });

  it("AC6: an undecided confirmed sibling, an in-window acceptance, and a terminal candidacy each suppress the confirmation nudge", async () => {
    // Undecided confirmed sibling: the Schedule decision is complete (ADR-0122).
    const withConfirmed = await seedProposedSlot(25 * HOUR);
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: withConfirmed.slot.id,
      response: "accepted",
    });
    const sibling = await proposeInterviewSlot(t.db, context(), {
      candidacyId: withConfirmed.candidacy.id,
      startsAt: new Date(t0.getTime() + 30 * HOUR),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: sibling.id });

    // Accepted INSIDE the window (responded_at ≈ now > starts_at − 24h).
    const lateAccept = await seedProposedSlot(5 * HOUR, hanako);
    await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: lateAccept.slot.id,
      response: "accepted",
    });

    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR));
    expect(await nudgeRows("interview_slot_confirmation_nudge")).toHaveLength(0);
    expect(scan.published).toBe(0);

    // Terminal candidacy STANDALONE (no confirmed sibling to overlap with):
    // an otherwise-eligible accepted unit dies with the candidacy.
    const terminal = await seedProposedSlot(25 * HOUR, jiro);
    await respondToInterviewSlot(t.db, {
      personId: jiro.id,
      slotId: terminal.slot.id,
      response: "accepted",
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: terminal.candidacy.id,
      to: "withdrawn",
      actorToken: jiro.subjectToken,
    });
    const after = await publishInterviewSlotNudges(t.db, at(3 * HOUR));
    expect(await nudgeRows("interview_slot_confirmation_nudge")).toHaveLength(0);
    expect(after.published).toBe(0);
  });

  it("AC7: a room-proposed slot re-pins the owners with the CANDIDACY subject; a terminal record and confirmed siblings suppress", async () => {
    const slot = await seedConversationSlot(25 * HOUR);
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: slot.id,
      response: "accepted",
    });

    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR));
    expect(scan.published).toBe(2);
    const rows = await nudgeRows(
      "interview_slot_confirmation_nudge",
      `interview_slot_confirmation_nudge:${slot.id}:24h`,
    );
    expect(rows.map((row) => row.recipientToken).sort()).toEqual(
      [owner.subjectToken, secondOwner.subjectToken].sort(),
    );
    expect(rows.every((row) => row.addressedTo === "staff")).toBe(true);
    expect(rows.every((row) => row.subjectKind === "candidacy")).toBe(true);
    expect(rows.every((row) => row.subjectRef === slot.candidacyId)).toBe(true);

    // A confirmed sibling on the record consumes the confirmation seat…
    const secondJob = await seedJob({ owners: [owner.id], interviewers: [] });
    const siblingLane = await seedConversationSlot(26 * HOUR, hanako, secondJob);
    await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: siblingLane.id,
      response: "accepted",
    });
    const sibling = await proposeConversationInterviewSlot(t.db, context(), {
      topic: { kind: "job", jobId: secondJob },
      personId: hanako.id,
      startsAt: new Date(t0.getTime() + 40 * HOUR),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: sibling.id });
    // …and the first record going terminal suppresses it on later windows.
    if (slot.candidacyId === null) throw new Error("the room's slot has no candidacy");
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: slot.candidacyId,
      to: "withdrawn",
      actorToken: taro.subjectToken,
    });
    const after = await publishInterviewSlotNudges(t.db, at(3 * HOUR));
    expect(after.published).toBe(0);
  });
});

describe("publishInterviewSlotNudges — the between-scan-and-publish re-check (AC8)", () => {
  it("a response, cancel, or terminal transition landing after the scan snapshot suppresses the publish", async () => {
    // Whichever response unit publishes first (unit A or the room unit) plays
    // the concurrent writer through its delivery hook: it mutates the other
    // units after the scan snapshot was taken but before their publish
    // transactions run.
    const inWindowStartsInMs = 25 * HOUR;
    const unitA = await seedProposedSlot(inWindowStartsInMs);
    // Victim 1: this room-proposed response unit, or unit A when this one
    // publishes first — the victim's record goes terminal (withdrawn) between
    // the scan and the publish.
    const roomSlot = await seedConversationSlot(inWindowStartsInMs, hanako);
    if (roomSlot.candidacyId === null) throw new Error("the room's slot has no candidacy");
    const roomCandidacyId = roomSlot.candidacyId;
    // Victim 2: a confirmation unit (the confirmation leg is processed after
    // the whole response leg) — its slot gets cancelled. A third person, so
    // the pair-candidacy sabotage on hanako stays insertable.
    const confirmUnit = await seedProposedSlot(inWindowStartsInMs, jiro);
    await respondToInterviewSlot(t.db, {
      personId: jiro.id,
      slotId: confirmUnit.slot.id,
      response: "accepted",
    });
    // Victim 3: a second confirmation unit — its acceptance gets WITHDRAWN
    // (a response event lands between scan and publish).
    const shiro = await seedPerson("Shiro Candidate");
    const respondedUnit = await seedProposedSlot(inWindowStartsInMs, shiro);
    await respondToInterviewSlot(t.db, {
      personId: shiro.id,
      slotId: respondedUnit.slot.id,
      response: "accepted",
    });

    // Unit A and the room unit are both candidacy-lane response units now
    // (the scan orders them by candidacy id, so either may deliver first):
    // whichever publishes first withdraws the OTHER's record.
    const roomKey = `interview_slot_response_nudge:${roomSlot.id}:24h`;
    let sabotaged = false;
    let survivor: string | undefined;
    const sabotage: NotificationChannel = {
      name: "in_app",
      deliver: async (delivery) => {
        await inAppChannel.deliver(delivery, undefined);
        if (sabotaged) return;
        sabotaged = true;
        survivor = delivery.dedupeKey ?? undefined;
        // Another party's writes, landing while the publisher works: on the
        // second pool.
        await t.other
          .update(candidacies)
          .set({ state: "withdrawn", stateChangedAt: new Date() })
          .where(eq(candidacies.id, survivor === roomKey ? unitA.candidacy.id : roomCandidacyId));
        await t.other
          .update(interviewSlots)
          .set({ status: "cancelled" })
          .where(eq(interviewSlots.id, confirmUnit.slot.id));
        await t.other
          .update(interviewSlots)
          .set({ candidateResponse: "declined", respondedAt: new Date() })
          .where(eq(interviewSlots.id, respondedUnit.slot.id));
      },
    };

    const scan = await publishInterviewSlotNudges(t.db, at(2 * HOUR), [sabotage]);
    // All four units were in the scan snapshot; only the first response unit published.
    expect(scan.scanned).toBe(4);
    expect(scan.published).toBe(1);
    const rows = await nudgeRows("interview_slot_response_nudge");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dedupeKey).toBe(survivor);
    expect([`interview_slot_response_nudge:${unitA.slot.id}:24h`, roomKey]).toContain(survivor);
    expect(await nudgeRows("interview_slot_confirmation_nudge")).toHaveLength(0);
  });
});

describe("sweepExpiredProposedInterviewSlots", () => {
  it("AC9: past proposed slots terminate actor-less and notification-free across states and lanes; future and non-proposed rows stay; re-run sweeps 0", async () => {
    // Past proposed, unresponded (candidacy lane).
    const unresponded = await seedProposedSlot(1 * HOUR);
    // Past proposed, accepted (candidacy lane, second candidacy).
    const accepted = await seedProposedSlot(90 * 60 * 1000, hanako);
    await respondToInterviewSlot(t.db, {
      personId: hanako.id,
      slotId: accepted.slot.id,
      response: "accepted",
    });
    // Past proposed, declined (room-proposed — a third person keeps the pair
    // free of the other seeds' interest stream).
    const declined = await seedConversationSlot(1 * HOUR, jiro);
    await respondToInterviewSlot(t.db, {
      personId: jiro.id,
      slotId: declined.id,
      response: "declined",
    });
    // Future proposed and a past CONFIRMED slot: both untouched.
    const future = await proposeInterviewSlot(t.db, context(), {
      candidacyId: unresponded.candidacy.id,
      startsAt: new Date(t0.getTime() + 50 * HOUR),
    });
    const confirmed = await proposeInterviewSlot(t.db, context(), {
      candidacyId: accepted.candidacy.id,
      startsAt: new Date(t0.getTime() + 1 * HOUR),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: confirmed.id });

    const before = await t.db.select().from(notificationDeliveries);
    const result = await sweepExpiredProposedInterviewSlots(t.db, at(2 * HOUR));
    expect(result.swept).toBe(3);

    const sweptIds = [unresponded.slot.id, accepted.slot.id, declined.id];
    for (const slotId of sweptIds) {
      const [row] = await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId));
      expect(row?.status).toBe("cancelled");
      // Actor-less (spec D1): the record surface never invents a decider.
      expect(row?.cancelledAt).toBeNull();
      expect(row?.cancelledByPersonId).toBeNull();
    }
    const [futureRow] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, future.id));
    expect(futureRow?.status).toBe("proposed");
    const [confirmedRow] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, confirmed.id));
    expect(confirmedRow?.status).toBe("confirmed");

    // Notification-free (spec D2): not one delivery row was added.
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(before.length);

    // Re-run: naturally idempotent (already-cancelled rows leave the set).
    const rerun = await sweepExpiredProposedInterviewSlots(t.db, at(3 * HOUR));
    expect(rerun.swept).toBe(0);
  });

  it("AC10: swept slots never enter the decided-records reproposed leg, and both queues' supply is unchanged by the sweep", async () => {
    // A GENUINELY past unresponded slot (proposed future, then backdated —
    // the queue reads use SQL now(), so the lapse must be real) plus a live
    // future accepted slot that keeps the schedule seat occupied.
    const { candidacy, slot } = await seedProposedSlot(30 * HOUR);
    await t.db
      .update(interviewSlots)
      .set({ startsAt: new Date(t0.getTime() - 1 * HOUR) })
      .where(eq(interviewSlots.id, slot.id));
    const live = await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(t0.getTime() + 50 * HOUR),
    });
    await respondToInterviewSlot(t.db, {
      personId: taro.id,
      slotId: live.id,
      response: "accepted",
    });

    const supplyBefore = {
      candidate: await countCandidaciesAwaitingSlotResponse(t.db, taro.id),
      schedule: (await listEmployerDecisionsForJob(t.db, context(), { jobId })).entries.filter(
        (entry) => entry.kind === "schedule",
      ).length,
    };
    const result = await sweepExpiredProposedInterviewSlots(t.db);
    expect(result.swept).toBe(1);

    // The employer decision log's reproposed leg requires a recorded actor
    // and instant — the actor-less sweep is structurally excluded.
    const { entries } = await listEmployerDecidedRecordsPage(t.db, context(), {
      viewerPersonId: owner.id,
    });
    expect(entries.filter((entry) => entry.outcome === "reproposed")).toEqual([]);

    // Queue supply is sweep-invariant: past slots were already outside it.
    expect(await countCandidaciesAwaitingSlotResponse(t.db, taro.id)).toBe(supplyBefore.candidate);
    expect(
      (await listEmployerDecisionsForJob(t.db, context(), { jobId })).entries.filter(
        (entry) => entry.kind === "schedule",
      ).length,
    ).toBe(supplyBefore.schedule);
  });
});
