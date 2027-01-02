import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

const SCRIPT = new URL("./compact-progress.mjs", import.meta.url).pathname;

const MAX_BYTES = 800;
const KEEP_BYTES = 400;

function run(dir) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      MW_PROGRESS_LEDGER_DIR: dir,
      MW_PROGRESS_COMPACT_MAX_BYTES: `${MAX_BYTES}`,
      MW_PROGRESS_COMPACT_KEEP_BYTES: `${KEEP_BYTES}`,
      MW_PROGRESS_COMPACT_MIN_KEEP_LINES: "2",
    },
  });
}

function ledger(dir) {
  return readFileSync(join(dir, "PROGRESS.md"), "utf8");
}

function makeDir() {
  return makeTempDir("compact-progress-");
}

function entry(n, pad = 60) {
  const day = String(10 + (n % 20)).padStart(2, "0");
  const url = "https://github.com/acme/core";
  return `- 2026-07-${day}: done github:10:${n}:${n} ${url}/issues/${n} ${url}/pull/${n} — ${"x".repeat(pad)}`;
}

test("no-op when the ledger is under the trigger budget", () => {
  const dir = makeDir();
  const text = `${entry(1)}\n${entry(2)}\n`;
  writeFileSync(join(dir, "PROGRESS.md"), text);
  const result = run(dir);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no-op/);
  assert.equal(ledger(dir), text);
  assert.equal(existsSync(join(dir, "PROGRESS-archive.md")), false);
});

test("no-op when the ledger file does not exist", () => {
  const result = run(makeDir());
  assert.equal(result.status, 0);
  assert.match(result.stdout, /nothing to do/);
});

function assertTailRespectsKeepBudget(liveLines) {
  const tail = liveLines.slice(1);
  assert.ok(tail.length >= 2);
  assert.ok(Buffer.byteLength(tail.join("\n"), "utf8") <= KEEP_BYTES);
}

test("rotates oldest lines into the archive and keeps a headed tail", () => {
  const dir = makeDir();
  const lines = Array.from({ length: 10 }, (_, i) => entry(i + 1));
  writeFileSync(join(dir, "PROGRESS.md"), `${lines.join("\n")}\n`);
  const result = run(dir);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /archived \d+ lines/);

  const live = ledger(dir);
  const liveLines = live.trimEnd().split("\n");
  assert.match(liveLines[0], /^\[ledger\] rolling tail — full history: PROGRESS-archive\.md/);
  const archive = readFileSync(join(dir, "PROGRESS-archive.md"), "utf8");
  // Archive + live tail reconstruct the original, in order, nothing lost.
  assert.equal(`${archive}${liveLines.slice(1).join("\n")}\n`, `${lines.join("\n")}\n`);
  // The tail respects the keep budget while never dropping below the floor.
  assertTailRespectsKeepBudget(liveLines);
});

test("second run right after a rotation is a no-op", () => {
  const dir = makeDir();
  const lines = Array.from({ length: 10 }, (_, i) => entry(i + 1));
  writeFileSync(join(dir, "PROGRESS.md"), `${lines.join("\n")}\n`);
  assert.equal(run(dir).status, 0);
  const once = ledger(dir);
  const again = run(dir);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /no-op/);
  assert.equal(ledger(dir), once);
});

test("carries open pending lines forward, archives resolved pairs", () => {
  const dir = makeDir();
  const open = "- 2026-07-11: pending gh — an issue is not yet closed";
  const raised = "- 2026-07-12: pending npmjs-registry — Gate 2 stopped";
  const resolved = "- 2026-07-12: pending npmjs-registry resolved — recovered";
  const lines = [
    entry(1),
    open,
    raised,
    resolved,
    ...Array.from({ length: 6 }, (_, i) => entry(i + 20)),
  ];
  writeFileSync(join(dir, "PROGRESS.md"), `${lines.join("\n")}\n`);
  const result = run(dir);
  assert.equal(result.status, 0);

  const live = ledger(dir);
  assert.ok(live.includes(open), "an open pending line must stay in the live tail");
  const archive = readFileSync(join(dir, "PROGRESS-archive.md"), "utf8");
  assert.ok(archive.includes(raised) && archive.includes(resolved));
  assert.ok(!archive.includes(open));
});

test("the word resolved in a line's body closes nothing — only the closing spelling does", () => {
  const dir = makeDir();
  const pendingWithWord =
    "- 2026-07-11: pending usage-limit — per-layer branches rebuilt, not yet confirmed resolved";
  const lines = [entry(1), pendingWithWord, ...Array.from({ length: 6 }, (_, i) => entry(i + 20))];
  writeFileSync(join(dir, "PROGRESS.md"), `${lines.join("\n")}\n`);
  const result = run(dir);
  assert.equal(result.status, 0);

  const live = ledger(dir);
  assert.ok(live.includes(pendingWithWord), "an open pending line whose body says resolved stays");
  const archive = readFileSync(join(dir, "PROGRESS-archive.md"), "utf8");
  assert.ok(!archive.includes(pendingWithWord));
});

// The grammar is the writer's spelling (progress-ledger.mjs), so an old-form
// line — the ledger's prose before it had a grammar, or the retired `seed`
// kind whose scope now travels in the loop input (ADR-0218) — has no kind and
// nothing to carry: it rotates by age, open-looking or not.
test("untyped lines rotate by age whatever they say; old-form PENDING, LOOP-END and seed are untyped", () => {
  const dir = makeDir();
  const oldPending = "- 2026-07-11: PENDING-gh — an issue is not yet closed";
  const oldLoopEnd = "- 2026-07-12: LOOP-END(maintainer stop)";
  const oldDone = "- 2026-07-12: **a unit** done: older prose";
  const prose = "- 2026-07-12: note (operation): a unit held as a draft, worktree kept";
  const directive = "- 2026-07-12: DIRECTIVE: the next run follows this instruction";
  const seed =
    '- 2026-07-12: seed "pick up every missed i18n string" → https://example.com/project/b';
  const lines = [
    oldPending,
    oldLoopEnd,
    oldDone,
    prose,
    directive,
    seed,
    ...Array.from({ length: 6 }, (_, i) => entry(i + 20)),
  ];
  writeFileSync(join(dir, "PROGRESS.md"), `${lines.join("\n")}\n`);
  assert.equal(run(dir).status, 0);
  const live = ledger(dir);
  const archive = readFileSync(join(dir, "PROGRESS-archive.md"), "utf8");
  for (const line of [oldPending, oldLoopEnd, oldDone, prose, directive, seed]) {
    assert.ok(archive.includes(line) && !live.includes(line), `untyped line must rotate: ${line}`);
  }
});

test("replaces a previous header instead of stacking a second one", () => {
  const dir = makeDir();
  const stale =
    "[ledger] rolling tail (ADR-0110) — full history: PROGRESS-archive.md on this machine + merged PR bodies; last compacted 2026-01-01 (5 lines archived)";
  const lines = [stale, ...Array.from({ length: 10 }, (_, i) => entry(i + 1))];
  writeFileSync(join(dir, "PROGRESS.md"), `${lines.join("\n")}\n`);
  const result = run(dir);
  assert.equal(result.status, 0);
  const headers = ledger(dir)
    .trimEnd()
    .split("\n")
    .filter((line) => line.startsWith("[ledger]"));
  assert.equal(headers.length, 1);
  assert.ok(!headers[0].includes("2026-01-01"));
});

test("keeps everything when the floor already covers the file", () => {
  const dir = makeDir();
  // Two huge lines exceed the trigger but sit at the 2-line floor.
  const text = `${entry(1, 400)}\n${entry(2, 400)}\n`;
  writeFileSync(join(dir, "PROGRESS.md"), text);
  const result = run(dir);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /nothing archivable/);
  assert.equal(ledger(dir), text);
});

// ADR-0110: the ledger is a per-machine untracked file. `.gitignore` cannot
// enforce that on its own — git ignores ignore-rules for paths already in the
// index — so a stray `git add -A` re-tracks it and every later `main-sync`
// overwrites other drivers' appended lines with the committer's stale snapshot,
// which has happened more than once. The two halves are asserted together so
// neither can drift away from the other.
const LEDGER_PATHS = ["PROGRESS.md", "PROGRESS-archive.md"];

function repoRoot() {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  assert.equal(result.status, 0, "git rev-parse --show-toplevel must succeed");
  return result.stdout.trim();
}

function trackedLedgerPaths(root) {
  const result = spawnSync("git", ["ls-files", "--", ...LEDGER_PATHS], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, "git ls-files must succeed");
  return result.stdout.split("\n").filter(Boolean);
}

test("the ledger and its archive are untracked (ADR-0110)", () => {
  const root = repoRoot();
  assert.deepEqual(
    trackedLedgerPaths(root),
    [],
    "PROGRESS.md / PROGRESS-archive.md must not be tracked — run `git rm --cached <path>` and keep the working file",
  );
});

test("git agrees the ledger paths are ignored", () => {
  const root = repoRoot();
  for (const path of LEDGER_PATHS) {
    const result = spawnSync("git", ["check-ignore", "-q", "--no-index", "--", path], {
      cwd: root,
    });
    assert.equal(result.status, 0, `${path} must match a .gitignore rule`);
  }
});
