// Acceptance tests for worktree-sweep.mjs, each against a throwaway
// repo + local bare origin. `gh` is stubbed via PATH behind the envelope head,
// argument-sensitive on purpose: it answers only the sha-keyed read
// `gh api …/commits/<sha>/pulls` — a merged PR with that head for the sha in
// $WTSWEEP_TEST_MERGED_HEADS, and 422 (GitHub's answer for a commit it does not
// know; a fixture's tip is never pushed) for any other. $WTSWEEP_TEST_ANSWER
// swaps in a failed answer for every sha, and each read is appended to
// $WTSWEEP_TEST_LOG. Any other invocation — the retired branch-name lookup
// included — fails. Tests default to --max-age-min 0 so freshly-built fixtures
// count as idle; the recency guard gets its own test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GH_ENVELOPE_HEAD } from "./gh-envelope-fixture.mjs";
import { git, worktreeFixture } from "./worktree-fixture.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "worktree-sweep.mjs");

function makeFixture(t) {
  const { root, repo } = worktreeFixture(t, "wtsweep-");

  const bin = join(root, "bin");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
${GH_ENVELOPE_HEAD}case "$1 $2" in
  "api repos/{owner}/{repo}/commits/"*"/pulls") ;;
  *) exit 1 ;;
esac
if [ -n "\${WTSWEEP_TEST_LOG:-}" ]; then echo "$2" >> "$WTSWEEP_TEST_LOG"; fi
tip="\${2#*/commits/}"; tip="\${tip%/pulls}"
case "\${WTSWEEP_TEST_ANSWER:-}" in
  quota)
    echo "gh: API rate limit exceeded for user ID 4242. (HTTP 403)" >&2
    echo "header: x-ratelimit-remaining: 0" >&2
    echo "header: x-ratelimit-reset: $WTSWEEP_TEST_RESET" >&2
    exit 1 ;;
  502) echo "gh: HTTP 502" >&2; exit 1 ;;
esac
if [ -n "\${WTSWEEP_TEST_MERGED_HEADS:-}" ] && [ "$tip" = "$WTSWEEP_TEST_MERGED_HEADS" ]; then
  echo '[{"merged_at":"1970-01-01T00:00:00Z","head":{"sha":"'"$tip"'"}}]'
  exit 0
fi
echo "gh: No commit found for SHA: $tip (HTTP 422)" >&2
exit 1
`,
  );
  chmodSync(gh, 0o755);

  return { root, repo, bin };
}

// A worktree branched from origin/main whose tip == origin/main (an ancestor):
// merge-safe with no extra commits.
function addMergedWorktree(fixture, name, branch = name) {
  const path = join(fixture.root, `matchwire-${name}`);
  git(fixture.repo, "worktree", "add", path, "-b", branch);
  return path;
}

// A worktree with its own commit on top — not an ancestor of origin/main.
function addUnmergedWorktree(fixture, name, branch = name) {
  const path = addMergedWorktree(fixture, name, branch);
  writeFileSync(join(path, `${name}.txt`), `${name}\n`);
  git(path, "add", ".");
  git(path, "commit", "-m", `chore: work on ${name}`);
  return path;
}

function runSweep(fixture, args = ["--max-age-min", "0"], env = {}, cwd = fixture.repo) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: `${fixture.bin}:${process.env.PATH}`, ...env },
  });
}

test("sweep retains worktree-less empty reservation commits", (t) => {
  const f = makeFixture(t),
    branch = "feature/gh-11-1";
  const parent = git(f.repo, "rev-parse", "HEAD"),
    tree = git(f.repo, "rev-parse", "HEAD^{tree}");
  const sha = git(
    f.repo,
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    "chore: reserve github:11:101:1 draft [owner]",
  );
  git(f.repo, "branch", branch, sha);
  assert.equal(runSweep(f).status, 0);
  assert.equal(git(f.repo, "rev-parse", branch), sha);
});

test("skips a worktree with uncommitted changes", (t) => {
  const fixture = makeFixture(t);
  const worktreePath = addMergedWorktree(fixture, "dirty");
  writeFileSync(join(worktreePath, "wip.txt"), "wip\n");

  const result = runSweep(fixture);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /skip dirty: worktree has uncommitted changes/);
  assert.ok(existsSync(worktreePath));
  assert.notEqual(git(fixture.repo, "branch", "--list", "dirty"), "");
});

test("deletes a squash-merged worktree whose tip is a merged-PR head", (t) => {
  const fixture = makeFixture(t);
  const worktreePath = addUnmergedWorktree(fixture, "shipped", "feature/shipped");
  const tip = git(worktreePath, "rev-parse", "HEAD");

  // Without the gh stub returning the head, it survives...
  assert.match(runSweep(fixture).stdout, /skip feature\/shipped: tip/);
  assert.ok(existsSync(worktreePath));

  // ...with it, the squash case is deleted.
  const result = runSweep(fixture, ["--max-age-min", "0"], { WTSWEEP_TEST_MERGED_HEADS: tip });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /removed worktree/);
  assert.match(result.stdout, /deleted branch feature\/shipped/);
  assert.ok(!existsSync(worktreePath));
  assert.equal(git(fixture.repo, "branch", "--list", "feature/shipped"), "");
});

function assertDroppedGuardDeletesTree(fixture, worktreePath) {
  const swept = runSweep(fixture, ["--max-age-min", "0"]);
  assert.equal(swept.status, 0);
  assert.match(swept.stdout, /removed worktree/);
  assert.ok(!existsSync(worktreePath));
}

test("skips a merge-safe, clean worktree that is still recently active", (t) => {
  const fixture = makeFixture(t);
  const worktreePath = addMergedWorktree(fixture, "fresh");

  // Default 60m threshold: the just-created worktree is well within it.
  const guarded = runSweep(fixture, []);
  assert.equal(guarded.status, 0);
  assert.match(guarded.stdout, /skip fresh: active within 60m/);
  assert.ok(existsSync(worktreePath));

  // Same tree with the guard dropped to 0m is deleted.
  assertDroppedGuardDeletesTree(fixture, worktreePath);
});

test("never touches the current worktree, its branch, or main", (t) => {
  const fixture = makeFixture(t);
  // Run the sweep from a linked worktree on a merge-safe, ancestor-tip branch.
  // Git can remove a linked tree and never the main one, so only the guards on
  // the tree and the branch the sweep runs in can save this one.
  const current = addMergedWorktree(fixture, "current", "current-branch");
  // No tree holds `main`, so only the protected-branch guard keeps it.
  git(fixture.repo, "switch", "--detach");

  const result = runSweep(fixture, undefined, undefined, current);
  assert.equal(result.status, 0);
  assert.ok(existsSync(current));
  assert.ok(existsSync(fixture.repo));
  assert.notEqual(git(fixture.repo, "branch", "--list", "current-branch"), "");
  assert.notEqual(git(fixture.repo, "branch", "--list", "main"), "");
  // The tree the sweep runs in gets no line of its own. Its branch is reported
  // as skipped by the pass over branches.
  assert.doesNotMatch(result.stdout, /removed worktree/);
});

test("deletes a merge-safe branch with no worktree, keeps an unmerged one", (t) => {
  const fixture = makeFixture(t);
  // Ancestor-of-main branch, never checked out into a worktree.
  git(fixture.repo, "branch", "stale-merged");
  // Unmerged branch with an extra commit, also no worktree.
  git(fixture.repo, "branch", "stale-unmerged");
  const wt = git(fixture.repo, "worktree", "add", join(fixture.root, "tmp"), "stale-unmerged");
  writeFileSync(join(fixture.root, "tmp", "x.txt"), "x\n");
  git(join(fixture.root, "tmp"), "add", ".");
  git(join(fixture.root, "tmp"), "commit", "-m", "chore: extra");
  git(fixture.repo, "worktree", "remove", "--force", join(fixture.root, "tmp"));
  void wt;

  const result = runSweep(fixture);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /deleted branch stale-merged/);
  assert.equal(git(fixture.repo, "branch", "--list", "stale-merged"), "");
  assert.match(result.stdout, /skip stale-unmerged: tip .* not an ancestor/);
  assert.notEqual(git(fixture.repo, "branch", "--list", "stale-unmerged"), "");
});

test("an already-clean repo sweeps to a no-op and exits 0", (t) => {
  const result = runSweep(makeFixture(t));
  assert.equal(result.status, 0);
  assert.match(result.stdout, /removed 0 worktree\(s\), deleted 0 branch\(es\)/);
});

test("a locked (un-removable) worktree is reported but does not stop the sweep", (t) => {
  const fixture = makeFixture(t);
  const locked = addMergedWorktree(fixture, "locked");
  const other = addMergedWorktree(fixture, "other");
  // `git worktree remove` refuses a locked tree without --force — the sweep must
  // report it and carry on, deleting the second tree and exiting 0.
  git(fixture.repo, "worktree", "lock", locked);

  const result = runSweep(fixture);
  assert.equal(result.status, 0);
  assert.match(result.stderr, /skip locked: delete failed/);
  assert.ok(existsSync(locked));
  assert.ok(!existsSync(other));
  assert.match(result.stdout, /1 failed/);
});

// Two squash-shaped worktrees and one branch with no worktree, none an
// ancestor of origin/main: three tips only GitHub's answer could release.
function addThreeShipped(fixture) {
  const first = addUnmergedWorktree(fixture, "one", "feature/one");
  const second = addUnmergedWorktree(fixture, "two", "feature/two");
  const loose = addUnmergedWorktree(fixture, "loose", "feature/loose");
  git(fixture.repo, "worktree", "remove", "--force", loose);
  return [first, second];
}
const reads = (log) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

test("quota: the tip is skipped as unasked, GitHub is asked once, nothing is deleted, exit 0", (t) => {
  const fixture = makeFixture(t);
  const kept = addThreeShipped(fixture);
  const log = join(fixture.root, "gh.log");
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const at = new Date(reset * 1000).toISOString();
  // The deleting answer is one env var away for the first tip: the quota answer wins.
  const result = runSweep(fixture, ["--max-age-min", "0"], {
    WTSWEEP_TEST_ANSWER: "quota",
    WTSWEEP_TEST_RESET: String(reset),
    WTSWEEP_TEST_MERGED_HEADS: git(kept[0], "rev-parse", "HEAD"),
    WTSWEEP_TEST_LOG: log,
  });
  assert.equal(result.status, 0, result.stderr);
  for (const branch of ["feature/one", "feature/two", "feature/loose"]) {
    assert.match(
      result.stdout,
      new RegExp(
        `^skip ${branch}: could not ask GitHub about tip [0-9a-f]{7} — GitHub quota exhausted; retry no earlier than ${at}$`,
        "m",
      ),
    );
    assert.notEqual(git(fixture.repo, "branch", "--list", branch), "");
  }
  for (const path of kept) assert.ok(existsSync(path));
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /merged-PR head|user ID|removed worktree|deleted branch/,
  );
  assert.match(
    result.stdout,
    /removed 0 worktree\(s\), deleted 0 branch\(es\), skipped 4 \(3 of them unasked: GitHub could not be read\)$/m,
  );
  assert.equal(
    reads(log).length,
    1,
    `GitHub was asked again after the quota answer: ${reads(log)}`,
  );
});

test("a 502 is unasked too, tip by tip: every tip is asked, none is deleted", (t) => {
  const fixture = makeFixture(t);
  const kept = addThreeShipped(fixture);
  const log = join(fixture.root, "gh.log");
  const result = runSweep(fixture, ["--max-age-min", "0"], {
    WTSWEEP_TEST_ANSWER: "502",
    WTSWEEP_TEST_MERGED_HEADS: git(kept[0], "rev-parse", "HEAD"),
    WTSWEEP_TEST_LOG: log,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout.match(
      /^skip feature\/\w+: could not ask GitHub about tip [0-9a-f]{7} — GitHub answered 502 for repos\/\{owner\}\/\{repo\}\/commits\/[0-9a-f]{40}\/pulls$/gm,
    )?.length,
    3,
    result.stdout,
  );
  for (const path of kept) assert.ok(existsSync(path));
  assert.notEqual(git(fixture.repo, "branch", "--list", "feature/loose"), "");
  assert.doesNotMatch(result.stdout, /merged-PR head|removed worktree|deleted branch/);
  assert.equal(reads(log).length, 3);
});

test("a worktree whose directory or status is gone is skipped, and the sweep goes on", (t) => {
  const fixture = makeFixture(t);
  const gone = addMergedWorktree(fixture, "a-gone");
  const unreadable = addMergedWorktree(fixture, "b-unreadable");
  const last = addMergedWorktree(fixture, "c-last");
  rmSync(gone, { recursive: true });
  rmSync(join(unreadable, ".git"));

  const result = runSweep(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^skip a-gone: its directory is gone$/m);
  assert.match(result.stdout, /^skip b-unreadable: git cannot read its status$/m);
  // Those two and `main`.
  assert.match(result.stdout, /removed 1 worktree\(s\), deleted 1 branch\(es\), skipped 3$/m);
  assert.ok(!existsSync(last));
  assert.ok(existsSync(unreadable));
  assert.ok(!git(fixture.repo, "worktree", "list", "--porcelain").includes(gone));

  // The entry is gone now, so the next sweep judges the branch.
  assert.match(runSweep(fixture).stdout, /^deleted branch a-gone /m);
});

test("a worktree that contains another one is skipped, and the inner one is judged by itself", (t) => {
  const fixture = makeFixture(t);
  const outer = addMergedWorktree(fixture, "outer");
  writeFileSync(join(fixture.repo, ".git", "info", "exclude"), "**/.claude/worktrees/\n");
  const inner = join(outer, ".claude", "worktrees", "agent");
  git(outer, "worktree", "add", inner, "-b", "agent");
  writeFileSync(join(inner, "wip.txt"), "wip\n");

  const result = runSweep(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^skip outer: another worktree lies inside it \(.*\/agent\)$/m);
  assert.match(result.stdout, /^skip agent: worktree has uncommitted changes$/m);
  assert.ok(existsSync(join(inner, "wip.txt")));

  // Without the work in it, the inner one goes, and the outer one on the next run.
  rmSync(join(inner, "wip.txt"));
  runSweep(fixture);
  assert.ok(!existsSync(inner));
  runSweep(fixture);
  assert.ok(!existsSync(outer));
});

test("an entry that alone holds a commit stays through every prune until the commit is safe", (t) => {
  const fixture = makeFixture(t);
  const names = ["alone", "no-git-file", "merged", "on-branch", "locked", "repairable"];
  const paths = names.map((name) => join(fixture.root, name));
  const [alone, noGitFile, merged, onBranch, locked, repairable] = paths;
  for (const path of paths) git(fixture.repo, "worktree", "add", "--detach", path);
  for (const path of [alone, noGitFile, onBranch]) {
    git(path, "commit", "--allow-empty", "-m", path);
  }
  git(onBranch, "branch", "holder");
  git(fixture.repo, "worktree", "lock", locked);
  const [commit, other] = [alone, noGitFile].map((path) => git(path, "rev-parse", "HEAD"));
  for (const path of paths) {
    const directoryStays = path === noGitFile || path === repairable;
    rmSync(directoryStays ? join(path, ".git") : path, { recursive: true });
  }
  const entries = () => git(fixture.repo, "worktree", "list", "--porcelain");
  const said = [
    `alone: its directory is gone, and its entry stays: tip ${commit.slice(0, 7)} not an`,
    `no-git-file: git cannot read its status, and its entry stays: tip ${other.slice(0, 7)} not an`,
  ];

  const lockOf = (path) =>
    entries()
      .split("\n\n")
      .find((entry) => entry.includes(`${path}\n`))
      ?.match(/^locked.*$/m)?.[0];

  // An answer that GitHub did not give keeps the entry as well.
  runSweep(fixture, ["--max-age-min", "0"], { WTSWEEP_TEST_ANSWER: "502" });
  for (const path of [alone, noGitFile]) assert.match(lockOf(path) ?? "", /worktree-sweep: /);

  const result = runSweep(fixture);
  assert.equal(result.status, 0, result.stderr);
  for (const line of said) assert.ok(result.stdout.includes(line), result.stdout);
  assert.doesNotMatch(result.stdout, /failed/);
  for (const path of [merged, onBranch]) assert.ok(!entries().includes(path), path);
  assert.ok(entries().includes(locked), "somebody else's lock is not the sweep's to take off");
  assert.ok(entries().includes(repairable), "`git worktree repair` needs the entry");

  // Neither git's own prune nor the next sweep drops it.
  git(fixture.repo, "worktree", "prune");
  git(fixture.repo, "gc", "--quiet", "--prune=now");
  for (const line of said) assert.ok(runSweep(fixture).stdout.includes(line));
  for (const sha of [commit, other])
    assert.equal(git(fixture.repo, "cat-file", "-t", sha), "commit");

  runSweep(fixture, ["--max-age-min", "0"], { WTSWEEP_TEST_MERGED_HEADS: commit });
  assert.ok(!entries().includes(alone));

  // Where the directory is still there, only the lock goes: after a repair, or
  // once a branch holds the commit.
  git(fixture.repo, "worktree", "repair");
  runSweep(fixture);
  assert.equal(lockOf(noGitFile), undefined);
  rmSync(join(noGitFile, ".git"));
  runSweep(fixture);
  assert.match(lockOf(noGitFile), /worktree-sweep: /);
  git(fixture.repo, "branch", "saved", other);
  runSweep(fixture);
  assert.ok(entries().includes(noGitFile));
  assert.equal(lockOf(noGitFile), undefined);
});
