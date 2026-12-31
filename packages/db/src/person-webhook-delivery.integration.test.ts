import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  deletePersonWebhookEndpoint,
  createPersonWebhookEndpoint,
} from "./person-webhook-endpoints";
import {
  listPersonWebhookDeliveriesPage,
  loadPersonWebhookDeliveryAttempt,
  recordPersonWebhookAttemptOutcome,
} from "./person-webhook-delivery";
import {
  notificationDeliveries,
  organizations,
  personWebhookDeliveries,
  personWebhookEndpoints,
  persons,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { WEBHOOK_AUTO_DISABLE_THRESHOLD } from "./webhook-transport";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the person-webhook attempt/breaker choke points:
 * the row-id-scoped 3-way context load, the outcome writes (succeeded /
 * transient / permanent / skipped_disabled) with their breaker semantics
 * inherited from the organization axis, and the auto-disable trip publishing
 * its in_app-only `webhook_endpoint_disabled` alert to the OWNER person with
 * the delivered capture row's organization axis.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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
  organizationId = first(
    await t.db.insert(organizations).values({ name: "person webhook organization" }).returning(),
  ).id;
});

async function seedPerson() {
  return first(await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning());
}

/** One capture row of the person-webhook channel (FK-less split parent, ADR-0114). */
async function seedCaptureRow(recipientToken: string) {
  return first(
    await t.db
      .insert(notificationDeliveries)
      .values({
        provenance: "observed",
        occurredAt: new Date("2026-08-24T00:00:00Z"),
        organizationId,
        recipientToken,
        kind: "interview_schedule_updated",
        channel: "person_webhook",
        subjectKind: "job",
        subjectRef: crypto.randomUUID(),
        jobId: null,
      })
      .returning(),
  );
}

/** Person + endpoint + capture row + one pending attempt row. */
async function seedAttempt() {
  const person = await seedPerson();
  const created = await createPersonWebhookEndpoint(t.db, person.id, {
    url: `https://hooks.example.com/${crypto.randomUUID().slice(0, 8)}`,
  });
  const event = await seedCaptureRow(person.subjectToken);
  const attempt = first(
    await t.db
      .insert(personWebhookDeliveries)
      .values({ endpointId: created.endpoint.id, notificationDeliveryId: event.id })
      .returning(),
  );
  return { person, endpoint: created.endpoint, secret: created.secret, event, attempt };
}

async function attemptRow(id: string) {
  return first(
    await t.db.select().from(personWebhookDeliveries).where(eq(personWebhookDeliveries.id, id)),
  );
}

async function endpointRow(id: string) {
  return first(
    await t.db.select().from(personWebhookEndpoints).where(eq(personWebhookEndpoints.id, id)),
  );
}

async function disabledAlerts() {
  return await t.db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.kind, "webhook_endpoint_disabled"));
}

describe("loadPersonWebhookDeliveryAttempt", () => {
  it("loads the 3-way context by row id — endpoint WITH its secret, capture row included", async () => {
    const { endpoint, secret, event, attempt } = await seedAttempt();
    const context = await loadPersonWebhookDeliveryAttempt(t.db, attempt.id);
    if (context === null) throw new Error("attempt context missing");
    expect(context.delivery.id).toBe(attempt.id);
    expect(context.delivery.status).toBe("pending");
    expect(context.endpoint.id).toBe(endpoint.id);
    // The load is the worker-side seam: the signing secret rides it.
    expect(context.endpoint.secret).toBe(secret);
    expect(context.event.id).toBe(event.id);
  });

  it("answers null for an unknown row, and after the endpoint's delete CASCADEs the attempt away", async () => {
    expect(await loadPersonWebhookDeliveryAttempt(t.db, crypto.randomUUID())).toBeNull();
    const { person, endpoint, attempt } = await seedAttempt();
    await deletePersonWebhookEndpoint(t.db, person.id, endpoint.id);
    expect(await t.db.select().from(personWebhookDeliveries)).toHaveLength(0);
    expect(await loadPersonWebhookDeliveryAttempt(t.db, attempt.id)).toBeNull();
  });
});

describe("recordPersonWebhookAttemptOutcome", () => {
  it("succeeded: records status/attempts/code, clears last_error, resets the breaker", async () => {
    const { endpoint, attempt } = await seedAttempt();
    await t.db
      .update(personWebhookEndpoints)
      .set({ consecutiveFailures: 4 })
      .where(eq(personWebhookEndpoints.id, endpoint.id));
    const result = await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
      kind: "succeeded",
      statusCode: 204,
    });
    expect(result.autoDisabled).toBe(false);
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("succeeded");
    expect(row.attempts).toBe(1);
    expect(row.lastStatusCode).toBe(204);
    expect(row.lastError).toBeNull();
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);
  });

  it("transient: stays pending, increments attempts, and never touches the breaker", async () => {
    const { endpoint, attempt } = await seedAttempt();
    await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
      kind: "transient",
      statusCode: 503,
      error: "unavailable",
    });
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.lastStatusCode).toBe(503);
    expect(row.lastError).toBe("unavailable");
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);
  });

  it("permanent: fails the row, truncates last_error at 500, increments the breaker", async () => {
    const { endpoint, attempt } = await seedAttempt();
    await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
      kind: "permanent",
      statusCode: 404,
      error: "x".repeat(600),
    });
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("failed");
    expect(row.lastStatusCode).toBe(404);
    expect(row.lastError).toHaveLength(500);
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(1);
  });

  it("skipped_disabled: sets the status but preserves the prior attempt's transport evidence", async () => {
    const { attempt } = await seedAttempt();
    await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
      kind: "transient",
      statusCode: 503,
      error: "unavailable",
    });
    await recordPersonWebhookAttemptOutcome(t.db, attempt.id, { kind: "skipped_disabled" });
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("skipped_disabled");
    // No new attempt happened, and the old evidence stays diagnosable.
    expect(row.attempts).toBe(1);
    expect(row.lastStatusCode).toBe(503);
    expect(row.lastError).toBe("unavailable");
  });

  it("an unknown row id refuses (RangeError) — never a silent no-op", async () => {
    await expect(
      recordPersonWebhookAttemptOutcome(t.db, crypto.randomUUID(), {
        kind: "succeeded",
        statusCode: 200,
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe("auto-disable breaker (inherited threshold)", () => {
  it("the 10th consecutive permanent failure trips ONCE: auto_disabled_at set, ONE in_app alert to the owner with the capture row's organization", async () => {
    const { person, endpoint, event, attempt } = await seedAttempt();
    let tripped = false;
    for (let i = 0; i < WEBHOOK_AUTO_DISABLE_THRESHOLD; i += 1) {
      expect(tripped).toBe(false);
      ({ autoDisabled: tripped } = await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
        kind: "permanent",
        statusCode: 410,
        error: "gone",
      }));
    }
    expect(tripped).toBe(true);
    const disabled = await endpointRow(endpoint.id);
    expect(disabled.consecutiveFailures).toBe(WEBHOOK_AUTO_DISABLE_THRESHOLD);
    expect(disabled.autoDisabledAt).not.toBeNull();
    // The trip leaves the person's own switch alone.
    expect(disabled.active).toBe(true);

    const alerts = await disabledAlerts();
    expect(alerts).toHaveLength(1);
    // A failed webhook cannot deliver its own failure notice.
    expect(alerts[0]?.channel).toBe("in_app");
    // The recipient is the OWNER person, by their opaque subject token.
    expect(alerts[0]?.recipientToken).toBe(person.subjectToken);
    // A person's own endpoint: the alert is addressed to the candidate side.
    expect(alerts[0]?.addressedTo).toBe("candidate");
    expect(alerts[0]?.subjectKind).toBe("webhook_endpoint");
    expect(alerts[0]?.subjectRef).toBe(endpoint.id);
    // The organization axis is the delivered capture row's own — never the
    // oldest-organization interim seam.
    expect(alerts[0]?.organizationId).toBe(event.organizationId);

    // An 11th permanent failure counts but never re-trips or double-alerts.
    const again = await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
      kind: "permanent",
      statusCode: 410,
      error: "still gone",
    });
    expect(again.autoDisabled).toBe(false);
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(
      WEBHOOK_AUTO_DISABLE_THRESHOLD + 1,
    );
    expect(await disabledAlerts()).toHaveLength(1);
  });

  it("a success below the threshold resets the streak — 9 failures + success + 9 failures never trip", async () => {
    const { endpoint, attempt } = await seedAttempt();
    for (let i = 0; i < WEBHOOK_AUTO_DISABLE_THRESHOLD - 1; i += 1) {
      await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
        kind: "permanent",
        statusCode: 410,
        error: "gone",
      });
    }
    await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
      kind: "succeeded",
      statusCode: 200,
    });
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);
    for (let i = 0; i < WEBHOOK_AUTO_DISABLE_THRESHOLD - 1; i += 1) {
      const result = await recordPersonWebhookAttemptOutcome(t.db, attempt.id, {
        kind: "permanent",
        statusCode: 410,
        error: "gone",
      });
      expect(result.autoDisabled).toBe(false);
    }
    expect((await endpointRow(endpoint.id)).autoDisabledAt).toBeNull();
    expect(await disabledAlerts()).toHaveLength(0);
  });
});

describe("listPersonWebhookDeliveriesPage", () => {
  /** Person + endpoint + `count` attempt rows at 1-minute strides (newest last inserted). */
  async function seedPersonWithAttempts(count: number, baseMinute = 0) {
    const person = await seedPerson();
    const created = await createPersonWebhookEndpoint(t.db, person.id, {
      url: `https://hooks.example.com/${crypto.randomUUID().slice(0, 8)}`,
    });
    const attemptIds: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const event = await seedCaptureRow(person.subjectToken);
      const attempt = first(
        await t.db
          .insert(personWebhookDeliveries)
          .values({
            endpointId: created.endpoint.id,
            notificationDeliveryId: event.id,
            createdAt: new Date(Date.UTC(2026, 6, 1, 0, baseMinute + i)),
          })
          .returning(),
      );
      attemptIds.push(attempt.id);
    }
    return { person, endpoint: created.endpoint, attemptIds };
  }

  it("walks pages newest-first by keyset cursor — no duplicates, no gaps, null nextCursor at the end", async () => {
    const { person, attemptIds } = await seedPersonWithAttempts(5);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    for (;;) {
      const page = await listPersonWebhookDeliveriesPage(t.db, person.id, {
        limit: 2,
        ...(cursor !== undefined && { cursor }),
      });
      pageCount += 1;
      for (const entry of page.entries) seen.push(entry.id);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(pageCount).toBe(3);
    // Newest first = insertion order reversed, across page boundaries.
    expect(seen).toEqual([...attemptIds].reverse());
  });

  it("filters by endpointId and status (through the choke-point status write)", async () => {
    const person = await seedPerson();
    const a = await createPersonWebhookEndpoint(t.db, person.id, {
      url: "https://hooks.example.com/a",
    });
    const b = await createPersonWebhookEndpoint(t.db, person.id, {
      url: "https://hooks.example.com/b",
    });
    const attempts: { endpointId: string; id: string }[] = [];
    for (const [i, endpointId] of [a.endpoint.id, b.endpoint.id, b.endpoint.id].entries()) {
      const event = await seedCaptureRow(person.subjectToken);
      const attempt = first(
        await t.db
          .insert(personWebhookDeliveries)
          .values({
            endpointId,
            notificationDeliveryId: event.id,
            createdAt: new Date(Date.UTC(2026, 6, 2, 0, i)),
          })
          .returning(),
      );
      attempts.push({ endpointId, id: attempt.id });
    }
    const forB = await listPersonWebhookDeliveriesPage(t.db, person.id, {
      limit: 100,
      endpointId: b.endpoint.id,
    });
    expect(forB.entries).toHaveLength(2);
    expect(forB.entries.every((entry) => entry.endpointId === b.endpoint.id)).toBe(true);

    const succeededId = attempts[0]?.id;
    if (succeededId === undefined) throw new Error("no seeded attempt");
    await recordPersonWebhookAttemptOutcome(t.db, succeededId, {
      kind: "succeeded",
      statusCode: 200,
    });
    const succeeded = await listPersonWebhookDeliveriesPage(t.db, person.id, {
      limit: 100,
      status: "succeeded",
    });
    expect(succeeded.entries.map((entry) => entry.id)).toEqual([succeededId]);
    expect(succeeded.entries[0]?.lastStatusCode).toBe(200);
  });

  it("pins rows to the caller: another person's attempts never appear, and their endpointId as a filter yields the SAME empty page as a nonexistent one (no oracle)", async () => {
    const mine = await seedPersonWithAttempts(2);
    const theirs = await seedPersonWithAttempts(2, 30);

    const page = await listPersonWebhookDeliveriesPage(t.db, mine.person.id, { limit: 100 });
    expect(page.entries.map((entry) => entry.id).sort()).toEqual([...mine.attemptIds].sort());

    const viaForeignEndpoint = await listPersonWebhookDeliveriesPage(t.db, mine.person.id, {
      limit: 100,
      endpointId: theirs.endpoint.id,
    });
    const viaNonexistentEndpoint = await listPersonWebhookDeliveriesPage(t.db, mine.person.id, {
      limit: 100,
      endpointId: crypto.randomUUID(),
    });
    expect(viaForeignEndpoint).toEqual({ entries: [], nextCursor: null });
    expect(viaForeignEndpoint).toEqual(viaNonexistentEndpoint);
  });

  it("refuses a malformed cursor before touching the DB, and an out-of-range limit", async () => {
    const { person } = await seedPersonWithAttempts(1);
    for (const cursor of [
      "garbage!!",
      Buffer.from(JSON.stringify({ createdAt: "not a timestamp", id: "nope" })).toString(
        "base64url",
      ),
    ]) {
      await expect(
        listPersonWebhookDeliveriesPage(t.db, person.id, { limit: 10, cursor }),
      ).rejects.toThrow("invalid page cursor");
    }
    for (const limit of [0, 101, 1.5]) {
      await expect(listPersonWebhookDeliveriesPage(t.db, person.id, { limit })).rejects.toThrow(
        RangeError,
      );
    }
  });
});
