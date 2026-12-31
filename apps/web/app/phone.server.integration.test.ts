import {
  closeDb,
  hashPhoneVerificationCode,
  persons,
  phoneVerificationRequests,
  smsCodeSends,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import type { SendSmsInput, SmsSendResult } from "@matchwire/sms";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelPhoneForPerson,
  deletePhoneForPerson,
  loadPhoneView,
  registerPhoneContactForPerson,
  resendPhoneForPerson,
  startPhoneForPerson,
  verifyPhoneForPerson,
} from "./phone.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Phone Person" },
} as CandidateProfile;

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // The log driver: configured, always delivers, no external calls.
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  // "" is the documented unset-equivalent for the allowlist; the daily limit
  // rejects "" (digits only), so pin a real value instead.
  vi.stubEnv("MW_SMS_ALLOWED_COUNTRIES", "");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "10");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function seedPerson(locale = "ja"): Promise<string> {
  const [person] = await t.db
    .insert(persons)
    .values({ name: "Phone Person", resume, locale })
    .returning({ id: persons.id });
  if (person === undefined) throw new Error("person insert returned no row");
  return person.id;
}

async function activeRow(personId: string) {
  const rows = await t.db
    .select()
    .from(phoneVerificationRequests)
    .where(eq(phoneVerificationRequests.personId, personId));
  return rows.find((row) => row.consumedAt === null);
}

/** Force the active request's code to a known value (the e2e helper shape). */
async function forceCode(personId: string, code: string): Promise<void> {
  const row = await activeRow(personId);
  if (row === undefined) throw new Error("no active verification request");
  await t.db
    .update(phoneVerificationRequests)
    .set({ codeHash: hashPhoneVerificationCode(row.id, code) })
    .where(eq(phoneVerificationRequests.id, row.id));
}

describe("loadPhoneView", () => {
  it("reports the degrade when SMS is unconfigured (AC: row omitted)", async () => {
    vi.stubEnv("MW_SMS_PROVIDER", "");
    const personId = await seedPerson();
    expect(await loadPhoneView(personId)).toEqual({
      smsConfigured: false,
      allowedCountries: [],
      phone: null,
      contactUse: false,
      twoFactorEnabled: false,
      pending: null,
    });
  });

  it("derives the country options from the allowlist (R10) and surfaces pending state", async () => {
    const personId = await seedPerson();
    const empty = await loadPhoneView(personId);
    expect(empty.smsConfigured).toBe(true);
    expect(empty.allowedCountries).toEqual([{ alpha2: "JP", callingCode: "81" }]);
    await startPhoneForPerson({
      personId,
      callingCode: "81",
      nationalNumber: "09012345678",
      contactUse: true,
    });
    const pending = await loadPhoneView(personId);
    expect(pending.phone).toBeNull();
    expect(pending.pending?.phone).toBe("+819012345678");
    expect(pending.pending?.resendsRemaining).toBe(3);
    expect(new Date(pending.pending?.expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now());
  });
});

describe("startPhoneForPerson", () => {
  it("renders the SMS body in the person's stored locale with the code, verification purpose (AC1)", async () => {
    const personId = await seedPerson("ja");
    const send = vi.fn(
      async (_input: SendSmsInput): Promise<SmsSendResult> => ({ status: "sent", provider: "log" }),
    );
    const result = await startPhoneForPerson(
      { personId, callingCode: "81", nationalNumber: "090 1234 5678", contactUse: true },
      { send },
    );
    expect(result).toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(1);
    const input = send.mock.calls[0]?.[0];
    if (input === undefined) throw new Error("send was not called");
    expect(input.to).toBe("+819012345678");
    expect(input.purpose).toBe("verification");
    expect(input.personId).toBe(personId);
    expect(input.body).toContain("認証コード");
    expect(input.body).toMatch(/\d{6}/);
  });

  it("refuses a calling code outside the allowlist before any write (R10)", async () => {
    const personId = await seedPerson();
    const result = await startPhoneForPerson({
      personId,
      callingCode: "1",
      nationalNumber: "2125550100",
      contactUse: true,
    });
    expect(result).toEqual({ ok: false, error: "country_not_allowed" });
    expect(await activeRow(personId)).toBeUndefined();
  });

  it("maps the refusal vocabulary to user-facing codes and rolls the row back (AC2)", async () => {
    const personId = await seedPerson();
    const cases: readonly [SmsSendResult, string][] = [
      [{ status: "refused", reason: "daily_limit_exceeded" }, "daily_limit_exceeded"],
      [{ status: "refused", reason: "country_not_allowed" }, "country_not_allowed"],
      [{ status: "refused", reason: "invalid_to" }, "invalid_phone"],
      [{ status: "refused", reason: "not_configured" }, "sms_unconfigured"],
      [{ status: "failed", band: "permanent", detail: "twilio 400" }, "send_permanent"],
    ];
    for (const [sendResult, error] of cases) {
      const result = await startPhoneForPerson(
        { personId, callingCode: "81", nationalNumber: "09012345678", contactUse: true },
        { send: async () => sendResult },
      );
      expect(result).toEqual({ ok: false, error });
      expect(await activeRow(personId), error).toBeUndefined();
    }
  });

  it("maps a transient throw to a retryable error, row rolled back (AC2)", async () => {
    const personId = await seedPerson();
    const result = await startPhoneForPerson(
      { personId, callingCode: "81", nationalNumber: "09012345678", contactUse: true },
      {
        send: async () => {
          throw new Error("transient sms delivery failure: twilio 503");
        },
      },
    );
    expect(result).toEqual({ ok: false, error: "send_transient" });
    expect(await activeRow(personId)).toBeUndefined();
  });

  it("refuses when the SMS daily cap is exhausted — the real sendSms band (AC2)", async () => {
    vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "0");
    const personId = await seedPerson();
    const result = await startPhoneForPerson({
      personId,
      callingCode: "81",
      nationalNumber: "09012345678",
      contactUse: true,
    });
    expect(result).toEqual({ ok: false, error: "daily_limit_exceeded" });
    expect(await activeRow(personId)).toBeUndefined();
  });
});

describe("verify / resend / promote / delete / cancel through the service", () => {
  it("registers a number end to end: start → forced code → verify (AC4)", async () => {
    const personId = await seedPerson();
    await startPhoneForPerson({
      personId,
      callingCode: "81",
      nationalNumber: "09012345678",
      contactUse: true,
    });
    await forceCode(personId, "123456");
    expect(await verifyPhoneForPerson({ personId, code: "999999" })).toEqual({
      ok: false,
      error: "invalid_code",
    });
    expect(await verifyPhoneForPerson({ personId, code: "12345" })).toEqual({
      ok: false,
      error: "invalid_code",
    });
    expect(await verifyPhoneForPerson({ personId, code: " 123456 " })).toEqual({ ok: true });
    const view = await loadPhoneView(personId);
    expect(view.phone).toBe("+819012345678");
    expect(view.contactUse).toBe(true);
    expect(view.pending).toBeNull();
  });

  it("resend surfaces the refusal (AC3)", async () => {
    const personId = await seedPerson();
    expect(await resendPhoneForPerson(personId)).toEqual({
      ok: false,
      error: "no_active_request",
    });
  });

  it("promotes, deletes and cancels through the service (AC6, AC8 wire)", async () => {
    const personId = await seedPerson();
    expect(await registerPhoneContactForPerson(personId)).toEqual({
      ok: false,
      error: "no_phone",
    });
    await startPhoneForPerson({
      personId,
      callingCode: "81",
      nationalNumber: "09012345678",
      contactUse: false,
    });
    await forceCode(personId, "123456");
    await verifyPhoneForPerson({ personId, code: "123456" });
    let view = await loadPhoneView(personId);
    expect(view.contactUse).toBe(false);
    expect(await registerPhoneContactForPerson(personId)).toEqual({ ok: true });
    view = await loadPhoneView(personId);
    expect(view.contactUse).toBe(true);

    // Change then cancel: the account number survives the discarded attempt.
    await startPhoneForPerson({
      personId,
      callingCode: "81",
      nationalNumber: "08098765432",
      contactUse: true,
    });
    await cancelPhoneForPerson(personId);
    view = await loadPhoneView(personId);
    expect(view.phone).toBe("+819012345678");
    expect(view.pending).toBeNull();

    await deletePhoneForPerson(personId);
    view = await loadPhoneView(personId);
    expect(view.phone).toBeNull();
    expect(view.contactUse).toBe(false);
  });
});

describe("the code-send receipt", () => {
  const PHONE = "+819012345678";
  const sentWith = (providerMessageId?: string) =>
    vi.fn(
      async (_input: SendSmsInput): Promise<SmsSendResult> => ({
        status: "sent",
        provider: "twilio",
        ...(providerMessageId !== undefined && { providerMessageId }),
      }),
    );

  async function receipts(personId: string) {
    return await t.db.select().from(smsCodeSends).where(eq(smsCodeSends.personId, personId));
  }

  it("leaves one verification row per accepted send with a sid — start, then resend with another sid", async () => {
    const personId = await seedPerson();
    expect(
      await startPhoneForPerson(
        { personId, callingCode: "81", nationalNumber: "09012345678", contactUse: true },
        { send: sentWith("SM_start") },
      ),
    ).toEqual({ ok: true });
    let rows = await receipts(personId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.purpose).toBe("verification");
    expect(rows[0]?.providerMessageId).toBe("SM_start");
    expect(rows[0]?.providerStatus).toBeNull();

    expect(await resendPhoneForPerson(personId, { send: sentWith("SM_resend") })).toEqual({
      ok: true,
    });
    rows = await receipts(personId);
    expect(rows.map((row) => row.providerMessageId).sort()).toEqual(["SM_resend", "SM_start"]);
    expect(rows.every((row) => row.purpose === "verification")).toBe(true);
  });

  it("writes no row when the driver has no sid (the log driver's shape)", async () => {
    const personId = await seedPerson();
    expect(
      await startPhoneForPerson(
        { personId, callingCode: "81", nationalNumber: "09012345678", contactUse: true },
        { send: sentWith() },
      ),
    ).toEqual({ ok: true });
    expect(await receipts(personId)).toEqual([]);
    expect(await activeRow(personId)).toBeDefined();
  });

  it("a failed receipt INSERT keeps the send's success and the request row, and warns without the number or sid", async () => {
    // A database the receipt cannot reach: the table is gone there.
    const other = await createTestDb();
    try {
      await other.db.execute(sql`DROP TABLE sms_code_sends`);
      const personId = await seedPerson();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(
          await startPhoneForPerson(
            { personId, callingCode: "81", nationalNumber: "09012345678", contactUse: true },
            { send: sentWith("SM_lost"), db: () => other.db },
          ),
        ).toEqual({ ok: true });
        expect(await activeRow(personId)).toBeDefined();
        expect(await receipts(personId)).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        const line = warn.mock.calls.map((args) => JSON.stringify(args)).join(" ");
        expect(line).toContain(personId);
        expect(line).toContain("verification");
        expect(line).not.toContain(PHONE);
        expect(line).not.toContain("819012345678");
        expect(line).not.toContain("SM_lost");
      } finally {
        warn.mockRestore();
      }
    } finally {
      await other.drop();
    }
  });
});
