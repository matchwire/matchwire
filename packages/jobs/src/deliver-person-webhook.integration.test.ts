import dns from "node:dns";
import net from "node:net";
import {
  createPersonWebhookChannel,
  createPersonWebhookEndpoint,
  notificationDeliveries,
  organizations,
  persons,
  personWebhookDeliveries,
  personWebhookEndpoints,
  publishNotification,
  signWebhookPayload,
  updatePersonWebhookEndpoint,
  WEBHOOK_AUTO_DISABLE_THRESHOLD,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
  NOTIFICATION_EVENT_VERSION,
  type NotificationKind,
  personWebhookEventPayloadSchema,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverPersonWebhook, type PersonWebhookPostFn } from "./deliver-person-webhook";

/**
 * A real database and fake POST seam verify the person-axis delivery worker:
 * 2xx success and breaker reset, transient throw-to-retry, permanent 4xx
 * fast-fail, skip on inactive/auto-disabled endpoints and on a kind the
 * endpoint no longer accepts, correct signature/headers on the wire, thin
 * payload purity WITHOUT a job axis, the send-time SSRF guard — on the
 * written form and, through the default POST, on the address that the name
 * resolves to — and the 10-consecutive-permanent-failure auto-disable with
 * its `active: true` recovery.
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
afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "person worker organization" }).returning(),
  ).id;
});

/** A recording fake POST seam answering `status` (or throwing). */
function fakePost(status: number | Error) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const post: PersonWebhookPostFn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    if (status instanceof Error) throw status;
    return { status };
  };
  return { post, calls };
}

/** Seed one person + endpoint + one fanned-out attempt row, returning all. */
async function seedAttempt(path = "matchwire") {
  const person = first(
    await t.db.insert(persons).values({ name: "Taro Candidate", resume }).returning(),
  );
  const created = await createPersonWebhookEndpoint(t.db, person.id, {
    url: `https://hooks.example.com/${path}`,
  });
  const publish = await publishNotification(
    t.db,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      addressedTo: "candidate",
      kind: "interview_schedule_updated",
      organizationId: organizationId,
      recipientToken: person.subjectToken,
      subject: { kind: "candidacy", ref: crypto.randomUUID() },
      occurredAt: new Date("2026-08-24T00:00:00Z"),
    },
    [createPersonWebhookChannel(() => t.db)],
  );
  if (publish.status !== "published") throw new Error("seed publish failed");
  const attempt = first(
    await t.db
      .select()
      .from(personWebhookDeliveries)
      .where(eq(personWebhookDeliveries.endpointId, created.endpoint.id)),
  );
  return { person, endpoint: created.endpoint, secret: created.secret, attempt };
}

const deps = (post: PersonWebhookPostFn, attempt = 1) => ({
  post,
  attempt,
  maxAttempts: DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
  now: () => new Date("2026-08-24T00:00:30Z"),
});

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

describe("deliver_person_webhook worker", () => {
  it("2xx: marks succeeded, records the status, resets the endpoint breaker; re-run is a no-op", async () => {
    const { endpoint, attempt } = await seedAttempt();
    await t.db
      .update(personWebhookEndpoints)
      .set({ consecutiveFailures: 4 })
      .where(eq(personWebhookEndpoints.id, endpoint.id));
    const { post, calls } = fakePost(204);
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));

    expect(calls).toHaveLength(1);
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("succeeded");
    expect(row.attempts).toBe(1);
    expect(row.lastStatusCode).toBe(204);
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);
    // A finished delivery is an idempotent no-op on re-run (crash retry).
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));
    expect(calls).toHaveLength(1);
  });

  it("sends the correct signature and headers over the wire, and the body is the THIN strict payload WITHOUT a jobId", async () => {
    const { person, secret, attempt } = await seedAttempt();
    const { post, calls } = fakePost(200);
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));

    const call = calls[0];
    if (call === undefined) throw new Error("no POST recorded");
    expect(call.url).toBe("https://hooks.example.com/matchwire");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["Matchwire-Webhook-Id"]).toBe(attempt.id);
    expect(call.headers["Matchwire-Event-Kind"]).toBe("interview_schedule_updated");
    // Reference verification: recompute the MAC over "<t>.<body>" with the
    // show-once secret — the header must match exactly (t = the fake clock).
    const timestampSec = Math.floor(new Date("2026-08-24T00:00:30Z").getTime() / 1000);
    expect(call.headers["Matchwire-Signature"]).toBe(
      signWebhookPayload(secret, timestampSec, call.body),
    );
    // Payload purity: strict-parses (nothing extra CAN ride along), carries
    // ids/refs/tokens only, and the raw wire object has NO jobId key at all.
    const raw = JSON.parse(call.body) as Record<string, unknown>;
    expect("jobId" in raw).toBe(false);
    const payload = personWebhookEventPayloadSchema.parse(raw);
    const event = first(await t.db.select().from(notificationDeliveries));
    expect(payload).toEqual({
      schemaVersion: "1.0.0",
      deliveryId: event.id,
      kind: "interview_schedule_updated",
      subject: { kind: "candidacy", ref: event.subjectRef },
      recipientToken: person.subjectToken,
      occurredAt: event.occurredAt.toISOString(),
    });
  });

  it("5xx (and network errors) record a transient attempt then THROW for the Graphile retry", async () => {
    const { endpoint, attempt } = await seedAttempt();
    const { post } = fakePost(503);
    await expect(
      deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post, 1)),
    ).rejects.toThrow(/transient/);
    let row = await attemptRow(attempt.id);
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.lastStatusCode).toBe(503);
    // Transient failures never touch the breaker.
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);

    const network = fakePost(new Error("connect ETIMEDOUT"));
    await expect(
      deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(network.post, 2)),
    ).rejects.toThrow(/transient/);
    row = await attemptRow(attempt.id);
    expect(row.attempts).toBe(2);
    expect(row.lastError).toContain("ETIMEDOUT");
  });

  it("429 and 408 are transient too; a permanent 4xx fast-fails with NO throw and a breaker increment", async () => {
    const { endpoint, attempt } = await seedAttempt();
    for (const [attemptNumber, status] of [
      [1, 429],
      [2, 408],
    ] as const) {
      const { post } = fakePost(status);
      await expect(
        deliverPersonWebhook(
          t.db,
          { personWebhookDeliveryId: attempt.id },
          deps(post, attemptNumber),
        ),
      ).rejects.toThrow(/transient/);
    }
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);

    const { post } = fakePost(404);
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post, 3));
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("failed");
    expect(row.lastStatusCode).toBe(404);
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(1);
  });

  it("a transient failure on the FINAL attempt converts to permanent (retries exhausted)", async () => {
    const { endpoint, attempt } = await seedAttempt();
    const { post } = fakePost(503);
    await deliverPersonWebhook(
      t.db,
      { personWebhookDeliveryId: attempt.id },
      deps(post, DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS),
    );
    expect((await attemptRow(attempt.id)).status).toBe("failed");
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(1);
  });

  it("an inactive endpoint skips without a request; a guard-refused URL is permanent without a request (the shared guard's third seat)", async () => {
    const { person, endpoint, attempt } = await seedAttempt();
    await updatePersonWebhookEndpoint(t.db, person.id, {
      endpointId: endpoint.id,
      patch: { active: false },
    });
    const { post, calls } = fakePost(200);
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));
    expect(calls).toHaveLength(0);
    expect((await attemptRow(attempt.id)).status).toBe("skipped_disabled");

    // Registration passed the guard; the row was then edited out-of-band
    // past the choke points — the send-time seat refuses with ZERO requests.
    const second = await seedAttempt("second");
    await t.db
      .update(personWebhookEndpoints)
      .set({ url: "https://127.0.0.1/hook" })
      .where(eq(personWebhookEndpoints.id, second.endpoint.id));
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: second.attempt.id }, deps(post));
    expect(calls).toHaveLength(0);
    const row = await attemptRow(second.attempt.id);
    expect(row.status).toBe("failed");
    expect(row.lastError).toContain("SSRF");
  });

  it("a retry re-reads the endpoint's kinds: the kind removed after a failed attempt, the second attempt posts nothing and counts no failure", async () => {
    const { person, endpoint, attempt } = await seedAttempt();
    const setKinds = (kinds: NotificationKind[]) =>
      updatePersonWebhookEndpoint(t.db, person.id, { endpointId: endpoint.id, patch: { kinds } });
    await setKinds(["interview_schedule_updated", "interview_reminder"]);
    const { post, calls } = fakePost(503);
    await expect(
      deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post, 1)),
    ).rejects.toThrow(/transient/);
    expect(calls).toHaveLength(1);
    await setKinds(["interview_reminder"]);
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post, 2));
    expect(calls).toHaveLength(1);
    expect((await attemptRow(attempt.id)).status).toBe("skipped_disabled");
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);
  });

  it("the default POST checks what the endpoint's name resolves to: a refused address is permanent with no connection", async () => {
    const { attempt, endpoint } = await seedAttempt();
    const hostname = new URL(endpoint.url).hostname;
    const lookup = dns.lookup;
    const lookups: string[] = [];
    vi.spyOn(dns, "lookup").mockImplementation(((
      name: string,
      options: unknown,
      callback: (error: null, addresses: { address: string; family: number }[]) => void,
    ) => {
      if (name !== hostname) return Reflect.apply(lookup, dns, [name, options, callback]);
      lookups.push(name);
      callback(null, [{ address: "10.0.0.7", family: 4 }]);
    }) as never);
    const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
    const dialled: unknown[] = [];
    vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (
      this: net.Socket,
      ...args: unknown[]
    ) {
      const holder = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
      const target = holder[0] as { host?: unknown; port?: unknown } | null;
      if (target?.host === "10.0.0.7" || target?.port === 443) {
        dialled.push(target);
        process.nextTick(() => this.destroy(new Error("refused by the test")));
        return this;
      }
      return connect.apply(this, args);
    } as never);

    await deliverPersonWebhook(
      t.db,
      { personWebhookDeliveryId: attempt.id },
      { attempt: 1, maxAttempts: DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS },
    );
    expect(lookups).toEqual([hostname]);
    expect(dialled).toEqual([]);
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("failed");
    expect(row.lastError).toMatch(/^url refused by the SSRF guard: /);
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(1);
  });

  it("a 3xx is never followed: a transient attempt that keeps the status, then THROW for the retry", async () => {
    const { endpoint, attempt } = await seedAttempt();
    const { post, calls } = fakePost(302);
    await expect(
      deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post, 1)),
    ).rejects.toThrow(/transient/);
    expect(calls).toHaveLength(1);
    const row = await attemptRow(attempt.id);
    expect(row.status).toBe("pending");
    expect(row.lastStatusCode).toBe(302);
    expect((await endpointRow(endpoint.id)).consecutiveFailures).toBe(0);
  });

  it("a vanished row (endpoint deleted → CASCADE) is an idempotent no-op", async () => {
    const { attempt, endpoint } = await seedAttempt();
    await t.db.delete(personWebhookEndpoints).where(eq(personWebhookEndpoints.id, endpoint.id));
    const { post, calls } = fakePost(200);
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));
    expect(calls).toHaveLength(0);
  });
});

describe("auto-disable breaker", () => {
  it("the 10th consecutive permanent failure disables the endpoint: later attempts skip, active:true recovers", async () => {
    const { person, endpoint, attempt } = await seedAttempt();
    const { post } = fakePost(410);
    for (let i = 0; i < WEBHOOK_AUTO_DISABLE_THRESHOLD - 1; i += 1) {
      // Re-arm the row so each run is a fresh permanent failure.
      await t.db
        .update(personWebhookDeliveries)
        .set({ status: "pending" })
        .where(eq(personWebhookDeliveries.id, attempt.id));
      await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));
    }
    expect((await endpointRow(endpoint.id)).autoDisabledAt).toBeNull();

    await t.db
      .update(personWebhookDeliveries)
      .set({ status: "pending" })
      .where(eq(personWebhookDeliveries.id, attempt.id));
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(post));

    // Further attempts skip without a request.
    const { post: countingPost, calls } = fakePost(200);
    await t.db
      .update(personWebhookDeliveries)
      .set({ status: "pending" })
      .where(eq(personWebhookDeliveries.id, attempt.id));
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(countingPost));
    expect(calls).toHaveLength(0);
    expect((await attemptRow(attempt.id)).status).toBe("skipped_disabled");

    // Recovery: an explicit active:true resets the breaker and delivery resumes.
    await updatePersonWebhookEndpoint(t.db, person.id, {
      endpointId: endpoint.id,
      patch: { active: true },
    });
    const revived = await endpointRow(endpoint.id);
    expect(revived.autoDisabledAt).toBeNull();
    expect(revived.consecutiveFailures).toBe(0);
    await t.db
      .update(personWebhookDeliveries)
      .set({ status: "pending" })
      .where(eq(personWebhookDeliveries.id, attempt.id));
    await deliverPersonWebhook(t.db, { personWebhookDeliveryId: attempt.id }, deps(countingPost));
    expect(calls).toHaveLength(1);
    expect((await attemptRow(attempt.id)).status).toBe("succeeded");
  });
});
