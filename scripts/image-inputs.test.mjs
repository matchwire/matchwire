import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { makeRe } from "minimatch";
import { parse as parseYaml } from "yaml";
import {
  EE_PEERS,
  EVERY_JOB,
  IMAGES,
  ignoreFileOf,
  inputsOf,
  reached,
  renderIgnoreFile,
  SELECTIONS,
} from "./image-inputs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(REPO_ROOT, path), "utf8");

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
  .split("\0")
  .filter((file) => file !== "");

/** Workspace package name → directory, from every tracked `apps/*` and `packages/*` manifest. */
function workspaceDirs() {
  const dirs = new Map();
  for (const file of tracked) {
    if (!/^(?:apps|packages)\/[^/]+\/package\.json$/.test(file)) continue;
    dirs.set(JSON.parse(read(file)).name, dirname(file));
  }
  return dirs;
}

/** The directories `start`'s `workspace:` dependencies reach, to the end, with `start` itself. */
function closureFrom(start) {
  const dirs = workspaceDirs();
  const seen = new Set([start]);
  for (const dir of seen) {
    const manifest = JSON.parse(read(`${dir}/package.json`));
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, range] of Object.entries(manifest[field] ?? {})) {
        if (typeof range !== "string" || !range.startsWith("workspace:")) continue;
        const target = dirs.get(name);
        assert.ok(target, `${dir}/package.json names ${name}, which no workspace manifest carries`);
        seen.add(target);
      }
    }
  }
  return seen;
}

/** The directories `appDir`'s `workspace:` dependencies reach, without the app's own. */
function closureOf(appDir) {
  const seen = closureFrom(appDir);
  seen.delete(appDir);
  return [...seen].sort();
}

/**
 * The packages an EE build of `appDir` builds beyond the app's closure: the
 * closure of every `packages/*` the private EE imports (an app it names is
 * skipped by the peers' filter, scripts/ee-peer-build-filters.mjs).
 */
function eePeersOf(appDir) {
  const dirs = workspaceDirs();
  const own = closureFrom(appDir);
  const out = new Set();
  for (const name of Object.keys(JSON.parse(read("scripts/ee-consumed-api.json")))) {
    const dir = dirs.get(name);
    assert.ok(
      dir,
      `scripts/ee-consumed-api.json names ${name}, which no workspace manifest carries`,
    );
    if (!dir.startsWith("packages/")) continue;
    for (const reached of closureFrom(dir)) if (!own.has(reached)) out.add(reached);
  }
  return [...out].sort();
}

test("each generated ignore file is what the table writes today", () => {
  const rootIgnore = read(".dockerignore");
  for (const image of Object.keys(IMAGES)) {
    assert.equal(
      read(ignoreFileOf(image)),
      renderIgnoreFile(image, rootIgnore),
      `${ignoreFileOf(image)} differs from scripts/image-inputs.mjs — run \`node scripts/image-inputs.mjs --write\``,
    );
  }
});

test("each image's packages are its app's workspace closure, no more and no fewer", () => {
  for (const [image, { app, packages }] of Object.entries(IMAGES)) {
    assert.deepEqual(
      [...packages].sort(),
      closureOf(app),
      `${image}: the packages in scripts/image-inputs.mjs are not the workspace closure of ${app}`,
    );
  }
});

test("an image that runs the EE peers' build holds the EE's packages beyond its closure, and no other image holds any", () => {
  for (const [image, { app, eePeers, reads }] of Object.entries(IMAGES)) {
    assert.deepEqual(
      [...eePeers].sort(),
      reads.includes(EE_PEERS) ? eePeersOf(app) : [],
      `${image}: eePeers in scripts/image-inputs.mjs`,
    );
  }
});

test("every path the table names is tracked, and the three Dockerfiles are the images'", () => {
  for (const image of Object.keys(IMAGES)) {
    for (const path of inputsOf(image)) {
      const pattern = new RegExp(`^${path.replaceAll(".", "\\.").replaceAll("*", "[^/]+")}(?:/|$)`);
      assert.ok(
        tracked.some((file) => pattern.test(file)),
        `${image}: ${path} matches no tracked file`,
      );
    }
    assert.ok(tracked.includes(IMAGES[image].dockerfile), IMAGES[image].dockerfile);
  }
});

// --- the selection (docker.yml's `select`) ----------------------------------

const ALL = ["web", "backend", "docs", "compose"];

test("a changed path reaches the images whose list holds it, and compose by docker/", () => {
  const rows = [
    ["apps/web/app/root.tsx", ["web"]],
    ["apps/backend/src/server.ts", ["backend"]],
    ["apps/docs/content/docs/en/index.mdx", ["docs"]],
    ["packages/db/src/index.ts", ["web", "backend"]],
    ["packages/evals/src/quality-writer.ts", ["backend"]],
    ["packages/mcp/src/server.ts", ["web", "backend"]],
    ["packages/mcp/contracts/tools/list_jobs.json", ["web", "backend", "docs"]],
    ["packages/schema/src/boundary/indexnow.ts", ["web", "backend", "docs"]],
    ["packages/schema/contracts/job.json", ["web", "backend", "docs"]],
    ["scripts/db-migrate.mjs", ["backend"]],
    ["scripts/ee-peer-build-filters.mjs", ["web", "backend"]],
    ["pnpm-lock.yaml", ["web", "backend", "docs"]],
    ["package.json", ["web", "backend", "docs"]],
    ["packages/harness/package.json", ["web", "backend", "docs"]],
    ["apps/web-e2e/package.json", ["web", "backend", "docs"]],
    [".github/workflows/docker.yml", ALL],
    ["scripts/check-image-residue.mjs", ALL],
    ["scripts/image-inputs.mjs", ALL],
    [".dockerignore", ALL],
    ["docker/compose.yaml", ["compose"]],
    ["docker/.env.example", ["compose"]],
    ["docker/Dockerfile", ["web"]],
    ["docker/Dockerfile.dockerignore", ["web"]],
    ["apps/backend/Dockerfile.dockerignore", ["backend"]],
    ["specs/docker-image-jobs-by-change.md", []],
    ["packages/harness/src/watch-pr.mjs", []],
    ["apps/web-e2e/tests/home.spec.ts", []],
    ["mise.toml", []],
    ["apps/webby/x.ts", []],
  ];
  for (const [path, want] of rows) assert.deepEqual(reached(path), want, path);
});

test("the job outputs carry the reached images' matrix entries; residue gets the EE-argument images", () => {
  const { build, apps, compose } = SELECTIONS.pull_request(["docs", "compose"]);
  assert.deepEqual(build, [{ name: "docs", dockerfile: "apps/docs/Dockerfile", verify: false }]);
  assert.deepEqual(apps, []);
  assert.equal(compose, true);
  assert.deepEqual(
    SELECTIONS.pull_request(ALL).apps.map(({ name }) => name),
    ["web", "backend"],
  );
});

const WORKFLOW_PATH = ".github/workflows/docker.yml";
const workflow = parseYaml(read(WORKFLOW_PATH));

test("docker.yml: every job but select needs it, and takes its matrix or its condition from select's outputs alone", () => {
  const { select, build, residue, ee, "compose-config": compose, ...rest } = workflow.jobs;
  assert.deepEqual(Object.keys(rest), [], "no job outside the five");
  assert.equal(select.needs, undefined);
  assert.equal(select.if, undefined, "select always runs");
  const release = "github.head_ref != 'release-please--branches--main--components--matchwire'";
  for (const [job, output, condition] of [
    [build, "build", release],
    [residue, "apps", release],
    // `select` names no image for `ee` on a pull request (ADR-0209 rule 6).
    [ee, "ee", undefined],
  ]) {
    assert.equal(job.needs, "select");
    assert.equal(
      job.if,
      [`needs.select.outputs.${output} != '[]'`, condition].filter(Boolean).join(" && "),
    );
    assert.deepEqual(job.strategy.matrix, {
      include: `\${{ fromJSON(needs.select.outputs.${output}) }}`,
    });
  }
  assert.equal(compose.needs, "select");
  assert.equal(compose.if, "needs.select.outputs.compose == 'true'");
  assert.deepEqual(
    select.outputs,
    Object.fromEntries(
      Object.keys(SELECTIONS.push([])).map((key) => [key, `\${{ steps.select.outputs.${key} }}`]),
    ),
    "each output of the job is the step's output of that name",
  );
  assert.equal(
    select.steps[0].with["fetch-depth"],
    "${{ github.event_name == 'push' && 50 || 2 }}",
    "the merge commit and its first parent, or the commits of a push to main",
  );
  assert.deepEqual(ee.environment, { name: "ee-build", deployment: false });
  assert.deepEqual(ee.permissions, { contents: "read" });
});

const PULL_REQUEST = { event_name: "pull_request", event: {} };
const MANUAL = { event_name: "workflow_dispatch", event: {} };
const pushToMain = (before) => ({ event_name: "push", event: { before } });

/** A step's `env` as GitHub fills it from `github`; it holds bare context paths alone. */
const filledEnv = (env, github) =>
  Object.fromEntries(
    Object.entries(env).map(([name, value]) => {
      const path = /^\$\{\{ github((?:\.[a-z_]+)+) \}\}$/.exec(value)?.[1];
      assert.ok(path, `${name} is not a bare github path: ${value}`);
      const found = path
        .slice(1)
        .split(".")
        .reduce((scope, key) => scope?.[key], github);
      return [name, String(found ?? "")];
    }),
  );

/** Runs select's own step in `cwd` for a run whose context is `github`, and returns what it wrote to GITHUB_OUTPUT. */
function runSelect(t, cwd, github, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "image-inputs-select-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  writeFileSync(output, "");
  const step = workflow.jobs.select.steps.find(({ id }) => id === "select");
  const run = spawnSync("bash", ["-c", step.run], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env, ...filledEnv(step.env, github), GITHUB_OUTPUT: output },
  });
  assert.equal(run.status, 0, run.stderr);
  return readFileSync(output, "utf8");
}

/** The images (and whether compose) each job gets from what select's step wrote. */
function jobsOf(text) {
  const outputs = Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), JSON.parse(line.slice(at + 1))];
      }),
  );
  const { build, apps, compose, ee, ...rest } = outputs;
  assert.deepEqual(rest, {}, "no output outside the four");
  const names = (entries) => entries.map(({ name }) => name);
  return { build: names(build), apps: names(apps), compose, ee: names(ee) };
}

const APPS = ["web", "backend"];
const NO_JOB = { build: [], apps: [], compose: false, ee: [] };
const EVERY_IMAGE_JOB = { build: [...APPS, "docs"], apps: APPS, compose: true, ee: [] };

test("select's step: by hand every job starts, ee with both app images", (t) => {
  assert.deepEqual(jobsOf(runSelect(t, REPO_ROOT, MANUAL)), {
    ...EVERY_IMAGE_JOB,
    ee: APPS,
  });
});

test("select's step: a diff that cannot be read starts every job but ee on a pull request, and ee alone with both app images on main", (t) => {
  const noRepository = { GIT_DIR: join(tmpdir(), "no-such-git-dir") };
  assert.deepEqual(jobsOf(runSelect(t, REPO_ROOT, PULL_REQUEST, noRepository)), EVERY_IMAGE_JOB);
  // The base a first push of a branch carries, and one the checkout lacks.
  for (const before of ["0".repeat(40), "1".repeat(40)]) {
    assert.deepEqual(jobsOf(runSelect(t, REPO_ROOT, pushToMain(before))), { ...NO_JOB, ee: APPS });
  }
});

test("--select waits for a list that arrives in parts", async () => {
  const run = spawn(process.execPath, ["scripts/image-inputs.mjs", "--select", "pull_request"], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = new Promise((resolve) => run.on("close", resolve));
  let output = "";
  run.stdout.on("data", (chunk) => {
    output += chunk;
  });
  run.stdin.on("error", () => {}); // a reader that gave up is judged by its exit code
  await sleep(500);
  run.stdin.write("prd/README.md\n");
  await sleep(100);
  run.stdin.end("apps/docs/package.json\n");
  assert.equal(await closed, 0);
  assert.ok(jobsOf(output).build.includes("docs"));
});

/** A repository that holds the script alone, in one commit, and a `git` that runs in it. */
function scratchRepository(t) {
  const repo = mkdtempSync(join(tmpdir(), "image-inputs-repo-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
    });
  mkdirSync(join(repo, "scripts"));
  copyFileSync(join(REPO_ROOT, "scripts/image-inputs.mjs"), join(repo, "scripts/image-inputs.mjs"));
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { repo, git };
}

test("select's step: on a push to main, ee alone starts, for the app images any commit of the push reaches", (t) => {
  const { repo, git } = scratchRepository(t);
  const commit = (path) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "");
    git("add", ".");
    git("commit", "-q", "-m", path);
    return git("rev-parse", "HEAD").trim();
  };
  const before = git("rev-parse", "HEAD").trim();
  const first = commit("apps/web/root.tsx");
  const second = commit("specs/note.md");
  assert.deepEqual(jobsOf(runSelect(t, repo, pushToMain(before))), { ...NO_JOB, ee: ["web"] });
  assert.deepEqual(jobsOf(runSelect(t, repo, pushToMain(first))), NO_JOB);
  commit("apps/docs/index.mdx");
  assert.deepEqual(jobsOf(runSelect(t, repo, pushToMain(second))), NO_JOB, "docs takes no edition");
});

test("select's step: on a pull request, the merge commit's diff against its first parent chooses, a moved file by both its names, a non-ASCII one as written", (t) => {
  const { repo, git } = scratchRepository(t);
  mkdirSync(join(repo, "apps/web"), { recursive: true });
  writeFileSync(join(repo, "apps/web/root.tsx"), "export const root = 'the web app';\n".repeat(20));
  git("add", ".");
  git("commit", "-q", "-m", "change");
  assert.deepEqual(jobsOf(runSelect(t, repo, PULL_REQUEST)), {
    ...NO_JOB,
    build: ["web"],
    apps: ["web"],
  });
  // Moved out of every list: git's default diff names only `specs/root.tsx`.
  mkdirSync(join(repo, "specs"));
  git("mv", "apps/web/root.tsx", "specs/root.tsx");
  git("commit", "-q", "-m", "move");
  assert.deepEqual(jobsOf(runSelect(t, repo, PULL_REQUEST)), {
    ...NO_JOB,
    build: ["web"],
    apps: ["web"],
  });
  // A non-ASCII name: git's default quotes it, and the quoted name is on no list.
  mkdirSync(join(repo, "apps/backend"));
  writeFileSync(join(repo, "apps/backend/résumé.ts"), "");
  git("add", ".");
  git("commit", "-q", "-m", "name");
  assert.deepEqual(jobsOf(runSelect(t, repo, PULL_REQUEST)), {
    ...NO_JOB,
    build: ["backend"],
    apps: ["backend"],
  });
});

// --- the workflow's `paths` -------------------------------------------------

test("docker.yml's paths are the union of the lists: every tracked file that reaches a job matches one, and every one matches such a file", () => {
  const patterns = workflow.on.pull_request.paths;
  const compiled = new Map(patterns.map((pattern) => [pattern, makeRe(pattern, { dot: true })]));
  const hit = (file, pattern) => compiled.get(pattern).test(file);
  const reaching = tracked.filter((file) => reached(file).length > 0);
  const missed = reaching.filter((file) => !patterns.some((pattern) => hit(file, pattern)));
  assert.deepEqual(missed, [], "tracked files that reach a job but start no docker image run");
  const idle = patterns.filter((pattern) => !reaching.some((file) => hit(file, pattern)));
  assert.deepEqual(idle, [], "paths that start a run no image's list asks for");
  for (const path of [...EVERY_JOB, ...Object.values(IMAGES).map(({ dockerfile }) => dockerfile)]) {
    assert.ok(
      patterns.some((pattern) => hit(path, pattern)),
      path,
    );
  }
});
