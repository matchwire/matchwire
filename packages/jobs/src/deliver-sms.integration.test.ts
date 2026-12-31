import {
  candidateAuthUsers,
  createSmsChannel,
  interviewSlots,
  jobs,
  organizations,
  persons,
  publishNotification,
  setNotificationPreference,
  smsDeliveries,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  DELIVER_SMS_MAX_ATTEMPTS,
  NOTIFICATION_EVENT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { sendSms, SmsSendResult } from "@matchwire/sms";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deliverSms } from "./deliver-sms";
import { formatInterviewStartTime } from "./notification-mail-catalog";
import { interviewReminderSms } from "./notification-sms-catalog";

const SMS_ENV = { MW_SMS_PROVIDER: "log" };

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
const startsAt = futureSlotStart(7);

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "sms organization" }).returning(),
  ).id;
});

type SendCall = Parameters<typeof sendSms>[0];

function fakeSend(result: SmsSendResult = { status: "sent", provider: "log" }) {
  const calls: SendCall[] = [];
  const send = (async (input: SendCall) => {
    calls.push(input);
    return result;
  }) as typeof sendSms;
  return { send, calls };
}

function deps(send?: typeof sendSms, attempt = 1) {
  return {
    ...(send && { send }),
    env: SMS_ENV,
    attempt,
    maxAttempts: DELIVER_SMS_MAX_ATTEMPTS,
  };
}

async function seedCandidate(locale = "ja", timeZone: string | null = "Asia/Tokyo") {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        resume,
        locale,
        timeZone,
        phone: "+818012345678",
        phoneContactUse: true,
      })
      .returning(),
  );
  await t.db.insert(candidateAuthUsers).values({
    name: "Taro Candidate",
    email: `cand-${crypto.randomUUID()}@example.com`,
    emailVerified: true,
    personId: person.id,
  });
  return person;
}

async function seedConfirmedSlot(personId: string) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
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
  const applied = await openCandidacyForTest(t.db, { personId, jobId: job.id });
  return first(
    await t.db
      .insert(interviewSlots)
      .values({
        organizationId,
        candidacyId: applied.candidacy.id,
        startsAt,
        status: "confirmed",
        confirmedAt: new Date(),
      })
      .returning(),
  );
}

/** Publish one 1h-window reminder through the SMS channel; return the attempt row. */
async function seedSmsAttempt(recipientToken: string, slotId: string) {
  await publishNotification(
    t.db,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "interview_reminder",
      organizationId,
      recipientToken,
      subject: { kind: "candidacy", ref: crypto.randomUUID() },
      dedupeKey: `interview_reminder:${slotId}:1h`,
      occurredAt: new Date(startsAt.getTime() - 60 * 60 * 1000),
    },
    [createSmsChannel(() => t.db, SMS_ENV)],
  );
  return first(await t.db.select().from(smsDeliveries));
}

async function attemptRow(id: string) {
  return first(await t.db.select().from(smsDeliveries).where(eq(smsDeliveries.id, id)));
}

describe("deliver-sms", () => {
  it("re-reads the slot at send time and texts the localized body to the contact-use number", async () => {
    const person = await seedCandidate("ja", "Asia/Tokyo");
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    const { send, calls } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.to).toBe("+818012345678");
    expect(calls[0]?.purpose).toBe("reminder");
    expect(calls[0]?.personId).toBe(person.id);
    expect(calls[0]?.body).toBe(
      interviewReminderSms(formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja"), "ja"),
    );
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).not.toBeNull();
    expect(after.attempts).toBe(1);
    expect(after.lastError).toBeNull();
  });

  it("keeps the provider's message id on the row — the delivery-status callback's key", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    const { send } = fakeSend({ status: "sent", provider: "twilio", providerMessageId: "SM123" });
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).not.toBeNull();
    expect(after.providerMessageId).toBe("SM123");
    expect(after.providerStatus).toBeNull();
  });

  it("leaves the provider message id NULL for a driver without one (the log driver)", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    const { send } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect((await attemptRow(attempt.id)).providerMessageId).toBeNull();
  });

  it("sends through the real tap on the log driver and bills the spend ledger", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps());
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).not.toBeNull();
    const ledger = await t.db.execute(
      sql`SELECT count FROM sms_spend_ledger WHERE person_id = ${person.id}`,
    );
    expect(ledger.rows).toEqual([{ count: 1 }]);
  });

  it("a slot cancelled since the scan is a fail-closed permanent skip: nothing sent, no throw", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await t.db
      .update(interviewSlots)
      .set({ status: "cancelled" })
      .where(eq(interviewSlots.id, slot.id));
    const { send, calls } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).toBeNull();
    expect(after.lastError).toContain("eligible");
  });

  it("a number removed since enqueue is a fail-closed permanent skip", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await t.db
      .update(persons)
      .set({ phone: null, phoneContactUse: false })
      .where(eq(persons.id, person.id));
    const { send, calls } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    expect((await attemptRow(attempt.id)).lastError).toContain("contact-use");
  });

  it("a contact-use declaration demoted to auth-only is the same skip — the ruling holds at send time", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await t.db.update(persons).set({ phoneContactUse: false }).where(eq(persons.id, person.id));
    const { send, calls } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    expect((await attemptRow(attempt.id)).deliveredAt).toBeNull();
  });

  it("a reminder that the person turned off for SMS after it was queued is not sent", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await setNotificationPreference(t.db, {
      personId: person.id,
      kind: "interview_reminder",
      channel: "sms",
      enabled: false,
    });
    const { send, calls } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).toBeNull();
    expect(after.lastError).toBe("interview_reminder is off for sms at send time");
  });

  it("transient driver trouble records and re-throws while retries remain, and converts on the last attempt", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    const throwing = (async () => {
      throw new Error("socket hang up");
    }) as typeof sendSms;
    await expect(
      deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(throwing, 1)),
    ).rejects.toThrow(/transient sms delivery failure/);
    let after = await attemptRow(attempt.id);
    expect(after.attempts).toBe(1);
    expect(after.deliveredAt).toBeNull();
    await deliverSms(
      t.db,
      { organizationId, smsDeliveryId: attempt.id },
      deps(throwing, DELIVER_SMS_MAX_ATTEMPTS),
    );
    after = await attemptRow(attempt.id);
    expect(after.attempts).toBe(2);
    expect(after.deliveredAt).toBeNull();
  });

  it("a tap refusal (daily limit) is recorded and completes without retry", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await deliverSms(
      t.db,
      { organizationId, smsDeliveryId: attempt.id },
      {
        env: { MW_SMS_PROVIDER: "log", MW_SMS_DAILY_LIMIT_PER_PERSON: "0" },
        attempt: 1,
        maxAttempts: DELIVER_SMS_MAX_ATTEMPTS,
      },
    );
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).toBeNull();
    expect(after.lastError).toBe("refused: daily_limit_exceeded");
  });

  it("masks a destination number echoed by a provider error before it lands in last_error", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    // Twilio's 21408-style refusal quotes the "To" value verbatim.
    const { send } = fakeSend({
      status: "failed",
      band: "permanent",
      detail:
        'Permission to send an SMS has not been enabled for the region indicated by the "To" number: +81 80-1234-5678.',
    });
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    const after = await attemptRow(attempt.id);
    expect(after.deliveredAt).toBeNull();
    expect(after.lastError).toContain("failed: Permission");
    expect(after.lastError).toContain("[number]");
    expect(after.lastError).not.toMatch(/\d{4}/);
  });

  it("a delivered row is an idempotent no-op — a retry never re-sends", async () => {
    const person = await seedCandidate();
    const slot = await seedConfirmedSlot(person.id);
    const attempt = await seedSmsAttempt(person.subjectToken, slot.id);
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps());
    const { send, calls } = fakeSend();
    await deliverSms(t.db, { organizationId, smsDeliveryId: attempt.id }, deps(send));
    expect(calls).toHaveLength(0);
    expect((await attemptRow(attempt.id)).attempts).toBe(1);
  });
});
