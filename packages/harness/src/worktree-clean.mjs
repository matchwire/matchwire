#!/usr/bin/env node
// Removes one unit's worktree and branch once its work is merged — the
// counterpart of `just worktree`. Targeted only (never a sweep), and refuses
// unless the worktree is clean and not locked by somebody, no other worktree
// lies inside it, and both the branch tip and the commit that the worktree has
// checked out are merge-safe: an ancestor of origin/main, or the head of a
// merged PR (the squash-merge case, where `git branch -d` would refuse even
// though nothing is lost). When GitHub could not be asked about a commit it says
// so, with the reader's reason, deletes nothing and exits 3: that run is one to
// repeat, not a refusal. The predicates and the worktree parser live in
// ./worktree-safety.mjs, shared with worktree-sweep.mjs so the two commands
// cannot drift.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadHarnessConfig } from "./harness-config.mjs";
import { UNREAD_EXIT } from "./read-retry.ts";
import {
  listWorktrees,
  lockedByOther,
  mergeSafety,
  nestedWorktrees,
  removeWorktree,
  run,
  tryRun,
} from "./worktree-safety.mjs";

function fail(message) {
  console.error(`worktree-clean: ${message}`);
  process.exit(1);
}

const [name, branchArg] = process.argv.slice(2);
if (!name) {
  console.error("usage: mw-worktree-clean <name> [branch]");
  process.exit(2);
}
const branch = branchArg || name;

// The path prefix `mw-worktree-create` used — this checkout's
// `harness.config.mjs` `worktree.prefix` (docs/decisions/0250), `matchwire-` on the public
// side — read before any git runs.
let prefix;
try {
  ({ prefix } = (await loadHarnessConfig(process.cwd())).worktree);
} catch (error) {
  fail(error.message);
}

run("git", ["fetch", "origin", "--quiet"]);

if (tryRun("git", ["branch", "--show-current"]) === branch) {
  fail(`refusing to clean the currently checked-out branch (${branch})`);
}

// Locate the worktree by its checked-out branch, falling back to the path
// shape the `just worktree` recipe uses.
const worktrees = listWorktrees();
const worktree =
  worktrees.find((entry) => entry.branch === branch) ??
  worktrees.find((entry) => entry.path.endsWith(`/${prefix}${name}`));
const worktreePath = worktree?.path ?? null;
if (worktreePath === run("git", ["rev-parse", "--show-toplevel"])) {
  fail(`refusing to clean the worktree this command runs in (${worktreePath})`);
}

const tip = tryRun("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
if (!tip && !worktreePath) {
  console.log(`worktree-clean: nothing to clean for ${name} (${branch})`);
  process.exit(0);
}

// A lock comes first: its worktree may lie on a disk that is not there now.
if (worktree && lockedByOther(worktree)) {
  const reason = worktree.lock === "" ? "" : ` (${worktree.lock})`;
  fail(`${worktreePath} is locked${reason} — not deleting`);
}

// A directory that is gone holds no uncommitted changes; its commit is judged below.
if (worktreePath && existsSync(worktreePath)) {
  // Without its `.git` file git would answer for a checkout around it, if any.
  const readable = existsSync(join(worktreePath, ".git"));
  const status = readable ? tryRun("git", ["-C", worktreePath, "status", "--porcelain"]) : null;
  if (status === null) fail(`git cannot read the status of ${worktreePath} — not deleting`);
  if (status !== "") {
    fail(`${worktreePath} has uncommitted changes — commit or discard them first`);
  }
  const nested = nestedWorktrees(worktreePath);
  if (nested !== null) fail(`${worktreePath} contains another worktree (${nested}) — not deleting`);
}

// What a removal could lose: the named branch's tip, and the commit that the
// worktree has checked out when that is another one. A worktree found by its
// path can hold a branch that the command did not name, or a detached HEAD
// whose commit no branch holds.
const judged = [];
if (tip) judged.push({ commit: tip, what: `${branch} tip ${tip.slice(0, 7)}` });
if (worktree && worktree.head !== tip) {
  const at = worktree.branch ?? "a detached HEAD";
  const commit = worktree.head;
  const what = `${commit.slice(0, 7)}, which ${worktreePath} has checked out on ${at},`;
  judged.push({ commit, what });
}

// Nothing below runs unless every commit was PROVEN merge-safe: a read GitHub
// did not answer stops here as surely as an answer of "no" does.
for (const { commit, what } of judged) {
  const safety = mergeSafety(commit);
  if (safety.safe === true) continue;
  if (safety.unread !== null) {
    console.error(
      `worktree-clean: could not ask GitHub whether ${what} is the ` +
        `head of a merged PR — ${safety.unread.message}; nothing deleted, run this again later`,
    );
    process.exit(UNREAD_EXIT);
  }
  fail(`${what} is neither an ancestor of origin/main nor the head of a merged PR — not deleting`);
}

if (worktreePath) {
  removeWorktree(worktree);
  console.log(`worktree-clean: removed worktree ${worktreePath}`);
}
if (tip) {
  run("git", ["branch", "-D", branch]);
  console.log(`worktree-clean: deleted branch ${branch} (was ${tip.slice(0, 7)})`);
}
