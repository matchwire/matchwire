// Every `bin` the manifest declares, spawned by the path pnpm's shim would
// exec — `<tree>/node_modules/@matchwire/harness/<bin>` through a symlink,
// unrealpathed (bin-shims-fixture.mjs; no workspace package depends on the
// harness, so the installed tree holds no shim, ADR-0062, ADR-0250): from a
// temporary cwd with MW_REPO_ROOT at an empty temporary root and empty stdin,
// each exits non-zero with a non-empty stderr — never the silent exit 0 of an
// entry guard that did not recognise its symlinked argv[1]. The known entries
// are pinned by exit code and message; an entry added later is covered by
// being written into the manifest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXPECTED, judge, shimTree } from "./bin-shims-fixture.mjs";
import { repoRoot } from "./repo-root.mjs";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("the shim tree: a symlink whose realpath is the package, one path per manifest bin, and a bin-less manifest is red by name", (t) => {
  const { root, link, bins } = shimTree();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(realpathSync(link), realpathSync(join(repoRoot(), "packages", "harness")));
  assert.deepEqual(Object.keys(bins).sort(), Object.keys(manifest.bin).sort());
  for (const [name, path] of Object.entries(bins)) {
    assert.ok(path.startsWith(`${link}/`), `${name} does not run through the symlink: ${path}`);
    assert.equal(realpathSync(path), join(realpathSync(link), manifest.bin[name]), name);
  }
  const bare = mkdtempSync(join(tmpdir(), "mw-harness-no-bin-"));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  mkdirSync(join(bare, "pkg"));
  writeFileSync(join(bare, "pkg", "package.json"), JSON.stringify({ name: "@x/no-bin", bin: {} }));
  assert.throws(
    () => shimTree(join(bare, "pkg")),
    /@x\/no-bin declares no bin; the shim suite has nothing to spawn/,
  );
});

test("every bin runs main through its symlinked path from an empty root", (t) => {
  const { root: tree, bins } = shimTree();
  const root = mkdtempSync(join(tmpdir(), "mw-harness-empty-root-"));
  const cwd = mkdtempSync(join(tmpdir(), "mw-harness-cwd-"));
  t.after(() => {
    for (const dir of [tree, root, cwd]) rmSync(dir, { recursive: true, force: true });
  });
  const names = Object.keys(manifest.bin);
  assert.ok(names.length > 0);
  for (const name of names) {
    const run = spawnSync(process.execPath, [bins[name]], {
      cwd,
      encoding: "utf8",
      input: "",
      timeout: 150_000,
      env: { ...process.env, MW_REPO_ROOT: root },
    });
    assert.equal(run.error, undefined, `${name}: ${run.error?.message}`);
    judge(name, run, EXPECTED[name]);
  }
});

test("judge: an exit 0 is red with or without an entry, silent or with a line; a usage refusal passes", () => {
  const known = EXPECTED["mw-new-adr"];
  const silent = { status: 0, stdout: "", stderr: "" };
  assert.throws(() => judge("silent", silent, undefined));
  assert.throws(() => judge("silent", silent, known));
  const line = { status: 0, stdout: "one line\n", stderr: "" };
  assert.throws(() => judge("line", line, undefined));
  assert.throws(() => judge("line", line, known));
  // Each of the two conditions alone is red: a message at exit 0, and a
  // non-zero exit that says nothing.
  assert.throws(() => judge("message", { status: 0, stdout: "", stderr: "done\n" }, undefined));
  assert.throws(() => judge("mute", { status: 2, stdout: "", stderr: "" }, undefined));
  judge("usage", { status: 2, stdout: "", stderr: "usage: mw-something\n" }, undefined);
});
