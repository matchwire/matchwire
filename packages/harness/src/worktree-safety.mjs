// Shared safety predicates for worktree cleanup — the ONE definition of
// "merge-safe" and the ONE worktree-list parser, imported by both
// worktree-clean.mjs (targeted, ADR-0074) and worktree-sweep.mjs
// (idempotent sweep). Keeping this here is what stops the two commands
// from drifting: a branch either command would refuse, the other refuses too.
//
// Agent-agnostic by design: nothing here inspects branch prefixes or worktree
// paths — safety is read purely from git state (clean/dirty, ancestor-of-main,
// merged-PR head, activity age), so it holds identically for worktrees created
// by Claude Code, Codex, Gemini CLI, or `just worktree`.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { GitHubReadError, githubRead, readTarget, unreadable } from "./github-read.ts";

const SECOND_MS = 1000;

export function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts }).trim();
}

export function tryRun(cmd, args, opts = {}) {
  try {
    return run(cmd, args, opts);
  } catch {
    return null;
  }
}

// Parse `git worktree list --porcelain` into { path, head, branch, detached, lock }.
// `head` is the commit that is checked out (null when bare); git reads it from
// its own records, so it is there when the directory is gone. `branch` is the
// short ref name (null when detached or bare). `lock` is the reason of a locked
// entry, "" when it has none, and null when the entry is not locked.
export function listWorktrees() {
  const out = run("git", ["worktree", "list", "--porcelain"]);
  const entries = [];
  for (const block of out.split("\n\n")) {
    const path = block.match(/^worktree (.+)$/m)?.[1];
    if (!path) continue;
    const head = block.match(/^HEAD ([0-9a-f]+)$/m)?.[1] ?? null;
    const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? null;
    const detached = /^detached$/m.test(block);
    const lock = block.match(/^locked ?(.*)$/m)?.[1] ?? null;
    entries.push({ path, head, branch, detached, lock });
  }
  return entries;
}

// The worktrees of this repository that lie inside `path`, as text for a
// message, or null. The status of the outer one does not show them when they are
// ignored, and `git worktree remove` would delete them with it. Git records a
// path as somebody typed it, and only `realpathSync.native` gives the one true
// spelling on a file system that ignores case.
export function nestedWorktrees(path) {
  const outer = `${realpathSync.native(path)}/`;
  const inside = listWorktrees().filter(
    (entry) => existsSync(entry.path) && realpathSync.native(entry.path).startsWith(outer),
  );
  return inside.length > 0 ? inside.map((entry) => entry.path).join(", ") : null;
}

// The sweep locks an entry that alone holds a commit, because git prunes every
// other entry whose directory is gone, `git gc` included. The reason is how a
// later run knows the lock as the sweep's own and takes it off once it is untrue.
const KEPT_REASON = "worktree-sweep: no branch holds the commit of this entry";

export function keepEntry(worktree) {
  if (worktree.lock === null)
    run("git", ["worktree", "lock", "--reason", KEPT_REASON, worktree.path]);
}

export function lockedByOther(worktree) {
  return worktree.lock !== null && worktree.lock !== KEPT_REASON;
}

export function releaseEntry(worktree) {
  if (worktree.lock === KEPT_REASON) tryRun("git", ["worktree", "unlock", worktree.path]);
}

export function removeWorktree(worktree) {
  releaseEntry(worktree);
  run("git", ["worktree", "remove", worktree.path]);
}

// A branch tip is merge-safe when its commits are already in origin/main —
// either directly (ancestor) or via a squash merge (the tip is the recorded
// head of a merged PR, which `git branch -d` cannot see). The merged-PR lookup
// is keyed on the SHA, never a branch name: a base branch advanced to a layer
// PR's head carries no matching name, and the name is the caller's to choose
// anyway. The commits/<sha>/pulls endpoint returns every PR CONTAINING the
// commit, so strict head.sha equality is what keeps a mid-PR tip refused.
//
// The lookup has three answers, and only the first deletes anything
// (ADR-0074): GitHub listed a merged PR whose head is this tip; GitHub
// answered and none is (a list without one, or 422 — its answer for a commit
// it does not know, an unpushed tip); or GitHub could not be asked. Every
// other outcome is the third: an exhausted quota, a 5xx, no response, a body
// that is not the list, a status nobody expected, `gh` missing. `safe` is true
// for the first answer alone, and `unread` carries the reader's own failure
// (github-read.ts) so the caller can say which read failed and when to retry.
export function isAncestorOfMain(tip) {
  return tryRun("git", ["merge-base", "--is-ancestor", tip, "origin/main"]) !== null;
}

/** GitHub's answer for a commit it does not know. */
const UNKNOWN_COMMIT_STATUS = 422;

export function mergedPrHead(tip) {
  const path = `repos/{owner}/{repo}/commits/${tip}/pulls`;
  const target = readTarget(path);
  try {
    let pulls;
    try {
      pulls = JSON.parse(githubRead(path).toString());
    } catch (error) {
      if (error instanceof GitHubReadError) throw error;
      throw unreadable(target, "body is not JSON");
    }
    if (!Array.isArray(pulls)) throw unreadable(target, "body is not a list");
    if (pulls.some((pull) => typeof pull?.head?.sha !== "string"))
      throw unreadable(target, "a listed pull request has no head");
    return {
      safe: pulls.some((pull) => typeof pull.merged_at === "string" && pull.head.sha === tip),
      unread: null,
    };
  } catch (error) {
    if (!(error instanceof GitHubReadError)) throw error;
    const { shape, status } = error.failure;
    if (shape === "answered" && status === UNKNOWN_COMMIT_STATUS)
      return { safe: false, unread: null };
    return { safe: false, unread: error };
  }
}

// `heldQuota` is a quota failure this run already met: with one in hand GitHub
// is not asked again, and a tip that is not an ancestor reads as unasked.
export function mergeSafety(tip, heldQuota = null) {
  if (isAncestorOfMain(tip)) return { safe: true, unread: null };
  if (heldQuota !== null) return { safe: false, unread: heldQuota };
  return mergedPrHead(tip);
}

// Milliseconds since a worktree last showed activity: the newer of its
// checked-out tip's commit time and its root directory's mtime. Used to spare
// the just-merged-but-session-still-alive window. Date.now() is fine in a CLI.
export function worktreeActivityAgeMs(path, tip, now = Date.now()) {
  let newest = 0;
  const commitEpoch = tip && tryRun("git", ["log", "-1", "--format=%ct", tip]);
  if (commitEpoch) newest = Math.max(newest, Number(commitEpoch) * SECOND_MS);
  try {
    newest = Math.max(newest, statSync(path).mtimeMs);
  } catch {
    // path gone — treat as no filesystem signal, commit time (if any) stands.
  }
  return now - newest;
}
