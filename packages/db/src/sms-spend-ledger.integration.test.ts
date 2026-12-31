import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { llmBudgetDay } from "./llm-spend-ledger";
import { persons, smsSpendLedger } from "./schema";
import { createSmsSpendStore, recordSmsAttempt, smsAttemptsForDay } from "./sms-spend-ledger";
import { createTestDb, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * The per-person daily SMS attempt ledger against a real database
 * (ADR-0056, ADR-0213): the (day, person) UNIQUE absorbs concurrent
 * increments into one correctly summed row, the read scopes to one person's
 * one budget day, and rows die with their person.
 */

// Noon JST inside the 2026-08-28 budget day; the second instant sits past
// that day's 22:00 UTC boundary — the cap recovers there.
const NOW = new Date("2026-08-28T03:00:00Z");
const NEXT_DAY = new Date("2026-08-28T22:00:00Z");

let t: TestDb;
let personId: string;

async function insertPerson(name: string): Promise<string> {
  const [person] = await t.db
    .insert(persons)
    .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
    .returning({ id: persons.id });
  if (person === undefined) {
    throw new Error("person insert returned no row");
  }
  return person.id;
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  personId = await insertPerson("SMS cap person");
});

describe("recordSmsAttempt", () => {
  it("sums CONCURRENT attempts on one (day, person) into a single correct row", async () => {
    await Promise.all(
      Array.from({ length: 20 }, () => recordSmsAttempt(t.db, { personId, now: NOW })),
    );
    const rows = await t.db
      .select()
      .from(smsSpendLedger)
      .where(eq(smsSpendLedger.day, llmBudgetDay(NOW)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.personId).toBe(personId);
    expect(rows[0]?.count).toBe(20);
  });

  it("keeps people on separate rows of the same budget day", async () => {
    const otherId = await insertPerson("Second cap person");
    await recordSmsAttempt(t.db, { personId, now: NOW });
    await recordSmsAttempt(t.db, { personId: otherId, now: NOW });
    await recordSmsAttempt(t.db, { personId: otherId, now: NOW });
    expect(await smsAttemptsForDay(t.db, { personId, now: NOW })).toBe(1);
    expect(await smsAttemptsForDay(t.db, { personId: otherId, now: NOW })).toBe(2);
  });
});

describe("smsAttemptsForDay", () => {
  it("reads zero on an empty day", async () => {
    expect(await smsAttemptsForDay(t.db, { personId, now: NOW })).toBe(0);
  });

  it("scopes to the 07:00 JST budget day — the cap recovers past 22:00 UTC", async () => {
    await recordSmsAttempt(t.db, { personId, now: NOW });
    await recordSmsAttempt(t.db, { personId, now: NOW });
    await recordSmsAttempt(t.db, { personId, now: NOW });
    await recordSmsAttempt(t.db, { personId, now: NEXT_DAY });
    expect(await smsAttemptsForDay(t.db, { personId, now: NOW })).toBe(3);
    expect(await smsAttemptsForDay(t.db, { personId, now: NEXT_DAY })).toBe(1);
  });
});

describe("createSmsSpendStore", () => {
  it("adapts the ledger to the tap's injected store seam", async () => {
    const store = createSmsSpendStore(t.db);
    expect(await store.attemptsForDay(personId, NOW)).toBe(0);
    await store.recordAttempt(personId, NOW);
    expect(await store.attemptsForDay(personId, NOW)).toBe(1);
  });
});

describe("erasure", () => {
  it("drops the counter rows with their person (ON DELETE CASCADE)", async () => {
    await recordSmsAttempt(t.db, { personId, now: NOW });
    await t.db.delete(persons).where(eq(persons.id, personId));
    const rows = await t.db.select().from(smsSpendLedger);
    expect(rows).toEqual([]);
  });
});
