import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Committed VRT baselines must be rendered on Linux in CI only:
// macOS/Windows render different pixels under the system font stack, so a
// darwin/win32 PNG in git would poison the comparison for everyone. This
// checks TRACKED files (`git ls-files`), so local advisory renders
// (gitignored) never false-positive. It runs first in the `test:vrt` script
// via `node --test` (--experimental-strip-types: required on the
// mise-pinned node 22, accepted as a no-op on newer node).

// Anchor on this file's directory, not the process cwd — the check must not
// pass vacuously when invoked from the repo root.
const SCREENSHOTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "__screenshots__");

test("committed VRT baselines are linux-only", () => {
  const tracked = execFileSync("git", ["ls-files", SCREENSHOTS_DIR], {
    encoding: "utf8",
  });
  const offenders = tracked
    .split("\n")
    .filter((line) => line.toLowerCase().endsWith(".png"))
    .filter((line) => !line.toLowerCase().endsWith("-linux.png"));
  assert.deepEqual(
    offenders,
    [],
    `non-linux baselines are committed (regenerate via the CI artifact flow, ADR-0097): ${offenders.join(", ")}`,
  );
});
