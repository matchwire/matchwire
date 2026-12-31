// sync-main-checkout.mjs: the fast-forward that keeps the loop's instrument
// checkout current (docs/decisions/0179). Every case runs against a throwaway bare
// remote + throwaway checkouts — never this machine's real main worktree, which
// is the very thing the script mutates in production.
//
// A refusal case whose name says `changing nothing` asserts the same thing
// twice: a non-zero exit AND a byte-identical checkout afterwards. The exit
// code alone would pass for a script that reset the tree and then complained.
//
// One bare remote and one publisher serve the whole file; each test
// clones its own checkout from wherever the remote stands, so `+3 commits`,
// `already up to date` and `origin/main == HEAD` hold from the clone onward
// however far earlier tests advanced it. Tests that rewrite `main`, push a
// lockfile or need a checkout with no `packages/` at all take a private
// remote (`setupPrivate`), and the `changing nothing` cases also assert that
// their fixture's remote and publisher are exactly as they were before the run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { depsCurrent, writeDepsMarker } from "./deps-marker.mjs";
import { repoRoot } from "./repo-root.mjs";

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

const SCRIPT = new URL("./sync-main-checkout.mjs", import.meta.url).pathname;
// The public side's recipe, under repoRoot() — never `..` of this file.
const JUSTFILE = join(repoRoot(), "justfile");

// Hermetic git: the machine's global/system config (hooksPath, signing key,
// init.defaultBranch) must not reach these fixtures — a post-merge hook firing
// here would make the tests depend on this checkout's tooling.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "sync-main-test",
  GIT_AUTHOR_EMAIL: "sync-main@example.test",
  GIT_COMMITTER_NAME: "sync-main-test",
  GIT_COMMITTER_EMAIL: "sync-main@example.test",
};

function git(dir, args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: GIT_ENV });
  assert.equal(result.status, 0, `git ${args.join(" ")} in ${dir}: ${result.stderr}`);
  return result.stdout.trim();
}

function runScript(cwd, env = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd,
    encoding: "utf8",
    env: { ...GIT_ENV, ...env },
  });
}

// HEAD, working-tree status, the full HEAD reflog, and the stash list. The last
// two are what turn "unchanged" into a real claim: a reset-then-restore or a
// `git stash` would leave HEAD and status looking identical.
const snapshot = (dir) => ({
  head: git(dir, ["rev-parse", "HEAD"]),
  status: git(dir, ["status", "--porcelain"]),
  reflog: git(dir, ["reflog", "--format=%H %gs"]),
  stash: git(dir, ["stash", "list"]),
});

let seq = 0;

// The shared remote and its publisher, built once in `before`. Only the
// publisher ever pushes to it, so its `main` moves only through
// `advanceRemote*` below — which is what `sharedIntact` gets to assert.
let shared = null;

before(() => {
  const root = makeTempDir("sync-main-checkout-shared-");
  const remote = join(root, "remote.git");
  const publisher = join(root, "publisher");
  git(root, ["init", "--bare", "--initial-branch=main", remote]);
  git(root, ["init", "--initial-branch=main", publisher]);
  writeFileSync(join(publisher, "seed.txt"), "seed\n");
  git(publisher, ["add", "-A"]);
  git(publisher, ["commit", "-m", "seed"]);
  git(publisher, ["remote", "add", "origin", remote]);
  git(publisher, ["push", "-u", "origin", "main"]);
  shared = { root, remote, publisher };
});

after(() => {
  if (shared) rmSync(shared.root, { recursive: true, force: true });
});

// A checkout at the shared remote's CURRENT tip: one clone, tracking set up by
// git itself.
function setup() {
  const root = makeTempDir("sync-main-checkout-");
  const main = join(root, "main");
  git(root, ["clone", shared.remote, main]);
  return { root, remote: shared.remote, main, publisher: shared.publisher };
}

// A remote of this test's own, for cases the shared one cannot host: a
// force-push that rewrites `main`, a lockfile, a checkout that predates any
// `packages/` on the remote.
function setupPrivate() {
  const root = makeTempDir("sync-main-checkout-private-");
  const remote = join(root, "remote.git");
  const main = join(root, "main");
  const publisher = join(root, "publisher");
  git(root, ["init", "--bare", "--initial-branch=main", remote]);
  git(root, ["init", "--initial-branch=main", main]);
  writeFileSync(join(main, "seed.txt"), "seed\n");
  git(main, ["add", "-A"]);
  git(main, ["commit", "-m", "seed"]);
  git(main, ["remote", "add", "origin", remote]);
  git(main, ["push", "-u", "origin", "main"]);
  git(root, ["clone", remote, publisher]);
  return { root, remote, main, publisher };
}

// What a refusal must leave alone BESIDES the checkout: the fixture's remote
// and publisher. `snapshot` knows one checkout; this reads the other two
// halves, and works the same for a private remote as for the shared one.
const sharedState = (fx) => ({
  publisherStatus: git(fx.publisher, ["status", "--porcelain"]),
  remoteMain: git(fx.remote, ["rev-parse", "main"]),
});

function sharedIntact(fx, before) {
  assert.deepEqual(
    sharedState(fx),
    before,
    "the refusal reached past the checkout into the remote or the publisher",
  );
}

// Advances the REMOTE only — exactly the production shape, where merges happen
// on GitHub and no local process ever moves the main checkout.
function advanceRemote(fx, n = 1) {
  for (let i = 0; i < n; i++) {
    seq += 1;
    writeFileSync(join(fx.publisher, `remote-${seq}.txt`), `${seq}\n`);
    git(fx.publisher, ["add", "-A"]);
    git(fx.publisher, ["commit", "-m", `remote commit ${seq}`]);
  }
  git(fx.publisher, ["push", "origin", "main"]);
}

function assertFastForwardPrinted(result, before, after) {
  assert.match(result.stdout, new RegExp(before.slice(0, 9)));
  assert.match(result.stdout, new RegExp(after.slice(0, 9)));
  assert.match(result.stdout, /\+3 commits/);
}

test("fast-forwards the MAIN worktree when run from a linked worktree", () => {
  const fx = setup();
  const linked = join(fx.root, "linked");
  git(fx.main, ["worktree", "add", "-b", "side", linked]);
  const before = git(fx.main, ["rev-parse", "HEAD"]);
  advanceRemote(fx, 3);

  const result = runScript(linked);

  assert.equal(result.status, 0, result.stderr);
  const after = git(fx.main, ["rev-parse", "HEAD"]);
  assert.notEqual(after, before);
  assert.equal(after, git(fx.publisher, ["rev-parse", "HEAD"]));
  // The cwd checkout is NOT the one that moved — the script resolved the main
  // worktree rather than syncing wherever it happened to be launched.
  assert.equal(git(linked, ["rev-parse", "HEAD"]), before);
  assertFastForwardPrinted(result, before, after);
  // The success path's own safety claim: the ONE mutating command is the
  // fast-forward. `git reset --hard origin/main` would leave HEAD, the status,
  // and every untracked file identical here — the reflog verb is the only
  // thing that tells the two apart, so assert on it.
  assert.match(git(fx.main, ["reflog", "-1", "--format=%gs"]), /^merge origin\/main: Fast-forward/);
});

test("outside a repo it explains itself instead of throwing a stack trace", () => {
  const outside = makeTempDir("sync-main-norepo-");

  const result = runScript(outside);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /could not resolve the main worktree/);
  assert.match(result.stderr, /MW_SYNC_MAIN_DIR/);
  assert.doesNotMatch(result.stderr, /at\s+\w+\s+\(node:/); // no raw stack
});

function assertSynced(result, fx) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(fx.main, ["rev-parse", "HEAD"]), git(fx.publisher, ["rev-parse", "HEAD"]));
}

test("MW_SYNC_MAIN_DIR overrides main-worktree resolution", () => {
  const fx = setup();
  advanceRemote(fx, 1);
  const outside = makeTempDir("sync-main-cwd-");

  const result = runScript(outside, { MW_SYNC_MAIN_DIR: fx.main });

  assertSynced(result, fx);
});

test("already current: prints so, changes nothing, exits 0", () => {
  const fx = setup();
  const before = snapshot(fx.main);

  const result = runScript(fx.main);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already up to date/);
  assert.deepEqual(snapshot(fx.main), before);
});

test("refuses when the main worktree is not on main, changing nothing", () => {
  for (const detached of [false, true]) {
    const fx = setup();
    advanceRemote(fx, 1);
    if (detached) git(fx.main, ["checkout", "--detach"]);
    else git(fx.main, ["checkout", "-b", "feature/wip"]);
    const before = snapshot(fx.main);
    const sharedBefore = sharedState(fx);

    const result = runScript(fx.main);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refused/);
    assert.match(result.stderr, detached ? /detached HEAD/ : /feature\/wip/);
    assert.match(result.stderr, /just main-sync/); // the recovery, not just the complaint
    assert.deepEqual(snapshot(fx.main), before, `detached=${detached}: refusal moved the checkout`);
    sharedIntact(fx, sharedBefore);
  }
});

test("refuses on modified tracked files, changing nothing", () => {
  const fx = setup();
  advanceRemote(fx, 1);
  writeFileSync(join(fx.main, "seed.txt"), "maintainer work in progress\n");
  const before = snapshot(fx.main);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.main);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /modified tracked files/);
  assert.match(result.stderr, /seed\.txt/);
  assert.deepEqual(snapshot(fx.main), before);
  sharedIntact(fx, sharedBefore);
});

test("untracked files never block the sync and survive it", () => {
  const fx = setup();
  advanceRemote(fx, 2);
  const untracked = ["PROGRESS.md", "PROGRESS-archive.md", ".env"];
  for (const name of untracked) writeFileSync(join(fx.main, name), `${name} contents\n`);

  const result = runScript(fx.main);

  assertSynced(result, fx);
  for (const name of untracked) {
    assert.equal(readFileSync(join(fx.main, name), "utf8"), `${name} contents\n`);
  }
});

function assertRealForkPoint(fx, result) {
  git(fx.main, ["merge-base", "HEAD", "origin/main"]);
  assert.equal(git(fx.main, ["rev-parse", "--is-shallow-repository"]), "false");
  assert.doesNotMatch(result.stderr, /shallow|unrelated/);
}

test("refuses a diverged main instead of forcing it, changing nothing", () => {
  const fx = setup();
  advanceRemote(fx, 1);
  writeFileSync(join(fx.main, "local.txt"), "local only\n");
  git(fx.main, ["add", "-A"]);
  git(fx.main, ["commit", "-m", "local only"]);
  const before = snapshot(fx.main);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.main);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /diverged/);
  assert.match(result.stderr, /never forces/);
  assert.deepEqual(snapshot(fx.main), before);
  sharedIntact(fx, sharedBefore);
  // What makes this a DIFFERENT branch of the classifier than the two below
  // (ADR-0179): here a real fork point exists and the checkout is whole, so the
  // commit count printed alongside "diverged" is a number that means something.
  assertRealForkPoint(fx, result);
  // The fold has to be executable, not "resolve that yourself".
  assert.match(result.stderr, /git -C .* branch main-local HEAD/);
});

// A checkout that fell behind AND is a shallow clone (ADR-0179), where the graft boundary leaves no common
// ancestor and every commit count around it degenerates to a branch's full
// length. `--depth` is honoured ONLY over a `file://` URL: given a bare path
// git hardlinks the objects and silently ignores the flag, which would make a
// "shallow" fixture that is not shallow and a test that proves nothing. Hence
// the URL, and hence the assertion right after each step.
function setupShallow() {
  const fx = setup();
  advanceRemote(fx, 6); // remote: 7 commits
  const shelf = join(fx.root, "shallow-shelf");
  git(fx.root, ["clone", "--depth", "4", `file://${fx.remote}`, shelf]);
  assert.equal(
    git(shelf, ["rev-parse", "--is-shallow-repository"]),
    "true",
    "the clone must actually be shallow, or this fixture proves nothing",
  );
  advanceRemote(fx, 5); // remote: 12 commits
  git(shelf, ["fetch", "--depth", "2", "origin"]);
  assert.equal(
    git(shelf, ["rev-parse", "--is-shallow-repository"]),
    "true",
    "and it must still be shallow after the catch-up fetch",
  );
  // The lie this unit exists to stop believing: both counts equal a branch's
  // whole length, while the truth is a plain 5-commit fast-forward.
  const bogusAhead = git(shelf, ["rev-list", "--count", "origin/main..HEAD"]);
  const bogusBehind = git(shelf, ["rev-list", "--count", "HEAD..origin/main"]);
  assert.equal(bogusAhead, git(shelf, ["rev-list", "--count", "HEAD"]));
  assert.equal(bogusBehind, git(shelf, ["rev-list", "--count", "origin/main"]));
  return { ...fx, shelf, bogusAhead, bogusBehind, trueBehind: 5 };
}

// The two refusal cases below never write to the checkout — the first one
// asserts exactly that — so they read one shallow fixture between them.
let sharedShallow = null;
const shallowShelf = () => (sharedShallow ??= setupShallow());

test("a shallow checkout refuses as `shallow` with an unshallow fold, never as divergence", () => {
  const fx = shallowShelf();
  const before = snapshot(fx.shelf);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.shelf);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHALLOW clone/);
  assert.match(result.stderr, /no common ancestor/);
  assert.match(result.stderr, /fetch --unshallow origin/);
  // The whole point: nothing local was written, so calling this divergence
  // sends the maintainer after commits that do not exist.
  assert.doesNotMatch(result.stderr, /diverged/);
  assert.match(result.stderr, /never forces/);
  assert.deepEqual(snapshot(fx.shelf), before);
  sharedIntact(fx, sharedBefore);
});

test("a refusal with no merge-base prints no commit count at all", () => {
  const fx = shallowShelf();
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.shelf);
  const output = `${result.stdout}\n${result.stderr}`;

  // Asserted against the fixture's OWN bogus numbers, so this fails the moment
  // either count leaks back into the message.
  assert.doesNotMatch(output, new RegExp(`${fx.bogusAhead} commit`));
  assert.doesNotMatch(output, new RegExp(`\\+?${fx.bogusBehind} commits`));
  assert.doesNotMatch(output, /\d+ commits?\b/, "no count is meaningful without a merge-base");
  sharedIntact(fx, sharedBefore);
});

test("unshallowing the same checkout turns the next run into a real fast-forward", () => {
  const fx = setupShallow();
  const refused = runScript(fx.shelf);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /SHALLOW clone/); // refused for THIS reason, not some other

  git(fx.shelf, ["fetch", "--unshallow", "origin"]);
  assert.equal(git(fx.shelf, ["rev-parse", "--is-shallow-repository"]), "false");
  const result = runScript(fx.shelf);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(fx.shelf, ["rev-parse", "HEAD"]), git(fx.publisher, ["rev-parse", "HEAD"]));
  assert.match(result.stdout, new RegExp(`\\+${fx.trueBehind} commits`));
  // Fast-forward, not a reset dressed up as one — the reflog verb is the only
  // thing that tells those apart.
  assert.match(
    git(fx.shelf, ["reflog", "-1", "--format=%gs"]),
    /^merge origin\/main: Fast-forward/,
  );
});

test("two unrelated histories on one remote refuse as `unrelated`, never as divergence", () => {
  const fx = setupPrivate();
  const stranger = join(fx.root, "stranger");
  git(fx.root, ["init", "--initial-branch=main", stranger]);
  writeFileSync(join(stranger, "stranger.txt"), "a different repository\n");
  git(stranger, ["add", "-A"]);
  git(stranger, ["commit", "-m", "unrelated root"]);
  git(stranger, ["remote", "add", "origin", fx.remote]);
  git(stranger, ["push", "--force", "origin", "main"]);
  assert.equal(git(fx.main, ["rev-parse", "--is-shallow-repository"]), "false");
  const before = snapshot(fx.main);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.main);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unrelated histories/);
  assert.doesNotMatch(result.stderr, /diverged/);
  assert.match(result.stderr, /remote -v/);
  assert.deepEqual(snapshot(fx.main), before);
  sharedIntact(fx, sharedBefore);
});

// Advances the REMOTE with a change to one of the loop's own instruments —
// the harm a stale checkout actually causes (ADR-0179).
function advanceRemoteInstrument(fx, name, contents) {
  seq += 1;
  const path = join(fx.publisher, name);
  mkdirSync(dirname(path), { recursive: true });
  // The sequence number goes in the CONTENT: two tests pushing the same
  // path with the same text to the shared remote would otherwise make the
  // second commit empty. Every assertion reads paths and counts, never bytes;
  // a line comment keeps a pushed `.mjs` runnable.
  writeFileSync(path, `${contents}// remote ${seq}\n`);
  git(fx.publisher, ["add", "-A"]);
  git(fx.publisher, ["commit", "-m", `remote ${name}`]);
  git(fx.publisher, ["push", "origin", "main"]);
}

test("a refusal reports which of the loop's own instruments have drifted", () => {
  const fx = setup();
  const manuals = [
    "LOOP.md",
    ".agents/skills/loop-issues/references/LOOP.md",
    ".claude/skills/loop-issues/references/LOOP.md",
    "harness/.apm/skills/loop-issues/references/LOOP.md",
  ];
  for (const manual of manuals) advanceRemoteInstrument(fx, manual, "newer manual\n");
  advanceRemoteInstrument(fx, "packages/harness/src/watch-pr.mjs", "// newer watcher\n");
  git(fx.main, ["checkout", "-b", "feature/wip"]); // any refusal cause will do
  const before = snapshot(fx.main);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.main);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the checkout is stale — 5 of the loop's own instruments differ/);
  for (const manual of manuals)
    assert.ok(result.stderr.split("\n").includes(`main-sync:   ${manual}`));
  assert.match(result.stderr, /packages\/harness\/src\/watch-pr\.mjs/);
  assert.match(result.stderr, /git show origin\/main:<path>/); // the degraded-mode fold
  assert.deepEqual(snapshot(fx.main), before, "reporting drift must not move the checkout");
  sharedIntact(fx, sharedBefore);
});

test("the success paths print no drift line — a fresh checkout has nothing to report", () => {
  const fx = setup();
  advanceRemoteInstrument(fx, "LOOP.md", "the loop runbook, newer than the checkout\n");

  const ff = runScript(fx.main);
  assert.equal(ff.status, 0, ff.stderr);
  assert.doesNotMatch(`${ff.stdout}\n${ff.stderr}`, /checkout is stale/);

  // The already-current half holds by construction — that path is reached only
  // when HEAD === origin/main, where the two-tree diff is necessarily empty. It
  // is asserted as documentation of the contract, not as a load-bearing guard;
  // the fast-forward case above is the one that can actually regress.
  const current = runScript(fx.main);
  assert.equal(current.status, 0, current.stderr);
  assert.match(current.stdout, /already up to date/);
  assert.doesNotMatch(`${current.stdout}\n${current.stderr}`, /checkout is stale/);
});

test("a git failure is reported as a failure, never classified as `unrelated`", () => {
  // `merge-base --is-ancestor` exits 1 for "no" and >1 for "git could not
  // answer". Reading the second as the first turns a two-commit-behind checkout
  // into a confident "re-clone this, it is a different repository" — the same
  // shape of false certainty that `merge-base` replaced, rebuilt on the new path.
  const fx = setup();
  advanceRemote(fx, 2);
  const shim = makeTempDir("sync-main-git-shim-");
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(
    join(shim, "git"),
    `#!/bin/sh
if [ "$1" = "merge-base" ]; then echo "fatal: simulated merge-base failure" >&2; exit 128; fi
exec ${realGit} "$@"
`,
    { mode: 0o755 },
  );
  const before = snapshot(fx.main);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.main, { PATH: `${shim}:${process.env.PATH}` });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /`git merge-base --is-ancestor` failed/);
  assert.match(
    result.stderr,
    /simulated merge-base failure/,
    "git's own words must reach the reader",
  );
  assert.doesNotMatch(result.stderr, /unrelated|diverged|SHALLOW/);
  assert.deepEqual(snapshot(fx.main), before);
  sharedIntact(fx, sharedBefore);
});

test("an unreachable remote still reports the drift it can measure without the network", () => {
  // The loop's most frequent degraded wake. The drift measurement reads the
  // refs the last successful fetch left behind, so it owes an answer here.
  const fx = setup();
  advanceRemoteInstrument(fx, "LOOP.md", "a runbook newer than the checkout\n");
  git(fx.main, ["fetch", "origin"]);
  git(fx.main, ["remote", "set-url", "origin", join(fx.root, "vanished.git")]);
  const before = snapshot(fx.main);
  const sharedBefore = sharedState(fx);

  const result = runScript(fx.main);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /`git fetch origin` failed/);
  assert.match(result.stderr, /the checkout is stale — 1 of the loop's own instruments differ/);
  assert.match(result.stderr, /LOOP\.md/);
  assert.deepEqual(snapshot(fx.main), before);
  sharedIntact(fx, sharedBefore);
});

test("runs straight from an origin/main blob, repairing a checkout with no packages/ at all", () => {
  const fx = setupPrivate();
  // The remote gains the instrument; the checkout predates it entirely, and an
  // old enough justfile has no `main-sync` recipe either, so no in-tree entry
  // point could help.
  const path = "packages/harness/src/sync-main-checkout.mjs";
  advanceRemoteInstrument(fx, path, readFileSync(SCRIPT, "utf8"));
  assert.ok(
    !existsSync(join(fx.main, "packages")),
    "the checkout must not contain the instrument, or this proves nothing",
  );
  const before = git(fx.main, ["rev-parse", "HEAD"]);

  // The bootstrap one-liner verbatim, as a real pipe from a real blob: no
  // argv[1], no file behind import.meta.url.
  const result = spawnSync(
    "sh",
    [
      "-c",
      `git fetch origin && git show origin/main:${path} | '${process.execPath}' --input-type=module -`,
    ],
    { cwd: fx.main, encoding: "utf8", env: GIT_ENV },
  );

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.notEqual(git(fx.main, ["rev-parse", "HEAD"]), before);
  assert.equal(git(fx.main, ["rev-parse", "HEAD"]), git(fx.publisher, ["rev-parse", "HEAD"]));
  assert.ok(
    existsSync(join(fx.main, path)),
    "and the checkout now carries the instrument it was missing",
  );
});

// A checkout whose tree carries a lockfile and the deployed ensure-deps hook,
// with the lockfile recorded as installed. The install command is a stand-in
// that appends to `trace` and exits with `exitCode`, or never ends on "hang".
const HOOKS = ".claude/hooks/harness/scripts";
function setupInstalled() {
  const fx = setupPrivate();
  cpSync(join(repoRoot(), HOOKS), join(fx.publisher, HOOKS), { recursive: true });
  writeFileSync(join(fx.publisher, ".gitignore"), "node_modules/\n");
  pushLockfile(fx, "A");
  git(fx.main, ["pull", "--ff-only", "origin", "main"]);
  writeDepsMarker(fx.main);
  const trace = join(fx.root, "installs.log");
  const fake = join(fx.root, "install.mjs");
  writeFileSync(
    fake,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(trace)}, process.cwd() + "\\n");
process.stderr.write("registry unreachable");
if (process.argv[2] === "hang") setInterval(() => {}, 1000);
else process.exitCode = Number(process.argv[2]);
`,
  );
  return {
    ...fx,
    sync: (exitCode = 0, env = {}) =>
      runScript(fx.main, {
        ...env,
        // A session opened in another checkout hands its own path down.
        CLAUDE_PROJECT_DIR: fx.publisher,
        MW_ENSURE_DEPS_INSTALL_CMD: `${process.execPath} ${fake} ${exitCode}`,
      }),
    installs: () => (existsSync(trace) ? readFileSync(trace, "utf8").split("\n").length - 1 : 0),
  };
}

function pushLockfile(fx, resolution) {
  writeFileSync(join(fx.publisher, "pnpm-lock.yaml"), `# resolution ${resolution}\n`);
  git(fx.publisher, ["add", "-A"]);
  git(fx.publisher, ["commit", "-m", `lockfile ${resolution}`]);
  git(fx.publisher, ["push", "origin", "main"]);
}

test("installs in the main worktree when, and only when, the sync brought another lockfile", () => {
  const fx = setupInstalled();
  advanceRemote(fx, 1);
  assertSynced(fx.sync(), fx);
  assert.equal(fx.installs(), 0, "the lockfile did not move");

  pushLockfile(fx, "B");
  const result = fx.sync();
  assertSynced(result, fx);
  assert.match(result.stdout, /installed dependencies in /);
  assert.equal(fx.installs(), 1);
  assert.ok(depsCurrent(fx.main));

  assertSynced(fx.sync(), fx);
  assert.equal(fx.installs(), 1, "an up-to-date checkout installs nothing");
});

test("an already current checkout with a stale install is repaired", () => {
  const fx = setupInstalled();
  pushLockfile(fx, "B");
  git(fx.main, ["pull", "--ff-only", "origin", "main"]);

  const result = fx.sync();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already up to date/);
  assert.equal(fx.installs(), 1);
  assert.ok(depsCurrent(fx.main));
});

test("a refused sync installs nothing, stale install or not", () => {
  const fx = setupInstalled();
  pushLockfile(fx, "B");
  git(fx.main, ["pull", "--ff-only", "origin", "main"]);
  git(fx.main, ["checkout", "-b", "feature/wip"]);

  const result = fx.sync();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /refused/);
  assert.equal(fx.installs(), 0);
});

test("a failed install exits 1 with its reason and says that the checkout did advance", () => {
  const fx = setupInstalled();
  pushLockfile(fx, "B");

  const result = fx.sync(1);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /registry unreachable/);
  const tip = git(fx.publisher, ["rev-parse", "HEAD"]);
  assert.equal(git(fx.main, ["rev-parse", "HEAD"]), tip);
  assert.ok(result.stderr.includes(`itself is at ${tip.slice(0, 9)}`), result.stderr);
  assert.ok(!depsCurrent(fx.main), "the next sync must try again");
});

test("an install that does not end is stopped, and fails the sync like any other", () => {
  const fx = setupInstalled();
  pushLockfile(fx, "B");

  const result = fx.sync("hang", { MW_ENSURE_DEPS_INSTALL_TIMEOUT_MS: "1" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /was stopped after/);
  assert.match(result.stderr, /itself is at /);
  assert.ok(!depsCurrent(fx.main), "the next sync must try again");
  assert.ok(!existsSync(join(fx.main, ".mw-ensure-deps.lock")), "and finds no lock in its way");
});

test("an install that keeps running past the wait fails the sync instead of being skipped", () => {
  const fx = setupInstalled();
  pushLockfile(fx, "B");
  mkdirSync(join(fx.main, ".mw-ensure-deps.lock"));

  const result = fx.sync(0, { MW_ENSURE_DEPS_WAIT_MS: "1" });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /another install still holds/);
  assert.equal(fx.installs(), 0);
});

test("a checkout with a lockfile and no deployed hook fails the sync and names the hook", () => {
  const fx = setupPrivate();
  pushLockfile(fx, "A");

  const result = runScript(fx.main);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ensure-deps\.mjs is missing/);
  assert.match(result.stderr, /itself is at /);
});

test("a checkout reached through a symlink is installed like any other", () => {
  const fx = setupInstalled();
  pushLockfile(fx, "B");
  const link = join(fx.root, "link");
  symlinkSync(fx.main, link);

  const result = fx.sync(0, { MW_SYNC_MAIN_DIR: link });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fx.installs(), 1);
  assert.ok(depsCurrent(fx.main));
});

// The import scan, extracted so it can be pointed at deliberately smuggled
// sources below. A static guard's real failure mode is not being wrong about
// the file it guards — it is having quietly stopped seeing whole syntactic
// shapes, which nothing notices because the answer stays "clean".
function scanImports(source) {
  const specifiers = [
    // `[^;]*?` rather than a line-bounded scan: prettier wraps a long import
    // list across lines, and an import statement ends at its semicolon.
    ...source.matchAll(/^[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm),
    ...source.matchAll(/^[ \t]*import\s*["']([^"']+)["']/gm),
    ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
  ].map((match) => match[1]);
  const violations = specifiers.filter((specifier) => !specifier.startsWith("node:"));
  if (/\bcreateRequire\b|\brequire\s*\(/.test(source)) violations.push("<CommonJS escape hatch>");
  return { specifiers, violations };
}

test("the instrument imports nothing outside `node:`, which is what lets it run from a blob", () => {
  // Invisible from the stale checkout that needs the property, so it is pinned
  // here: one relative import turns the bootstrap above into
  // ERR_MODULE_NOT_FOUND, and only a fresh checkout could ever notice.
  const source = readFileSync(SCRIPT, "utf8");
  const { specifiers, violations } = scanImports(source);
  assert.ok(
    specifiers.includes("node:child_process"),
    "the scan no longer sees the one import this file certainly has",
  );
  assert.deepEqual(
    violations,
    [],
    "only `node:` builtins survive `git show … | node --input-type=module -`",
  );
});

test("that import guard still catches the two import shapes a blob run does not load", () => {
  const source = readFileSync(SCRIPT, "utf8");
  // A static import of any shape is the blob test's ERR_MODULE_NOT_FOUND; these
  // two load nothing until they run, so only the scan sees them.
  const smuggles = [
    ["a dynamic import", 'const { listWorktrees } = await import("./worktree-safety.mjs");'],
    [
      "a createRequire escape hatch",
      'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nreq("./worktree-safety.mjs");',
    ],
  ];
  for (const [name, smuggle] of smuggles) {
    assert.notDeepEqual(
      scanImports(`${source}\n${smuggle}\n`).violations,
      [],
      `the guard walks straight past ${name}`,
    );
  }
});

test("the justfile main-sync recipe invokes this script", () => {
  // `just` is installed on no CI runner, so the wiring is asserted as text: the
  // recipe exists and it runs this instrument.
  const recipe = readFileSync(JUSTFILE, "utf8").match(/^main-sync:\n(?:^ {4}.*\n?)+/m)?.[0];
  assert.ok(recipe, "the justfile must keep the `main-sync` recipe");
  assert.match(recipe, /node packages\/harness\/src\/sync-main-checkout\.mjs/);
});
