// Acceptance tests for worktree-clean.mjs (docs/decisions/0074), each against a
// throwaway repo + local bare origin. `gh` is stubbed via PATH behind the
// envelope head, and it is argument-sensitive on purpose: it answers only the
// sha-keyed read `gh api …/commits/<sha>/pulls`. For the queried sha it lists
// one merged PR whose head.sha is $WTCLEAN_TEST_MERGED_HEAD (the queried sha
// defaults to that head; $WTCLEAN_TEST_PULLS_SHA overrides it for the mid-PR
// case, where the returned head differs from the tip); for any other sha it
// answers 422, GitHub's answer for a commit it does not know — a fixture's tip
// is never pushed. $WTCLEAN_TEST_ANSWER swaps in another answer for every sha.
// Any other invocation — the retired branch-name lookup included — fails
// without a word, which reads as a silence, so a green deletion here testifies
// the script asked by sha. The ADR's own wording is reviewed as a document,
// not pinned here (ADR-0220).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GH_ENVELOPE_HEAD } from "./gh-envelope-fixture.mjs";
import { git, worktreeFixture } from "./worktree-fixture.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "worktree-clean.mjs");

function makeFixture(t) {
  const { root, repo } = worktreeFixture(t, "wtclean-");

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
tip="\${2#*/commits/}"; tip="\${tip%/pulls}"
case "\${WTCLEAN_TEST_ANSWER:-}" in
  quota)
    echo "gh: API rate limit exceeded for user ID 4242. (HTTP 403)" >&2
    echo "header: x-ratelimit-remaining: 0" >&2
    echo "header: x-ratelimit-reset: $WTCLEAN_TEST_RESET" >&2
    exit 1 ;;
  502|304|403|404) echo "gh: HTTP $WTCLEAN_TEST_ANSWER" >&2; exit 1 ;;
  silent) exit 1 ;;
  html) echo "<html>proxy</html>"; exit 0 ;;
  object) echo '{"merged_at":"1970-01-01T00:00:00Z","head":{"sha":"'"$tip"'"}}'; exit 0 ;;
  headless) echo '[{"merged_at":"1970-01-01T00:00:00Z"}]'; exit 0 ;;
  empty) echo '[]'; exit 0 ;;
  open) echo '[{"merged_at":null,"head":{"sha":"'"$tip"'"}}]'; exit 0 ;;
esac
KEY="\${WTCLEAN_TEST_PULLS_SHA:-\${WTCLEAN_TEST_MERGED_HEAD:-}}"
if [ -n "$KEY" ] && [ "$tip" = "$KEY" ]; then
  echo '[{"merged_at":"1970-01-01T00:00:00Z","head":{"sha":"'"$WTCLEAN_TEST_MERGED_HEAD"'"}}]'
  exit 0
fi
echo "gh: No commit found for SHA: $tip (HTTP 422)" >&2
exit 1
`,
  );
  chmodSync(gh, 0o755);

  return { root, repo, bin };
}

function addWorktree(fixture, name, branch = name) {
  const path = join(fixture.root, `matchwire-${name}`);
  git(fixture.repo, "worktree", "add", path, "-b", branch);
  return path;
}

function commitIn(worktree, filename) {
  writeFileSync(join(worktree, filename), `${filename}\n`);
  git(worktree, "add", ".");
  git(worktree, "commit", "-m", `chore: add ${filename}`);
}

function runClean(fixture, args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: fixture.repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${fixture.bin}:${process.env.PATH}`, ...env },
  });
}

test("unmerged empty reservation is not merge safe despite matching main's tree", (t) => {
  const f = makeFixture(t),
    branch = "feature/gh-11-1";
  const path = addWorktree(f, "reserved", branch);
  git(path, "commit", "--allow-empty", "-m", "chore: reserve github:11:101:1 draft [owner]");
  assert.equal(
    git(path, "rev-parse", "HEAD^{tree}"),
    git(f.repo, "rev-parse", "origin/main^{tree}"),
  );
  assert.equal(runClean(f, ["reserved", branch]).status, 1);
  assert.ok(existsSync(path));
});

test("refuses a worktree with uncommitted changes", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "unit-a");
  writeFileSync(join(worktree, "wip.txt"), "wip\n");

  const result = runClean(fixture, ["unit-a"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /uncommitted changes/);
  assert.ok(existsSync(worktree));
});

function assertMidPrTipRefused(fixture, tip, worktree) {
  const midPr = runClean(fixture, ["unit-b"], {
    WTCLEAN_TEST_PULLS_SHA: tip,
    WTCLEAN_TEST_MERGED_HEAD: "0123456789abcdef0123456789abcdef01234567",
  });
  assert.equal(midPr.status, 1);
  assert.match(midPr.stderr, /not deleting/);
  assert.ok(existsSync(worktree));
}

test("refuses a branch tip that is neither merged nor an ancestor of origin/main", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "unit-b");
  commitIn(worktree, "feature.txt");
  const tip = git(worktree, "rev-parse", "HEAD");

  const result = runClean(fixture, ["unit-b"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not deleting/);
  assert.ok(existsSync(worktree));
  assert.equal(git(fixture.repo, "branch", "--list", "unit-b") !== "", true);

  // Mid-PR tip: the API answers the tip's own URL with a merged PR whose
  // head.sha is a DIFFERENT commit — the tip sits inside that PR without being
  // its recorded head, and strict equality keeps refusing it.
  assertMidPrTipRefused(fixture, tip, worktree);
});

// A squash-shaped unit: its own commit, so the tip is no ancestor of
// origin/main and only GitHub's answer can make it removable.
function addShippedUnit(t) {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "unit-q", "feature/unit-q");
  commitIn(worktree, "shipped.txt");
  return { fixture, worktree, tip: git(worktree, "rev-parse", "HEAD") };
}
function assertKept({ fixture, worktree, tip }) {
  assert.ok(existsSync(worktree), "the worktree was removed");
  assert.equal(git(fixture.repo, "rev-parse", "refs/heads/feature/unit-q"), tip);
}
const pullsRead = (tip) => `repos/{owner}/{repo}/commits/${tip}/pulls`;

test("quota: exit 3 with the retry time, nothing deleted, and no claim about a merged PR", (t) => {
  const unit = addShippedUnit(t);
  const reset = Math.floor(Date.now() / 1000) + 3600;
  // The answer that would delete is one env var away: the quota answer wins.
  const result = runClean(unit.fixture, ["unit-q", "feature/unit-q"], {
    WTCLEAN_TEST_ANSWER: "quota",
    WTCLEAN_TEST_RESET: String(reset),
    WTCLEAN_TEST_MERGED_HEAD: unit.tip,
  });
  assert.equal(result.status, 3, result.stderr);
  assert.equal(
    result.stderr,
    `worktree-clean: could not ask GitHub whether feature/unit-q tip ${unit.tip.slice(0, 7)} is the head of a merged PR — GitHub quota exhausted; retry no earlier than ${new Date(reset * 1000).toISOString()}; nothing deleted, run this again later\n`,
  );
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /nor the head of a merged PR|user ID|removed|deleted branch/,
  );
  assertKept(unit);
});

test("every answer that is not GitHub's list is `could not ask`: exit 3, nothing deleted", (t) => {
  // No row deletes anything, and each row's `assertKept` says so, so one unit serves them all.
  const unit = addShippedUnit(t);
  for (const [answer, said] of [
    ["502", (read) => `GitHub answered 502 for ${read}`],
    ["304", (read) => `GitHub answered 304 for ${read}`],
    ["403", (read) => `GitHub answered 403 for ${read}`],
    ["404", (read) => `GitHub answered 404 for ${read}`],
    ["silent", (read) => `GitHub gave no response for ${read} (gh printed nothing)`],
    ["html", (read) => `GitHub response unreadable for ${read} (body is not JSON)`],
    ["object", (read) => `GitHub response unreadable for ${read} (body is not a list)`],
    [
      "headless",
      (read) => `GitHub response unreadable for ${read} (a listed pull request has no head)`,
    ],
  ]) {
    const result = runClean(unit.fixture, ["unit-q", "feature/unit-q"], {
      WTCLEAN_TEST_ANSWER: answer,
      WTCLEAN_TEST_MERGED_HEAD: unit.tip,
    });
    assert.equal(result.status, 3, `${answer}: ${result.stderr}`);
    assert.equal(
      result.stderr,
      `worktree-clean: could not ask GitHub whether feature/unit-q tip ${unit.tip.slice(0, 7)} is the head of a merged PR — ${said(pullsRead(unit.tip))}; nothing deleted, run this again later\n`,
      answer,
    );
    assert.equal(result.stdout, "", answer);
    assertKept(unit);
  }
});

test("an answer that lists no merged head is a refusal: the old sentence, exit 1", (t) => {
  // `empty` — a pushed commit in no PR; `open` — the tip IS a PR's head, but
  // that PR is not merged; neither is the deleting answer.
  const unit = addShippedUnit(t);
  for (const answer of ["empty", "open"]) {
    const result = runClean(unit.fixture, ["unit-q", "feature/unit-q"], {
      WTCLEAN_TEST_ANSWER: answer,
    });
    assert.equal(result.status, 1, `${answer}: ${result.stderr}`);
    assert.match(
      result.stderr,
      /neither an ancestor of origin\/main nor the head of a merged PR — not deleting/,
      answer,
    );
    assertKept(unit);
  }
});

test("removes worktree and branch when the tip is an ancestor of origin/main", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "unit-c");

  const result = runClean(fixture, ["unit-c"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /removed worktree/);
  assert.match(result.stdout, /deleted branch/);
  assert.ok(!existsSync(worktree));
  assert.equal(git(fixture.repo, "branch", "--list", "unit-c"), "");
});

test("re-running after cleanup is a no-op", (t) => {
  const fixture = makeFixture(t);
  addWorktree(fixture, "unit-d");
  assert.equal(runClean(fixture, ["unit-d"]).status, 0);

  const rerun = runClean(fixture, ["unit-d"]);
  assert.equal(rerun.status, 0);
  assert.match(rerun.stdout, /nothing to clean/);
});

test("refuses the currently checked-out branch", (t) => {
  const result = runClean(makeFixture(t), ["repo", "main"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /currently checked-out branch/);
});

test("removes a squash-merged branch whose tip is the head of a merged PR", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "unit-e", "feature/unit-e");
  commitIn(worktree, "shipped.txt");
  const tip = git(worktree, "rev-parse", "HEAD");

  const refused = runClean(fixture, ["unit-e", "feature/unit-e"]);
  assert.equal(refused.status, 1);

  const result = runClean(fixture, ["unit-e", "feature/unit-e"], {
    WTCLEAN_TEST_MERGED_HEAD: tip,
  });
  assert.equal(result.status, 0);
  assert.ok(!existsSync(worktree));
  assert.equal(git(fixture.repo, "branch", "--list", "feature/unit-e"), "");
});

test("the worktree is found by this checkout's `worktree.prefix`; without the config the public prefix finds nothing there", (t) => {
  const fixture = makeFixture(t);
  // A worktree at the EE prefix, on a branch the call will not name — so only
  // the path match can find it.
  const path = join(fixture.root, "matchwire-ee-x");
  git(fixture.repo, "worktree", "add", path, "-b", "x");

  const unconfigured = runClean(fixture, ["x", "no-such-branch"]);
  assert.equal(unconfigured.status, 0, unconfigured.stderr);
  assert.match(unconfigured.stdout, /nothing to clean for x \(no-such-branch\)/);
  assert.ok(existsSync(path), "the public prefix must not find ../matchwire-ee-x");

  writeFileSync(
    join(fixture.repo, "harness.config.mjs"),
    'export default { worktree: { prefix: "matchwire-ee-" } };\n',
  );
  const configured = runClean(fixture, ["x", "no-such-branch"]);
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.stdout, /removed worktree .*\/matchwire-ee-x/);
  assert.ok(!existsSync(path));

  // A malformed config stops before git: exit 1 naming the file and the key,
  // with a recording git stub first on PATH never reached.
  writeFileSync(join(fixture.repo, "harness.config.mjs"), "export default { worktree: 1 };\n");
  const guard = join(fixture.root, "guard-bin");
  mkdirSync(guard);
  const gitLog = join(fixture.root, "git.log");
  writeFileSync(join(guard, "git"), `#!/bin/sh\necho "$@" >> '${gitLog}'\nexit 1\n`);
  chmodSync(join(guard, "git"), 0o755);
  const refused = runClean(fixture, ["x", "no-such-branch"], {
    PATH: `${guard}:${fixture.bin}:${process.env.PATH}`,
  });
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(
    refused.stderr,
    /^worktree-clean: harness\.config\.mjs: worktree must be an object$/m,
  );
  assert.ok(!existsSync(gitLog), "git ran");
});

const entryOf = (fixture, path) =>
  git(fixture.repo, "worktree", "list", "--porcelain").includes(`${path}\n`);

test("a worktree found by its path stays while the commit it has checked out is not merge-safe", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "foo", "feature/foo");
  commitIn(worktree, "work.txt");
  const commit = git(worktree, "rev-parse", "HEAD");
  const refused = (env, status, said) => {
    const result = runClean(fixture, ["foo"], env);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stderr, said);
    assert.ok(result.stderr.includes(`${worktree} has checked out on `), result.stderr);
    assert.ok(result.stderr.includes(commit.slice(0, 7)), result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(existsSync(worktree));
  };

  // No branch `foo` at all, and then a merged one beside the worktree.
  refused({}, 1, /on feature\/foo, is neither an ancestor/);
  git(fixture.repo, "branch", "foo", "origin/main");
  refused({}, 1, /on feature\/foo, is neither an ancestor/);
  assert.notEqual(git(fixture.repo, "branch", "--list", "foo"), "");
  refused({ WTCLEAN_TEST_ANSWER: "502" }, 3, /could not ask GitHub whether .* on feature\/foo, is/);

  // Merge-safe: the worktree and the named branch go, the other branch stays.
  const result = runClean(fixture, ["foo"], { WTCLEAN_TEST_MERGED_HEAD: commit });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(worktree));
  assert.equal(git(fixture.repo, "branch", "--list", "foo"), "");
  assert.equal(git(fixture.repo, "rev-parse", "refs/heads/feature/foo"), commit);
});

test("a detached HEAD is judged by its commit, which no branch may hold", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "foo");
  git(worktree, "switch", "--detach");
  commitIn(worktree, "work.txt");
  const commit = git(worktree, "rev-parse", "HEAD");

  const refused = runClean(fixture, ["foo"]);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /on a detached HEAD, is neither an ancestor/);
  assert.ok(existsSync(worktree));
  assert.notEqual(git(fixture.repo, "branch", "--list", "foo"), "");

  const result = runClean(fixture, ["foo"], { WTCLEAN_TEST_MERGED_HEAD: commit });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(worktree));
});

test("the worktree that has the named branch wins over one that only matches by path", (t) => {
  const fixture = makeFixture(t);
  const byPath = addWorktree(fixture, "foo", "other");
  const byBranch = join(fixture.root, "zz-elsewhere");
  git(fixture.repo, "worktree", "add", byBranch, "-b", "foo");
  const list = git(fixture.repo, "worktree", "list", "--porcelain");
  assert.ok(list.indexOf(byPath) < list.indexOf(byBranch), "git must list the path match first");

  const result = runClean(fixture, ["foo"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(byPath));
  assert.ok(!existsSync(byBranch));
  assert.notEqual(git(fixture.repo, "branch", "--list", "other"), "");
});

test("a worktree whose directory is gone is judged by its commit", (t) => {
  const fixture = makeFixture(t);
  const merged = addWorktree(fixture, "merged");
  const unmerged = addWorktree(fixture, "unmerged");
  commitIn(unmerged, "work.txt");
  for (const path of [merged, unmerged]) rmSync(path, { recursive: true });

  const result = runClean(fixture, ["merged"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!entryOf(fixture, merged));
  assert.equal(git(fixture.repo, "branch", "--list", "merged"), "");

  const refused = runClean(fixture, ["unmerged"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /unmerged tip [0-9a-f]{7} is neither an ancestor/);
  assert.ok(entryOf(fixture, unmerged));
});

test("a worktree that contains another one stays, and the refusal names the inner one", (t) => {
  const fixture = makeFixture(t);
  const outer = addWorktree(fixture, "foo");
  writeFileSync(join(fixture.repo, ".git", "info", "exclude"), "**/.claude/worktrees/\n");
  const inner = join(outer, ".claude", "worktrees", "agent");
  git(outer, "worktree", "add", inner, "-b", "agent");
  writeFileSync(join(inner, "wip.txt"), "wip\n");
  assert.equal(git(outer, "status", "--porcelain"), "", "the outer status must not show it");

  const assertRefused = () => {
    const refused = runClean(fixture, ["foo"]);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /contains another worktree \(.*\/\.claude\/worktrees\/agent\)/);
    assert.ok(existsSync(join(inner, "wip.txt")));
    assert.notEqual(git(fixture.repo, "branch", "--list", "foo"), "");
  };
  assertRefused();
  // Git can hold another spelling of either path.
  const link = join(fixture.root, "link");
  symlinkSync(outer, link);
  for (const [entry, path] of [
    ["agent", join(link, ".claude", "worktrees", "agent")],
    ["matchwire-foo", link],
  ]) {
    const record = join(fixture.repo, ".git", "worktrees", entry, "gitdir");
    const before = readFileSync(record);
    writeFileSync(record, `${join(path, ".git")}\n`);
    assert.ok(entryOf(fixture, path));
    assertRefused();
    writeFileSync(record, before);
  }

  // An entry whose directory is gone has nothing left to lose there, and a
  // worktree whose name only starts the same does not lie inside.
  addWorktree(fixture, "foo-bar");
  rmSync(inner, { recursive: true });
  assert.equal(runClean(fixture, ["foo"]).status, 0);
  assert.ok(!existsSync(outer));
});

test("a worktree without its `.git` file is refused in one line, also inside another checkout", (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.repo, ".git", "info", "exclude"), "**/.claude/worktrees/\n");
  const beside = addWorktree(fixture, "beside");
  const inside = join(fixture.repo, ".claude", "worktrees", "matchwire-inside");
  git(fixture.repo, "worktree", "add", inside, "-b", "inside");
  for (const [name, path] of Object.entries({ beside, inside })) {
    rmSync(join(path, ".git"));
    const refused = runClean(fixture, [name]);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /^worktree-clean: git cannot read the status of .+\n$/);
    assert.ok(existsSync(path));
  }

  // When the file is there and git fails, git's own message comes first.
  writeFileSync(join(beside, ".git"), `gitdir: ${join(fixture.root, "nowhere")}\n`);
  const failed = runClean(fixture, ["beside"]);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /^fatal: .+\nworktree-clean: git cannot read the status of .+\n$/);
});

test("the sweep's own lock does not stop a clean once the commit is merge-safe", (t) => {
  const fixture = makeFixture(t);
  const worktree = addWorktree(fixture, "foo");
  git(worktree, "switch", "--detach");
  commitIn(worktree, "work.txt");
  const commit = git(worktree, "rev-parse", "HEAD");
  rmSync(worktree, { recursive: true });
  const sweep = spawnSync(process.execPath, [join(dirname(SCRIPT), "worktree-sweep.mjs")], {
    cwd: fixture.repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${fixture.bin}:${process.env.PATH}` },
  });
  assert.equal(sweep.status, 0, sweep.stderr);
  assert.match(git(fixture.repo, "worktree", "list", "--porcelain"), /^locked worktree-sweep: /m);

  const refused = runClean(fixture, ["foo"]);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /on a detached HEAD, is neither an ancestor/);
  assert.ok(entryOf(fixture, worktree));

  const result = runClean(fixture, ["foo"], { WTCLEAN_TEST_MERGED_HEAD: commit });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!entryOf(fixture, worktree));
});

test("a worktree that somebody locked is refused in one line, also when its directory is gone", (t) => {
  const fixture = makeFixture(t);
  for (const [name, reason] of [
    ["plain", null],
    ["explained", "on a disk"],
  ]) {
    const worktree = addWorktree(fixture, name);
    const why = reason === null ? [] : ["--reason", reason];
    git(fixture.repo, "worktree", "lock", ...why, worktree);
    const line = `is locked${reason === null ? "" : ` \\(${reason}\\)`} — not deleting`;
    const assertRefused = () => {
      const refused = runClean(fixture, [name]);
      assert.equal(refused.status, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, new RegExp(`^worktree-clean: .+/matchwire-${name} ${line}\\n$`));
      assert.ok(entryOf(fixture, worktree));
      assert.notEqual(git(fixture.repo, "branch", "--list", name), "");
    };
    assertRefused();
    assert.ok(existsSync(worktree));
    rmSync(worktree, { recursive: true });
    assertRefused();
  }
});
