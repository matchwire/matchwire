import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createEmailChannel } from "./email-channel";
import { recordEmailSuppression } from "./email-suppression";
import { setNotificationPreference } from "./notification-preferences";
import { publishNotification } from "./notifications";
import {
  candidateAuthUsers,
  emailDeliveries,
  notificationDeliveries,
  organizations,
  persons,
  staffAuthUsers,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of the email channel's per-recipient participation
 * (SMTP unset / kind outside the catalog / message_received / unverified address / preference
 * OFF all answer false BEFORE any row is written: the silent skip), the
 * same-transaction attempt-row + enqueue pair, and the UNIQUE
 * notification_delivery_id anchor absorbing re-publishes.
 */

const SMTP_ENV = {
  MW_SMTP_URL: "smtp://localhost:2525",
  MW_SMTP_FROM: "matchwire <noreply@example.com>",
};

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let olderOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  // An older organization stands beside the one every event belongs to, so an id taken from
  // "the oldest organization" instead of the event's own shows.
  olderOrganizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "older organization", createdAt: new Date("2020-01-01T00:00:00Z") })
      .returning(),
  ).id;
  organizationId = first(
    await t.db.insert(organizations).values({ name: "email organization" }).returning(),
  ).id;
});

const channel = (env: Record<string, string | undefined> = SMTP_ENV) =>
  createEmailChannel(() => t.db, env);

/** One candidate person, optionally with a (verified) sign-in address. */
async function seedCandidate(
  input: { verified?: boolean; authUser?: boolean } = {},
): Promise<{ personId: string; subjectToken: string; email: string }> {
  const email = `cand-${crypto.randomUUID()}@example.com`;
  const person = first(
    await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
  );
  if (input.authUser !== false) {
    await t.db.insert(candidateAuthUsers).values({
      name: "Taro Candidate",
      email,
      emailVerified: input.verified !== false,
      personId: person.id,
    });
  }
  return { personId: person.id, subjectToken: person.subjectToken, email };
}

/** One staff member: person + (optionally verified) staff seat in the test organization. */
async function seedStaff(
  input: { verified?: boolean } = {},
): Promise<{ personId: string; subjectToken: string; email: string }> {
  const email = `staff-${crypto.randomUUID()}@example.com`;
  const person = first(
    await t.db.insert(persons).values({ name: "Hana Recruiter", resume }).returning(),
  );
  await t.db.insert(staffAuthUsers).values({
    name: "Hana Recruiter",
    email,
    emailVerified: input.verified !== false,
    personId: person.id,
    organizationId,
  });
  return { personId: person.id, subjectToken: person.subjectToken, email };
}

function conversationEvent(recipientToken: string, overrides: Partial<NotificationEvent> = {}) {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "candidate",
    kind: "interview_schedule_updated",
    organizationId: organizationId,
    recipientToken,
    subject: { kind: "candidacy", ref: crypto.randomUUID() },
    occurredAt: new Date(),
    ...overrides,
  } satisfies NotificationEvent;
}

function sharingRequest(recipientToken: string, jobId = crypto.randomUUID()) {
  return conversationEvent(recipientToken, {
    kind: "material_request_received",
    subject: { kind: "job", ref: jobId },
    dedupeKey: `material_request:${crypto.randomUUID()}`,
  });
}

async function queuedEmailJobs(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'notifications:deliver_email'
        ORDER BY p.id`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>).map((row) => row.payload);
}

describe("email channel participation", () => {
  it("delivers to a verified, preference-ON candidate: delivery row + attempt row + job in one publish", async () => {
    const candidate = await seedCandidate();
    const result = await publishNotification(t.db, conversationEvent(candidate.subjectToken), [
      channel(),
    ]);
    expect(result.status).toBe("published");
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.channel).toBe("email");
    const attempts = await t.db.select().from(emailDeliveries);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.notificationDeliveryId).toBe(deliveries[0]?.id);
    // No address column exists to leak — structural, but pin the shape.
    expect(Object.keys(attempts[0] ?? {})).not.toContain("email");
    const jobs = await queuedEmailJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toEqual({ organizationId, emailDeliveryId: attempts[0]?.id });
  });

  it("SMTP unset ⇒ silent skip: NO delivery row, NO attempt row, NO job", async () => {
    const candidate = await seedCandidate();
    const result = await publishNotification(t.db, conversationEvent(candidate.subjectToken), [
      channel({ MW_SMTP_URL: undefined, MW_SMTP_FROM: undefined }),
    ]);
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    await publishNotification(t.db, sharingRequest(candidate.subjectToken), [
      channel({ MW_SMTP_URL: undefined, MW_SMTP_FROM: undefined }),
    ]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await queuedEmailJobs()).toHaveLength(0);
  });

  it("preference OFF ⇒ zero rows", async () => {
    const candidate = await seedCandidate();
    await setNotificationPreference(t.db, {
      personId: candidate.personId,
      kind: "interview_schedule_updated",
      channel: "email",
      enabled: false,
    });
    await publishNotification(t.db, conversationEvent(candidate.subjectToken), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
  });

  it("unverified address ⇒ zero rows; missing auth user ⇒ zero rows", async () => {
    const unverified = await seedCandidate({ verified: false });
    await publishNotification(t.db, conversationEvent(unverified.subjectToken), [channel()]);
    await publishNotification(t.db, sharingRequest(unverified.subjectToken), [channel()]);
    const authless = await seedCandidate({ authUser: false });
    await publishNotification(t.db, conversationEvent(authless.subjectToken), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    expect(await queuedEmailJobs()).toHaveLength(0);
  });

  it("bounce or complaint suppression prevents delivery row creation (AC12)", async () => {
    const candidate = await seedCandidate();
    await recordEmailSuppression(t.db, {
      // The ledger normalizes — the mixed-case report still blocks.
      email: candidate.email.toUpperCase(),
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date(),
    });
    await publishNotification(t.db, sharingRequest(candidate.subjectToken), [channel()]);
    await publishNotification(t.db, conversationEvent(candidate.subjectToken), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    expect(await queuedEmailJobs()).toHaveLength(0);
  });

  it("message_received never participates immediately because the digest owns it", async () => {
    const candidate = await seedCandidate();
    await publishNotification(
      t.db,
      conversationEvent(candidate.subjectToken, {
        kind: "message_received",
        subject: { kind: "thread", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
  });

  it("the confirmation nudge never participates — this channel cannot address its reader", async () => {
    const candidate = await seedCandidate();
    await publishNotification(
      t.db,
      conversationEvent(candidate.subjectToken, {
        kind: "interview_slot_confirmation_nudge",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
  });

  it("a kind outside the preference catalog never participates (employer kinds ride nothing)", async () => {
    const candidate = await seedCandidate();
    await publishNotification(
      t.db,
      conversationEvent(candidate.subjectToken, {
        kind: "job_published",
        subject: { kind: "job", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
  });
});

describe("staff realm participation", () => {
  const staffEvent = (recipientToken: string, overrides: Partial<NotificationEvent> = {}) =>
    conversationEvent(recipientToken, {
      addressedTo: "staff",
      // A staff settings row whose subject is a candidacy.
      kind: "candidacy_advance_pending",
      subject: { kind: "candidacy", ref: crypto.randomUUID() },
      ...overrides,
    });

  it("delivers a staff-row kind to a verified staff seat: delivery row + attempt row + job", async () => {
    const staff = await seedStaff();
    const result = await publishNotification(t.db, staffEvent(staff.subjectToken), [channel()]);
    expect(result.status).toBe("published");
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.channel).toBe("email");
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(1);
    expect(await queuedEmailJobs()).toHaveLength(1);
  });

  it("unverified staff seat / preference OFF / suppressed staff address ⇒ zero rows (the candidate silent-skip, realm-symmetric)", async () => {
    const unverified = await seedStaff({ verified: false });
    await publishNotification(t.db, staffEvent(unverified.subjectToken), [channel()]);

    const optedOut = await seedStaff();
    await setNotificationPreference(t.db, {
      personId: optedOut.personId,
      kind: "candidacy_advance_pending",
      channel: "email",
      enabled: false,
    });
    await publishNotification(t.db, staffEvent(optedOut.subjectToken), [channel()]);

    const suppressed = await seedStaff();
    await recordEmailSuppression(t.db, {
      email: suppressed.email,
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date(),
    });
    await publishNotification(t.db, staffEvent(suppressed.subjectToken), [channel()]);

    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
    expect(await queuedEmailJobs()).toHaveLength(0);
  });

  it("a notice never falls to the sign-in at another organization: unverified, suppressed or absent at its own ⇒ zero rows", async () => {
    const withOlderSignIn = async (personId: string) => {
      await t.db.insert(staffAuthUsers).values({
        name: "Hana Recruiter",
        email: `older-${crypto.randomUUID()}@example.com`,
        emailVerified: true,
        personId,
        organizationId: olderOrganizationId,
        createdAt: new Date("2020-01-01T00:00:00Z"),
      });
    };
    const unverified = await seedStaff({ verified: false });
    const suppressed = await seedStaff();
    await recordEmailSuppression(t.db, {
      email: suppressed.email,
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date(),
    });
    const absent = await seedStaff();
    await t.db.delete(staffAuthUsers).where(eq(staffAuthUsers.personId, absent.personId));
    for (const person of [unverified, suppressed, absent]) {
      await withOlderSignIn(person.personId);
      await publishNotification(t.db, staffEvent(person.subjectToken), [channel()]);
    }
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await queuedEmailJobs()).toHaveLength(0);
  });

  it("a folded kind obeys the interview_schedule_updated ROW's email switch (AC2)", async () => {
    const staff = await seedStaff();
    await setNotificationPreference(t.db, {
      personId: staff.personId,
      kind: "interview_schedule_updated",
      channel: "email",
      enabled: false,
    });
    await publishNotification(
      t.db,
      staffEvent(staff.subjectToken, {
        kind: "interview_slot_responded",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

    await setNotificationPreference(t.db, {
      personId: staff.personId,
      kind: "interview_schedule_updated",
      channel: "email",
      enabled: true,
    });
    await publishNotification(
      t.db,
      staffEvent(staff.subjectToken, {
        kind: "interview_slot_confirmation_nudge",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.kind).toBe("interview_slot_confirmation_nudge");
  });

  it("evaluation_reminder obeys the evaluation_requested ROW's email switch", async () => {
    const staff = await seedStaff();
    await setNotificationPreference(t.db, {
      personId: staff.personId,
      kind: "evaluation_requested",
      channel: "email",
      enabled: false,
    });
    await publishNotification(
      t.db,
      staffEvent(staff.subjectToken, {
        kind: "evaluation_reminder",
        subject: { kind: "job", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

    await setNotificationPreference(t.db, {
      personId: staff.personId,
      kind: "evaluation_requested",
      channel: "email",
      enabled: true,
    });
    await publishNotification(
      t.db,
      staffEvent(staff.subjectToken, {
        kind: "evaluation_reminder",
        subject: { kind: "job", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.kind).toBe("evaluation_reminder");
  });

  it("interview_debrief_reminder obeys the interview_completed ROW's email switch", async () => {
    const candidate = await seedCandidate();
    await setNotificationPreference(t.db, {
      personId: candidate.personId,
      kind: "interview_completed",
      channel: "email",
      enabled: false,
    });
    await publishNotification(
      t.db,
      conversationEvent(candidate.subjectToken, {
        kind: "interview_debrief_reminder",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

    await setNotificationPreference(t.db, {
      personId: candidate.personId,
      kind: "interview_completed",
      channel: "email",
      enabled: true,
    });
    await publishNotification(
      t.db,
      conversationEvent(candidate.subjectToken, {
        kind: "interview_debrief_reminder",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.kind).toBe("interview_debrief_reminder");
  });

  it("a shared kind resolves candidate→staff: a staff-only person receives interview_completed by their staff seat", async () => {
    const staff = await seedStaff();
    await publishNotification(
      t.db,
      staffEvent(staff.subjectToken, {
        kind: "interview_completed",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
  });

  it("a staff-only kind never resolves a candidate-only recipient (the legacy zero-row shape holds)", async () => {
    const candidate = await seedCandidate();
    await publishNotification(t.db, staffEvent(candidate.subjectToken), [channel()]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(0);
  });
});

describe("email dedupe and idempotency", () => {
  it("queues each sharing request for one job once and respects the email switch", async () => {
    const { personId, subjectToken } = await seedCandidate();
    const jobId = crypto.randomUUID();
    const event = sharingRequest(subjectToken, jobId);
    const publish = (request: NotificationEvent) => publishNotification(t.db, request, [channel()]);
    await publish(event);
    expect((await publish(event)).status).toBe("deduplicated");
    await publish(sharingRequest(subjectToken, jobId));
    await setNotificationPreference(t.db, {
      personId,
      kind: "material_request_received",
      channel: "email",
      enabled: false,
    });
    expect(await publish(sharingRequest(subjectToken, jobId))).toEqual({
      status: "published",
      deliveries: [],
    });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(2);
    expect(await queuedEmailJobs()).toHaveLength(2);
  });

  it("re-publishing the same dedupeKey adds NO second attempt row and NO second job", async () => {
    const candidate = await seedCandidate();
    const event = conversationEvent(candidate.subjectToken, { dedupeKey: "scout:1" });
    const firstResult = await publishNotification(t.db, event, [channel()]);
    expect(firstResult.status).toBe("published");
    const again = await publishNotification(t.db, event, [channel()]);
    // The delivery row dedupes per channel; the re-dispatch path re-invokes
    // deliver, whose UNIQUE anchor absorbs it.
    expect(again.status).toBe("deduplicated");
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
    expect(await t.db.select().from(emailDeliveries)).toHaveLength(1);
    expect(await queuedEmailJobs()).toHaveLength(1);
  });
});
