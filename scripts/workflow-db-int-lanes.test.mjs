import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// A required job can pass even after a package disappears from its command list.
const CI_WORKFLOW = ".github/workflows/ci.yml";
const JOB = "db-int";
const WORKSPACE_DIRS = ["apps", "packages"];

// The one spelling the job runs a package's integration suite with. Anything
// after the filter is read as an argument, and the job passes none.
const TEST_INT_STEP = /^pnpm turbo run test:int --filter=(\S+)(?: (\S.*))?$/;
const testIntOf = (packageName) => `pnpm turbo run test:int --filter=${packageName}`;

const SETUP_ACTION = "./.github/actions/setup";
// The job saves its suites' results under its own name, and the daily run
// hands the setup action no prefix, which restores nothing.
const CACHE_KEY = `\${{ github.event_name != 'schedule' && 'turbo-${JOB}' || '' }}`;
// The daily run executes every task again, and every other run replays.
const FORCE = "${{ github.event_name == 'schedule' }}";

// Every key the job and its steps are written with. Anything else is red by
// name: an `if`, a `needs` or a `continue-on-error` on the job, a `strategy`, a
// `shell` on a step or a workflow's `defaults` can each skip or forgive the
// required row, or end it green having run nothing. A step's `if` only tells
// the release PR's head from every other.
const JOB_KEYS = ["runs-on", "timeout-minutes", "services", "env", "steps"];
const STEP_KEYS = ["name", "uses", "with", "if", "env", "run"];
const RELEASE_HEAD_SKIP =
  "github.head_ref != 'release-please--branches--main--components--matchwire'";
const RELEASE_HEAD_ONLY = RELEASE_HEAD_SKIP.replace("!=", "==");
// The two steps that run on every head, the release PR's included: the
// checkout and the action that gives up the throwaway database's durability.
// Every other step carries one of the two conditions above, so a step that
// loses its condition runs on the release PR's head and is red here.
const UNCONDITIONED_STEP = (step) =>
  (typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@")) ||
  step?.uses === "./.github/actions/ephemeral-db";

function readWorkflow() {
  return parseYaml(readFileSync(join(REPO_ROOT, CI_WORKFLOW), "utf8"));
}

/** Names of every workspace package whose manifest has a `test:int` script. */
function packagesWithTestInt() {
  const names = [];
  for (const dir of WORKSPACE_DIRS) {
    for (const entry of readdirSync(join(REPO_ROOT, dir), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(REPO_ROOT, dir, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (typeof manifest.scripts?.["test:int"] === "string") names.push(manifest.name);
    }
  }
  return names.sort();
}

/** What a step is, for a line: its `run:` text or its `uses:`. */
const stepLabel = (step) =>
  typeof step?.run === "string" ? JSON.stringify(step.run.trim().split("\n")[0]) : step?.uses;

/** Every way `doc`'s integration job disagrees with itself or `packages`. */
function violations(doc, packages) {
  const found = [];
  const jobs = doc?.jobs ?? {};
  // One run a day, at a fixed minute and hour.
  const crons = (doc?.on?.schedule ?? []).map((each) => each.cron);
  if (crons.length !== 1 || !/^\d+ \d+ \* \* \*$/.test(crons[0])) {
    found.push(`the daily run is scheduled by [${crons}]`);
  }
  if (doc?.defaults !== undefined) found.push("the workflow carries `defaults`");
  const job = jobs[JOB];
  if (job === undefined) found.push(`no \`${JOB}\` job`);

  const ranBy = new Map();
  for (const [name, each] of Object.entries(jobs)) {
    for (const step of each?.steps ?? []) {
      if (typeof step?.run !== "string" || !step.run.includes("test:int")) continue;
      const run = step.run.trim();
      if (name !== JOB) {
        found.push(`${name}: runs test:int outside the \`${JOB}\` job`);
        continue;
      }
      const match = TEST_INT_STEP.exec(run);
      if (!match) {
        found.push(`${name}: unreadable test:int step ${JSON.stringify(run)}`);
        continue;
      }
      const [, packageName, argument] = match;
      ranBy.set(packageName, (ranBy.get(packageName) ?? 0) + 1);
      if (step.if !== RELEASE_HEAD_SKIP) {
        found.push(`${name}: the ${packageName} step runs on ${JSON.stringify(step.if)}`);
      }
      if (argument !== undefined) {
        found.push(`${name}: ${packageName} is passed ${JSON.stringify(argument)}`);
      }
    }
  }

  if (job !== undefined) {
    for (const key of Object.keys(job ?? {})) {
      if (!JOB_KEYS.includes(key)) found.push(`${JOB}: the job carries \`${key}\``);
    }
    const steps = job?.steps ?? [];
    for (const step of steps) {
      for (const key of Object.keys(step ?? {})) {
        if (!STEP_KEYS.includes(key)) {
          found.push(`${JOB}: the step ${stepLabel(step)} carries \`${key}\``);
        }
      }
      if (UNCONDITIONED_STEP(step)) {
        if (step.if !== undefined) {
          found.push(`${JOB}: the step ${stepLabel(step)} runs on ${JSON.stringify(step.if)}`);
        }
      } else if (step?.if !== RELEASE_HEAD_SKIP && step?.if !== RELEASE_HEAD_ONLY) {
        found.push(`${JOB}: the step ${stepLabel(step)} runs on ${JSON.stringify(step?.if)}`);
      }
    }
    // The release PR's head has one judge, a step that runs there alone. A lost
    // judge, or a second one, is green over nothing or judged twice.
    const judges = steps.filter((step) => step?.if === RELEASE_HEAD_ONLY);
    if (judges.length !== 1 || typeof judges[0].run !== "string") {
      found.push(`${JOB}: the release PR's head is judged by [${judges.map(stepLabel)}]`);
    }
    const caches = steps
      .filter((step) => step?.uses === SETUP_ACTION)
      .map((step) => [step.if, step.with?.["turbo-cache-key"], step.with?.["turbo-cache-save"]]);
    if (JSON.stringify(caches) !== JSON.stringify([[RELEASE_HEAD_SKIP, CACHE_KEY, "true"]])) {
      found.push(`${JOB}: its turbo cache is ${JSON.stringify(caches)}`);
    }
    if (job?.env?.TURBO_FORCE !== FORCE) {
      found.push(`${JOB}: TURBO_FORCE is ${JSON.stringify(job?.env?.TURBO_FORCE)}`);
    }
  }

  for (const packageName of packages) {
    const times = ranBy.get(packageName) ?? 0;
    if (times !== 1) found.push(`${packageName} runs ${times} times in \`${JOB}\`, not once`);
  }
  for (const packageName of ranBy.keys()) {
    if (!packages.includes(packageName)) {
      found.push(`${packageName} is run by \`${JOB}\` but has no test:int script`);
    }
  }
  return found;
}

const packages = packagesWithTestInt();

/** A fresh parse with `mutate` applied — the planted copies never touch the file. */
function planted(mutate) {
  const doc = readWorkflow();
  mutate(doc.jobs, doc);
  return violations(doc, packages);
}

const suiteStep = (jobs, packageName) =>
  jobs[JOB].steps.find((step) => step.run === testIntOf(packageName));

test("the db-int job and the packages agree", () => {
  assert.ok(packages.length > 0, "no workspace package has a test:int script");
  assert.deepEqual(violations(readWorkflow(), packages), []);
});

test("a package the job does not run is red", () => {
  const found = planted((jobs) => {
    jobs[JOB].steps = jobs[JOB].steps.filter((step) => step.run !== testIntOf("@matchwire/mcp"));
  });
  assert.deepEqual(found, ["@matchwire/mcp runs 0 times in `db-int`, not once"]);
});

test("a package run twice is red", () => {
  const found = planted((jobs) => {
    jobs[JOB].steps.push({ ...suiteStep(jobs, "@matchwire/backend") });
  });
  assert.deepEqual(found, ["@matchwire/backend runs 2 times in `db-int`, not once"]);
});

test("a job split by a strategy, or a suite given an argument, is red", () => {
  const split = planted((jobs) => {
    jobs[JOB].strategy = { "fail-fast": false, matrix: { shard: [1, 2] } };
  });
  assert.deepEqual(split, ["db-int: the job carries `strategy`"]);
  const sliced = planted((jobs) => {
    const step = suiteStep(jobs, "@matchwire/web");
    step.run = `${step.run} --shard=1/2`;
  });
  assert.deepEqual(sliced, ['db-int: @matchwire/web is passed "--shard=1/2"']);
});

test("a suite step or a job that can end green without judging is red", () => {
  const skippedStep = planted((jobs) => {
    suiteStep(jobs, "@matchwire/db").if = "github.event_name == 'push'";
  });
  assert.deepEqual(skippedStep, [
    `db-int: the @matchwire/db step runs on "github.event_name == 'push'"`,
    `db-int: the step "${testIntOf("@matchwire/db")}" runs on "github.event_name == 'push'"`,
  ]);
  const forgivenStep = planted((jobs) => {
    suiteStep(jobs, "@matchwire/web")["continue-on-error"] = true;
  });
  assert.deepEqual(forgivenStep, [
    `db-int: the step "${testIntOf("@matchwire/web")}" carries \`continue-on-error\``,
  ]);
  const forgivenJob = planted((jobs) => {
    jobs[JOB]["continue-on-error"] = true;
  });
  assert.deepEqual(forgivenJob, ["db-int: the job carries `continue-on-error`"]);
  // A job-level `if` turns the required row skipped, which GitHub counts as
  // green, on every head it names — the release PR's included.
  const skippedJob = planted((jobs) => {
    jobs[JOB].if = RELEASE_HEAD_SKIP;
  });
  assert.deepEqual(skippedJob, ["db-int: the job carries `if`"]);
  // A job that waits on another is skipped wherever that one is skipped or
  // red, `vrt` on the release PR's head and the daily run among them.
  const waiting = planted((jobs) => {
    jobs[JOB].needs = ["vrt"];
  });
  assert.deepEqual(waiting, ["db-int: the job carries `needs`"]);
});

test("a shell that runs nothing, on a step or for the whole workflow, is red", () => {
  const onStep = planted((jobs) => {
    suiteStep(jobs, "@matchwire/backend").shell = "true {0}";
  });
  assert.deepEqual(onStep, [
    `db-int: the step "${testIntOf("@matchwire/backend")}" carries \`shell\``,
  ]);
  const onJob = planted((jobs) => {
    jobs[JOB].defaults = { run: { shell: "true {0}" } };
  });
  assert.deepEqual(onJob, ["db-int: the job carries `defaults`"]);
  const onWorkflow = planted((_jobs, doc) => {
    doc.defaults = { run: { shell: "true {0}" } };
  });
  assert.deepEqual(onWorkflow, ["the workflow carries `defaults`"]);
});

test("a suite step that runs on the release PR's head as well is red", () => {
  const found = planted((jobs) => {
    delete suiteStep(jobs, "@matchwire/rag").if;
  });
  assert.deepEqual(found, [
    "db-int: the @matchwire/rag step runs on undefined",
    'db-int: the step "pnpm turbo run test:int --filter=@matchwire/rag" runs on undefined',
  ]);
});
test("a step that is no suite and runs on the release PR's head as well is red", () => {
  const found = planted((jobs) => {
    const docs = jobs[JOB].steps.find((step) =>
      String(step.name).startsWith("docs/db must match the schema"),
    );
    delete docs.if;
  });
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0], /^db-int: the step .+ runs on undefined$/);
});
test("the checkout or the durability action that runs on a condition is red", () => {
  const found = planted((jobs) => {
    const checkout = jobs[JOB].steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    checkout.if = RELEASE_HEAD_SKIP;
  });
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0], /^db-int: the step actions\/checkout@\S+ runs on /);
});

test("a release PR's head that nothing judges, or that two steps judge, is red", () => {
  const judge = (jobs) => jobs[JOB].steps.find((step) => step.if === RELEASE_HEAD_ONLY);
  const unguarded = planted((jobs) => {
    delete judge(jobs).if;
  });
  assert.equal(unguarded.length, 2, unguarded.join("\n"));
  assert.match(unguarded[0], /^db-int: the step .+ runs on undefined$/);
  assert.match(unguarded[1], /^db-int: the release PR's head is judged by \[\]$/);
  const twice = planted((jobs) => {
    jobs[JOB].steps.push({ ...judge(jobs) });
  });
  assert.equal(twice.length, 1, twice.join("\n"));
  assert.match(twice[0], /^db-int: the release PR's head is judged by \[.+,.+\]$/);
});

test("test:int outside the job, where the required row cannot see it, is red", () => {
  const found = planted((jobs) => {
    jobs.check.steps.push({ run: testIntOf("@matchwire/rag") });
  });
  assert.deepEqual(found, ["check: runs test:int outside the `db-int` job"]);
});

test("a suite run outside turbo's one spelling is red", () => {
  const found = planted((jobs) => {
    suiteStep(jobs, "@matchwire/rag").run = "pnpm --filter @matchwire/rag test:int";
  });
  assert.deepEqual(found, [
    'db-int: unreadable test:int step "pnpm --filter @matchwire/rag test:int"',
    "@matchwire/rag runs 0 times in `db-int`, not once",
  ]);
});

test("a job that replays on the daily run, or a day without that run, is red", () => {
  const replaying = planted((jobs) => {
    const setup = jobs[JOB].steps.find((step) => step.uses === SETUP_ACTION);
    setup.with["turbo-cache-key"] = "turbo-db-int";
  });
  assert.deepEqual(replaying, [
    `db-int: its turbo cache is [["${RELEASE_HEAD_SKIP}","turbo-db-int","true"]]`,
  ]);
  const unforced = planted((jobs) => {
    delete jobs[JOB].env.TURBO_FORCE;
  });
  assert.deepEqual(unforced, ["db-int: TURBO_FORCE is undefined"]);
  const forcedAlways = planted((jobs) => {
    jobs[JOB].env.TURBO_FORCE = "true";
  });
  assert.deepEqual(forcedAlways, ['db-int: TURBO_FORCE is "true"']);
  const unscheduled = planted((_jobs, doc) => {
    delete doc.on.schedule;
  });
  assert.deepEqual(unscheduled, ["the daily run is scheduled by []"]);
});

/** Runs the judge's own script on a merge whose release side is `edit` of the bump from 0.8.1 to 0.9.0. */
function judged(edit = (files) => files) {
  const step = readWorkflow().jobs[JOB].steps.find((each) => each.if === RELEASE_HEAD_ONLY);
  const filesAt = (version) => ({
    ".release-please-manifest.json": `{\n  ".": "${version}"\n}\n`,
    "CHANGELOG.md": `# ${version}\n`,
    "docker/.env.example": `# MW_IMAGE_TAG=v${version} # x-release-please-version\n`,
    "docker/compose.yaml": `image: web:v${version} # x-release-please-version\n`,
    "package.json": `{\n  "version": "${version}",\n  "devDependencies": {\n    "a": "^0.8.15",\n    "b": "0.8.1"\n  }\n}\n`,
    "packages/mcp/release-version.json": `{\n  "version": "${version}"\n}\n`,
  });
  const dir = mkdtempSync(join(tmpdir(), "mw-release-judge-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    const commit = (files) => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
      git("add", "-A");
      git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "x");
    };
    git("init", "-q");
    commit(filesAt("0.8.1"));
    commit(edit(filesAt("0.9.0")));
    return spawnSync("bash", ["-c", step.run], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, BASE_REF: "main", RUNNER_TEMP: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the judge passes a bump when a dependency's range holds the old version's digits", () => {
  const { status, stdout, stderr } = judged();
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, /^version only: 0\.8\.1 -> 0\.9\.0$/m);
});

test("the judge refuses a release PR that also moves a dependency or leaves a version behind", () => {
  const moved = judged((files) => ({
    ...files,
    "package.json": files["package.json"].replace('"b": "0.8.1"', '"b": "0.9.0"'),
  }));
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /package\.json differs from 0\.8\.1 replaced by 0\.9\.0/);
  const left = judged((files) => ({
    ...files,
    "docker/compose.yaml": files["docker/compose.yaml"].replace("0.9.0", "0.8.1"),
  }));
  assert.equal(left.status, 1);
  assert.match(left.stdout, /not a version-only change/);
});
