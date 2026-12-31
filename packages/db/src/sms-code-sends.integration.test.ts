import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { persons, smsCodeSends, smsDeliveries } from "./schema";
import { recordSmsCodeSend } from "./sms-code-sends";
import { recordSmsAttemptOutcome, recordSmsProviderStatus } from "./sms-delivery";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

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

const AT = new Date("2026-09-17T10:00:00.000Z"); // clock-free: monotonic delivery updates compare only fixed timestamps

async function seedPerson(): Promise<string> {
  const row = first(
    await t.db
      .insert(persons)
      .values({
        name: "Code Person",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Code Person" } },
      })
      .returning({ id: persons.id }),
  );
  return row.id;
}

async function codeSendRows(personId: string) {
  return await t.db.select().from(smsCodeSends).where(eq(smsCodeSends.personId, personId));
}

async function codeSendOf(providerMessageId: string) {
  return first(
    await t.db
      .select()
      .from(smsCodeSends)
      .where(eq(smsCodeSends.providerMessageId, providerMessageId)),
  );
}

/** One accepted notification send in the other ledger (the capture parent has no FK — ADR-0114). */
async function seedDelivery(providerMessageId: string) {
  const row = first(
    await t.db
      .insert(smsDeliveries)
      .values({ notificationDeliveryId: crypto.randomUUID() })
      .returning(),
  );
  await recordSmsAttemptOutcome(t.db, row.id, { kind: "succeeded", providerMessageId });
  return row.id;
}

async function deliveryOf(id: string) {
  return first(await t.db.select().from(smsDeliveries).where(eq(smsDeliveries.id, id)));
}

describe("recordSmsCodeSend (AC1)", () => {
  it("records person, purpose and sid with created_at, and a second call with the same sid adds no row", async () => {
    const personId = await seedPerson();
    await recordSmsCodeSend(t.db, {
      personId,
      purpose: "verification",
      providerMessageId: "SM_v1",
    });
    await recordSmsCodeSend(t.db, {
      personId,
      purpose: "verification",
      providerMessageId: "SM_v1",
    });
    const rows = await codeSendRows(personId);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.purpose).toBe("verification");
    expect(row?.providerMessageId).toBe("SM_v1");
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(row?.providerStatus).toBeNull();
    expect(row?.providerErrorCode).toBeNull();
    expect(row?.providerStatusAt).toBeNull();

    await recordSmsCodeSend(t.db, { personId, purpose: "two_factor", providerMessageId: "SM_2fa" });
    expect((await codeSendRows(personId)).map((r) => r.purpose).sort()).toEqual([
      "two_factor",
      "verification",
    ]);
  });

  it("the table carries no number, body or code column (ADR-0213)", async () => {
    const result = await t.db.execute<{ column_name: string }>(
      sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sms_code_sends' ORDER BY column_name`,
    );
    expect(result.rows.map((row) => row.column_name)).toEqual([
      "created_at",
      "id",
      "person_id",
      "provider_error_code",
      "provider_message_id",
      "provider_status",
      "provider_status_at",
      "purpose",
      "updated_at",
    ]);
  });

  it("refuses a purpose outside the two code-carrying ones (the CHECK)", async () => {
    const personId = await seedPerson();
    const refused = await t.db
      .insert(smsCodeSends)
      .values({ personId, purpose: "reminder", providerMessageId: "SM_reminder" })
      .then(
        () => undefined,
        (error: unknown) => error as Error & { cause?: Error },
      );
    expect(`${refused?.message} ${refused?.cause?.message ?? ""}`).toMatch(
      /sms_code_sends_purpose_check/,
    );
    expect(await codeSendRows(personId)).toEqual([]);
  });
});

describe("recordSmsProviderStatus over sms_code_sends", () => {
  it("a sid in neither ledger reads unknown and moves nothing; each ledger's sid moves only its own row (AC4)", async () => {
    const personId = await seedPerson();
    await recordSmsCodeSend(t.db, {
      personId,
      purpose: "verification",
      providerMessageId: "SM_code",
    });
    const deliveryId = await seedDelivery("SM_notif");
    const codeBefore = await codeSendOf("SM_code");
    const deliveryBefore = await deliveryOf(deliveryId);

    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM_never", status: "delivered", at: AT }),
    ).resolves.toEqual({ applied: false, reason: "unknown" });
    expect(await codeSendOf("SM_code")).toEqual(codeBefore);
    expect(await deliveryOf(deliveryId)).toEqual(deliveryBefore);

    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM_code", status: "delivered", at: AT }),
    ).resolves.toEqual({ applied: true });
    expect((await codeSendOf("SM_code")).providerStatus).toBe("delivered");
    expect(await deliveryOf(deliveryId)).toEqual(deliveryBefore);

    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM_notif", status: "sent", at: AT }),
    ).resolves.toEqual({ applied: true });
    expect((await deliveryOf(deliveryId)).providerStatus).toBe("sent");
    expect((await codeSendOf("SM_code")).providerStatus).toBe("delivered");
  });

  it("a sid planted in both ledgers moves both — no first-found rule", async () => {
    const personId = await seedPerson();
    await recordSmsCodeSend(t.db, {
      personId,
      purpose: "verification",
      providerMessageId: "SM_both",
    });
    const deliveryId = await seedDelivery("SM_both");
    await expect(
      recordSmsProviderStatus(t.db, { providerMessageId: "SM_both", status: "delivered", at: AT }),
    ).resolves.toEqual({ applied: true });
    expect((await codeSendOf("SM_both")).providerStatus).toBe("delivered");
    expect((await deliveryOf(deliveryId)).providerStatus).toBe("delivered");
  });

  it("dies with its person (person_id CASCADE)", async () => {
    const personId = await seedPerson();
    await recordSmsCodeSend(t.db, {
      personId,
      purpose: "two_factor",
      providerMessageId: "SM_gone",
    });
    await t.db.delete(persons).where(eq(persons.id, personId));
    expect(await codeSendRows(personId)).toEqual([]);
  });
});
