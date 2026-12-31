import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { smsDeliveries } from "./schema";
import { recordSmsAttemptOutcome, recordSmsProviderStatus } from "./sms-delivery";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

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

/** One attempt row (the capture parent has no FK — ADR-0114), optionally already accepted. */
async function seedAttempt(providerMessageId?: string) {
  const row = first(
    await t.db
      .insert(smsDeliveries)
      .values({ notificationDeliveryId: crypto.randomUUID() })
      .returning(),
  );
  if (providerMessageId !== undefined) {
    await recordSmsAttemptOutcome(t.db, row.id, { kind: "succeeded", providerMessageId });
  }
  return row.id;
}

async function rowOf(id: string) {
  return first(await t.db.select().from(smsDeliveries).where(eq(smsDeliveries.id, id)));
}

const AT = new Date("2026-09-17T10:00:00.000Z"); // clock-free: monotonic delivery updates compare only fixed timestamps
const LATER = new Date("2026-09-17T10:00:05.000Z"); // clock-free: monotonic delivery updates compare only fixed timestamps

describe("recordSmsAttemptOutcome — provider message id", () => {
  it("stores the provider's message id beside the accepted send", async () => {
    const id = await seedAttempt("SM_accepted");
    const row = await rowOf(id);
    expect(row.providerMessageId).toBe("SM_accepted");
    expect(row.deliveredAt).not.toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.providerStatus).toBeNull();
  });

  it("leaves the id NULL when the driver has none (the log driver)", async () => {
    const id = await seedAttempt();
    await recordSmsAttemptOutcome(t.db, id, { kind: "succeeded" });
    expect((await rowOf(id)).providerMessageId).toBeNull();
  });
});

describe("recordSmsProviderStatus", () => {
  it("answers unknown for a sid the ledger never recorded and changes nothing", async () => {
    const id = await seedAttempt("SM_known");
    const before = await rowOf(id);
    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM_never", status: "delivered", at: AT }),
    ).resolves.toEqual({ applied: false, reason: "unknown" });
    expect(await rowOf(id)).toEqual(before);
  });

  it("applies the first status and moves up from sent to delivered", async () => {
    const id = await seedAttempt("SM1");
    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM1", status: "sent", at: AT }),
    ).resolves.toEqual({ applied: true });
    let row = await rowOf(id);
    expect(row.providerStatus).toBe("sent");
    expect(row.providerStatusAt).toEqual(AT);
    expect(row.providerErrorCode).toBeNull();

    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM1", status: "delivered", at: LATER }),
    ).resolves.toEqual({ applied: true });
    row = await rowOf(id);
    expect(row.providerStatus).toBe("delivered");
    expect(row.providerStatusAt).toEqual(LATER);
  });

  it("is monotone: a late lower status and a duplicate both read stale and change nothing", async () => {
    const id = await seedAttempt("SM2");
    await recordSmsProviderStatus(t.db, { providerMessageId: "SM2", status: "delivered", at: AT });
    const before = await rowOf(id);
    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM2", status: "sent", at: LATER }),
    ).resolves.toEqual({ applied: false, reason: "stale" });
    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM2", status: "delivered", at: LATER }),
    ).resolves.toEqual({ applied: false, reason: "stale" });
    expect(await rowOf(id)).toEqual(before);
  });

  it("stores the error code beside a terminal failure, and only there", async () => {
    const id = await seedAttempt("SM3");
    await expect(
      recordSmsProviderStatus(t.db, {
        providerMessageId: "SM3",
        status: "queued",
        errorCode: 99999,
        at: AT,
      }),
    ).resolves.toEqual({ applied: true });
    expect((await rowOf(id)).providerErrorCode).toBeNull();
    await expect(
      recordSmsProviderStatus(t.db, {
        providerMessageId: "SM3",
        status: "failed",
        errorCode: 30007,
        at: LATER,
      }),
    ).resolves.toEqual({ applied: true });
    const row = await rowOf(id);
    expect(row.providerStatus).toBe("failed");
    expect(row.providerErrorCode).toBe(30007);
    expect(row.providerStatusAt).toEqual(LATER);
  });

  it("never overwrites a terminal state with another: delivered then undelivered stays delivered", async () => {
    const id = await seedAttempt("SM4");
    await recordSmsProviderStatus(t.db, { providerMessageId: "SM4", status: "delivered", at: AT });
    await expect(
      recordSmsProviderStatus(t.db, {
        providerMessageId: "SM4",
        status: "undelivered",
        errorCode: 30003,
        at: LATER,
      }),
    ).resolves.toEqual({ applied: false, reason: "stale" });
    const row = await rowOf(id);
    expect(row.providerStatus).toBe("delivered");
    expect(row.providerErrorCode).toBeNull();
    expect(row.providerStatusAt).toEqual(AT);
  });

  it("leaves the worker's columns alone — attempts, last_error and delivered_at do not move", async () => {
    const id = await seedAttempt("SM5");
    const before = await rowOf(id);
    await recordSmsProviderStatus(t.db, { providerMessageId: "SM5", status: "sent", at: AT });
    await recordSmsProviderStatus(t.db, {
      providerMessageId: "SM5",
      status: "undelivered",
      errorCode: 30005,
      at: LATER,
    });
    const after = await rowOf(id);
    expect(after.attempts).toBe(before.attempts);
    expect(after.lastError).toBe(before.lastError);
    expect(after.deliveredAt).toEqual(before.deliveredAt);
    expect(after.providerStatus).toBe("undelivered");
    expect(after.providerErrorCode).toBe(30005);
  });

  it("keys by the provider message id alone: two rows, two sids, each moves on its own", async () => {
    const a = await seedAttempt("SM_a");
    const b = await seedAttempt("SM_b");
    await recordSmsProviderStatus(t.db, { providerMessageId: "SM_a", status: "delivered", at: AT });
    expect((await rowOf(a)).providerStatus).toBe("delivered");
    expect((await rowOf(b)).providerStatus).toBeNull();
  });
});
