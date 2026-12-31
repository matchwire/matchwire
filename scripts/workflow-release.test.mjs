import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { RELEASE_LOGIN } from "../packages/harness/src/merge-hold.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// `release.yml` is release-please in two halves (ADR-0041). A push to `main`
// tags a merged release PR and never touches a pull request; a CI run that
// finished green on a push to `main`, whose commit is still `main`'s head,
// opens or updates the release PR and never tags. Either half can be lost by
// an edit that still parses — a dropped flag makes a job do both, a loosened
// condition lets a pull request's CI run move the release PR — so the
// triggers, the conditions and the flags are pinned by identity, and the head
// comparison, the quota step, the step that lands the release and the tag
// half's comparison are run.
const WORKFLOW = ".github/workflows/release.yml";
const CI_WORKFLOW = ".github/workflows/ci.yml";
const ACTION = "googleapis/release-please-action@";
// What the step `app` of the same job minted.
const APP_TOKEN = "${{ steps.app.outputs.token }}";
const TAG_IF = "github.event_name == 'push'";
const PULL_REQUEST_IF =
  "github.event_name == 'workflow_run' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_repository.full_name == github.repository";
const PULL_REQUEST_GROUP = "release-pull-request-${{ github.event.workflow_run.head_sha }}";

const read = (path) => parseYaml(readFileSync(join(REPO_ROOT, path), "utf8"));
const doc = read(WORKFLOW);
const releaseSteps = (job) => (job?.steps ?? []).filter((step) => step.uses?.startsWith(ACTION));
const TAG_GROUP = "release-${{ github.event_name }}";

test("the workflow starts on a push to main, on a finished CI run for main and by hand, and on nothing else", () => {
  assert.deepEqual(Object.keys(doc?.on ?? {}).sort(), [
    "push",
    "workflow_dispatch",
    "workflow_run",
  ]);
  assert.equal(doc.on.workflow_dispatch, null);
  assert.deepEqual(doc.on.push, { branches: ["main"] });
  // Which workflow it waits for is the next test's, read from ci.yml's name.
  const { workflows, ...runFilter } = doc.on.workflow_run;
  assert.deepEqual(runFilter, { types: ["completed"], branches: ["main"] });
});

// `workflow_run` names its workflow by `name:`, so a rename of `ci.yml` would
// leave the release PR waiting on a workflow that no longer exists.
test("the workflow it waits for is ci.yml by its name, and ci.yml still runs on a push to main", () => {
  const ci = read(CI_WORKFLOW);
  assert.deepEqual(doc.on.workflow_run.workflows, [ci.name]);
  assert.deepEqual(ci.on.push, { branches: ["main"] });
});

test("the two halves are two jobs of their own steps, each with one release-please step and no continue-on-error", () => {
  assert.deepEqual(Object.keys(doc?.jobs ?? {}).sort(), ["first-release", "pull-request", "tag"]);
  assert.equal(releaseSteps(doc.jobs["first-release"]).length, 0);
  for (const name of ["pull-request", "tag"]) {
    const job = doc.jobs[name];
    assert.ok(!("uses" in job), `${name}: a called workflow brings steps this test cannot read`);
    assert.ok(!("continue-on-error" in job), `${name}: a red job stays red`);
    const steps = releaseSteps(job);
    assert.equal(steps.length, 1, `${name}: one release-please step`);
  }
});

test("a push tags and never opens a pull request", () => {
  const job = doc.jobs.tag;
  assert.equal(job.if, TAG_IF);
  // Steps are counted, not searched for: an owner and repository are matched
  // without regard to case, and a `run:` step can call release-please too.
  // The first mints the token. The two `run:` steps are the comparison of the
  // merged release commit and the quota step, whose texts are run below.
  assert.equal(job.steps.length, 4);
  assert.equal(job.steps[0].id, "app");
  assert.deepEqual(Object.keys(job.steps[0]).sort(), ["id", "name", "uses", "with"]);
  assert.deepEqual(Object.keys(job.steps[1]).sort(), ["env", "name", "run"]);
  assert.deepEqual(Object.keys(job.steps[2]).sort(), ["env", "name", "run"]);
  assert.deepEqual(Object.keys(job.steps[3]).sort(), ["uses", "with"]);
});

test("a finished CI run updates the pull request and never tags", () => {
  const job = doc.jobs["pull-request"];
  assert.equal(job.if, PULL_REQUEST_IF);
  assert.equal(job.steps.length, 5);
  // The head comparison is the first, and the second mints the token.
  assert.equal(job.steps[1].id, "app");
  assert.deepEqual(Object.keys(job.steps[1]).sort(), ["id", "if", "name", "uses", "with"]);
  assert.deepEqual(Object.keys(job.steps[3]).sort(), ["if", "uses", "with"]);
  // The last is the step that lands the release, whose text is run below. A
  // push that GITHUB_TOKEN made would start no workflow on `main`.
  assert.deepEqual(Object.keys(job.steps[4]).sort(), ["env", "if", "name", "run"]);
  assert.equal(job.steps[4].env.GH_TOKEN, APP_TOKEN);
});

// The whole input set is pinned: an input such as a target branch would make
// release-please build somewhere the head comparison never read.
test("both halves call the same action with the same token, config and manifest, and one flag each", () => {
  const [tag] = releaseSteps(doc.jobs.tag);
  const [pullRequest] = releaseSteps(doc.jobs["pull-request"]);
  assert.equal(pullRequest.uses, tag.uses);
  const shared = {
    token: APP_TOKEN,
    "config-file": "release-please-config.json",
    "manifest-file": ".release-please-manifest.json",
  };
  assert.deepEqual(tag.with, { ...shared, "skip-github-pull-request": true });
  assert.deepEqual(pullRequest.with, { ...shared, "skip-github-release": true });
});

// The two pinned conditions, evaluated the way GitHub evaluates this shape:
// `==` between a context value and a literal or another context value, joined
// by `&&`. A missing context value is null, which equals no string. Anything
// else in the expression throws, so an edit that adds an operator has to
// extend this reader before it can pass.
function evaluate(expression, context) {
  const value = (term) => {
    const text = term.trim();
    if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
    if (!/^[a-z_.]+$/.test(text)) throw new Error(`unread term: ${text}`);
    return text.split(".").reduce((scope, key) => scope?.[key] ?? null, context);
  };
  return expression.split("&&").every((part) => {
    const sides = part.split("==");
    if (sides.length !== 2) throw new Error(`unread comparison: ${part}`);
    return value(sides[0]) === value(sides[1]);
  });
}

const REPOSITORY = "matchwire/matchwire";
const ciRun = (overrides = {}) => ({
  event_name: "workflow_run",
  repository: REPOSITORY,
  event: {
    workflow_run: {
      event: "push",
      head_branch: "main",
      conclusion: "success",
      head_repository: { full_name: REPOSITORY },
      ...overrides,
    },
  },
});
const push = { event_name: "push", repository: REPOSITORY, event: {} };
const runs = (condition, github) => evaluate(condition, { github });

test("a push runs the tag half", () => {
  assert.equal(runs(TAG_IF, push), true);
});

test("a green CI run on a push to main runs the pull request half", () => {
  assert.equal(runs(PULL_REQUEST_IF, ciRun()), true);
});

test("a CI run that is not a green push to main of this repository runs neither half", () => {
  const others = {
    "a pull request's run": { event: "pull_request", head_branch: "feature/x" },
    "a fork's pull request from a branch named main": {
      event: "pull_request",
      head_repository: { full_name: "someone/matchwire" },
    },
    "a pull request from a branch named main": { event: "pull_request" },
    "a push to another branch": { head_branch: "release-please--branches--main" },
    "another repository's push": { head_repository: { full_name: "someone/matchwire" } },
    ...Object.fromEntries(
      // Every conclusion a completed run can carry other than success.
      [
        "failure",
        "cancelled",
        "skipped",
        "timed_out",
        "neutral",
        "action_required",
        "stale",
        "startup_failure",
        null,
      ].map((conclusion) => [`a run that ended ${conclusion}`, { conclusion }]),
    ),
  };
  for (const [name, overrides] of Object.entries(others)) {
    assert.equal(runs(PULL_REQUEST_IF, ciRun(overrides)), false, name);
    assert.equal(runs(TAG_IF, ciRun(overrides)), false, name);
  }
});

// A group holds one waiting run and a newer arrival replaces it. One group
// over both halves would let a finished CI run cancel the waiting run that
// tags a release, and one fixed group over the pull request half would let a
// stale commit's run replace the waiting run for `main`'s head. The tag
// half's group carries the event, so a run a finished CI started — where the
// job is skipped — is never in the group of the pushes.
test("the workflow brings no group; the tag half has one per event and the pull request half one per commit", () => {
  assert.ok(!("concurrency" in doc));
  assert.deepEqual(doc.jobs.tag.concurrency, { group: TAG_GROUP, "cancel-in-progress": false });
  assert.deepEqual(doc.jobs["pull-request"].concurrency, {
    group: PULL_REQUEST_GROUP,
    "cancel-in-progress": false,
  });
});

// release-please builds the pull request on `main`'s head at the moment it
// runs, so the green run's commit is compared with that head first. The
// step's own script is run here against a stub `gh` that answers with a fixed
// head, fails, or answers with nothing.
const JUDGED = "a".repeat(40);
const OTHER = "b".repeat(40);
const scratch = mkdtempSync(join(tmpdir(), "mw-workflow-release-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function runHeadStep(stubBody) {
  const dir = mkdtempSync(join(scratch, "case-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/usr/bin/env bash\n${stubBody}\n`);
  chmodSync(gh, 0o755);
  const output = join(dir, "output");
  writeFileSync(output, "");
  const script = join(dir, "step.sh");
  writeFileSync(script, doc.jobs["pull-request"].steps.find((step) => step.id === "head").run);
  // The shell GitHub gives a `run:` step.
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    env: {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      REPO: REPOSITORY,
      JUDGED,
      ARGS_FILE: join(dir, "args"),
    },
    encoding: "utf8",
  });
  const args = (() => {
    try {
      return readFileSync(join(dir, "args"), "utf8").trim();
    } catch {
      return null;
    }
  })();
  return { status: result.status, output: readFileSync(output, "utf8"), args };
}
// `main`'s head, then the manifest of the judged commit, then whether its
// version has a tag.
const answer = (sha, { manifest = '{ ".": "1.2.3" }', tagged = "true" } = {}) =>
  `printf '%s\\n' "$*" >> "$ARGS_FILE"
case "$*" in
  *git/ref/heads/main*) echo ${sha} ;;
  *.release-please-manifest.json*) echo '${manifest}' ;;
  *git/matching-refs/tags/*) echo '${tagged}' ;;
  *) exit 1 ;;
esac`;

test("the head step sits before release-please, which runs only when it says the commit is current", () => {
  const steps = doc.jobs["pull-request"].steps;
  const head = steps.findIndex((step) => step.id === "head");
  const release = steps.findIndex((step) => step.uses?.startsWith(ACTION));
  assert.ok(head !== -1 && head < release);
  // The key set, so the step keeps the default shell (which stops at the
  // first failed command) and cannot be told to continue past a failure.
  assert.deepEqual(Object.keys(steps[head]).sort(), ["env", "id", "run"]);
  assert.equal(steps[release].if, "steps.head.outputs.current == 'true'");
  assert.deepEqual(steps[head].env, {
    GH_TOKEN: "${{ github.token }}",
    REPO: "${{ github.repository }}",
    JUDGED: "${{ github.event.workflow_run.head_sha }}",
  });
});

test("the commit CI judged is main's head: current", () => {
  const { status, output, args } = runHeadStep(answer(JUDGED));
  assert.equal(status, 0);
  assert.equal(output, "current=true\n");
  assert.deepEqual(args.split("\n"), [
    `api repos/${REPOSITORY}/git/ref/heads/main --jq .object.sha`,
    `api -H Accept: application/vnd.github.raw+json repos/${REPOSITORY}/contents/.release-please-manifest.json?ref=${JUDGED}`,
    `api repos/${REPOSITORY}/git/matching-refs/tags/v1.2.3 --jq any(.[]; .ref == "refs/tags/v1.2.3")`,
  ]);
});

// release-please counts on from the manifest's version. While that version has
// no tag, its release pull request would skip it: 0.1.0 would never come out.
test("the version on main has no tag: not current, and the run is not red", () => {
  const { status, output } = runHeadStep(answer(JUDGED, { tagged: "false" }));
  assert.equal(status, 0);
  assert.equal(output, "current=false\n");
});

test("the version or its tag cannot be read: the step fails and says nothing is current", () => {
  for (const reply of [{ manifest: "{}" }, { manifest: "" }, { tagged: "" }, { tagged: "null" }]) {
    const { status, output } = runHeadStep(answer(JUDGED, reply));
    assert.notEqual(status, 0, JSON.stringify(reply));
    assert.equal(output, "", JSON.stringify(reply));
  }
});

test("main has moved past the commit CI judged: not current, and the run is not red", () => {
  const { status, output } = runHeadStep(answer(OTHER));
  assert.equal(status, 0);
  assert.equal(output, "current=false\n");
});

test("the head cannot be read: the step fails and says nothing is current", () => {
  // The last is what `gh api` does on a 404: the error body on stdout, exit 1.
  for (const stub of ["exit 1", "exit 0", "echo ''", `echo '{"message":"Not Found"}'; exit 1`]) {
    const { status, output } = runHeadStep(stub);
    assert.notEqual(status, 0, stub);
    assert.equal(output, "", stub);
  }
});

// Before its one release-please call each half reads the token's quota once
// (ADR-0041): it writes the two quotas to the log, waits for one that is short
// and back within five minutes, and goes red without calling release-please
// for one that is used up for longer. The step's own script is run here
// against a stub `gh`, a `sleep` that only records its argument and a `date`
// whose clock stands still.
const NOW = 1_796_062_139; // 2026-11-30T18:08:59Z
const iso = (epoch) => new Date(epoch * 1000).toISOString().replace(".000Z", "Z");
const quotaStepOf = (job) => {
  const steps = job.steps;
  return steps[steps.findIndex((step) => step.uses?.startsWith(ACTION)) - 1];
};
const FAKE_TOKEN = "stub-token-value-4078";
const OWNER_ID = "owner-id-4078";

function runQuotaStep(ghBody) {
  const dir = mkdtempSync(join(scratch, "quota-"));
  const stub = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // What a failing `gh` writes to stderr names the token's owner.
  stub("gh", `printf '%s\\n' "$*" >> "$ARGS_FILE"\necho 'for user ID ${OWNER_ID}' >&2\n${ghBody}`);
  stub("sleep", `printf '%s\\n' "$*" >> "$SLEEP_FILE"`);
  // Only the clock is fixed; turning an epoch into text is the real `date`.
  const realDate = spawnSync("bash", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();
  stub("date", `if [ "$1" = "+%s" ]; then echo ${NOW}; else exec ${realDate} "$@"; fi`);
  const script = join(dir, "step.sh");
  writeFileSync(script, quotaStepOf(doc.jobs.tag).run);
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    env: {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_TOKEN: FAKE_TOKEN,
      ARGS_FILE: join(dir, "args"),
      SLEEP_FILE: join(dir, "slept.log"),
    },
    encoding: "utf8",
  });
  const lines = (name) => {
    try {
      return readFileSync(join(dir, name), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const text = result.stdout + result.stderr;
  assert.ok(!text.includes(FAKE_TOKEN), "the token's value is never written");
  assert.ok(!text.includes(OWNER_ID), "what gh says about the token's owner is never written");
  return { status: result.status, text, calls: lines("args"), slept: lines("slept.log") };
}
// What `gh api rate_limit --jq …` prints: four numbers, tab-separated.
const quota = (coreLeft, coreReset, graphqlLeft, graphqlReset) =>
  `printf '%s\\t%s\\t%s\\t%s\\n' ${coreLeft} ${coreReset} ${graphqlLeft} ${graphqlReset}`;

test("the quota step sits right before release-please in both halves, with the same text and the same token", () => {
  const tag = quotaStepOf(doc.jobs.tag);
  const pullRequest = quotaStepOf(doc.jobs["pull-request"]);
  assert.deepEqual(Object.keys(tag).sort(), ["env", "name", "run"]);
  assert.deepEqual(Object.keys(pullRequest).sort(), ["env", "if", "name", "run"]);
  assert.equal(pullRequest.run, tag.run);
  assert.equal(pullRequest.if, "steps.head.outputs.current == 'true'");
  for (const step of [tag, pullRequest]) assert.deepEqual(step.env, { GH_TOKEN: APP_TOKEN });
  assert.equal(releaseSteps(doc.jobs.tag)[0].with.token, APP_TOKEN);
});

test("enough quota: one line with both quotas, one read, no wait", () => {
  const { status, text, calls, slept } = runQuotaStep(quota(4321, NOW + 1200, 4990, NOW + 2400));
  assert.equal(status, 0);
  assert.equal(
    text,
    `release: quota core remaining=4321 reset=${iso(NOW + 1200)}; graphql remaining=4990 reset=${iso(NOW + 2400)}\n`,
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^api rate_limit --jq /);
  assert.deepEqual(slept, []);
});

test("a quota that is used up and back within five minutes is waited for, once, and the step is green", () => {
  const cases = {
    "REST(core)": quota(0, NOW + 69, 4990, NOW + 2400),
    GraphQL: quota(4321, NOW + 2400, 0, NOW + 69),
  };
  for (const [name, stub] of Object.entries(cases)) {
    const { status, text, calls, slept } = runQuotaStep(stub);
    assert.equal(status, 0, name);
    assert.match(
      text,
      new RegExp(
        `^::notice::release: the token's ${name.replace(/[()]/g, "\\$&")} quota is short and resets at ${iso(NOW + 69)}; waiting 71s `,
        "m",
      ),
      name,
    );
    assert.deepEqual(slept, ["71"], name);
    assert.equal(calls.length, 1, name);
  }
});

test("both quotas short and back within five minutes: one wait, to the later reset", () => {
  const { status, text, slept } = runQuotaStep(quota(3, NOW + 69, 0, NOW + 300));
  assert.equal(status, 0);
  assert.match(text, /::notice::release: the token's REST\(core\) and GraphQL quota is short/);
  assert.deepEqual(slept, ["302"]);
});

test("the floor is 100: 99 with a near reset waits, 100 does not", () => {
  assert.deepEqual(runQuotaStep(quota(99, NOW + 69, 4990, NOW + 2400)).slept, ["71"]);
  assert.deepEqual(runQuotaStep(quota(4321, NOW + 2400, 99, NOW + 69)).slept, ["71"]);
  const enough = runQuotaStep(quota(100, NOW + 69, 100, NOW + 69));
  assert.equal(enough.status, 0);
  assert.deepEqual(enough.slept, []);
});

test("the wait is to the later reset whichever quota it belongs to, and a reset already past is not waited for", () => {
  assert.deepEqual(runQuotaStep(quota(0, NOW + 300, 3, NOW + 69)).slept, ["302"]);
  for (const past of [NOW - 2, NOW - 600]) {
    const { status, text, slept } = runQuotaStep(quota(0, past, 4990, NOW + 2400));
    assert.equal(status, 0, String(past));
    assert.ok(!text.includes("::"), text);
    assert.deepEqual(slept, [], String(past));
  }
});

test("a quota used up for longer than five minutes: one error line, red, no wait", () => {
  const cases = {
    "REST(core)": quota(0, NOW + 1200, 4990, NOW + 2400),
    GraphQL: quota(4321, NOW + 2400, 0, NOW + 1200),
    // A wait for the other quota would not help, so there is none.
    "GraphQL ": quota(0, NOW + 69, 0, NOW + 1200),
    "REST(core) ": quota(0, NOW + 301, 4990, NOW + 2400),
  };
  for (const [label, stub] of Object.entries(cases)) {
    const { status, text, slept } = runQuotaStep(stub);
    assert.equal(status, 1, label);
    const errors = text.split("\n").filter((line) => line.startsWith("::error::"));
    assert.equal(errors.length, 1, label);
    assert.ok(errors[0].includes(`the token's ${label.trim()} quota is used up`), label);
    assert.ok(errors[0].includes(iso(NOW + (label === "REST(core) " ? 301 : 1200))), label);
    assert.ok(errors[0].includes("the next push to main picks up"), label);
    assert.deepEqual(slept, [], label);
  }
});

test("a quota that is low but not used up, with its reset more than five minutes away: on to release-please", () => {
  const { status, text, slept } = runQuotaStep(quota(40, NOW + 1200, 4990, NOW + 2400));
  assert.equal(status, 0);
  assert.ok(!text.includes("::"), text);
  assert.deepEqual(slept, []);
});

test("the quota cannot be read: a warning, and on to release-please", () => {
  const unreadable = [
    "exit 1",
    "exit 0",
    `echo '{"message":"Not Found"}'; exit 1`,
    "echo '<html>'",
    "printf '1\\t2\\t3\\n'",
    "printf '1\\t2\\t-3\\t4\\n'",
    "printf '\\t\\t\\t\\n'",
    // Numbers the shell's arithmetic would refuse or misread.
    "printf '08\\t2\\t3\\t4\\n'",
    `printf '1\\t${"9".repeat(20)}\\t3\\t4\\n'`,
  ];
  for (const stub of unreadable) {
    const { status, text, slept } = runQuotaStep(stub);
    assert.equal(status, 0, stub);
    assert.equal(
      text,
      "::warning::release: the token's quota could not be read; calling release-please without the check\n",
      stub,
    );
    assert.deepEqual(slept, [], stub);
  }
});

// The pull request half's last step lands the release App's own pull request
// (ADR-0041): it moves `main` to the pull request's head without force, and
// only when that head's one parent is the commit CI judged and GitHub reports
// that the head can merge. Its script is run here against a stub `gh` that
// answers each read from a list, one line per read with the last line
// repeating, and records every call with the token it was made with.
const HEAD_SHA = "c".repeat(40);
// The head the release pull request had before release-please moved its branch.
const OLD_HEAD = "f".repeat(40);
const PARENTS_WITH_OLD_HEAD = { [OLD_HEAD]: [OTHER], [HEAD_SHA]: [JUDGED] };
const LAND_NAME = "Land the release App's pull request as a fast-forward";
const landStep = () => doc.jobs["pull-request"].steps.find((step) => step.name === LAND_NAME);

function runLandStep({
  pulls = [[releasePull()]],
  parents = { [HEAD_SHA]: [JUDGED] },
  mains = [JUDGED],
  states = ["clean"],
  patch = "ok",
  failing = "",
} = {}) {
  const dir = mkdtempSync(join(scratch, "land-"));
  const stub = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  pulls.forEach((list, i) => {
    writeFileSync(join(dir, `pulls-${i + 1}.json`), JSON.stringify(list));
  });
  // The parents of each head; a head that is not named here cannot be read.
  for (const [head, shas] of Object.entries(parents)) {
    writeFileSync(
      join(dir, `commit-${head}.json`),
      JSON.stringify({ parents: shas.map((sha) => ({ sha })) }),
    );
  }
  writeFileSync(join(dir, "mains"), `${mains.join("\n")}\n`);
  writeFileSync(join(dir, "states"), `${states.join("\n")}\n`);
  // `nth <list> <counter>` prints the line of <list> for this call.
  stub(
    "gh",
    `cd "$STUB_DIR"
args="$*"; printf '%s %s\\n' "$GH_TOKEN" "\${args//$'\\n'/ }" >> calls.log
nth() {
  echo x >> "$2"; n="$(wc -l < "$2" | tr -d ' ')"; total="$(wc -l < "$1" | tr -d ' ')"
  if [ "$n" -gt "$total" ]; then n="$total"; fi
  sed -n "\${n}p" "$1"
}
broken() { echo '{"message":"Not Found"}'; exit 1; }
if [ "$1" != api ]; then exit 1; fi
case "$args" in
  *"--method PATCH"*)
    case ${patch} in
      ok) echo '{"ref":"refs/heads/main"}' ;;
      moved) echo '{"message":"Update is not a fast forward","status":"422"}'; echo 'gh: Update is not a fast forward (HTTP 422)' >&2; exit 1 ;;
      refused) echo '{"message":"Repository rule violations found Required status check \\"e2e\\" is expected. ::error::x"}'; exit 1 ;;
    esac ;;
  *graphql*) if [ "\${AUTO_OFF:-ok}" = fail ]; then broken; fi ;;
  *"/pulls -f state=open"*)
    echo x >> pulls.count; n="$(wc -l < pulls.count | tr -d ' ')"
    while [ ! -f "pulls-$n.json" ]; do n=$((n - 1)); done
    if [ "$(cat "pulls-$n.json")" = '"fail"' ]; then broken; fi
    jq -r "\${@: -1}" "pulls-$n.json" ;;
  *"/git/commits/"*) commit="commit-\${2##*/}.json"; if [ ! -f "$commit" ]; then broken; fi; jq -r "\${@: -1}" "$commit" ;;
  *"/git/ref/heads/main"*) main="$(nth mains mains.count)"; if [ "$main" = fail ]; then broken; fi; echo "$main" ;;
  *"/check-runs"*) if [ '${failing}' = unread ]; then broken; fi; echo '${failing}' ;;
  *"/status --jq"*) if [ '${failing}' = unread ]; then broken; fi; echo 'claude-approved' ;;
  *"/pulls/7 "*) state="$(nth states states.count)"; if [ "$state" = fail ]; then broken; fi; echo "$state" ;;
  *) exit 1 ;;
esac`,
  );
  stub("sleep", `printf '%s\\n' "$*" >> "$STUB_DIR/slept.log"`);
  const script = join(dir, "step.sh");
  writeFileSync(script, landStep().run);
  const { status, stdout, stderr } = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", script],
    {
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        STUB_DIR: dir,
        GH_TOKEN: "app-token",
        READ_TOKEN: "read-token",
        REPO: REPOSITORY,
        HEAD: "matchwire:release-branch",
        JUDGED,
        AUTO_OFF: process.env.MW_TEST_AUTO_OFF ?? "ok",
      },
      encoding: "utf8",
    },
  );
  const lines = (name) => {
    try {
      return readFileSync(join(dir, name), "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const calls = lines("calls.log");
  const writes = calls.filter((call) => call.startsWith("app-token "));
  // Whatever the case, the step never forces the branch and never merges.
  for (const call of calls) {
    assert.ok(!/force=true|--force|\+refs/.test(call), call);
    assert.ok(!/ pr merge | pulls\/\d+\/merge/.test(call), call);
  }
  return { status, text: stdout + stderr, calls, writes, slept: lines("slept.log") };
}
const releasePull = ({
  login = RELEASE_LOGIN,
  from = REPOSITORY,
  auto_merge = null,
  sha = HEAD_SHA,
} = {}) => ({
  number: 7,
  node_id: "PR_node7",
  user: { login },
  head: { sha, repo: { full_name: from } },
  base: { repo: { full_name: REPOSITORY } },
  auto_merge,
});
const LIST_OPEN = `api --method GET repos/${REPOSITORY}/pulls -f state=open -f base=main -f head=matchwire:release-branch`;
const MOVE_CALL = `app-token api --method PATCH repos/${REPOSITORY}/git/refs/heads/main -f sha=${HEAD_SHA} -F force=false`;
const notices = (text) => text.split("\n").filter((line) => line.startsWith("::notice::"));
const errors = (text) => text.split("\n").filter((line) => line.startsWith("::error::"));

test("the step that lands the release is the last of the pull request half, on the App's token, for the judged commit", () => {
  const steps = doc.jobs["pull-request"].steps;
  assert.equal(steps.at(-1), landStep());
  assert.equal(landStep().if, "steps.head.outputs.current == 'true'");
  assert.deepEqual(landStep().env, {
    GH_TOKEN: APP_TOKEN,
    READ_TOKEN: "${{ github.token }}",
    REPO: "${{ github.repository }}",
    HEAD: "${{ github.repository_owner }}:release-please--branches--main--components--matchwire",
    JUDGED: "${{ github.event.workflow_run.head_sha }}",
  });
});

test("a head built on the judged commit that can merge is landed by one move of main, without force", () => {
  for (const state of ["clean", "unstable", "has_hooks"]) {
    const { status, text, calls, writes, slept } = runLandStep({ states: [state] });
    assert.equal(status, 0, state);
    assert.deepEqual(writes, [MOVE_CALL], state);
    // The list is the open pull requests from the release branch into main.
    assert.ok(calls[0].startsWith(`read-token ${LIST_OPEN} --jq `), calls[0]);
    assert.match(
      text,
      new RegExp(`^release: moved main to ${HEAD_SHA}, the head of #7$`, "m"),
      state,
    );
    assert.deepEqual(slept, [], state);
  }
});

test("the step waits while GitHub does not yet report that the head can merge, then lands it", () => {
  const { status, writes, slept } = runLandStep({
    states: ["unknown", "blocked", "blocked", "clean"],
  });
  assert.equal(status, 0);
  assert.deepEqual(writes, [MOVE_CALL]);
  assert.deepEqual(slept, ["15", "15", "15"]);
});

test("nothing is landed, and the run is green, when there is no pull request of the App's here", () => {
  const cases = {
    "no open release pull request": [],
    "a person's": [releasePull({ login: "maintainer" })],
    "one from a fork": [releasePull({ from: "someone/matchwire" })],
  };
  for (const [name, list] of Object.entries(cases)) {
    const { status, calls, writes } = runLandStep({ pulls: [list] });
    assert.equal(status, 0, name);
    assert.equal(calls.length, 1, name);
    assert.deepEqual(writes, [], name);
  }
});

const NOT_ON_JUDGED_ALONE = {
  "built on another commit": [OTHER],
  "a merge of two": [JUDGED, OTHER],
  "the judged commit second": [OTHER, JUDGED],
  "no parent": [],
};

test("a head that is not built on the judged commit alone is not landed, and the run is green at once when main moved", () => {
  for (const [name, parents] of Object.entries(NOT_ON_JUDGED_ALONE)) {
    const { status, text, writes, slept } = runLandStep({
      parents: { [HEAD_SHA]: parents },
      mains: [OTHER],
    });
    assert.equal(status, 0, name);
    assert.deepEqual(writes, [], name);
    assert.deepEqual(slept, [], name);
    assert.deepEqual(
      notices(text),
      [`::notice::release: main moved to ${OTHER}: the release waits for the newer commit's CI`],
      name,
    );
  }
});

test("a head that stays not built on the judged commit alone ends the step red after thirty seconds when main did not move", () => {
  for (const [name, parents] of Object.entries(NOT_ON_JUDGED_ALONE)) {
    const { status, text, calls, writes, slept } = runLandStep({
      parents: { [HEAD_SHA]: parents },
    });
    assert.equal(status, 1, name);
    assert.deepEqual(writes, [], name);
    assert.equal(calls.filter((call) => call.includes(LIST_OPEN)).length, 7, name);
    assert.deepEqual(slept, Array(6).fill("5"), name);
    assert.deepEqual(notices(text), [], name);
    assert.equal(errors(text).length, 1, name);
    assert.match(
      errors(text)[0],
      /the head c{40} of #7 is not built on a{40}, the commit CI/,
      name,
    );
  }
});

test("an old head that GitHub still shows after release-please moved the branch is read again, and the new head is landed", () => {
  const old = [releasePull({ sha: OLD_HEAD })];
  for (const stale of [1, 6]) {
    const { status, text, writes, slept } = runLandStep({
      pulls: [...Array(stale).fill(old), [releasePull()]],
      parents: PARENTS_WITH_OLD_HEAD,
      states: ["blocked", "clean"],
    });
    assert.equal(status, 0, text);
    assert.deepEqual(writes, [MOVE_CALL]);
    // The reads for the new head, then the wait until it can merge.
    assert.deepEqual(slept, [...Array(stale).fill("5"), "15"]);
    // One line however many reads it took, so that runs can be counted.
    assert.equal(text.match(/reading the release PR again$/gm)?.length, 1);
  }
});

test("main moving or the pull request closing while the head is read again ends the step green with nothing landed", () => {
  const old = [releasePull({ sha: OLD_HEAD })];
  const cases = {
    "main moved": {
      input: { pulls: [old], mains: [JUDGED, OTHER] },
      notice: `main moved to ${OTHER}`,
    },
    "the pull request closed": {
      input: { pulls: [old, []] },
      notice: "release PR #7 is no longer open",
    },
  };
  for (const [name, { input, notice }] of Object.entries(cases)) {
    const { status, text, writes, slept } = runLandStep({
      parents: PARENTS_WITH_OLD_HEAD,
      ...input,
    });
    assert.equal(status, 0, name);
    assert.deepEqual(writes, [], name);
    assert.deepEqual(slept, ["5"], name);
    assert.deepEqual(
      notices(text),
      [`::notice::release: ${notice}: the release waits for the newer commit's CI`],
      name,
    );
  }
});

test("main or the head moving during the wait ends the step green with nothing landed", () => {
  const moved = runLandStep({ mains: [JUDGED, OTHER], states: ["blocked"] });
  assert.equal(moved.status, 0);
  assert.deepEqual(moved.writes, []);
  assert.match(
    moved.text,
    /^::notice::release: main moved to b{40}: the release waits for the newer commit's CI$/m,
  );
  const rebuilt = runLandStep({
    pulls: [[releasePull()], [releasePull()], [releasePull({ sha: OTHER })]],
    states: ["blocked"],
  });
  assert.equal(rebuilt.status, 0);
  assert.deepEqual(rebuilt.writes, []);
  assert.match(rebuilt.text, /^::notice::release: release PR #7 is no longer open at c{40}: /m);
  const gone = runLandStep({ pulls: [[releasePull()], [releasePull()], []], states: ["blocked"] });
  assert.equal(gone.status, 0);
  assert.deepEqual(gone.writes, []);
});

test("GitHub answering that the move is no fast-forward ends the step green: main moved", () => {
  const { status, text, writes } = runLandStep({ patch: "moved" });
  assert.equal(status, 0);
  assert.deepEqual(writes, [MOVE_CALL]);
  assert.deepEqual(notices(text), [
    "::notice::release: main moved: the release waits for the newer commit's CI",
  ]);
  assert.deepEqual(errors(text), []);
});

test("GitHub refusing the move for another reason ends the step red with its answer as plain text", () => {
  const { status, text, writes } = runLandStep({ patch: "refused" });
  assert.equal(status, 1);
  assert.deepEqual(writes, [MOVE_CALL]);
  assert.equal(errors(text).length, 1);
  assert.match(
    errors(text)[0],
    /GitHub refused to move main to c{40}, the head of #7: message.*Required status check e2e is expected/,
  );
  // What GitHub quotes is one plain part of the step's own line, and no command.
  assert.ok(!errors(text)[0].slice(9).includes("::"), text);
});

test("ten minutes without a head that can merge end the step red and name what is not green", () => {
  const { status, text, writes, slept } = runLandStep({
    states: ["blocked"],
    failing: "e2e, check",
  });
  assert.equal(status, 1);
  assert.deepEqual(writes, []);
  assert.equal(slept.length, 39);
  assert.ok(slept.every((seconds) => seconds === "15"));
  assert.equal(errors(text).length, 1);
  assert.match(
    errors(text)[0],
    /within 10 minutes \(it reads blocked\)\. Check runs that are not green: e2e, check\. Statuses that are not green: claude-approved\./,
  );
  // The names are best effort: the step is as red without them.
  const unnamed = runLandStep({ states: ["blocked"], failing: "unread" });
  assert.equal(unnamed.status, 1);
  assert.match(
    errors(unnamed.text)[0],
    /Check runs that are not green: not read\. Statuses that are not green: not read\./,
  );
});

test("a read that fails ends the step red with nothing landed", () => {
  const cases = {
    "the pull request": { pulls: ["fail"] },
    "the pull request, read again": {
      pulls: [[releasePull()], [releasePull()], "fail"],
      states: ["blocked"],
      pauses: ["15"],
    },
    "the parents": { parents: {} },
    "the head of main, for a head that is not built on the judged commit": {
      pulls: [[releasePull({ sha: OLD_HEAD })]],
      parents: PARENTS_WITH_OLD_HEAD,
      mains: ["fail"],
    },
    "the pull request, read again for a newer head": {
      pulls: [[releasePull({ sha: OLD_HEAD })], "fail"],
      parents: PARENTS_WITH_OLD_HEAD,
      pauses: ["5"],
    },
    "the parents of the newer head": {
      pulls: [[releasePull({ sha: OLD_HEAD })], [releasePull()]],
      parents: { [OLD_HEAD]: [OTHER] },
      pauses: ["5"],
    },
    "the head of main": { mains: ["fail"] },
    "a head of main that is no commit": { mains: ["not-a-sha"] },
    "whether it can merge": { states: ["fail"] },
  };
  for (const [name, { pauses = [], ...input }] of Object.entries(cases)) {
    const { status, text, writes, slept } = runLandStep(input);
    assert.equal(status, 1, name);
    assert.deepEqual(writes, [], name);
    assert.equal(errors(text).length, 1, name);
    // The read that failed ends the step, and not a later one.
    assert.deepEqual(slept, pauses, name);
  }
});

test("auto-merge that is on is turned off before anything is landed, and red when it stays on", () => {
  const on = [releasePull({ auto_merge: { merge_method: "squash" } })];
  const off = runLandStep({ pulls: [on] });
  assert.equal(off.status, 0);
  assert.equal(off.writes.length, 2);
  assert.match(
    off.writes[0],
    /^app-token api graphql -f query=mutation.*disablePullRequestAutoMerge.* -f id=PR_node7$/,
  );
  assert.equal(off.writes[1], MOVE_CALL);
  // It is off also when the head is then not landed.
  for (const [mains, status] of [
    [[OTHER], 0],
    [[JUDGED], 1],
  ]) {
    const stale = runLandStep({ pulls: [on], parents: { [HEAD_SHA]: [OTHER] }, mains });
    assert.equal(stale.status, status);
    assert.equal(stale.writes.length, 1);
    assert.match(stale.writes[0], /disablePullRequestAutoMerge/);
  }
  process.env.MW_TEST_AUTO_OFF = "fail";
  try {
    const stuck = runLandStep({ pulls: [on] });
    assert.equal(stuck.status, 1);
    assert.equal(stuck.writes.length, 1);
    assert.equal(errors(stuck.text).length, 1);
  } finally {
    delete process.env.MW_TEST_AUTO_OFF;
  }
});

// The tag half refuses a release commit that holds commits its notes were not
// built from (ADR-0041): for every merged release pull request that still
// waits for its tag, the first parent of the merge commit must be the parent
// of the pull request's head. The stub holds each commit's parents and applies
// the step's own `--jq` to them.
const TAG_CHECK_NAME = "Refuse a release commit that holds other commits";
const tagCheck = () => doc.jobs.tag.steps.find((step) => step.name === TAG_CHECK_NAME);
const MERGE_SHA = "d".repeat(40);
const LATE = "e".repeat(40);
const mergedPull = ({
  labels = ["autorelease: pending"],
  merged_at = "2026-12-01T00:00:00Z",
  merge = MERGE_SHA,
  login = RELEASE_LOGIN,
  number = 7,
} = {}) => ({
  number,
  merged_at,
  merge_commit_sha: merge,
  user: { login },
  labels: labels.map((name) => ({ name })),
  head: { sha: HEAD_SHA, repo: { full_name: REPOSITORY } },
  base: { repo: { full_name: REPOSITORY } },
});

const OTHER_PARENT = "9".repeat(40);

function runTagCheck(pulls, parentOf = {}, { compare = "eeeeeeeeee" } = {}) {
  const dir = mkdtempSync(join(scratch, "tag-check-"));
  writeFileSync(join(dir, "pulls.json"), JSON.stringify(pulls));
  // What GitHub answers for a commit: its parents, the first one first.
  const commits = Object.fromEntries(
    Object.entries(parentOf).map(([sha, parent]) => [
      sha,
      { parents: parent === null ? [] : [{ sha: parent }, { sha: OTHER_PARENT }] },
    ]),
  );
  writeFileSync(join(dir, "parents.json"), JSON.stringify(commits));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
cd "$STUB_DIR"
args="$*"; printf '%s\\n' "\${args//$'\\n'/ }" >> calls.log
broken() { echo '{"message":"Not Found"}'; exit 1; }
case "$args" in
  *"/pulls -f state=closed"*) if [ "$(cat pulls.json)" = '"fail"' ]; then broken; fi; jq -r "\${@: -1}" pulls.json ;;
  *"/git/commits/"*)
    sha="\${2##*/}"; commit="$(jq -c --arg sha "$sha" '.[$sha] // "fail"' parents.json)"
    if [ "$commit" = '"fail"' ]; then broken; fi; jq -r "\${@: -1}" <<< "$commit" ;;
  *"/compare/"*) if [ '${compare}' = fail ]; then broken; fi; echo '${compare}' ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const script = join(dir, "step.sh");
  writeFileSync(script, tagCheck().run);
  const { status, stdout, stderr } = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", script],
    {
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        STUB_DIR: dir,
        GH_TOKEN: "read-token",
        REPO: REPOSITORY,
        HEAD: "matchwire:release-branch",
      },
      encoding: "utf8",
    },
  );
  let calls = [];
  try {
    calls = readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n");
  } catch {}
  return { status, text: stdout + stderr, calls };
}

test("the comparison sits before release-please in the tag half and reads on the job's own token", () => {
  const steps = doc.jobs.tag.steps;
  const check = steps.indexOf(tagCheck());
  const release = steps.findIndex((step) => step.uses?.startsWith(ACTION));
  assert.ok(check !== -1 && check < release);
  assert.deepEqual(Object.keys(tagCheck()).sort(), ["env", "name", "run"]);
  assert.deepEqual(tagCheck().env, {
    GH_TOKEN: "${{ github.token }}",
    REPO: "${{ github.repository }}",
    HEAD: "${{ github.repository_owner }}:release-please--branches--main--components--matchwire",
  });
});

test("a release commit that landed on the commit its head was built on passes", () => {
  // A fast-forward: the merge commit is the head.
  const forward = runTagCheck([mergedPull({ merge: HEAD_SHA })], { [HEAD_SHA]: JUDGED });
  assert.equal(forward.status, 0);
  // A squash onto the same parent.
  const squash = runTagCheck([mergedPull()], { [HEAD_SHA]: JUDGED, [MERGE_SHA]: JUDGED });
  assert.equal(squash.status, 0);
  assert.match(squash.text, /^release: #7 landed on a{40}, the commit its notes were built from$/m);
  assert.deepEqual(errors(squash.text), []);
  // The list is the closed pull requests from the release branch into main.
  assert.ok(
    squash.calls[0].startsWith(
      `api --method GET repos/${REPOSITORY}/pulls -f state=closed -f base=main -f head=matchwire:release-branch -f per_page=100 --jq `,
    ),
    squash.calls[0],
  );
});

test("a release commit that landed on another commit than its head was built on ends the run red and names the commits", () => {
  const { status, text } = runTagCheck([mergedPull()], { [HEAD_SHA]: JUDGED, [MERGE_SHA]: LATE });
  assert.equal(status, 1);
  assert.equal(errors(text).length, 2);
  assert.match(
    errors(text)[0],
    /release PR #7 was built on a{40} and its commit d{40} landed on e{40}\. .*do not list: eeeeeeeeee\./,
  );
  assert.match(errors(text)[1], /a release commit holds other commits: #7\. .*No tag was made/);
  // One that is fine beside it does not make the run green.
  const two = runTagCheck(
    [mergedPull({ number: 8, merge: HEAD_SHA }), mergedPull()],
    { [HEAD_SHA]: JUDGED, [MERGE_SHA]: LATE },
    { compare: "fail" },
  );
  assert.equal(two.status, 1);
  assert.match(two.text, /do not list: \(they could not be listed\)\./);
  // release-please tags by the label, so a release that a person opened is compared too.
  const persons = runTagCheck([mergedPull({ login: "maintainer" })], {
    [HEAD_SHA]: JUDGED,
    [MERGE_SHA]: LATE,
  });
  assert.equal(persons.status, 1);
});

test("no merged release pull request that waits for its tag: green after one read", () => {
  const cases = {
    none: [],
    "already tagged": [mergedPull({ labels: ["autorelease: tagged"] })],
    "closed without a merge": [mergedPull({ merged_at: null })],
  };
  for (const [name, pulls] of Object.entries(cases)) {
    const { status, calls } = runTagCheck(pulls);
    assert.equal(status, 0, name);
    assert.equal(calls.length, 1, name);
  }
});

test("a read that fails in the comparison ends the run red", () => {
  const cases = {
    "the list": ["fail", {}],
    "the head's parent": [[mergedPull()], { [MERGE_SHA]: JUDGED }],
    "the merge commit's parent": [[mergedPull()], { [HEAD_SHA]: JUDGED }],
    "a head with no parent": [[mergedPull()], { [HEAD_SHA]: null, [MERGE_SHA]: JUDGED }],
    "no merge commit": [[mergedPull({ merge: null })], { [HEAD_SHA]: JUDGED }],
  };
  for (const [name, [pulls, parentOf]] of Object.entries(cases)) {
    const { status, text } = runTagCheck(pulls, parentOf);
    assert.equal(status, 1, name);
    assert.equal(errors(text).length, 1, name);
    assert.match(errors(text)[0], /No tag was made/, name);
  }
});

// Without it release-please leaves a release pull request alone while its
// notes are the same, so a head built before a commit that the notes do not
// list could never be landed as a fast-forward (ADR-0041).
test("release-please rebuilds the release pull request on every run", () => {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, "release-please-config.json"), "utf8"));
  assert.equal(config["always-update"], true);
});

// release-please never releases the version that the tree starts at, so a job
// started by hand does, once (ADR-0041). Its script is run against a stub `gh`
// that answers each read and records the one write.
const START = "c".repeat(40);
const firstRelease = doc.jobs["first-release"];
const CHANGELOG = "# Changelog\n\n## 0.1.0\n\nThe first release.\n\n## 0.0.9\n\nOlder.\n";

const ciRuns = (...runs) => ({ workflow_runs: runs });
const GREEN = { status: "completed", conclusion: "success" };

function runFirstRelease({
  tags = [],
  main = START,
  ci = ciRuns(GREEN),
  manifest = '{ ".": "0.1.0" }',
  changelog = CHANGELOG,
  post = "exit 0",
} = {}) {
  const dir = mkdtempSync(join(scratch, "first-"));
  // GitHub's answer goes through the step's own --jq filter, the last argument.
  const answer = (body) =>
    body === null ? "exit 1" : `jq -r "\${@: -1}" <<< '${JSON.stringify(body)}'`;
  writeFileSync(join(dir, "changelog"), changelog);
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
case "$*" in
  *"--method POST"*) [ "$GH_TOKEN" = app ] || exit 9; printf '%s\\0' "$@" > "$WRITES"; ${post} ;;
  *) [ "$GH_TOKEN" = job ] || exit 9 ;;
esac
case "$*" in
  *git/matching-refs/tags/v*) ${answer(tags)} ;;
  *git/ref/heads/main*) ${answer({ object: { sha: main } })} ;;
  *"actions/workflows/ci.yml/runs -f event=push -f branch=main -f head_sha=${START} "*) ${answer(ci)} ;;
  *.release-please-manifest.json*) echo '${manifest}' ;;
  *contents/CHANGELOG.md*) cat "${join(dir, "changelog")}" ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(join(dir, "step.sh"), firstRelease.steps[1].run);
  // What GitHub runs a step with when it names no shell: no pipefail.
  const result = spawnSync("bash", ["-e", join(dir, "step.sh")], {
    env: {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_TOKEN: "app",
      READ_TOKEN: "job",
      REPO: REPOSITORY,
      GITHUB_SHA: START,
      WRITES: join(dir, "writes"),
    },
    encoding: "utf8",
  });
  let written = null;
  try {
    written = readFileSync(join(dir, "writes"), "utf8").split("\0").slice(0, -1);
  } catch {}
  return { status: result.status, text: result.stdout + result.stderr, written };
}

test("the first release starts by hand alone, in the release environment, and its write is the App's", () => {
  assert.equal(firstRelease.if, "github.event_name == 'workflow_dispatch'");
  assert.deepEqual(firstRelease.environment, { name: "release", deployment: false });
  assert.deepEqual(firstRelease.permissions, { actions: "read", contents: "read" });
  assert.equal(firstRelease.steps.length, 2);
  assert.equal(firstRelease.steps[0].id, "app");
  assert.deepEqual(firstRelease.steps[1].env, {
    GH_TOKEN: APP_TOKEN,
    READ_TOKEN: "${{ github.token }}",
    REPO: "${{ github.repository }}",
  });
});

test("the first release carries the manifest's version, main's head and that version's notes alone", () => {
  const { status, text, written } = runFirstRelease();
  assert.equal(status, 0, text);
  assert.deepEqual(written, [
    "api",
    "--method",
    "POST",
    `repos/${REPOSITORY}/releases`,
    "-f",
    "tag_name=v0.1.0",
    "-f",
    `target_commitish=${START}`,
    "-f",
    "name=v0.1.0",
    "-f",
    "body=\nThe first release.",
  ]);
});

test("the first release is refused with nothing written when a tag exists, main moved or a read is not what it needs", () => {
  const cases = {
    "a version tag exists": { tags: [{ ref: "refs/tags/v0.1.0" }] },
    "the tags cannot be read": { tags: null },
    "the tags answer something else": { tags: { message: "no list", status: "404", more: 1 } },
    "main moved": { main: OTHER },
    "CI is red": { ci: ciRuns({ status: "completed", conclusion: "failure" }, GREEN) },
    "CI still runs": { ci: ciRuns({ status: "in_progress", conclusion: null }) },
    "CI never ran": { ci: ciRuns() },
    "CI cannot be read": { ci: null },
    "no version": { manifest: "{}" },
    "a version of another shape": { manifest: '{ ".": "0.1.0-rc.1" }' },
    "no notes for the version": { changelog: "# Changelog\n\n## 0.1.0\n\n## 0.0.9\n\nOlder.\n" },
    "no changelog": { changelog: "" },
  };
  for (const [name, answers] of Object.entries(cases)) {
    const { status, text, written } = runFirstRelease(answers);
    assert.equal(status, 1, name);
    assert.match(text, /::error::release: .*No release was made/, name);
    assert.equal(written, null, name);
  }
  // A lost answer can hide a release, so the message claims neither outcome.
  const refused = runFirstRelease({ post: "echo 'gh: creations being restricted' >&2; exit 1" });
  assert.equal(refused.status, 1);
  assert.match(refused.text, /creations being restricted/);
  assert.match(refused.text, /::error::release: GitHub did not confirm the release v0\.1\.0/);
  assert.doesNotMatch(refused.text, /No release was made/);
});

test("the tree's own changelog has notes for the version it starts at, until release-please writes them", () => {
  const read = (path) => readFileSync(join(REPO_ROOT, path), "utf8");
  const version = JSON.parse(read(".release-please-manifest.json"))["."];
  assert.match(
    read("CHANGELOG.md"),
    new RegExp(`^## \\[?${version.replaceAll(".", "\\.")}\\b`, "m"),
  );
});

// Below 1.0.0 a breaking change is a minor step; only a person takes 1.0.0.
test("a breaking change below 1.0.0 stays below 1.0.0", () => {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, "release-please-config.json"), "utf8"));
  assert.equal(config["bump-minor-pre-major"], true);
});
