// Acceptance tests for the AGPL/EE boundary lint (docs/decisions/0037).
// Each test builds a temp workspace containing a verbatim copy of the repo's
// REAL biome.json + biome-plugins/, writes fixture sources, and runs the repo's
// installed biome binary against them — so any edit to the real config that
// weakens the boundary override fails here. Violation assertions require BOTH a
// non-zero exit AND the rule name in the diagnostics; an unrelated error must
// not fake a pass. `--vcs-enabled=false` only detaches biome's git integration
// (the temp workspace is not a git repo); the lint rules under test are
// untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIOME_BIN = join(REPO_ROOT, "node_modules/.bin/biome");
const RULE = "noRestrictedImports";

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "ee-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(REPO_ROOT, "biome.json"), join(root, "biome.json"));
  cpSync(join(REPO_ROOT, "biome-plugins"), join(root, "biome-plugins"), { recursive: true });
  return root;
}

function lint(root, relPath, source) {
  mkdirSync(join(root, dirname(relPath)), { recursive: true });
  writeFileSync(join(root, relPath), source);
  const run = spawnSync(BIOME_BIN, ["lint", "--vcs-enabled=false", relPath], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: run.status, output: run.stdout + run.stderr };
}

function assertFires(root, relPath, source) {
  const { status, output } = lint(root, relPath, source);
  assert.notEqual(status, 0, `${relPath}: expected lint to fail\n${output}`);
  assert.match(output, new RegExp(RULE), `${relPath}: expected ${RULE} in diagnostics`);
}

test("package-name imports of @matchwire/ee fire (static + subpath)", (t) => {
  const root = makeWorkspace(t);
  assertFires(root, "packages/foo/src/pkg.ts", 'import "@matchwire/ee";\n');
  assertFires(root, "packages/foo/src/sub.ts", 'import "@matchwire/ee/sub/path";\n');
});

test("relative-path imports that reach packages/ee are rejected", (t) => {
  const root = makeWorkspace(t);
  // Sibling package: specifier has no `packages` segment — needs the **/ee globs.
  assertFires(root, "packages/foo/src/rel.ts", 'import "../../ee/src/x";\n');
  assertFires(root, "packages/foo/src/bare.ts", 'import "../../ee";\n');
  // Cross-tree from apps/web: specifier carries the packages/ee segment.
  assertFires(root, "apps/web/app/cross.ts", 'import "../../../packages/ee/src/x";\n');
});

test("import type and dynamic import() of EE specifiers fire", (t) => {
  const root = makeWorkspace(t);
  assertFires(
    root,
    "packages/foo/src/typ.ts",
    'import type { X } from "@matchwire/ee";\nexport type Y = X;\n',
  );
  assertFires(root, "packages/foo/src/dyn.ts", 'export const p = import("../../ee/src/x");\n');
});

test("negative control: non-EE imports produce no boundary diagnostic", (t) => {
  const root = makeWorkspace(t);
  const { status, output } = lint(
    root,
    "packages/foo/src/clean.ts",
    // `employee` contains "ee" as a substring but not as a path segment.
    'import "@matchwire/schema";\nimport "../employee/x";\n',
  );
  assert.equal(status, 0, `clean fixture must lint green\n${output}`);
  assert.doesNotMatch(output, new RegExp(RULE));
});

test("negative control: the @matchwire/edition seam package is not caught", (t) => {
  const root = makeWorkspace(t);
  const { status, output } = lint(
    root,
    "packages/foo/src/edition-seam.ts",
    // The AGPL seam package's name and relative packages/edition paths carry
    // "ee" only as a substring (like the `employee` negative above), never as a
    // path segment — the boundary rule must stay silent on all of them.
    'import "@matchwire/edition";\n' +
      'import "@matchwire/edition/testing";\n' +
      'import "../../edition/src/loader";\n' +
      'import "../../../packages/edition/src/loader";\n',
  );
  assert.equal(status, 0, `edition seam fixture must lint green\n${output}`);
  assert.doesNotMatch(output, new RegExp(RULE));
});

test("no path is exempt: packages/ee left the public tree", (t) => {
  // The override used to carry `!packages/ee/**` so the EE package could import
  // its own paths. The package is gone from this tree, so the override's scope
  // is pinned by identity, and a file planted under packages/ee fires like any
  // other.
  const config = JSON.parse(readFileSync(join(REPO_ROOT, "biome.json"), "utf8"));
  const boundary = config.overrides.filter((o) => o.linter?.rules?.style?.[RULE]);
  assert.equal(boundary.length, 1, "exactly one override carries the boundary rule");
  assert.deepEqual(boundary[0].includes, [
    "apps/**/*.{ts,tsx,mts,cts}",
    "packages/**/*.{ts,tsx,mts,cts}",
  ]);
  const root = makeWorkspace(t);
  assertFires(root, "packages/ee/src/inside.ts", 'import "@matchwire/ee/x";\n');
});
