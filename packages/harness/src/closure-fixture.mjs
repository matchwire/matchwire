// The scripts closure as ONE set while it straddles two directories: the
// public side's `scripts/` (read off `repoRoot()`, the cwd or MW_REPO_ROOT)
// and this package's `src/` (this module's own directory), keyed by basename —
// the shape `scripts/test-lanes.mjs` walks, applied to the fence tests that
// pin who imports a rule and who spells it. A basename present in both
// directories is refused here as well as by `package-files.test.mjs`: a copy
// left behind by a move would otherwise shadow the member that moved. The
// non-vacuity lists that read it name `test-lanes.mjs` as the
// `scripts/` witness: public-only, it never leaves `scripts/`, so a walk that
// lost that directory stays red.
//
// A test helper, never shipped: the `-fixture` suffix keeps it out of the
// build and the module walk.
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-root.mjs";

/** The two directories the closure lives in today, real paths. */
export const closureDirs = () => [
  realpathSync(join(repoRoot(), "scripts")),
  realpathSync(dirname(fileURLToPath(import.meta.url))),
];

/**
 * Every file of the closure by basename → absolute path, over both
 * directories (files only, not recursive — a subdirectory is outside every
 * fence's reach, as it always was).
 */
export function closureFiles() {
  const files = new Map();
  for (const dir of closureDirs()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (files.has(entry.name)) {
        throw new Error(`${entry.name} is in both ${dirname(files.get(entry.name))} and ${dir}`);
      }
      files.set(entry.name, join(dir, entry.name));
    }
  }
  return files;
}

/** One member's path, or a throw that names it — never `undefined` into a read. */
export function closureFile(name, files = closureFiles()) {
  const path = files.get(name);
  if (path === undefined) throw new Error(`${name} is in neither directory of the closure`);
  return path;
}
