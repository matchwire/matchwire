import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Structural boundaries (the llm-spend-ledger stance): the SMS attempt
 * counter is an internal cost guardrail — it must never touch billing state,
 * the edition gate, or the matching-volume stop (that the AGPL core never
 * imports the EE package is `biome.json`'s `noRestrictedImports`, which
 * `pnpm lint` runs). Day-boundary behaviour lives with `llmBudgetDay`'s
 * own tests; the ledger writes live in
 * `sms-spend-ledger.integration.test.ts`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const source = withoutComments(readFileSync(join(here, "sms-spend-ledger.ts"), "utf8"));

const FORBIDDEN = [
  ["billingProfiles", "the cap is never a customer-facing quota (ADR-0133 boundary)"],
  ["billingCreditPurchases", "the cap never reads billing state"],
  ["BillingSlot", "no edition-slot coupling (ADR-0132 boundary)"],
  ["jobMatchingUsage", "the cap never drives the matching-volume stop (ADR-0133)"],
] as const;

describe("the ledger module's boundaries", () => {
  for (const [name, why] of FORBIDDEN) {
    it(`never reaches for ${name} — ${why}`, () => {
      expect(source).not.toContain(name);
    });
  }

  it("keys on the SAME budget day as the LLM vessel — one clock for every daily guardrail", () => {
    expect(source).toMatch(/\bllmBudgetDay\b/);
  });

  it("imports the sms tap's store type as a TYPE ONLY — a value import would make this file a scanned store writer", () => {
    expect(source).toMatch(/import type \{ SmsSpendStore \} from "@matchwire\/sms"/);
  });

  it("still finds the names it DOES use (the comment stripper did not eat the code)", () => {
    expect(source).toMatch(/\bsmsSpendLedger\b/);
    expect(source).toMatch(/\bonConflictDoUpdate\b/);
  });
});
