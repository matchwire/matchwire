import type { CandidateProfile } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openSharedDb } from "./client";
import {
  cancelPhoneVerification,
  deletePhone,
  getPhoneState,
  hashPhoneVerificationCode,
  PHONE_VERIFICATION_MAX_ATTEMPTS,
  PHONE_VERIFICATION_MAX_RESENDS,
  PHONE_VERIFICATION_TTL_MS,
  type PhoneVerificationDelivery,
  purgeExpiredPhoneVerifications,
  registerPhoneContactUse,
  resendPhoneVerification,
  startPhoneVerification,
  verifyPhoneCode,
} from "./phone-verification";
import {
  candidateAuthTwoFactors,
  candidateAuthUsers,
  persons,
  phoneVerificationRequests,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
} as CandidateProfile;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(opened.splice(0).map((pool) => (pool.ended ? undefined : pool.end())));
});

const opened: Pool[] = [];

/** A pool of the production shape on this file's database, closed after the test. */
function sharedDb() {
  const shared = openSharedDb(t.url);
  opened.push(shared.pool);
  return shared;
}

const lent = (pool: Pool) => pool.totalCount - pool.idleCount;

async function seedPerson(locale = "ja") {
  return first(
    await t.db.insert(persons).values({ name: "Test Person", resume, locale }).returning(),
  );
}

/** Start a verification and capture the plaintext code from the delivery. */
async function startCapturing(
  personId: string,
  overrides: Partial<{ phone: string; contactUse: boolean; now: Date }> = {},
) {
  let delivery: PhoneVerificationDelivery | undefined;
  const started = await startPhoneVerification(
    t.db,
    { personId, phone: "+819012345678", contactUse: true, ...overrides },
    async (d) => {
      delivery = d;
    },
  );
  if (delivery === undefined) throw new Error("deliver was not called");
  return { started, delivery };
}

async function activeRequest(personId: string) {
  const rows = await t.db.select().from(phoneVerificationRequests);
  return rows.find((row) => row.personId === personId && row.consumedAt === null);
}

describe("startPhoneVerification", () => {
  it("stores ONE pending row: E.164 destination, sha256(id:code) only, 10-minute expiry (AC1)", async () => {
    const person = await seedPerson();
    const before = Date.now();
    const { started, delivery } = await startCapturing(person.id);
    expect(delivery.code).toMatch(/^\d{6}$/);
    expect(delivery.phone).toBe("+819012345678");
    expect(delivery.locale).toBe("ja");
    const row = await activeRequest(person.id);
    expect(row).toBeDefined();
    expect(row?.phone).toBe("+819012345678");
    expect(row?.codeHash).toBe(hashPhoneVerificationCode(started.requestId, delivery.code));
    expect(row?.codeHash).not.toContain(delivery.code);
    expect(row?.contactUse).toBe(true);
    expect(row?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + PHONE_VERIFICATION_TTL_MS);
    expect(row?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + PHONE_VERIFICATION_TTL_MS);
    // The account is untouched until verification completes (D-008).
    const [p] = await t.db.select().from(persons);
    expect(p?.phone).toBeNull();
  });

  it("replaces the active request in place — old code dead, counters reset, still one row (AC1)", async () => {
    const person = await seedPerson();
    const firstStart = await startCapturing(person.id);
    await verifyPhoneCode(t.db, { personId: person.id, code: "000000" }); // spend an attempt
    const second = await startCapturing(person.id, { phone: "+818098765432" });
    const rows = await t.db.select().from(phoneVerificationRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(firstStart.started.requestId);
    expect(rows[0]?.phone).toBe("+818098765432");
    expect(rows[0]?.attemptCount).toBe(0);
    // The first code no longer verifies; the second does.
    const stale = await verifyPhoneCode(t.db, {
      personId: person.id,
      code: firstStart.delivery.code,
    });
    // (identical codes across generations are astronomically unlikely but
    // possible — accept either refusal-or-success only when codes collide)
    if (firstStart.delivery.code !== second.delivery.code) {
      expect(stale.outcome).toBe("invalid_code");
    }
    const fresh = await verifyPhoneCode(t.db, { personId: person.id, code: second.delivery.code });
    expect(fresh.outcome).toBe("verified");
  });

  it("rolls the row back when delivery fails — a refused SMS leaves no pending request (AC2 db half)", async () => {
    const person = await seedPerson();
    await expect(
      startPhoneVerification(
        t.db,
        { personId: person.id, phone: "+819012345678", contactUse: true },
        async () => {
          throw new Error("refused");
        },
      ),
    ).rejects.toThrow("refused");
    expect(await activeRequest(person.id)).toBeUndefined();
  });

  it("hands the code over with the row committed and no connection held", async () => {
    const person = await seedPerson();
    const { db, pool } = sharedDb();
    const seen = { lent: -1, read: 0 };
    await startPhoneVerification(
      db,
      { personId: person.id, phone: "+819012345678", contactUse: true },
      async () => {
        seen.lent = lent(pool);
        seen.read = (await db.select().from(phoneVerificationRequests)).length;
      },
    );
    expect(seen).toEqual({ lent: 0, read: 1 });
  });

  it("puts the pending request back when a re-start's delivery fails — the earlier code verifies", async () => {
    const person = await seedPerson();
    const earlier = await startCapturing(person.id, { contactUse: false });
    const wrong = earlier.delivery.code === "000000" ? "000001" : "000000";
    await verifyPhoneCode(t.db, { personId: person.id, code: wrong }); // spend an attempt
    let resent: PhoneVerificationDelivery | undefined;
    await resendPhoneVerification(t.db, { personId: person.id }, async (d) => {
      resent = d;
    });
    if (resent === undefined) throw new Error("deliver was not called");
    await verifyPhoneCode(t.db, { personId: person.id, code: wrong }); // and one on the resent code
    const before = await activeRequest(person.id);
    await expect(
      startPhoneVerification(
        t.db,
        { personId: person.id, phone: "+818098765432", contactUse: true },
        async () => {
          throw new Error("refused");
        },
      ),
    ).rejects.toThrow("refused");
    const { updatedAt: _then, ...restored } = (await activeRequest(person.id)) ?? {};
    const { updatedAt: _now, ...expected } = before ?? {};
    expect(restored).toEqual(expected);
    expect(restored).toMatchObject({
      id: earlier.started.requestId,
      phone: "+819012345678",
      contactUse: false,
      attemptCount: 1,
      resendCount: 1,
    });
    expect(await verifyPhoneCode(t.db, { personId: person.id, code: resent.code })).toEqual({
      outcome: "verified",
      phone: "+819012345678",
      contactUse: false,
    });
  });

  it("leaves a later start's request alone when the earlier start's delivery fails", async () => {
    const person = await seedPerson();
    let later: Awaited<ReturnType<typeof startCapturing>> | undefined;
    await expect(
      startPhoneVerification(
        t.db,
        { personId: person.id, phone: "+819012345678", contactUse: true },
        async () => {
          later = await startCapturing(person.id, { phone: "+818098765432" });
          throw new Error("refused");
        },
      ),
    ).rejects.toThrow("refused");
    if (later === undefined) throw new Error("the later start did not run");
    expect((await activeRequest(person.id))?.phone).toBe("+818098765432");
    expect(
      (await verifyPhoneCode(t.db, { personId: person.id, code: later.delivery.code })).outcome,
    ).toBe("verified");
  });

  it("leaves a request the person verified alone when its delivery is then reported failed", async () => {
    const person = await seedPerson();
    await expect(
      startPhoneVerification(
        t.db,
        { personId: person.id, phone: "+819012345678", contactUse: true },
        async (d) => {
          await verifyPhoneCode(t.db, { personId: person.id, code: d.code });
          throw new Error("timed out");
        },
      ),
    ).rejects.toThrow("timed out");
    const rows = await t.db.select().from(phoneVerificationRequests);
    expect(rows.map((row) => row.consumedAt !== null)).toEqual([true]);
  });

  it("still rejects with the delivery's error when the request cannot be taken back, and warns with the row alone", async () => {
    const person = await seedPerson();
    const { db, pool } = sharedDb();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let delivered: PhoneVerificationDelivery | undefined;
    await expect(
      startPhoneVerification(
        db,
        { personId: person.id, phone: "+819012345678", contactUse: true },
        async (d) => {
          delivered = d;
          await pool.end();
          throw new Error("refused");
        },
      ),
    ).rejects.toThrow("refused");
    if (delivered === undefined) throw new Error("deliver was not called");
    // The request stays as written: the code stage shows, and its code is live.
    const row = await activeRequest(person.id);
    expect(row?.codeHash).toBe(hashPhoneVerificationCode(row?.id ?? "", delivered.code));
    expect(warn.mock.calls).toEqual([
      [
        "startPhoneVerification: the request written before a failed delivery was not restored",
        { requestId: row?.id },
      ],
    ]);
  });

  it("refuses a non-E.164 destination before any write", async () => {
    const person = await seedPerson();
    const deliver = vi.fn(async () => undefined);
    await expect(
      startPhoneVerification(
        t.db,
        { personId: person.id, phone: "09012345678", contactUse: true },
        deliver,
      ),
    ).rejects.toThrow(RangeError);
    expect(deliver).not.toHaveBeenCalled();
    expect(await t.db.select().from(phoneVerificationRequests)).toHaveLength(0);
  });
});

describe("resendPhoneVerification", () => {
  it("replaces code and expiry — the old code never verifies again (AC3)", async () => {
    const person = await seedPerson();
    const firstStart = await startCapturing(person.id);
    let resent: PhoneVerificationDelivery | undefined;
    const result = await resendPhoneVerification(t.db, { personId: person.id }, async (d) => {
      resent = d;
    });
    expect(result.outcome).toBe("sent");
    if (result.outcome !== "sent") throw new Error("unreachable");
    expect(result.resendsRemaining).toBe(PHONE_VERIFICATION_MAX_RESENDS - 1);
    if (resent === undefined) throw new Error("deliver was not called");
    if (firstStart.delivery.code !== resent.code) {
      const stale = await verifyPhoneCode(t.db, {
        personId: person.id,
        code: firstStart.delivery.code,
      });
      expect(stale.outcome).toBe("invalid_code");
    }
    const fresh = await verifyPhoneCode(t.db, { personId: person.id, code: resent.code });
    expect(fresh.outcome).toBe("verified");
  });

  it("recovers an expired request (new expiry) and refuses the 4th resend (AC3)", async () => {
    const person = await seedPerson();
    const past = new Date(Date.now() - HOUR_MS);
    await startCapturing(person.id, { now: past });
    let last: PhoneVerificationDelivery | undefined;
    for (let i = 0; i < PHONE_VERIFICATION_MAX_RESENDS; i += 1) {
      const result = await resendPhoneVerification(t.db, { personId: person.id }, async (d) => {
        last = d;
      });
      expect(result.outcome).toBe("sent");
    }
    const fourth = await resendPhoneVerification(t.db, { personId: person.id }, async () => {
      throw new Error("must not deliver");
    });
    expect(fourth.outcome).toBe("resend_exhausted");
    // The last resent code verifies — expiry was replaced past `past`.
    if (last === undefined) throw new Error("deliver was not called");
    const verified = await verifyPhoneCode(t.db, { personId: person.id, code: last.code });
    expect(verified.outcome).toBe("verified");
  });

  it("spends no resend when delivery fails, and refuses with no active request", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id);
    await expect(
      resendPhoneVerification(t.db, { personId: person.id }, async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect((await activeRequest(person.id))?.resendCount).toBe(0);
    // The code delivered before the failed resend is the live one again.
    expect(
      (await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code })).outcome,
    ).toBe("verified");
    const result = await resendPhoneVerification(t.db, { personId: person.id }, async () => {});
    expect(result.outcome).toBe("no_active_request");
  });

  it("hands the code over with the row committed and no connection held", async () => {
    const person = await seedPerson();
    await startCapturing(person.id);
    const { db, pool } = sharedDb();
    const seen = { lent: -1, resendCount: -1 };
    await resendPhoneVerification(db, { personId: person.id }, async () => {
      seen.lent = lent(pool);
      const [row] = await db.select().from(phoneVerificationRequests);
      seen.resendCount = row?.resendCount ?? -1;
    });
    expect(seen).toEqual({ lent: 0, resendCount: 1 });
  });

  it("still rejects with the delivery's error when the resend cannot be taken back — the resend stays spent", async () => {
    const person = await seedPerson();
    await startCapturing(person.id);
    const { db, pool } = sharedDb();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let resent: PhoneVerificationDelivery | undefined;
    await expect(
      resendPhoneVerification(db, { personId: person.id }, async (d) => {
        resent = d;
        await pool.end();
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    if (resent === undefined) throw new Error("deliver was not called");
    expect((await activeRequest(person.id))?.resendCount).toBe(1);
    expect((await verifyPhoneCode(t.db, { personId: person.id, code: resent.code })).outcome).toBe(
      "verified",
    );
  });

  it("leaves a later resend's code alone when the earlier resend's delivery fails", async () => {
    const person = await seedPerson();
    await startCapturing(person.id);
    let later: PhoneVerificationDelivery | undefined;
    await expect(
      resendPhoneVerification(t.db, { personId: person.id }, async () => {
        await resendPhoneVerification(t.db, { personId: person.id }, async (d) => {
          later = d;
        });
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    if (later === undefined) throw new Error("the later resend did not run");
    expect((await verifyPhoneCode(t.db, { personId: person.id, code: later.code })).outcome).toBe(
      "verified",
    );
  });
});

describe("verifyPhoneCode", () => {
  it("reflects the account atomically and consumes the request (AC4)", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id);
    const result = await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    expect(result).toEqual({ outcome: "verified", phone: "+819012345678", contactUse: true });
    const [p] = await t.db.select().from(persons);
    expect(p?.phone).toBe("+819012345678");
    expect(p?.phoneContactUse).toBe(true);
    const rows = await t.db.select().from(phoneVerificationRequests);
    expect(rows[0]?.consumedAt).not.toBeNull();
    // A consumed request never verifies again (AC5).
    const replay = await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    expect(replay.outcome).toBe("no_active_request");
  });

  it("a contact_use=false request births the number auth-only (AC4)", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id, { contactUse: false });
    const result = await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    expect(result).toEqual({ outcome: "verified", phone: "+819012345678", contactUse: false });
    const [p] = await t.db.select().from(persons);
    expect(p?.phoneContactUse).toBe(false);
    expect(p?.phone).toBe("+819012345678");
  });

  it("refuses after 5 mismatches — the right code no longer passes (AC5)", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id);
    const wrong = delivery.code === "000000" ? "000001" : "000000";
    for (let i = 1; i <= PHONE_VERIFICATION_MAX_ATTEMPTS; i += 1) {
      const result = await verifyPhoneCode(t.db, { personId: person.id, code: wrong });
      expect(result).toEqual({
        outcome: "invalid_code",
        attemptsRemaining: PHONE_VERIFICATION_MAX_ATTEMPTS - i,
      });
    }
    const exhausted = await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    expect(exhausted.outcome).toBe("attempts_exhausted");
    const [p] = await t.db.select().from(persons);
    expect(p?.phone).toBeNull();
  });

  it("refuses an expired request even with the right code (AC5)", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id, {
      now: new Date(Date.now() - PHONE_VERIFICATION_TTL_MS - 1000),
    });
    const result = await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    expect(result.outcome).toBe("expired");
    const [p] = await t.db.select().from(persons);
    expect(p?.phone).toBeNull();
  });

  it("change: the old number lives on persons until the new one verifies (AC7)", async () => {
    const person = await seedPerson();
    const original = await startCapturing(person.id);
    await verifyPhoneCode(t.db, { personId: person.id, code: original.delivery.code });
    const replacement = await startCapturing(person.id, { phone: "+818098765432" });
    let [p] = await t.db.select().from(persons);
    expect(p?.phone).toBe("+819012345678");
    await verifyPhoneCode(t.db, { personId: person.id, code: replacement.delivery.code });
    [p] = await t.db.select().from(persons);
    expect(p?.phone).toBe("+818098765432");
  });
});

describe("registerPhoneContactUse", () => {
  it("promotes an auth-only number without re-verification, refuses with no number (AC6)", async () => {
    const person = await seedPerson();
    expect(await registerPhoneContactUse(t.db, { personId: person.id })).toEqual({
      outcome: "no_phone",
    });
    const { delivery } = await startCapturing(person.id, { contactUse: false });
    await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    expect(await registerPhoneContactUse(t.db, { personId: person.id })).toEqual({
      outcome: "registered",
    });
    const [p] = await t.db.select().from(persons);
    expect(p?.phoneContactUse).toBe(true);
    expect(await activeRequest(person.id)).toBeUndefined();
  });
});

describe("deletePhone / cancelPhoneVerification / getPhoneState", () => {
  it("delete clears both columns and discards the pending request (AC8 db half)", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id);
    await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    await startCapturing(person.id, { phone: "+818098765432" });
    await deletePhone(t.db, { personId: person.id });
    const [p] = await t.db.select().from(persons);
    expect(p?.phone).toBeNull();
    expect(p?.phoneContactUse).toBe(false);
    expect(await activeRequest(person.id)).toBeUndefined();
    await deletePhone(t.db, { personId: person.id }); // idempotent
  });

  it("delete disables the candidate's SMS second factor in the same transaction (D-015)", async () => {
    const person = await seedPerson();
    const { delivery } = await startCapturing(person.id);
    await verifyPhoneCode(t.db, { personId: person.id, code: delivery.code });
    const [user] = await t.db
      .insert(candidateAuthUsers)
      .values({
        name: "",
        email: "sms2fa-delete@example.com",
        emailVerified: true,
        personId: person.id,
        twoFactorEnabled: true,
      })
      .returning();
    if (user === undefined) throw new Error("fixture auth user missing");
    await t.db
      .insert(candidateAuthTwoFactors)
      .values({ userId: user.id, secret: "seeded", backupCodes: "seeded" });
    await deletePhone(t.db, { personId: person.id });
    const [after] = await t.db
      .select({ twoFactorEnabled: candidateAuthUsers.twoFactorEnabled })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.id, user.id));
    expect(after?.twoFactorEnabled).toBe(false);
    expect(
      await t.db
        .select()
        .from(candidateAuthTwoFactors)
        .where(eq(candidateAuthTwoFactors.userId, user.id)),
    ).toEqual([]);
  });

  it("getPhoneState reports the account and the pending request", async () => {
    const person = await seedPerson();
    expect(await getPhoneState(t.db, person.id)).toEqual({
      phone: null,
      contactUse: false,
      pending: null,
    });
    const { started } = await startCapturing(person.id);
    const pendingState = await getPhoneState(t.db, person.id);
    expect(pendingState.pending).toEqual({
      phone: "+819012345678",
      expiresAt: started.expiresAt,
      resendsRemaining: PHONE_VERIFICATION_MAX_RESENDS,
    });
    await cancelPhoneVerification(t.db, { personId: person.id });
    expect((await getPhoneState(t.db, person.id)).pending).toBeNull();
  });
});

describe("purgeExpiredPhoneVerifications", () => {
  it("deletes expired-unconsumed (+24h) and consumed (+7d) rows, keeps live and grace rows (AC12)", async () => {
    const now = new Date("2026-07-01T05:00:00Z");
    const seed = async (values: { expiresAt: Date; consumedAt?: Date }) => {
      const person = await seedPerson();
      await t.db.insert(phoneVerificationRequests).values({
        personId: person.id,
        phone: "+819012345678",
        codeHash: "x",
        contactUse: true,
        ...values,
      });
      return person.id;
    };
    const live = await seed({ expiresAt: new Date(now.getTime() + HOUR_MS) });
    const expiredGrace = await seed({ expiresAt: new Date(now.getTime() - 23 * HOUR_MS) });
    await seed({ expiresAt: new Date(now.getTime() - 25 * HOUR_MS) });
    const consumedGrace = await seed({
      expiresAt: new Date(now.getTime() - 6 * DAY_MS),
      consumedAt: new Date(now.getTime() - 6 * DAY_MS),
    });
    await seed({
      expiresAt: new Date(now.getTime() - 8 * DAY_MS),
      consumedAt: new Date(now.getTime() - 8 * DAY_MS),
    });
    const result = await purgeExpiredPhoneVerifications(t.db, { now });
    expect(result).toEqual({ expiredDeleted: 1, consumedDeleted: 1 });
    const survivors = await t.db.select().from(phoneVerificationRequests);
    expect(survivors.map((row) => row.personId).sort()).toEqual(
      [live, expiredGrace, consumedGrace].sort(),
    );
    expect(await purgeExpiredPhoneVerifications(t.db, { now })).toEqual({
      expiredDeleted: 0,
      consumedDeleted: 0,
    });
  });
});

describe("phone_verification_requests.updated_at (the timestamps convention)", () => {
  it("a replaced request carries a fresher updated_at than the row it overwrote", async () => {
    const person = await seedPerson();
    await startCapturing(person.id);
    const stale = new Date(Date.now() - 60_000);
    await t.db
      .update(phoneVerificationRequests)
      .set({ updatedAt: stale })
      .where(eq(phoneVerificationRequests.personId, person.id));
    await startCapturing(person.id, { phone: "+818098765432" });
    const row = await activeRequest(person.id);
    expect(row?.updatedAt.getTime()).toBeGreaterThan(stale.getTime());
  });
});
