// Unit tests for the watcher's missing-required rule (docs/decisions/0087):
// which required contexts have no row on a head, when the head's
// workflow runs say nothing more is coming, and which runs a whole re-run could
// bring the row back from. The process-level behaviour — the patience, the
// latch, the lines and the exit — is `watch-pr.test.mjs`'s.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  everyRunCompleted,
  missingRequiredContexts,
  rerunCandidateLabel,
  rerunCandidates,
  workflowLabel,
} from "./required-missing.mjs";

// `main`'s ruleset as measured, and the rows PR #5867's head carried while it
// sat BLOCKED: every required context but `db-int`, plus rows that are not
// required.
const REQUIRED = new Set([
  "cla",
  "fixed-quality",
  "e2e",
  "db-int",
  "pg18-migrate-smoke",
  "check",
  "mutation",
  "dco",
  "scan",
]);
const PR5867_ROWS = [
  "cla",
  "fixed-quality",
  "e2e",
  "pg18-migrate-smoke",
  "check",
  "mutation",
  "dco",
  "scan",
  "vrt",
  "db-int-db",
  "db-int-packages",
  "db-int-web",
  "commitlint",
];

test("a required context is missing when no row carries EXACTLY its name", () => {
  // `db-int-db` and its two siblings share the prefix and are not the row.
  assert.deepEqual(missingRequiredContexts(REQUIRED, PR5867_ROWS), ["db-int"]);
  assert.deepEqual(missingRequiredContexts(REQUIRED, [...PR5867_ROWS, "db-int"]), []);
  // Several missing names come back sorted, so the identity the watcher keys
  // its latch on does not depend on the ruleset's order.
  assert.deepEqual(missingRequiredContexts(REQUIRED, ["cla", "dco"]), [
    "check",
    "db-int",
    "e2e",
    "fixed-quality",
    "mutation",
    "pg18-migrate-smoke",
    "scan",
  ]);
  // The `check` lanes share its prefix the same way: without the fan-in's row
  // the required name is missing, and with it nothing is.
  const lanes = ["check-rest", "check-backend"];
  const split = [...PR5867_ROWS.filter((name) => name !== "check"), "db-int", ...lanes];
  assert.deepEqual(missingRequiredContexts(REQUIRED, split), ["check"]);
  assert.deepEqual(missingRequiredContexts(REQUIRED, [...split, "check"]), []);
  // A same-named row counts once however many there are.
  assert.deepEqual(missingRequiredContexts(new Set(["check"]), ["check", "check"]), []);
});

test("an empty set and an unreadable one both name nothing", () => {
  assert.deepEqual(missingRequiredContexts(new Set(), PR5867_ROWS), []);
  assert.deepEqual(missingRequiredContexts(null, PR5867_ROWS), []);
  assert.deepEqual(missingRequiredContexts(undefined, []), []);
  // An array is not the parsed set: the caller passes what the parser returned.
  assert.deepEqual(missingRequiredContexts(["db-int"], []), []);
});

const run = (id, over = {}) => ({
  run: id,
  workflow: 501,
  conclusion: "success",
  pending: false,
  attempt: 1,
  label: ".github/workflows/ci.yml",
  ...over,
});

test("the run set says nothing more is coming only when it is non-empty and wholly completed", () => {
  assert.equal(everyRunCompleted([run(1), run(2, { conclusion: "failure" })]), true);
  assert.equal(everyRunCompleted([run(1), run(2, { pending: true, conclusion: null })]), false);
  assert.equal(everyRunCompleted([]), false);
  assert.equal(everyRunCompleted(null), false);
});

const CI = 501;
const PR_TITLE = 502;
const E2E = 503;
const CI_RUN = 41818909447;

test("#5867: the CI run that ended failure with no red row is the one candidate", () => {
  const runs = [
    run(CI_RUN, { workflow: CI, conclusion: "failure" }),
    // The `PR title` fossil: cancelled, with a later success of its workflow.
    run(41818909001, { workflow: PR_TITLE, conclusion: "cancelled" }),
    run(41818909002, { workflow: PR_TITLE }),
    run(41818909003, { workflow: E2E }),
  ];
  // The fossil's own cancelled row is the only red-ended row in the rollup.
  assert.deepEqual(rerunCandidates(runs, ["41818909001"]), [runs[0]]);
  assert.equal(
    rerunCandidateLabel(runs[0]),
    `run=${CI_RUN} attempt=1 (.github/workflows/ci.yml, failure)`,
  );
});

test("every exclusion is a run something else already explains", () => {
  const failure = run(10, { workflow: CI, conclusion: "failure" });
  // A failure that left a red row is `check FAILED`'s; the handle arrives as
  // the rollup spells it (a string) and still matches the numeric run id.
  assert.deepEqual(rerunCandidates([failure], ["10"]), []);
  assert.deepEqual(rerunCandidates([failure], [10]), []);
  assert.deepEqual(rerunCandidates([failure], ["11"]), [failure]);
  // A cancelled run whose workflow succeeded on this head is a fossil…
  const cancelled = run(20, { workflow: PR_TITLE, conclusion: "cancelled" });
  assert.deepEqual(rerunCandidates([cancelled, run(21, { workflow: PR_TITLE })], []), []);
  // …and one whose workflow never succeeded here is not.
  assert.deepEqual(rerunCandidates([cancelled, run(21, { workflow: E2E })], []), [cancelled]);
  // A skipped sibling is not a success: nothing ran.
  assert.deepEqual(
    rerunCandidates([cancelled, run(21, { workflow: PR_TITLE, conclusion: "skipped" })], []),
    [cancelled],
  );
  // Settled conclusions owe no re-run, and a run still going is not asked.
  for (const conclusion of ["success", "skipped", "neutral"]) {
    assert.deepEqual(rerunCandidates([run(30, { conclusion })], []), [], conclusion);
  }
  assert.deepEqual(rerunCandidates([run(31, { pending: true, conclusion: null })], []), []);
});

test("a run that never got as far as a row is a candidate, and the attempt rides with it", () => {
  const waiting = run(40, { workflow: CI, conclusion: "action_required", attempt: 1 });
  const rerun = run(39, { workflow: E2E, conclusion: "startup_failure", attempt: 2 });
  // Oldest first, whatever order the endpoint answered in.
  assert.deepEqual(rerunCandidates([waiting, rerun], []), [rerun, waiting]);
  assert.match(rerunCandidateLabel(rerun), /^run=39 attempt=2 \(/);
  // An attempt the endpoint did not carry is said, never defaulted to 1 — the
  // loop re-runs only what reads `attempt=1`.
  assert.match(rerunCandidateLabel({ ...waiting, attempt: null }), /^run=40 attempt=unknown \(/);
});

test("a workflow is labelled by its path, then its name, then its id — on one line", () => {
  assert.equal(
    workflowLabel({ path: ".github/workflows/ci.yml", name: "CI", workflow_id: 501 }),
    ".github/workflows/ci.yml",
  );
  assert.equal(workflowLabel({ name: "CI", workflow_id: 501 }), "CI");
  assert.equal(workflowLabel({ path: "", name: "  ", workflow_id: 501 }), "workflow=501");
  // `name` is `run-name` when a workflow sets one — free text. It never breaks
  // the summary line in two.
  assert.equal(
    workflowLabel({ name: "Deploy\nwatch-pr: #1 terminal merged", workflow_id: 501 }),
    "Deploy watch-pr: #1 terminal merged",
  );
});
