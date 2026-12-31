import { randomUUID } from "node:crypto";
import type { CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transitionCandidacy } from "./candidacies";
import { publishInterviewDebriefReminders } from "./interview-debrief-reminders";
import { confirmInterviewSlot, recordCandidateInterviewVerdict } from "./interview-slots";
import { inAppChannel } from "./notifications";
import { staffRecordViewer } from "./person-record-visibility";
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
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "./testing/harness";
import type { AnyDb } from "./transaction";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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
    await t.db.insert(organizations).values({ name: "Debrief Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Taro Candidate");
  employer = await seedMember("Hana Recruiter");
});

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedMember(name: string): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person;
}

async function seedJob(): Promise<string> {
  const title = `SRE ${randomUUID().slice(0, 8)}`;
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Reliability design.",
          hiringOrganization: { name: "Debrief Ltd." },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

// Use a candidacy that can still advance.
async function seedContinueSeat(input: {
  personId?: string;
  effectiveEndsAt: Date;
  explicitEndsAt?: boolean;
  state?: "applied" | "interviewing";
}): Promise<{ candidacyId: string; slotId: string; jobId: string }> {
  const personId = input.personId ?? candidate.id;
  const jobId = await seedJob();
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  if ((input.state ?? "interviewing") === "interviewing") {
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
  }
  const slot = await seedInterviewSlotForTest(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: new Date(Date.now() - HOUR),
  });
  await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  // Backdate the interview after confirmation so its effective end lands
  // exactly where the test's cadence needs it.
  await t.db
    .update(interviewSlots)
    .set(
      input.explicitEndsAt === false
        ? { startsAt: new Date(input.effectiveEndsAt.getTime() - 60 * 60_000), endsAt: null }
        : {
            startsAt: new Date(input.effectiveEndsAt.getTime() - HOUR),
            endsAt: input.effectiveEndsAt,
          },
    )
    .where(eq(interviewSlots.id, slot.id));
  return { candidacyId: candidacy.id, slotId: slot.id, jobId };
}

async function debriefDeliveries() {
  return (await t.db.select().from(notificationDeliveries)).filter(
    (row) => row.kind === "interview_debrief_reminder",
  );
}

async function slotRow(slotId: string) {
  return first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId)));
}

const scan = (now: Date, db: AnyDb = t.db) =>
  publishInterviewDebriefReminders(db, { now: () => now }, [inAppChannel]);

describe("publishInterviewDebriefReminders first reminder and ledger consistency", () => {
  it("notifies only the candidate one day after effective end and updates delivery and aggregate atomically", async () => {
    const now = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: new Date(now.getTime() - 25 * HOUR) });

    const result = await scan(now);
    expect(result).toEqual({ scanned: 1, published: 1 });

    const deliveries = await debriefDeliveries();
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).dedupeKey).toBe(`interview_debrief_reminder:${seat.slotId}:1`);
    expect(first(deliveries).recipientToken).toBe(candidate.subjectToken);
    expect(first(deliveries).addressedTo).toBe("candidate");
    expect(first(deliveries).subjectKind).toBe("candidacy");
    expect(first(deliveries).subjectRef).toBe(seat.candidacyId);
    // occurredAt is the threshold instant (effective end + 1 day), never the scan tick.
    expect(first(deliveries).occurredAt.getTime()).toBe(now.getTime() - HOUR);
    // Candidate-only: every debrief delivery addresses the candidate, none
    // the staff seat (the application-flow kinds still reach staff, so the
    // pin is on THIS kind's recipients, not the whole ledger).
    expect(deliveries.map((row) => row.recipientToken)).toEqual([candidate.subjectToken]);
    expect(deliveries.filter((row) => row.recipientToken === employer.subjectToken)).toHaveLength(
      0,
    );

    const slot = await slotRow(seat.slotId);
    expect(slot.debriefReminderCount).toBe(1);
    expect(slot.debriefLastRemindedAt?.getTime()).toBe(now.getTime());

    // The stamp moves the seat out of the due set: an immediate rescan is a no-op.
    expect(await scan(now)).toEqual({ scanned: 0, published: 0 });
  });

  it("uses starts_at plus sixty minutes without ends_at on the same cadence", async () => {
    const now = new Date();
    await seedContinueSeat({
      effectiveEndsAt: new Date(now.getTime() - 25 * HOUR),
      explicitEndsAt: false,
    });
    const beforeFirstThresholdMs = now.getTime() - 2 * HOUR;
    expect(await scan(new Date(beforeFirstThresholdMs))).toEqual({ scanned: 0, published: 0 });
    expect(await scan(now)).toEqual({ scanned: 1, published: 1 });
  });

  it("skips an already delivered ordinal without stamping it again", async () => {
    const now = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: new Date(now.getTime() - 25 * HOUR) });
    await scan(now);

    // Roll the fold columns back as if THIS worker's scan had raced a twin
    // that already delivered ordinal 1: the ledger row exists, the fold does
    // not. The publish answers `deduplicated` and nothing is stamped.
    await t.db
      .update(interviewSlots)
      .set({ debriefReminderCount: 0, debriefLastRemindedAt: null })
      .where(eq(interviewSlots.id, seat.slotId));

    expect(await scan(now)).toEqual({ scanned: 1, published: 0 });
    expect(await debriefDeliveries()).toHaveLength(1);
    const slot = await slotRow(seat.slotId);
    expect(slot.debriefReminderCount).toBe(0);
    expect(slot.debriefLastRemindedAt).toBeNull();
  });

  it("concurrent scans recheck FOR UPDATE and write one row per ordinal", async () => {
    const now = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: new Date(now.getTime() - 25 * HOUR) });

    const results = await Promise.all([scan(now), scan(now)]);
    expect((results[0]?.published ?? 0) + (results[1]?.published ?? 0)).toBe(1);
    expect(await debriefDeliveries()).toHaveLength(1);
    expect((await slotRow(seat.slotId)).debriefReminderCount).toBe(1);
  });

  it("transactional recheck catches a decision between scan and publish", async () => {
    const now = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: new Date(now.getTime() - 25 * HOUR) });

    // The scan reads its due set through `db.execute`, then opens one
    // transaction per row through `db.transaction`. Interposing on that
    // second call REALLY records the candidate's verdict between the two —
    // the exact interleave the re-check exists for.
    let interleaved = false;
    const racingDb = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (fn: Parameters<AnyDb["transaction"]>[0]) => {
            if (!interleaved) {
              interleaved = true;
              await recordCandidateInterviewVerdict(
                t.db,
                { personId: candidate.id, slotId: seat.slotId, verdict: "continue" },
                [inAppChannel],
              );
            }
            return await target.transaction(fn);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as AnyDb;

    const result = await scan(now, racingDb);
    expect(interleaved).toBe(true);
    expect(result).toEqual({ scanned: 1, published: 0 });
    expect(await debriefDeliveries()).toHaveLength(0);
    const after = await slotRow(seat.slotId);
    expect(after.debriefReminderCount).toBe(0);
    expect(after.debriefLastRemindedAt).toBeNull();
  });
});

describe("publishInterviewDebriefReminders cadence and cap", () => {
  it("sends only on days one and three after effective end", async () => {
    const ended = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: ended });
    const at = (days: number) => new Date(ended.getTime() + days * DAY + HOUR);

    // Not due before the first threshold.
    const beforeFirstThresholdMs = ended.getTime() + 23 * HOUR;
    expect(await scan(new Date(beforeFirstThresholdMs))).toEqual({
      scanned: 0,
      published: 0,
    });
    // +1 day: the first re-ask.
    expect(await scan(at(1))).toEqual({ scanned: 1, published: 1 });
    // +2 days (one day after the first): the repeat interval has not elapsed.
    expect(await scan(at(2))).toEqual({ scanned: 0, published: 0 });
    // +3 days: the second and last re-ask.
    expect(await scan(at(3))).toEqual({ scanned: 1, published: 1 });
    // From +5 days to far out: the bound holds — no third re-ask, ever.
    expect(await scan(at(5))).toEqual({ scanned: 0, published: 0 });
    expect(await scan(at(60))).toEqual({ scanned: 0, published: 0 });

    const keys = (await debriefDeliveries()).map((row) => row.dedupeKey).sort();
    expect(keys).toEqual([
      `interview_debrief_reminder:${seat.slotId}:1`,
      `interview_debrief_reminder:${seat.slotId}:2`,
    ]);
    expect((await slotRow(seat.slotId)).debriefReminderCount).toBe(2);
    // The second re-ask's occurredAt is ITS threshold instant — the first
    // re-ask's stamp (the at(1) scan tick) plus the repeat interval.
    const second = (await debriefDeliveries()).find((row) => row.dedupeKey?.endsWith(":2"));
    expect(second?.occurredAt.getTime()).toBe(at(1).getTime() + 2 * DAY);
  });
});

describe("publishInterviewDebriefReminders cadence for a first interview while applied", () => {
  it("sends on days one and three without an interviewing marker and leaves the candidacy applied", async () => {
    const ended = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: ended, state: "applied" });
    const at = (days: number) => new Date(ended.getTime() + days * DAY + HOUR);

    const beforeFirstThresholdMs = ended.getTime() + 23 * HOUR;
    expect(await scan(new Date(beforeFirstThresholdMs))).toEqual({
      scanned: 0,
      published: 0,
    });
    expect(await scan(at(1))).toEqual({ scanned: 1, published: 1 });
    expect(await scan(at(2))).toEqual({ scanned: 0, published: 0 });
    expect(await scan(at(3))).toEqual({ scanned: 1, published: 1 });
    expect(await scan(at(5))).toEqual({ scanned: 0, published: 0 });
    expect(await scan(at(60))).toEqual({ scanned: 0, published: 0 });

    const keys = (await debriefDeliveries()).map((row) => row.dedupeKey).sort();
    expect(keys).toEqual([
      `interview_debrief_reminder:${seat.slotId}:1`,
      `interview_debrief_reminder:${seat.slotId}:2`,
    ]);
    expect((await slotRow(seat.slotId)).debriefReminderCount).toBe(2);
    // The seat never moved the record: the re-ask reads the interview fact,
    // and no machine hand stamped `interviewing`.
    const [record] = await t.db
      .select({ state: candidacies.state })
      .from(candidacies)
      .where(eq(candidacies.id, seat.candidacyId));
    expect(record?.state).toBe("applied");
  });
});

describe("publishInterviewDebriefReminders eligible seats", () => {
  it("skips completed verdicts and candidacies that left interviewing", async () => {
    const now = new Date();
    const endedAt = new Date(now.getTime() - 25 * HOUR);

    // Answered with continue — the seat is consumed.
    const answered = await seedContinueSeat({ effectiveEndsAt: endedAt });
    await recordCandidateInterviewVerdict(
      t.db,
      { personId: candidate.id, slotId: answered.slotId, verdict: "continue" },
      [inAppChannel],
    );

    // Withdrawn — the candidacy left `interviewing` structurally.
    const withdrawnPerson = await seedPerson("Jiro Candidate");
    const withdrawn = await seedContinueSeat({
      personId: withdrawnPerson.id,
      effectiveEndsAt: endedAt,
    });
    await recordCandidateInterviewVerdict(
      t.db,
      { personId: withdrawnPerson.id, slotId: withdrawn.slotId, verdict: "withdraw" },
      [inAppChannel],
    );

    // Advanced to offered — `interviewing` left by the employer's decision
    // while the candidate verdict is still NULL.
    const advancedPerson = await seedPerson("Saburo Candidate");
    const advanced = await seedContinueSeat({
      personId: advancedPerson.id,
      effectiveEndsAt: endedAt,
    });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: advanced.candidacyId,
      to: "offered",
      actorToken: employer.subjectToken,
    });

    // Still open — the one seat that IS due.
    const duePerson = await seedPerson("Shiro Candidate");
    const due = await seedContinueSeat({ personId: duePerson.id, effectiveEndsAt: endedAt });

    const result = await scan(now);
    expect(result).toEqual({ scanned: 1, published: 1 });
    const keys = (await debriefDeliveries()).map((row) => row.dedupeKey);
    expect(keys).toEqual([`interview_debrief_reminder:${due.slotId}:1`]);
  });

  it("a second interview moves the seat to a new slot with its own reminder count", async () => {
    const now = new Date();
    const seat = await seedContinueSeat({ effectiveEndsAt: new Date(now.getTime() - 8 * DAY) });
    // The first slot already used one re-ask.
    const firstReaskMs = now.getTime() - 7 * DAY + HOUR;
    expect(await scan(new Date(firstReaskMs))).toEqual({
      scanned: 1,
      published: 1,
    });

    // The next round: the first slot's employer verdict releases the
    // one-confirmed-per-candidacy gate, then a newer interview completes
    // with its own candidate verdict still unrecorded.
    await t.db
      .update(interviewSlots)
      .set({ employerVerdict: "passed", employerVerdictAt: now })
      .where(eq(interviewSlots.id, seat.slotId));
    const second = await seedInterviewSlotForTest(t.db, context(), {
      candidacyId: seat.candidacyId,
      startsAt: new Date(now.getTime() - HOUR),
    });
    await confirmInterviewSlot(t.db, context(), { slotId: second.id });
    await t.db
      .update(interviewSlots)
      .set({
        startsAt: new Date(now.getTime() - 26 * HOUR),
        endsAt: new Date(now.getTime() - 25 * HOUR),
      })
      .where(eq(interviewSlots.id, second.id));

    const result = await scan(now);
    expect(result).toEqual({ scanned: 1, published: 1 });
    const keys = (await debriefDeliveries()).map((row) => row.dedupeKey).sort();
    expect(keys).toEqual(
      [
        `interview_debrief_reminder:${seat.slotId}:1`,
        `interview_debrief_reminder:${second.id}:1`,
      ].sort(),
    );
    expect((await slotRow(second.id)).debriefReminderCount).toBe(1);
    // The old slot never resurrects as the seat: by its own fold columns the
    // first slot is past the repeat interval (count 1, last re-ask 7 days
    // ago), but the cadence applies to the SEAT the LATERAL picked — the
    // fresh slot, just stamped — so an immediate rescan publishes nothing.
    expect(await scan(now)).toEqual({ scanned: 0, published: 0 });
  });
});
