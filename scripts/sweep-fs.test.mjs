// The live-tree sweep tolerance contract: ENOENT after enumeration is a skip
// (the file has no findings because it no longer exists), every other error
// still throws (absorbing EACCES/EISDIR would turn "cannot read what should
// be readable" into a silent "no violations"). A dangling symlink is the
// deterministic stand-in for the race — it appears in readdir but ENOENTs on
// stat/read, exactly like a file deleted between enumeration and touch.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readdirRecursive, readFileIfPresent, statIfPresent } from "./sweep-fs.mjs";

function fixtureDir() {
  return mkdtempSync(join(tmpdir(), "sweep-fs-"));
}

test("readFileIfPresent returns the content of a file that exists", () => {
  const dir = fixtureDir();
  writeFileSync(join(dir, "a.txt"), "hello");
  assert.equal(readFileIfPresent(join(dir, "a.txt")), "hello");
  rmSync(dir, { recursive: true, force: true });
});

test("readFileIfPresent returns null for a vanished file and a dangling symlink", () => {
  const dir = fixtureDir();
  symlinkSync(join(dir, "never-existed.txt"), join(dir, "dangling.txt"));
  assert.equal(readFileIfPresent(join(dir, "gone.txt")), null);
  assert.equal(readFileIfPresent(join(dir, "dangling.txt")), null);
  rmSync(dir, { recursive: true, force: true });
});

test("readFileIfPresent rethrows non-ENOENT errors (a directory is not a skip)", () => {
  const dir = fixtureDir();
  assert.throws(() => readFileIfPresent(dir), /EISDIR/);
  rmSync(dir, { recursive: true, force: true });
});

test("statIfPresent returns stats for a file, null for vanished and dangling", () => {
  const dir = fixtureDir();
  writeFileSync(join(dir, "a.txt"), "x");
  symlinkSync(join(dir, "never-existed.txt"), join(dir, "dangling.txt"));
  assert.equal(statIfPresent(join(dir, "a.txt"))?.isFile(), true);
  assert.equal(statIfPresent(join(dir, "gone.txt")), null);
  assert.equal(statIfPresent(join(dir, "dangling.txt")), null);
  rmSync(dir, { recursive: true, force: true });
});

test("readdirRecursive lists a live tree and still throws when the base itself is gone", () => {
  const dir = fixtureDir();
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "a.txt"), "x");
  assert.deepEqual(readdirRecursive(dir).sort(), ["sub", join("sub", "a.txt")]);
  // A persistent ENOENT is a real error, not the mid-enumeration race — the
  // bounded retry must exhaust and rethrow rather than loop or return [].
  assert.throws(() => readdirRecursive(join(dir, "never-existed")), /ENOENT/);
  rmSync(dir, { recursive: true, force: true });
});
