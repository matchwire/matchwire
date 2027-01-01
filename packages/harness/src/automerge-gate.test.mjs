// Acceptance tests for automerge-gate.mjs (docs/decisions/0007),
// covering the gate contract: mixed green and failed rows block with `failing
// checks`; pending rows block; conclusions are an allowlist; a refused gh
// query or a total_count mismatch blocks with `gate query failed`; zero
// check-runs block even on a "success" combined status; same-named rows never
// dedupe; the gate's own `automerge` run is excluded; the combined status
// blocks on failure/pending and an empty status list is success; every decision
// input is logged before the verdict. `gh` is stubbed via PATH: it appends
// every invocation to $GATE_TEST_LOG and answers from GATE_TEST_* env vars /
// fixture files, one fixture per PAGE.
//
// The paging loop behind those reads is shared with the whole-stack merge driver
// (`paged-read.mjs`). The skip sentences stay here, and so does
// the evidence for them: the paged-read block below gives each of the shared rule's
// three failure reasons a witness on this side, and reads a list that spans two
// pages.
import assert from "node:assert/strict";
import { GH_ENVELOPE_HEAD } from "./gh-envelope-fixture.mjs";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "automerge-gate.mjs");
const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

// Give page 2 its own rows so a repeated read of page 1 changes the verdict.
//
// The page number is read off the URL: `page=` is last on every URL the shared
// rule builds, so stripping through the final one leaves the digits. Page N comes
// from `${base}_N`, and page 1 falls back to `$base` so every existing
// single-page test keeps its one env var.
const SERVE_PAGE = `serve_page() {
  p="\${1##*page=}"
  case "$p" in ""|*[!0-9]*) p=0 ;; esac
  eval "f=\\\${$2_$p:-}"
  if [ -z "$f" ] && [ "$p" = 1 ]; then eval "f=\\\${$2:-}"; fi
  if [ -n "$f" ]; then cat "$f"; else printf '{"total_count":0,"%s":[]}\\n' "$3"; fi
}`;

const GH_STUB = `#!/bin/sh
${GH_ENVELOPE_HEAD}echo "$@" >> "$GATE_TEST_LOG"
echo "\${GH_TOKEN:-none}" >> "$GATE_TEST_LOG.tokens"
${SERVE_PAGE}
case "$1" in
  api)
    case "$2" in
      *"/check-runs"*)
        # GATE_TEST_503_LEFT names a file holding how many more reads answer 503.
        left=$(cat "\${GATE_TEST_503_LEFT:-/dev/null}" 2>/dev/null)
        if [ "\${left:-0}" -gt 0 ]; then
          echo $((left-1)) > "$GATE_TEST_503_LEFT"; echo "gh: HTTP 503" >&2; exit 1
        fi
        if [ -n "\${GATE_TEST_FAIL_CHECK_RUNS:-}" ]; then
          echo "gh: HTTP 403: Resource not accessible by personal access token" >&2; exit 1
        fi
        serve_page "$2" GATE_TEST_CHECK_RUNS check_runs
        ;;
      *"/status"*)
        if [ -n "\${GATE_TEST_FAIL_STATUS:-}" ]; then echo "gh: HTTP 403" >&2; exit 1; fi
        if [ -n "\${GATE_TEST_STATUS:-}" ]; then cat "$GATE_TEST_STATUS"
        else printf '{"state":"pending","statuses":[]}\\n'; fi
        ;;
      *"/actions/runs"*)
        if [ -n "\${GATE_TEST_FAIL_RUNS:-}" ]; then
          echo "gh: HTTP 403: Resource not accessible by integration" >&2; exit 1
        fi
        serve_page "$2" GATE_TEST_RUNS workflow_runs
        ;;
    esac
    ;;
esac
`;

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "automerge-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(gh, GH_STUB);
  chmodSync(gh, 0o755);
  return { root, bin, log: join(root, "gh.log") };
}

let fixtureFileCount = 0;
function jsonFile(fixture, value) {
  fixtureFileCount += 1;
  const path = join(fixture.root, `fixture-${fixtureFileCount}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function checkRun(name, status, conclusion, suite = 1, app = "github-actions") {
  return { name, status, conclusion, check_suite: { id: suite }, app: { slug: app } };
}

function checkRunsPayload(runs, totalCount = runs.length) {
  return { total_count: totalCount, check_runs: runs };
}

// A workflow run as returned by `repos/{repo}/actions/runs?head_sha=…` — the
// supersession lineage joins check-run rows (check_suite.id) to these
// (check_suite_id), and compares workflow_id + id. `status` is what the
// row-membership rule reads; a run here is finished unless a test says
// otherwise, and `extra` carries the fields only that rule's tests need.
function workflowRun(id, workflowId, suite, conclusion, extra = {}) {
  return {
    id,
    workflow_id: workflowId,
    check_suite_id: suite,
    conclusion,
    status: "completed",
    ...extra,
  };
}

function workflowRunsPayload(runs, totalCount = runs.length) {
  return { total_count: totalCount, workflow_runs: runs };
}

// Pages 2..n of one endpoint, as the env vars the stub reads. Page 1 keeps its
// own variable, so nothing that reads one page has to know pages exist.
function pageEnv(fixture, base, payloads = []) {
  return Object.fromEntries(
    payloads.map((payload, index) => [`${base}_${index + 2}`, jsonFile(fixture, payload)]),
  );
}

function runGate(
  fixture,
  {
    runs,
    totalCount,
    runsPages,
    status,
    workflowRuns,
    workflowRunsTotalCount,
    workflowRunsPages,
    env = {},
    args = ["--sha", HEAD_SHA],
  } = {},
) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      // No real pauses between read attempts (read-retry.ts).
      MW_READ_RETRY_DELAYS_MS: "0,0",
      PATH: `${fixture.bin}${delimiter}${process.env.PATH}`,
      REPO: "acme/widgets",
      GATE_TEST_LOG: fixture.log,
      GATE_TEST_CHECK_RUNS: jsonFile(fixture, checkRunsPayload(runs ?? [], totalCount)),
      ...pageEnv(fixture, "GATE_TEST_CHECK_RUNS", runsPages),
      GATE_TEST_RUNS: jsonFile(
        fixture,
        workflowRunsPayload(workflowRuns ?? [], workflowRunsTotalCount),
      ),
      ...pageEnv(fixture, "GATE_TEST_RUNS", workflowRunsPages),
      ...(status ? { GATE_TEST_STATUS: jsonFile(fixture, status) } : {}),
      ...env,
    },
  });
}

// Green/skipped CI rows, the gate's own automerge run mid-flight, and a docker
// `build` check-run already completed:failure must be judged per row.
const MIXED_CHECK_RUNS = [
  checkRun("check", "completed", "success", 11),
  checkRun("check", "completed", "success", 12),
  checkRun("check", "completed", "success", 13),
  checkRun("check", "completed", "success", 14),
  checkRun("dco", "completed", "success", 15),
  checkRun("review", "completed", "success", 16),
  checkRun("scan", "completed", "success", 17),
  checkRun("sbom-scan", "completed", "success", 18),
  checkRun("analyze", "completed", "skipped", 19),
  checkRun("eval", "completed", "skipped", 20),
  checkRun("automerge", "in_progress", null, 21),
  checkRun("build", "completed", "failure", 22),
];

test("green rows cannot shadow a failed build row", (t) => {
  const result = runGate(makeFixture(t), { runs: MIXED_CHECK_RUNS });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
});

test("logging: every decision input (rows, counts, combined status) precedes the verdict", (t) => {
  const result = runGate(makeFixture(t), {
    runs: MIXED_CHECK_RUNS,
    status: { state: "success", statuses: [{ state: "success" }] },
  });
  for (const row of MIXED_CHECK_RUNS) {
    const line = `check-run name=${row.name} status=${row.status} conclusion=${row.conclusion ?? ""}`;
    assert.ok(result.stdout.includes(line), `missing "${line}" in:\n${result.stdout}`);
    assert.match(
      result.stdout,
      new RegExp(`name=${row.name}[^\\n]* suite=${row.check_suite.id} app=${row.app.slug}`),
    );
  }
  assert.match(result.stdout, /check-runs fetched=12 total_count=12 judged=11/);
  assert.match(result.stdout, /combined status state=success statuses=1 effective=success/);
  const verdictAt = result.stdout.indexOf("skip: failing checks");
  assert.ok(verdictAt !== -1, result.stdout);
  assert.ok(
    result.stdout.indexOf("check-run name=build") < verdictAt,
    "inputs must be logged before the verdict",
  );
});

test("a queued/in_progress row among greens blocks as checks pending", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success"), checkRun("build", "queued", null, 2)],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: checks pending/);
});

test("an unexpected conclusion (stale) blocks: green is an allowlist, not a blocklist", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success"), checkRun("build", "completed", "stale", 2)],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
});

test("check-runs query failure (the historical 403) blocks as gate query failed", (t) => {
  const result = runGate(makeFixture(t), { env: { GATE_TEST_FAIL_CHECK_RUNS: "1" } });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: gate query failed \(check-runs query error\)/);
});

test("combined-status query failure blocks as gate query failed", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    env: { GATE_TEST_FAIL_STATUS: "1" },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: gate query failed \(combined-status query error\)/);
});

test("total_count larger than the fetched rows blocks as gate query failed", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    totalCount: 15,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /skip: gate query failed \(fetched 1 check-runs, API total_count=15\)/,
  );
});

// The paged-read four. The paging loop and its partial-read identity are shared with
// the whole-stack merge driver (`paged-read.mjs`), and the mapping from
// its three failure reasons onto this gate's skip sentences stays here — so each
// reason gets a witness of its own. Three of the four read rows BEYOND page one,
// covering both of the gate's call sites and both endings (a list read whole and
// one that runs out short). Only
// the malformed witness answers on page one, and it is here because a reason
// with no witness is what let the fork survive this long.
test("page 2's rows are judged — the gate reads each page, not page one twice", (t) => {
  const fixture = makeFixture(t);
  const result = runGate(fixture, {
    runs: [checkRun("check", "completed", "success", 11)],
    totalCount: 2,
    runsPages: [checkRunsPayload([checkRun("build", "completed", "failure", 12)], 2)],
    status: { state: "success", statuses: [] },
  });
  // The verdict comes from a row that exists ONLY on page 2, so a read that
  // re-served page 1 would report green here.
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  assert.match(result.stdout, /check-run name=build status=completed conclusion=failure suite=12/);
  assert.match(result.stdout, /check-runs fetched=2 total_count=2 judged=2/);
  // Two requests, and the second asked for page 2 by number.
  const ghLog = readFileSync(fixture.log, "utf8");
  assert.equal(ghLog.match(/\/check-runs\?/g).length, 2, ghLog);
  assert.match(ghLog, /check-runs\?per_page=100&page=2/);
});

test("a multi-page read that ends short of total_count blocks with the count it reached", (t) => {
  // The same refusal as the single-page mismatch above, reached the long way: the
  // count says three rows, page 1 carries one and page 2 another, and page 3
  // comes back empty. What the gate must not do is judge the two it has.
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success", 11)],
    totalCount: 3,
    runsPages: [checkRunsPayload([checkRun("dco", "completed", "success", 12)], 3)],
    status: { state: "success", statuses: [] },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /skip: gate query failed \(fetched 2 check-runs, API total_count=3\)/,
  );
  assert.doesNotMatch(result.stdout, /green —/);
});

test("a check-runs payload that is not the envelope blocks as a malformed payload", (t) => {
  // A short read or transport error cannot exercise the gate's mapping for malformed
  // payloads. Check the reason as well as the exit code.
  const fixture = makeFixture(t);
  for (const [why, payload] of [
    ["no count at all", { check_runs: [] }],
    ["a count that is not a number", { total_count: "2", check_runs: [] }],
    ["the rows are not an array", { total_count: 2, check_runs: null }],
    ["the rows are missing", { total_count: 2 }],
  ]) {
    const result = runGate(fixture, { env: { GATE_TEST_CHECK_RUNS: jsonFile(fixture, payload) } });
    assert.equal(result.status, 1, `${why}: ${result.stdout}`);
    assert.match(result.stdout, /skip: gate query failed \(malformed check-runs payload\)/, why);
  }
});

test("the workflow-runs read pages too — a sibling run on page 2 still forgives", (t) => {
  // The gate's SECOND call site through the shared rule, and the arm that shows
  // page 2 reaching the VERDICT rather than only the log: forgiveness needs the
  // cancelled run and its green sibling, and they are on different pages. A read
  // that stopped at page 1, or re-served it, blocks here.
  const fixture = makeFixture(t);
  const result = runGate(fixture, {
    runs: [
      checkRun("check", "completed", "success", 11),
      checkRun("e2e", "completed", "cancelled", 50),
      checkRun("e2e", "completed", "success", 51),
    ],
    workflowRuns: [workflowRun(100, 7, 50, "cancelled")],
    workflowRunsTotalCount: 2,
    workflowRunsPages: [workflowRunsPayload([workflowRun(101, 7, 51, "success")], 2)],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /superseded cancelled check-run name=e2e suite=50 run=100 by newer success run=101 \(workflow 7\)/,
  );
  const ghLog = readFileSync(fixture.log, "utf8");
  assert.match(ghLog, /actions\/runs\?head_sha=[a-f0-9]+&per_page=100&page=2/);
});

test("zero check-runs after automerge exclusion block as no checks yet, even on combined success", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("automerge", "in_progress", null)],
    status: { state: "success", statuses: [{ state: "success" }] },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: no checks yet/);
});

// The merge hold's rows (merge-hold.yml) stand on every head before any CI
// reports. They lift no floor, and they are still judged: a hold added after
// the rail read the labels reaches this gate as a running or red row.
test("a merge-hold row alone is no checks yet, and a red or running one still blocks", (t) => {
  const holdOnly = runGate(makeFixture(t), {
    runs: [checkRun("do-not-merge", "completed", "success", 1)],
  });
  assert.equal(holdOnly.status, 1, holdOnly.stdout);
  assert.match(holdOnly.stdout, /skip: no checks yet/);
  const green = checkRun("check", "completed", "success", 2);
  const red = runGate(makeFixture(t), {
    runs: [green, checkRun("do-not-merge", "completed", "failure", 3)],
  });
  assert.equal(red.status, 1, red.stdout);
  assert.match(red.stdout, /skip: failing checks/);
  const running = runGate(makeFixture(t), {
    runs: [green, checkRun("approval-status", "in_progress", null, 4)],
  });
  assert.equal(running.status, 1, running.stdout);
  assert.match(running.stdout, /skip: checks pending/);
});

test("two same-named rows, one success one failure, block: no name dedupe", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("build", "completed", "success", 1),
      checkRun("build", "completed", "failure", 2),
    ],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
});

test("all green with the gate's own automerge run in_progress passes: self-exclusion", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "success", 1),
      checkRun("automerge", "in_progress", null, 2),
    ],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /automerge-gate: green/);
});

test("combined status failure blocks even with all check-runs green", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    status: { state: "failure", statuses: [{ state: "failure" }] },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
});

test("combined status pending blocks even with all check-runs green", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    status: { state: "pending", statuses: [{ state: "pending" }] },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: checks pending/);
});

test("an empty status list is success: GitHub reports it as state pending", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    status: { state: "pending", statuses: [] },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /combined status state=pending statuses=0 effective=success/);
});

test("all rows green including skipped and neutral pass", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "success", 1),
      checkRun("analyze", "completed", "skipped", 2),
      checkRun("lint", "completed", "neutral", 3),
    ],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /automerge-gate: green — 3 check-run\(s\) green/);
});

// ---- Cancelled-row supersession ------------------------------------------
// A concurrency cancel-in-progress group can freeze a cancelled check-run on
// the head SHA when separate events start the same workflow twice. The gate
// forgives such a row ONLY via workflow-run lineage: same workflow_id, any
// OTHER run id (order-agnostic), conclusion success or skipped. Everything
// else stays fail-closed, and every unforgiven cancelled row logs its reason
// (unresolvable lineage vs no green sibling) before the verdict.

test("cancelled row with a newer success run of the same workflow passes, logged before the verdict", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "success", 11),
      checkRun("e2e", "completed", "cancelled", 50),
      checkRun("e2e", "completed", "success", 51),
    ],
    workflowRuns: [workflowRun(100, 7, 50, "cancelled"), workflowRun(101, 7, 51, "success")],
  });
  assert.equal(result.status, 0, result.stdout);
  const supersededAt = result.stdout.indexOf(
    "superseded cancelled check-run name=e2e suite=50 run=100 by newer success run=101 (workflow 7)",
  );
  const verdictAt = result.stdout.indexOf("automerge-gate: green");
  assert.ok(supersededAt !== -1, result.stdout);
  assert.ok(verdictAt !== -1, result.stdout);
  assert.ok(supersededAt < verdictAt, "supersession must be logged before the verdict");
});

test("cancelled row without any green sibling run blocks, reason logged before the verdict", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "success", 11),
      checkRun("e2e", "completed", "cancelled", 50),
    ],
    workflowRuns: [workflowRun(100, 7, 50, "cancelled")],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  const reasonAt = result.stdout.indexOf(
    "cancelled check-run name=e2e suite=50 run=100 not superseded (no green sibling run, workflow=7)",
  );
  const verdictAt = result.stdout.indexOf("skip: failing checks");
  assert.ok(reasonAt !== -1, result.stdout);
  assert.ok(reasonAt < verdictAt, "non-supersession reason must be logged before the verdict");
});

test("a success run OLDER than the cancelled run supersedes: order-agnostic", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("e2e", "completed", "success", 49),
      checkRun("e2e", "completed", "cancelled", 50),
    ],
    workflowRuns: [workflowRun(99, 7, 49, "success"), workflowRun(100, 7, 50, "cancelled")],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /superseded cancelled check-run name=e2e suite=50 run=100 by older success run=99 \(workflow 7\)/,
  );
});

test("a skipped run of the same workflow supersedes a cancelled row, logged before the verdict", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("conditional-check", "completed", "cancelled", 50),
      checkRun("conditional-check", "completed", "skipped", 51),
    ],
    workflowRuns: [workflowRun(100, 7, 50, "cancelled"), workflowRun(101, 7, 51, "skipped")],
  });
  assert.equal(result.status, 0, result.stdout);
  const supersededAt = result.stdout.indexOf(
    "superseded cancelled check-run name=conditional-check suite=50 run=100 by newer skipped run=101 (workflow 7)",
  );
  const verdictAt = result.stdout.indexOf("automerge-gate: green");
  assert.ok(supersededAt !== -1, result.stdout);
  assert.ok(verdictAt !== -1, result.stdout);
  assert.ok(supersededAt < verdictAt, "supersession must be logged before the verdict");
});

// Only a later success of the same workflow on this head can overturn a
// failure. The larger run ID establishes order. Log both IDs so the reader
// can tell which run decided the verdict.
test("a failure row is superseded by a NEWER success run of the same workflow", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("e2e", "completed", "failure", 50),
      checkRun("e2e", "completed", "success", 51),
    ],
    workflowRuns: [workflowRun(100, 7, 50, "failure"), workflowRun(101, 7, 51, "success")],
  });
  assert.equal(result.status, 0, result.stdout);
  const supersededAt = result.stdout.indexOf(
    "automerge-gate: superseded failed check-run name=e2e suite=50 run=100 by newer success run=101 (workflow 7)",
  );
  const verdictAt = result.stdout.indexOf("automerge-gate: green");
  assert.ok(supersededAt !== -1, result.stdout);
  assert.ok(verdictAt !== -1, result.stdout);
  assert.ok(supersededAt < verdictAt, "supersession must be logged before the verdict");
});

// A title edit can give one head green, red and then green commitlint rows.
// The later success counts by run order, without a workflow allowlist.
test("a failure row from a payload-derived check is superseded by the later success", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("commitlint", "completed", "success", 60),
      checkRun("commitlint", "completed", "failure", 61),
      checkRun("commitlint", "completed", "success", 62),
    ],
    workflowRuns: [
      workflowRun(200, 9, 60, "success"),
      workflowRun(201, 9, 61, "failure"),
      workflowRun(202, 9, 62, "success"),
    ],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /superseded failed check-run name=commitlint suite=61 run=201 by newer success run=202 \(workflow 9\)/,
  );
});

// AC10 — the negatives that keep "a green row never shadows a red one" in its
// real form: a green run from BEFORE the failure is not a newer verdict, and a
// green run of ANOTHER workflow is no verdict on this one at all.
test("a success run OLDER than the failure does not supersede it: the failed rule is ordered", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("commitlint", "completed", "success", 60),
      checkRun("commitlint", "completed", "failure", 61),
    ],
    workflowRuns: [workflowRun(200, 9, 60, "success"), workflowRun(201, 9, 61, "failure")],
  });
  assert.equal(result.status, 1, result.stdout);
  const reasonAt = result.stdout.indexOf(
    "failed check-run name=commitlint suite=61 run=201 not superseded (no later success run, workflow=9)",
  );
  const verdictAt = result.stdout.indexOf("skip: failing checks");
  assert.ok(reasonAt !== -1, result.stdout);
  assert.ok(reasonAt < verdictAt, "non-supersession reason must be logged before the verdict");
  assert.ok(!result.stdout.includes("superseded failed"), result.stdout);
});

test("a newer success run of a DIFFERENT workflow does not supersede a same-named failure row", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "failure", 50),
      checkRun("check", "completed", "success", 51),
    ],
    workflowRuns: [workflowRun(100, 7, 50, "failure"), workflowRun(101, 8, 51, "success")],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  assert.match(result.stdout, /not superseded \(no later success run, workflow=7\)/);
});

// AC18 — the symmetry fixture: a consumer's pull request head as REST reported it, four
// `PR title` runs on one SHA (cancelled, cancelled, failure, success, in run-id
// order). `packages/harness/src/watch-pr.test.mjs` runs the same four through the watcher.
const RETITLE_WORKFLOW = 396770278;
const RETITLE_RUNS = [
  [40313529195, "cancelled"],
  [40313540541, "cancelled"],
  [40313562211, "failure"],
  [40313742814, "success"],
];
test("the four-run retitle head: two cancelled fossils and one failed one, all forgiven by the last success", (t) => {
  const result = runGate(makeFixture(t), {
    runs: RETITLE_RUNS.map(([run, conclusion]) =>
      checkRun("commitlint", "completed", conclusion, run),
    ),
    workflowRuns: RETITLE_RUNS.map(([run, conclusion]) =>
      workflowRun(run, RETITLE_WORKFLOW, run, conclusion),
    ),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal((result.stdout.match(/superseded cancelled check-run/g) ?? []).length, 2);
  assert.match(
    result.stdout,
    /superseded failed check-run name=commitlint suite=40313562211 run=40313562211 by newer success run=40313742814 \(workflow 396770278\)/,
  );
});

test("the four-run retitle head with the success run numbered BEFORE the failure stays red", (t) => {
  // The same four conclusions; the success now carries the smallest id.
  const reordered = [
    [40313529195, "success"],
    [40313540541, "cancelled"],
    [40313562211, "cancelled"],
    [40313742814, "failure"],
  ];
  const result = runGate(makeFixture(t), {
    runs: reordered.map(([run, conclusion]) =>
      checkRun("commitlint", "completed", conclusion, run),
    ),
    workflowRuns: reordered.map(([run, conclusion]) =>
      workflowRun(run, RETITLE_WORKFLOW, run, conclusion),
    ),
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  assert.equal((result.stdout.match(/superseded cancelled check-run/g) ?? []).length, 2);
  assert.match(
    result.stdout,
    /failed check-run name=commitlint [^\n]*not superseded \(no later success run/,
  );
});

test("a cancelled row whose suite resolves to no workflow run blocks: unresolvable lineage, reason logged", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("e2e", "completed", "cancelled", 50),
      checkRun("e2e", "completed", "success", 51),
    ],
    workflowRuns: [workflowRun(101, 7, 51, "success")],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  const reasonAt = result.stdout.indexOf(
    "cancelled check-run name=e2e suite=50 not superseded (unresolvable lineage)",
  );
  const verdictAt = result.stdout.indexOf("skip: failing checks");
  assert.ok(reasonAt !== -1, result.stdout);
  assert.ok(reasonAt < verdictAt, "non-supersession reason must be logged before the verdict");
});

test("workflow-runs query failure with a cancelled row present blocks as gate query failed", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("e2e", "completed", "cancelled", 50)],
    env: { GATE_TEST_FAIL_RUNS: "1" },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: gate query failed \(workflow-runs query error\)/);
});

test("workflow-runs total_count mismatch blocks as gate query failed", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("e2e", "completed", "cancelled", 50)],
    workflowRuns: [workflowRun(100, 7, 50, "cancelled")],
    workflowRunsTotalCount: 15,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /skip: gate query failed \(fetched 1 workflow-runs, API total_count=15\)/,
  );
});

// AC11 — the metering. A fossil is a cancelled OR a failed row; a red
// or a pending head carrying neither never queries the workflow-runs API (nor a
// job list — the row-membership rule reads runs only once the rows are
// green), and a head whose only fossil is a failed row queries it exactly once.
test("a red or a pending head without a cancelled or failed row never queries the workflow-runs API", (t) => {
  for (const [last, verdict] of [
    [checkRun("lint", "completed", "timed_out", 3), /skip: failing checks/],
    [checkRun("lint", "in_progress", null, 3), /skip: checks pending/],
  ]) {
    const fixture = makeFixture(t);
    const result = runGate(fixture, {
      runs: [
        checkRun("check", "completed", "success", 1),
        checkRun("build", "completed", "skipped", 2),
        last,
      ],
      // A run that WOULD hold the head, were it read.
      workflowRuns: [workflowRun(100, 7, 99, null, { status: "queued" })],
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, verdict);
    const ghLog = readFileSync(fixture.log, "utf8");
    assert.ok(!ghLog.includes("/actions/runs"), `unexpected workflow-runs call:\n${ghLog}`);
  }
});

test("a head whose only fossil is a failed row queries the workflow-runs API once", (t) => {
  const fixture = makeFixture(t);
  const result = runGate(fixture, {
    runs: [
      checkRun("check", "completed", "success", 1),
      checkRun("build", "completed", "failure", 2),
    ],
    workflowRuns: [workflowRun(100, 7, 1, "success"), workflowRun(101, 8, 2, "failure")],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  assert.match(result.stdout, /not superseded \(no later success run, workflow=8\)/);
  const ghLog = readFileSync(fixture.log, "utf8");
  assert.equal((ghLog.match(/\/actions\/runs/g) ?? []).length, 1, `workflow-runs calls:\n${ghLog}`);
});

// ---- Deploy-preview status exclusion --------------------------------------
// Railway's PR preview deploy is the commit-status producer besides the approval. It
// grades an ephemeral environment, not the diff, and `main`'s ruleset never
// required it — yet a preview whose Postgres cloned with zero credentials
// blocked #2489/#2490, a stack GitHub itself reported MERGEABLE. The gate now
// drops the dev project's prefix from the merge decision and judges the
// remainder, fail-closed as before.
//
// WHICH contexts those are is `deploy-preview.mjs`, shared with the PR
// watcher and pinned by identity in its own test file.
// What is pinned HERE is the gate's end-to-end behaviour on that set: these
// fixtures run the real script, so they would still fail if the rule were
// right and the gate wired it up wrong.

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The witness set is spelled from fragments whose split points differ from the
// source constant's, so a verbatim replace-all over `deploy-preview.mjs`'s
// literal cannot move the ban and the thing pinning it in one edit.
const DEV_PROJECT = `${"matchwire"}-${"dev"}`;
const previewContext = (service) => `${DEV_PROJECT} - ${service}`;

/** The five contexts measured on merged PR heads. */
const PREVIEW_CONTEXTS = ["backend", "docs", "web", "web-community", "worker"].map(previewContext);

/**
 * Neighbours that must stay JUDGED. The first two are the obvious ones (another
 * project, no separator); the last two exist because they are the shapes a
 * LOOSENED matcher would swallow — `deploy (…)` carries the prefix without
 * starting with it, and the capitalised one differs only in case. Without
 * them, widening `startsWith` to `includes`, or lower-casing both sides, passed
 * this whole file green (measured by a judge).
 */
const NEAR_MISSES = [
  `${"matchwire"}-${"prod"} - backend`,
  `${DEV_PROJECT}-backend`,
  `deploy (${DEV_PROJECT} - web)`,
  `${"Matchwire"}-${"dev"} - web`,
];

const previewStatus = (service, state) => ({ context: previewContext(service), state });

test("every measured preview context is excluded, and each near-miss still blocks", (t) => {
  const fixture = makeFixture(t);
  // Round-trip: all five red at once, and the gate is still green.
  const all = runGate(fixture, {
    runs: [checkRun("check", "completed", "success")],
    status: {
      state: "failure",
      statuses: PREVIEW_CONTEXTS.map((context) => ({ context, state: "failure" })),
    },
  });
  assert.equal(all.status, 0, all.stdout);
  for (const context of PREVIEW_CONTEXTS) {
    assert.match(
      all.stdout,
      new RegExp(`excluded deploy-preview status context=${escapeRe(context)} state=failure`),
      `${context} was not excluded`,
    );
  }
  // Each near-miss on its OWN run: a shared one could not say which blocked.
  const swept = [];
  for (const context of NEAR_MISSES) {
    const result = runGate(fixture, {
      runs: [checkRun("check", "completed", "success")],
      status: { state: "failure", statuses: [{ context, state: "failure" }] },
    });
    assert.equal(result.status, 1, `${context} did not block:\n${result.stdout}`);
    assert.match(result.stdout, /skip: failing checks/);
    assert.doesNotMatch(result.stdout, new RegExp(`excluded[^\\n]*${escapeRe(context)}`));
    // Recorded LAST, so an element reaches this list only once the gate has
    // actually been run on it.
    swept.push(context);
  }
  // Which contexts were actually put through the gate, by identity: the three
  // assertions above are all conditioned on the loop body running, and a loop
  // that runs zero times satisfies every one of them.
  assert.deepEqual(swept, NEAR_MISSES, "the per-near-miss gate runs swept a different set");
});

function assertLoggedBeforeVerdict(result) {
  const excludedAt = result.stdout.indexOf("excluded deploy-preview status context=");
  assert.ok(excludedAt !== -1, result.stdout);
  assert.ok(excludedAt < result.stdout.indexOf("automerge-gate: green"));
}

test("#2490's shape passes: preview statuses red, every check-run green", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "success", 1),
      checkRun("dco", "completed", "success", 2),
    ],
    // The measured payload: docs green, three red, no `worker` row at all.
    status: {
      state: "failure",
      statuses: [
        previewStatus("docs", "success"),
        previewStatus("backend", "failure"),
        previewStatus("web-community", "failure"),
        previewStatus("web", "failure"),
      ],
    },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /combined status state=failure statuses=4 effective=success/);
  assert.match(result.stdout, /excluded=4 judged=0/);
  assert.match(result.stdout, /green — 2 check-run\(s\) green/);
  // Logged BEFORE the verdict, like every other decision input (ADR-0007).
  assertLoggedBeforeVerdict(result);
});

test("a red commit status from any OTHER producer still blocks", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    status: {
      state: "failure",
      statuses: [previewStatus("web", "success"), { context: "buildkite/deploy", state: "error" }],
    },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
  assert.match(result.stdout, /excluded=1 judged=1/);
});

test("a red check-run still blocks however green the preview statuses are", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [
      checkRun("check", "completed", "success", 1),
      checkRun("build", "completed", "failure", 2),
    ],
    status: {
      state: "success",
      statuses: PREVIEW_CONTEXTS.map((context) => ({ context, state: "success" })),
    },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks/);
});

test("a pending non-preview status blocks; a pending preview status does not", (t) => {
  const fixture = makeFixture(t);
  const blocked = runGate(fixture, {
    runs: [checkRun("check", "completed", "success")],
    status: {
      state: "pending",
      statuses: [
        previewStatus("web", "success"),
        { context: "buildkite/deploy", state: "pending" },
      ],
    },
  });
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stdout, /skip: checks pending/);

  const passed = runGate(fixture, {
    runs: [checkRun("check", "completed", "success")],
    status: { state: "pending", statuses: [previewStatus("web", "pending")] },
  });
  assert.equal(passed.status, 0, passed.stdout);
  assert.match(passed.stdout, /excluded deploy-preview status context=[^\n]*state=pending/);
});

test("an unrecognised status state is not success: the remainder rolls up fail-closed", (t) => {
  const result = runGate(makeFixture(t), {
    runs: [checkRun("check", "completed", "success")],
    status: { state: "success", statuses: [{ context: "buildkite/deploy", state: "expired" }] },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: failing checks \(combined status unknown\)/);
});

test("every read runs under GATE_TOKEN", (t) => {
  const fixture = makeFixture(t);
  const result = runGate(fixture, {
    runs: [
      checkRun("check", "completed", "cancelled", 11),
      checkRun("check", "completed", "success", 12),
    ],
    workflowRuns: [workflowRun(1, 7, 11, "cancelled"), workflowRun(2, 7, 12, "success")],
    env: { GH_TOKEN: "pat-token", GATE_TOKEN: "gate-token" },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(
    readFileSync(`${fixture.log}.tokens`, "utf8").trim().split("\n"),
    ["gate-token", "gate-token", "gate-token"],
    "the rows, the statuses and the workflow runs",
  );
  assert.match(result.stdout, new RegExp(`judging acme/widgets@${HEAD_SHA}`));
});

test("a pull request number is no head: usage, and nothing is read", (t) => {
  const fixture = makeFixture(t);
  const runs = [checkRun("check", "completed", "success")];
  for (const args of [["1"], [], ["--sha"]]) {
    const result = runGate(fixture, { runs, args });
    assert.equal(result.status, 2, `${args}: ${result.stdout}`);
    assert.match(result.stderr, /^usage: /);
  }
  assert.equal(existsSync(fixture.log), false);
});

test("with neither REPO nor GH_REPO, harness.config.mjs's `repository` is the repository; the env wins over it; no config keeps usage", (t) => {
  const runs = [checkRun("check", "completed", "success")];
  const byEnv = runGate(makeFixture(t), { runs });
  assert.equal(byEnv.status, 0, byEnv.stdout);
  const fixture = makeFixture(t);
  writeFileSync(
    join(fixture.root, "harness.config.mjs"),
    'export default { repository: "acme/widgets" };\n',
  );
  const unset = { REPO: "", GH_REPO: "", MW_REPO_ROOT: fixture.root };
  const byConfig = runGate(fixture, { runs, env: unset });
  assert.equal(byConfig.status, byEnv.status, byConfig.stdout);
  assert.equal(byConfig.stdout, byEnv.stdout);
  assert.match(readFileSync(fixture.log, "utf8"), /repos\/acme\/widgets\//);
  // The env first: the file is not what a run with REPO set reads.
  const other = makeFixture(t);
  writeFileSync(
    join(other.root, "harness.config.mjs"),
    'export default { repository: "acme/widgets" };\n',
  );
  runGate(other, { runs, env: { ...unset, REPO: "other/name" } });
  const log = readFileSync(other.log, "utf8");
  assert.match(log, /repos\/other\/name\//);
  assert.doesNotMatch(log, /acme\/widgets/);
  // No file at the root: usage, as before.
  const bare = makeFixture(t);
  const usage = runGate(bare, { runs, env: { REPO: "", GH_REPO: "", MW_REPO_ROOT: bare.root } });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /^usage: REPO=<owner>\/<repo> /m);
});

// docs/decisions/0007: a transient read failure is read again, and one
// still unanswered is exit 3 — "nobody could tell" — never the skip's exit 1.
// The count mismatch and the malformed payload keep exit 1 and their sentences
// (the paged-read block above), and so does the 403.
test("a check-runs read that keeps answering 503 ends unread with exit 3; one 503 on the way still reaches green", (t) => {
  const stuck = makeFixture(t);
  const left = join(stuck.root, "503-left");
  writeFileSync(left, "99");
  const unread = runGate(stuck, {
    runs: [checkRun("check", "completed", "success")],
    env: { GATE_TEST_503_LEFT: left },
  });
  assert.equal(unread.status, 3, unread.stdout);
  assert.match(
    unread.stdout,
    /automerge-gate: unread: GitHub answered 503 for repos\/acme\/widgets\/commits\/a{40}\/check-runs\n/,
  );
  assert.doesNotMatch(unread.stdout, /skip:/);
  assert.equal(readFileSync(left, "utf8").trim(), "96", "read three times");

  const blip = makeFixture(t);
  const once = join(blip.root, "503-left");
  writeFileSync(once, "1");
  const green = runGate(blip, {
    runs: [checkRun("check", "completed", "success")],
    status: { state: "success", statuses: [] },
    env: { GATE_TEST_503_LEFT: once },
  });
  assert.equal(green.status, 0, green.stdout);
  assert.match(green.stdout, /automerge-gate: green/);
});
