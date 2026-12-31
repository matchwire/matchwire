import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  clip,
  deepestFailedStep,
  displayWidth,
  E2E_DID_NOT_RUN_PREFIX,
  E2E_NO_ENTRY_LINE,
  E2E_NO_PROJECT,
  E2E_NO_RED_PROJECT,
  E2E_NO_STEP,
  E2E_RED_PROJECTS_PREFIX,
  E2E_SUMMARY_BEGIN,
  E2E_SUMMARY_END,
  E2eFailureSummaryReporter,
  E2E_UNPARSED_ERROR,
  firstErrorLine,
  relativeSpec,
  renderE2eFailureSummary,
  renderProjectBreakdown,
  renderTotals,
  tallyOutcomes,
  tallyProjects,
  toFailureEntry,
  withProjects,
  writeE2eFailureSummary,
} from "./e2e-failure-summary.ts";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

const GREEN = {
  passed: 231,
  failed: 0,
  flaky: 0,
  skipped: 0,
  didNotRun: 0,
  interrupted: 0,
} as const;
const RED = {
  passed: 79,
  failed: 10,
  flaky: 0,
  skipped: 0,
  didNotRun: 142,
  interrupted: 0,
} as const;

const entry = (over: Partial<ReturnType<typeof toFailureEntry>> = {}) => ({
  spec: "tests/import.spec.ts:212",
  title: "imports pasted data through the worker",
  step: "expect.toHaveLength(payloads)",
  error: "Error: expect(received).toHaveLength(expected)",
  ...over,
});

const testCase = (
  outcome: "skipped" | "expected" | "unexpected" | "flaky",
  results: Array<{ status: string }> = [],
  expectedStatus = "passed",
) => ({ outcome: () => outcome, results, expectedStatus });

// --- a1: the error line ------------------------------------------------------

test("a1 takes the first non-empty line and strips Playwright's ANSI colouring", () => {
  const esc = String.fromCharCode(27);
  const body = `\n${esc}[31mError: expect(received).toHaveLength(expected)${esc}[39m\n\nExpected length: 1\n`;
  assert.equal(firstErrorLine(body), "Error: expect(received).toHaveLength(expected)");
});

test("a1 an empty or absent body degrades to a placeholder instead of throwing", () => {
  assert.equal(firstErrorLine(undefined), E2E_UNPARSED_ERROR);
  assert.equal(firstErrorLine("\n  \n"), E2E_UNPARSED_ERROR);
});

test("a1 a long body is clipped with an ellipsis", () => {
  assert.equal(firstErrorLine("x".repeat(200), 10), `${"x".repeat(10)}…`);
});

// --- a2: the failing step ----------------------------------------------------

test("a2 reports the DEEPEST errored step, not the errored ancestor", () => {
  const steps = [
    { title: "Before Hooks", steps: [] },
    {
      title: "test.step outer",
      error: {},
      steps: [
        { title: "locator.click", steps: [] },
        { title: "expect.toBeVisible", error: {}, steps: [] },
      ],
    },
  ];
  assert.equal(deepestFailedStep(steps), "expect.toBeVisible");
});

test("a2 a failure attributed to no step falls back to the placeholder", () => {
  const built = toFailureEntry({
    spec: "tests/home.spec.ts:17",
    title: "home route renders",
    steps: [{ title: "Before Hooks", steps: [] }],
    errors: [{ message: "Error: strict mode violation" }],
  });
  assert.deepEqual(built, {
    spec: "tests/home.spec.ts:17",
    title: "home route renders",
    step: E2E_NO_STEP,
    error: "Error: strict mode violation",
  });
});

// --- a3: the outcome tally ---------------------------------------------------

test("a3 an unrun test (no result at all) counts as `did not run`, never as `skipped`", () => {
  const counts = tallyOutcomes([
    testCase("expected", [{ status: "passed" }]),
    testCase("unexpected", [{ status: "failed" }]),
    // The serial chain's collateral: planned, never started.
    testCase("skipped"),
    // A deliberate `test.skip()`: it ran and reported skipped, as expected.
    testCase("skipped", [{ status: "skipped" }], "skipped"),
  ]);
  assert.deepEqual(counts, {
    passed: 1,
    failed: 1,
    flaky: 0,
    skipped: 1,
    didNotRun: 1,
    interrupted: 0,
  });
});

test("a3 an interrupted test is its own bucket, never silently a pass", () => {
  const counts = tallyOutcomes([testCase("skipped", [{ status: "interrupted" }])]);
  assert.equal(counts.interrupted, 1);
  assert.equal(counts.didNotRun, 0);
});

test("a3 the totals line names passed / failed / did not run explicitly", () => {
  assert.equal(
    renderTotals(RED),
    "totals: 79 passed / 10 failed / 142 did not run / 0 skipped / 0 flaky / 0 interrupted",
  );
});

// A failed settings setup skips the dependent projects without a second failure.
const CHAIN = [
  { project: "settings", ...testCase("unexpected", [{ status: "failed" }]) },
  { project: "settings", ...testCase("expected", [{ status: "passed" }]) },
  // A project whose every test passed contributes to NEITHER list.
  { project: "conversations", ...testCase("expected", [{ status: "passed" }]) },
  { project: "decisions", ...testCase("skipped") },
  { project: "decisions", ...testCase("skipped") },
  { project: "messages-inbox", ...testCase("skipped") },
];

test("a4 the breakdown names only the projects that actually have unrun tests", () => {
  const breakdown = tallyProjects(CHAIN);
  assert.deepEqual(breakdown.didNotRun, [
    { project: "decisions", count: 2 },
    { project: "messages-inbox", count: 1 },
  ]);
  assert.deepEqual(breakdown.redProjects, ["settings"]);
});

test("a4 a deliberate test.skip() is not an unrun project", () => {
  // Same shape as a3's `skipped` case: it ran and reported skipped, as
  // expected — the breakdown must not report its project as never started.
  const breakdown = tallyProjects([
    { project: "styleguide", ...testCase("skipped", [{ status: "skipped" }], "skipped") },
  ]);
  assert.deepEqual(breakdown.didNotRun, []);
  assert.deepEqual(breakdown.redProjects, []);
});

test("a4 an interrupted project counts as red — its dependents were skipped by it too", () => {
  const breakdown = tallyProjects([
    { project: "pipeline", ...testCase("skipped", [{ status: "interrupted" }]) },
    { project: "pools", ...testCase("skipped") },
  ]);
  assert.deepEqual(breakdown.redProjects, ["pipeline"]);
  assert.deepEqual(breakdown.didNotRun, [{ project: "pools", count: 1 }]);
});

test("a4 the rendered block names every skipped project, its count, and the red project", () => {
  const counts = { ...RED, failed: 1, didNotRun: 3, passed: 2 };
  const block = renderE2eFailureSummary([entry()], counts, { projects: tallyProjects(CHAIN) });
  assert.ok(block);
  assert.ok(block.includes(`${E2E_DID_NOT_RUN_PREFIX}decisions (2), messages-inbox (1)`), block);
  assert.ok(block.includes(`${E2E_RED_PROJECTS_PREFIX}settings`), block);
  // The project that passed is named by neither line.
  assert.ok(!block.includes("conversations"), block);
  // The totals line still sits directly under the table, breakdown beneath it.
  const lines = block.split("\n");
  assert.equal(lines.at(-4), renderTotals(counts));
  assert.equal(lines.at(-1), E2E_SUMMARY_END);
});

test("a4 unrun tests with no red project say so rather than dropping the line", () => {
  // An interrupt outside any test, or a global timeout: the remainder is real
  // but nothing was attributed to a project. Silence here would read as "the
  // chain is fine", which is the very inference this breakdown exists to stop.
  const block = renderE2eFailureSummary(
    [],
    { ...RED, failed: 0, interrupted: 0 },
    {
      runFailed: true,
      projects: tallyProjects([{ project: "settings", ...testCase("skipped") }]),
    },
  );
  assert.ok(block?.includes(`${E2E_RED_PROJECTS_PREFIX}${E2E_NO_RED_PROJECT}`), String(block));
});

// Anti-vacuity (AC3), in both directions. The first half is the negative pin:
// no unrun test must produce no breakdown line AT ALL — a renderer that always
// emitted the prefix would satisfy every positive assertion above.
test("a4 a run where every project executed prints no breakdown line at all", () => {
  const allRan = tallyProjects([
    { project: "settings", ...testCase("unexpected", [{ status: "failed" }]) },
    { project: "settings", ...testCase("expected", [{ status: "passed" }]) },
  ]);
  assert.deepEqual(allRan.didNotRun, []);
  assert.deepEqual(renderProjectBreakdown(allRan), []);
  const block = renderE2eFailureSummary([entry()], { ...RED, didNotRun: 0 }, { projects: allRan });
  assert.ok(block);
  assert.ok(!block.includes(E2E_DID_NOT_RUN_PREFIX), block);
  assert.ok(!block.includes(E2E_RED_PROJECTS_PREFIX), block);
});

// The second half: an empty breakdown must not swallow the block. This is the
// pin that fails if the breakdown ever becomes the block's only body.
test("a4 an empty breakdown still leaves the table and the totals standing", () => {
  const empty = { didNotRun: [], redProjects: [] };
  const block = renderE2eFailureSummary([entry()], RED, { projects: empty });
  assert.ok(block);
  assert.notEqual(block, "");
  assert.ok(block.includes(renderTotals(RED)), block);
  assert.ok(block.includes("tests/import.spec.ts:212"), block);
  assert.equal(block.split("\n").at(-2), renderTotals(RED));
});

// The scan set itself: an empty walk must not look like a healthy run.
test("a4 an empty test list yields an empty breakdown, never a fabricated one", () => {
  assert.deepEqual(tallyProjects([]), { didNotRun: [], redProjects: [] });
  assert.deepEqual(renderProjectBreakdown({ didNotRun: [], redProjects: [] }), []);
});

// --- a5: the reporter itself — the path CI actually runs ---------------------

/**
 * Everything above tests pure functions. The REPORTER is where they are wired
 * together, and a wiring mistake there is invisible to all of it: collapsing
 * the project lookup to a constant, or forgetting to hand the breakdown to the
 * renderer, both leave every assertion above green while the shipped summary
 * says nothing a reader can act on. Drive `onEnd` directly.
 */
function fakePlannedTest(
  project: string | null,
  outcome: "skipped" | "expected" | "unexpected" | "flaky",
  results: Array<{ status: string }> = [],
) {
  return {
    ...testCase(outcome, results),
    parent: project === null ? undefined : { project: () => ({ name: project }) },
  };
}

function runReporter(
  tests: ReturnType<typeof fakePlannedTest>[],
  status: "passed" | "failed" = "failed",
): string {
  const written: string[] = [];
  const reporter = new E2eFailureSummaryReporter({
    write: (text) => written.push(text),
    // Explicit: GITHUB_STEP_SUMMARY is set on CI, and this test must not append
    // to the real job summary while asserting stdout.
    stepSummaryPath: undefined,
  });
  reporter.onBegin({} as never, { allTests: () => tests } as never);
  reporter.onEnd({ status } as never);
  return written.join("");
}

test("a5 the reporter's own onEnd prints the project names, not just the totals", () => {
  const output = runReporter([
    fakePlannedTest("settings", "unexpected", [{ status: "failed" }]),
    fakePlannedTest("conversations", "expected", [{ status: "passed" }]),
    fakePlannedTest("messages-inbox", "skipped"),
    fakePlannedTest("messages-inbox", "skipped"),
  ]);
  assert.ok(output.includes(`${E2E_DID_NOT_RUN_PREFIX}messages-inbox (2)`), output);
  assert.ok(output.includes(`${E2E_RED_PROJECTS_PREFIX}settings`), output);
  // The project lookup must read the SUITE, not a constant: a reporter that
  // labelled every test alike would still satisfy a `did not run by project:`
  // prefix check, and would be exactly as uninformative as the bare number.
  assert.ok(!output.includes(E2E_NO_PROJECT), output);
  assert.ok(output.includes("1 failed"), output);
});

test("a5 a test with no project suite lands in one named bucket, never in none", () => {
  const output = runReporter([
    fakePlannedTest(null, "unexpected", [{ status: "failed" }]),
    fakePlannedTest(null, "skipped"),
  ]);
  assert.ok(output.includes(`${E2E_DID_NOT_RUN_PREFIX}${E2E_NO_PROJECT} (1)`), output);
});

test("a5 the reporter stays silent on a green run", () => {
  assert.equal(
    runReporter([fakePlannedTest("settings", "expected", [{ status: "passed" }])], "passed"),
    "",
  );
});

test("a5 withProjects reads the project off the suite chain", () => {
  assert.deepEqual(
    withProjects([
      fakePlannedTest("settings", "expected", [{ status: "passed" }]),
      fakePlannedTest(null, "skipped"),
    ]).map((test) => test.project),
    ["settings", E2E_NO_PROJECT],
  );
});

// --- b1: a green run prints nothing ------------------------------------------

test("b1 a run with no failures renders no block at all", () => {
  assert.equal(renderE2eFailureSummary([], GREEN), null);
});

test("b1 a run that dies BEFORE any test (no boot, no results) still prints the block", () => {
  // The tally alone sees nothing here — the run's own verdict is the only
  // signal that the lane is red.
  const empty = {
    passed: 0,
    failed: 0,
    flaky: 0,
    skipped: 0,
    didNotRun: 0,
    interrupted: 0,
  } as const;
  const block = renderE2eFailureSummary([], empty, { runFailed: true });
  assert.ok(block?.includes(E2E_NO_ENTRY_LINE));
  assert.ok(block?.includes(renderTotals(empty)));
});

// --- b2: the failing block ---------------------------------------------------

test("b2 the block is marker-delimited and carries the table plus the totals", () => {
  const block = renderE2eFailureSummary([entry()], RED);
  assert.ok(block);
  const lines = block.split("\n");
  assert.equal(lines[0], E2E_SUMMARY_BEGIN);
  assert.equal(lines.at(-1), E2E_SUMMARY_END);
  assert.match(lines[1] ?? "", /^spec {2,}test {2,}step {2,}error$/);
  assert.ok(lines[2]?.startsWith("tests/import.spec.ts:212  "));
  assert.equal(lines.at(-2), renderTotals(RED));
});

test("b2 Japanese titles are padded by DISPLAY width, so the columns stay aligned", () => {
  const block = renderE2eFailureSummary([entry(), entry({ title: "ascii title" })], RED);
  assert.ok(block);
  const [wide, narrow] = block.split("\n").slice(2, 4);
  assert.ok(wide && narrow);
  assert.equal(
    displayWidth(wide.slice(0, wide.indexOf("Error"))),
    displayWidth(narrow.slice(0, narrow.indexOf("Error"))),
  );
});

test("b2 a failure that produced no entry still reports the totals", () => {
  const block = renderE2eFailureSummary([], RED);
  assert.ok(block?.includes(E2E_NO_ENTRY_LINE));
  assert.ok(block?.includes(renderTotals(RED)));
});

// --- b3: both channels -------------------------------------------------------

test("b3 the block goes to stdout AND to the GitHub step summary", () => {
  const path = join(makeTempDir("e2e-summary-"), "summary.md");
  writeFileSync(path, "existing\n");
  const block = renderE2eFailureSummary([entry()], RED);
  assert.ok(block);
  const written: string[] = [];
  writeE2eFailureSummary(block, { write: (t) => written.push(t), stepSummaryPath: path });
  assert.deepEqual(written, [`${block}\n`]);
  const summary = readFileSync(path, "utf8");
  assert.ok(summary.startsWith("existing\n"), "the step summary is appended, never overwritten");
  assert.ok(summary.includes("### E2E failure summary"));
  assert.ok(summary.includes(block));
});

test("b3 an unwritable step summary degrades to a note, never to a reporter crash", () => {
  const block = renderE2eFailureSummary([entry()], RED);
  assert.ok(block);
  const written: string[] = [];
  // A directory path: appendFileSync throws EISDIR.
  const directory = makeTempDir("e2e-summary-");
  writeE2eFailureSummary(block, { write: (t) => written.push(t), stepSummaryPath: directory });
  assert.equal(written[0], `${block}\n`);
  assert.match(written[1] ?? "", /could not append to the step summary/);
});

test("b3 no step-summary path (a local run) still writes stdout", () => {
  const block = renderE2eFailureSummary([entry()], RED);
  assert.ok(block);
  const written: string[] = [];
  writeE2eFailureSummary(block, { write: (t) => written.push(t), stepSummaryPath: undefined });
  assert.deepEqual(written, [`${block}\n`]);
});

// --- c: helpers --------------------------------------------------------------

test("c the spec path is reported relative to the e2e package root", () => {
  assert.equal(
    relativeSpec("/repo/apps/web-e2e/tests/home.spec.ts", "/repo/apps/web-e2e"),
    "tests/home.spec.ts",
  );
  // A file outside the root keeps its absolute path rather than growing `../`.
  assert.equal(relativeSpec("/elsewhere/x.spec.ts", "/repo/apps/web-e2e"), "/elsewhere/x.spec.ts");
});

test("c clip counts a wide character as two columns", () => {
  assert.equal(displayWidth("東京"), 4);
  assert.equal(clip("東京都", 4), "東京…");
  assert.equal(clip("abc", 10), "abc");
});
