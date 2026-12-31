import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The worker's spend module is a re-export (ADR-0199): the seam's contract —
 * one row per attempt, failure propagated, never a stop — is pinned where the
 * seam lives (`packages/db/src/llm-spend-ledger.test.ts`). What this file
 * pins is that the module is the bare re-export, so the worker's floors keep
 * reaching the SAME function, and that it grows no body of its own that a
 * boundary test would have to sweep.
 */

const here = dirname(fileURLToPath(import.meta.url));
const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const source = withoutComments(readFileSync(join(here, "llm-spend.ts"), "utf8")).trim();

describe("the worker's llm-spend module", () => {
  it("is the re-export and nothing else (no second body to drift from the seam)", () => {
    expect(source).toBe('export { spendLlmAttempt } from "@matchwire/db";');
  });
});
