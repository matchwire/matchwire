#!/usr/bin/env node
// Idempotent, invariant-based sweep of stale worktrees + local branches
// — the periodic/manual backstop to the targeted `worktree-clean` (ADR-0074).
// Enumerates every worktree and every local branch, deletes only what is
// provably safe, and prints one line per item (removed / deleted / skip+reason).
// Exits 0 even when it deletes nothing; a single failing item never aborts the
// rest. A tip GitHub could not be asked about is skipped under that name, and
// once a read meets an exhausted quota the run asks GitHub nothing more.
// Safe to run at any time — the clean-tree and recency guards spare work
// an agent is still doing, whichever agent owns it. Concurrent sweeps in the
// same repo are out of scope.
//
// A worktree whose directory is gone, or whose status git cannot read, is
// skipped with a line too. The entry of the first kind is dropped, and the next
// sweep judges its branch. An entry that alone holds a commit is locked instead,
// and the lock stays until the commit is merge-safe or on a branch, or until
// somebody repairs the worktree.
//
// Usage: worktree-sweep.mjs [--max-age-min N]   (default N = 60)
import { existsSync } from "node:fs";
import { join } from "node:path";
import { quotaExhausted } from "./github-read.ts";
import {
  keepEntry,
  listWorktrees,
  lockedByOther,
  mergeSafety,
  nestedWorktrees,
  releaseEntry,
  removeWorktree,
  run,
  tryRun,
  worktreeActivityAgeMs,
} from "./worktree-safety.mjs";

const PROTECTED_BRANCHES = new Set(["main"]);
const MINUTE_MS = 60_000;

function parseArgsOrExit(argv) {
  let maxAgeMin = 60;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--max-age-min") {
      console.error(`worktree-sweep: unknown argument ${argv[i]}`);
      process.exit(2);
    }
    const n = Number(argv[++i]);
    if (!Number.isFinite(n) || n < 0) {
      console.error(`worktree-sweep: --max-age-min needs a non-negative number, got ${argv[i]}`);
      process.exit(2);
    }
    maxAgeMin = n;
  }
  return { maxAgeMin };
}

const { maxAgeMin } = parseArgsOrExit(process.argv.slice(2));
const maxAgeMs = maxAgeMin * MINUTE_MS;

run("git", ["fetch", "origin", "--quiet"]);

const currentTop = run("git", ["rev-parse", "--show-toplevel"]);
const currentBranch = tryRun("git", ["branch", "--show-current"]) || null;

let removed = 0;
let deleted = 0;
let skipped = 0;
let failed = 0;

function skip(label, reason) {
  skipped++;
  console.log(`skip ${label}: ${reason}`);
}

// Why a tip must be left alone, or null once it is PROVEN merge-safe. A read
// GitHub did not answer is a reason like any other; a quota answer is kept so
// that the tips still to come are not asked about at all.
let unasked = 0;
let heldQuota = null;
function refusal(tip) {
  const safety = mergeSafety(tip, heldQuota);
  if (safety.safe === true) return null;
  if (safety.unread === null) {
    return `tip ${tip.slice(0, 7)} not an ancestor of origin/main nor a merged-PR head`;
  }
  if (quotaExhausted(safety.unread.failure)) heldQuota = safety.unread;
  unasked++;
  return `could not ask GitHub about tip ${tip.slice(0, 7)} — ${safety.unread.message}`;
}

// A worktree without its `.git` file, and mostly without its directory. Git
// prunes such an entry, also in `git gc`, and with a detached HEAD the entry can
// be all that keeps a commit. That entry is locked, so that no prune drops it.
// Any other entry is dropped by itself once its directory is gone, never with
// `git worktree prune`: it would drop entries that this run did not judge.
function settleEntry(worktree, label) {
  const { path, head, detached } = worktree;
  const gone = !existsSync(path);
  const what = gone ? "its directory is gone" : "git cannot read its status";
  const held = !detached || tryRun("git", ["for-each-ref", "--contains", head, "refs/heads/"]);
  const reason = held ? null : refusal(head);
  try {
    if (reason !== null) keepEntry(worktree);
    else if (gone && !lockedByOther(worktree)) removeWorktree(worktree);
    else releaseEntry(worktree);
    skip(label, reason === null ? what : `${what}, and its entry stays: ${reason}`);
  } catch (err) {
    failed++;
    console.error(`skip ${label}: ${what} — ${err.message.split("\n")[0]}`);
  }
}

// --- Pass 1: worktrees (and the branch each has checked out) -----------------
// Track which branch each worktree has checked out so pass 2 skips them: a checked-out
// branch is only ever deleted here, alongside its worktree.
const branchesWithWorktree = new Set();

for (const worktree of listWorktrees()) {
  if (worktree.path === currentTop) continue; // the tree we run in — silently ours
  if (worktree.branch) branchesWithWorktree.add(worktree.branch);

  const label = worktree.branch ?? worktree.path;
  // A bare repository has no HEAD line and no `.git` in it.
  if (worktree.head && !existsSync(join(worktree.path, ".git"))) {
    settleEntry(worktree, label);
    continue;
  }
  releaseEntry(worktree); // somebody repaired it
  if (worktree.detached || !worktree.branch) {
    skip(label, "detached HEAD or no branch — unclassifiable, leaving it");
    continue;
  }
  if (PROTECTED_BRANCHES.has(worktree.branch) || worktree.branch === currentBranch) {
    skip(label, "protected or currently checked-out branch");
    continue;
  }
  const status = tryRun("git", ["-C", worktree.path, "status", "--porcelain"]);
  if (status === null) {
    skip(label, "git cannot read its status");
    continue;
  }
  if (status !== "") {
    skip(label, "worktree has uncommitted changes");
    continue;
  }
  const nested = nestedWorktrees(worktree.path);
  if (nested !== null) {
    skip(label, `another worktree lies inside it (${nested})`);
    continue;
  }
  const tip = tryRun("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${worktree.branch}`]);
  if (!tip) {
    skip(label, "cannot resolve branch tip");
    continue;
  }
  const ageMs = worktreeActivityAgeMs(worktree.path, tip);
  if (ageMs < maxAgeMs) {
    skip(label, `active within ${maxAgeMin}m (${Math.round(ageMs / MINUTE_MS)}m ago)`);
    continue;
  }
  const reason = refusal(tip);
  if (reason !== null) {
    skip(label, reason);
    continue;
  }
  try {
    removeWorktree(worktree);
    console.log(`removed worktree ${worktree.path}`);
    removed++;
    run("git", ["branch", "-D", worktree.branch]);
    console.log(`deleted branch ${worktree.branch} (was ${tip.slice(0, 7)})`);
    deleted++;
  } catch (err) {
    failed++;
    console.error(`skip ${label}: delete failed — ${err.message.split("\n")[0]}`);
  }
}

// --- Pass 2: local branches with no worktree ---------------------------------
// No tree to be dirty and no activity window to protect — merge-safe + not
// current is the whole predicate.
const branches = run("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])
  .split("\n")
  .filter(Boolean);

for (const branch of branches) {
  if (branchesWithWorktree.has(branch)) continue; // handled in pass 1
  if (PROTECTED_BRANCHES.has(branch) || branch === currentBranch) {
    skip(branch, "protected or currently checked-out branch");
    continue;
  }
  const tip = tryRun("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (!tip) continue;
  const reason = refusal(tip);
  if (reason !== null) {
    skip(branch, reason);
    continue;
  }
  try {
    run("git", ["branch", "-D", branch]);
    console.log(`deleted branch ${branch} (was ${tip.slice(0, 7)})`);
    deleted++;
  } catch (err) {
    failed++;
    console.error(`skip ${branch}: delete failed — ${err.message.split("\n")[0]}`);
  }
}

console.log(
  `worktree-sweep: removed ${removed} worktree(s), deleted ${deleted} branch(es), ` +
    `skipped ${skipped}${unasked ? ` (${unasked} of them unasked: GitHub could not be read)` : ""}` +
    `${failed ? `, ${failed} failed` : ""}`,
);

// A per-item delete failure is reported but never fails the sweep — the point
// is that re-running is always safe and always makes progress.
process.exit(0);
