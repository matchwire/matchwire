import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";
import { isSweepTarget } from "./choke-write-coverage";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!GENERATED.directories.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile() && !GENERATED.files.has(entry.name)) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

/** Every in-scope real source file (tests excluded by isSweepTarget), repo-root-relative POSIX paths. */
function listRealSources(): { path: string; content: string }[] {
  const sources: { path: string; content: string }[] = [];
  for (const layer of ["apps", "packages"]) {
    for (const entry of readdirSync(join(repoRoot, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const dir of ["app", "src"]) {
        let files: string[];
        try {
          files = walk(join(repoRoot, layer, entry.name, dir));
        } catch {
          continue; // the layout dir does not exist for this workspace
        }
        for (const file of files) {
          const path = relative(repoRoot, file).split(sep).join("/");
          if (isSweepTarget(path)) sources.push({ path, content: readFileSync(file, "utf8") });
        }
      }
    }
  }
  return sources.sort((a, b) => a.path.localeCompare(b.path));
}

const sources = listRealSources();

function referrers(token: string): string[] {
  return sources.filter((source) => source.content.includes(token)).map((source) => source.path);
}

describe("decision records stay outside the candidate realm", () => {
  it("the sweep read a non-trivial tree", () => {
    // Anti-vacuity: the walk covered both layers and real content.
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.some((source) => source.path.startsWith("apps/web/app/"))).toBe(true);
    expect(sources.some((source) => source.path.startsWith("packages/db/src/"))).toBe(true);
  });

  it("only the evaluation request endpoint consumes latestDocDecisionHandoffs", () => {
    // schema.ts appears because the table's own doc comment NAMES its reader.
    expect(referrers("latestDocDecisionHandoffs")).toEqual([
      "apps/web/app/evaluation-requests.server.ts",
      "packages/db/src/candidacies.ts",
      "packages/db/src/evaluation-request-candidate.ts",
      "packages/db/src/index.ts",
      "packages/db/src/schema.ts",
    ]);
  });

  it("only staff decision details consume latestDecisionRecordForCandidacy", () => {
    expect(referrers("latestDecisionRecordForCandidacy")).toEqual([
      "apps/web/app/employer-decisions.server.ts",
      "packages/db/src/candidacies.ts",
      "packages/db/src/index.ts",
    ]);
  });

  it("only the staff selection tab loader consumes latestDecisionRecordsForCandidacies", () => {
    // The pipeline tab reads deciding factors in bulk as the only web consumer
    // is the staff pipeline server module, beside the defining module and
    // the barrel.
    expect(referrers("latestDecisionRecordsForCandidacies")).toEqual([
      "apps/web/app/pipeline.server.ts",
      "packages/db/src/candidacies.ts",
      "packages/db/src/index.ts",
    ]);
  });

  it("only the database guard and registry modules reference ledger tables, excluding candidate modules and MCP", () => {
    // The drizzle export (camel) and the SQL name (snake) are two spellings
    // of one surface — pin both, so neither route around the other.
    // interview-slots.ts joined as the second deciding choke: its
    // verdict verb COMPOSES the owner module's append core (the docstring
    // names the SQL table); the direct drizzle writer stays candidacies.ts.
    expect(referrers("candidacyDecisionRecords")).toEqual([
      "packages/db/src/candidacies.ts",
      "packages/db/src/schema.ts",
    ]);
    expect(referrers("candidacy_decision_records")).toEqual([
      "packages/db/src/candidacies.ts",
      "packages/db/src/choke-write-coverage.ts",
      "packages/db/src/erasure-coverage.ts",
      "packages/db/src/fk-index-coverage.ts",
      "packages/db/src/interview-slots.ts",
      "packages/db/src/schema.ts",
    ]);
  });
});
