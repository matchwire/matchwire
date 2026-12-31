// Print the failing test, step and error in the job log so a reviewer can diagnose a
// failure without retrieving artifacts. Keep markers around the table for automated
// readers.
import { appendFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
  TestStep,
} from "@playwright/test/reporter";

export const E2E_SUMMARY_BEGIN = "--- E2E FAILURE SUMMARY ---";
export const E2E_SUMMARY_END = "--- END E2E FAILURE SUMMARY ---";
export const E2E_NO_ENTRY_LINE =
  "no test carried a failure body — the run failed outside the tests (see the errors above)";
/** Stands in when an error body has no readable first line. */
export const E2E_UNPARSED_ERROR = "(no error body)";
/** Stands in when the failure was not attributed to any step. */
export const E2E_NO_STEP = "-";

export type E2eFailureEntry = {
  /** `tests/import.spec.ts:212`, relative to the e2e package root. */
  spec: string;
  /** The test's own title. */
  title: string;
  /** Deepest step carrying the error, or `-`. */
  step: string;
  /** First readable line of the first error body. */
  error: string;
};

/**
 * Playwright's own outcome buckets. `didNotRun` is the count this lane exists
 * for — the serial chain's silent remainder.
 */
export type E2eOutcomeCounts = {
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  didNotRun: number;
  interrupted: number;
};

/** Playwright colourises failure bodies; parse the plain text. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const stripAnsi = (text: string): string => text.replace(ANSI, "");

// A crude East-Asian wide-character test: the table's `test` and `step`
// columns carry Japanese titles, and padding by code-unit count would leave
// the log's columns visibly ragged — the one thing a triage table must not be.
const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;
const WIDE_CHARACTER_COLUMNS = 2;

export function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) width += WIDE.test(character) ? WIDE_CHARACTER_COLUMNS : 1;
  return width;
}

/** Truncate to `max` display columns, marking the cut with an ellipsis. */
export function clip(text: string, max: number): string {
  let width = 0;
  let out = "";
  for (const character of text) {
    const step = WIDE.test(character) ? WIDE_CHARACTER_COLUMNS : 1;
    if (width + step > max) return `${out}…`;
    width += step;
    out += character;
  }
  return out;
}

/** First non-empty line of an error body, ANSI-stripped and clipped. */
export function firstErrorLine(message: string | undefined, max = 96): string {
  const line = stripAnsi(message ?? "")
    .split("\n")
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0);
  return line === undefined ? E2E_UNPARSED_ERROR : clip(line, max);
}

export type StepLike = { title: string; error?: unknown; steps?: readonly StepLike[] };

/**
 * Title of the DEEPEST step carrying an error. Playwright marks every ancestor
 * of a failing step as errored too, so the shallowest match would always be
 * the outermost hook — the deepest one is the actual action that failed.
 */
export function deepestFailedStep(steps: readonly StepLike[] | undefined): string | null {
  for (const step of steps ?? []) {
    if (step.error === undefined || step.error === null) continue;
    return deepestFailedStep(step.steps) ?? step.title;
  }
  return null;
}

export type ErrorLike = { message?: string };

export function toFailureEntry(input: {
  spec: string;
  title: string;
  steps?: readonly StepLike[];
  errors: readonly ErrorLike[];
}): E2eFailureEntry {
  return {
    spec: input.spec,
    title: input.title,
    step: deepestFailedStep(input.steps) ?? E2E_NO_STEP,
    error: firstErrorLine(input.errors[0]?.message),
  };
}

export type TestCaseLike = {
  outcome: () => "skipped" | "expected" | "unexpected" | "flaky";
  results: ReadonlyArray<{ status: string }>;
  expectedStatus: string;
};

/**
 * Bucket ONE planned test. Mirrors Playwright's own summary computation
 * (`lib/runner/index.js`): an `outcome() === "skipped"` test with NO result, or
 * one that was never expected to skip, is a test that DID NOT RUN — the serial
 * chain's collateral — not a deliberate `test.skip()`.
 *
 * The totals and the per-project breakdown share this one classifier, so the
 * two can never disagree about what "did not run" means.
 */
function bucketOf(test: TestCaseLike): keyof E2eOutcomeCounts {
  switch (test.outcome()) {
    case "expected":
      return "passed";
    case "unexpected":
      return "failed";
    case "flaky":
      return "flaky";
    default:
      if (test.results.some((result) => result.status === "interrupted")) return "interrupted";
      if (test.results.length === 0 || test.expectedStatus !== "skipped") return "didNotRun";
      return "skipped";
  }
}

export function tallyOutcomes(tests: readonly TestCaseLike[]): E2eOutcomeCounts {
  const counts: E2eOutcomeCounts = {
    passed: 0,
    failed: 0,
    flaky: 0,
    skipped: 0,
    didNotRun: 0,
    interrupted: 0,
  };
  for (const test of tests) counts[bucketOf(test)] += 1;
  return counts;
}

/** A planned test plus the project it was planned under. */
export type ProjectTestCaseLike = TestCaseLike & { project: string };

/**
 * Which projects were skipped, and which project's red skipped them. Both
 * lists keep first-encounter order — `Suite.allTests()` walks projects in
 * `dependencies` order, so the breakdown reads as the chain that broke.
 */
export type E2eProjectBreakdown = {
  didNotRun: readonly { project: string; count: number }[];
  redProjects: readonly string[];
};

export const E2E_DID_NOT_RUN_PREFIX = "did not run by project: ";
export const E2E_RED_PROJECTS_PREFIX = "red projects (their dependents never ran): ";
/** Stands in when the run has unrun tests but no project-level failure (an interrupt, a global timeout). */
export const E2E_NO_RED_PROJECT = "(none)";
/** Stands in when a test carries no project (a config without named projects). */
export const E2E_NO_PROJECT = "(no project)";

export function tallyProjects(tests: readonly ProjectTestCaseLike[]): E2eProjectBreakdown {
  const didNotRun = new Map<string, number>();
  const redProjects = new Set<string>();
  for (const test of tests) {
    const bucket = bucketOf(test);
    if (bucket === "didNotRun") didNotRun.set(test.project, (didNotRun.get(test.project) ?? 0) + 1);
    else if (bucket === "failed" || bucket === "interrupted") redProjects.add(test.project);
  }
  return {
    didNotRun: [...didNotRun].map(([project, count]) => ({ project, count })),
    redProjects: [...redProjects],
  };
}

/**
 * The breakdown lines, or NONE at all when nothing was skipped — a run whose
 * every project executed says nothing about projects, exactly as today.
 * The gate is the breakdown's own evidence, never the separately-computed
 * total, so the lines can never claim a project the walk did not see.
 */
export function renderProjectBreakdown(breakdown: E2eProjectBreakdown): string[] {
  if (breakdown.didNotRun.length === 0) return [];
  const skipped = breakdown.didNotRun
    .map(({ project, count }) => `${project} (${count})`)
    .join(", ");
  const red =
    breakdown.redProjects.length === 0 ? E2E_NO_RED_PROJECT : breakdown.redProjects.join(", ");
  return [`${E2E_DID_NOT_RUN_PREFIX}${skipped}`, `${E2E_RED_PROJECTS_PREFIX}${red}`];
}

export function renderTotals(counts: E2eOutcomeCounts): string {
  return [
    `totals: ${counts.passed} passed`,
    `${counts.failed} failed`,
    `${counts.didNotRun} did not run`,
    `${counts.skipped} skipped`,
    `${counts.flaky} flaky`,
    `${counts.interrupted} interrupted`,
  ].join(" / ");
}

type Row = readonly [string, string, string, string];

const HEADERS: Row = ["spec", "test", "step", "error"];

function renderTable(entries: readonly E2eFailureEntry[]): string[] {
  const rows: Row[] = entries.map((entry) => [
    entry.spec,
    clip(entry.title, 44),
    clip(entry.step, 36),
    entry.error,
  ]);
  const width = (column: 0 | 1 | 2 | 3): number =>
    Math.max(displayWidth(HEADERS[column]), ...rows.map((row) => displayWidth(row[column])));
  const widths = [width(0), width(1), width(2), width(3)] as const;
  const pad = (text: string, to: number): string =>
    text + " ".repeat(Math.max(0, to - displayWidth(text)));
  // Only the last column is left un-padded, so a long error never trails
  // whitespace into the log.
  const line = (cells: Row): string =>
    [pad(cells[0], widths[0]), pad(cells[1], widths[1]), pad(cells[2], widths[2]), cells[3]].join(
      "  ",
    );
  return [line(HEADERS), ...rows.map(line)];
}

/**
 * The whole block, or null when the run had no failures (a green run prints
 * nothing at all — the lane's log stays exactly as it is today).
 *
 * `runFailed` is the run's own verdict, and it is NOT redundant with the
 * counts: a webServer that never boots, or a throwing `globalSetup`, fails
 * the lane with zero test results — the exact red the tally alone cannot see.
 */
export function renderE2eFailureSummary(
  entries: readonly E2eFailureEntry[],
  counts: E2eOutcomeCounts,
  options: { runFailed?: boolean; projects?: E2eProjectBreakdown } = {},
): string | null {
  const isGreenRun = counts.failed === 0 && counts.interrupted === 0 && options.runFailed !== true;
  if (isGreenRun) return null;
  const body = entries.length === 0 ? [E2E_NO_ENTRY_LINE] : renderTable(entries);
  const breakdown = options.projects === undefined ? [] : renderProjectBreakdown(options.projects);
  return [E2E_SUMMARY_BEGIN, ...body, "", renderTotals(counts), ...breakdown, E2E_SUMMARY_END].join(
    "\n",
  );
}

/**
 * stdout is the primary channel; `GITHUB_STEP_SUMMARY` is the insurance
 * against the `line` reporter's failure dump pushing the table out of view.
 */
export type WriteOptions = {
  write?: (text: string) => void;
  stepSummaryPath?: string | undefined;
};

export function writeE2eFailureSummary(block: string, options: WriteOptions = {}): void {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  write(`${block}\n`);
  const stepSummaryPath =
    "stepSummaryPath" in options ? options.stepSummaryPath : process.env.GITHUB_STEP_SUMMARY;
  if (!stepSummaryPath) return;
  try {
    appendFileSync(
      stepSummaryPath,
      `\n### E2E failure summary\n\n\`\`\`\n${block}\n\`\`\`\n`,
      "utf8",
    );
  } catch (error) {
    // The block is already on stdout, which is the primary channel — an
    // unwritable step-summary file must not turn a diagnosis into a reporter
    // crash on a run that is red for its own reasons.
    write(`e2e failure summary: could not append to the step summary (${String(error)})\n`);
  }
}

const E2E_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** `/abs/apps/web-e2e/tests/import.spec.ts` → `tests/import.spec.ts`. */
export function relativeSpec(file: string, root = E2E_ROOT): string {
  const rel = relative(root, file);
  return rel === "" || rel.startsWith("..") ? file : rel;
}

/**
 * A planned test as the REPORTER sees it — the project name lives on the
 * suite chain, not on the case. Structural so the unit tests can drive
 * {@link E2eFailureSummaryReporter} without a browser or a Playwright run.
 */
export type PlannedTestLike = TestCaseLike & {
  parent?: { project?: () => { name: string } | undefined } | undefined;
};

/**
 * Attach each planned test's project. `Suite.project()` climbs to the project
 * suite from anywhere in the chain; a config without named projects has none,
 * so the tests still land in ONE named bucket rather than vanishing.
 * Projected into a plain shape rather than stamping a field onto Playwright's
 * own objects.
 */
export function withProjects(tests: readonly PlannedTestLike[]): ProjectTestCaseLike[] {
  return tests.map((test) => ({
    project: test.parent?.project?.()?.name || E2E_NO_PROJECT,
    outcome: () => test.outcome(),
    results: test.results,
    expectedStatus: test.expectedStatus,
  }));
}

export class E2eFailureSummaryReporter implements Reporter {
  private readonly entries: E2eFailureEntry[] = [];
  private rootSuite: Suite | undefined;
  private readonly options: WriteOptions;

  /**
   * Playwright constructs a reporter with the config's own options object, so
   * the default is the real stdout write; the unit tests pass a recorder here
   * — the seam that makes `onEnd` (the path CI actually runs) assertable.
   */
  constructor(options: WriteOptions = {}) {
    this.options = options;
  }

  onBegin(_config: FullConfig, suite: Suite): void {
    this.rootSuite = suite;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === "passed" || result.status === "skipped") return;
    this.entries.push(
      toFailureEntry({
        spec: `${relativeSpec(test.location.file)}:${test.location.line}`,
        title: test.title,
        steps: result.steps as unknown as readonly (TestStep & StepLike)[],
        errors: result.errors,
      }),
    );
  }

  onEnd(result: FullResult): void {
    const tests = this.rootSuite?.allTests() ?? [];
    const block = renderE2eFailureSummary(this.entries, tallyOutcomes(tests), {
      runFailed: result.status !== "passed",
      projects: tallyProjects(withProjects(tests)),
    });
    if (block) writeE2eFailureSummary(block, this.options);
  }
}

export default E2eFailureSummaryReporter;
