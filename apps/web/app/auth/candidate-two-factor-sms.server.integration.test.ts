import { randomUUID } from "node:crypto";
import { candidateAuthUsers, closeDb, persons, smsCodeSends } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import type { SendSmsInput, SmsSendResult } from "@matchwire/sms";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectCandidateTwoFactorSms,
  sendCandidateTwoFactorSms,
} from "./candidate-two-factor-sms.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const PHONE = "+819012345678";
const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "OTP Person" },
} as CandidateProfile;

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "10");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** A candidate account with a verified number (the D-008 shape, written straight onto the person). */
async function seedUser(phone: string | null = PHONE) {
  const [person] = await t.db
    .insert(persons)
    .values({
      name: "OTP Person",
      resume,
      locale: "ja",
      phone,
    })
    .returning({ id: persons.id });
  if (person === undefined) throw new Error("person insert returned no row");
  const [user] = await t.db
    .insert(candidateAuthUsers)
    .values({ name: "OTP Person", email: `otp-${randomUUID()}@example.com`, personId: person.id })
    .returning({ id: candidateAuthUsers.id });
  if (user === undefined) throw new Error("user insert returned no row");
  return { personId: person.id, userId: user.id };
}

const sendWith = (result: SmsSendResult | Error) =>
  vi.fn(async (_input: SendSmsInput): Promise<SmsSendResult> => {
    if (result instanceof Error) throw result;
    return result;
  });

async function receipts(personId: string) {
  return await t.db.select().from(smsCodeSends).where(eq(smsCodeSends.personId, personId));
}

describe("sendCandidateTwoFactorSms — the code-send receipt", () => {
  it("an accepted send with a sid leaves one two_factor row under the person, and the send reads as sent", async () => {
    const { personId, userId } = await seedUser();
    const send = sendWith({ status: "sent", provider: "twilio", providerMessageId: "SM_otp" });
    const { smsFailure } = await collectCandidateTwoFactorSms(() =>
      sendCandidateTwoFactorSms(t.db, userId, "123456", { send }),
    );
    expect(smsFailure).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]?.purpose).toBe("two_factor");
    const rows = await receipts(personId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.purpose).toBe("two_factor");
    expect(rows[0]?.providerMessageId).toBe("SM_otp");
    expect(rows[0]?.providerStatus).toBeNull();
  });

  it("writes no row when the driver has no sid", async () => {
    const { personId, userId } = await seedUser();
    const { smsFailure } = await collectCandidateTwoFactorSms(() =>
      sendCandidateTwoFactorSms(t.db, userId, "123456", {
        send: sendWith({ status: "sent", provider: "log" }),
      }),
    );
    expect(smsFailure).toBeUndefined();
    expect(await receipts(personId)).toEqual([]);
  });

  it.each([
    [
      "refused",
      { status: "refused", reason: "daily_limit_exceeded" } as const,
      "daily_limit_exceeded",
    ],
    [
      "failed",
      { status: "failed", band: "permanent", detail: "twilio 400" } as const,
      "send_permanent",
    ],
    ["throw", new Error("transient sms delivery failure: twilio 503"), "send_transient"],
  ] as const)(
    "%s: no row, and the collector's word is unchanged",
    async (_label, result, failure) => {
      const { personId, userId } = await seedUser();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { smsFailure } = await collectCandidateTwoFactorSms(() =>
          sendCandidateTwoFactorSms(t.db, userId, "123456", { send: sendWith(result) }),
        );
        expect(smsFailure).toBe(failure);
      } finally {
        warn.mockRestore();
      }
      expect(await receipts(personId)).toEqual([]);
    },
  );

  it("no verified number: no send, no row, no_phone", async () => {
    const { personId, userId } = await seedUser(null);
    const send = sendWith({ status: "sent", provider: "twilio", providerMessageId: "SM_never" });
    const { smsFailure } = await collectCandidateTwoFactorSms(() =>
      sendCandidateTwoFactorSms(t.db, userId, "123456", { send }),
    );
    expect(smsFailure).toBe("no_phone");
    expect(send).not.toHaveBeenCalled();
    expect(await receipts(personId)).toEqual([]);
  });

  it("a receipt the ledger cannot take is not a send failure, and the warning carries neither the number nor the sid", async () => {
    // A database where the sender's own handle cannot reach the table.
    const other = await createTestDb();
    try {
      await other.db.execute(sql`DROP TABLE sms_code_sends`);
      const [person] = await other.db
        .insert(persons)
        .values({
          name: "OTP Person",
          resume,
          locale: "ja",
          phone: PHONE,
        })
        .returning({ id: persons.id });
      const [user] = await other.db
        .insert(candidateAuthUsers)
        .values({
          name: "OTP Person",
          email: `otp-${randomUUID()}@example.com`,
          personId: person?.id ?? "",
        })
        .returning({ id: candidateAuthUsers.id });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { smsFailure } = await collectCandidateTwoFactorSms(() =>
          sendCandidateTwoFactorSms(other.db, user?.id ?? "", "123456", {
            send: sendWith({ status: "sent", provider: "twilio", providerMessageId: "SM_lost" }),
          }),
        );
        expect(smsFailure).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        const line = warn.mock.calls.map((args) => JSON.stringify(args)).join(" ");
        expect(line).toContain(person?.id);
        expect(line).toContain("two_factor");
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
