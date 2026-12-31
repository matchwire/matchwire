import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { RecordSmsProviderStatusInput, SmsProviderStatusOutcome } from "@matchwire/db";
import { scrubText } from "@matchwire/observability/scrub";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { recordSmsProviderStatus, captureMessage, captureException } = vi.hoisted(() => ({
  recordSmsProviderStatus: vi.fn<
    (db: unknown, input: RecordSmsProviderStatusInput) => Promise<SmsProviderStatusOutcome>
  >(async () => ({ applied: true })),
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));
// Spread the real module: the handler composes the pure pieces from
// `@matchwire/sms`; only the DB-touching seam in `@matchwire/db` is faked.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: () => ({}) as never,
  recordSmsProviderStatus,
}));
// Disable the Express error handler so only explicit captures reach the spy.
vi.mock("@sentry/node", () => ({
  captureMessage,
  captureException,
  setupExpressErrorHandler: () => {},
}));

import { createApp } from "./app";

const SECRET = "unit-test-callback-secret";
const PATH = "/webhooks/twilio/sms-status";

const basic = (pair: string): string => `Basic ${Buffer.from(pair).toString("base64")}`;

/** A callback body as Twilio posts it — numbers included, so the PII probe has something to catch. */
function twilioForm(fields: Record<string, string>): string {
  return new URLSearchParams({
    AccountSid: "ACxxxxxxxx",
    From: "+15005550006",
    To: "+819012345678",
    SmsSid: "SM123",
    SmsStatus: "delivered",
    MessageSid: "SM123",
    MessageStatus: "delivered",
    ...fields,
  }).toString();
}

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
  vi.restoreAllMocks();
  recordSmsProviderStatus.mockReset();
  recordSmsProviderStatus.mockResolvedValue({ applied: true });
  captureMessage.mockClear();
  captureException.mockClear();
});

async function post(
  body: string,
  overrides: Record<string, string | null> = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  const defaults: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    authorization: basic(`matchwire:${SECRET}`),
  };
  for (const [name, value] of Object.entries({ ...defaults, ...overrides })) {
    if (value !== null) headers[name] = value;
  }
  return await fetch(`${base}${PATH}`, { method: "POST", body, headers });
}

const withSecret = () => vi.stubEnv("MW_SMS_STATUS_CALLBACK_SECRET", SECRET);

/** Every console line and every Sentry capture argument the request produced. */
function observe() {
  const lines: string[] = [];
  for (const level of ["info", "warn", "error", "log", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
  return {
    lines,
    captures: () =>
      [...captureMessage.mock.calls, ...captureException.mock.calls].map((call) =>
        JSON.stringify(call),
      ),
  };
}

describe("when MW_SMS_STATUS_CALLBACK_SECRET is unset", () => {
  it("returns 404 even for an authenticated POST without calling the ledger or revealing the endpoint", async () => {
    const res = await post(twilioForm({}));
    expect(res.status).toBe(404);
    expect(recordSmsProviderStatus).not.toHaveBeenCalled();
  });
});

describe("authentication with a configured secret", () => {
  it.each([
    ["missing Authorization", { authorization: null }],
    ["the wrong secret", { authorization: basic("matchwire:other") }],
    ["the wrong username", { authorization: basic(`twilio:${SECRET}`) }],
    ["Bearer", { authorization: `Bearer ${SECRET}` }],
  ])(
    "returns 401 with WWW-Authenticate for %s without calling the ledger",
    async (_label, overrides) => {
      withSecret();
      const res = await post(twilioForm({}), overrides);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Basic realm="matchwire twilio"');
      expect(recordSmsProviderStatus).not.toHaveBeenCalled();
    },
  );

  it("rejects bodies over the raw parser limit of 16 KiB with 413 without calling the ledger", async () => {
    withSecret();
    const res = await post(twilioForm({ Body: "x".repeat(17 * 1024) }));
    expect(res.status).toBe(413);
    expect(recordSmsProviderStatus).not.toHaveBeenCalled();
  });
});

describe("payload validation with a configured secret", () => {
  it("returns 400 for a JSON content type", async () => {
    withSecret();
    const res = await post(JSON.stringify({ MessageSid: "SM123", MessageStatus: "delivered" }), {
      "content-type": "application/json",
    });
    expect(res.status).toBe(400);
    expect(recordSmsProviderStatus).not.toHaveBeenCalled();
  });

  it("returns 400 when MessageSid is missing", async () => {
    withSecret();
    const res = await post(new URLSearchParams({ MessageStatus: "delivered" }).toString());
    expect(res.status).toBe(400);
    expect(recordSmsProviderStatus).not.toHaveBeenCalled();
  });
});

describe("successful callbacks with a configured secret", () => {
  it("returns 200 for a delivered message with a known SID and passes the SID, status and receipt time to the ledger", async () => {
    withSecret();
    const res = await post(twilioForm({}));
    expect(res.status).toBe(200);
    expect(recordSmsProviderStatus).toHaveBeenCalledOnce();
    const input = recordSmsProviderStatus.mock.calls[0]?.[1];
    expect(input?.providerMessageId).toBe("SM123");
    expect(input?.status).toBe("delivered");
    expect(input?.errorCode).toBeUndefined();
    expect(input?.at).toBeInstanceOf(Date);
  });

  it("returns 200 for undelivered, forwards ErrorCode to the ledger and logs only the SID, status and code via console.warn", async () => {
    withSecret();
    const { lines } = observe();
    const res = await post(twilioForm({ MessageStatus: "undelivered", ErrorCode: "30007" }));
    expect(res.status).toBe(200);
    expect(recordSmsProviderStatus.mock.calls[0]?.[1]).toMatchObject({
      status: "undelivered",
      errorCode: 30007,
    });
    const warn = lines.find((line) => line.includes("code=30007"));
    expect(warn).toContain('"SM123"');
    expect(warn).toContain('"undelivered"');
  });

  it("returns 200 for an unknown SID and logs the SID without the phone number via console.info", async () => {
    withSecret();
    recordSmsProviderStatus.mockResolvedValue({ applied: false, reason: "unknown" });
    const { lines } = observe();
    const res = await post(twilioForm({ MessageSid: "SM_verification" }));
    expect(res.status).toBe(200);
    expect(
      lines.some((line) => line.includes("unknown") && line.includes('"SM_verification"')),
    ).toBe(true);
  });

  it("returns 200 for an unsupported status (accepted) without calling the ledger", async () => {
    withSecret();
    const res = await post(twilioForm({ MessageStatus: "accepted" }));
    expect(res.status).toBe(200);
    expect(recordSmsProviderStatus).not.toHaveBeenCalled();
  });

  it("returns 200 when the ledger ignores a stale event without writing", async () => {
    withSecret();
    recordSmsProviderStatus.mockResolvedValue({ applied: false, reason: "stale" });
    const res = await post(twilioForm({ MessageStatus: "sent" }));
    expect(res.status).toBe(200);
  });

  it("returns 500 when the ledger write throws", async () => {
    withSecret();
    recordSmsProviderStatus.mockRejectedValue(new Error("connection reset"));
    const res = await post(twilioForm({}));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: "internal" });
  });
});

describe("keeps the seeded phone number out of every log line and Sentry report", () => {
  it.each([
    ["success", {}, null, undefined],
    ["unknown SID", {}, null, { applied: false, reason: "unknown" } as const],
    ["401", {}, basic("matchwire:wrong"), undefined],
    ["unsupported status", { MessageStatus: "accepted" }, null, undefined],
    ["undelivered", { MessageStatus: "undelivered", ErrorCode: "30007" }, null, undefined],
  ])("the %s path", async (_label, fields, authorization, outcome) => {
    withSecret();
    if (outcome !== undefined) recordSmsProviderStatus.mockResolvedValue(outcome);
    const { lines, captures } = observe();
    const res = await post(twilioForm(fields), authorization === null ? {} : { authorization });
    expect([200, 401]).toContain(res.status);
    // The E.164 scrub is the detector: a line it would change is a
    // line that carried a number.
    for (const line of [...lines, ...captures()]) {
      expect(scrubText(line)).toBe(line);
      expect(line).not.toContain("+15005550006");
      expect(line).not.toContain("+819012345678");
      // The raw form carries `%2B819012345678` — the scrub and the literal
      // above are blind to it, the bare digit run is not.
      expect(line).not.toContain("15005550006");
      expect(line).not.toContain("819012345678");
    }
  });
});
