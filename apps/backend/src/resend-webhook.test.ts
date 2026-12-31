import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { recordEmailSuppression, captureMessage } = vi.hoisted(() => ({
  recordEmailSuppression: vi.fn(async () => {}),
  captureMessage: vi.fn(),
}));
// Spread the real module: the handler composes the pure verifier/classifier
// from `@matchwire/db`; only the DB-touching seams are faked.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: () => ({}) as never,
  recordEmailSuppression,
}));
// Disable the Express error handler so only explicit captures reach the spy.
vi.mock("@sentry/node", () => ({ captureMessage, setupExpressErrorHandler: () => {} }));

import { createApp } from "./app";

/**
 * The receiver's gate/response contract (ADR-0124) without a database:
 * env-gate 404, signature/replay 401 (nothing written), non-JSON 400,
 * oversize 413, `email.failed` → one Sentry error capture — the ledger
 * write itself is pinned by `resend-webhook.integration.test.ts`.
 *
 * The whole suite runs through the REAL app with an always-denying rate
 * limiter and `content-type: application/json` on every request: any
 * non-429 response therefore ALSO pins that the route sits outside the
 * limiter and that signatures verify over the raw bytes (had a JSON
 * parser consumed the body first, verification would fail).
 */

const KEY = Buffer.from("backend-unit-test-signing-key");
const SECRET = `whsec_${KEY.toString("base64")}`;

const sign = (id: string, timestamp: string, payload: string): string =>
  `v1,${createHmac("sha256", KEY).update(`${id}.${timestamp}.${payload}`).digest("base64")}`;

const nowSec = (): string => String(Math.floor(Date.now() / 1000));

let server: Server;
let base: string;

beforeAll(async () => {
  const denyAll = {
    limit: async () => ({
      success: false,
      limit: 0,
      remaining: 0,
      reset: Date.now() + 60_000,
      pending: Promise.resolve(),
    }),
    remaining: async () => ({ limit: 0, remaining: 0, reset: Date.now() + 60_000 }),
  };
  server = createApp({ rateLimiter: denyAll }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  recordEmailSuppression.mockClear();
  captureMessage.mockClear();
});

async function post(
  payload: string,
  overrides: Record<string, string | null> = {},
): Promise<Response> {
  const timestamp = overrides["svix-timestamp"] ?? nowSec();
  const headers: Record<string, string> = { "content-type": "application/json" };
  const defaults: Record<string, string> = {
    "svix-id": "msg_unit",
    "svix-timestamp": timestamp,
    "svix-signature": sign("msg_unit", timestamp, payload),
  };
  for (const [name, value] of Object.entries({ ...defaults, ...overrides })) {
    if (value !== null) headers[name] = value;
  }
  return await fetch(`${base}/webhooks/resend`, { method: "POST", body: payload, headers });
}

describe("when MW_RESEND_WEBHOOK_SECRET is unset", () => {
  it("returns 404 even for a correctly signed POST to keep the endpoint undiscoverable", async () => {
    const res = await post("{}");
    expect(res.status).toBe(404);
    expect(recordEmailSuppression).not.toHaveBeenCalled();
  });
});

describe("when the secret is set", () => {
  const withSecret = () => vi.stubEnv("MW_RESEND_WEBHOOK_SECRET", SECRET);

  it("returns 401 without writing anything if signature headers are missing or the signature is invalid", async () => {
    withSecret();
    expect((await post("{}", { "svix-signature": null })).status).toBe(401);
    expect((await post("{}", { "svix-id": null })).status).toBe(401);
    expect((await post("{}", { "svix-timestamp": null, "svix-signature": "v1,AAAA" })).status).toBe(
      401,
    );
    expect((await post("{}", { "svix-signature": "v1,AAAA" })).status).toBe(401);
    // A signature by a DIFFERENT key over the same content.
    const timestamp = nowSec();
    const foreign = `v1,${createHmac("sha256", Buffer.from("other-key"))
      .update(`msg_unit.${timestamp}.{}`)
      .digest("base64")}`;
    expect(
      (await post("{}", { "svix-timestamp": timestamp, "svix-signature": foreign })).status,
    ).toBe(401);
    expect(recordEmailSuppression).not.toHaveBeenCalled();
  });

  it("returns 401 even for a valid signature if svix-timestamp falls outside the five-minute window in either direction", async () => {
    withSecret();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const stale = String(nowSeconds - 6 * 60);
    expect((await post("{}", { "svix-timestamp": stale })).status).toBe(401);
    const future = String(Math.floor(Date.now() / 1000) + 6 * 60);
    expect((await post("{}", { "svix-timestamp": future })).status).toBe(401);
    expect(recordEmailSuppression).not.toHaveBeenCalled();
  });

  it("returns 400 for a correctly signed non-JSON body", async () => {
    withSecret();
    expect((await post("not json")).status).toBe(400);
    expect(recordEmailSuppression).not.toHaveBeenCalled();
  });

  it("rejects bodies over 1 MiB with 413", async () => {
    withSecret();
    const oversized = "a".repeat(1024 * 1024 + 1);
    expect((await post(oversized)).status).toBe(413);
    expect(recordEmailSuppression).not.toHaveBeenCalled();
  });

  it("returns 200 for a signed permanent bounce and passes all recipients to the hard_bounce recorder", async () => {
    withSecret();
    const payload = JSON.stringify({
      type: "email.bounced",
      created_at: "2026-07-01T00:00:00.000Z",
      data: { to: ["a@example.com", "b@example.com"], bounce: { type: "Permanent" } },
    });
    const res = await post(payload);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(recordEmailSuppression).toHaveBeenCalledTimes(2);
    expect(recordEmailSuppression).toHaveBeenCalledWith(expect.anything(), {
      email: "a@example.com",
      reason: "hard_bounce",
      source: "resend",
      eventAt: new Date("2026-07-01T00:00:00.000Z"),
    });
  });

  it("passes email.complained to the recorder as a complaint", async () => {
    withSecret();
    const payload = JSON.stringify({
      type: "email.complained",
      data: { to: "spam@example.com" },
    });
    expect((await post(payload)).status).toBe(200);
    expect(recordEmailSuppression).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ email: "spam@example.com", reason: "complaint" }),
    );
  });

  it("returns 500 on a ledger write failure so Svix can retry", async () => {
    withSecret();
    recordEmailSuppression.mockRejectedValueOnce(new Error("db down"));
    const payload = JSON.stringify({
      type: "email.bounced",
      data: { to: ["a@example.com"], bounce: { type: "Permanent" } },
    });
    expect((await post(payload)).status).toBe(500);
  });

  it("returns 200 for a signed email.failed event and sends one tagged error to Sentry", async () => {
    withSecret();
    const payload = JSON.stringify({
      type: "email.failed",
      data: { email_id: "re_123", failed: { reason: "reached_daily_quota" } },
    });
    expect((await post(payload)).status).toBe(200);
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith("resend email.failed: reached_daily_quota", {
      level: "error",
      tags: { mail_path: "provider_webhook", mail_quota_suspect: true },
      contexts: { resend_email: { id: "re_123", reason: "reached_daily_quota" } },
    });
    expect(recordEmailSuppression).not.toHaveBeenCalled();
  });

  it("captures an unknown reason and returns 200 for missing or malformed email.failed data", async () => {
    withSecret();
    expect((await post(JSON.stringify({ type: "email.failed" }))).status).toBe(200);
    expect((await post(JSON.stringify({ type: "email.failed", data: "garbage" }))).status).toBe(
      200,
    );
    expect(captureMessage).toHaveBeenCalledTimes(2);
    for (const [message, options] of captureMessage.mock.calls as [string, object][]) {
      expect(message).toBe("resend email.failed: unknown");
      expect(options).toMatchObject({
        level: "error",
        tags: { mail_path: "provider_webhook", mail_quota_suspect: false },
      });
    }
  });

  it("includes only the reason enum and email_id in email.failed reports, with no recipient data", async () => {
    withSecret();
    const payload = JSON.stringify({
      type: "email.failed",
      data: {
        email_id: "re_456",
        to: ["victim@example.com"],
        subject: "Private subject",
        failed: { reason: "delivery_failed" },
      },
    });
    expect((await post(payload)).status).toBe(200);
    expect(captureMessage).toHaveBeenCalledTimes(1);
    const captured = JSON.stringify(captureMessage.mock.calls[0]);
    expect(captured).not.toContain("victim@example.com");
    expect(captured).not.toContain("Private subject");
  });

  it("returns 200 without recording transient bounces, unknown types or known types with missing fields", async () => {
    withSecret();
    const transient = JSON.stringify({
      type: "email.bounced",
      data: { to: ["a@example.com"], bounce: { type: "Transient" } },
    });
    expect((await post(transient)).status).toBe(200);
    const unknown = JSON.stringify({ type: "email.opened_someday", data: {} });
    expect((await post(unknown)).status).toBe(200);
    const malformed = JSON.stringify({ type: "email.complained" });
    expect((await post(malformed)).status).toBe(200);
    expect(recordEmailSuppression).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("exempts the webhook from rate limiting even when /mcp returns 429 on the same app", async () => {
    withSecret();
    const denied = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(429);
    expect((await post("{}", { "svix-signature": "v1,AAAA" })).status).toBe(401);
  });
});
