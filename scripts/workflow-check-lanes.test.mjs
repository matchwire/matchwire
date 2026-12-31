import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { gitFixtureEnv } from "../packages/harness/src/git-fixture-env.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// `check` is one required context over several runner jobs: the lanes
// `check-*`, the visual regression job `vrt` and the harness lane `harness`,
// joined by the fan-in job `check`. Each of these can drift without any job
// going red, and each one silently stops a gate from judging the merge:
//   - a lane the fan-in does not `needs` runs, fails and blocks nothing, and
//     a `vrt` or `harness` it does not `needs` is red on a head whose `check`
//     is green;
//   - a fan-in that passes a `vrt` or `harness` that failed or was cancelled
//     lets that head merge, and one that refuses a skipped one stops the runs
//     where the job's own `if` skips it;
//   - a harness lane that skips its suites on a pull request that touches them,
//     or on a diff it could not read, is green having judged nothing;
//   - a fan-in without `!cancelled()` is skipped when a lane fails, and the
//     merge gate counts a skipped row as green; with `always()` it turns a
//     superseded run's cancellation into a failure nothing forgives;
//   - a lane or a step that is conditional or forgiven (`if`,
//     `continue-on-error`) reports green without having judged anything;
//   - a leg of the root `test` script that no lane runs is never run in CI,
//     and a package the fan-out excludes and no lane picks up is never tested;
//   - a sweep that runs `test` without `test:release`, or the reverse, leaves
//     the tests whose result depends on a file a release commit writes
//     (`*.release.test.*`, excluded from the unit lane by name) unrun for the
//     packages it sweeps (ADR-0062);
//   - a guard dropped from the rest lane, or moved behind the build it
//     reads, stops gating;
//   - a key the walk does not know (`shell`, `working-directory`, `defaults`,
//     `container`, an `env` on a lane's step) can make a command something
//     other than what its text says;
//   - two lanes saving the turbo cache under one prefix race for one key, and
//     the later save is refused (ADR-0062).
// Read through the YAML parser, by job key and by the `run:` text — never by
// step name or position in the file. The fan-in's script is run, not read.
const CI_WORKFLOW = ".github/workflows/ci.yml";
const FAN_IN = "check";
const LANE_PREFIX = "check-";
const REST_LANE = "check-rest";
// The jobs the fan-in waits for that are no lane: their own `if` may skip them.
const VRT_JOB = "vrt";
const HARNESS_JOB = "harness";
const WORKSPACE_DIRS = ["apps", "packages"];
const FAN_IN_IF = "${{ !cancelled() }}";
const FAN_IN_RESULTS = "${{ join(needs.*.result, ' ') }}";
const FAN_IN_VRT_RESULT = "${{ needs.vrt.result }}";
const FAN_IN_HARNESS_RESULT = "${{ needs.harness.result }}";

const BROWSER_INSTALL = "pnpm --filter @matchwire/web-e2e exec playwright install chromium";
const STATIC_PNPM_STEPS = [
  "pnpm lint",
  "pnpm format:check",
  "pnpm readmes:check",
  "pnpm design:check",
  "pnpm space-y:check",
  "pnpm brand:check",
  "pnpm i18n:check",
  "pnpm specs:check",
  "pnpm dates:check",
  "pnpm strings:check",
  "pnpm railway:check",
  "pnpm agents:check",
  "pnpm llms:check",
  "pnpm typecheck",
  "pnpm build",
  "pnpm payload:check",
];

// The two spellings a leg of the root `test` script has, in the manifest
// (`turbo …`) and in a lane (`pnpm turbo …`): a turbo sweep selected by whole
// package names, kept or excluded, and a plain command. A sweep names both
// tasks, `test` then `test:release`, and nothing else: one without the other
// is refused. Any other filter grammar (`...name`, a path, `--affected`) is
// refused rather than guessed.
const TURBO_TEST = /^(?:pnpm )?turbo run test test:release((?: --filter=!?@[\w/-]+)+)$/;
// An integration suite's step, `test:int` over one package and nothing more,
// is no leg of the root script: `workflow-db-int-lanes.test.mjs` holds it.
const MENTIONS_TEST_LEG = /turbo run (?!test:int --filter=\S+$)test\b|test-lanes\.mjs/;

// Keys that let a step or a job end green without having run or passed.
const SILENCING_KEYS = ["if", "continue-on-error"];

// Every key a lane, the fan-in and their steps are written with. Anything
// else is refused by name rather than understood: the walk reads a command by
// its text, and a key it does not know can change what that text runs.
const WORKFLOW_KEYS = ["name", "on", "permissions", "concurrency", "jobs"];
const LANE_KEYS = ["runs-on", "timeout-minutes", "steps"];
const LANE_STEP_KEYS = ["name", "run", "uses", "with"];
const FAN_IN_KEYS = ["needs", "if", "runs-on", "timeout-minutes", "steps"];
const FAN_IN_STEP_KEYS = ["name", "env", "run"];
const SETUP_ACTION = "./.github/actions/setup";
// The prefix the build-only jobs restore from: the rest lane's.
const PLAIN_TURBO_PREFIX = "turbo";

function unknownKeys(value, known) {
  return Object.keys(value ?? {}).filter((key) => !known.includes(key));
}

function readWorkflow() {
  return parseYaml(readFileSync(join(REPO_ROOT, CI_WORKFLOW), "utf8"));
}

function rootScripts() {
  return JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
}

/** Names of every workspace package whose manifest has a `test` script. */
function packagesWithTest() {
  const names = [];
  for (const dir of WORKSPACE_DIRS) {
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(REPO_ROOT, dir, entry.name, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (typeof manifest.scripts?.test === "string") names.push(manifest.name);
    }
  }
  return names.sort();
}

/** The packages one turbo sweep runs, or `undefined` for a plain command. */
function swept(command, packages) {
  const match = TURBO_TEST.exec(command);
  if (!match) return undefined;
  const filters = match[1].trim().split(" ");
  const kept = filters.filter((each) => !each.startsWith("--filter=!"));
  const dropped = filters
    .filter((each) => each.startsWith("--filter=!"))
    .map((each) => each.slice("--filter=!".length));
  // turbo reads a filter list with any kept name as "these, less the excluded".
  const base = kept.length > 0 ? kept.map((each) => each.slice("--filter=".length)) : packages;
  return base.filter((name) => !dropped.includes(name));
}

/** Every way `doc`'s check lanes disagree with themselves or the root scripts. */
function violations(doc, scripts, packages) {
  const found = [];
  const jobs = doc?.jobs ?? {};
  // A workflow-level `defaults` or `env` reaches every lane without touching one.
  for (const key of unknownKeys(doc, WORKFLOW_KEYS)) found.push(`the workflow carries \`${key}\``);
  const lanes = Object.keys(jobs)
    .filter((name) => name.startsWith(LANE_PREFIX))
    .sort();
  const fanIn = jobs[FAN_IN];
  const needs = [...(fanIn?.needs ?? [])].sort();
  if (lanes.length === 0) found.push(`no \`${LANE_PREFIX}*\` job`);
  const awaited = [...lanes, VRT_JOB, HARNESS_JOB].sort();
  if (JSON.stringify(awaited) !== JSON.stringify(needs)) {
    found.push(
      `fan-in needs [${needs}] but the lanes, ${VRT_JOB} and ${HARNESS_JOB} are [${awaited}]`,
    );
  }
  if (fanIn?.if !== FAN_IN_IF) {
    found.push(`fan-in \`if\` is ${JSON.stringify(fanIn?.if)}, not ${FAN_IN_IF}`);
  }
  if (fanIn?.["continue-on-error"] !== undefined) found.push("fan-in carries `continue-on-error`");
  for (const key of unknownKeys(fanIn, [...FAN_IN_KEYS, "continue-on-error"])) {
    found.push(`fan-in carries \`${key}\``);
  }
  const fanInSteps = fanIn?.steps ?? [];
  if (fanInSteps.length !== 1 || typeof fanInSteps[0]?.run !== "string") {
    found.push("fan-in is not exactly one run step");
  } else {
    for (const key of SILENCING_KEYS) {
      if (fanInSteps[0][key] !== undefined) found.push(`fan-in: its step carries \`${key}\``);
    }
    for (const key of unknownKeys(fanInSteps[0], [...FAN_IN_STEP_KEYS, ...SILENCING_KEYS])) {
      found.push(`fan-in: its step carries \`${key}\``);
    }
    if (fanInSteps[0].env?.LANES !== FAN_IN_RESULTS) {
      found.push(`fan-in: LANES is ${JSON.stringify(fanInSteps[0].env?.LANES)}`);
    }
    if (fanInSteps[0].env?.VRT !== FAN_IN_VRT_RESULT) {
      found.push(`fan-in: VRT is ${JSON.stringify(fanInSteps[0].env?.VRT)}`);
    }
    if (fanInSteps[0].env?.HARNESS !== FAN_IN_HARNESS_RESULT) {
      found.push(`fan-in: HARNESS is ${JSON.stringify(fanInSteps[0].env?.HARNESS)}`);
    }
  }

  // The root `test` script's legs: turbo sweeps by the packages they run, the
  // rest by their text.
  const legs = String(scripts.test).split(" && ");
  const plainLegs = legs.filter((leg) => !TURBO_TEST.test(leg));
  for (const leg of plainLegs) {
    if (leg.includes("turbo")) found.push(`root test: unreadable leg ${JSON.stringify(leg)}`);
  }
  const rootRuns = new Map(packages.map((name) => [name, 0]));
  for (const leg of legs) {
    for (const name of swept(leg, packages) ?? []) rootRuns.set(name, rootRuns.get(name) + 1);
  }
  for (const [name, count] of rootRuns) {
    if (count !== 1) found.push(`root test: ${name} runs ${count} times, not exactly once`);
  }

  const ranBy = new Map();
  const plainRanBy = new Map();
  const savedUnder = new Map();
  for (const [name, job] of Object.entries(jobs)) {
    const isLane = name.startsWith(LANE_PREFIX);
    const steps = job?.steps ?? [];
    if (isLane) {
      for (const key of unknownKeys(job, LANE_KEYS)) {
        found.push(`${name}: the lane carries \`${key}\``);
      }
      const setups = steps.filter((step) => step?.uses === SETUP_ACTION);
      const prefix = setups[0]?.with?.["turbo-cache-key"];
      if (setups.length !== 1 || setups[0].with?.["turbo-cache-save"] !== "true" || !prefix) {
        found.push(`${name}: does not save the turbo cache through one setup step`);
      } else {
        savedUnder.set(prefix, [...(savedUnder.get(prefix) ?? []), name]);
      }
    }
    steps.forEach((step, index) => {
      if (isLane) {
        if (step["continue-on-error"] !== undefined) {
          found.push(`${name}: step ${index + 1} carries \`continue-on-error\``);
        }
        if (step.if !== undefined) {
          found.push(`${name}: step ${index + 1} carries \`if: ${step.if}\``);
        }
        for (const key of unknownKeys(step, [...LANE_STEP_KEYS, ...SILENCING_KEYS])) {
          found.push(`${name}: step ${index + 1} carries \`${key}\``);
        }
      }
      if (typeof step?.run !== "string") return;
      const run = step.run.trim();
      const packagesRun = swept(run, packages);
      const isPlainLeg = plainLegs.includes(run);
      if (packagesRun === undefined && !isPlainLeg) {
        if (MENTIONS_TEST_LEG.test(run)) {
          found.push(`${name}: unreadable test step ${JSON.stringify(run)}`);
        }
        return;
      }
      if (!isLane) {
        found.push(
          `${name}: runs a leg of the root test script outside the \`${LANE_PREFIX}*\` lanes`,
        );
        return;
      }
      if (isPlainLeg) plainRanBy.set(run, [...(plainRanBy.get(run) ?? []), name]);
      for (const each of packagesRun ?? []) ranBy.set(each, [...(ranBy.get(each) ?? []), name]);
    });
  }
  for (const packageName of packages) {
    const ranIn = ranBy.get(packageName) ?? [];
    if (ranIn.length !== 1) {
      found.push(`${packageName} runs in ${ranIn.length} lanes [${ranIn}], not exactly one`);
    }
  }
  for (const packageName of ranBy.keys()) {
    if (!packages.includes(packageName)) {
      found.push(`${packageName} is run by a lane but has no test script`);
    }
  }
  for (const leg of plainLegs) {
    const ranIn = plainRanBy.get(leg) ?? [];
    if (ranIn.length !== 1) {
      found.push(`\`${leg}\` runs in ${ranIn.length} lanes [${ranIn}], not exactly one`);
    }
  }

  for (const savers of savedUnder.values()) {
    if (savers.length > 1) found.push(`[${savers}] save the turbo cache under one prefix`);
  }
  const plainSavers = savedUnder.get(PLAIN_TURBO_PREFIX) ?? [];
  if (lanes.includes(REST_LANE) && plainSavers[0] !== REST_LANE) {
    found.push(`${REST_LANE} does not save under the plain \`${PLAIN_TURBO_PREFIX}\` prefix`);
  }

  const staticSteps = (jobs[REST_LANE]?.steps ?? [])
    .map((step) => (typeof step?.run === "string" ? step.run.trim() : ""))
    .filter(
      (run) => run.startsWith("pnpm ") && !MENTIONS_TEST_LEG.test(run) && run !== BROWSER_INSTALL,
    );
  if (JSON.stringify(staticSteps) !== JSON.stringify(STATIC_PNPM_STEPS)) {
    found.push(`${REST_LANE}: its pnpm steps are [${staticSteps.join(", ")}]`);
  }
  return found;
}

const packages = packagesWithTest();

/** A fresh parse with `mutate` applied — the planted copies never touch the file. */
function planted(mutate) {
  const doc = readWorkflow();
  mutate(doc.jobs);
  return violations(doc, rootScripts(), packages);
}

function lane(jobs, name) {
  assert.ok(jobs[name], `no ${name} lane`);
  return jobs[name];
}

function stepRunning(job, text) {
  const step = job.steps.find((each) => String(each.run).includes(text));
  assert.ok(step, `no step running ${text}`);
  return step;
}

/**
 * Exit status of the fan-in's own script. `results` is every awaited job's
 * result, joined in any order; `vrt` and `harness` are those jobs' results
 * among them.
 */
function fanInStatus(results, vrt, harness) {
  const script = readWorkflow().jobs[FAN_IN].steps[0].run;
  return spawnSync("bash", ["-euo", "pipefail", "-c", script], {
    env: { PATH: process.env.PATH, LANES: results, VRT: vrt, HARNESS: harness },
    encoding: "utf8",
  }).status;
}

test("the lanes, the fan-in and the legs of the root test script agree", () => {
  assert.ok(packages.length > 2, "no workspace package has a test script");
  assert.deepEqual(violations(readWorkflow(), rootScripts(), packages), []);
});

test("the walk judges something: two lanes, and a fan-out that excludes two packages", () => {
  const jobs = readWorkflow().jobs;
  const lanes = Object.keys(jobs).filter((name) => name.startsWith(LANE_PREFIX));
  assert.deepEqual(lanes.sort(), ["check-backend", "check-rest"]);
  const fanOut = stepRunning(lane(jobs, REST_LANE), "--filter=!");
  assert.equal(swept(fanOut.run.trim(), packages).length, packages.length - 2);
});

// The results of [check-rest, check-backend, vrt, harness], one row per branch of
// the script and per interaction of its count of forgiven results.
const FAN_IN_PASSES = [
  ["success", "success", "success", "success"],
  ["success", "success", "skipped", "success"],
  ["success", "success", "success", "skipped"],
  ["success", "success", "skipped", "skipped"],
];
const FAN_IN_REFUSES = [
  // Each job alone, with each result that is not forgiven it.
  ["failure", "success", "success", "success"],
  ["success", "failure", "success", "success"],
  ["success", "success", "failure", "success"],
  ["success", "success", "success", "failure"],
  ["cancelled", "success", "success", "success"],
  ["success", "cancelled", "success", "success"],
  ["success", "success", "cancelled", "success"],
  ["success", "success", "success", "cancelled"],
  ["skipped", "success", "success", "success"],
  ["success", "skipped", "success", "success"],
  // A forgiven result covers itself and no other.
  ["skipped", "success", "skipped", "success"],
  ["success", "skipped", "success", "skipped"],
  ["skipped", "success", "skipped", "skipped"],
  ["success", "failure", "skipped", "skipped"],
  ["success", "success", "skipped", "failure"],
  ["success", "success", "failure", "skipped"],
  ["success", "success", "skipped", "cancelled"],
  ["success", "success", "cancelled", "skipped"],
  ["success", "cancelled", "skipped", "skipped"],
  // Two refused results do not cancel out.
  ["failure", "failure", "success", "success"],
  ["cancelled", "cancelled", "success", "success"],
  ["skipped", "skipped", "success", "success"],
  // Nothing ran, so nothing was checked.
  ["skipped", "skipped", "skipped", "skipped"],
];

test("the fan-in's script is green only when every lane succeeded and vrt and harness each succeeded or were skipped", () => {
  for (const [rows, passes] of [
    [FAN_IN_PASSES, true],
    [FAN_IN_REFUSES, false],
  ]) {
    for (const [rest, backend, vrt, harness] of rows) {
      // GitHub joins the results in an order nobody chose.
      for (const order of [
        [rest, backend, vrt, harness],
        [harness, vrt, backend, rest],
        [vrt, rest, harness, backend],
      ]) {
        const joined = order.join(" ");
        assert.equal(
          fanInStatus(joined, vrt, harness) === 0,
          passes,
          `${joined} (vrt ${vrt}, harness ${harness})`,
        );
      }
    }
  }
  // A result the script was not handed is forgiven nothing.
  assert.notEqual(fanInStatus("success success skipped success", "", "success"), 0);
  assert.notEqual(fanInStatus("success success success skipped", "success", ""), 0);
});

/**
 * What the harness job's own step decides in a checkout whose HEAD is the merge
 * of `changed` into a base, in one whose HEAD is no merge commit, or in one
 * where the base's tree is missing and `git diff` fails.
 */
function laneDecision(changed, { merge = true, baseTree = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mw-harness-lane-"));
  try {
    const repo = join(dir, "repo");
    const output = join(dir, "output");
    const env = { ...process.env, ...gitFixtureEnv(process.env) };
    const git = (...args) => {
      const ran = spawnSync("git", ["-C", repo, ...args], { env, encoding: "utf8" });
      assert.equal(ran.status, 0, ran.stderr);
      return ran.stdout.trim();
    };
    const write = (path, text) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    const commit = (message) => {
      git("add", "-A");
      git("commit", "-q", "-m", message);
    };
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    write("scripts/moved.mjs", "one\n");
    // A directory emptied by the rename would take the base's new file with it.
    write("scripts/stays.mjs", "stays\n");
    write("README.md", "one\n");
    commit("base");
    git("switch", "-q", "-c", "pull");
    if (changed === "a rename out of scripts") git("mv", "scripts/moved.mjs", "moved.mjs");
    else write(changed, "two\n");
    commit("pull");
    if (merge) {
      // The base moved on inside the lane's surface: that is not this pull's.
      git("switch", "-q", "main");
      write("scripts/base-only.mjs", "base\n");
      commit("base moves");
      git("merge", "-q", "--no-ff", "-m", "merge", "pull");
    }
    if (!baseTree) {
      const tree = git("rev-parse", "HEAD^1^{tree}");
      rmSync(join(repo, ".git/objects", tree.slice(0, 2), tree.slice(2)));
    }
    const step = readWorkflow().jobs[HARNESS_JOB].steps.find((each) => each.id === "lane");
    const ran = spawnSync("bash", ["-e", "-c", step.run], {
      cwd: repo,
      env: { ...env, GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    assert.equal(ran.status, 0, ran.stderr);
    return readFileSync(output, "utf8").trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the harness lane runs its suites when the pull request touches a surface they read", () => {
  for (const changed of [
    "scripts/new.mjs",
    "packages/harness/src/new.mjs",
    "justfile",
    ".claude/settings.json",
    ".codex/config.toml",
    "LOOP.md",
    "harness/apm.yml",
    "mise.toml",
    "a rename out of scripts",
  ])
    assert.equal(laneDecision(changed), "run=true", changed);
  for (const changed of ["README.md", "apps/web/app/root.tsx", "packages/harness-other/a.mjs"])
    assert.equal(laneDecision(changed), "run=false", changed);
  // No merge commit: what the pull request changes cannot be read.
  assert.equal(laneDecision("README.md", { merge: false }), "run=true");
  assert.equal(laneDecision("README.md", { baseTree: false }), "run=true");
});

test("only the lane step's own `false` skips the harness suites", () => {
  const job = readWorkflow().jobs[HARNESS_JOB];
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.equal(job["continue-on-error"], undefined);
  // Any other ref, or no parents, and the step reads another diff than this pull's.
  assert.deepEqual(job.steps[0].with, { "persist-credentials": false, "fetch-depth": 2 });
  const conditions = job.steps.filter((step) => step.if !== undefined);
  assert.ok(conditions.some((step) => step.run === "pnpm test:harness"));
  for (const step of conditions) assert.equal(step.if, "steps.lane.outputs.run != 'false'");
  for (const step of job.steps) assert.equal(step["continue-on-error"], undefined);
});

test("a lane, a vrt or a harness lane the fan-in does not need is red", () => {
  for (const dropped of ["check-rest", "check-backend", VRT_JOB, HARNESS_JOB]) {
    const found = planted((jobs) => {
      jobs[FAN_IN].needs = jobs[FAN_IN].needs.filter((name) => name !== dropped);
    });
    assert.equal(found.length, 1, found.join("\n"));
    assert.match(found[0], /^fan-in needs \[/);
  }
});

test("a fan-in that a failed lane skips, or that paints a cancellation red, is red", () => {
  const skipped = planted((jobs) => {
    delete jobs[FAN_IN].if;
  });
  assert.deepEqual(skipped, ["fan-in `if` is undefined, not ${{ !cancelled() }}"]);
  const always = planted((jobs) => {
    jobs[FAN_IN].if = "${{ always() }}";
  });
  assert.deepEqual(always, ['fan-in `if` is "${{ always() }}", not ${{ !cancelled() }}']);
});

test("a fan-in that is forgiven, or that does not read the lanes' results, is red", () => {
  const forgiven = planted((jobs) => {
    jobs[FAN_IN]["continue-on-error"] = true;
  });
  assert.deepEqual(forgiven, ["fan-in carries `continue-on-error`"]);
  const forgivenStep = planted((jobs) => {
    jobs[FAN_IN].steps[0]["continue-on-error"] = true;
  });
  assert.deepEqual(forgivenStep, ["fan-in: its step carries `continue-on-error`"]);
  const blind = planted((jobs) => {
    jobs[FAN_IN].steps[0].env.LANES = "${{ needs.check-rest.result }}";
  });
  assert.deepEqual(blind, ['fan-in: LANES is "${{ needs.check-rest.result }}"']);
  const blindToVrt = planted((jobs) => {
    delete jobs[FAN_IN].steps[0].env.VRT;
  });
  assert.deepEqual(blindToVrt, ["fan-in: VRT is undefined"]);
  const blindToHarness = planted((jobs) => {
    delete jobs[FAN_IN].steps[0].env.HARNESS;
  });
  assert.deepEqual(blindToHarness, ["fan-in: HARNESS is undefined"]);
  const second = planted((jobs) => {
    jobs[FAN_IN].steps.push({ run: "true" });
  });
  assert.deepEqual(second, ["fan-in is not exactly one run step"]);
});

test("a lane or a step that can end green without judging is red", () => {
  const forgivenLane = planted((jobs) => {
    lane(jobs, "check-backend")["continue-on-error"] = true;
  });
  assert.deepEqual(forgivenLane, ["check-backend: the lane carries `continue-on-error`"]);
  const conditionalLane = planted((jobs) => {
    lane(jobs, REST_LANE).if = "github.event_name == 'push'";
  });
  assert.deepEqual(conditionalLane, ["check-rest: the lane carries `if`"]);
  const forgivenStep = planted((jobs) => {
    stepRunning(lane(jobs, REST_LANE), "pnpm lint")["continue-on-error"] = true;
  });
  assert.equal(forgivenStep.length, 1, forgivenStep.join("\n"));
  assert.match(forgivenStep[0], /^check-rest: step \d+ carries `continue-on-error`$/);
  const conditionalStep = planted((jobs) => {
    stepRunning(lane(jobs, "check-backend"), "turbo run test").if = "success()";
  });
  assert.equal(conditionalStep.length, 1, conditionalStep.join("\n"));
  assert.match(conditionalStep[0], /^check-backend: step \d+ carries `if: success\(\)`$/);
});

test("a lane that waits for another, or fans out into a matrix, is red", () => {
  const waiting = planted((jobs) => {
    lane(jobs, REST_LANE).needs = ["check-backend"];
  });
  assert.deepEqual(waiting, ["check-rest: the lane carries `needs`"]);
  const matrix = planted((jobs) => {
    lane(jobs, "check-backend").strategy = { matrix: { shard: [1, 2] } };
  });
  assert.deepEqual(matrix, ["check-backend: the lane carries `strategy`"]);
});

test("a package the fan-out excludes and no lane runs is red", () => {
  const found = planted((jobs) => {
    const backend = lane(jobs, "check-backend");
    backend.steps = backend.steps.filter((step) => !String(step.run).includes("turbo run test"));
  });
  assert.deepEqual(found, ["@matchwire/backend runs in 0 lanes [], not exactly one"]);
});

test("a package two lanes run is red", () => {
  const found = planted((jobs) => {
    const fanOut = stepRunning(lane(jobs, REST_LANE), "--filter=!@matchwire/backend");
    fanOut.run = fanOut.run.replace(" --filter=!@matchwire/backend", "");
  });
  assert.deepEqual(found, [
    "@matchwire/backend runs in 2 lanes [check-rest,check-backend], not exactly one",
  ]);
});

test("the scripts leg run by no lane, or by two, is red", () => {
  const none = planted((jobs) => {
    const restLane = lane(jobs, REST_LANE);
    restLane.steps = restLane.steps.filter((step) => !String(step.run).includes("test-lanes.mjs"));
  });
  assert.deepEqual(none, ["`node scripts/test-lanes.mjs pr` runs in 0 lanes [], not exactly one"]);
  const twice = planted((jobs) => {
    lane(jobs, "check-backend").steps.unshift({ run: "node scripts/test-lanes.mjs pr" });
  });
  assert.deepEqual(twice, [
    "`node scripts/test-lanes.mjs pr` runs in 2 lanes [check-rest,check-backend], not exactly one",
  ]);
});

test("a test leg in a spelling the walk cannot read is red", () => {
  const dependents = planted((jobs) => {
    const backend = stepRunning(lane(jobs, "check-backend"), "turbo run test");
    backend.run = "pnpm turbo run test test:release --filter=...@matchwire/backend";
  });
  assert.deepEqual(dependents, [
    'check-backend: unreadable test step "pnpm turbo run test test:release --filter=...@matchwire/backend"',
    "@matchwire/backend runs in 0 lanes [], not exactly one",
  ]);
  const harnessLane = planted((jobs) => {
    const scripts = stepRunning(lane(jobs, REST_LANE), "test-lanes.mjs");
    scripts.run = "node scripts/test-lanes.mjs harness";
  });
  assert.deepEqual(harnessLane, [
    'check-rest: unreadable test step "node scripts/test-lanes.mjs harness"',
    "`node scripts/test-lanes.mjs pr` runs in 0 lanes [], not exactly one",
  ]);
});

test("a sweep that runs the unit lane without the release lane, or the reverse, is red", () => {
  const sweeps = [
    ["check-rest", "test:release --filter=!@matchwire/web", "@matchwire/mcp"],
    ["check-backend", "test:release --filter=@matchwire/backend", "@matchwire/backend"],
  ];
  for (const [laneName, filter, unswept] of sweeps) {
    for (const to of ["turbo run test", "turbo run test:release", "turbo run test:release test"]) {
      let written;
      const found = planted((jobs) => {
        const step = stepRunning(lane(jobs, laneName), filter);
        step.run = step.run.replace("turbo run test test:release", to);
        written = step.run.trim();
      });
      assert.equal(found[0], `${laneName}: unreadable test step ${JSON.stringify(written)}`);
      assert.ok(
        found.includes(`${unswept} runs in 0 lanes [], not exactly one`),
        `${written}: ${found.join("\n")}`,
      );
    }
  }
  // The root script's legs are read by the same spelling.
  const rootOnly = violations(
    readWorkflow(),
    {
      ...rootScripts(),
      test: "turbo run test --filter=!@matchwire/web && turbo run test test:release --filter=@matchwire/web && node scripts/test-lanes.mjs pr",
    },
    packages,
  );
  assert.ok(
    rootOnly.includes('root test: unreadable leg "turbo run test --filter=!@matchwire/web"'),
    rootOnly.join("\n"),
  );
});

test("a leg of the root test script outside the lanes, where the fan-in cannot see it, is red", () => {
  const found = planted((jobs) => {
    jobs.vrt.steps.push({ run: "pnpm turbo run test test:release --filter=@matchwire/docs" });
  });
  assert.deepEqual(found, ["vrt: runs a leg of the root test script outside the `check-*` lanes"]);
});

test("a guard dropped from the rest lane, or out of its order, is red", () => {
  const dropped = planted((jobs) => {
    const restLane = lane(jobs, REST_LANE);
    restLane.steps = restLane.steps.filter((step) => step.run !== "pnpm i18n:check");
  });
  assert.equal(dropped.length, 1, dropped.join("\n"));
  assert.match(dropped[0], /^check-rest: its pnpm steps are \[/);
  const reordered = planted((jobs) => {
    const steps = lane(jobs, REST_LANE).steps;
    const build = steps.findIndex((step) => step.run === "pnpm build");
    const payload = steps.findIndex((step) => step.run === "pnpm payload:check");
    [steps[build], steps[payload]] = [steps[payload], steps[build]];
  });
  assert.equal(reordered.length, 1, reordered.join("\n"));
  assert.match(reordered[0], /pnpm payload:check, pnpm build\]$/);
});

test("a root test script that stops covering a package is red", () => {
  const doc = readWorkflow();
  const scripts = {
    ...rootScripts(),
    test: "turbo run test test:release --filter=!@matchwire/web && node scripts/test-lanes.mjs pr",
  };
  assert.deepEqual(violations(doc, scripts, packages), [
    "root test: @matchwire/web runs 0 times, not exactly once",
  ]);
});

test("a key the walk does not know, on a lane, the fan-in or a step, is red", () => {
  const shell = planted((jobs) => {
    stepRunning(lane(jobs, "check-backend"), "turbo run test").shell = "true {0}";
  });
  assert.equal(shell.length, 1, shell.join("\n"));
  assert.match(shell[0], /^check-backend: step \d+ carries `shell`$/);
  const elsewhere = planted((jobs) => {
    stepRunning(lane(jobs, REST_LANE), "pnpm typecheck")["working-directory"] = "docs";
  });
  assert.equal(elsewhere.length, 1, elsewhere.join("\n"));
  assert.match(elsewhere[0], /^check-rest: step \d+ carries `working-directory`$/);
  const stepEnv = planted((jobs) => {
    stepRunning(lane(jobs, REST_LANE), "--filter=@matchwire/web").env = { CI: "" };
  });
  assert.equal(stepEnv.length, 1, stepEnv.join("\n"));
  assert.match(stepEnv[0], /^check-rest: step \d+ carries `env`$/);
  for (const key of ["defaults", "env", "container"]) {
    const onLane = planted((jobs) => {
      lane(jobs, "check-backend")[key] = {};
    });
    assert.deepEqual(onLane, [`check-backend: the lane carries \`${key}\``]);
    const onFanIn = planted((jobs) => {
      jobs[FAN_IN][key] = {};
    });
    assert.deepEqual(onFanIn, [`fan-in carries \`${key}\``]);
  }
  for (const key of ["defaults", "env"]) {
    const doc = readWorkflow();
    doc[key] = {};
    assert.deepEqual(violations(doc, rootScripts(), packages), [`the workflow carries \`${key}\``]);
  }
  const fanInShell = planted((jobs) => {
    jobs[FAN_IN].steps[0].shell = "true {0}";
  });
  assert.deepEqual(fanInShell, ["fan-in: its step carries `shell`"]);
});

test("two lanes saving under one prefix, a lane that does not save, and a moved plain prefix are red", () => {
  const setup = (job) => job.steps.find((step) => step.uses === SETUP_ACTION);
  const shared = planted((jobs) => {
    setup(lane(jobs, "check-backend")).with["turbo-cache-key"] = "turbo";
  });
  assert.deepEqual(shared, ["[check-rest,check-backend] save the turbo cache under one prefix"]);
  const silent = planted((jobs) => {
    delete setup(lane(jobs, "check-backend")).with["turbo-cache-save"];
  });
  assert.deepEqual(silent, ["check-backend: does not save the turbo cache through one setup step"]);
  const moved = planted((jobs) => {
    setup(lane(jobs, REST_LANE)).with["turbo-cache-key"] = "turbo-check-rest";
  });
  assert.deepEqual(moved, ["check-rest does not save under the plain `turbo` prefix"]);
});
