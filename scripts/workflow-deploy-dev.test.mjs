import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// deploy-dev.yml moves `development` with the key that can also move
// `production` (ADR-0035). So what is held here is the ref and the refspec that
// the key is used for, and the step is run against a local repository that
// stands in for GitHub's.
const read = (name) => parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows", name), "utf8"));
const { on, permissions, jobs } = read("deploy-dev.yml");

test("request starts promote on production after a green CI push to main, and holds no key", () => {
  assert.deepEqual(on.workflow_run, {
    workflows: [read("ci.yml").name],
    types: ["completed"],
    branches: ["main"],
  });
  assert.deepEqual(permissions, {});
  assert.deepEqual(Object.keys(jobs), ["request", "promote"]);
  const { request } = jobs;
  assert.equal(
    request.if,
    "github.event_name == 'workflow_run' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_repository.full_name == github.repository && vars.MW_DEV_DEPLOY == 'enabled'",
  );
  assert.equal(request.environment, undefined);
  assert.deepEqual(request.permissions, { actions: "write" });
  assert.equal(request.steps.length, 1);
  assert.match(
    request.steps[0].run,
    /^gh workflow run deploy-dev\.yml .*--ref production -f sha="\$SHA"$/,
  );
});

const promote = jobs.promote;
const step = promote.steps[0];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "mw-deploy-dev-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  mkdirSync(work);
  const git = (...args) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  writeFileSync(
    join(root, ".gitconfig"),
    `[maintenance]\n  auto = false\n[gc]\n  auto = 0\n[url "file://${remote}"]\n  insteadOf = git@github.com:matchwire/matchwire.git\n`,
  );
  git("init", "-q", "--bare", remote);
  git("--git-dir", remote, "config", "uploadpack.allowFilter", "true");
  git("init", "-q", "-b", "main");
  const commit = (name) => {
    writeFileSync(join(work, name), name);
    git("add", ".");
    git("commit", "-q", "-m", name);
    return git("rev-parse", "HEAD");
  };
  const push = (sha, branch) => git("push", "-q", "-f", remote, `${sha}:refs/heads/${branch}`);
  const heads = () =>
    Object.fromEntries(
      git("--git-dir", remote, "for-each-ref", "--format=%(refname:short) %(objectname)")
        .split("\n")
        .map((line) => line.split(" ")),
    );
  const run = (sha, key = "key") =>
    spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", step.run], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...env,
        RUNNER_TEMP: root,
        GITHUB_REPOSITORY: "matchwire/matchwire",
        PRODUCTION_DEPLOY_KEY: key,
        SHA: sha,
      },
    });
  return { git, commit, push, heads, run };
}

test("promote is one step in prod-deploy with the key, and runs only by dispatch", () => {
  assert.equal(
    promote.if,
    "github.event_name == 'workflow_dispatch' && vars.MW_DEV_DEPLOY == 'enabled'",
  );
  assert.deepEqual(promote.environment, { name: "prod-deploy", deployment: false });
  assert.equal(promote.permissions, undefined);
  assert.equal(promote.steps.length, 1);
  assert.deepEqual(step.env, {
    PRODUCTION_DEPLOY_KEY: "${{ secrets.PRODUCTION_DEPLOY_KEY }}",
    SHA: "${{ inputs.sha }}",
  });
});

test("promote moves development forward along main and leaves every other branch", (t) => {
  const { commit, push, heads, run } = fixture(t);
  const [first, second, third] = ["a", "b", "c"].map(commit);
  push(first, "development");
  push(first, "production");
  push(third, "main");

  let result = run(second);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(heads(), { development: second, main: third, production: first });

  // CI of an older commit ends last: a success, and nothing moves back.
  for (const sha of [first, second]) {
    result = run(sha);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /development already contains/);
    assert.equal(heads().development, second);
  }
});

test("promote refuses what is no commit of main, and a development that left main", (t) => {
  const { git, commit, push, heads, run } = fixture(t);
  const first = commit("a");
  const second = commit("b");
  git("checkout", "-q", "-b", "side", first);
  const side = commit("s");
  push(first, "development");
  push(second, "main");
  push(side, "side");

  for (const sha of [side, "f".repeat(40), "main", "", `${second}:refs/heads/production #`]) {
    const result = run(sha);
    assert.equal(result.status, 1, `${sha}: ${result.stderr}`);
    assert.match(result.stderr, /::error::/);
  }
  assert.equal(run(second, "").status, 1);
  assert.equal(heads().development, first);

  push(side, "development");
  assert.notEqual(run(second).status, 0);
  assert.equal(heads().development, side);
});
