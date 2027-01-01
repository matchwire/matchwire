import { consumerEnv } from "./review-consumer-fixtures.ts";
// Acceptance tests for automerge-stack.mjs (docs/decisions/0150): the whole
// stack is judged before anything merges — a missing stack object,
// non-contiguous open layers, a draft layer, an opt-out label, a missing
// `claude-approved`, or a non-green gate each skip with exit 1 and a one-line
// reason; when every layer is ready the asynchronous stack merge is submitted
// for the TOP layer (squash + pinned sha) and polled to `merged` (exit 0) —
// `failed`, an unexpected status, or a poll timeout exit 4; a 409 submit
// (merge already pending) adopts the existing uuid from the error body. `gh`
// is stubbed via PATH and answers from fixture files; the REAL
// automerge-gate.mjs runs as the child, fed green/red check-runs by the same
// stub.
//
// The repaint-pass tests cover docs/decisions/0007: a `failed` poll
// that names a cancelled REQUIRED check prints the manual recipe and re-runs
// the fossils the gate forgave — exit 5 when every chosen re-run went through,
// exit 4 otherwise — while every other rejection, except the one for an open
// review conversation, reaches exit 4 without one extra API call.
//
// The AC-2/3/5 and AC-4 tests cover the page cap: the open-pull-request read is
// bounded by a page cap and by nothing else, so a read that used every page and
// never came up short skips before it judges a single layer — while the same
// page count with one row fewer on the last page is a complete read and merges.
//
// The AC4 pair covers the paging rule this driver shares with the gate
// (`paged-read.mjs`): a check-run read that ends short of the payload's own
// `total_count` repaints nothing, and the same rows split across two pages are a
// complete read.
import assert from "node:assert/strict";
import {
  COMMITS_UNREADABLE_REASON,
  READER_PATCH_REASON,
  READER_PATCH_TRAILER,
} from "./approval-convention.mjs";
import { GH_ENVELOPE_HEAD } from "./gh-envelope-fixture.mjs";
import { spawnSync } from "node:child_process";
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
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { OPEN_PULLS_TRUNCATED_REASON } from "./stack-hold.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "automerge-stack.mjs");
const FAST = ["--poll-seconds", "0.05", "--timeout-seconds", "5"];

// Match order is significant: the merge-async PUT and poll both contain
// "pulls/", so they are dispatched before the generic pulls reads.
//
// Give page 2 its own rows to simulate a short read of a total_count list.
// The URL ends with page=N. Take the digits after the last page= because
// a substring search for page=1 also matches per_page=100 on every page.
const GH_STUB = `#!/bin/sh
${GH_ENVELOPE_HEAD}echo "$@ [tok=\${GH_TOKEN:-none}]" >> "$STACK_TEST_LOG"
args="$*"
serve_page() {
  p="\${args##*page=}"
  case "$p" in ""|*[!0-9]*) p=0 ;; esac
  if [ -f "$STACK_TEST_DIR/$1-$p.json" ]; then cat "$STACK_TEST_DIR/$1-$p.json"
  elif [ "$p" = 1 ] && [ -f "$STACK_TEST_DIR/$1.json" ]; then cat "$STACK_TEST_DIR/$1.json"
  else printf '{"total_count":0,"%s":[]}\\n' "$2"; fi
}
case "$*" in
  *"run rerun"*)
    # The flag file's CONTENT is gh's stderr — empty for a client that says
    # nothing, the measured 403 text for the one that does.
    if [ -f "$STACK_TEST_DIR/rerun-fails" ]; then cat "$STACK_TEST_DIR/rerun-fails" >&2; exit 1; fi
    # One run id failing alone: the partial repaint.
    id="\${args#*run rerun }"; id="\${id%% *}"
    if [ -f "$STACK_TEST_DIR/rerun-fails-$id" ]; then echo "HTTP 500: run $id" >&2; exit 1; fi
    echo "Requested rerun" ;;
  "api graphql"*)
    # The review conversations. \`threads-after.json\` answers every read but the first.
    if [ -f "$STACK_TEST_DIR/threads-fail" ]; then cat "$STACK_TEST_DIR/threads-fail" >&2; exit 1; fi
    if [ -f "$STACK_TEST_DIR/threads-seen" ] && [ -f "$STACK_TEST_DIR/threads-after.json" ]; then
      cat "$STACK_TEST_DIR/threads-after.json"; exit 0
    fi
    touch "$STACK_TEST_DIR/threads-seen"
    cat "$STACK_TEST_DIR/threads.json" ;;
  *"rules/branches"*)
    if [ -f "$STACK_TEST_DIR/rules-fail" ]; then echo "gh: HTTP 404" >&2; exit 1; fi
    cat "$STACK_TEST_DIR/rules.json" ;;
  *"actions/runs"*)
    serve_page workflow-runs workflow_runs ;;
  *"--method PUT"*)
    if [ -f "$STACK_TEST_DIR/submit-409.json" ]; then
      cat "$STACK_TEST_DIR/submit-409.json"; echo "gh: HTTP 409" >&2; exit 1
    fi
    cat "$STACK_TEST_DIR/submit.json" ;;
  *"merge-async/"*)
    i=$(cat "$STACK_TEST_COUNTER" 2>/dev/null || echo 0)
    i=$((i+1)); printf '%s' "$i" > "$STACK_TEST_COUNTER"
    if [ -f "$STACK_TEST_DIR/mpoll-$i.json" ]; then cat "$STACK_TEST_DIR/mpoll-$i.json"
    else cat "$STACK_TEST_DIR/mpoll-last.json"; fi ;;
  *"/check-runs?"*)
    if [ -n "\${STACK_TEST_CR_503:-}" ]; then echo "gh: HTTP 503" >&2; exit 1; fi
    n=$(cat "$STACK_TEST_CR_COUNTER" 2>/dev/null || echo 0)
    n=$((n+1)); printf '%s' "$n" > "$STACK_TEST_CR_COUNTER"
    if [ -f "$STACK_TEST_DIR/cr-fail-after" ] && [ "$n" -gt "$(cat "$STACK_TEST_DIR/cr-fail-after")" ]; then
      echo "gh: HTTP 403" >&2; exit 1
    fi
    # The gate child reads this endpoint once per layer BEFORE the repaint pass
    # reads it again, and only the repaint's read is this fence's subject — so
    # the switch is on the call count, exactly as \`cr-fail-after\` above.
    rows="check-runs"
    if [ -f "$STACK_TEST_DIR/cr-partial-after" ] && [ "$n" -gt "$(cat "$STACK_TEST_DIR/cr-partial-after")" ]; then
      rows="check-runs-partial"
    fi
    serve_page "$rows" check_runs ;;
  *"/status"*)
    printf '{"state":"pending","statuses":[]}\\n' ;;
  *"pulls?state=closed"*)
    # The gap diagnosis's read. A missing fixture answers an empty
    # list — a repository whose closed history carries no stacked PR — and the
    # fail flag is how AC3's unreadable-list arm is expressed.
    if [ -f "$STACK_TEST_DIR/closed-pulls-fail" ]; then echo "gh: HTTP 500" >&2; exit 1; fi
    if [ -f "$STACK_TEST_DIR/closed-pulls.json" ]; then cat "$STACK_TEST_DIR/closed-pulls.json"
    else printf '[]\\n'; fi ;;
  *"pulls?state=open"*)
    if [ -n "\${STACK_TEST_OPEN_503:-}" ]; then echo "gh: HTTP 503" >&2; exit 1; fi
    if [ -f "$STACK_TEST_DIR/open-pulls-seen" ] && [ -f "$STACK_TEST_DIR/open-pulls-after.json" ]; then cat "$STACK_TEST_DIR/open-pulls-after.json"; exit 0; fi
    touch "$STACK_TEST_DIR/open-pulls-seen"
    # Per-PAGE dispatch, so a test can hand this endpoint a read that never runs
    # out of rows — the same extraction \`serve_page\` does. The
    # FALLBACK is what differs: this endpoint answers with a bare array, and a
    # page with no fixture of its own repeats the single one every other test
    # writes, which is how a read that never runs short is built.
    p="\${args##*page=}"
    if [ -f "$STACK_TEST_DIR/open-pulls-$p.json" ]; then cat "$STACK_TEST_DIR/open-pulls-$p.json"
    else cat "$STACK_TEST_DIR/open-pulls.json"; fi ;;
  *"pulls/"*"/commits?"*)
    # One layer's commits; a layer without a fixture of its own carries one
    # ordinary commit.
    n="\${args##*pulls/}"; n="\${n%%/*}"
    if [ -f "$STACK_TEST_DIR/commits-$n-fail" ]; then echo "gh: HTTP 403" >&2; exit 1; fi
    if [ -f "$STACK_TEST_DIR/commits-$n.json" ]; then cat "$STACK_TEST_DIR/commits-$n.json"
    else printf '[{"commit":{"message":"chore: a change"}}]\\n'; fi ;;
  *"pulls/"*)
    # A single-PR read: the gap diagnosis fetches one full payload per gap
    # layer (the LIST rows carry no additions/deletions). A number without a
    # fixture of its own answers the bottom, as every test before the gap
    # diagnosis relies on.
    n="\${args##*pulls/}"; n="\${n%% *}"
    if [ -f "$STACK_TEST_DIR/pull-$n.json" ]; then cat "$STACK_TEST_DIR/pull-$n.json"
    else cat "$STACK_TEST_DIR/bottom.json"; fi ;;
  *)
    echo "gh-stub: unmatched: $*" >&2; exit 1 ;;
esac
`;

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "automerge-stack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), GH_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  const dir = join(root, "fixtures");
  mkdirSync(dir);
  return { root, bin, dir };
}

const layer = (
  number,
  position,
  { size = 2, draft = false, labels = ["claude-approved"], sha } = {},
) => ({
  number,
  draft,
  labels: labels.map((name) => ({ name })),
  // The branch the stack merges into — the repaint reads its required contexts.
  base: { ref: "main" },
  head: { sha: sha ?? String(number).padStart(40, "0") },
  stack: { number: 7, size, position },
});

const greenCheckRuns = {
  total_count: 1,
  check_runs: [
    {
      name: "check",
      status: "completed",
      conclusion: "success",
      check_suite: { id: 1 },
      app: { slug: "github-actions" },
    },
  ],
};
const redCheckRuns = {
  total_count: 1,
  check_runs: [
    {
      name: "check",
      status: "completed",
      conclusion: "failure",
      check_suite: { id: 1 },
      app: { slug: "github-actions" },
    },
  ],
};

// `main`'s ruleset as the API reports it: `vrt` is deliberately absent — it is a
// CI job but not a required context, so a cancelled `vrt` row can never be the
// cause of a required-check rejection.
const REQUIRED_CHECKS_RULES = [
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: {
      required_status_checks: [
        { context: "cla" },
        { context: "db-int" },
        { context: "pg18-migrate-smoke" },
        { context: "check" },
      ],
    },
  },
];

// The shape ADR-0007 records. `gh stack sync` pushes ONCE — an atomic push
// carrying one refspec per layer — and a layer receives a second `pull_request`
// run on one head SHA only because its BASE branch moved in that same push,
// which a cascade rebase does to every layer but the bottom.
// `cancel-in-progress` then kills one run of each workflow, and every cancelled
// row here has a green sibling — so
// the gate reads GREEN while GitHub's latest-row view reads cancelled. "Latest"
// is the NEWEST CHECK SUITE per name and workflow (measured), so the
// cancelled `ci.yml` run sits in suite 13, above its green sibling's 12: that is
// the shape GitHub actually rejects, and the one the repaint targets.
const cancelledRow = (name, suite) => ({
  name,
  status: "completed",
  conclusion: "cancelled",
  check_suite: { id: suite },
  app: { slug: "github-actions" },
});
const greenRow = (name, suite) => ({
  name,
  status: "completed",
  conclusion: "success",
  check_suite: { id: suite },
  app: { slug: "github-actions" },
});
const forgivenCheckRuns = {
  total_count: 13,
  check_runs: [
    // ci.yml, cancelled (run 101) — three REQUIRED rows from ONE run.
    cancelledRow("check", 13),
    cancelledRow("db-int", 13),
    cancelledRow("pg18-migrate-smoke", 13),
    greenRow("check", 12),
    greenRow("db-int", 12),
    greenRow("pg18-migrate-smoke", 12),
    // llms.yml, cancelled on its SECOND attempt (run 201) — already repainted.
    cancelledRow("check", 21),
    greenRow("check", 22),
    // e2e.yml, cancelled (run 301) — `vrt` is not a required context.
    cancelledRow("vrt", 31),
    greenRow("vrt", 32),
    // Adversarial: claude-review.yml does not produce a required context today,
    // and if it ever did the fence must still hold. This row is what proves the
    // exclusion is wired into the SCRIPT (it scans the real .github/workflows),
    // not only into the selector.
    cancelledRow("check", 41),
    greenRow("check", 42),
    greenRow("cla", 51),
  ],
};
const wfRun = (id, workflow, suite, path, conclusion, attempt = 1) => ({
  id,
  workflow_id: workflow,
  check_suite_id: suite,
  path,
  run_attempt: attempt,
  status: "completed",
  conclusion,
});
const forgivenWorkflowRuns = {
  total_count: 9,
  workflow_runs: [
    wfRun(101, 1, 13, ".github/workflows/ci.yml", "cancelled"),
    wfRun(102, 1, 12, ".github/workflows/ci.yml", "success"),
    wfRun(201, 2, 21, ".github/workflows/llms.yml", "cancelled", 2),
    wfRun(202, 2, 22, ".github/workflows/llms.yml", "success"),
    wfRun(301, 3, 31, ".github/workflows/e2e.yml", "cancelled"),
    wfRun(302, 3, 32, ".github/workflows/e2e.yml", "success"),
    wfRun(401, 4, 41, ".github/workflows/claude-review.yml", "cancelled"),
    wfRun(402, 4, 42, ".github/workflows/claude-review.yml", "success"),
    wfRun(501, 5, 51, ".github/workflows/cla.yml", "success"),
  ],
};
// The forgiven rows cut into two pages. The cut is deliberate rather than
// arbitrary: `check`/suite 13 (the row that gets repainted) falls on page 1 and
// `vrt`/suite 31 (a row with a reason of its own) on page 2, so each page leaves
// a decision line only it can produce.
const SPLIT_ROWS = [
  forgivenCheckRuns.check_runs.slice(0, 6),
  forgivenCheckRuns.check_runs.slice(6),
];

const CANCELLED_REJECTION = {
  status: "failed",
  details: { message: "3 of 4 required status checks are cancelled." },
};

// The review conversations of the layers: `open` counts the unresolved ones by
// pull request number, each beside a resolved one.
const threadsAnswer = (open = {}, rows = READY_STACK) => ({
  data: {
    repository: Object.fromEntries(
      rows.map(({ number }) => [
        `pr${number}`,
        {
          reviewThreads: {
            nodes: [true, ...Array(open[number] ?? 0).fill(false)].map((isResolved) => ({
              isResolved,
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      ]),
    ),
  },
});

function runStack(
  t,
  {
    bottom,
    openPulls,
    openPullsPages,
    openPullsAfter,
    native = {},
    checkRuns = greenCheckRuns,
    workflowRuns = { total_count: 0, workflow_runs: [] },
    rules = REQUIRED_CHECKS_RULES,
    rulesFail = false,
    rerunFails = false,
    rerunFailsFor = [],
    checkRunsFailAfter,
    checkRunsAfter,
    checkRunsAfterPages,
    closedPulls,
    closedPullsFail = false,
    pulls,
    commits,
    commitsFailFor = [],
    threads = threadsAnswer(),
    threadsAfter,
    threadsFail,
    submit,
    submit409,
    mpolls = [],
    args = [],
    env = {},
  },
) {
  const fixture = makeFixture(t);
  const write = (name, value) => writeFileSync(join(fixture.dir, name), JSON.stringify(value));
  // The single pull request read went without the `stack` key for hours on
  // 2026-12-15 while the list rows kept it (ADR-0150). So the bottom's single
  // read is written without it, whatever the test built the row with, and a driver
  // that reads membership off that read finds no stack in any test here.
  const { stack: _singleReadHasNoStack, ...single } = bottom ?? {};
  write("bottom.json", single);
  write("open-pulls.json", openPulls ?? []);
  if (openPullsAfter) write("open-pulls-after.json", openPullsAfter);
  for (const [index, rows] of (openPullsPages ?? []).entries()) {
    write(`open-pulls-${index + 1}.json`, rows);
  }
  write("check-runs.json", checkRuns);
  write("workflow-runs.json", workflowRuns);
  if (closedPulls) write("closed-pulls.json", closedPulls);
  if (closedPullsFail) writeFileSync(join(fixture.dir, "closed-pulls-fail"), "");
  for (const [number, payload] of Object.entries(pulls ?? {}))
    write(`pull-${number}.json`, payload);
  for (const [number, payload] of Object.entries(commits ?? {}))
    write(`commits-${number}.json`, payload);
  for (const number of commitsFailFor)
    writeFileSync(join(fixture.dir, `commits-${number}-fail`), "");
  // The check-run rows the reads AFTER `checkRunsAfter` calls get, one file per
  // page. A page with no file is a page the endpoint answered empty, which is
  // how a read that ends short of its own `total_count` is written.
  for (const [index, payload] of (checkRunsAfterPages ?? []).entries()) {
    write(`check-runs-partial-${index + 1}.json`, payload);
  }
  if (checkRunsAfter !== undefined) {
    writeFileSync(join(fixture.dir, "cr-partial-after"), String(checkRunsAfter));
  }
  write("threads.json", threads);
  if (threadsAfter) write("threads-after.json", threadsAfter);
  if (threadsFail) writeFileSync(join(fixture.dir, "threads-fail"), threadsFail);
  write("rules.json", rules);
  if (rulesFail) writeFileSync(join(fixture.dir, "rules-fail"), "");
  if (checkRunsFailAfter !== undefined) {
    writeFileSync(join(fixture.dir, "cr-fail-after"), String(checkRunsFailAfter));
  }
  for (const id of rerunFailsFor) writeFileSync(join(fixture.dir, `rerun-fails-${id}`), "");
  if (rerunFails) {
    const ghStderr = typeof rerunFails === "string" ? rerunFails : "";
    writeFileSync(join(fixture.dir, "rerun-fails"), ghStderr);
  }
  if (submit) write("submit.json", submit);
  if (submit409) write("submit-409.json", submit409);
  for (const [index, poll] of mpolls.entries()) write(`mpoll-${index + 1}.json`, poll);
  if (mpolls.length > 0) write("mpoll-last.json", mpolls[mpolls.length - 1]);
  const result = spawnSync(process.execPath, [SCRIPT, "55", ...FAST, ...args], {
    encoding: "utf8",
    // A HANG guard, not a speed assertion. `pnpm test` runs this file in
    // parallel with the rest of the scripts lane (watch-pr alone takes minutes),
    // so a 30s cap was really asserting scheduler luck: the same subprocess
    // finishes in ~2s standalone and was killed mid-repaint at 30.0s under load.
    timeout: 180_000,
    env: {
      ...process.env,
      ...consumerEnv(fixture.root, native),
      // No real pauses between read attempts (read-retry.ts).
      MW_READ_RETRY_DELAYS_MS: "0,0",
      PATH: `${fixture.bin}${delimiter}${process.env.PATH}`,
      REPO: "acme/widgets",
      // Two distinguishable tokens: the merge PAT and the gate's GITHUB_TOKEN.
      // The stub records which one every call ran under (ADR-0007: a
      // fine-grained PAT cannot read the Checks API at all).
      GH_TOKEN: "pat-token",
      GATE_TOKEN: "gate-token",
      STACK_TEST_LOG: join(fixture.root, "gh.log"),
      STACK_TEST_COUNTER: join(fixture.root, "counter"),
      STACK_TEST_CR_COUNTER: join(fixture.root, "cr-counter"),
      STACK_TEST_DIR: fixture.dir,
      ...env,
    },
  });
  // Every stubbed gh invocation is appended here — tests assert the MERGE
  // CONTRACT (endpoint, method, merge_method, pinned sha) from it, not from
  // the script's own narration.
  try {
    result.ghLog = readFileSync(join(fixture.root, "gh.log"), "utf8");
  } catch {
    result.ghLog = "";
  }
  const nativeLog = join(fixture.root, "native.log");
  result.nativeReads = existsSync(nativeLog)
    ? readFileSync(nativeLog, "utf8").trim().split("\n")
    : [];
  result.nativeMetrics = existsSync(join(fixture.root, "native-metrics.jsonl"))
    ? readFileSync(join(fixture.root, "native-metrics.jsonl"), "utf8")
    : "";
  return result;
}

const READY_STACK = [layer(55, 1), layer(56, 2)];
const SUBMIT_OK = { status: "pending", details: { uuid: "u-1" } };

// docs/decisions/0209: a layer that carries an update reader's patch is the
// maintainer's to merge in person, so the whole stack waits.
test("a layer in which a commit carries an update reader's patch holds the stack, and so does a layer whose commits cannot be read", (t) => {
  const patched = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    commits: {
      56: [
        { commit: { message: "chore(deps): update a thing" } },
        {
          commit: {
            message: `fix(deps): apply the update reader's patch (#56)\n\n${READER_PATCH_TRAILER} sha256:${"0".repeat(64)}\n`,
          },
        },
      ],
    },
    submit: SUBMIT_OK,
  });
  assert.equal(patched.status, 1, patched.stdout);
  assert.match(patched.stdout, new RegExp(`skip: layer #56 ${READER_PATCH_REASON}\n`));
  assert.doesNotMatch(patched.ghLog, /merge-async/);

  for (const [what, fixture] of Object.entries({
    "a refused read": { commitsFailFor: [55] },
    "an empty list": { commits: { 55: [] } },
    "an answer that is no list": { commits: { 55: { message: "Not Found" } } },
  })) {
    const unreadable = runStack(t, {
      bottom: layer(55, 1),
      openPulls: READY_STACK,
      submit: SUBMIT_OK,
      ...fixture,
    });
    assert.equal(unreadable.status, 1, `${what}: ${unreadable.stdout}`);
    assert.match(
      unreadable.stdout,
      new RegExp(`skip: layer #55 ${COMMITS_UNREADABLE_REASON}\n`),
      what,
    );
    assert.doesNotMatch(unreadable.ghLog, /merge-async/, what);
  }
});

test("a PR without a stack object skips — this script never merges plain PRs", (t) => {
  const result = runStack(t, {
    bottom: { number: 55, stack: null },
    openPulls: [{ number: 55, stack: null }, layer(60, 1)],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /automerge-stack: skip: #55 carries no stack object/);
});

test("the bottom's membership comes off its open list row: a single read without `stack` still merges the stack", (t) => {
  const result = runStack(t, {
    bottom: { number: 55, base: { ref: "main" }, head: { sha: "55".padStart(40, "0") } },
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^automerge-stack: #55 is stack #7 position 1\/2$/m);
  assert.match(result.ghLog, /--method PUT repos\/acme\/widgets\/pulls\/56\/merge-async/);
});

test("a bottom with no row in the open list, or a malformed stack on its row, skips and names why", (t) => {
  const missing = runStack(t, { bottom: layer(55, 1), openPulls: [layer(56, 2)] });
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(
    missing.stdout,
    /^automerge-stack: skip: #55 stack membership unreadable \(no row for the pull request in the open list\)$/m,
  );
  const malformed = runStack(t, {
    bottom: layer(55, 1),
    openPulls: [{ ...layer(55, 1), stack: { number: 7, size: 2, position: 3 } }, layer(56, 2)],
  });
  assert.equal(malformed.status, 1, malformed.stdout);
  assert.match(
    malformed.stdout,
    /^automerge-stack: skip: #55 stack membership unreadable \(stack object malformed\)$/m,
  );
  assert.doesNotMatch(missing.ghLog + malformed.ghLog, /merge-async/);
});

test("non-contiguous open layers (or a missing top) skip fail-closed", (t) => {
  const gap = runStack(t, {
    bottom: layer(55, 1, { size: 3 }),
    openPulls: [layer(55, 1, { size: 3 }), layer(57, 3, { size: 3 })],
  });
  assert.equal(gap.status, 1, gap.stdout);
  assert.match(
    gap.stdout,
    /skip: open layers are not a contiguous run to the top \(positions \[1,3\], size 3\)/,
  );
  const missingTop = runStack(t, {
    bottom: layer(55, 1, { size: 3 }),
    openPulls: [layer(55, 1, { size: 3 }), layer(56, 2, { size: 3 })],
  });
  assert.equal(missingTop.status, 1, missingTop.stdout);
  assert.match(missingTop.stdout, /skip: open layers are not a contiguous run to the top/);
});

test("a gap layer that merged on an EMPTY diff is named, with recovery lines, before the unchanged skip", (t) => {
  // The aftermath ADR-0150 records, as automerge sees it: open layers 1..2 of
  // 3, and the top's PR sits in the CLOSED list, auto-marked merged with a zero
  // diff. The second closed row belongs to another stack and must not be
  // consulted.
  const result = runStack(t, {
    bottom: layer(55, 1, { size: 3 }),
    openPulls: [layer(55, 1, { size: 3 }), layer(56, 2, { size: 3 })],
    closedPulls: [
      { number: 90, stack: { number: 9, size: 1, position: 3 }, head: { ref: "unrelated" } },
      { number: 58, stack: { number: 7, size: 3, position: 3 }, head: { ref: "feature/x-l3" } },
    ],
    pulls: {
      58: { number: 58, merged: true, additions: 0, deletions: 0, head: { ref: "feature/x-l3" } },
    },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /gap position 3 \(#58\): a middle layer marked merged on an empty diff — its content has not reached main/,
  );
  // The recovery lines, one instruction each: reflog → cherry-pick onto the
  // lowest OPEN layer, then re-sync and the R1 verification — printed only,
  // never executed.
  assert.match(
    result.stdout,
    /recovery: find the pre-sync SHA with git reflog feature\/x-l3, then cherry-pick/,
  );
  assert.match(result.stdout, /cherry-pick/);
  assert.match(
    result.stdout,
    /push again with gh stack sync, then run pnpm exec mw-verify-stack-sync/,
  );
  assert.doesNotMatch(result.stdout, /unrelated/);
  // The exit-1 skip contract to automerge.yml is byte-for-byte the old one,
  // and it comes AFTER the diagnosis — the last line, as ever.
  const lines = result.stdout.trim().split("\n");
  assert.match(
    lines.at(-1),
    /^automerge-stack: skip: open layers are not a contiguous run to the top \(positions \[1,2\], size 3\)$/,
  );
  assert.doesNotMatch(result.ghLog, /--method PUT/);
});

test("an unreadable closed list prints undetermined and skips exactly as before — fail-open diagnosis, unchanged verdict", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1, { size: 3 }),
    openPulls: [layer(55, 1, { size: 3 }), layer(56, 2, { size: 3 })],
    closedPullsFail: true,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /gap position\(s\) 3: undetermined\(closed pull request list unreadable\)/,
  );
  assert.doesNotMatch(result.stdout, /empty diff/);
  const lines = result.stdout.trim().split("\n");
  assert.match(
    lines.at(-1),
    /^automerge-stack: skip: open layers are not a contiguous run to the top/,
  );
});

test("a merged gap layer with a REAL diff is not accused — the clause is reserved for the accident shape", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1, { size: 3 }),
    openPulls: [layer(55, 1, { size: 3 }), layer(56, 2, { size: 3 })],
    closedPulls: [
      { number: 58, stack: { number: 7, size: 3, position: 3 }, head: { ref: "feature/x-l3" } },
    ],
    pulls: {
      58: { number: 58, merged: true, additions: 12, deletions: 3, head: { ref: "feature/x-l3" } },
    },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /gap position 3 \(#58\): merged\/closed with a real diff — not the empty-merged shape/,
  );
  assert.doesNotMatch(result.stdout, /empty diff/);
  assert.doesNotMatch(result.stdout, /recovery/);
});

test("a draft layer skips the whole stack and names the ready command", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: [layer(55, 1), layer(56, 2, { draft: true })],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /skip: layer #56 is a draft — mark it ready \(gh pr ready 56\)/);
});

test("an opt-out label on any layer holds the stack; a missing claude-approved skips", (t) => {
  const held = runStack(t, {
    bottom: layer(55, 1),
    openPulls: [layer(55, 1, { labels: ["claude-approved", "do-not-merge"] }), layer(56, 2)],
  });
  assert.equal(held.status, 1, held.stdout);
  assert.match(held.stdout, /skip: layer #55 carries opt-out label "do-not-merge"/);
  const unapproved = runStack(t, {
    bottom: layer(55, 1),
    openPulls: [layer(55, 1), layer(56, 2, { labels: [] })],
  });
  assert.equal(unapproved.status, 1, unapproved.stdout);
  assert.match(unapproved.stdout, /skip: layer #56 lacks claude-approved/);
});

test("a non-green gate on any layer skips — the real automerge-gate judges each head", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    checkRuns: redCheckRuns,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /automerge-gate: skip: failing checks/);
  assert.match(result.stdout, /automerge-stack: skip: layer #55 gate not green/);
});

test("all layers ready: the merge is submitted for the TOP layer with squash and its pinned sha, then polled to merged (exit 0)", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "pending" }, { status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /all 2 layer\(s\) ready — merging up to #56/);
  assert.match(result.stdout, /automerge-stack: merged — sha deadbeef/);
  // The merge contract, from the gh invocation log: TOP layer's endpoint,
  // squash, and the pinned top head sha — not the bottom PR.
  assert.match(
    result.ghLog,
    /--method PUT repos\/acme\/widgets\/pulls\/56\/merge-async -f merge_method=squash -f sha=0{38}56/,
  );
  assert.doesNotMatch(result.ghLog, /pulls\/55\/merge-async/);
});

test("a layer whose head commit a merge left with no associated pull request still admits through that commit", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    native: { pr: 56, state: "unassociated" },
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /all 2 layer\(s\) ready — merging up to #56/);
  assert.match(result.nativeMetrics, /commits\/0{38}56\/pulls\?per_page=100&page=1/);
  assert.match(result.ghLog, /pulls\/56\/merge-async/);
});

test("a layer that merged under the run skips with the closed reason, not blocked", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    native: { pr: 56, state: "merged" },
  });
  assert.equal(result.status, 1, result.stdout);
  // The layers' gates judge rows only; the one admission per layer carries the
  // reason as the admission worded it.
  assert.match(
    result.stdout,
    /automerge-stack: skip: layer #56 PR #56 is merged; review admission does not apply/,
  );
  assert.doesNotMatch(result.stdout, /blocked|gate not green/);
  assert.doesNotMatch(result.ghLog, /merge-async/);
});

test("poll `failed` and an unexpected poll status both exit 4 with the reason", (t) => {
  const failed = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "failed", details: { message: "merge conflict on layer 2" } }],
  });
  assert.equal(failed.status, 4, failed.stdout);
  assert.match(failed.stdout, /FAILED: merge u-1 failed: merge conflict on layer 2/);
  const weird = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "definitely-new" }],
  });
  assert.equal(weird.status, 4, weird.stdout);
  assert.match(weird.stdout, /FAILED: merge u-1 unexpected status "definitely-new"/);
});

test("a poll that never resolves times out with exit 4 and names the uuid", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "pending" }],
    args: ["--timeout-seconds", "0.15"],
  });
  assert.equal(result.status, 4, result.stdout);
  assert.match(result.stdout, /FAILED: merge u-1 still pending after 0.15s/);
});

test("a 409 submit (merge already pending) adopts the existing uuid from the error body", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit409: { status: "pending", details: { uuid: "u-existing" } },
    mpolls: [{ status: "merged", details: { sha: "cafebabe" } }],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /automerge-stack: merge u-existing pending — polling/);
  assert.match(result.stdout, /merged — sha cafebabe/);
});

test("an already-merged submit response exits 0 without polling", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: { status: "merged", details: { sha: "0ddball" } },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /automerge-stack: merged \(already\) — sha 0ddball/);
});

const rejectedByCancelled = (t, overrides = {}) =>
  runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    checkRuns: forgivenCheckRuns,
    workflowRuns: forgivenWorkflowRuns,
    submit: SUBMIT_OK,
    mpolls: [CANCELLED_REJECTION],
    ...overrides,
  });

test("AC10: the manual recipe is printed even when every automatic re-run fails", (t) => {
  const result = rejectedByCancelled(t, { rerunFails: true });
  assert.equal(result.status, 4, result.stdout);
  assert.match(
    result.stdout,
    /FAILED: merge u-1 failed: 3 of 4 required status checks are cancelled/,
  );
  assert.match(result.stdout, /manual recipe — the same re-runs this script is about to fire/);
  assert.match(result.stdout, /gh run rerun 101 -R acme\/widgets/);
  // The recipe survives the re-run failing, because it is printed FIRST — the
  // ordering is the contract, so pin the position and not merely the presence.
  // A client that says nothing on stderr leaves the error's own first line.
  assert.match(result.stdout, /repaint failed for run 101: Command failed: gh run rerun 101/);
  assert.ok(
    result.stdout.indexOf("manual recipe") < result.stdout.indexOf("repaint failed for run 101"),
    "the recipe must precede the re-runs it describes",
  );
});

test("the repaint failure line carries gh's own stderr reason, on the same line", (t) => {
  // The measured text: two lines on stderr, the reason first.
  const result = rejectedByCancelled(t, {
    rerunFails:
      "failed to get run: HTTP 403: Resource not accessible by personal access token\n" +
      "  (https://api.github.com/repos/acme/widgets/actions/runs/101?exclude_pull_requests=true)\n",
  });
  assert.equal(result.status, 4, result.stdout);
  assert.match(
    result.stdout,
    /^automerge-stack: repaint failed for run 101: failed to get run: HTTP 403: Resource not accessible by personal access token$/m,
  );
  // The URL line is not the reason and never appears on the line.
  assert.doesNotMatch(result.stdout, /repaint failed for run 101: .*exclude_pull_requests/);
  assert.doesNotMatch(result.stdout, /repaint failed for run 101: Command failed/);
});

// The same stack with the cancelled `ci.yml` run in the OLDER suite (11 below
// its green sibling's 12): the gate forgives it exactly as before, but GitHub
// reads suite 12 for `check`/`db-int`/`pg18-migrate-smoke`, so re-running 101
// would move nothing GitHub reads.
const shadowedCheckRuns = {
  ...forgivenCheckRuns,
  check_runs: forgivenCheckRuns.check_runs.map((row) =>
    row.check_suite.id === 13 ? { ...row, check_suite: { id: 11 } } : row,
  ),
};
// llms.yml's run 201 drops back to attempt 1 here: a head with ANY run past
// attempt 1 is one the insurance widens on (see its test below), and
// this fixture has to be the head nothing was ever re-run on.
const shadowedWorkflowRuns = {
  ...forgivenWorkflowRuns,
  workflow_runs: forgivenWorkflowRuns.workflow_runs.map((run) => {
    if (run.id === 101) return { ...run, check_suite_id: 11 };
    if (run.id === 201) return { ...run, run_attempt: 1 };
    return run;
  }),
};

test("the driver hands the rule EVERY row, so a fossil shadowed by a newer green suite is not repainted", (t) => {
  const result = rejectedByCancelled(t, {
    checkRuns: shadowedCheckRuns,
    workflowRuns: shadowedWorkflowRuns,
  });
  assert.equal(result.status, 4, result.stdout);
  // A driver that still passed only the cancelled rows would compute "newest"
  // over fossils alone and re-run 101 here.
  assert.doesNotMatch(result.ghLog, /run rerun/);
  assert.match(result.stdout, /name=check suite=11 run=101 not repainted \(not-newest-suite\)/);
  assert.match(result.stdout, /name=db-int suite=11 run=101 not repainted \(not-newest-suite\)/);
  assert.match(result.stdout, /repainted 0 run\(s\) — no forgiven required cancelled row/);
  // The hand recipe still names the run: the narrowing is the rule's, the
  // candidates are every cancelled non-approval run, as before.
  assert.match(result.stdout, /manual recipe — nothing was repainted automatically/);
  assert.match(
    result.stdout,
    /gh run rerun 101 -R acme\/widgets {3}# \.github\/workflows\/ci\.yml/,
  );
  // No run on this head is past attempt 1, so the insurance stays quiet.
  assert.doesNotMatch(result.stdout, /newest-suite fence selected nothing/);
});

test("the driver: a head already re-run once widens past the newest-suite fence, and says so", (t) => {
  // The same head, ONE field changed: e2e.yml's green run 302 sits at attempt
  // 2, so something on this head was already re-run and the merge is still
  // refused — the fence selected nothing it can defend, and the remaining
  // attempt-1 fossils (101, and llms.yml's 201 whose `check` sits under the
  // newer green suite 22) are repainted after all. The excluded runs stay
  // excluded: `vrt` is not required, claude-review.yml writes the label.
  const widened = rejectedByCancelled(t, {
    checkRuns: shadowedCheckRuns,
    workflowRuns: {
      ...shadowedWorkflowRuns,
      workflow_runs: shadowedWorkflowRuns.workflow_runs.map((run) =>
        run.id === 302 ? { ...run, run_attempt: 2 } : run,
      ),
    },
  });
  assert.equal(widened.status, 5, widened.stdout);
  assert.match(widened.stdout, /newest-suite fence selected nothing on a head already re-run once/);
  assert.match(widened.ghLog, /run rerun 101 -R acme\/widgets/);
  assert.match(widened.ghLog, /run rerun 201 -R acme\/widgets/);
  assert.equal(widened.ghLog.match(/run rerun /g).length, 2);
  assert.doesNotMatch(widened.ghLog, /run rerun 301|run rerun 401/);
  assert.match(widened.stdout, /repainted run 101 — the next automerge trigger re-evaluates/);
});

test("a repaint that loses ONE of its re-runs stays exit 4 — only a full repaint is exit 5", (t) => {
  // The widened head above, with run 101's re-run refused: 101 is the FIRST
  // target and 201 the last, so a pass that let the last re-run's result
  // stand, or that settled for any one success, would exit 5 here.
  const partial = rejectedByCancelled(t, {
    checkRuns: shadowedCheckRuns,
    workflowRuns: {
      ...shadowedWorkflowRuns,
      workflow_runs: shadowedWorkflowRuns.workflow_runs.map((run) =>
        run.id === 302 ? { ...run, run_attempt: 2 } : run,
      ),
    },
    rerunFailsFor: [101],
  });
  assert.equal(partial.status, 4, partial.stdout);
  assert.match(partial.stdout, /repaint failed for run 101: HTTP 500: run 101/);
  assert.match(partial.stdout, /repainted run 201 — the next automerge trigger re-evaluates/);
  assert.ok(
    partial.stdout.indexOf("repaint failed for run 101") <
      partial.stdout.indexOf("repainted run 201"),
    "the failing re-run must come first, or a last-result-wins pass passes too",
  );
});

test("AC11: only the forgiven REQUIRED rows are repainted — the excluded runs are not touched", (t) => {
  const result = rejectedByCancelled(t);
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.ghLog, /run rerun 101 -R acme\/widgets/);
  // `vrt` is not required, llms.yml's run is already on attempt 2, and
  // claude-review.yml writes the approval label.
  assert.doesNotMatch(result.ghLog, /run rerun 301/);
  assert.doesNotMatch(result.ghLog, /run rerun 201/);
  assert.doesNotMatch(result.ghLog, /run rerun 401/);
  assert.equal(result.ghLog.match(/run rerun /g).length, 1, "one run, not one row per name");
  assert.match(result.stdout, /name=vrt suite=31 run=301 not repainted \(not-required-context\)/);
  assert.match(result.stdout, /name=check suite=21 run=201 not repainted \(already-repainted\)/);
  assert.match(
    result.stdout,
    /name=check suite=41 run=401 not repainted \(approval-mutating-workflow\)/,
  );
  assert.match(result.stdout, /repainted run 101 — the next automerge trigger re-evaluates/);
});

/** A repository root holding exactly `workflows` under `.github/workflows/` and nothing else. */
function plantedRepoRoot(t, workflows) {
  const root = mkdtempSync(join(tmpdir(), "automerge-stack-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  for (const [name, body] of Object.entries(workflows))
    writeFileSync(join(root, ".github", "workflows", name), body);
  return root;
}

test("the approval-mutating fence is read off the repository root (the cwd, or MW_REPO_ROOT), never off the script's parent", (t) => {
  // AC3: AC11 above holds with no env set — the cwd default reads the real
  // tree. It holds again on a planted root whose only workflow spells the
  // label, with none of the real workflows copied there…
  const fenced = rejectedByCancelled(t, {
    env: {
      MW_REPO_ROOT: plantedRepoRoot(t, {
        "claude-review.yml":
          "on: pull_request\njobs:\n  approve:\n    steps:\n      - run: gh pr edit --add-label claude-approved\n",
      }),
    },
  });
  assert.equal(fenced.status, 5, fenced.stdout);
  assert.match(fenced.ghLog, /run rerun 101 -R acme\/widgets/);
  assert.doesNotMatch(fenced.ghLog, /run rerun 401/);
  assert.match(
    fenced.stdout,
    /name=check suite=41 run=401 not repainted \(approval-mutating-workflow\)/,
  );
  // …and on a planted root whose claude-review.yml does NOT spell the label,
  // run 401 is no longer fenced for that reason: the fence came from the
  // planted file, not from the real tree behind the script.
  const unfenced = rejectedByCancelled(t, {
    env: { MW_REPO_ROOT: plantedRepoRoot(t, { "claude-review.yml": "on: pull_request\n" }) },
  });
  assert.equal(unfenced.status, 5, unfenced.stdout);
  assert.doesNotMatch(unfenced.stdout, /run=401 not repainted \(approval-mutating-workflow\)/);
  // AC2: a root with no .github/workflows at all is an unreadable set —
  // nothing is repainted and the reason is named (fail-closed unchanged).
  const bare = mkdtempSync(join(tmpdir(), "automerge-stack-bare-"));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  const unreadable = rejectedByCancelled(t, { env: { MW_REPO_ROOT: bare } });
  assert.equal(unreadable.status, 4, unreadable.stdout);
  assert.doesNotMatch(unreadable.ghLog, /run rerun/);
  assert.match(
    unreadable.stdout,
    /repainted 0 run\(s\) — approval-mutating workflow set unreadable/,
  );
});

test("AC17: the repaint's evidence reads use the GATE token; only the re-run uses the PAT", (t) => {
  const result = rejectedByCancelled(t);
  const calls = result.ghLog.trim().split("\n");
  const tokenOf = (pattern) =>
    calls.filter((line) => pattern.test(line)).map((line) => line.match(/\[tok=(.*)\]$/)?.[1]);
  // A fine-grained PAT cannot call the Checks API at all (docs/decisions/0007),
  // and `actions: read` is granted to GITHUB_TOKEN — so reading the evidence
  // under the merge PAT would make the whole repaint a permanent no-op.
  for (const endpoint of [/check-runs\?/, /actions\/runs\?/, /rules\/branches/]) {
    const tokens = tokenOf(endpoint);
    assert.ok(tokens.length > 0, `no call matched ${endpoint}`);
    assert.deepEqual([...new Set(tokens)], ["gate-token"], String(endpoint));
  }
  // The write keeps the PAT: GITHUB_TOKEN holds no `actions: write` here, and
  // ADR-0007 refuses to grant it.
  assert.deepEqual([...new Set(tokenOf(/run rerun/))], ["pat-token"]);
  assert.deepEqual([...new Set(tokenOf(/--method PUT/))], ["pat-token"]);
});

test("AC18: a check-run read that fails mid-repaint repaints nothing and names no run as safe", (t) => {
  // The gate reads check-runs once per layer; the failure starts on the third
  // call, which is the repaint's first — so the merge is submitted and rejected
  // exactly as before, and only the repair pass loses its evidence.
  const result = rejectedByCancelled(t, { checkRunsFailAfter: 2 });
  assert.equal(result.status, 4, result.stdout);
  assert.doesNotMatch(result.ghLog, /run rerun/);
  assert.match(result.stdout, /check-run\/workflow-run read failed on layer #55/);
  assert.match(result.stdout, /gh run rerun <run-id> -R acme\/widgets/);
  assert.match(result.stdout, /WARNING: no run could be named safe here/);
});

// The paged-read pair. The paging rule the repaint reads its evidence through is
// shared with the gate (`paged-read.mjs`). These run the real driver against the
// real stub, so a read that loses the `total_count` check is red however it is
// spelled.
test("AC4: a check-run read that comes up short of total_count repaints nothing", (t) => {
  // Half the rows the payload's own count claims, and a second page the endpoint
  // answers empty. The fence is on the CALL COUNT for the same reason AC18's is:
  // the gate child reads this endpoint once per layer first, and it is the
  // repaint's read — the third call — that this test is about.
  const result = rejectedByCancelled(t, {
    checkRunsAfter: 2,
    checkRunsAfterPages: [
      { total_count: forgivenCheckRuns.total_count, check_runs: SPLIT_ROWS[0] },
    ],
  });
  assert.equal(result.status, 4, result.stdout);
  assert.match(result.stdout, /check-run\/workflow-run read failed on layer #55/);
  // The whole point: NOTHING was repainted off half the evidence. `repaint`
  // is asserted absent as an ACTION (the log still says it repainted 0) and as
  // an API call, because the log line alone would pass a run that fired the
  // re-runs and mis-narrated them.
  assert.doesNotMatch(result.stdout, /repainted run \d/);
  assert.doesNotMatch(result.ghLog, /run rerun/);
  assert.match(result.stdout, /WARNING: no run could be named safe here/);
});

test("AC4 control: the SAME rows delivered across two pages are a complete read", (t) => {
  // The positive control, and it is what makes the refusal above mean something:
  // one fixture, one fence, one difference — whether page 2 exists. Without it,
  // "the repaint declined" is equally explained by a fixture the repaint never
  // reached.
  //
  // The rows are SPLIT, so page 2's content is not page 1's, and the two
  // decision lines below can only both appear if each page was read for itself:
  // `check`/suite 13 is on page 1 and `vrt`/suite 31 is on page 2.
  const result = rejectedByCancelled(t, {
    checkRunsAfter: 2,
    checkRunsAfterPages: SPLIT_ROWS.map((check_runs) => ({
      total_count: forgivenCheckRuns.total_count,
      check_runs,
    })),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.doesNotMatch(result.stdout, /read failed on layer/);
  assert.match(result.stdout, /repainted run 101 — the next automerge trigger re-evaluates/);
  assert.match(result.stdout, /name=vrt suite=31 run=301 not repainted \(not-required-context\)/);
  // Two pages per layer, two layers, after the gate child's one page each.
  assert.equal(result.ghLog.match(/\/check-runs\?/g).length, 6, result.ghLog);
});

test("AC12: a rejection this repaint cannot repair costs no extra API call", (t) => {
  for (const message of [
    "Pull Request is not mergeable: the base branch policy prohibits the merge.",
    // The word without the claim: a matcher loosened to /cancelled/ repaints here.
    "the merge was cancelled.",
  ]) {
    const result = runStack(t, {
      bottom: layer(55, 1),
      openPulls: READY_STACK,
      submit: SUBMIT_OK,
      mpolls: [{ status: "failed", details: { message } }],
    });
    assert.equal(result.status, 4, result.stdout);
    assert.match(result.stdout, new RegExp(`FAILED: merge u-1 failed: ${message.slice(0, 20)}`));
    for (const forbidden of [/rules\/branches/, /actions\/runs/, /run rerun/]) {
      assert.doesNotMatch(result.ghLog, forbidden, message);
    }
    // The merge poll is the LAST thing the script did: nothing was read after it.
    const calls = result.ghLog.trim().split("\n");
    assert.match(calls.at(-1), /merge-async\/u-1/, message);
  }
});

test("AC13: an unreadable required-context set repaints nothing and still prints the recipe", (t) => {
  const result = rejectedByCancelled(t, { rulesFail: true });
  assert.equal(result.status, 4, result.stdout);
  assert.doesNotMatch(result.ghLog, /run rerun/);
  assert.match(
    result.stdout,
    /nothing was repainted automatically \(required contexts unreadable\)/,
  );
  assert.match(
    result.stdout,
    /gh run rerun 101 -R acme\/widgets {3}# \.github\/workflows\/ci\.yml/,
  );
  // The hand-recipe never names the run whose re-run would strip the approval,
  // even when the fence that narrows the automatic set could not be built.
  assert.doesNotMatch(result.stdout, /gh run rerun 401/);
  assert.match(result.stdout, /repainted 0 run\(s\) — required contexts unreadable/);
});

// The page cap. The open-pull-request list is read by MANUAL paging, and this
// endpoint answers with a bare array carrying no `total_count` — so the only
// thing bounding the read is the page cap, and a read that ENDED at the cap
// cannot be told from one the cap cut short. `fullPages` builds exactly that
// input: the stack's two real layers on page 1 so the run has a complete,
// judgeable layer set in hand, and filler rows belonging to no stack after it.
const filler = (from, count) =>
  Array.from({ length: count }, (_, index) => ({ number: from + index }));
const fullPages = (count) =>
  Array.from({ length: count }, (_, index) =>
    index === 0 ? [...READY_STACK, ...filler(1000, 98)] : filler(1000 + index * 100, 100),
  );

test("AC-2/3/5: a read that used every page and never ran short skips before judging any layer, under its own word", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPullsPages: fullPages(20),
    // Everything a successful run needs is in the fixture, so the only thing
    // between this run and a merge is the truncation branch itself.
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 1, result.stdout);
  // AC-3, by identity against the shared clause — the driver and the watcher
  // say the same words about the same state.
  assert.equal(
    result.stdout.trim().split("\n").at(-1),
    `automerge-stack: skip: ${OPEN_PULLS_TRUNCATED_REASON}`,
  );
  // …and NEITHER of the two read-FAILURE clauses: a failed query returned
  // nothing and a truncated one returned something, and the log is all a reader
  // has afterwards.
  assert.doesNotMatch(result.stdout, /query failed \(open pull request list\)/);
  assert.doesNotMatch(result.stdout, /query failed \(malformed open pull request list\)/);
  // AC-2: nothing was submitted for merge.
  assert.doesNotMatch(result.ghLog, /--method PUT/);
  // AC-5: and no layer was JUDGED off the truncated list — the run must not be
  // able to say "layer #55 was green" on evidence it knows is incomplete. These
  // three are the traces a judged layer leaves; what forbids a judgement that
  // leaves NONE of them is the whole-call-set identity below, not this list.
  // (The gate child reaches gh more ways than check-runs — it also reads the
  // combined status and the workflow runs — so no single absence is the child's
  // absence.)
  assert.doesNotMatch(result.ghLog, /check-runs/);
  assert.doesNotMatch(result.stdout, /automerge-gate:/);
  assert.doesNotMatch(result.stdout, /automerge-stack: layer #/);
  // The whole call set, by identity rather than by count: the bottom read plus
  // exactly MAX_PAGES list pages and nothing else. A bare count would pass a
  // run that also went and fetched something.
  const calls = result.ghLog.trim().split("\n");
  assert.equal(calls.filter((line) => /pulls\?state=open/.test(line)).length, 20, result.ghLog);
  assert.equal(calls.length, 21, result.ghLog);
});

test("AC-4: 19 full pages and a short 20th are a COMPLETE read — every layer is judged and the stack merges", (t) => {
  // The positive control that separates the skip above from "this run fetched
  // twenty pages": same page count, same layer set, one row fewer on the last
  // page — which is the endpoint saying there is no more.
  const pages = fullPages(20);
  pages[19] = pages[19].slice(0, 99);
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPullsPages: pages,
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /may be truncated/);
  assert.match(result.stdout, /automerge-stack: layer #55 position=1/);
  assert.match(result.stdout, /all 2 layer\(s\) ready — merging up to #56/);
  assert.match(
    result.ghLog,
    /--method PUT repos\/acme\/widgets\/pulls\/56\/merge-async -f merge_method=squash -f sha=0{38}56/,
  );
  // Initial and pre-submit reads each spend all twenty pages: without this the arm above
  // would also pass on a fixture that stopped early for some other reason.
  const calls = result.ghLog.trim().split("\n");
  assert.equal(calls.filter((line) => /pulls\?state=open/.test(line)).length, 40, result.ghLog);
});

test("quota in the stack's admission stops before the next layer", (t) => {
  const result = runStack(t, {
    bottom: READY_STACK[0],
    openPulls: READY_STACK,
    native: { pr: 55, state: "quota-final" },
    submit: { status: "merged" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /layer #55 GitHub quota exhausted; retry timing unknown/);
  // The gates read no receipt, so the stack's own admission of the bottom layer
  // is the one read, and #56 is never asked.
  const metrics = result.nativeMetrics.trim().split("\n").map(JSON.parse);
  assert.deepEqual(metrics, [{ pr: 55, kind: "json", path: "repos/acme/widgets" }]);
  assert.doesNotMatch(result.ghLog, /--method PUT/);
});

// The receipt is read once per layer, by the driver, after the list is read
// again: the layers' gates judge rows only (`--sha`).
const admissionsOf = (result, pr) =>
  result.nativeMetrics
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse)
    .filter((row) => row.pr === pr && row.path.endsWith("/actions/workflows/claude-review.yml"))
    .length;

test("each layer's receipt is admitted once, by the driver, and the gates judge rows only", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual([admissionsOf(result, 55), admissionsOf(result, 56)], [1, 1]);
  assert.deepEqual(
    result.nativeReads.filter((line) => !line.endsWith(" token=gate-token")),
    [],
    "the receipts are read under GATE_TOKEN, never the merge token",
  );
  assert.equal((result.stdout.match(/automerge-gate: green/g) ?? []).length, 2, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge-gate: native PASS/);
});

test("a layer whose receipt does not admit holds the stack though every gate is green", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    native: { pr: 56, state: "missing" },
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
  });
  assert.equal(result.status, 1, result.stdout);
  assert.equal((result.stdout.match(/automerge-gate: green/g) ?? []).length, 2, result.stdout);
  assert.match(result.stdout, /automerge-stack: skip: layer #56 [^\n]*native review run missing/);
  assert.doesNotMatch(result.ghLog, /merge-async/);
});

for (const movement of ["membership", "head", "base"])
  test(`observed stack ${movement} movement prevents submission`, (t) => {
    const changed = structuredClone(READY_STACK);
    if (movement === "membership") changed.pop();
    if (movement === "head") changed[0].head.sha = "b".repeat(40);
    if (movement === "base") changed[0].base.sha = "c".repeat(40);
    const result = runStack(t, {
      bottom: READY_STACK[0],
      openPulls: READY_STACK,
      openPullsAfter: changed,
      submit: { status: "merged" },
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /stack membership\/head\/base changed/);
    assert.doesNotMatch(result.ghLog, /--method PUT/);
  });

test("the usage line names the bin, never a path", () => {
  const usage = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, REPO: "acme/widgets", GATE_TOKEN: "gate-token" },
  });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /^usage: REPO=<owner>\/<repo> .*pnpm exec mw-automerge-stack/m);
  assert.doesNotMatch(usage.stderr, /automerge-stack\.mjs|scripts\//);
});

test("with neither REPO nor GH_REPO, harness.config.mjs's `repository` is the repository; the env wins over it; no config keeps usage", (t) => {
  const configured = plantedRepoRoot(t, {});
  writeFileSync(
    join(configured, "harness.config.mjs"),
    'export default { repository: "acme/widgets" };\n',
  );
  const unset = { REPO: "", GH_REPO: "", MW_REPO_ROOT: configured };
  const byEnv = runStack(t, { bottom: { number: 55, stack: null } });
  const byConfig = runStack(t, { bottom: { number: 55, stack: null }, env: unset });
  assert.equal(byEnv.status, 1, byEnv.stdout);
  assert.equal(byConfig.status, byEnv.status, byConfig.stdout);
  assert.equal(byConfig.stdout, byEnv.stdout);
  assert.match(byConfig.ghLog, /repos\/acme\/widgets\/pulls\/55/);
  const envWins = runStack(t, {
    bottom: { number: 55, stack: null },
    env: { ...unset, REPO: "other/name" },
  });
  assert.match(envWins.ghLog, /repos\/other\/name\/pulls\/55/);
  assert.doesNotMatch(envWins.ghLog, /acme\/widgets/);
  const usage = runStack(t, {
    bottom: { number: 55, stack: null },
    env: { REPO: "", GH_REPO: "", MW_REPO_ROOT: plantedRepoRoot(t, {}) },
  });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /^usage: REPO=<owner>\/<repo> /m);
});

// docs/decisions/0007: the reads that used to end in `query failed`
// are read again when GitHub transiently fails, and one still unanswered is
// exit 3 — a failure the loop counts — never the quiet skip's exit 1.
test("an open list that keeps answering 503 ends unread with exit 3, read three times, and nothing is submitted", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    env: { STACK_TEST_OPEN_503: "1" },
  });
  assert.equal(result.status, 3, result.stdout);
  assert.match(
    result.stdout,
    /automerge-stack: unread: GitHub answered 503 for repos\/acme\/widgets\/pulls\n/,
  );
  assert.doesNotMatch(result.stdout, /skip:/);
  assert.equal(result.ghLog.split("pulls?state=open").length - 1, 3);
  assert.doesNotMatch(result.ghLog, /--method PUT/);
});

test("a layer whose gate ends unread ends the stack unread too — exit 3, not `gate not green`", (t) => {
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    env: { STACK_TEST_CR_503: "1" },
  });
  assert.equal(result.status, 3, result.stdout);
  assert.match(result.stdout, /automerge-gate: unread: GitHub answered 503 for .*\/check-runs\n/);
  assert.match(result.stdout, /automerge-stack: unread: layer #55 gate\n/);
  assert.doesNotMatch(result.stdout, /gate not green/);
  assert.doesNotMatch(result.ghLog, /--method PUT/);
});

test("a layer's review admission GitHub keeps answering 503 is read three times by the driver and ends the stack unread with exit 3", (t) => {
  // The run's ledger (read-retry.ts) is the witness of the retries: two pauses,
  // then the unread sentence — the gate children's own reads all succeeded.
  const dir = mkdtempSync(join(tmpdir(), "automerge-stack-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger");
  const result = runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    native: { pr: 55, state: "unavailable-final" },
    env: { MW_READ_RETRY_LEDGER: ledger },
  });
  assert.equal(result.status, 3, result.stdout);
  assert.match(result.stdout, /automerge-gate: green/, "the layers' own gates passed first");
  const unread = "GitHub answered 503 for repos/acme/widgets/pulls/55";
  assert.ok(result.stdout.includes(`automerge-stack: unread: ${unread}\n`), result.stdout);
  assert.equal(readFileSync(ledger, "utf8"), `wait 0\nwait 0\nunread ${unread}\n`);
  assert.doesNotMatch(result.stdout, /automerge-stack: skip:/);
  assert.doesNotMatch(result.ghLog, /--method PUT/);
});

// docs/decisions/0007: GitHub refuses a merge while a review conversation is
// open and the branch requires them resolved, so the driver looks first.
const RESOLUTION_REQUIRED = [
  ...REQUIRED_CHECKS_RULES,
  { type: "pull_request", parameters: { required_review_thread_resolution: true } },
];
const CONVERSATION_REFUSAL =
  "A conversation must be resolved before this pull request can be merged.";
const waitNotice = (list) =>
  "::notice::automerge-stack: stack #7 (PR #55) waits for review conversations to be resolved: " +
  `${list} — not counted as a failure; the next automerge trigger looks again`;
const readyRun = (t, overrides) =>
  runStack(t, {
    bottom: layer(55, 1),
    openPulls: READY_STACK,
    submit: SUBMIT_OK,
    mpolls: [{ status: "merged", details: { sha: "deadbeef" } }],
    ...overrides,
  });

test("an open conversation on an upper layer ends the run with a notice before any gate, where the branch requires resolution", (t) => {
  const result = readyRun(t, {
    // An upper layer targets the branch below it; the rules asked for are `main`'s.
    openPulls: [layer(55, 1), { ...layer(56, 2), base: { ref: "feature/bottom" } }],
    threads: threadsAnswer({ 56: 2 }),
    rules: RESOLUTION_REQUIRED,
  });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout.trim().split("\n").at(-1), waitNotice("#56 (2)"));
  assert.doesNotMatch(result.stdout, /skip:/);
  assert.doesNotMatch(result.ghLog, /check-runs|--method PUT/);
  assert.match(result.ghLog, /^api graphql \[tok=pat-token\]$/m);
  assert.match(result.ghLog, /rules\/branches\/main\S* \[tok=pat-token\]$/m);
});

test("the same conversation holds nothing where no rule requires resolution, and with none open the rules are not read", (t) => {
  for (const required of [undefined, false]) {
    const rules = [...REQUIRED_CHECKS_RULES];
    if (required === false)
      rules.push({
        type: "pull_request",
        parameters: { required_review_thread_resolution: false },
      });
    const free = readyRun(t, { threads: threadsAnswer({ 56: 2 }), rules });
    assert.equal(free.status, 0, free.stdout);
  }
  const none = readyRun(t, { rules: RESOLUTION_REQUIRED });
  assert.equal(none.status, 0, none.stdout);
  assert.doesNotMatch(none.ghLog, /rules\/branches/);
});

test("a conversation or rule read that fails in any way is exit 3, names the read and submits nothing", (t) => {
  const open = { threads: threadsAnswer({ 56: 1 }) };
  for (const [what, overrides, sentence] of [
    [
      "503",
      { threadsFail: "gh: HTTP 503" },
      "review conversations: GitHub answered 503 for graphql",
    ],
    [
      "403",
      { threadsFail: "gh: HTTP 403" },
      "review conversations: GitHub answered 403 for graphql",
    ],
    [
      "malformed",
      { threads: { data: { repository: { pr55: null, pr56: null } } } },
      "review conversations: GitHub response unreadable for graphql (unexpected shape)",
    ],
    [
      "rules 404",
      { ...open, rulesFail: true },
      "branch rules: GitHub answered 404 for repos/acme/widgets/rules/branches/main",
    ],
    [
      "malformed rules",
      { ...open, rules: { message: "no list" } },
      "branch rules: GitHub response unreadable for repos/acme/widgets/rules/branches/main (unexpected shape)",
    ],
  ]) {
    const result = readyRun(t, overrides);
    assert.equal(result.status, 3, `${what}: ${result.stdout}`);
    assert.ok(result.stdout.endsWith(`automerge-stack: unread: ${sentence}\n`), result.stdout);
    assert.doesNotMatch(result.ghLog, /check-runs|--method PUT/, what);
    // Only the transient failure is read again, twice.
    assert.equal(result.ghLog.split("api graphql").length - 1, what === "503" ? 3 : 1, what);
  }
});

test("a refusal for an open conversation alone is the same wait when a second read finds one, and red otherwise", (t) => {
  const refused = (message, overrides) =>
    readyRun(t, { mpolls: [{ status: "failed", details: { message } }], ...overrides });
  const opened = { threadsAfter: threadsAnswer({ 55: 1, 56: 2 }) };

  const wait = refused(CONVERSATION_REFUSAL, opened);
  assert.equal(wait.status, 1, wait.stdout);
  assert.ok(
    wait.stdout.endsWith(
      `automerge-stack: FAILED: merge u-1 failed: ${CONVERSATION_REFUSAL}\n${waitNotice("#55 (1), #56 (2)")}\n`,
    ),
    wait.stdout,
  );
  assert.doesNotMatch(wait.ghLog, /rules\/branches/);

  const none = refused(CONVERSATION_REFUSAL);
  assert.equal(none.status, 4, none.stdout);
  assert.doesNotMatch(none.stdout, /::notice::/);

  const unread = refused(CONVERSATION_REFUSAL, { threadsAfter: { data: null } });
  assert.equal(unread.status, 3, unread.stdout);

  // GitHub appends a second reason to the same sentence.
  const combined = refused(
    `${CONVERSATION_REFUSAL}, 12 of 12 required status checks are expected.`,
    opened,
  );
  assert.equal(combined.status, 4, combined.stdout);
  assert.doesNotMatch(combined.stdout, /::notice::/);
});
