import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  type NotificationDeliveryRecord,
  type NotificationEvent,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import {
  listNotificationDeliveriesPage,
  pollNotificationEvents,
  publishNotification,
} from "./notifications";
import {
  candidacies,
  consentRecords,
  disclosureEvents,
  notificationDedupe,
  notificationDeliveries,
  organizations,
  persons,
  requisitions,
  threads,
} from "./schema";
import { createTestDb, first, seedJob, type TestDb, truncateAll } from "./testing/harness";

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

let t: TestDb;
let recipientOrganizationId: string;
let ownerOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  recipientOrganizationId = first(
    await t.db.insert(organizations).values({ name: "recipient organization" }).returning(),
  ).id;
  ownerOrganizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
});

/** A valid same-organization person-subject event; override per test. */
function personEvent(overrides: Partial<NotificationEvent> = {}): NotificationEvent {
  return {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "staff",
    kind: "new_candidate",
    organizationId: recipientOrganizationId,
    recipientToken: crypto.randomUUID(),
    subject: {
      kind: "person",
      ref: crypto.randomUUID(),
      ownerOrganizationId: recipientOrganizationId,
    },
    occurredAt: new Date(),
    ...overrides,
  };
}

/** A recording fake channel (in_app-shaped). */
function fakeChannel(name: "in_app" = "in_app") {
  const delivered: NotificationDeliveryRecord[] = [];
  const channel: NotificationChannel = {
    name,
    deliver: async (delivery) => {
      delivered.push(delivery);
    },
  };
  return { channel, delivered };
}

describe("table structure (schema metadata)", () => {
  it("the delivery log exists with the specified columns — and NO payload column", async () => {
    const expected: Record<string, string[]> = {
      notification_deliveries: [
        "id",
        "provenance",
        "occurred_at",
        "created_at",
        "organization_id",
        "recipient_token",
        // The side the publisher stated: a role, never who the recipient is.
        "addressed_to",
        "kind",
        "channel",
        "subject_kind",
        "subject_ref",
        "dedupe_key",
        "job_id",
        // The seat an organization-subject event names — ids, beside the
        // job axis and never in it. Still no payload column.
        "seat_job_id",
        "seat_agreement_id",
      ],
    };
    for (const [table, columns] of Object.entries(expected)) {
      const result = await t.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}
      `);
      const actual = result.rows.map((r) => (r as { column_name: string }).column_name).sort();
      // The exact column set IS the no-payload lock: no payload/body/content.
      expect(actual, table).toEqual([...columns].sort());
    }
  });

  it("FK delete rules: deliveries have NO FK to persons and none to disclosure_events", async () => {
    const rules = await t.db.execute(sql`
      SELECT tc.table_name, kcu.column_name, rc.delete_rule, ccu.table_name AS target
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.referential_constraints rc
        ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name = 'notification_deliveries'
    `);
    const byKey = new Map(
      rules.rows.map((r) => {
        const row = r as {
          table_name: string;
          column_name: string;
          delete_rule: string;
          target: string;
        };
        return [
          `${row.table_name}.${row.column_name}`,
          { rule: row.delete_rule, target: row.target },
        ];
      }),
    );
    expect(byKey.get("notification_deliveries.disclosure_event_id")).toBeUndefined();
    // No FK to persons from the delivery log (erasure unlinkability).
    for (const key of byKey.keys()) {
      if (key.startsWith("notification_deliveries.")) {
        expect(byKey.get(key)?.target).not.toBe("persons");
      }
    }
  });

  it("uses the notification_dedupe composite primary key as the lock and a non-unique delivery lookup index", async () => {
    // The partitioned parent cannot carry a partial UNIQUE on these columns (it would have to
    // include occurred_at, weakening dedupe to month scope), so the notification_dedupe ledger's PK
    // is the lock, and the delivery table has a plain partial index for the fast-path SELECT.
    const lookup = await t.db.execute(sql`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'notification_deliveries'
        AND indexname = 'notification_deliveries_dedupe_lookup_idx'
    `);
    const def = (first(lookup.rows) as { indexdef: string }).indexdef;
    expect(def).not.toContain("UNIQUE");
    expect(def).toContain("recipient_token, kind, channel, dedupe_key");
    expect(def).toMatch(/WHERE.*dedupe_key IS NOT NULL/);
    // The ledger's PK is the global unique on exactly the same four columns.
    const pk = await t.db.execute(sql`
      SELECT a.attname AS column_name
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE c.relname = 'notification_dedupe' AND i.indisprimary
      ORDER BY k.ord
    `);
    expect(pk.rows.map((r) => (r as { column_name: string }).column_name)).toEqual([
      "recipient_token",
      "kind",
      "channel",
      "dedupe_key",
    ]);
    // No inbound FK references the partitioned delivery parent: the attempt
    // tables hold opaque refs (the candidacy_id pattern).
    const inbound = await t.db.execute(sql`
      SELECT DISTINCT tc.table_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND ccu.table_name = 'notification_deliveries'
    `);
    expect(inbound.rows).toHaveLength(0);
  });
});

describe("append-only vs mutable", () => {
  it("notification_deliveries raises on UPDATE and DELETE (forbid_mutation); TRUNCATE works", async () => {
    await publishNotification(t.db, personEvent());
    await expectDbError(
      t.db.execute(sql.raw(`UPDATE notification_deliveries SET provenance = 'inferred'`)),
      /append-only/,
      "notification_deliveries UPDATE",
    );
    await expectDbError(
      t.db.execute(sql.raw("DELETE FROM notification_deliveries")),
      /append-only/,
      "notification_deliveries DELETE",
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);

    // TRUNCATE stays allowed, because truncateAll resets the tables between tests.
    await truncateAll(t.db);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("forbids notification_dedupe updates and deletes because removing a lock would redeliver", async () => {
    await publishNotification(t.db, personEvent({ dedupeKey: "immutable:1" }));
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);
    await expectDbError(
      t.db.execute(sql.raw(`UPDATE notification_dedupe SET dedupe_key = 'rewritten'`)),
      /append-only/,
      "notification_dedupe UPDATE",
    );
    await expectDbError(
      t.db.execute(sql.raw("DELETE FROM notification_dedupe")),
      /append-only/,
      "notification_dedupe DELETE",
    );
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);
  });
});

describe("erasure behavior", () => {
  it("deletePerson leaves the delivery rows standing, unlinkably", async () => {
    const person = first(
      await t.db.insert(persons).values({ name: "Erase Me", resume }).returning(),
    );
    await publishNotification(t.db, personEvent({ recipientToken: person.subjectToken }));

    await deletePerson(t.db, person.id);

    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    const resolved = await t.db
      .select()
      .from(persons)
      .where(eq(persons.subjectToken, first(deliveries).recipientToken));
    expect(resolved).toHaveLength(0);
  });
});

describe("publishNotification (the seam)", () => {
  /** Insert one consent event for `(personToken → recipientOrganizationId)`. */
  async function insertConsent(
    personToken: string,
    kind: "granted" | "withdrawn",
    occurredAt: Date,
  ) {
    return first(
      await t.db
        .insert(consentRecords)
        .values({
          provenance: "provided",
          occurredAt,
          personToken,
          granteeOrganizationId: recipientOrganizationId,
          kind,
          level: kind === "granted" ? "anonymous" : null,
        })
        .returning(),
    );
  }

  it("same-organization person subject: one in_app delivery row, no disclosure_events row", async () => {
    const result = await publishNotification(t.db, personEvent());
    expect(result.status).toBe("published");

    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).channel).toBe("in_app");
    expect(first(deliveries).kind).toBe("new_candidate");
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("the delivery row carries the event's organization — every channel, and a cross-organization publish attributes to the recipient side", async () => {
    const { channel: second } = fakeChannel();
    const webhookShaped: NotificationChannel = { ...second, name: "webhook" };
    const result = await publishNotification(t.db, personEvent(), [second, webhookShaped]);
    expect(result.status).toBe("published");
    const rows = await t.db.select().from(notificationDeliveries);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.organizationId).toBe(recipientOrganizationId);

    // A disclosed cross-organization publish is attributed to the organization
    // the notification belongs to — the same value the gate read as viewer,
    // never the subject's owning organization.
    const personToken = crypto.randomUUID();
    await insertConsent(personToken, "granted", new Date("2026-07-01"));
    const crossed = await publishNotification(
      t.db,
      personEvent({
        subject: { kind: "person", ref: personToken, ownerOrganizationId },
        dedupeKey: "cross",
      }),
    );
    expect(crossed.status).toBe("published");
    const crossedRows = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.dedupeKey === "cross",
    );
    expect(crossedRows).toHaveLength(1);
    expect(first(crossedRows).organizationId).toBe(recipientOrganizationId);
    // The crossing is gated by consent_records; no receipt row is written.
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("cross-organization, no grant: zero delivery rows, zero disclosure events, no throw, suppressed", async () => {
    const result = await publishNotification(
      t.db,
      personEvent({
        subject: {
          kind: "person",
          ref: crypto.randomUUID(),
          ownerOrganizationId: ownerOrganizationId,
        },
      }),
    );
    expect(result).toEqual({ status: "suppressed" });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("cross-organization with an anonymous grant: the delivery lands and no disclosure_events row is written; withdrawal re-suppresses", async () => {
    const personToken = crypto.randomUUID();
    await insertConsent(personToken, "granted", new Date("2026-07-01"));

    const event = personEvent({
      subject: { kind: "person", ref: personToken, ownerOrganizationId: ownerOrganizationId },
    });
    const result = await publishNotification(t.db, event);
    expect(result.status).toBe("published");

    // The crossing is decided by canDisclose over consent_records; the
    // consent stream is its record, and disclosure_events carries material
    // disclosures only — no whole-profile receipt row.
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
    const delivery = first(await t.db.select().from(notificationDeliveries));
    expect(delivery.organizationId).toBe(recipientOrganizationId);

    // Withdrawal is a NEW event; the same publish is suppressed again.
    await insertConsent(personToken, "withdrawn", new Date("2026-07-02"));
    const after = await publishNotification(t.db, event);
    expect(after).toEqual({ status: "suppressed" });
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("non-gated kinds deliver with zero consent_records seeded and write no disclosure event", async () => {
    const nonGated: NotificationEvent[] = [
      personEvent({
        kind: "profile_view",
        subject: { kind: "organization", ref: ownerOrganizationId },
      }),
      personEvent({
        kind: "proposal_received",
        subject: {
          kind: "organization",
          ref: ownerOrganizationId,
          seat: { kind: "job", ref: crypto.randomUUID() },
        },
      }),
      personEvent({
        kind: "interview_schedule_updated",
        subject: { kind: "candidacy", ref: crypto.randomUUID() },
      }),
    ];
    for (const event of nonGated) {
      const result = await publishNotification(t.db, event);
      expect(result.status, event.kind).toBe("published");
    }
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(3);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("idempotency: the same event with a dedupeKey publishes once; without one, twice", async () => {
    const rowsFor = (recipientToken: string) =>
      t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.recipientToken, recipientToken));

    const keyed = personEvent({ dedupeKey: "sub-1:token-1:1" });
    expect((await publishNotification(t.db, keyed)).status).toBe("published");
    // The lock-ledger row is written in the same publish…
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);
    expect((await publishNotification(t.db, keyed)).status).toBe("deduplicated");
    expect(await rowsFor(keyed.recipientToken)).toHaveLength(1);
    // … and the deduplicated re-publish added nothing to it.
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);

    const unkeyed = personEvent();
    expect((await publishNotification(t.db, unkeyed)).status).toBe("published");
    expect((await publishNotification(t.db, unkeyed)).status).toBe("published");
    expect(await rowsFor(unkeyed.recipientToken)).toHaveLength(2);
    // A key-less publish never touches the ledger.
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);
  });

  it("concurrent dedupe-keyed publishes never strand a disclosure event (lost race rolls back)", async () => {
    const personToken = crypto.randomUUID();
    await insertConsent(personToken, "granted", new Date("2026-07-01"));
    const event = personEvent({
      subject: { kind: "person", ref: personToken, ownerOrganizationId: ownerOrganizationId },
      dedupeKey: "race:token:1",
    });

    // Many racing publishes of the same event: exactly one may win; every
    // loser must leave NOTHING behind — disclosure_events is append-only, so
    // a stranded row could never be cleaned up.
    const results = await Promise.all(
      Array.from({ length: 8 }, () => publishNotification(t.db, event)),
    );
    expect(results.filter((r) => r.status === "published")).toHaveLength(1);
    expect(results.filter((r) => r.status === "deduplicated")).toHaveLength(7);

    const deliveries = await t.db.select().from(notificationDeliveries);
    const disclosures = await t.db.select().from(disclosureEvents);
    expect(deliveries).toHaveLength(1);
    expect(disclosures).toHaveLength(0);
    // The lock and delivery move in one transaction; every losing race rolls
    // its ledger insert back too, leaving exactly one row.
    expect(await t.db.select().from(notificationDedupe)).toHaveLength(1);
  });

  it("stores the side the event states on every row it inserts, one per channel, and hands it to the channel", async () => {
    const inApp = fakeChannel();
    const webhookShaped: NotificationChannel = { ...fakeChannel().channel, name: "webhook" };
    const toStaff = personEvent({ addressedTo: "staff", dedupeKey: "side:staff" });
    // The same kind, subject and organization, addressed to the other side:
    // nothing but the event's own field tells the two publishes apart.
    const toCandidate = personEvent({
      kind: "mutual_interest",
      addressedTo: "candidate",
      dedupeKey: "side:candidate",
    });
    const toStaffOfSameKind = personEvent({
      kind: "mutual_interest",
      addressedTo: "staff",
      dedupeKey: "side:staff:same-kind",
    });
    for (const event of [toStaff, toCandidate, toStaffOfSameKind]) {
      const result = await publishNotification(t.db, event, [inApp.channel, webhookShaped]);
      expect(result.status).toBe("published");
    }
    const rows = await t.db.select().from(notificationDeliveries);
    const stored = (dedupeKey: string) =>
      rows
        .filter((row) => row.dedupeKey === dedupeKey)
        .map((row) => [row.channel, row.addressedTo])
        .sort();
    expect(stored("side:staff")).toEqual([
      ["in_app", "staff"],
      ["webhook", "staff"],
    ]);
    expect(stored("side:candidate")).toEqual([
      ["in_app", "candidate"],
      ["webhook", "candidate"],
    ]);
    expect(stored("side:staff:same-kind")).toEqual([
      ["in_app", "staff"],
      ["webhook", "staff"],
    ]);
    expect(inApp.delivered.map((delivery) => delivery.addressedTo)).toEqual([
      "staff",
      "candidate",
      "staff",
    ]);
    // A page of the log returns what the row holds.
    const page = await listNotificationDeliveriesPage(t.db, { limit: 10, channel: "in_app" });
    expect(page.entries.map((entry) => [entry.dedupeKey, entry.addressedTo]).sort()).toEqual([
      ["side:candidate", "candidate"],
      ["side:staff", "staff"],
      ["side:staff:same-kind", "staff"],
    ]);
  });

  it("the column admits the two sides and NULL, and nothing else", async () => {
    const insert = (addressedTo: string | null) =>
      t.db.execute(sql`
        INSERT INTO notification_deliveries
          (provenance, occurred_at, organization_id, recipient_token, addressed_to, kind, channel, subject_kind, subject_ref)
        VALUES
          ('observed', now(), ${recipientOrganizationId}, ${crypto.randomUUID()}, ${addressedTo}, 'job_published', 'in_app', 'job', ${crypto.randomUUID()})
      `);
    await insert("candidate");
    await insert("staff");
    // A row published before the side was recorded.
    await insert(null);
    for (const outside of ["employer", "organization", ""]) {
      await expectDbError(
        insert(outside),
        /violates check constraint "notification_deliveries_addressed_to_check"/,
        outside,
      );
    }
    const page = await listNotificationDeliveriesPage(t.db, { limit: 10 });
    expect(page.entries).toHaveLength(3);
    expect(new Set(page.entries.map((entry) => entry.addressedTo))).toEqual(
      new Set(["candidate", "staff", null]),
    );
  });

  it("fans out a dedupe-keyed publish to two channels and deduplicates each channel", async () => {
    // Use a lightweight webhook-shaped fake to isolate the per-channel
    // dedupe behavior.
    const inApp = fakeChannel();
    const delivered: string[] = [];
    const webhook: NotificationChannel = {
      name: "webhook" as NotificationChannel["name"],
      deliver: async (delivery) => {
        delivered.push(delivery.id);
      },
    };
    const event = personEvent({ dedupeKey: "multi:1" });

    // Both channels write their row in ONE publish…
    const both = await publishNotification(t.db, event, [inApp.channel, webhook]);
    expect(both.status).toBe("published");
    const rows = await t.db.select().from(notificationDeliveries);
    expect(rows.map((row) => row.channel).sort()).toEqual(["in_app", "webhook"]);
    expect(inApp.delivered).toHaveLength(1);
    expect(delivered).toHaveLength(1);

    // …a full re-publish is deduplicated with nothing new…
    expect((await publishNotification(t.db, event, [inApp.channel, webhook])).status).toBe(
      "deduplicated",
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);

    // …and a publish where only ONE channel is outstanding writes exactly
    // that channel's row (the already-delivered channel never re-dispatches).
    const partialEvent = personEvent({ dedupeKey: "multi:2" });
    await publishNotification(t.db, partialEvent, [inApp.channel]);
    const partial = await publishNotification(t.db, partialEvent, [inApp.channel, webhook]);
    expect(partial.status).toBe("published");
    if (partial.status === "published") {
      expect(partial.deliveries.map((row) => row.channel)).toEqual(["webhook"]);
    }
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(4);
  });

  it("invalid events throw and write nothing", async () => {
    // Unknown kind (Zod gate).
    await expect(
      publishNotification(t.db, {
        ...personEvent(),
        kind: "digest",
      } as unknown as NotificationEvent),
    ).rejects.toThrow();
    // Person subject without ownerOrganizationId (the iff refinement).
    await expect(
      publishNotification(
        t.db,
        personEvent({
          subject: { kind: "person", ref: crypto.randomUUID() },
        }),
      ),
    ).rejects.toThrow();
    // A kind no module added in this process: the same Zod gate.
    await expect(
      publishNotification(t.db, {
        ...personEvent(),
        kind: "test_added_kind",
        subject: { kind: "job", ref: crypto.randomUUID() },
      } as unknown as NotificationEvent),
    ).rejects.toThrow();
    // Subject kind contradicting the kind's spec.
    await expect(
      publishNotification(
        t.db,
        personEvent({
          kind: "profile_view",
          subject: {
            kind: "person",
            ref: crypto.randomUUID(),
            ownerOrganizationId: ownerOrganizationId,
          },
        }),
      ),
    ).rejects.toThrow(/requires a organization subject/);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("channel dispatch: a fake channel receives the persisted row; a throwing channel leaves the row committed and surfaces the error", async () => {
    const { channel, delivered } = fakeChannel();
    const result = await publishNotification(t.db, personEvent(), [channel]);
    expect(result.status).toBe("published");
    expect(delivered).toHaveLength(1);
    expect(first(delivered).id).toBe(first(await t.db.select().from(notificationDeliveries)).id);

    const throwing: NotificationChannel = {
      name: "in_app",
      deliver: async () => {
        throw new Error("channel down");
      },
    };
    const failedEvent = personEvent();
    await expect(publishNotification(t.db, failedEvent, [throwing])).rejects.toThrow(
      /channel down/,
    );
    // Row-first: the delivery row is the fact of the send decision.
    expect(
      await t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.recipientToken, failedEvent.recipientToken)),
    ).toHaveLength(1);
  });
});

describe("listNotificationDeliveriesPage", () => {
  /** The rows below point at no job, chat or seat: every staff reader is served them. */
  const NOBODY = { personId: null };
  /** Publish one non-gated delivery at a controlled instant. */
  async function seedDelivery(input: {
    occurredAt: Date;
    kind?: "proposal_received" | "profile_view";
    recipientToken?: string;
    organizationId?: string;
  }): Promise<void> {
    const result = await publishNotification(
      t.db,
      personEvent({
        kind: input.kind ?? "profile_view",
        organizationId: input.organizationId ?? recipientOrganizationId,
        recipientToken: input.recipientToken ?? crypto.randomUUID(),
        subject: {
          kind: "organization",
          ref: ownerOrganizationId,
          // A proposal names its seat; the reads that seed one take no staff reader.
          ...(input.kind === "proposal_received" && {
            seat: { kind: "job" as const, ref: crypto.randomUUID() },
          }),
        },
        occurredAt: input.occurredAt,
      }),
    );
    expect(result.status).toBe("published");
  }

  it("keyset pages advance (occurred_at DESC, id DESC) with no duplicates or gaps; null nextCursor on the final page", async () => {
    // 5 distinct instants plus 4 sharing the NEWEST instant: with limit 3
    // the first page boundary falls INSIDE the tie, so the continuation
    // must compare ids — a predicate on occurred_at alone would duplicate
    // or skip the remaining tied row.
    const base = new Date("2026-07-01T00:00:00Z");
    for (let i = 0; i < 5; i += 1) {
      await seedDelivery({ occurredAt: new Date(base.getTime() + i * 60_000) });
    }
    const tied = new Date(base.getTime() + 5 * 60_000);
    for (let i = 0; i < 4; i += 1) {
      await seedDelivery({ occurredAt: tied });
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    for (;;) {
      const page = await listNotificationDeliveriesPage(t.db, {
        limit: 3,
        ...(cursor !== undefined && { cursor }),
      });
      pageCount += 1;
      for (const entry of page.entries) seen.push(entry.id);
      // Newest-first within every page.
      const times = page.entries.map((e) => e.occurredAt.getTime());
      expect(times).toEqual([...times].sort((a, b) => b - a));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(pageCount).toBe(3);
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9);
  });

  it("kind / since / recipientToken / channel filters are SQL predicates", async () => {
    const early = new Date("2026-07-01T00:00:00Z");
    const late = new Date("2026-07-02T00:00:00Z");
    const mine = crypto.randomUUID();
    await seedDelivery({ occurredAt: early, kind: "proposal_received", recipientToken: mine });
    await seedDelivery({ occurredAt: late, kind: "profile_view", recipientToken: mine });
    await seedDelivery({ occurredAt: late, kind: "proposal_received" });

    const byKind = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      kind: "profile_view",
    });
    expect(byKind.entries).toHaveLength(1);
    expect(byKind.entries[0]?.kind).toBe("profile_view");

    const bySince = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      since: late,
    });
    expect(bySince.entries).toHaveLength(2);
    for (const entry of bySince.entries) {
      expect(entry.occurredAt.getTime()).toBeGreaterThanOrEqual(late.getTime());
    }

    const byRecipient = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      recipientToken: mine,
    });
    expect(byRecipient.entries).toHaveLength(2);

    const byChannel = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      channel: "in_app",
    });
    expect(byChannel.entries).toHaveLength(3);
  });

  it("leaves out a row whose kind this process does not know, and the page still fills and continues", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 6, 1, 0, minute));
    // A removed kind on both sides of the first page's boundary, and as the oldest row.
    const stored = [
      { kind: "approval_pending", minute: 6 },
      { kind: "profile_view", minute: 5 },
      { kind: "approval_decided", minute: 4 },
      { kind: "profile_view", minute: 3 },
      { kind: "kind_of_an_unloaded_module", minute: 2 },
      { kind: "profile_view", minute: 1 },
      { kind: "approval_pending", minute: 0 },
    ];
    for (const { kind, minute } of stored) {
      // Plain SQL, because the publish seam refuses a kind outside the vocabulary.
      await t.db.execute(sql`
        INSERT INTO notification_deliveries
          (provenance, occurred_at, organization_id, recipient_token, addressed_to, kind, channel, subject_kind, subject_ref)
        VALUES
          ('observed', ${at(minute).toISOString()}, ${recipientOrganizationId}, ${crypto.randomUUID()}, 'staff', ${kind}, 'in_app', 'organization', ${ownerOrganizationId})
      `);
    }
    for (const axis of [{}, { organizationId: recipientOrganizationId, reader: NOBODY }]) {
      const firstPage = await listNotificationDeliveriesPage(t.db, { limit: 2, ...axis });
      expect(firstPage.entries.map(({ occurredAt }) => occurredAt)).toEqual([at(5), at(3)]);
      const { nextCursor } = firstPage;
      if (nextCursor === null) throw new Error("the first page ended the log");
      const lastPage = await listNotificationDeliveriesPage(t.db, {
        limit: 2,
        cursor: nextCursor,
        ...axis,
      });
      expect(lastPage.entries.map(({ occurredAt }) => occurredAt)).toEqual([at(1)]);
      expect(lastPage.nextCursor).toBeNull();
    }
    // The log is append-only: the rows are left out of the read, not deleted.
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(stored.length);
  });

  it("entries carry the raw delivery columns only — no recipient token, no body", async () => {
    await seedDelivery({ occurredAt: new Date("2026-07-01T00:00:00Z") });
    const page = await listNotificationDeliveriesPage(t.db, { limit: 10 });
    expect(page.entries).toHaveLength(1);
    expect(Object.keys(page.entries[0] ?? {}).sort()).toEqual([
      "addressedTo",
      "channel",
      "dedupeKey",
      "id",
      "kind",
      "occurredAt",
      "subjectKind",
      "subjectRef",
    ]);
  });

  it("without the organization predicate the listing stays service-global", async () => {
    await seedDelivery({ occurredAt: new Date("2026-07-01T00:00:00Z") });
    await seedDelivery({
      occurredAt: new Date("2026-07-01T00:00:00Z"),
      organizationId: ownerOrganizationId,
    });
    const page = await listNotificationDeliveriesPage(t.db, { limit: 10 });
    expect(page.entries).toHaveLength(2);
  });

  it("the organization predicate returns that organization's rows and nothing else", async () => {
    const at = new Date("2026-07-01T00:00:00Z");
    await seedDelivery({ occurredAt: at });
    await seedDelivery({ occurredAt: at, organizationId: ownerOrganizationId });
    await seedDelivery({ occurredAt: at, organizationId: ownerOrganizationId });

    const mine = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      organizationId: recipientOrganizationId,
      reader: NOBODY,
    });
    expect(mine.entries).toHaveLength(1);
    const theirs = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      organizationId: ownerOrganizationId,
      reader: NOBODY,
    });
    expect(theirs.entries).toHaveLength(2);
    // No row is on both sides: the predicate partitions, it does not overlap.
    const mineIds = new Set(mine.entries.map((entry) => entry.id));
    for (const entry of theirs.entries) expect(mineIds.has(entry.id)).toBe(false);
    // An organization with no deliveries reads an empty page, never everyone's.
    const empty = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      organizationId: crypto.randomUUID(),
      reader: NOBODY,
    });
    expect(empty.entries).toHaveLength(0);
    expect(empty.nextCursor).toBeNull();
  });

  it("the keyset contract holds under the organization predicate — a foreign cursor cannot walk out of it", async () => {
    // Same instant on both sides of the boundary, so the continuation must
    // compare ids while STILL respecting the organization predicate.
    const base = new Date("2026-07-01T00:00:00Z");
    for (let i = 0; i < 5; i += 1) {
      await seedDelivery({ occurredAt: new Date(base.getTime() + i * 60_000) });
      await seedDelivery({
        occurredAt: new Date(base.getTime() + i * 60_000),
        organizationId: ownerOrganizationId,
      });
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await listNotificationDeliveriesPage(t.db, {
        limit: 2,
        organizationId: recipientOrganizationId,
        reader: NOBODY,
        ...(cursor !== undefined && { cursor }),
      });
      for (const entry of page.entries) seen.push(entry.id);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);

    // A cursor minted on the OTHER organization's page is syntactically fine
    // and simply selects from that keyset position — inside the predicate.
    const foreign = await listNotificationDeliveriesPage(t.db, {
      limit: 2,
      organizationId: ownerOrganizationId,
      reader: NOBODY,
    });
    expect(foreign.nextCursor).not.toBeNull();
    const borrowed = await listNotificationDeliveriesPage(t.db, {
      limit: 10,
      organizationId: recipientOrganizationId,
      reader: NOBODY,
      cursor: foreign.nextCursor ?? "",
    });
    for (const entry of borrowed.entries) expect(seen).toContain(entry.id);
  });
});

describe("the job axis (ADR-0187): publishNotification resolves job_id once per event", () => {
  async function rowFor(recipientToken: string) {
    return first(
      await t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.recipientToken, recipientToken)),
    );
  }

  it("resolves a job subject, a candidacy through its requisition, and a thread or person subject through the fire point's jobId", async () => {
    const jobId = await seedJob(t.db, recipientOrganizationId);
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Applicant User",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Applicant User" },
          } as never,
        })
        .returning(),
    );
    const requisitionId = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId: recipientOrganizationId, jobId })
        .returning(),
    ).id;
    const candidacyId = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId: recipientOrganizationId,
          requisitionId,
          personId: person.id,
          state: "applied",
          appliedAt: new Date(),
          stateChangedAt: new Date(),
        })
        .returning(),
    ).id;
    const threadId = first(
      await t.db
        .insert(threads)
        .values({ organizationId: recipientOrganizationId, subjectKind: "job", subjectRef: jobId })
        .returning(),
    ).id;

    const recipients = {
      job: crypto.randomUUID(),
      candidacy: crypto.randomUUID(),
      thread: crypto.randomUUID(),
      threadWithoutJob: crypto.randomUUID(),
      person: crypto.randomUUID(),
      organization: crypto.randomUUID(),
      endpoint: crypto.randomUUID(),
    };
    await publishNotification(
      t.db,
      personEvent({
        kind: "job_published",
        recipientToken: recipients.job,
        subject: { kind: "job", ref: jobId },
      }),
    );
    await publishNotification(
      t.db,
      personEvent({
        kind: "candidacy_stage_changed",
        recipientToken: recipients.candidacy,
        subject: { kind: "candidacy", ref: candidacyId },
      }),
    );
    await publishNotification(
      t.db,
      personEvent({
        kind: "message_received",
        recipientToken: recipients.thread,
        subject: { kind: "thread", ref: threadId, jobId },
      }),
    );
    await publishNotification(
      t.db,
      personEvent({
        kind: "message_received",
        recipientToken: recipients.threadWithoutJob,
        subject: { kind: "thread", ref: threadId },
      }),
    );
    await publishNotification(
      t.db,
      personEvent({
        kind: "mutual_interest",
        recipientToken: recipients.person,
        subject: {
          kind: "person",
          ref: person.subjectToken,
          ownerOrganizationId: recipientOrganizationId,
          jobId,
        },
      }),
    );
    await publishNotification(
      t.db,
      personEvent({
        kind: "proposal_received",
        recipientToken: recipients.organization,
        subject: {
          kind: "organization",
          ref: recipientOrganizationId,
          seat: { kind: "job", ref: jobId },
        },
      }),
    );

    await publishNotification(
      t.db,
      personEvent({
        kind: "webhook_endpoint_disabled",
        recipientToken: recipients.endpoint,
        subject: {
          kind: "webhook_endpoint",
          ref: crypto.randomUUID(),
          seat: { kind: "job", ref: jobId },
        },
      }),
    );

    expect((await rowFor(recipients.job)).jobId).toBe(jobId);
    expect((await rowFor(recipients.candidacy)).jobId).toBe(jobId);
    expect((await rowFor(recipients.thread)).jobId).toBe(jobId);
    // A chat's event names its job itself: one that carries none belongs to
    // no job, whatever the chat's topic is — the chat row is not read.
    expect((await rowFor(recipients.threadWithoutJob)).jobId).toBeNull();
    expect((await rowFor(recipients.person)).jobId).toBe(jobId);
    // An organization subject belongs to no job, and the seat it names is
    // kept beside the job axis, never in it.
    expect(await rowFor(recipients.organization)).toMatchObject({
      jobId: null,
      seatJobId: jobId,
      seatAgreementId: null,
    });
    // An endpoint's event is the same: the job it names is the seat, so the
    // row stays off every job's endpoints.
    expect(await rowFor(recipients.endpoint)).toMatchObject({
      jobId: null,
      seatJobId: jobId,
      seatAgreementId: null,
    });
  });

  it("a person subject without the fire point's jobId resolves to NULL; a non-person subject carrying jobId is refused by Zod and writes nothing", async () => {
    const recipientToken = crypto.randomUUID();
    await publishNotification(t.db, personEvent({ recipientToken }));
    expect((await rowFor(recipientToken)).jobId).toBeNull();

    await expect(
      publishNotification(
        t.db,
        personEvent({
          kind: "job_published",
          subject: { kind: "job", ref: crypto.randomUUID(), jobId: crypto.randomUUID() },
        }),
      ),
    ).rejects.toThrow(/only person and thread subjects carry jobId/);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
  });
});

describe("pollNotificationEvents", () => {
  it("uses the feed's two axes before paging, even across tied recording times", async () => {
    const token = crypto.randomUUID();
    const hidden = await seedJob(t.db, recipientOrganizationId, { assigneeOnly: true });
    const person = { candidateRecipientToken: token, limit: 1 };
    const staff = {
      organizationId: recipientOrganizationId,
      reader: { personId: null },
      limit: 10,
    };
    const { position } = await pollNotificationEvents(t.db, person);
    // All rows share one microsecond. Deliberately put rows to skip first.
    const ids = Array.from({ length: 9 }, () => crypto.randomUUID()).sort();
    const foreign = ownerOrganizationId;
    const own = recipientOrganizationId;
    const other = crypto.randomUUID();
    const kinds = [
      "staff",
      "legacy",
      "unknown",
      "hidden",
      "other",
      "visible",
      "foreign",
      "different",
      "also-visible",
    ];
    await t.db.transaction(async (tx) => {
      for (const [i, name] of kinds.entries()) {
        const role =
          name === "legacy" ? null : ["staff", "hidden"].includes(name) ? "staff" : "candidate";
        const kind =
          name === "unknown"
            ? "uninstalled"
            : name === "different"
              ? "recommendation"
              : "profile_view";
        await tx.execute(sql`INSERT INTO notification_deliveries
          (id, provenance, occurred_at, created_at, organization_id, recipient_token, addressed_to, kind, channel, subject_kind, subject_ref, job_id)
          VALUES (${ids[i]}, 'observed', now() - interval '1 day', now(), ${name === "foreign" ? foreign : own},
            ${name === "other" ? other : token}, ${role}, ${kind}, 'in_app', 'organization', ${name}, ${name === "hidden" ? hidden : null})`);
      }
    });
    const first = await pollNotificationEvents(t.db, { ...person, position });
    expect(first.entries.map((e) => e.subjectRef)).toEqual(["visible"]);
    expect(first.hasMore).toBe(true);
    const rest = await pollNotificationEvents(t.db, {
      ...person,
      limit: 2,
      position: first.position,
      kind: "profile_view",
    });
    expect(rest.entries.map((e) => e.subjectRef)).toEqual(["foreign", "also-visible"]);
    expect(rest.hasMore).toBe(false);
    const company = await pollNotificationEvents(t.db, { ...staff, position });
    expect(company.entries.map((e) => e.subjectRef)).toEqual([
      "staff",
      "legacy",
      "other",
      "visible",
      "different",
      "also-visible",
    ]);
    const aged = await pollNotificationEvents(t.db, { ...person, position, maxAgeMs: 60000 });
    expect(aged).toMatchObject({ entries: [], truncated: true, hasMore: false });
  });

  it("waits for the older insert when a second writer commits first", async () => {
    const recipientToken = crypto.randomUUID();
    const filter = { candidateRecipientToken: recipientToken, limit: 1 };
    const event = (organizationId: string) =>
      personEvent({
        recipientToken,
        addressedTo: "candidate",
        kind: "profile_view",
        organizationId,
        subject: { kind: "organization", ref: organizationId },
        occurredAt: new Date(Date.now() - 60_000),
      });
    const older = event(recipientOrganizationId),
      newer = event(ownerOrganizationId);
    let pending: ReturnType<typeof pollNotificationEvents> | undefined;
    await t.db.transaction(async (tx) => {
      // The transaction predates this boundary, but its insert comes later.
      const { position } = await pollNotificationEvents(t.other, filter);
      await publishNotification(tx, older);
      await publishNotification(t.other, newer);
      pending = pollNotificationEvents(t.other, { ...filter, position });
      // Observe the poll queued behind this writer, then let it commit.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const blocked = await tx.execute(sql`SELECT 1 FROM pg_locks WHERE locktype='advisory'
          AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
        if (blocked.rows.length) return;
        await tx.execute(sql`SELECT pg_sleep(0.01)`);
      }
      throw new Error("poll advanced past an open publisher");
    });
    const page = await pending;
    expect(page?.entries.map((e) => e.subjectRef)).toEqual([older.subject.ref]);
    const next = await pollNotificationEvents(t.db, { ...filter, position: page?.position });
    expect(next.entries.map((e) => e.subjectRef)).toEqual([newer.subject.ref]);
    const quiet = await pollNotificationEvents(t.db, { ...filter, position: next.position });
    expect(quiet.entries).toEqual([]);
  });
});
