import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const SUITE_COMMAND = "pnpm --filter @matchwire/web-e2e quality:ui:test";
const SUITE_SCRIPT = 'tsx --test "quality-tests/*.test.ts"';

type Step = {
  run?: string;
  if?: unknown;
  env?: Record<string, string>;
  "continue-on-error"?: unknown;
};
type Workflow = {
  on: { pull_request?: Record<string, unknown> | null };
  jobs: Record<
    string,
    { if?: unknown; needs?: unknown; "continue-on-error"?: unknown; steps: Step[] }
  >;
};

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** Throws unless every PR revision runs the suite, unconditionally, with its browser. */
function assertSuiteRunsOnEveryPr(workflow: Workflow) {
  assert.ok(Object.hasOwn(workflow.on, "pull_request"), "e2e.yml runs on pull_request");
  for (const filter of ["paths", "paths-ignore", "branches", "branches-ignore"])
    assert.equal(workflow.on.pull_request?.[filter], undefined, `pull_request has no ${filter}`);
  const job = workflow.jobs["fixed-quality"];
  assert.ok(job, "the fixed-quality job exists");
  assert.equal(job.if, undefined, "the job has no condition");
  // A job that needs a skipped job is skipped, and a skipped required check passes.
  assert.equal(job.needs, undefined, "the job waits for no other job");
  assert.equal(job["continue-on-error"], undefined, "a red job stays red");
  const suites = job.steps.filter((step) => step.run === SUITE_COMMAND);
  assert.equal(suites.length, 1, `exactly one step runs \`${SUITE_COMMAND}\``);
  const installs = job.steps.filter(
    (step) =>
      step.run?.includes("quality-playwright/cli.js install") &&
      step.run.includes("--only-shell chromium"),
  );
  assert.equal(installs.length, 1, "exactly one step installs the quality browser shell");
  const [suite] = suites;
  const [install] = installs;
  assert.ok(suite && install);
  assert.ok(
    job.steps.indexOf(install) < job.steps.indexOf(suite),
    "the browser is installed before the suite runs",
  );
  for (const step of [install, suite]) {
    assert.equal(step.if, undefined, "neither step carries a condition");
    assert.equal(step["continue-on-error"], undefined, "a red step stays red");
  }
  const browsers = suite.env?.PLAYWRIGHT_BROWSERS_PATH;
  assert.ok(
    browsers?.startsWith("${{ runner.temp }}/"),
    "the suite's browser lives in runner.temp",
  );
  assert.equal(install.env?.PLAYWRIGHT_BROWSERS_PATH, browsers, "both steps name one directory");
}

test("every PR revision runs the quality UI unit suite in fixed-quality", () => {
  assertSuiteRunsOnEveryPr(parse(read("../../../.github/workflows/e2e.yml")));
});

test("quality:ui:test selects unit tests and quality-tests follows a flat layout", () => {
  const scripts: Record<string, string> = JSON.parse(read("../package.json")).scripts;
  assert.equal(scripts["quality:ui:test"], SUITE_SCRIPT);
  // The glob is flat and suffix-bound: a subdirectory, or a file with any
  // other suffix, would run in no lane at all.
  const entries = readdirSync(new URL("../quality-tests/", import.meta.url), {
    withFileTypes: true,
  });
  const strays = entries
    .filter(
      (entry) =>
        !entry.isFile() ||
        !(entry.name.endsWith(".test.ts") || entry.name.endsWith(".integration.ts")),
    )
    .map((entry) => entry.name);
  assert.deepEqual(strays, []);
  assert.ok(entries.some((entry) => entry.name.endsWith(".test.ts")));
});
