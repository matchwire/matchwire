// Acceptance tests for worktree-create.mjs, each against a throwaway repo + local bare
// origin (the worktree-clean.test.mjs fixture shape). The install command is
// replaced through the MW_WORKTREE_CREATE_INSTALL_CMD seam with a fake that
// records its cwd into a marker file, so the tests assert WHERE the install
// ran without ever running pnpm.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { closureFile, closureFiles } from "./closure-fixture.mjs";
import { ENV_BLOCK_START } from "./env-block.mjs";
import { repoRoot } from "./repo-root.mjs";
import { importSpecifiers } from "./watch-pr-fixtures.mjs";
import { TRACKED_FILE, git, worktreeFixture } from "./worktree-fixture.mjs";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(SRC_DIR, "worktree-create.mjs");
// The public side's own file, under repoRoot(): the EE seam whose writer the
// .env carry-over cases need (public-only, never a sibling of this package).
const { withEnvBlock } = await import(
  pathToFileURL(join(repoRoot(), "scripts", "ee-dev.mjs")).href
);

// Fake install command: records its cwd into a marker file, then exits with
// the requested code. Paths come from mkdtemp (no whitespace), matching the
// seam's whitespace-split contract.
const FIXTURES = mkdtempSync(join(tmpdir(), "wtcreate-fixtures-"));
after(() => rmSync(FIXTURES, { recursive: true, force: true }));
const FAKE = join(FIXTURES, "fake-install.mjs");
writeFileSync(
  FAKE,
  `import { appendFileSync } from "node:fs";
const [marker, exitCode] = process.argv.slice(2);
appendFileSync(marker, process.cwd() + "\\n");
process.exitCode = Number(exitCode ?? 0);
`,
);

function makeFixture(t) {
  const { root, repo } = worktreeFixture(t, "wtcreate-");

  return { root, repo, marker: join(root, "install-marker.log") };
}

// The same shape over a directory that is no repository, for a run that ends
// before its first git call: the arguments, the name and the config are read
// from the directory the bin runs in.
function makeDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), "wtcreate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  return { root, repo, marker: join(root, "install-marker.log") };
}

function runCreate(fixture, args, { installExit = 0, env = {} } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: fixture.repo,
    encoding: "utf8",
    env: {
      ...process.env,
      MW_WORKTREE_CREATE_INSTALL_CMD: `${process.execPath} ${FAKE} ${fixture.marker} ${installExit}`,
      ...env,
    },
  });
}

function installCwds(fixture) {
  return existsSync(fixture.marker)
    ? readFileSync(fixture.marker, "utf8").split("\n").filter(Boolean)
    : [];
}

test("creates ../matchwire-<name> on branch <name> from origin/main and runs install with the new worktree as cwd", (t) => {
  const fixture = makeFixture(t);
  const result = runCreate(fixture, ["unit-a"]);
  assert.equal(result.status, 0, result.stderr);

  const worktree = join(fixture.root, "matchwire-unit-a");
  assert.ok(existsSync(worktree));
  assert.equal(git(worktree, "branch", "--show-current"), "unit-a");
  assert.equal(
    git(worktree, "rev-parse", "HEAD"),
    git(fixture.repo, "rev-parse", "origin/main"),
    "the new branch must start at origin/main",
  );
  assert.deepEqual(
    installCwds(fixture).map((cwd) => realpathSync(cwd)),
    [realpathSync(worktree)],
    "the install command must run exactly once, with the new worktree as cwd",
  );
  // With no config the named line is the bare install, no launcher in front.
  assert.match(result.stdout, /^worktree-create: running `pnpm install --frozen-lockfile` in /m);
});

test("owned checkout preserves the exact reservation and refuses foreign or advanced state before install", (t) => {
  const f = makeFixture(t),
    branch = "feature/gh-11-1",
    key = "github:11:101:1";
  const issueUrl = "https://github.com/org/repo/issues/1",
    owner = randomUUID();
  const parent = git(f.repo, "rev-parse", "HEAD"),
    tree = git(f.repo, "rev-parse", "HEAD^{tree}");
  const sha = git(
    f.repo,
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    `chore: reserve ${key} draft [${owner}]\n\nSigned-off-by: test <test@example.com>`,
  );
  git(f.repo, "push", "origin", `${sha}:refs/heads/${branch}`);
  const attempt = { key, issueUrl, owner, sha, parent };
  const retained = join(f.root, "retained.json"),
    preload = join(f.root, "native.mjs");
  writeFileSync(
    preload,
    `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
const actual=cp.spawnSync; let reads=0;
cp.spawnSync=(cmd,args,opts)=>{
 if(cmd==='git' && args[0]==='remote') return {status:0,stdout:'https://github.com/org/repo.git'};
 if(cmd==='gh') return {status:0,stdout:JSON.stringify(args[1].endsWith('issues/1') ? {id:101,number:1,repository_url:'https://api.github.com/repos/org/repo',url:'https://api.github.com/repos/org/repo/issues/1',html_url:${JSON.stringify(issueUrl)}} : {id:11,full_name:'org/repo'})};
 if(cmd==='git' && args[0]==='ls-remote' && ++reads===2 && process.env.ADVANCE) actual('git',['push','origin',process.env.ADVANCE],opts);
 if(cmd==='git' && args[0]==='worktree' && args[1]==='add' && process.env.LOCAL_ADVANCE) actual('git',['update-ref','refs/heads/feature/gh-11-1',process.env.LOCAL_ADVANCE],opts);
 return actual(cmd,args,opts);
}; syncBuiltinESMExports();`,
  );
  const env = { NODE_OPTIONS: `--import=${preload}` };
  const invoke = (name, change = {}, options = {}) => {
    writeFileSync(retained, JSON.stringify({ attempt, expected: sha, ...change }));
    return runCreate(f, [name, branch, "--owned", retained], { env, ...options });
  };
  writeFileSync(join(f.repo, ".env"), "original-env");
  writeFileSync(join(f.repo, "PROGRESS.md"), "original-ledger");
  git(f.repo, "branch", branch, parent);
  assert.notEqual(invoke("owned").status, 0);
  assert.deepEqual(installCwds(f), []);
  git(f.repo, "branch", "-D", branch);
  git(f.repo, "branch", branch, sha);
  assert.notEqual(invoke("raced", {}, { env: { ...env, LOCAL_ADVANCE: parent } }).status, 0);
  assert.deepEqual(installCwds(f), []);
  git(f.repo, "worktree", "remove", "--force", join(f.root, "matchwire-raced"));
  git(f.repo, "branch", "-f", branch, sha);
  assert.equal(invoke("owned").status, 0);
  const path = join(f.root, "matchwire-owned");
  assert.equal(git(path, "rev-parse", "HEAD"), sha);
  git(path, "commit", "--allow-empty", "-m", "unpublished draft");
  writeFileSync(join(path, TRACKED_FILE), "staged");
  git(path, "add", TRACKED_FILE);
  writeFileSync(join(path, TRACKED_FILE), "dirty");
  writeFileSync(join(path, ".env"), "local-env");
  writeFileSync(join(path, "PROGRESS.md"), "local-ledger");
  const before = [git(path, "rev-parse", "HEAD"), git(path, "diff", "--cached"), git(path, "diff")];
  assert.equal(invoke("owned").status, 0);
  assert.deepEqual(
    [git(path, "rev-parse", "HEAD"), git(path, "diff", "--cached"), git(path, "diff")],
    before,
  );
  assert.equal(readFileSync(join(path, ".env"), "utf8"), "local-env");
  assert.equal(readFileSync(join(path, "PROGRESS.md"), "utf8"), "local-ledger");
  const installed = installCwds(f).length;
  assert.notEqual(invoke("another").status, 0);
  assert.notEqual(invoke("owned", { attempt: { ...attempt, owner: randomUUID() } }).status, 0);
  git(path, "switch", "-c", "foreign");
  assert.notEqual(invoke("owned").status, 0);
  git(path, "switch", branch);
  assert.equal(installCwds(f).length, installed);
  const advance = git(f.repo, "commit-tree", tree, "-p", sha, "-m", "remote advance");
  assert.notEqual(
    invoke("owned", {}, { env: { ...env, ADVANCE: `${advance}:refs/heads/${branch}` } }).status,
    0,
  );
  assert.equal(installCwds(f).length, installed);
  assert.notEqual(invoke("owned").status, 0);
  git(
    f.repo,
    "push",
    `--force-with-lease=refs/heads/feature/gh-11-1:${advance}`,
    "origin",
    `${sha}:refs/heads/${branch}`,
  );
  git(f.repo, "worktree", "remove", "--force", path);
  git(f.repo, "branch", "-D", branch);
  const failed = invoke("fresh", {}, { installExit: 1, env });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /left in place/);
  assert.equal(git(join(f.root, "matchwire-fresh"), "rev-parse", "HEAD"), sha);
});

test("an explicit branch argument names the branch while the worktree stays matchwire-<name>", (t) => {
  const fixture = makeFixture(t);
  const result = runCreate(fixture, ["gh-11-1-identity", "feature/gh-11-1-l2"]);
  assert.equal(result.status, 0, result.stderr);

  const worktree = join(fixture.root, "matchwire-gh-11-1-identity");
  assert.ok(existsSync(worktree));
  assert.equal(git(worktree, "branch", "--show-current"), "feature/gh-11-1-l2");
});

test("copies .env without the `just ee-dev` block, every other byte identical (ADR-0248)", (t) => {
  const fixture = makeFixture(t);
  const outside = "MW_TEST=1\n# a comment the maintainer wrote\nMW_OTHER=two words\n";
  writeFileSync(join(fixture.repo, ".env"), withEnvBlock(outside, fixture.repo));
  const result = runCreate(fixture, ["unit-ee"]);
  assert.equal(result.status, 0, result.stderr);
  const copied = readFileSync(join(fixture.root, "matchwire-unit-ee", ".env"), "utf8");
  assert.equal(copied, outside);
  assert.ok(!copied.includes(ENV_BLOCK_START));
});

/**
 * The static import graph under `entry` over the closure as ONE set keyed by basename
 * (`closureFiles()`): `./<name>.mjs|ts` and, from the public side,
 * `../packages/harness/src/<name>.mjs|ts` (the root declares no workspace
 * dependency on the package, so `scripts/` reaches a member by relative source
 * path, ADR-0062) name a member; anything else non-`node:` is bare. `paths`
 * says where each member lives.
 */
function importGraphOf(entry, read) {
  const closure = closureFiles();
  const paths = new Map();
  const bare = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift();
    if (paths.has(file)) continue;
    paths.set(file, closureFile(file, closure));
    for (const specifier of importSpecifiers(read(file))) {
      if (specifier.startsWith("node:")) continue;
      const member = /^(?:\.\/|\.\.\/packages\/harness\/src\/)([^/?]+\.(?:mjs|ts))(?:\?.*)?$/.exec(
        specifier,
      );
      if (member) queue.push(member[1]);
      else bare.push(`${specifier} <- ${file}`);
    }
  }
  return { files: [...paths.keys()].sort(), paths, bare };
}

test("worktree-create.mjs's static import graph stays inside the package — no EE seam, no public-only gate, no npm dependency", () => {
  // `ee-dev.mjs` (the EE seam) and `check-ee-not-pinned.mjs` (public-only, with `yaml`)
  // are not shipped, so neither may be reachable; and the package never imports
  // `scripts/`: every file the real graph reaches lies under this directory.
  const read = (file) => readFileSync(closureFile(file), "utf8");
  const graph = importGraphOf("worktree-create.mjs", read);
  assert.ok(graph.files.length > 3, graph.files.join(" "));
  for (const expected of [
    "env-block.mjs",
    "github-unit.ts",
    "github-issue-identity.ts",
    "deps-marker.mjs",
    "progress-ledger.mjs",
    "harness-config.mjs",
  ])
    assert.ok(graph.files.includes(expected), `${expected} missing from ${graph.files.join(" ")}`);
  assert.deepEqual(graph.bare, []);
  for (const banned of ["ee-dev.mjs", "check-ee-not-pinned.mjs"])
    assert.ok(!graph.files.includes(banned), `${banned} is reachable from worktree-create.mjs`);
  const src = realpathSync(SRC_DIR);
  for (const [file, path] of graph.paths)
    assert.equal(dirname(path), src, `${file} is reached outside packages/harness/src/`);
});

test("the .env carry-over keeps the file's mode when it drops the block", (t) => {
  const fixture = makeFixture(t);
  const source = join(fixture.repo, ".env");
  writeFileSync(source, withEnvBlock("MW_TEST=1\n", fixture.repo));
  chmodSync(source, 0o600);
  const result = runCreate(fixture, ["unit-mode"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(join(fixture.root, "matchwire-unit-mode", ".env")).mode & 0o777, 0o600);
});

test("missing .env warns on stderr and still succeeds — fail-open, and never seeded (ADR-0125)", (t) => {
  const fixture = makeFixture(t);
  // A tracked template, so that a seed from this checkout or from the new
  // worktree has a file to copy.
  writeFileSync(join(fixture.repo, ".env.example"), "MW_TEST=\n");
  git(fixture.repo, "add", ".env.example");
  git(fixture.repo, "commit", "-m", "template");
  git(fixture.repo, "push", "origin", "main");
  const result = runCreate(fixture, ["unit-c"]);

  assert.equal(result.status, 0, `a missing .env must not fail creation: ${result.stderr}`);
  const worktree = join(fixture.root, "matchwire-unit-c");
  assert.ok(
    existsSync(join(worktree, ".env.example")),
    "the worktree is created with its template",
  );
  assert.ok(
    !existsSync(join(worktree, ".env")),
    "worktree-create copies a .env; it must never create one",
  );
  assert.match(result.stderr, /\.env/, "the warning must name the missing file");
  assert.match(result.stderr, /just install/, "the warning must point at the one seeding path");
  assert.match(
    result.stderr,
    /Continuing\./,
    "the warning must say creation continues — otherwise it reads like an abort",
  );
});

test("copies the main worktree's PROGRESS.md into the new worktree, still untracked", (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.repo, "PROGRESS.md"), "- ledger line\n");
  assert.equal(runCreate(fixture, ["unit-d"]).status, 0);

  const copy = join(fixture.root, "matchwire-unit-d", "PROGRESS.md");
  assert.equal(readFileSync(copy, "utf8"), "- ledger line\n");
  assert.equal(
    git(join(fixture.root, "matchwire-unit-d"), "ls-files", "PROGRESS.md"),
    "",
    "the ledger copy must stay untracked (ADR-0110)",
  );
});

test("install failure exits non-zero, tells the caller to rerun pnpm install, and leaves worktree + branch in place", (t) => {
  const fixture = makeFixture(t);
  const result = runCreate(fixture, ["unit-e"], { installExit: 1 });
  assert.notEqual(result.status, 0, "a failed install must be a visible failure");
  assert.match(result.stderr, /pnpm install/);
  assert.ok(existsSync(join(fixture.root, "matchwire-unit-e")), "no rollback of the worktree");
  assert.notEqual(git(fixture.repo, "branch", "--list", "unit-e"), "", "no rollback of the branch");
});

test("worktree add failure (existing branch name) exits non-zero and never runs the install command", (t) => {
  const fixture = makeFixture(t);
  git(fixture.repo, "branch", "unit-f");
  const result = runCreate(fixture, ["unit-f"]);
  assert.notEqual(result.status, 0);
  assert.ok(!existsSync(join(fixture.root, "matchwire-unit-f")));
  assert.deepEqual(installCwds(fixture), [], "install must not run when creation failed");
});

// A draft branch that only origin holds: one commit on top of main, pushed,
// then the local branch removed — the state after a held draft's worktree is cleaned.
function pushRemoteOnlyBranch(fixture, branch) {
  git(fixture.repo, "switch", "-c", branch);
  git(fixture.repo, "commit", "--allow-empty", "-m", "draft");
  const tip = git(fixture.repo, "rev-parse", "HEAD");
  git(fixture.repo, "push", "origin", branch);
  git(fixture.repo, "switch", "main");
  git(fixture.repo, "branch", "-D", branch);
  return tip;
}

test("a branch only origin holds is continued from its tip, tracking it, and installed once", (t) => {
  const fixture = makeFixture(t);
  const tip = pushRemoteOnlyBranch(fixture, "feature/unit-r");
  const result = runCreate(fixture, ["unit-r", "feature/unit-r"]);
  assert.equal(result.status, 0, result.stderr);

  const worktree = join(fixture.root, "matchwire-unit-r");
  assert.equal(git(worktree, "branch", "--show-current"), "feature/unit-r");
  assert.equal(git(worktree, "rev-parse", "HEAD"), tip, "the draft's commit must not be dropped");
  assert.equal(git(worktree, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feature/unit-r");
  assert.deepEqual(
    installCwds(fixture).map((cwd) => realpathSync(cwd)),
    [realpathSync(worktree)],
  );
  assert.match(result.stdout, /^worktree-create: origin has feature\/unit-r — continuing it/m);
});

test("a branch deleted on origin starts from origin/main even while its remote-tracking ref lingers", (t) => {
  const fixture = makeFixture(t);
  pushRemoteOnlyBranch(fixture, "feature/unit-d");
  // Deleted from another clone, as GitHub deletes a merged head: this
  // checkout's unpruned fetch keeps refs/remotes/origin/feature/unit-d.
  const other = join(fixture.root, "other");
  execFileSync("git", ["clone", "--quiet", join(fixture.root, "origin.git"), other]);
  git(other, "push", "origin", "--delete", "feature/unit-d");

  const result = runCreate(fixture, ["unit-d", "feature/unit-d"]);
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(
    git(fixture.repo, "for-each-ref", "refs/remotes/origin/feature/unit-d"),
    "",
    "the fixture must keep the stale remote-tracking ref this case is about",
  );
  const worktree = join(fixture.root, "matchwire-unit-d");
  assert.equal(
    git(worktree, "rev-parse", "HEAD"),
    git(fixture.repo, "rev-parse", "origin/main"),
    "a branch origin no longer holds must start from origin/main",
  );
});

test("an unread answer from ls-remote after a good fetch stops with its status: no worktree, no branch, no install", (t) => {
  const fixture = makeFixture(t);
  // fetch succeeds and ls-remote alone fails, as a dropped connection or an
  // expired credential between the two would leave it.
  const preload = join(fixture.root, "ls-remote-fails.mjs");
  writeFileSync(
    preload,
    `import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const actual = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) =>
  cmd === "git" && args[0] === "ls-remote" ? { status: 128, stdout: "", stderr: "" } : actual(cmd, args, opts);
syncBuiltinESMExports();`,
  );
  const result = runCreate(fixture, ["unit-u", "feature/unit-u"], {
    env: { NODE_OPTIONS: `--import=${preload}` },
  });
  assert.equal(result.status, 128);
  assert.ok(!existsSync(join(fixture.root, "matchwire-unit-u")));
  assert.equal(git(fixture.repo, "branch", "--list", "feature/unit-u"), "");
  assert.deepEqual(installCwds(fixture), [], "install must not run when origin was not read");
});

test("a path-traversing name stops at exit 2 before any git call: no worktree, no branch, no install", (t) => {
  const fixture = makeFixture(t);
  const before = git(fixture.repo, "worktree", "list", "--porcelain");
  const result = runCreate(fixture, ["../x", "feature/x"]);
  assert.equal(result.status, 2);
  // Node's own module-type warning may precede it; the script itself says one line, word for word.
  assert.deepEqual(
    result.stderr.split("\n").filter((line) => line.startsWith("worktree-create:")),
    ["worktree-create: name must contain only letters, numbers, dot, underscore or hyphen"],
  );
  assert.equal(git(fixture.repo, "worktree", "list", "--porcelain"), before);
  assert.equal(git(fixture.repo, "branch", "--list", "feature/x"), "");
  assert.ok(!existsSync(join(fixture.root, "matchwire-..")));
  assert.ok(!existsSync(join(fixture.root, "x")));
  assert.deepEqual(installCwds(fixture), [], "install must never run for a rejected name");
});

test("the name check runs before the --owned reservation is even read", (t) => {
  const fixture = makeDirectory(t);
  const retained = join(fixture.root, "absent-retained.json");
  const result = runCreate(fixture, ["../x", "feature/x", "--owned", retained]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /name must contain/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
  assert.deepEqual(installCwds(fixture), []);
});

// This checkout's `harness.config.mjs` names the prefix, the carry-over list
// and the install's launcher. The fixture repo is the checkout the bin runs in,
// so the file goes at its root; the ESM loader caches a module by path, and
// every fixture has its own.
const HARNESS_CONFIG = "harness.config.mjs";
function writeConfig(fixture, value) {
  writeFileSync(join(fixture.repo, HARNESS_CONFIG), `export default ${JSON.stringify(value)};\n`);
}

test("`worktree.prefix` names the directory ../<prefix><name>; the default carry-over list still carries .env", (t) => {
  const fixture = makeFixture(t);
  writeConfig(fixture, { worktree: { prefix: "matchwire-ee-" } });
  writeFileSync(join(fixture.repo, ".env"), "MW_TEST=1\n");
  const result = runCreate(fixture, ["x", "feature/x"]);
  assert.equal(result.status, 0, result.stderr);
  const worktree = join(fixture.root, "matchwire-ee-x");
  assert.ok(existsSync(worktree), "the prefix from the config names the directory");
  assert.ok(!existsSync(join(fixture.root, "matchwire-x")), "the public prefix is not used");
  assert.equal(git(worktree, "branch", "--show-current"), "feature/x");
  assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "MW_TEST=1\n");
  assert.deepEqual(
    installCwds(fixture).map((cwd) => realpathSync(cwd)),
    [realpathSync(worktree)],
  );
});

test("`worktree.carryOver` copies exactly the listed files — nested paths made, modes kept, the .env block dropped — and a listed file that is missing warns and continues", (t) => {
  const fixture = makeFixture(t);
  writeConfig(fixture, {
    worktree: {
      carryOver: [".env", "environments/dev/.tofu-env.sh", ".claude/settings.local.json"],
    },
  });
  writeFileSync(join(fixture.repo, ".env"), withEnvBlock("MW_TEST=1\n", fixture.repo));
  mkdirSync(join(fixture.repo, "environments", "dev"), { recursive: true });
  mkdirSync(join(fixture.repo, "environments", "prod"), { recursive: true });
  writeFileSync(join(fixture.repo, "environments", "dev", ".tofu-env.sh"), "export TF_VAR_x=1\n");
  chmodSync(join(fixture.repo, "environments", "dev", ".tofu-env.sh"), 0o600);
  writeFileSync(join(fixture.repo, "environments", "prod", ".tofu-env.sh"), "export TF_VAR_x=2\n");
  mkdirSync(join(fixture.repo, ".claude"));
  writeFileSync(join(fixture.repo, ".claude", "settings.local.json"), "{}\n");
  writeFileSync(join(fixture.repo, "secret.txt"), "not listed\n");
  writeFileSync(join(fixture.repo, "PROGRESS.md"), "- ledger line\n");

  const result = runCreate(fixture, ["unit-list"]);
  assert.equal(result.status, 0, result.stderr);
  const worktree = join(fixture.root, "matchwire-unit-list");
  assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "MW_TEST=1\n", "the block is dropped");
  assert.equal(
    readFileSync(join(worktree, "environments", "dev", ".tofu-env.sh"), "utf8"),
    "export TF_VAR_x=1\n",
  );
  assert.equal(
    statSync(join(worktree, "environments", "dev", ".tofu-env.sh")).mode & 0o777,
    0o600,
    "the copy keeps the mode",
  );
  assert.equal(readFileSync(join(worktree, ".claude", "settings.local.json"), "utf8"), "{}\n");
  assert.ok(!existsSync(join(worktree, "environments", "prod")), "an unlisted file is not copied");
  assert.ok(!existsSync(join(worktree, "secret.txt")), "an unlisted file is not copied");
  // The ledger is carried by rule (ADR-0110), beside the list.
  assert.equal(readFileSync(join(worktree, "PROGRESS.md"), "utf8"), "- ledger line\n");
  assert.doesNotMatch(result.stderr, /nothing to carry over/);

  // The same list in a checkout that has only the .env: the two others warn,
  // each by name, and creation continues; the .env one is not warned about.
  const sparse = makeFixture(t);
  writeConfig(sparse, {
    worktree: {
      carryOver: [".env", "environments/dev/.tofu-env.sh", ".claude/settings.local.json"],
    },
  });
  writeFileSync(join(sparse.repo, ".env"), "MW_TEST=2\n");
  const partial = runCreate(sparse, ["unit-sparse"]);
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(
    partial.stderr,
    /^worktree-create: no environments\/dev\/\.tofu-env\.sh in .* — nothing to carry over\. Continuing\.$/m,
  );
  assert.match(
    partial.stderr,
    /^worktree-create: no \.claude\/settings\.local\.json in .* — nothing to carry over\. Continuing\.$/m,
  );
  assert.doesNotMatch(partial.stderr, /no \.env in/);
  assert.equal(
    readFileSync(join(sparse.root, "matchwire-unit-sparse", ".env"), "utf8"),
    "MW_TEST=2\n",
  );

  // A missing .env under a list keeps the ADR-0125 wording, byte for byte
  // what the default list says.
  const noEnv = makeFixture(t);
  writeConfig(noEnv, { worktree: { carryOver: [".env"] } });
  const missing = runCreate(noEnv, ["unit-noenv"]);
  assert.equal(missing.status, 0, missing.stderr);
  // The bin spells the paths as `process.cwd()` does (the realpath on darwin).
  const wording = (fixture, name) =>
    `worktree-create: no .env in ${realpathSync(fixture.repo)} — nothing to carry over, so ${join(realpathSync(fixture.root), `matchwire-${name}`)} gets none either. Automation never creates one (docs/decisions/0125); run \`just install\` in the main checkout if you want it. Continuing.`;
  assert.ok(missing.stderr.split("\n").includes(wording(noEnv, "unit-noenv")), missing.stderr);
  const plain = makeFixture(t);
  const noConfig = runCreate(plain, ["unit-noenv"]);
  assert.equal(noConfig.status, 0, noConfig.stderr);
  assert.ok(noConfig.stderr.split("\n").includes(wording(plain, "unit-noenv")), noConfig.stderr);
});

test("an empty `worktree.carryOver` copies nothing and warns about nothing; the ledger is still carried", (t) => {
  const fixture = makeFixture(t);
  writeConfig(fixture, { worktree: { carryOver: [] } });
  writeFileSync(join(fixture.repo, ".env"), "MW_TEST=1\n");
  writeFileSync(join(fixture.repo, "PROGRESS.md"), "- ledger line\n");
  const result = runCreate(fixture, ["unit-empty"]);
  assert.equal(result.status, 0, result.stderr);
  const worktree = join(fixture.root, "matchwire-unit-empty");
  assert.ok(!existsSync(join(worktree, ".env")), "nothing listed, nothing copied");
  assert.doesNotMatch(result.stderr, /carry over/);
  assert.equal(readFileSync(join(worktree, "PROGRESS.md"), "utf8"), "- ledger line\n");
});

/** A git stub first on PATH that records every spawn and fails: proof that git never ran. */
function gitRecorder(fixture) {
  const bin = join(fixture.root, "guard-bin");
  mkdirSync(bin);
  const log = join(fixture.root, "git.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> '${log}'\nexit 1\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { env: { PATH: `${bin}:${process.env.PATH}` }, log };
}

test("a list naming PROGRESS.md is refused before any git runs, pointing at the ledger rule", (t) => {
  const fixture = makeDirectory(t);
  writeConfig(fixture, { worktree: { carryOver: [".env", "PROGRESS.md"] } });
  const guard = gitRecorder(fixture);
  const result = runCreate(fixture, ["unit-ledger"], { env: guard.env });
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /^worktree-create: harness\.config\.mjs: worktree\.carryOver must not list PROGRESS\.md — .*\(docs\/decisions\/0110\)$/m,
  );
  assert.ok(!existsSync(guard.log), "git ran");
  assert.ok(!existsSync(join(fixture.root, "matchwire-unit-ledger")), "a worktree was created");
  assert.deepEqual(installCwds(fixture), [], "the install ran");

  // A directory in the list is refused the same way: the copy would fail
  // after the worktree exists.
  const dir = makeDirectory(t);
  mkdirSync(join(dir.repo, ".claude"));
  writeConfig(dir, { worktree: { carryOver: [".claude"] } });
  const dirGuard = gitRecorder(dir);
  const refused = runCreate(dir, ["unit-dir"], { env: dirGuard.env });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(
    refused.stderr,
    /^worktree-create: harness\.config\.mjs: worktree\.carryOver lists \.claude, which is a directory/m,
  );
  assert.ok(!existsSync(dirGuard.log), "git ran");
  assert.deepEqual(installCwds(dir), [], "the install ran");
});

test("the install line is the config's `launcher` + `pnpm install --frozen-lockfile`, named by the messages; the seam still replaces it whole; a malformed config stops before git", (t) => {
  // A fake launcher that records the words after itself, then exits as asked.
  const launcher = join(FIXTURES, "fake-launcher.mjs");
  writeFileSync(
    launcher,
    `import { appendFileSync } from "node:fs";
const [log, ...rest] = process.argv.slice(2);
appendFileSync(log, rest.join(" ") + "\\n");
process.exitCode = Number(process.env.WTCREATE_TEST_LAUNCH_EXIT ?? 0);
`,
  );
  const fixture = makeFixture(t);
  const argvLog = join(fixture.root, "launcher.log");
  const launcherWords = `${process.execPath} ${launcher} ${argvLog}`;
  writeConfig(fixture, { launcher: launcherWords });
  const line = `${launcherWords} pnpm install --frozen-lockfile`;

  // No seam: the install runs behind the launcher's words and is named.
  const result = runCreate(fixture, ["unit-launch"], {
    env: { MW_WORKTREE_CREATE_INSTALL_CMD: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(argvLog, "utf8"), "pnpm install --frozen-lockfile\n");
  assert.ok(result.stdout.includes(`worktree-create: running \`${line}\` in `), result.stdout);
  assert.deepEqual(installCwds(fixture), [], "the seam's fake ran without the seam");

  // The failure line names the same line.
  const failing = makeFixture(t);
  const failLog = join(failing.root, "launcher.log");
  const failWords = `${process.execPath} ${launcher} ${failLog}`;
  writeConfig(failing, { launcher: failWords });
  const failed = runCreate(failing, ["unit-launch-fail"], {
    env: { MW_WORKTREE_CREATE_INSTALL_CMD: "", WTCREATE_TEST_LAUNCH_EXIT: "3" },
  });
  assert.equal(failed.status, 1, failed.stderr);
  assert.ok(
    failed.stderr.includes(`\`${failWords} pnpm install --frozen-lockfile\` failed in `),
    failed.stderr,
  );

  // With the seam set, it wins whole — the config's launcher never runs.
  const seamed = makeFixture(t);
  const seamLog = join(seamed.root, "launcher.log");
  writeConfig(seamed, { launcher: `${process.execPath} ${launcher} ${seamLog}` });
  const viaSeam = runCreate(seamed, ["unit-seam"]);
  assert.equal(viaSeam.status, 0, viaSeam.stderr);
  assert.ok(!existsSync(seamLog), "the config's launcher ran beside the seam");
  assert.equal(installCwds(seamed).length, 1);
  // …and the messages still name the canonical line, not the seam's.
  assert.ok(
    viaSeam.stdout.includes(
      "worktree-create: running `" +
        `${process.execPath} ${launcher} ${seamLog} pnpm install --frozen-lockfile` +
        "` in ",
    ),
    viaSeam.stdout,
  );

  // An unknown key: exit 1 naming the file and the key, before git or install.
  const malformed = makeDirectory(t);
  writeConfig(malformed, { worktree: { prefix: "x-", foo: 1 } });
  const guard = gitRecorder(malformed);
  const refused = runCreate(malformed, ["unit-bad"], { env: guard.env });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(
    refused.stderr,
    /^worktree-create: harness\.config\.mjs: unknown key worktree\.foo/m,
  );
  assert.ok(!existsSync(guard.log), "git ran");
  assert.ok(!existsSync(join(malformed.root, "x-unit-bad")));
  assert.deepEqual(installCwds(malformed), [], "the install ran");
});
