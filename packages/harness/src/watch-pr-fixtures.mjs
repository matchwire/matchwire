import { consumerEnv } from "./review-consumer-fixtures.ts";
// Shared fixtures for the `watch-pr.mjs` acceptance tests: the gh stub that
// answers one fixture per poll, the layer / rollup / run-set page writers, the
// watcher spawner and its log readers, the payload and check-run shapes, and
// the terminal-line readers.
//
// It lives beside the tool rather than inside one test file because several test
// files need it, and importing a test file from another one would run its cases
// twice. `watch-pr-stack.test.mjs` (the approval-label convention and the
// stack, self and CI holds) is split from `watch-pr.test.mjs` so the harness
// lane runs the two files in parallel; nothing here registers a test case of
// its own.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Siblings resolve off this module's own directory: the fixture `.ts` and the
// watcher travel together, and no repository root is assumed above them.
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const SCRIPT = join(SCRIPT_DIR, "watch-pr.mjs");
export const SOURCE = readFileSync(SCRIPT, "utf8");
export const FAST = ["--interval-seconds", "0.01"];

const GH_STUB = `#!/bin/sh
exec env NODE_OPTIONS= "${process.execPath}" "${join(SCRIPT_DIR, "watch-wire-fixture.ts")}" "$@"
`;

// A poll fixture is a payload object, the string "fail" (gh exits non-zero),
// or any other string (served verbatim — unparsable JSON).
export function makeFixture(t, polls) {
  const root = mkdtempSync(join(tmpdir(), "watch-pr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), GH_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  const dir = join(root, "polls");
  mkdirSync(dir);
  const write = (name, poll) => {
    if (poll === "fail") writeFileSync(join(dir, `${name}.fail`), "");
    else if (typeof poll === "string") writeFileSync(join(dir, `${name}.json`), poll);
    else writeFileSync(join(dir, `${name}.json`), JSON.stringify(poll));
  };
  for (const [index, poll] of polls.entries()) write(`poll-${index + 1}`, poll);
  write("poll-last", polls[polls.length - 1]);
  return { root, bin, dir };
}

// A layer row in the shape watch-pr.mjs's `--jq` projection prints — which is
// the same shape automerge-stack.mjs reads raw out of REST.
export const layerRow = (
  number,
  position,
  { size = 2, stackNumber = 7, draft = false, labels = ["claude-approved"], sha } = {},
) => ({
  number,
  draft,
  labels: labels.map((name) => ({ name })),
  head: { sha: sha ?? String(number).padStart(40, "0") },
  stack: { number: stackNumber, size, position },
});
/** One page of the open-pull-request list, as `--paginate --jq` prints it. */
const layerPage = (rows) => `${JSON.stringify(rows)}\n`;

// The layer set a stacked arm gets when it says nothing about layers: a
// contiguous, wholly CLEAR run with the watched PR at its own position. Every
// stacked test written before sibling layers existed meant "this PR is stacked"
// and nothing more, so the default must contribute no hold of its own.
const clearLayerRowsFor = (stack) =>
  Array.from({ length: stack.size }, (_, index) =>
    layerRow(index + 1 === stack.position ? 12 : 100 + index, index + 1, {
      size: stack.size,
      stackNumber: stack.number,
    }),
  );

// A layer's rollup entry, in the `{pr, rows}` shape the batched `--jq`
// projection prints — rows spelled exactly as `gh pr view --json
// statusCheckRollup` spells them, which is what makes one row normalisation
// serve both reads.
export const layerRollup = (pr, rows) => ({ pr, rows, total: rows.length });
/** The whole projected payload, as the batched read prints it. */
const rollupPayload = (entries) => `${JSON.stringify(entries)}\n`;
/** The default a stacked arm gets: every layer wholly green, one judged row. */
const greenRollupsFor = (numbers) =>
  rollupPayload([...numbers].map((number) => layerRollup(number, [check("check")])));
// A rollup fixture: a string is written VERBATIM (the only way to put something
// that is not the projected shape in front of the parser), an array is one payload.
const writeRollupRead = (dir, name, spec) =>
  writeFileSync(join(dir, `${name}.txt`), typeof spec === "string" ? spec : rollupPayload(spec));
const layerNumbersIn = (spec) => (Array.isArray(spec) ? spec.map((row) => row.number) : []);

// A layer-read fixture: a string is written VERBATIM (the only way to put
// something that is not a list in front of the parser), an array is one page.
const writeLayerRead = (dir, name, spec) =>
  writeFileSync(join(dir, `${name}.txt`), typeof spec === "string" ? spec : layerPage(spec));

// A workflow run as `repos/{repo}/actions/runs?head_sha=` reports it: the four
// fields the lineage reads, in REST's snake_case with REST's lowercase
// conclusions, plus the three the missing-required report reads when given.
export const wfRun = (
  run,
  { workflow = 501, status = "completed", conclusion = "cancelled", attempt, path, name } = {},
) => ({
  id: run,
  workflow_id: workflow,
  status,
  conclusion,
  // What the missing-required report names a re-run candidate by;
  // absent unless a test says so, as on every fixture older than that event.
  ...(attempt === undefined ? {} : { run_attempt: attempt }),
  ...(path === undefined ? {} : { path }),
  ...(name === undefined ? {} : { name }),
});
/** One page of the run set, as `--paginate --jq` prints it. */
const runPage = (rows) => `${JSON.stringify(rows)}\n`;
// A run-set fixture: a string is written VERBATIM (the only way to put
// something that is not a run list in front of the parser), an array is one page.
const writeRunRead = (dir, name, spec) =>
  writeFileSync(join(dir, `${name}.txt`), typeof spec === "string" ? spec : runPage(spec));

/** A commit of a pull request as `pulls/<n>/commits` lists it. */
export const commitRow = (message, sha = "c".repeat(40)) => ({ sha, commit: { message } });
// A commits fixture: "fail" is a read that gets no response, anything else is
// the JSON body of the answer.
const writeCommitsRead = (dir, name, spec) =>
  spec === "fail"
    ? writeFileSync(join(dir, `${name}.fail`), "")
    : writeFileSync(join(dir, `${name}.json`), JSON.stringify(spec));

const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const carriesFossil = (poll) =>
  Array.isArray(poll?.statusCheckRollup) &&
  poll.statusCheckRollup.some(
    (row) =>
      row?.status === "COMPLETED" &&
      !GREEN.has(row.conclusion) &&
      /\/actions\/runs\/\d+/.test(row.detailsUrl ?? ""),
  );

export const watchEnv = (fixture, env = {}) => ({
  ...process.env,
  ...consumerEnv(fixture.root),
  PATH: `${fixture.bin}${delimiter}${process.env.PATH}`,
  REPO: "acme/widgets",
  // The watcher reads the harness config of its repository root on every
  // start. A test's root is its own fixture, never the checkout the suite runs
  // in: whatever notice command that checkout configures must not be started
  // by a test.
  MW_REPO_ROOT: fixture.root,
  WATCH_TEST_LOG: join(fixture.root, "gh.log"),
  WATCH_TEST_SEQUENCE: join(fixture.root, "read-sequence.log"),
  WATCH_TEST_COUNTER: join(fixture.root, "counter"),
  WATCH_TEST_LAYERS: join(fixture.root, "layers-counter"),
  WATCH_TEST_ROLLUPS: join(fixture.root, "rollups-counter"),
  WATCH_TEST_RUNS: join(fixture.root, "runs-counter"),
  WATCH_TEST_COMMITS: join(fixture.root, "commits-counter"),
  WATCH_TEST_DIR: fixture.dir,
  ...env,
});

/**
 * @param {object} t
 * @param {unknown[]} polls
 * @param {{args?: string[], pr?: number, start?: boolean, env?: Record<string,string>,
 * stack?: object|string,
 * layers?: unknown, layerReads?: unknown[], rollups?: unknown, rollupReads?: unknown[],
 * runs?: unknown, runReads?: unknown[], rules?: unknown,
 * commits?: unknown, commitReads?: unknown[],
 * wirePages?: Record<string,string>,
 * timeout?: number, cwd?: string, config?: object}} options
 */
export function runWatch(
  t,
  polls,
  {
    args = /** @type {string[]} */ ([]),
    pr = 12,
    start = false,
    env = {},
    stack,
    layers,
    layerReads,
    rollups,
    rollupReads,
    runs,
    runReads,
    rules,
    commits,
    commitReads,
    wirePages = {},
    timeout = 90_000,
    cwd,
    config,
  } = {},
) {
  const fixture = makeFixture(t, polls);
  // The harness config of this watch's root (`MW_REPO_ROOT` in `watchEnv`).
  if (config !== undefined) {
    writeFileSync(
      join(fixture.root, "harness.config.mjs"),
      `export default ${JSON.stringify(config)};\n`,
    );
  }
  for (const [name, raw] of Object.entries(wirePages))
    writeFileSync(join(fixture.dir, `${name}.http`), raw);
  // A stacked lookup is two reads. The single pull request read is written in
  // the shape it took for hours on 2026-12-15 (ADR-0150), with no `stack` key:
  // only the LAYER's own base (the layer below — a feature branch above the
  // bottom layer, as on every stacked PR this watcher is started on) and the
  // head label. The pull request's row in the open list filtered to that head
  // carries the stack, with the STACK's base (`stack.base.ref`, the branch it
  // merges into), which is the one whose ruleset the required-contexts read is
  // keyed on.
  if (stack === "fail") writeFileSync(join(fixture.dir, "stack.fail"), "");
  else if (stack) {
    writeFileSync(
      join(fixture.dir, "stack.json"),
      JSON.stringify({
        base: { ref: stack.position > 1 ? "feature/layer-below" : "main" },
        head: { label: "acme:feature/watched" },
      }),
    );
    writeMembership(fixture, pr, stack);
  }
  // The base branch's rules, as `repos/{repo}/rules/branches/main` answers: an
  // array of rules, or "fail" for a read that errors out (a 403). Any other
  // branch answers `[]` in the stub, as a feature branch does for real.
  if (rules === "fail") writeFileSync(join(fixture.dir, "rules.fail"), "");
  else if (rules !== undefined)
    writeFileSync(join(fixture.dir, "rules.json"), JSON.stringify(rules));
  // The stack's open layers. `layerReads` sequences them per READ (a hold that
  // lifts mid-watch), `layers` pins one answer for every read, and a stacked arm
  // that says neither gets the clear default above.
  if (layers === "fail") writeFileSync(join(fixture.dir, "layers.fail"), "");
  else if (layerReads) {
    for (const [index, spec] of layerReads.entries())
      writeLayerRead(fixture.dir, `layers-${index + 1}`, spec);
    writeLayerRead(fixture.dir, "layers-last", layerReads[layerReads.length - 1]);
  } else if (layers !== undefined) writeLayerRead(fixture.dir, "layers-last", layers);
  else if (stack && stack !== "fail")
    writeFileSync(join(fixture.dir, "layers-last.txt"), layerPage(clearLayerRowsFor(stack)));
  // The layers' check rollups. `rollupReads` sequences them per READ (CI that
  // goes green mid-watch), `rollups` pins one answer for every read, and a
  // stacked arm that says neither gets every layer number its layer fixtures
  // mention, wholly GREEN — every stacked test written before layer CI existed
  // meant "this PR is stacked" and nothing more, so the default must contribute
  // no hold of its own.
  if (rollups === "fail") writeFileSync(join(fixture.dir, "rollups.fail"), "");
  else if (rollupReads) {
    for (const [index, spec] of rollupReads.entries())
      writeRollupRead(fixture.dir, `rollups-${index + 1}`, spec);
    writeRollupRead(fixture.dir, "rollups-last", rollupReads[rollupReads.length - 1]);
  } else if (rollups !== undefined) writeRollupRead(fixture.dir, "rollups-last", rollups);
  else if (stack && stack !== "fail") {
    const numbers = new Set();
    for (const spec of [layers, ...(layerReads ?? [])]) {
      for (const number of layerNumbersIn(spec)) numbers.add(number);
    }
    if (numbers.size === 0) for (const row of clearLayerRowsFor(stack)) numbers.add(row.number);
    writeFileSync(join(fixture.dir, "rollups-last.txt"), greenRollupsFor(numbers));
  }
  // The head's workflow runs. `runReads` sequences them per READ (a successor
  // that concludes mid-watch), `runs` pins one answer for every read, and an arm
  // that says neither gets the stub's invalid body.
  if (runs === "fail") writeFileSync(join(fixture.dir, "runs.fail"), "");
  else if (runReads) {
    for (const [index, spec] of runReads.entries())
      writeRunRead(fixture.dir, `runs-${index + 1}`, spec);
    writeRunRead(fixture.dir, "runs-last", runReads[runReads.length - 1]);
  } else if (runs !== undefined) writeRunRead(fixture.dir, "runs-last", runs);
  // …except that a watch none of whose polls carries a red or cancelled row
  // NAMING A RUN gets an EMPTY run set. Only such a row has a lineage to read
  // off either the run set or the rollup, so only those tests were written
  // against that invalid body; every other watch says nothing about runs.
  else if (!polls.some(carriesFossil)) writeRunRead(fixture.dir, "runs-last", []);
  // The watched pull request's commits, as `pulls/<n>/commits` answers.
  // `commitReads` sequences them per READ, `commits` pins one answer for every
  // read, and "fail" in either place is a read that gets no response. A watch
  // that says neither gets the stub's one plain commit.
  if (commitReads) {
    for (const [index, spec] of commitReads.entries())
      writeCommitsRead(fixture.dir, `commits-${index + 1}`, spec);
    writeCommitsRead(fixture.dir, "commits-last", commitReads[commitReads.length - 1]);
  } else if (commits !== undefined) writeCommitsRead(fixture.dir, "commits-last", commits);
  const ghLog = join(fixture.root, "gh.log");
  const invocation = [SCRIPT, String(pr), ...FAST, ...args];
  const options = {
    encoding: "utf8",
    timeout,
    env: watchEnv(fixture, { ...env, WATCH_TEST_PR: String(pr) }),
    // The directory the watcher is launched in — what its recipes are spelled
    // relative to; the test runner's own cwd when unset.
    ...(cwd === undefined ? {} : { cwd }),
  };
  const collect = (result) => {
    const sequence = join(fixture.root, "read-sequence.log");
    result.sequence = existsSync(sequence) ? readFileSync(sequence, "utf8").trim().split("\n") : [];
    const metrics = join(fixture.root, "native-metrics.jsonl");
    result.nativeReads = existsSync(metrics)
      ? readFileSync(metrics, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
      : [];
    result.ghCalls = existsSync(ghLog)
      ? readFileSync(ghLog, "utf8").split("\n").filter(Boolean)
      : [];
    return result;
  };
  if (start) {
    const child = spawn(process.execPath, invocation, options);
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    const joined = new Promise((resolve) =>
      child.on("close", (status, signal) => resolve(collect({ status, signal, stdout, stderr }))),
    );
    t.after(async () => {
      if (child.exitCode === null) child.kill();
      await joined;
    });
    return { child, joined, fixture };
  }
  const result = spawnSync(process.execPath, invocation, options);
  // Every `gh` invocation the watch made, one per line — the budget the
  // rollup-only supersession must not grow.
  return collect(result);
}

/**
 * The watched pull request's row in the head-filtered open list, carrying
 * `stack` (with the stack's base) — what the membership read answers. A test
 * rewrites it mid-watch to move the membership.
 */
export function writeMembership(fixture, pr, stack) {
  writeFileSync(
    join(fixture.dir, "member.json"),
    JSON.stringify([{ number: pr, stack: { ...stack, base: { ref: "main" } } }]),
  );
}

/**
 * How many times this watch read the stack's open layers — the placement AC-13
 * counts. The membership read is a different question (the list filtered to
 * one head) and is not a layer read.
 */
export const openPullsReads = (result) =>
  result.ghCalls.filter(
    (call) => call.includes("pulls?state=open") && !call.includes("pulls?state=open&head="),
  ).length;

/** How many batched rollup reads this watch made — the placement AC-13 counts. */
export const rollupReadCount = (result) =>
  result.ghCalls.filter((call) => call.includes("query WatchSiblings")).length;

/** How many times this watch read the watched pull request's commits. */
export const commitsReads = (result) =>
  result.ghCalls.filter((call) => /\/pulls\/\d+\/commits\?/.test(call)).length;

/** How many times this watch read the head's workflow-run set — the metering. */
export const runSetReads = (result) =>
  result.ghCalls.filter((call) => call.includes("actions/runs?head_sha=")).length;

export const HEAD_SHA = "a".repeat(40);

export function payload({
  state = "OPEN",
  draft = false,
  labels = /** @type {string[]} */ ([]),
  mss = "BLOCKED",
  review = "REVIEW_REQUIRED",
  checks = /** @type {object[]} */ ([]),
  mergedAt = null,
  head = HEAD_SHA,
} = {}) {
  return {
    state,
    isDraft: draft,
    labels: labels.map((name) => ({ name })),
    mergeStateStatus: mss,
    reviewDecision: review,
    statusCheckRollup: checks,
    mergedAt,
    headRefOid: head,
  };
}

export const check = (name, status = "COMPLETED", conclusion = "SUCCESS") => ({
  name,
  status,
  conclusion,
});
/** `count` consecutive polls answering the same payload. */
export const times = (count, value) => Array.from({ length: count }, () => value);
export const MERGED = payload({ state: "MERGED", mergedAt: "2026-07-03T12:00:00Z" });
export const terminalLines = (stdout) => stdout.match(/watch-pr: #12 terminal .*/g) ?? [];
// Every ARMED termination is exactly one `terminal` line, and it is the LAST
// line (ADR-0087: the line is the report, so nothing may follow it). Asserted
// once per exit code, on the arm that already drives that code.
export const endsOnOneTerminalLine = (stdout, reason) => {
  const terminals = terminalLines(stdout);
  assert.equal(terminals.length, 1, stdout);
  assert.match(terminals[0], reason, stdout);
  assert.equal(stdout.split("\n").filter(Boolean).at(-1), terminals[0], stdout);
};

// A rollup CheckRun row carrying the lineage supersession reads: the workflow
// display name, and the run id inside the job's detailsUrl.
export const jobRow = (
  name,
  conclusion,
  run,
  { workflow = "PR title", url, status = "COMPLETED" } = {},
) => ({
  name,
  status,
  conclusion,
  workflowName: workflow,
  detailsUrl: url ?? `https://github.com/acme/widgets/actions/runs/${run}/job/${run}9`,
});
// A row of a run that has NOT concluded: the status is the whole difference,
// and the conclusion stays null until the run ends. Both live spellings were
// measured on this repository before the deferral was written, and both carry
// `workflowName` plus a `/actions/runs/<id>/job/<id>` detailsUrl — which is
// the lineage the deferral reads, and the reason it is not a no-op in
// production.
export const runningRow = (name, status, run, options = {}) =>
  jobRow(name, null, run, { ...options, status });

// Import specifiers read off source — static imports, re-export heads, and
// dynamic `import(...)` calls with a literal specifier — for the import walk in
// `worktree-create.test.mjs`. A specifier
// spelled any other way (a template literal, a comment between the keyword and
// the string, a second statement on the same line) is not read.
export const importSpecifiers = (code) => [
  ...[...code.matchAll(/(?:^|\n)\s*import\s(?:[^;]*?\sfrom\s*)?["']([^"']+)["']/g)].map(
    ([, spec]) => spec,
  ),
  ...[
    ...code.matchAll(
      /(?:^|\n)\s*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s*from\s*["']([^"']+)["']/g,
    ),
  ].map(([, spec]) => spec),
  ...[...code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)].map(([, spec]) => spec),
];

export const prViews = (result) =>
  result.ghCalls.filter(
    (call) =>
      call.includes("query WatchSnapshot") &&
      !call.includes("labelsCursor=") &&
      !call.includes("contextsCursor="),
  ).length;

export const previewRow = (service, state) => ({ context: `matchwire-dev - ${service}`, state });

/** #2490's measured status set: docs green, three red, no `worker` row at all. */
export const PR2490_PREVIEWS = [
  previewRow("docs", "SUCCESS"),
  previewRow("backend", "FAILURE"),
  previewRow("web-community", "FAILURE"),
  previewRow("web", "FAILURE"),
];

export const ABSTAINS = /no judged check-runs on this head for \d+ polls/;
export const abstentions = (stdout) => stdout.match(/no judged check-runs/g) ?? [];

// ---- Required check missing ------------------------------------------------
// PR #5867 as it sat for 3 h 26 min: `main`'s ruleset requires nine contexts,
// the head carries a green row for eight of them and for the six lanes of the CI
// run, and `db-int` — the fan-in job that `needs` three of those lanes — has no
// row at all, because the run ended `failure` without ever creating it. Beside
// them, the `PR title` fossil that head also carried: a cancelled `commitlint`
// row forgiven by a later success of its workflow.
export const REQUIRED_NINE = [
  "cla",
  "fixed-quality",
  "e2e",
  "db-int",
  "pg18-migrate-smoke",
  "check",
  "mutation",
  "dco",
  "scan",
];
export const requiredRules = (contexts) => [
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: { required_status_checks: contexts.map((context) => ({ context })) },
  },
];
export const NINE_RULES = requiredRules(REQUIRED_NINE);
export const CI_RUN = 41818909447;
const CI_WORKFLOW = 601;
const TITLE_WORKFLOW = 602;
const E2E_WORKFLOW = 603;
const TITLE_FOSSIL_RUN = 41818900001;
const TITLE_GREEN_RUN = 41818900002;
const ciLane = (name) => jobRow(name, "SUCCESS", CI_RUN, { workflow: "CI" });
/** The head's rows with no fossil on it: the smallest shape that is a miss. */
export const MISSING_DB_INT = [
  check("cla"),
  check("fixed-quality"),
  check("e2e"),
  check("mutation"),
  check("dco"),
  check("scan"),
  ciLane("check"),
  ciLane("pg18-migrate-smoke"),
  ciLane("vrt"),
  ciLane("db-int-db"),
  ciLane("db-int-packages"),
  ciLane("db-int-web"),
];
/** …and with the `PR title` fossil #5867 carried beside them. */
export const PR5867_ROWS = [
  ...MISSING_DB_INT,
  jobRow("commitlint", "CANCELLED", TITLE_FOSSIL_RUN),
  jobRow("commitlint", "SUCCESS", TITLE_GREEN_RUN),
];
export const ciRun = (over = {}) =>
  wfRun(CI_RUN, {
    workflow: CI_WORKFLOW,
    conclusion: "failure",
    attempt: 1,
    path: ".github/workflows/ci.yml",
    name: "CI",
    ...over,
  });
/** The head's run set with every run ended: CI red, the rest as they were. */
export const PR5867_RUNS = [
  ciRun(),
  wfRun(TITLE_FOSSIL_RUN, { workflow: TITLE_WORKFLOW, attempt: 1, name: "PR title" }),
  wfRun(TITLE_GREEN_RUN, {
    workflow: TITLE_WORKFLOW,
    conclusion: "success",
    attempt: 1,
    name: "PR title",
  }),
  wfRun(41818900003, { workflow: E2E_WORKFLOW, conclusion: "success", attempt: 1, name: "E2E" }),
];
/** The same set while CI is still running — the fan-in row may yet be created. */
export const PR5867_RUNS_RUNNING = [
  ciRun({ status: "in_progress", conclusion: null }),
  ...PR5867_RUNS.slice(1),
];
export const MISSING_LINE = /watch-pr: #12 required check missing: [^\n]*/g;
export const MISSING_SUMMARY = /watch-pr: #12 required checks missing on [^\n]*/g;
export const missingLines = (stdout) => stdout.match(MISSING_LINE) ?? [];
export const missingSummaries = (stdout) => stdout.match(MISSING_SUMMARY) ?? [];
/** How many times this watch read a branch's rules, by branch. */
export const rulesReads = (result, branch) =>
  result.ghCalls.filter((call) => call.split(" ")[1]?.endsWith(`rules/branches/${branch}`)).length;

// ---- Quiet notice -----------------------------------------------------------
/** `watch.quietNotice.afterMinutes` that puts the threshold on the `polls`-th quiet poll under FAST. */
export const quietAfterPolls = (polls) => ((polls - 0.5) * Number(FAST[1])) / 60;
/**
 * A notice command that appends its arguments, as one JSON line, to a file of
 * its own temporary directory: `command` is the list for the config, `calls()`
 * what each start was handed after the file's path.
 */
export function noticeRecorder(t) {
  const dir = mkdtempSync(join(tmpdir(), "watch-pr-notice-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "record.mjs");
  const log = join(dir, "calls.jsonl");
  writeFileSync(
    script,
    'import { appendFileSync } from "node:fs";\n' +
      "const [log, ...rest] = process.argv.slice(2);\n" +
      'appendFileSync(log, JSON.stringify(rest) + "\\n");\n',
  );
  return {
    dir,
    command: [process.execPath, script, log],
    calls: () =>
      existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [],
  };
}
export const QUIET_FOR = /^watch-pr: #12 quiet for .*$/gm;
export const QUIET_ENDED = /^watch-pr: #12 quiet ended after .*$/gm;
