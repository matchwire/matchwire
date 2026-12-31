import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  llmBudgetDay,
  llmSpendByLaneForDay,
  llmSpendForDay,
  recordLlmSpend,
} from "./llm-spend-ledger";
import { llmSpendLedger } from "./schema";
import { createTestDb, type TestDb, truncateAll } from "./testing/harness";

/**
 * The daily LLM spend ledger against a real database (ADR-0056, ADR-0199):
 * the (day, lane) UNIQUE absorbs concurrent increments into one correctly
 * summed row, the day read sums every lane of ONE budget day only, and the
 * per-lane read lists that day's lanes in the vocabulary's order.
 */

// Noon JST inside the 2026-08-28 budget day; the second instant sits past
// that day's 22:00 UTC boundary.
const NOW = new Date("2026-08-28T03:00:00Z");
const NEXT_DAY = new Date("2026-08-28T22:00:00Z");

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

describe("recordLlmSpend", () => {
  it("sums CONCURRENT increments on one (day, lane) into a single correct row", async () => {
    await Promise.all(
      Array.from({ length: 20 }, () =>
        recordLlmSpend(t.db, { lane: "fit_judgement", count: 1, now: NOW }),
      ),
    );
    const rows = await t.db
      .select()
      .from(llmSpendLedger)
      .where(eq(llmSpendLedger.day, llmBudgetDay(NOW)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lane).toBe("fit_judgement");
    expect(rows[0]?.count).toBe(20);
  });

  it("keeps lanes on separate rows of the same budget day", async () => {
    await recordLlmSpend(t.db, { lane: "candidate_assessment", count: 3, now: NOW });
    await recordLlmSpend(t.db, { lane: "person_cycle", count: 2, now: NOW });
    const rows = await t.db
      .select()
      .from(llmSpendLedger)
      .where(eq(llmSpendLedger.day, llmBudgetDay(NOW)));
    expect(rows.map((row) => [row.lane, row.count]).sort()).toEqual([
      ["candidate_assessment", 3],
      ["person_cycle", 2],
    ]);
  });
});

describe("llmSpendForDay", () => {
  it("sums EVERY lane of the instant's budget day — the budget is one service-wide number", async () => {
    await recordLlmSpend(t.db, { lane: "candidate_assessment", count: 5, now: NOW });
    await recordLlmSpend(t.db, { lane: "brief_revision", count: 4, now: NOW });
    await recordLlmSpend(t.db, { lane: "criteria_derivation", count: 1, now: NOW });
    expect(await llmSpendForDay(t.db, NOW)).toBe(10);
  });

  it("reads zero on an empty day", async () => {
    expect(await llmSpendForDay(t.db, NOW)).toBe(0);
  });

  it("scopes to the 07:00 JST budget day — spend past 22:00 UTC lands on tomorrow's row", async () => {
    await recordLlmSpend(t.db, { lane: "fit_judgement", count: 7, now: NOW });
    await recordLlmSpend(t.db, { lane: "fit_judgement", count: 2, now: NEXT_DAY });
    expect(await llmSpendForDay(t.db, NOW)).toBe(7);
    expect(await llmSpendForDay(t.db, NEXT_DAY)).toBe(2);
  });
});

describe("llmSpendByLaneForDay", () => {
  it("lists ONE day's lanes in the vocabulary's order, absent lanes omitted, other days untouched", async () => {
    await recordLlmSpend(t.db, { lane: "person_cycle", count: 3, now: NOW });
    await recordLlmSpend(t.db, { lane: "fit_judgement", count: 7, now: NOW });
    await recordLlmSpend(t.db, { lane: "candidate_assessment", count: 2, now: NEXT_DAY });
    expect(await llmSpendByLaneForDay(t.db, NOW)).toEqual([
      { lane: "fit_judgement", count: 7 },
      { lane: "person_cycle", count: 3 },
    ]);
    expect(await llmSpendByLaneForDay(t.db, NEXT_DAY)).toEqual([
      { lane: "candidate_assessment", count: 2 },
    ]);
  });

  it("reads an empty list on an empty day", async () => {
    expect(await llmSpendByLaneForDay(t.db, NOW)).toEqual([]);
  });
});
