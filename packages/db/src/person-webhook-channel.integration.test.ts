import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
  type NotificationKind,
  CANDIDATE_PROFILE_VERSION,
  installNotificationKinds,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishNotification } from "./notifications";
import { createPersonWebhookChannel } from "./person-webhook-channel";
import {
  createPersonWebhookEndpoint,
  updatePersonWebhookEndpoint,
} from "./person-webhook-endpoints";
import {
  notificationDeliveries,
  organizations,
  orgMemberships,
  personWebhookDeliveries,
  persons,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/**
 * Added kinds target staff, so candidate endpoints cannot receive them.
 * This fixture uses an organization as the subject. Install the kind here
 * because the first read fixes the set of notification kinds.
 */
const ADDED_STAFF_KIND = "test_added_staff_kind" as NotificationKind;
installNotificationKinds([
  {
    kind: ADDED_STAFF_KIND,
    workClass: "announcement",
    subjectKind: "organization",
    description: "a kind a test added, about the organization.",
    displayName: { en: "Test", ja: "テスト", "zh-Hans": "测试", "zh-Hant": "測試" },
  },
]);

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
  // truncateAll covers app tables only — drain the queue between tests so
  // the enqueue counts below stay per-test.
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "person channel organization" }).returning(),
  ).id;
});

const channel = () => createPersonWebhookChannel(() => t.db);

async function seedPerson(name = "Taro Candidate") {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

async function seedEndpoint(personId: string, kinds?: NotificationKind[] | null) {
  return await createPersonWebhookEndpoint(t.db, personId, {
    url: `https://hooks.example.com/${crypto.randomUUID().slice(0, 8)}`,
    ...(kinds !== undefined && { kinds }),
  });
}

function personEvent(
  recipientToken: string,
  overrides: Partial<NotificationEvent> = {},
): NotificationEvent {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "candidate",
    kind: "interview_schedule_updated",
    organizationId: organizationId,
    recipientToken,
    subject: { kind: "candidacy", ref: crypto.randomUUID() },
    occurredAt: new Date(),
    ...overrides,
  };
}

async function queuedDeliverJobs(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'notifications:deliver_person_webhook'
        ORDER BY p.id`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>).map((row) => row.payload);
}

async function attemptRows() {
  return await t.db.select().from(personWebhookDeliveries);
}

describe("person-webhook channel recipient pin", () => {
  it("A's event fans out to A's endpoints ONLY — B's endpoint gets zero rows", async () => {
    const personA = await seedPerson("Taro Candidate");
    const personB = await seedPerson("Hana Candidate");
    const a = await seedEndpoint(personA.id);
    await seedEndpoint(personB.id);

    const result = await publishNotification(t.db, personEvent(personA.subjectToken), [channel()]);
    expect(result.status).toBe("published");
    const attempts = await attemptRows();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.endpointId).toBe(a.endpoint.id);

    const capture = await t.db.select().from(notificationDeliveries);
    expect(capture).toHaveLength(1);
    expect(capture[0]?.channel).toBe("person_webhook");
    expect(capture[0]?.recipientToken).toBe(personA.subjectToken);
  });

  it("an unresolvable recipientToken (erased/unknown) never participates: no capture row, no attempt row, no job", async () => {
    const person = await seedPerson();
    await seedEndpoint(person.id);
    const result = await publishNotification(t.db, personEvent(crypto.randomUUID()), [channel()]);
    // The only requested channel opted out — a legitimate no-op publish.
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await attemptRows()).toHaveLength(0);
    expect(await queuedDeliverJobs()).toHaveLength(0);
  });

  it("an endpoint-less person never participates either (no dead capture rows)", async () => {
    const person = await seedPerson();
    const result = await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });
});

describe("person-webhook channel kinds[] gate", () => {
  it("kinds=[X] receives X and not Y; kinds=NULL receives every candidate-receivable kind", async () => {
    const person = await seedPerson();
    const filtered = await seedEndpoint(person.id, ["interview_schedule_updated"]);
    const allKinds = await seedEndpoint(person.id, null);

    // Y (job_published) reaches only the kinds=NULL endpoint.
    await publishNotification(
      t.db,
      personEvent(person.subjectToken, {
        kind: "job_published",
        subject: { kind: "job", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    let attempts = await attemptRows();
    expect(attempts.map((row) => row.endpointId)).toEqual([allKinds.endpoint.id]);

    // X (interview_schedule_updated) reaches both.
    await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    attempts = await attemptRows();
    expect(attempts).toHaveLength(3);
    expect(attempts.filter((row) => row.endpointId === filtered.endpoint.id)).toHaveLength(1);
  });

  it("the update patch.kinds path steers the NEXT fan-out: a valid subset change applies, a null clear restores all kinds", async () => {
    const person = await seedPerson();
    const { endpoint } = await seedEndpoint(person.id, ["interview_schedule_updated"]);

    // Outside the initial filter: no fan-out.
    await publishNotification(
      t.db,
      personEvent(person.subjectToken, {
        kind: "job_published",
        subject: { kind: "job", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await attemptRows()).toHaveLength(0);

    // Patch to a different valid subset — the very next fan-out obeys it.
    await updatePersonWebhookEndpoint(t.db, person.id, {
      endpointId: endpoint.id,
      patch: { kinds: ["job_published"] },
    });
    await publishNotification(
      t.db,
      personEvent(person.subjectToken, {
        kind: "job_published",
        subject: { kind: "job", ref: crypto.randomUUID() },
      }),
      [channel()],
    );
    expect(await attemptRows()).toHaveLength(1);
    // The previously subscribed kind no longer matches.
    await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    expect(await attemptRows()).toHaveLength(1);

    // Clear to null — all candidate-receivable kinds flow again.
    await updatePersonWebhookEndpoint(t.db, person.id, {
      endpointId: endpoint.id,
      patch: { kinds: null },
    });
    await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    expect(await attemptRows()).toHaveLength(2);
  });

  it("a staff-only added kind never reaches a dual-realm person's kinds=NULL endpoint: no capture row, no attempt row, no job", async () => {
    // One persons row holding BOTH a candidate endpoint and a staff
    // membership — the only shape under which a staff ping carries this
    // person's subject token as its recipient.
    const person = await seedPerson();
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: person.id, role: "admin" });
    await seedEndpoint(person.id, null);

    const result = await publishNotification(
      t.db,
      personEvent(person.subjectToken, {
        kind: ADDED_STAFF_KIND,
        // An added kind is addressed to staff; the schema refuses any other side.
        addressedTo: "staff",
        subject: { kind: "organization", ref: organizationId },
      }),
      [channel()],
    );
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await attemptRows()).toHaveLength(0);
    expect(await queuedDeliverJobs()).toHaveLength(0);

    // The same endpoint still receives a candidate-receivable kind.
    await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    expect(await attemptRows()).toHaveLength(1);
    expect(await queuedDeliverJobs()).toHaveLength(1);
  });

  it("deliver mirrors participates: a staff-only kind's capture row fans out to no endpoint", async () => {
    const person = await seedPerson();
    await seedEndpoint(person.id, null);
    const captureRow = first(
      await t.db
        .insert(notificationDeliveries)
        .values({
          provenance: "observed",
          occurredAt: new Date(),
          organizationId,
          recipientToken: person.subjectToken,
          kind: ADDED_STAFF_KIND,
          channel: "person_webhook",
          subjectKind: "organization",
          subjectRef: crypto.randomUUID(),
        })
        .returning(),
    );
    await channel().deliver(captureRow, t.db);
    expect(await attemptRows()).toHaveLength(0);
    expect(await queuedDeliverJobs()).toHaveLength(0);
  });

  it("inactive and auto-disabled endpoints leave the fan-out set", async () => {
    const person = await seedPerson();
    const paused = await seedEndpoint(person.id);
    await updatePersonWebhookEndpoint(t.db, person.id, {
      endpointId: paused.endpoint.id,
      patch: { active: false },
    });
    const tripped = await seedEndpoint(person.id);
    await t.db.execute(
      sql`UPDATE person_webhook_endpoints SET auto_disabled_at = now()
          WHERE id = ${tripped.endpoint.id}`,
    );
    const result = await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    // Every endpoint is out: the channel opts out before any row exists.
    expect(result).toEqual({ status: "published", deliveries: [] });
    expect(await attemptRows()).toHaveLength(0);
  });
});

describe("person-webhook channel fan-out", () => {
  it("a matching publish writes the capture row, ONE attempt row per endpoint, and enqueues in the SAME transaction", async () => {
    const person = await seedPerson();
    await seedEndpoint(person.id);
    await seedEndpoint(person.id);
    const result = await publishNotification(t.db, personEvent(person.subjectToken), [channel()]);
    expect(result.status).toBe("published");

    const capture = await t.db.select().from(notificationDeliveries);
    expect(capture).toHaveLength(1);
    expect(capture[0]?.channel).toBe("person_webhook");

    const attempts = await attemptRows();
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(attempt.status).toBe("pending");
      expect(attempt.notificationDeliveryId).toBe(capture[0]?.id);
    }

    // The queue payload is person-scoped ids-only: the attempt row id alone.
    const queued = await queuedDeliverJobs();
    expect(queued).toHaveLength(2);
    expect(new Set(queued.map((payload) => payload.personWebhookDeliveryId))).toEqual(
      new Set(attempts.map((attempt) => attempt.id)),
    );
    for (const payload of queued) {
      expect(Object.keys(payload)).toEqual(["personWebhookDeliveryId"]);
    }
  });

  it("a dedupe-keyed re-publish is absorbed by the idempotency anchor: no second attempt row, no second job", async () => {
    const person = await seedPerson();
    await seedEndpoint(person.id);
    const event = personEvent(person.subjectToken, { dedupeKey: "person-webhook:fanout:1" });
    expect((await publishNotification(t.db, event, [channel()])).status).toBe("published");
    expect((await publishNotification(t.db, event, [channel()])).status).toBe("deduplicated");
    expect(await attemptRows()).toHaveLength(1);
    expect(await queuedDeliverJobs()).toHaveLength(1);

    // Direct channel re-delivery (the crash-retry path) is idempotent too.
    const [capture] = await t.db.select().from(notificationDeliveries);
    if (capture === undefined) throw new Error("capture row missing");
    await channel().deliver(
      {
        id: capture.id,
        organizationId: capture.organizationId,
        jobId: capture.jobId,
        recipientToken: capture.recipientToken,
        kind: capture.kind,
        channel: capture.channel,
        subjectKind: capture.subjectKind,
        subjectRef: capture.subjectRef,
        occurredAt: capture.occurredAt,
      },
      t.db,
    );
    expect(await attemptRows()).toHaveLength(1);
    expect(await queuedDeliverJobs()).toHaveLength(1);
  });

  it("a recipient erased between participates and deliver is a silent no-op (push posture)", async () => {
    const person = await seedPerson();
    await seedEndpoint(person.id);
    // Build the committed capture row's shape by hand, then hand deliver a
    // record whose recipient no longer resolves.
    const [capture] = await t.db
      .insert(notificationDeliveries)
      .values({
        provenance: "observed",
        occurredAt: new Date(),
        organizationId,
        recipientToken: crypto.randomUUID(),
        kind: "interview_schedule_updated",
        channel: "person_webhook",
        subjectKind: "candidacy",
        subjectRef: crypto.randomUUID(),
        jobId: null,
      })
      .returning();
    if (capture === undefined) throw new Error("capture row missing");
    await channel().deliver(
      {
        id: capture.id,
        organizationId: capture.organizationId,
        jobId: capture.jobId,
        recipientToken: capture.recipientToken,
        kind: capture.kind,
        channel: capture.channel,
        subjectKind: capture.subjectKind,
        subjectRef: capture.subjectRef,
        occurredAt: capture.occurredAt,
      },
      t.db,
    );
    expect(await attemptRows()).toHaveLength(0);
    expect(await queuedDeliverJobs()).toHaveLength(0);
  });

  it("an enqueue failure rolls the attempt row back (same transaction — fail closed)", async () => {
    // A throwaway database keeps the temporary queue-schema drop isolated.
    const iso = await createTestDb();
    try {
      await iso.db.execute(sql`DROP SCHEMA graphile_worker CASCADE`);
      const isoOrganizationId = first(
        await iso.db.insert(organizations).values({ name: "iso organization" }).returning(),
      ).id;
      const person = first(
        await iso.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
      );
      await createPersonWebhookEndpoint(iso.db, person.id, {
        url: "https://hooks.example.com/iso",
      });
      const isoChannel = createPersonWebhookChannel(() => iso.db);
      await expect(
        publishNotification(
          iso.db,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            addressedTo: "candidate",
            kind: "interview_schedule_updated",
            organizationId: isoOrganizationId,
            recipientToken: person.subjectToken,
            subject: { kind: "candidacy", ref: crypto.randomUUID() },
            occurredAt: new Date(),
          },
          [isoChannel],
        ),
      ).rejects.toThrow();
      expect(await iso.db.select().from(personWebhookDeliveries)).toHaveLength(0);
    } finally {
      await iso.drop();
    }
  });
});
