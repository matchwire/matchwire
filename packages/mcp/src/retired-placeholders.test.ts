import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

/**
 * The env-placeholder identity (`MW_TENANT_ID` / `MW_VIEWER_TOKEN`) is
 * retired: its resolvers are deleted, and nothing in
 * app/package source may read the vars again. DB-free repo sweep, runs under
 * `pnpm test` (the PR gate). Docs/specs/ADRs may still mention the history.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard file never matches itself.
// A resolver cannot read either var without spelling its name, so the two
// names are the whole ban.
const RETIRED = ["MW_TENANT" + "_ID", "MW_VIEWER" + "_TOKEN"];

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

// Manual walk so node_modules/dist are pruned BEFORE descending — a
// `recursive: true` readdir enumerates every node_modules tree first and
// times out under full turbo parallel load as workspace packages grow.
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (GENERATED.directories.has(entry.name)) continue;
      files.push(...sourceFiles(full));
    } else if (
      entry.isFile() &&
      !GENERATED.files.has(entry.name) &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
    ) {
      files.push(full);
    }
  }
  return files;
}

// A repo-wide scan costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_SOURCE_TEXT = new Map<string, string>();
for (const root of ["apps", "packages"].map((top) => join(repoRoot, top))) {
  for (const file of sourceFiles(root)) REAL_SOURCE_TEXT.set(file, readFileSync(file, "utf8"));
}

describe("retired identity placeholders", () => {
  it(
    "no app/package source reads MW_TENANT_ID / MW_VIEWER_TOKEN or their resolvers",
    () => {
      const offenders: string[] = [];
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        for (const token of RETIRED) {
          if (text.includes(token)) {
            offenders.push(`${relative(repoRoot, file)}: ${token}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );
});
