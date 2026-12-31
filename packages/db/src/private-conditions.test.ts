import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Private conditions must not appear in any public schema, even as optional fields.

const SRC = join(__dirname);

/** Every non-test module allowed to name the table or its choke module. */
const ALLOWED_REFERRERS = new Set([
  "schema.ts",
  "index.ts",
  "private-conditions.ts",
  "candidate-agent-scan.ts",
  "candidate-agent-job-fan.ts",
  "erasure-coverage.ts",
  "choke-write-coverage.ts",
  "match-eligibility.ts",
]);

function hasPrivateConditionsReference(source: string) {
  return (
    source.includes("candidatePrivateConditions") ||
    source.includes("candidate_private_conditions") ||
    source.includes("conditionCompileResidues") ||
    source.includes("condition_compile_residues") ||
    source.includes('from "./private-conditions"')
  );
}

describe("candidate_private_conditions stays off every company-facing read path", () => {
  it("only the declared modules reference the table or its choke point", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(SRC)) {
      if (!file.endsWith(".ts") || file.includes(".test.")) continue;
      if (ALLOWED_REFERRERS.has(file)) continue;
      const source = readFileSync(join(SRC, file), "utf8");
      if (hasPrivateConditionsReference(source)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
