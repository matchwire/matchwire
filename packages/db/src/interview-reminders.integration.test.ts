import {
  type CandidateProfile,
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
import { createEmailChannel } from "./email-channel";
import { publishInterviewReminders, REMINDER_WINDOWS } from "./interview-reminders";
import {
  cancelInterviewSlot,
  confirmInterviewSlot,
  proposeInterviewSlot,
  proposeConversationInterviewSlot,
} from "./interview-slots";
import { recordInterest } from "./interests";
import { saveJobPeople } from "./job-staff";
import { openThread, postMessage } from "./messaging";
import { setNotificationPreference } from "./notification-preferences";
import { inAppChannel } from "./notifications";
import {
  candidateAuthUsers,
  emailDeliveries,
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

/**
 * Real-database tests for the pre-interview reminder scan: window boundaries
 * against a pinned "now", once-per-slot×window×recipient idempotence, the
 * confirmed-inside-window skip, the no-late-reminder cutoff, both parent
 * lanes, terminal/cancelled suppression, and the email leg's preference
 * gate.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

const HOUR = 60 * 60 * 1000;

let t: TestDb;
let organizationId: string;
/** Full-staff owner of the seeded job. */
let owner: Person;
/** Full-staff interviewer of the seeded job. */
let interviewer: Person;
/** The employer-side scout sender. */
let employer: Person;
/** Candidate person. */
let taro: Person;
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
    await t.db.insert(organizations).values({ name: "Reminder Ltd." }).returning(),
  ).id;
  owner = await seedMember("Ichiro Assignee");
  interviewer = await seedMember("Jiro Interview");
  // The seated staff member holds the company's voice as an admin: the
  // reply fence is the routing job's staff and the admins who can see it, and an
  // admin routes nothing, so the owner-addressed assertions below stay as they are.
  employer = await seedMember("Saburo Sender", "admin");
  taro = await seedPerson("Taro Candidate");
  jobId = await seedJob({ owners: [owner.id], interviewers: [interviewer.id] });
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

/** An interviewing-state candidacy with one CONFIRMED slot starting at t0+startsInMs. */
async function seedConfirmedSlot(startsInMs: number, person: Person = taro) {
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId });
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "interviewing",
    actorToken: owner.subjectToken,
  });
  const slot = await proposeInterviewSlot(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: new Date(t0.getTime() + startsInMs),
  });
  await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  return { candidacy, slot };
}

/** The scout engagement prerequisites (thread + MUTUAL pair), then a confirmed room-proposed slot. */
async function seedConfirmedConversationSlot(startsInMs: number) {
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: taro.id, role: "candidate" },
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
  await seedEngineExposure(t.db, context(), { personToken: taro.subjectToken, jobId });
  await recordInterest(t.db, context(), {
    actorToken: employer.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: taro.subjectToken,
    jobId,
    occurredAt: new Date(t0.getTime() - 120_000),
  });
  await recordInterest(t.db, context(), {
    actorToken: taro.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: taro.subjectToken,
    jobId,
    occurredAt: new Date(t0.getTime() - 60_000),
  });
  const slot = await proposeConversationInterviewSlot(t.db, context(), {
    topic: { kind: "job", jobId },
    personId: taro.id,
    startsAt: new Date(t0.getTime() + startsInMs),
  });
  await confirmInterviewSlot(t.db, context(), { slotId: slot.id });
  return slot;
}

/** The stored side of each reminder row for one slot×window, by recipient token. */
async function remindedSides(slotId: string, label: string) {
  const rows = await t.db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      addressedTo: notificationDeliveries.addressedTo,
    })
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.dedupeKey, `interview_reminder:${slotId}:${label}`));
  return rows.map((row) => [row.recipientToken, row.addressedTo]).sort();
}

/** Reminder delivery rows for one slot×window, sorted recipient tokens. */
async function remindedTokens(slotId: string, label: string): Promise<string[]> {
  const rows = await t.db
    .select({ recipientToken: notificationDeliveries.recipientToken })
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.dedupeKey, `interview_reminder:${slotId}:${label}`));
  return rows.map((row) => row.recipientToken).sort();
}

describe("publishInterviewReminders — windows and idempotence", () => {
  it("fires the 24h point once to the candidate + owners∪interviewers, idempotent on re-scan, then the 1h point as the second and last", async () => {
    const { candidacy, slot } = await seedConfirmedSlot(25 * HOUR);
    const attendees = [taro.subjectToken, owner.subjectToken, interviewer.subjectToken].sort();

    // Before the 24h point: nothing is due yet.
    const early = await publishInterviewReminders(t.db, at(30 * 60 * 1000));
    expect(early.scanned).toBe(0);
    expect(early.published).toBe(0);

    // Inside the 24h window (confirmation predates the point).
    const firstWindowOffsetMs = 2 * HOUR;
    const first24 = await publishInterviewReminders(t.db, at(firstWindowOffsetMs));
    expect(first24.scanned).toBe(1);
    expect(first24.published).toBe(3);
    expect(await remindedTokens(slot.id, "24h")).toEqual(attendees);
    // One kind, both sides: the candidate's row and the staff rows say which.
    expect(await remindedSides(slot.id, "24h")).toEqual(
      [
        [taro.subjectToken, "candidate"],
        [owner.subjectToken, "staff"],
        [interviewer.subjectToken, "staff"],
      ].sort(),
    );
    expect(await remindedTokens(slot.id, "1h")).toEqual([]);

    // Same instant re-scan: the dedupe ledger absorbs the replay.
    const replay = await publishInterviewReminders(t.db, at(firstWindowOffsetMs));
    expect(replay.scanned).toBe(1);
    expect(replay.published).toBe(0);

    // Inside the 1h window: the second point fires; the first stays deduped.
    const second1h = await publishInterviewReminders(t.db, at(24 * HOUR + 30 * 60 * 1000));
    expect(second1h.published).toBe(3);
    expect(await remindedTokens(slot.id, "1h")).toEqual(attendees);

    // Per recipient lifecycle: exactly one row per window.
    const all = await t.db
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.kind, "interview_reminder"),
          eq(notificationDeliveries.recipientToken, taro.subjectToken),
        ),
      );
    expect(all).toHaveLength(REMINDER_WINDOWS.length);
    for (const row of all) {
      expect(row.subjectKind).toBe("candidacy");
      expect(row.subjectRef).toBe(candidacy.id);
    }
    // occurredAt is the window's point, stable across re-scans.
    const row24 = all.find((row) => row.dedupeKey?.endsWith(":24h"));
    expect(row24?.occurredAt).toEqual(new Date(slot.startsAt.getTime() - 24 * HOUR));
  });

  it("a confirmation inside the 24h window skips that point and still fires the 1h point", async () => {
    // Confirmed ~now for a start 5h out: the 24h point predates the confirmation.
    const { slot } = await seedConfirmedSlot(5 * HOUR);

    const inside24 = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(inside24.scanned).toBe(1);
    expect(inside24.published).toBe(0);
    expect(await remindedTokens(slot.id, "24h")).toEqual([]);

    const at1h = await publishInterviewReminders(t.db, at(4 * HOUR + 30 * 60 * 1000));
    expect(at1h.published).toBe(3);
    expect(await remindedTokens(slot.id, "24h")).toEqual([]);
    expect(await remindedTokens(slot.id, "1h")).toHaveLength(3);
  });

  it("a confirmation inside BOTH windows fires neither point", async () => {
    const { slot } = await seedConfirmedSlot(30 * 60 * 1000);
    const scan = await publishInterviewReminders(t.db, at(10 * 60 * 1000));
    expect(scan.scanned).toBe(1);
    expect(scan.published).toBe(0);
    expect(await remindedTokens(slot.id, "24h")).toEqual([]);
    expect(await remindedTokens(slot.id, "1h")).toEqual([]);
  });

  it("publishes nothing once the start has passed — no late reminders", async () => {
    const { slot } = await seedConfirmedSlot(25 * HOUR);
    const late = await publishInterviewReminders(t.db, at(26 * HOUR));
    expect(late.scanned).toBe(0);
    expect(late.published).toBe(0);
    expect(await remindedTokens(slot.id, "24h")).toEqual([]);
    expect(await remindedTokens(slot.id, "1h")).toEqual([]);
  });
});

describe("publishInterviewReminders — states and lanes", () => {
  it("a cancelled slot is never reminded", async () => {
    const { slot } = await seedConfirmedSlot(25 * HOUR);
    await cancelInterviewSlot(t.db, context(), { slotId: slot.id });
    const scan = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(0);
    expect(scan.published).toBe(0);
  });

  it("a proposed-only slot is never reminded", async () => {
    const { candidacy } = await openCandidacyForTest(t.db, { personId: taro.id, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "interviewing",
      actorToken: owner.subjectToken,
    });
    await proposeInterviewSlot(t.db, context(), {
      candidacyId: candidacy.id,
      startsAt: new Date(t0.getTime() + 25 * HOUR),
    });
    const scan = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(0);
    expect(scan.published).toBe(0);
  });

  it("never reminds confirmed slots for terminal candidacies", async () => {
    const { candidacy, slot } = await seedConfirmedSlot(25 * HOUR);
    await transitionCandidacy(t.db, staffRecordViewer(context()), {
      candidacyId: candidacy.id,
      to: "withdrawn",
      actorToken: taro.subjectToken,
    });
    const scan = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(0);
    expect(scan.published).toBe(0);
    expect(await remindedTokens(slot.id, "24h")).toEqual([]);
  });

  it("a room-proposed first interview (the record still at applied) fires with the CANDIDACY subject through the record's job staff", async () => {
    const slot = await seedConfirmedConversationSlot(25 * HOUR);
    expect(slot.candidacyId).not.toBeNull();
    const scan = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(scan.scanned).toBe(1);
    expect(scan.published).toBe(3);
    expect(await remindedTokens(slot.id, "24h")).toEqual(
      [taro.subjectToken, owner.subjectToken, interviewer.subjectToken].sort(),
    );
    const rows = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.kind, "interview_reminder"));
    for (const row of rows) {
      expect(row.subjectKind).toBe("candidacy");
      expect(row.subjectRef).toBe(slot.candidacyId);
    }
  });

  it("a person seated as both owner and interviewer receives one delivery per window", async () => {
    jobId = await seedJob({ owners: [owner.id], interviewers: [owner.id] });
    const { slot } = await seedConfirmedSlot(25 * HOUR);
    const scan = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(scan.published).toBe(2);
    expect(await remindedTokens(slot.id, "24h")).toEqual(
      [taro.subjectToken, owner.subjectToken].sort(),
    );
  });
});

describe("publishInterviewReminders — a candidate who is also on the job's staff", () => {
  it("a person who is both the candidate and an owner gets one reminder per time point, addressed as the candidate", async () => {
    // The owner of the job is the candidate of this record.
    const { slot } = await seedConfirmedSlot(25 * HOUR, owner);
    const first24 = await publishInterviewReminders(t.db, at(2 * HOUR));
    expect(first24.published).toBe(2);
    expect(await remindedSides(slot.id, "24h")).toEqual(
      [
        [owner.subjectToken, "candidate"],
        [interviewer.subjectToken, "staff"],
      ].sort(),
    );
    const second1h = await publishInterviewReminders(t.db, at(24 * HOUR + 30 * 60 * 1000));
    expect(second1h.published).toBe(2);
    expect(await remindedSides(slot.id, "1h")).toEqual(
      [
        [owner.subjectToken, "candidate"],
        [interviewer.subjectToken, "staff"],
      ].sort(),
    );
  });
});

describe("publishInterviewReminders — the email leg", () => {
  const SMTP_ENV = {
    MW_SMTP_URL: "smtp://localhost:2525",
    MW_SMTP_FROM: "matchwire <noreply@example.com>",
  };

  async function verifyCandidateSignIn(person: Person): Promise<void> {
    await t.db.insert(candidateAuthUsers).values({
      name: person.name,
      email: `cand-${crypto.randomUUID()}@example.com`,
      emailVerified: true,
      personId: person.id,
    });
  }

  it("rides the default-ON email preference for the verified candidate, and an opt-out drops the email leg while the in_app row still lands", async () => {
    await verifyCandidateSignIn(taro);
    const channels = [inAppChannel, createEmailChannel(() => t.db, SMTP_ENV)];

    const { slot } = await seedConfirmedSlot(25 * HOUR);
    await publishInterviewReminders(t.db, at(2 * HOUR), channels);
    const mailed = await t.db.select().from(emailDeliveries);
    expect(mailed).toHaveLength(1);
    const candidateRows = await t.db
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.kind, "interview_reminder"),
          eq(notificationDeliveries.recipientToken, taro.subjectToken),
        ),
      );
    expect(candidateRows.map((row) => row.channel).sort()).toEqual(["email", "in_app"]);
    // Staff have no candidate sign-in: the email leg never writes for them.
    const staffRows = await t.db
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.kind, "interview_reminder"),
          eq(notificationDeliveries.recipientToken, owner.subjectToken),
        ),
      );
    expect(staffRows.map((row) => row.channel)).toEqual(["in_app"]);

    // Opt out, then reach the second window: no new email row, in_app lands.
    await setNotificationPreference(t.db, {
      personId: taro.id,
      kind: "interview_reminder",
      channel: "email",
      enabled: false,
    });
    const secondWindowMs = 24 * HOUR + 30 * 60 * 1000;
    await publishInterviewReminders(t.db, at(secondWindowMs), channels);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(1);
    expect(await remindedTokens(slot.id, "1h")).toContain(taro.subjectToken);
  });
});
