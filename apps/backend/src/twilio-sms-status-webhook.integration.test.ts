import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  closeDb,
  persons,
  recordSmsAttemptOutcome,
  recordSmsCodeSend,
  smsCodeSends,
  smsDeliveries,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const SECRET = "integration-callback-secret";
const PATH = "/webhooks/twilio/sms-status";
const basic = (pair: string): string => `Basic ${Buffer.from(pair).toString("base64")}`;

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
  vi.stubEnv("MW_SMS_STATUS_CALLBACK_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** One accepted send in the ledger, keyed by the provider's message id. */
async function seedAccepted(providerMessageId: string): Promise<string> {
  const row = first(
    await t.db
      .insert(smsDeliveries)
      .values({ notificationDeliveryId: crypto.randomUUID() })
      .returning(),
  );
  await recordSmsAttemptOutcome(t.db, row.id, { kind: "succeeded", providerMessageId });
  return row.id;
}

async function rowOf(id: string) {
  // No drizzle-orm dependency in the backend: the table is a handful of rows.
  const rows = await t.db.select().from(smsDeliveries);
  return first(rows.filter((row) => row.id === id));
}

/** One accepted verification-code send in the receipt ledger, under a fresh person. */
async function seedCodeSend(providerMessageId: string): Promise<string> {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Code Person",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Code Person" } },
      })
      .returning({ id: persons.id }),
  );
  await recordSmsCodeSend(t.db, {
    personId: person.id,
    purpose: "verification",
    providerMessageId,
  });
  return providerMessageId;
}

async function codeSendOf(providerMessageId: string) {
  const rows = await t.db.select().from(smsCodeSends);
  return first(rows.filter((row) => row.providerMessageId === providerMessageId));
}

/** Every console line the requests inside `fn` produced. */
async function observeConsole(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spies = (["info", "warn", "error", "log", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }),
  );
  try {
    await fn();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

async function post(fields: Record<string, string>, authorization = basic(`matchwire:${SECRET}`)) {
  return await fetch(`${base}${PATH}`, {
    method: "POST",
    body: new URLSearchParams({
      AccountSid: "ACxxxxxxxx",
      From: "+15005550006",
      To: "+819012345678",
      ...fields,
    }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", authorization },
  });
}

describe("POST /webhooks/twilio/sms-status (real DB)", () => {
  it("returns 200 for a known SID and sets provider_status to delivered", async () => {
    const id = await seedAccepted("SM_int_1");
    const res = await post({ MessageSid: "SM_int_1", MessageStatus: "delivered" });
    expect(res.status).toBe(200);
    const row = await rowOf(id);
    expect(row.providerStatus).toBe("delivered");
    expect(row.providerStatusAt).not.toBeNull();
    expect(row.providerErrorCode).toBeNull();
    expect(row.deliveredAt).not.toBeNull();
  });

  it("acknowledges a late sent event with 200 without reverting delivered and retains the code for undelivered", async () => {
    const id = await seedAccepted("SM_int_2");
    expect((await post({ MessageSid: "SM_int_2", MessageStatus: "delivered" })).status).toBe(200);
    const before = await rowOf(id);
    expect((await post({ MessageSid: "SM_int_2", MessageStatus: "sent" })).status).toBe(200);
    expect(await rowOf(id)).toEqual(before);

    const other = await seedAccepted("SM_int_3");
    expect(
      (await post({ MessageSid: "SM_int_3", MessageStatus: "undelivered", ErrorCode: "30007" }))
        .status,
    ).toBe(200);
    const failed = await rowOf(other);
    expect(failed.providerStatus).toBe("undelivered");
    expect(failed.providerErrorCode).toBe(30007);
  });

  it("leaves the ledger unchanged for unknown SIDs (200) and invalid credentials (401)", async () => {
    const id = await seedAccepted("SM_int_4");
    const before = await rowOf(id);
    expect((await post({ MessageSid: "SM_never", MessageStatus: "delivered" })).status).toBe(200);
    expect(
      (await post({ MessageSid: "SM_int_4", MessageStatus: "delivered" }, basic("matchwire:wrong")))
        .status,
    ).toBe(401);
    expect(await rowOf(id)).toEqual(before);
  });
});

describe("POST /webhooks/twilio/sms-status — the code-send receipts", () => {
  it("returns 200 for sent then delivered on a verification SID, marks sms_code_sends as delivered and keeps the number out of logs", async () => {
    const sid = await seedCodeSend("SM_code_1");
    const lines = await observeConsole(async () => {
      expect((await post({ MessageSid: sid, MessageStatus: "sent" })).status).toBe(200);
      expect((await post({ MessageSid: sid, MessageStatus: "delivered" })).status).toBe(200);
    });
    const row = await codeSendOf(sid);
    expect(row.providerStatus).toBe("delivered");
    expect(row.providerStatusAt).not.toBeNull();
    expect(row.providerErrorCode).toBeNull();
    expect(row.purpose).toBe("verification");
    for (const line of lines) {
      expect(line).not.toContain("819012345678");
      expect(line).not.toContain("15005550006");
    }
  });

  it("returns 200 without reverting delivered on a late sent event and saves ErrorCode for undelivered", async () => {
    const sid = await seedCodeSend("SM_code_2");
    expect((await post({ MessageSid: sid, MessageStatus: "delivered" })).status).toBe(200);
    const before = await codeSendOf(sid);
    expect((await post({ MessageSid: sid, MessageStatus: "sent" })).status).toBe(200);
    expect(await codeSendOf(sid)).toEqual(before);

    const other = await seedCodeSend("SM_code_3");
    const lines = await observeConsole(async () => {
      expect(
        (await post({ MessageSid: other, MessageStatus: "undelivered", ErrorCode: "30007" }))
          .status,
      ).toBe(200);
    });
    const failed = await codeSendOf(other);
    expect(failed.providerStatus).toBe("undelivered");
    expect(failed.providerErrorCode).toBe(30007);
    expect(lines.some((line) => line.includes("code=30007"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("819012345678");
      expect(line).not.toContain("15005550006");
    }
  });

  it("leaves both ledgers unchanged when neither knows the SID (200) or credentials are invalid (401)", async () => {
    const deliveryId = await seedAccepted("SM_int_5");
    const sid = await seedCodeSend("SM_code_4");
    const deliveryBefore = await rowOf(deliveryId);
    const codeBefore = await codeSendOf(sid);
    const lines = await observeConsole(async () => {
      expect((await post({ MessageSid: "SM_nowhere", MessageStatus: "delivered" })).status).toBe(
        200,
      );
      expect(
        (await post({ MessageSid: sid, MessageStatus: "delivered" }, basic("matchwire:wrong")))
          .status,
      ).toBe(401);
    });
    expect(await rowOf(deliveryId)).toEqual(deliveryBefore);
    expect(await codeSendOf(sid)).toEqual(codeBefore);
    expect(lines.some((line) => line.includes("unknown"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("819012345678");
      expect(line).not.toContain("15005550006");
    }
  });
});
