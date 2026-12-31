import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { llmBudgetDay, llmSpendSeam, spendLlmAttempt } from "./llm-spend-ledger";
import { LLM_SPEND_LANES } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * The budget-day label's fixed-offset derivation (ADR-0199): 07:00 JST =
 * 22:00 UTC, so the label is the UTC date of `instant + 2h`. The behavioural
 * ledger writes live in `llm-spend-ledger.integration.test.ts`.
 */

describe("llmBudgetDay", () => {
  it("labels 21:59:59Z with the old day — the boundary has not passed", () => {
    expect(llmBudgetDay(new Date("2026-08-28T21:59:59Z"))).toBe("2026-08-28");
  });

  it("labels 22:00:00Z with the NEW day — the boundary instant itself belongs to tomorrow", () => {
    expect(llmBudgetDay(new Date("2026-08-28T22:00:00Z"))).toBe("2026-08-29");
  });

  it("keeps a JST daytime instant on its own JST calendar day", () => {
    // 2026-08-28T03:00Z = 12:00 JST — squarely inside the 08-28 budget day.
    expect(llmBudgetDay(new Date("2026-08-28T03:00:00Z"))).toBe("2026-08-28");
  });

  it("places the JST deep-night floor window at the END of the budget day (ADR-0199's time order)", () => {
    // 19:00 UTC = 04:00 JST next calendar day, still BEFORE the 22:00 UTC
    // boundary — the floors drain what the daytime reactions left.
    expect(llmBudgetDay(new Date("2026-08-28T19:00:00Z"))).toBe("2026-08-28");
  });
});

describe("LLM_SPEND_LANES", () => {
  it("carries ADR-0199's five worker lanes, the nightly occupation tidy's, the imports', the five kinds of press a person or a staff member starts and the written time bands' save-time reading, the presses after the worker's", () => {
    expect([...LLM_SPEND_LANES]).toEqual([
      "candidate_assessment",
      "fit_judgement",
      "criteria_derivation",
      "brief_revision",
      "person_cycle",
      "occupation_normalize",
      "import_structuring",
      "rewrite",
      "draft_request",
      "search_interpretation",
      "brief_guide",
      "condition_compile",
      "availability_note",
    ]);
  });
});

/**
 * The spend seam's contract (ADR-0199): one row per ATTEMPT, written after
 * the call, whether the call succeeded or failed — the real ledger writes
 * are the integration lane's. The fake database below answers the one
 * write shape `recordLlmSpend` issues and counts it.
 */
function fakeDb(fail = false): { db: AnyDb; writes: { lane: string; count: number }[] } {
  const writes: { lane: string; count: number }[] = [];
  const db = {
    insert: () => ({
      values: (row: { lane: string; count: number }) => ({
        onConflictDoUpdate: async () => {
          if (fail) throw new Error("ledger unreachable");
          writes.push({ lane: row.lane, count: row.count });
        },
      }),
    }),
  } as unknown as AnyDb;
  return { db, writes };
}

describe("spendLlmAttempt", () => {
  const now = new Date("2026-08-28T03:00:00Z");

  it("records one attempt on the caller's lane after the call completes, and returns the result", async () => {
    const { db, writes } = fakeDb();
    await expect(spendLlmAttempt(db, { lane: "fit_judgement", now }, async () => 42)).resolves.toBe(
      42,
    );
    expect(writes).toEqual([{ lane: "fit_judgement", count: 1 }]);
  });

  it("records a FAILING attempt too, then lets the failure propagate — attempts, not successes", async () => {
    const { db, writes } = fakeDb();
    await expect(
      spendLlmAttempt(db, { lane: "rewrite", now }, async () => {
        throw new Error("provider down");
      }),
    ).rejects.toThrow("provider down");
    expect(writes).toEqual([{ lane: "rewrite", count: 1 }]);
  });

  it("a failing ledger WRITE propagates, even over a successful call — a db the ledger cannot reach is a run that should stop", async () => {
    const { db } = fakeDb(true);
    await expect(
      spendLlmAttempt(db, { lane: "draft_request", now }, async () => "drafted"),
    ).rejects.toThrow("ledger unreachable");
  });

  it("llmSpendSeam binds the database and the clock: the entrance names only the lane and the call", async () => {
    const { db, writes } = fakeDb();
    const spend = llmSpendSeam(db);
    await expect(spend("condition_compile", async () => "auto")).resolves.toBe("auto");
    await expect(
      spend("condition_compile", async () => {
        throw new Error("timeout");
      }),
    ).rejects.toThrow("timeout");
    expect(writes).toEqual([
      { lane: "condition_compile", count: 1 },
      { lane: "condition_compile", count: 1 },
    ]);
  });

  it("never stops a call: the seam's body reads no total, hands no remaining count to a caller and reads no environment", () => {
    // The module also DEFINES the day total (`llmSpendForDay`), so the pin is
    // on the seam's own body, cut from its signature to the next export.
    const start = source.indexOf("export async function spendLlmAttempt");
    const end = source.indexOf("export ", start + 1);
    const body = source.slice(start, end === -1 ? undefined : end);
    expect(body).toContain("recordLlmSpend(");
    expect(body).not.toMatch(/\bllmSpendForDay\b/);
    expect(body).not.toMatch(/\bllmSpendByLaneForDay\b/);
    expect(body).not.toMatch(/attemptsLeft/);
    expect(body).not.toMatch(/process\.env/);
  });
});

/**
 * Structural boundaries: the ledger is an internal operating-cost counter —
 * it must never touch billing state, the edition gate, or the
 * matching-volume stop, and the AGPL core never imports the EE package.
 */
const here = dirname(fileURLToPath(import.meta.url));
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const source = withoutComments(readFileSync(join(here, "llm-spend-ledger.ts"), "utf8"));

const FORBIDDEN = [
  ["@matchwire/ee", "the AGPL core never imports the commercial package"],
  ["billingProfiles", "the vessel is never a customer-facing quota (ADR-0133 boundary)"],
  ["billingCreditPurchases", "the vessel never reads billing state"],
  ["BillingSlot", "no edition-slot coupling (ADR-0132 boundary)"],
  ["resolveEdition", "no edition gate coupling (ADR-0131 boundary)"],
  ["jobMatchingUsage", "the vessel never drives the matching-volume stop (ADR-0133)"],
  ["isNewMatchingPaused", "the ledger never drives the matching-volume stop (ADR-0133)"],
] as const;

describe("the ledger module's boundaries", () => {
  for (const [name, why] of FORBIDDEN) {
    it(`never reaches for ${name} — ${why}`, () => {
      expect(source).not.toContain(name);
    });
  }

  it("still finds the names it DOES use (the comment stripper did not eat the code)", () => {
    expect(source).toMatch(/\bllmSpendLedger\b/);
    expect(source).toMatch(/\bonConflictDoUpdate\b/);
    expect(source).toMatch(/\bspendLlmAttempt\b/);
  });
});
