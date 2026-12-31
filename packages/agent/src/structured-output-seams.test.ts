import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STRUCTURED_OUTPUT_SEAMS } from "./structured-output-seams";

/**
 * Coverage gate for the live smoke lane (the `telemetry-coverage` pattern applied to grammar risk): a new
 * `generateObject` call site in this package must be registered, or the one check that issues a real
 * provider request would silently skip it — which is exactly how a 100%-failing save path stayed green.
 */

const srcDir = dirname(fileURLToPath(import.meta.url));

/** The lane's own runner calls `generateObject` over every registered seam — it is not itself a seam. */
const NOT_A_SEAM = new Set(["run-structured-output-smoke.ts"]);

/** Every module in this package that hands a schema to a structured-output call. */
function listSchemaCallSites(): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".ts") ||
      entry.name.endsWith(".test.ts") ||
      NOT_A_SEAM.has(entry.name)
    )
      continue;
    const source = readFileSync(join(srcDir, entry.name), "utf8");
    if (/\b(?:generateObject|streamObject)\s*\(/.test(source) && /\n\s*schema:/.test(source)) {
      files.push(`packages/agent/src/${entry.name}`);
    }
  }
  return files.sort();
}

describe("STRUCTURED_OUTPUT_SEAMS", () => {
  it("registers every structured-output call site in this package", () => {
    const registered = new Set(STRUCTURED_OUTPUT_SEAMS.map((seam) => seam.file));
    expect(listSchemaCallSites().filter((file) => !registered.has(file))).toEqual([]);
  });

  it("registers nothing stale — every entry points at a real call site", () => {
    const callSites = new Set(listSchemaCallSites());
    expect(STRUCTURED_OUTPUT_SEAMS.filter((seam) => !callSites.has(seam.file))).toEqual([]);
  });

  it("names each seam exactly once", () => {
    const names = STRUCTURED_OUTPUT_SEAMS.map((seam) => seam.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
