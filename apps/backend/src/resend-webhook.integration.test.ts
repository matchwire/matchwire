import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { closeDb, emailSuppressions, hashEmailForSuppression } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";

/**
 * The receiver against a REAL database and the REAL HTTP app (ADR-0056):
 * a verified Permanent bounce / complaint writes the hash-only ledger row
 * through the raw-body mount, Svix at-least-once redelivery collapses onto
 * it (upsert), and soft/unknown events ack without writing.
 */

const KEY = Buffer.from("backend-integration-signing-key");
const SECRET = `whsec_${KEY.toString("base64")}`;

let t: TestDb;
let previousUrl: string | undefined;
let server: Server;
let base: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  vi.stubEnv("MW_RESEND_WEBHOOK_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function post(payload: string, id = "msg_int"): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return await fetch(`${base}/webhooks/resend`, {
    method: "POST",
    body: payload,
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": `v1,${createHmac("sha256", KEY)
        .update(`${id}.${timestamp}.${payload}`)
        .digest("base64")}`,
    },
  });
}

const bounced = (to: string[], bounceType: string): string =>
  JSON.stringify({
    type: "email.bounced",
    created_at: "2026-07-01T00:00:00.000Z",
    data: { to, bounce: { type: bounceType } },
  });

describe("POST /webhooks/resend (real DB)", () => {
  it("returns 200 for a signed permanent bounce and records hard_bounce against the normalized address hash (SHA-256)", async () => {
    const response = await post(bounced([" Bounce@Example.COM "], "Permanent"));
    expect(response.status).toBe(200);
    const rows = await t.db.select().from(emailSuppressions);
    expect(rows).toHaveLength(1);
    expect(first(rows).emailHash).toBe(hashEmailForSuppression("bounce@example.com"));
    expect(first(rows).reason).toBe("hard_bounce");
    expect(first(rows).source).toBe("resend");
    expect(first(rows).lastEventAt).toEqual(new Date("2026-07-01T00:00:00.000Z"));
  });

  it("does not insert duplicate rows when Svix redelivers the same event", async () => {
    const payload = bounced(["bounce@example.com"], "Permanent");
    expect((await post(payload)).status).toBe(200);
    expect((await post(payload)).status).toBe(200);
    expect(await t.db.select().from(emailSuppressions)).toHaveLength(1);
  });

  it("records a complaint row for email.complained", async () => {
    const payload = JSON.stringify({
      type: "email.complained",
      created_at: "2026-07-02T00:00:00.000Z",
      data: { to: ["spam@example.com"] },
    });
    expect((await post(payload)).status).toBe(200);
    const rows = await t.db.select().from(emailSuppressions);
    expect(rows).toHaveLength(1);
    expect(first(rows).reason).toBe("complaint");
    expect(first(rows).emailHash).toBe(hashEmailForSuppression("spam@example.com"));
  });

  it("returns 200 without writing rows for transient bounces, delivery delays and unknown types, and 400 for non-JSON bodies", async () => {
    expect((await post(bounced(["a@example.com"], "Transient"))).status).toBe(200);
    expect((await post(bounced(["a@example.com"], "Undetermined"))).status).toBe(200);
    for (const type of ["email.delivery_delayed", "email.unknown_future"]) {
      const payload = JSON.stringify({ type, data: { to: ["a@example.com"] } });
      expect((await post(payload)).status).toBe(200);
    }
    expect((await post("not json at all")).status).toBe(400);
    expect(await t.db.select().from(emailSuppressions)).toHaveLength(0);
  });
});
