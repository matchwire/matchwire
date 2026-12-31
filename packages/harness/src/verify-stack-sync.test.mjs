// Acceptance tests for verify-stack-sync.mjs (docs/decisions/0150):
// the measurement that replaces believing `gh stack sync`'s ✓. A fixture repo
// exercises the four verdicts (AC1) — healthy layers pass with readable
// evidence, a converged ref (the accident ADR-0150 records) and a diff-empty layer
// are named with recovery lines, and a missing ref is named as absence rather
// than left as a bare exit 1. The procedures that tell a driver to run this
// script live in LOOP.md, the skills and ADR-0150 and are reviewed there, not
// pinned here (ADR-0220).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "verify-stack-sync.mjs");

// Hermetic git: no user config, no hooks, no signing — a fixture commit must
// not depend on this machine's lefthook or gpg setup.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });

/**
 * A stack-shaped repo: main ← l1 (one real commit) ← l2 (one real commit),
 * plus the two accident branches — `converged` pointing AT l1's head (the
 * ref convergence ADR-0150 records) and `empty` one --allow-empty commit above l1 (a
 * distinct head whose diff against its parent is empty).
 */
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "verify-stack-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "checkout", "-q", "-b", "l1");
  writeFileSync(join(dir, "l1.txt"), "layer one\n");
  git(dir, "add", "l1.txt");
  git(dir, "commit", "-q", "-m", "l1");
  git(dir, "checkout", "-q", "-b", "l2");
  writeFileSync(join(dir, "l2.txt"), "layer two\n");
  git(dir, "add", "l2.txt");
  git(dir, "commit", "-q", "-m", "l2");
  git(dir, "branch", "converged", "l1");
  git(dir, "checkout", "-q", "-b", "empty", "l1");
  git(dir, "commit", "-q", "--allow-empty", "-m", "rebased to nothing");
  return dir;
}

const run = (cwd, ...refs) =>
  spawnSync(process.execPath, [SCRIPT, ...refs], { cwd, env: GIT_ENV, encoding: "utf8" });

test("AC1: a healthy stack exits 0 with per-layer advance evidence", (t) => {
  const repo = makeRepo(t);
  const result = run(repo, "main", "l1", "l2");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /l1: ahead by 1 commit\(s\), diff non-empty/);
  assert.match(result.stdout, /l2: ahead by 1 commit\(s\), diff non-empty/);
  assert.match(result.stdout, /OK: all 2 layer\(s\) advanced past their parent/);
});

test("AC1: a converged ref is named with recovery lines and exits nonzero", (t) => {
  const repo = makeRepo(t);
  const result = run(repo, "main", "l1", "converged");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /NG: converged: same commit as l1/);
  // The recovery instructions, one line each: reflog → cherry-pick, then
  // re-sync and re-verify — printed, never executed (the Non-goal).
  assert.match(
    result.stdout,
    /recovery: find the pre-sync SHA with git reflog converged, then cherry-pick the lost commits onto that layer/,
  );
  assert.match(
    result.stdout,
    /recovery: push again with gh stack sync, run this check again, and trust the ✓ only after reading exit 0/,
  );
  assert.doesNotMatch(result.stdout, /OK: all/);
});

test("AC1: a layer with a commit but an EMPTY diff against its parent is red — head inequality alone is not advance", (t) => {
  const repo = makeRepo(t);
  const result = run(repo, "main", "l1", "empty");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /NG: empty: the diff against l1 is empty/);
  assert.match(result.stdout, /recovery: find the pre-sync SHA with git reflog empty/);
});

test("AC1: a ref that does not resolve is named as ABSENCE — never a bare exit or a conflict claim", (t) => {
  const repo = makeRepo(t);
  const result = run(repo, "main", "l1", "no-such-branch");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /NG: ref 'no-such-branch' — ref missing, not a conflict/);
  // The pairs whose refs DID resolve still get their verdicts.
  assert.match(result.stdout, /l1: ahead by 1 commit\(s\), diff non-empty/);
});

test("a layer detached from its parent is a broken ancestry, not a pass", (t) => {
  const repo = makeRepo(t);
  // `main` does not contain l1, so (l1 → main) is the severed shape.
  const result = run(repo, "l1", "main");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /NG: main: l1 is not an ancestor/);
});

test("fewer than two refs is usage (exit 2), not a green run over nothing", (t) => {
  const result = run(makeRepo(t), "main");
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /usage: mw-verify-stack-sync/);
});

/** Run with a `git` first on PATH that does `fault` for one subcommand and is git for the rest. */
function runWithFault(t, subcommand, fault) {
  const repo = makeRepo(t);
  const bin = join(repo, "fault-bin");
  mkdirSync(bin);
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nif [ "$1" = ${subcommand} ]; then ${fault}; fi\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return spawnSync(process.execPath, [SCRIPT, "main", "l1", "l2"], {
    cwd: repo,
    env: { ...GIT_ENV, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
  });
}

test("a git that fails or is killed gives no answer: the run stops, and no layer is judged from it", (t) => {
  for (const [subcommand, fault, ending] of [
    ["diff", "exit 128", "exit 128"],
    ["diff", "kill -KILL $$", "SIGKILL"],
    ["merge-base", "exit 128", "exit 128"],
    ["rev-list", "exit 1", "exit 1"],
  ]) {
    const result = runWithFault(t, subcommand, fault);
    const row = `${subcommand}: ${fault}\n${result.stdout}`;
    assert.equal(result.status, 1, row);
    assert.match(
      result.stdout,
      new RegExp(`^verify-stack-sync: NG: \`git ${subcommand} .*\` gave no answer \\(${ending}\\)`),
      row,
    );
    assert.equal(result.stdout.trim().split("\n").length, 1, row);
  }
});

test("an empty layer is red when a file in the checkout has its parent's name", (t) => {
  const repo = makeRepo(t);
  writeFileSync(join(repo, "l1"), "a file, not the layer\n");
  const result = run(repo, "main", "l1", "empty");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /l1: ahead by 1 commit\(s\), diff non-empty/);
  assert.match(result.stdout, /NG: empty: the diff against l1 is empty/);
});
