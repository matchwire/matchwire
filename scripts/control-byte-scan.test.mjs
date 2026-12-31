// The control-byte guard's own lane.
//
// THIS FILE IS INSIDE THE SCAN. `control-byte-scan.mjs` takes no
// `fileURLToPath(import.meta.url)` exemption, so every control byte a probe
// needs is CONSTRUCTED (`String.fromCharCode`) and never written as a byte —
// the guard would otherwise report its own test as the first offender. That is
// not a hypothetical: drafting this unit put raw NULs into the spec twice and
// into the guard module once, each time while writing ABOUT NULs.
//
// Two halves, because either alone is worthless:
//
//   * The real-repo half asserts `offenders` is empty — a shape that passes
//     just as happily over a walk that read nothing. So everything that SCOPES
//     the walk is pinned by IDENTITY: the exclusion list's exact value, the
//     swept ∪ skipped set against an independent `git ls-files`, and
//     `bytesRead` against an independent stat sum. A cardinality FLOOR is not
//     enough — a `> 500` floor over a ~2,000-file walk was measured staying
//     green after dropping 1,049 files.
//   * The probe half runs the scan end to end over a REAL git repository built
//     in a temp directory, so `git ls-files`, the extension exclusion and the
//     byte predicate are all exercised together. Calling the predicate directly
//     would measure the predicate, not the reach.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  BINARY_EXTENSIONS,
  formatOffender,
  isControlByte,
  REPO_ROOT,
  scanControlBytes,
} from "./control-byte-scan.mjs";

/** Constructed, never spelled — see the file header. */
const NUL = String.fromCharCode(0x00);
const UNIT_SEPARATOR = String.fromCharCode(0x1f);
const DEL = String.fromCharCode(0x7f);

/** Reads every tracked text file; run it once and share. */
let cached;
const realScan = () => (cached ??= scanControlBytes({ root: REPO_ROOT }));

/** The population, computed independently of the module under test. */
function trackedFilesIndependently(root) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
  return result.stdout.split(NUL).filter(Boolean);
}

// --- (1) the invariant itself ------------------------------------------------

test("AC1: no tracked text file carries a control byte outside tab/LF/CR", () => {
  const { offenders } = realScan();
  assert.deepEqual(
    offenders.map(formatOffender),
    [],
    `control bytes belong in no tracked source; join composite keys with JSON.stringify([...]) instead`,
  );
});

// --- (2) …over a walk that is pinned by identity, not by a floor -------------

test("AC6: the exclusion list is exactly this, and every entry still excludes something", () => {
  // Exact value, not a floor: this is the only list that narrows the walk, so
  // an entry appearing or vanishing has to be a visible edit.
  assert.deepEqual(BINARY_EXTENSIONS, [".png", ".ico", ".docx", ".pdf"]);
  const { skippedByExtension } = realScan();
  // An entry that excludes NOTHING is a dead exclusion — a hole with no file
  // in it yet.
  for (const extension of BINARY_EXTENSIONS) {
    assert.ok(
      (skippedByExtension.get(extension) ?? 0) >= 1,
      `${extension} excluded no tracked file — drop the dead entry or fix the walk`,
    );
  }
  assert.equal(
    skippedByExtension.size,
    BINARY_EXTENSIONS.length,
    "an unlisted extension was skipped",
  );
});

test("AC6: swept ∪ skipped is EXACTLY the tracked set, and the two are disjoint", () => {
  // The pin that survives repo growth and still catches scope loss: dropping a
  // directory, an extension, or a root from the walk changes this set the
  // moment it happens, where a cardinality floor would not notice.
  const { swept, skipped } = realScan();
  const tracked = trackedFilesIndependently(REPO_ROOT);
  assert.deepEqual(new Set([...swept, ...skipped]), new Set(tracked));
  assert.equal(swept.length + skipped.length, tracked.length, "a path was counted twice");
  assert.equal(new Set(swept).size, swept.length);
  for (const file of skipped) assert.equal(swept.includes(file), false);
});

test("AC6: bytesRead equals the size of every swept file — the walk READ them", () => {
  // The difference between listing a file and reading it. An identity, not a
  // floor: a walk that opened half the tree would land on a different number.
  const { swept, bytesRead } = realScan();
  const expected = swept.reduce((total, file) => total + statSync(join(REPO_ROOT, file)).size, 0);
  assert.equal(bytesRead, expected);
  // And a floor, because an empty walk satisfies the identity.
  assert.ok(bytesRead > 50_000_000, `only ${bytesRead} bytes read`);
});

// --- (3) red-side probes over a real git repository --------------------------

const temporaryRoots = [];
after(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

/** A real repo with an index, so `git ls-files` has something to answer. */
function probeRepo(files, { untracked = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "control-byte-probe-"));
  temporaryRoots.push(root);
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  };
  git("-c", "init.defaultBranch=main", "init", "--quiet");
  const write = (name, content) => {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  };
  for (const [name, content] of Object.entries(files)) write(name, content);
  git("add", "--all");
  for (const [name, content] of Object.entries(untracked)) write(name, content);
  return root;
}

test("AC4/AC5: the probes fire on exactly the tracked, non-binary files carrying a control byte", () => {
  // P1's NUL sits at 8_192 — past git's 8000-byte binary-sniff window, the
  // offset that decides whether `git grep` prints parseable lines or
  // `Binary file … matches`. A window-dependent instrument judges this file by
  // its first 8000 bytes; this one reads all of them.
  const lateOffset = 8_192;
  const root = probeRepo(
    {
      "asset.png": `PNG${NUL}payload`, // P3: legitimately binary, excluded
      "clean.md": "tab\tLF\r\nFullwidth punctuation：〜", // P5: no false positive
      // P7–P9 are NOT decoration. Every scoping assertion above pins the set
      // that was SWEPT; none of them pins the set that was JUDGED, and a scan
      // that counts a file, reads its bytes and then skips the predicate for
      // its extension satisfies all of them. Measured: with only the three
      // source-extension probes below, excusing `.md`, `.yml` or extensionless
      // files from the check left this whole lane GREEN.
      "probe-doc.md": `# heading${DEL}\n`, // P7: prose, and a DEL end to end
      "probe-late.ts": `${"a".repeat(lateOffset)}${NUL}tail`, // P1
      "probe-script": `#!/bin/sh${NUL}\n`, // P8: no extension at all
      "probe-sep.txt": `head${UNIT_SEPARATOR}tail`, // P6: the escape route
      "probe-workflow.yml": `on: push${NUL}\n`, // P9: generated-config surface
      "probe-zero.mjs": `${NUL}at the very start`, // P2
    },
    { "untracked.ts": `not in the index${NUL}` }, // P4
  );

  const { offenders, swept, skipped } = scanControlBytes({ root });

  // Exact, ordered, with offsets and byte values — not "at least one offender".
  assert.deepEqual(offenders, [
    { file: "probe-doc.md", offset: 9, byte: 0x7f },
    { file: "probe-late.ts", offset: lateOffset, byte: 0x00 },
    { file: "probe-script", offset: 9, byte: 0x00 },
    { file: "probe-sep.txt", offset: 4, byte: 0x1f },
    { file: "probe-workflow.yml", offset: 8, byte: 0x00 },
    { file: "probe-zero.mjs", offset: 0, byte: 0x00 },
  ]);
  assert.ok(lateOffset > 8_000, "P1 must sit past the 8000-byte sniff window to mean anything");

  // P3: excluded by extension, so its very real NUL is not an offender.
  assert.deepEqual(skipped, ["asset.png"]);
  // P4: untracked, so it is in neither bucket — the population is the INDEX.
  assert.equal(swept.includes("untracked.ts"), false);
  assert.equal(skipped.includes("untracked.ts"), false);
  // P5: read, and clean.
  assert.ok(swept.includes("clean.md"));
});

test("AC5: an empty index sweeps nothing — and that is not what a green looks like", () => {
  // The reading that makes the real-repo `offenders: []` above meaningful: the
  // same empty offender list comes back from a repo with no files at all, which
  // is why every scoping assertion above is an identity.
  const { offenders, swept, skipped, bytesRead } = scanControlBytes({ root: probeRepo({}) });
  assert.deepEqual(offenders, []);
  assert.deepEqual(swept, []);
  assert.deepEqual(skipped, []);
  assert.equal(bytesRead, 0);
});

test("the predicate admits tab/LF/CR and rejects the rest of C0 plus DEL", () => {
  for (const allowed of ["\t", "\n", "\r"]) {
    assert.equal(isControlByte(allowed.charCodeAt(0)), false, JSON.stringify(allowed));
  }
  for (let byte = 0x00; byte < 0x20; byte++) {
    if ([0x09, 0x0a, 0x0d].includes(byte)) continue;
    assert.equal(isControlByte(byte), true, `0x${byte.toString(16)}`);
  }
  assert.equal(isControlByte(DEL.charCodeAt(0)), true);
  assert.equal(isControlByte(0x20), false, "space is not a control byte");
  // Multibyte text is not the problem — the guard bans control bytes, not
  // non-ASCII, and every byte of a UTF-8 continuation sequence is ≥ 0x80.
  for (const byte of Buffer.from("€£")) assert.equal(isControlByte(byte), false);
});
