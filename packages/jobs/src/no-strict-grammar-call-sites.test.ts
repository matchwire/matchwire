import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The inverse of `packages/agent/src/structured-output-seams.test.ts` (ADR-0168): that coverage walk
 * can only see its own package, so this one pins the other half of the invariant — `@matchwire/jobs`
 * compiles no strict grammar at all. Every structured-output call site belongs in
 * `packages/agent/src`, registered in `STRUCTURED_OUTPUT_SEAMS`, where the nightly live smoke issues
 * the one real provider request the injected-seam test lane structurally never can. A red here means:
 * move the seam to `@matchwire/agent` and register it — never widen this test.
 */

const srcDir = dirname(fileURLToPath(import.meta.url));

/** Same instrument as agent's coverage walk, pointed the opposite way, recursive over src/. */
function walkSchemaCallSites(): { walked: string[]; hits: string[] } {
  const walked: string[] = [];
  const hits: string[] = [];
  for (const entry of readdirSync(srcDir, { recursive: true, withFileTypes: true })) {
    const isNotInScanSet =
      !entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts");
    if (isNotInScanSet) continue;
    const path = join(entry.parentPath, entry.name);
    walked.push(relative(srcDir, path).split(sep).join("/"));
    const source = readFileSync(path, "utf8");
    if (/\b(?:generateObject|streamObject)\s*\(/.test(source) && /\n\s*schema:/.test(source)) {
      hits.push(relative(srcDir, path).split(sep).join("/"));
    }
  }
  return { walked, hits };
}

describe("strict-grammar call sites in @matchwire/jobs", () => {
  it("finds zero — the LLM seams live in @matchwire/agent's smoke registry", () => {
    expect(walkSchemaCallSites().hits).toEqual([]);
  });

  it("really walked this package (scan-set identity, not just an empty verdict)", () => {
    // `toEqual([])` above passes just as happily over a walk that read nothing,
    // so pin real members: an LLM task body, the task table, and one
    // nested file proving the walk descends into subdirectories.
    const { walked } = walkSchemaCallSites();
    expect(walked).toContain("process-import-source.ts");
    expect(walked).toContain("tasks.ts");
    expect(walked).toContain("scripts/queue-status.ts");
  });
});
