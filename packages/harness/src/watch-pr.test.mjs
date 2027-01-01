// Acceptance tests for watch-pr.mjs (docs/decisions/0087): the first poll
// emits a full baseline; the
// watcher waits for the NEXT actionable event (state / draft / labels /
// mergeStateStatus — DIRTY included / reviewDecision changes, check FAILED,
// approval withheld), reports it, and exits `terminal event` (exit 6) — with
// mergeStateStatus judged against the last SETTLED value, so GitHub's UNKNOWN
// recompute window is line-only until it outlasts UNKNOWN_POLLS; exit
// is the delivery mechanism; failing-check SET churn is informational (line
// only, never an exit); standing states at baseline exit too unless
// --ack-standing acknowledged them; every ARMED watch's termination prints
// exactly one `terminal` line as its LAST line and only the merged path exits
// 0, while `usage` (exit 2) prints none; a failing or malformed
// `gh` poll is an error line, never "no change", and K consecutive failures
// terminate while a success in between resets the counter; quiet polls stay
// silent except the liveness line at its cadence, and an unbroken run of them
// as long as the config's `watch.quietNotice.afterMinutes` prints one `quiet
// for` line and starts the configured command once, without ending the watch;
// budget expiry terminates and a restart re-emits a baseline. `gh` is stubbed via PATH: a counter file
// advances one fixture per poll.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ABSTAINS,
  CI_RUN,
  FAST,
  HEAD_SHA,
  MERGED,
  MISSING_DB_INT,
  NINE_RULES,
  PR2490_PREVIEWS,
  PR5867_ROWS,
  PR5867_RUNS,
  PR5867_RUNS_RUNNING,
  SCRIPT,
  SOURCE,
  abstentions,
  check,
  commitRow,
  commitsReads,
  layerRow,
  ciRun,
  endsOnOneTerminalLine,
  jobRow,
  makeFixture,
  missingLines,
  missingSummaries,
  noticeRecorder,
  payload,
  prViews,
  previewRow,
  QUIET_ENDED,
  QUIET_FOR,
  quietAfterPolls,
  REQUIRED_NINE,
  requiredRules,
  rulesReads,
  runSetReads,
  runWatch,
  runningRow,
  terminalLines,
  times,
  watchEnv,
  wfRun,
} from "./watch-pr-fixtures.mjs";
import { COMMITS_UNREADABLE_REASON, READER_PATCH_REASON } from "./approval-convention.mjs";

// The measured shape on PR #2354: `cancel-in-progress` killed the commitlint
// run that started 9 seconds earlier, leaving a permanent CANCELLED row beside
// its successor's SUCCESS row under the same `PR title` workflow.
const FOSSIL = [
  jobRow("commitlint", "CANCELLED", 31883974984),
  jobRow("commitlint", "SUCCESS", 31883976804),
];

test("first poll emits a baseline line containing every snapshot field", (t) => {
  const result = runWatch(t, [
    payload({
      labels: ["claude-approved"],
      mss: "BLOCKED",
      review: "APPROVED",
      checks: [check("ci", "IN_PROGRESS", null)],
    }),
    MERGED,
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 baseline state=OPEN draft=false labels=\[claude-approved\] mergeStateStatus=BLOCKED reviewDecision=APPROVED failing-checks=\[ci\]/,
  );
});

test("mergeStateStatus BLOCKED -> DIRTY is an actionable event: reported, terminal event, exit 6", (t) => {
  const result = runWatch(t, [payload({ mss: "BLOCKED" }), payload({ mss: "DIRTY" })]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 mergeStateStatus BLOCKED -> DIRTY/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("label add and label remove each end the watch as an event", (t) => {
  const added = runWatch(t, [payload({ labels: [] }), payload({ labels: ["do-not-merge"] })]);
  assert.equal(added.status, 6, added.stdout);
  assert.match(added.stdout, /watch-pr: #12 labels \[\] -> \[do-not-merge\]/);
  const removed = runWatch(t, [
    payload({ labels: ["claude-approved", "do-not-merge"] }),
    payload({ labels: ["claude-approved"] }),
  ]);
  assert.equal(removed.status, 6, removed.stdout);
  assert.match(
    removed.stdout,
    /watch-pr: #12 labels \[claude-approved,do-not-merge\] -> \[claude-approved\]/,
  );
});

test("a check going green -> failing reports the set diff AND the check FAILED event; a green same-named row never shadows a red one", (t) => {
  const result = runWatch(t, [
    payload({ checks: [check("build"), check("build")] }),
    payload({ checks: [check("build"), check("build", "COMPLETED", "FAILURE")] }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/);
  assert.match(result.stdout, /watch-pr: #12 failing-checks \[\] -> \[build\]/);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: build — \(no url\)/);
});

test("failing-check set churn alone is informational: the line prints but the watch does not exit", (t) => {
  // CI spins up (a pending row appears) and completes green — the set changes
  // twice with nothing to act on; the watch must ride through to merged.
  const result = runWatch(t, [
    payload({ checks: [] }),
    payload({ checks: [check("build", "IN_PROGRESS", null)] }),
    payload({ checks: [check("build")] }),
    MERGED,
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 failing-checks \[\] -> \[build\]/);
  assert.match(result.stdout, /watch-pr: #12 failing-checks \[build\] -> \[\]/);
  assert.match(result.stdout, /watch-pr: #12 terminal merged/);
});

// The failed row is the head's ONLY row, so the flip settles the head in the
// same poll: nothing is pending, nothing to wait for, the event reports at once
// (a failure entering an already-settled head is immediate).
test("pending -> failed on a head with nothing else pending exits with an explicit check FAILED event even though the failing set never changes", (t) => {
  const pending = payload({
    checks: [{ name: "review", status: "IN_PROGRESS", conclusion: null }],
  });
  const failed = payload({
    checks: [
      {
        name: "review",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://ci.example/run/2",
      },
    ],
  });
  const result = runWatch(t, [pending, failed]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 2, result.ghCalls.join("\n"));
  assert.match(result.stdout, /watch-pr: #12 check FAILED: review — https:\/\/ci\.example\/run\/2/);
  // The failing set stayed [review] across the flip, so no diff line fired —
  // the blind spot this event exists for (diff lines use `failing-checks [`).
  assert.doesNotMatch(result.stdout, / failing-checks \[/);
});

// ---------------------------------------------------------------------------
// `check FAILED` is reported once per HEAD, after that head's checks
// have settled. Each red lane used to be its own exit — five wakes on one head,
// measured — and every wake carried the same decision (read the log, fix, push),
// whose push cancels the rest of the run anyway.
// ---------------------------------------------------------------------------

const count = (stdout, pattern) => (stdout.match(pattern) ?? []).length;
const RUNNING = (name) => check(name, "IN_PROGRESS", null);
const RED = (name) => check(name, "COMPLETED", "FAILURE");

test("pending -> failed while another row is still pending is HELD, and reports once the head settles", (t) => {
  // The same flip as above, beside a second lane still running: the event
  // waits for that lane and fires on the poll it concludes.
  const result = runWatch(t, [
    payload({ checks: [RUNNING("review"), RUNNING("build")] }),
    payload({ checks: [RED("review"), RUNNING("build")] }),
    payload({ checks: [RED("review"), check("build")] }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  assert.equal(count(result.stdout, /check FAILED: review/g), 1, result.stdout);
  assert.match(result.stdout, /check failing \(held\): review — \(no url\) — pending: \[build\]/);
  // The held line and the report are on different polls: the hold came first.
  assert.ok(
    result.stdout.indexOf("check failing (held): review") <
      result.stdout.indexOf("check FAILED: review"),
    result.stdout,
  );
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("AC1: three lanes failing one poll apart are ONE exit, on the poll the head settles", (t) => {
  const result = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING("b"), RUNNING("c")] }),
    payload({ checks: [RED("a"), RUNNING("b"), RUNNING("c")] }),
    payload({ checks: [RED("a"), RED("b"), RUNNING("c")] }),
    payload({ checks: [RED("a"), RED("b"), RED("c")] }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 4, result.ghCalls.join("\n"));
  assert.equal(count(result.stdout, /check failing \(held\):/g), 2, result.stdout);
  assert.match(result.stdout, /check failing \(held\): a — \(no url\) — pending: \[b,c\]/);
  assert.match(result.stdout, /check failing \(held\): b — \(no url\) — pending: \[c\]/);
  // `c` entered on the settling poll itself: nothing pending, so it is never
  // held — it joins the set and the head reports as a whole.
  assert.equal(count(result.stdout, /check FAILED:/g), 3, result.stdout);
  for (const name of ["a", "b", "c"]) {
    assert.match(result.stdout, new RegExp(`watch-pr: #12 check FAILED: ${name} — \\(no url\\)`));
  }
  assert.equal(count(result.stdout, /checks settled on/g), 1, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 checks settled on aaaaaaa: 3 failed \[a,b,c\]/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("a failed check lane and the fan-in it turns red are both reported once the head settles", (t) => {
  // `check` as CI runs it: two lanes, then the fan-in, which starts only
  // after the last lane ended.
  const green = (name) => check(name, "COMPLETED", "SUCCESS");
  const result = runWatch(t, [
    payload({ checks: [green("check-rest"), RUNNING("check-backend")] }),
    payload({ checks: [green("check-rest"), RED("check-backend"), RUNNING("check")] }),
    payload({ checks: [green("check-rest"), RED("check-backend"), RED("check")] }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /check failing \(held\): check-backend — \(no url\) — pending: \[check\]/,
  );
  assert.equal(count(result.stdout, /check FAILED:/g), 2, result.stdout);
  for (const name of ["check-backend", "check"]) {
    assert.match(result.stdout, new RegExp(`watch-pr: #12 check FAILED: ${name} — \\(no url\\)`));
  }
  assert.match(
    result.stdout,
    /watch-pr: #12 checks settled on aaaaaaa: 2 failed \[check,check-backend\]/,
  );
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("AC2: a label transition is immediate even with a name held, and the held name is NOT reported by it", (t) => {
  const result = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")], labels: ["do-not-merge"] }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  assert.match(result.stdout, /watch-pr: #12 labels \[\] -> \[do-not-merge\]/);
  assert.equal(count(result.stdout, /check failing \(held\): a/g), 1, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED:/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
  // The same shape for a mergeability transition.
  const dirty = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")], mss: "DIRTY" }),
  ]);
  assert.equal(dirty.status, 6, dirty.stdout);
  assert.match(dirty.stdout, /watch-pr: #12 mergeStateStatus BLOCKED -> DIRTY/);
  assert.doesNotMatch(dirty.stdout, /check FAILED:/);
});

test("AC3: a standing failure at baseline exits at once, pending rows or not — fail-closed", (t) => {
  const result = runWatch(t, [payload({ checks: [RED("a"), RUNNING("b")] })]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 1, result.ghCalls.join("\n"));
  assert.match(result.stdout, /watch-pr: #12 check FAILED: a — \(no url\)/);
  assert.doesNotMatch(result.stdout, /check failing \(held\)/);
  assert.doesNotMatch(result.stdout, /checks settled on/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

// A row not yet completed sits in the failing set under the same name as a
// completed red one (the set is what mergeability reads), so
// `failing-checks=[a,b]` alone reads as two reds. `pending-checks` beside it
// names the rows still running, and its change line is the only line a
// pending -> failed flip prints: the failing set does not move. This fixture
// exits on the `check FAILED` event, so "never an exit" for the pending line
// itself is pinned by the churn test above (pending moves [] -> [build] -> []
// and the watch ends 0 on the merge).
test("pending-checks names the rows still running beside failing-checks, and its change line is informational", (t) => {
  const result = runWatch(
    t,
    [payload({ checks: [RED("a"), RUNNING("b")] }), payload({ checks: [RED("a"), RED("b")] })],
    { args: ["--ack-standing"] },
  );
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 2, result.ghCalls.join("\n"));
  assert.match(
    result.stdout,
    /watch-pr: #12 baseline [^\n]*failing-checks=\[a,b\] pending-checks=\[b\] stack=none/,
  );
  assert.match(result.stdout, /watch-pr: #12 pending-checks \[b\] -> \[\]/);
  // The failing set stayed [a,b] across the flip: no failing-checks diff line.
  assert.doesNotMatch(result.stdout, / failing-checks \[/);
  // `b` entered a settled head: reported at once, and the exit is the event,
  // not the informational line (the acknowledged `a` did not exit at baseline).
  assert.match(result.stdout, /watch-pr: #12 check FAILED: b — \(no url\)/);
  assert.equal(count(result.stdout, /check FAILED: a/g), 1, result.stdout);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("AC4: a hold that outlasts MAX_SETTLE_POLLS reports the partial set once and exits — silence is never success", (t) => {
  // The last fixture repeats as poll-last, so `b` never concludes; the poll
  // budget sits past the bound so the bound, not the budget, ends the watch.
  // Raw-wire fixture processes cost more per poll; the hang guard leaves room
  // for all61 polls under the parallel harness lane, without changing the bound.
  const result = runWatch(
    t,
    [
      payload({ checks: [RUNNING("a"), RUNNING("b")] }),
      payload({ checks: [RED("a"), RUNNING("b")] }),
    ],
    { args: ["--budget-polls", "70"], timeout: 120_000 },
  );
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 61, result.ghCalls.join("\n"));
  assert.equal(count(result.stdout, /checks unsettled after 60 polls/g), 1, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 checks unsettled after 60 polls on aaaaaaa: reporting the partial set \[a\] while \[b\] has not concluded/,
  );
  assert.equal(count(result.stdout, /check FAILED: a/g), 1, result.stdout);
  assert.equal(count(result.stdout, /check failing \(held\): a/g), 1, result.stdout);
  assert.doesNotMatch(result.stdout, /checks settled on/);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"], result.stdout);
});

test("AC5: --ack-standing started again on a settled head does not re-report the same set", (t) => {
  const standing = payload({ checks: [RED("a"), RED("b")] });
  const result = runWatch(t, [standing, standing, standing, standing, standing, MERGED], {
    args: ["--ack-standing"],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(count(result.stdout, /check FAILED:/g), 2, result.stdout);
  assert.doesNotMatch(result.stdout, /check failing \(held\)/);
  assert.doesNotMatch(result.stdout, /checks settled on/);
  endsOnOneTerminalLine(result.stdout, /terminal merged$/);
});

test("AC6: a NEW failure entering a settled head has nothing to wait for and reports at once", (t) => {
  const result = runWatch(
    t,
    [payload({ checks: [RED("a")] }), payload({ checks: [RED("a"), RED("b")] })],
    { args: ["--ack-standing"] },
  );
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 2, result.ghCalls.join("\n"));
  assert.match(result.stdout, /watch-pr: #12 check FAILED: b — \(no url\)/);
  assert.equal(count(result.stdout, /check FAILED: a/g), 1, result.stdout); // the baseline's
  assert.doesNotMatch(result.stdout, /check failing \(held\)/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("AC7: a head change discards the held set — the new head's failures are its own", (t) => {
  const headB = "b".repeat(40);
  const result = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING("b"), RUNNING("c")] }),
    payload({ checks: [RED("a"), RUNNING("b"), RED("c")] }),
    // The head changes while `a` is held and `c` runs again.
    payload({ checks: [RED("a"), RUNNING("b"), RUNNING("c")] }),
    payload({ checks: [RUNNING("b")], head: headB }),
    payload({ checks: [check("b")], head: headB }),
    MERGED,
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(count(result.stdout, /check failing \(held\): a/g), 1, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED:/);
  assert.doesNotMatch(result.stdout, /checks settled on/);
  assert.doesNotMatch(result.stdout, /(recovered|no longer judged) before settle/);
  endsOnOneTerminalLine(result.stdout, /terminal merged$/);
});

test("a name red on the old head and red again on the new head's first observation is ENTERING — it is not swallowed by the old head's bucket", (t) => {
  // A fast lane that finishes inside one poll interval: the new head's first
  // poll already shows it red. Judged against the old head's bucket the name
  // would read as "still failing" and never report — exit 0, no event.
  const headB = "b".repeat(40);
  const result = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")], head: headB }),
    payload({ checks: [RED("a"), check("b")], head: headB }),
    MERGED,
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 4, result.ghCalls.join("\n"));
  assert.equal(count(result.stdout, /check failing \(held\): a/g), 2, result.stdout);
  assert.equal(count(result.stdout, /check FAILED: a/g), 1, result.stdout);
  assert.match(result.stdout, /checks settled on bbbbbbb: 1 failed \[a\]/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("AC8: a held failure that turns green before the settle is dropped, not reported", (t) => {
  const result = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING("b")] }),
    payload({ checks: [RED("a"), RUNNING("b")] }),
    payload({ checks: [check("a"), RUNNING("b")] }),
    payload({ checks: [check("a"), check("b")] }),
    MERGED,
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED:/);
  assert.equal(count(result.stdout, /check recovered before settle: a/g), 1, result.stdout);
  assert.doesNotMatch(result.stdout, /checks settled on/);
  endsOnOneTerminalLine(result.stdout, /terminal merged$/);
});

test("a held failure whose check only runs again has not recovered until that run is green", (t) => {
  const hold = "merge-hold / do-not-merge";
  const result = runWatch(t, [
    payload({ checks: [RUNNING("a"), RUNNING(hold), RUNNING("b")] }),
    payload({ checks: [RED("a"), RED(hold), RUNNING("b")] }),
    payload({ checks: [RUNNING("a"), RED(hold), RUNNING("b")] }),
    payload({ checks: [RUNNING("a"), RED(hold), RUNNING("b")] }),
    // The re-run fails, so the name is held again, and a second re-run starts.
    payload({ checks: [RED("a"), RED(hold), RUNNING("b")] }),
    payload({ checks: [RUNNING("a"), RED(hold), RUNNING("b")] }),
    payload({ checks: [check("a"), RED(hold), RUNNING("b")] }),
    // The hold label takes the hold's own row out of the judgement.
    payload({ checks: [check("a"), RED(hold), RUNNING("b")], labels: ["hold"] }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.deepEqual(result.stdout.match(/(?<=#12 check ).* before settle: .*/g), [
    "running again before settle: a",
    "running again before settle: a",
    "recovered before settle: a",
    `no longer judged before settle: ${hold}`,
  ]);
});

test("AC9: a deferred cancelled fossil is a PENDING row — an unrelated failure waits for its successor", (t) => {
  // The fossil's successor is a run the rollup shows only as a running row; a
  // red `build` that arrives beside it is held until that successor concludes.
  const fossil = jobRow("commitlint", "CANCELLED", 31883974984);
  const result = runWatch(t, [
    payload({
      checks: [
        fossil,
        runningRow("commitlint-again", "IN_PROGRESS", 31883976804),
        RUNNING("build"),
      ],
    }),
    payload({
      checks: [
        fossil,
        runningRow("commitlint-again", "IN_PROGRESS", 31883976804),
        jobRow("build", "FAILURE", 40001, { workflow: "CI" }),
      ],
    }),
    payload({
      checks: [
        fossil,
        jobRow("commitlint-again", "SUCCESS", 31883976804),
        jobRow("build", "FAILURE", 40001, { workflow: "CI" }),
      ],
    }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  assert.equal(count(result.stdout, /awaiting successor run: commitlint /g), 1, result.stdout);
  assert.match(
    result.stdout,
    /check failing \(held\): build — [^\n]* — pending: \[commitlint,commitlint-again\]/,
  );
  assert.equal(count(result.stdout, /check FAILED: build /g), 1, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED: commitlint/);
  assert.match(result.stdout, /superseded cancelled check-run: commitlint /);
  assert.match(result.stdout, /checks settled on aaaaaaa: 1 failed \[build\]/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("the settle bound counts only polls that hold a name: pending rows on a green head are waited on, never bounded", (t) => {
  const result = runWatch(
    t,
    [...Array(65).fill(payload({ checks: [check("a"), RUNNING("b")] })), MERGED],
    { args: ["--budget-polls", "70"], timeout: 120_000 },
  );
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /checks unsettled/);
  endsOnOneTerminalLine(result.stdout, /terminal merged$/);
});

test("a reviewDecision change is an actionable event", (t) => {
  const result = runWatch(t, [
    payload({ review: "REVIEW_REQUIRED" }),
    payload({ review: "APPROVED" }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 reviewDecision REVIEW_REQUIRED -> APPROVED/);
});

test("review check green without claude-approved exits as approval withheld", (t) => {
  const running = payload({ checks: [check("review", "IN_PROGRESS", null)] });
  const green = payload({ checks: [check("review")] });
  const result = runWatch(t, [running, green]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 review completed WITHOUT claude-approved/);
  assert.match(result.stdout, /approval withheld, read the review comment/);
});

test("approval withheld standing at baseline exits without --ack-standing and is acknowledged with it; a review re-run lets the event fire again", (t) => {
  const green = payload({ checks: [check("review")] });
  const running = payload({ checks: [check("review", "IN_PROGRESS", null)] });
  const bareRun = runWatch(t, [green]);
  assert.equal(bareRun.status, 6, bareRun.stdout);
  assert.match(bareRun.stdout, /watch-pr: #12 review completed WITHOUT claude-approved/);
  // Acked: the standing state prints once and the watch stays up through the
  // persisting state (poll 2); the re-run (poll 3) lets the event fire again, so the
  // next green completion (poll 4) is a NEW withheld event and exits.
  const ackedRun = runWatch(t, [green, green, running, green], { args: ["--ack-standing"] });
  assert.equal(ackedRun.status, 6, ackedRun.stdout);
  assert.equal(
    (ackedRun.stdout.match(/watch-pr: #12 review completed WITHOUT claude-approved/g) ?? []).length,
    2,
    ackedRun.stdout,
  );
});

test("no approval-withheld event when claude-approved is present or the review check is not green", (t) => {
  const approved = runWatch(t, [
    payload({ labels: ["claude-approved"], checks: [check("review")] }),
    MERGED,
  ]);
  assert.equal(approved.status, 0, approved.stdout);
  assert.doesNotMatch(approved.stdout, /approval withheld/);
  const notGreen = runWatch(t, [
    payload({ checks: [check("review", "IN_PROGRESS", null)] }),
    MERGED,
  ]);
  assert.equal(notGreen.status, 0, notGreen.stdout);
  assert.doesNotMatch(notGreen.stdout, /approval withheld/);
});

test("state=MERGED prints terminal merged and exits 0 — merged wins over any event in the same poll", (t) => {
  const result = runWatch(t, [payload(), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  // The OPEN -> MERGED state diff is actionable, but the merged terminal takes
  // precedence over `terminal event`.
  assert.match(result.stdout, /watch-pr: #12 state OPEN -> MERGED/);
  endsOnOneTerminalLine(result.stdout, /terminal merged$/);
});

test("state=CLOSED without merge prints terminal closed-without-merge and exits 3", (t) => {
  const result = runWatch(t, [payload({ state: "CLOSED" })]);
  assert.equal(result.status, 3, result.stdout);
  endsOnOneTerminalLine(result.stdout, /terminal closed-without-merge$/);
});

test("a failing gh poll emits an error line and polling continues — a later event is still delivered", (t) => {
  const result = runWatch(t, [payload(), "fail", payload({ mss: "DIRTY" })]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: error: /);
  assert.match(result.stdout, /watch-pr: #12 mergeStateStatus BLOCKED -> DIRTY/);
});

test("K consecutive gh failures terminate with exit 4; a success in between resets the counter", (t) => {
  const result = runWatch(t, [payload(), "fail", "fail", payload(), "fail", "fail", "fail"], {
    args: ["--max-consecutive-errors", "3"],
  });
  assert.equal(result.status, 4, result.stdout);
  endsOnOneTerminalLine(result.stdout, /terminal error \(3 consecutive poll failures/);
  // 5 error lines total: the quiet success at poll 4 reset the counter, so
  // termination needed three MORE failures, not one.
  assert.equal((result.stdout.match(/watch-pr: error: /g) ?? []).length, 5, result.stdout);
});

test("malformed JSON is a poll error, not a crash and not a diff", (t) => {
  const result = runWatch(t, [payload(), "certainly-not-json", MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: error: GitHub response unreadable for graphql \(body is not JSON\)/,
  );
  // The only change line is the final OPEN -> MERGED transition: the garbage
  // poll produced no diff of its own.
  assert.equal((result.stdout.match(/ -> /g) ?? []).length, 1, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 state OPEN -> MERGED/);
});

test("quiet polls emit nothing except the watching (no change) line at the configured cadence", (t) => {
  const result = runWatch(
    t,
    [payload(), payload(), payload(), payload(), payload(), payload(), payload(), MERGED],
    { args: ["--alive-every-polls", "3"] },
  );
  assert.equal(result.status, 0, result.stdout);
  const lines = result.stdout.split("\n").filter(Boolean);
  assert.equal(
    (result.stdout.match(/watch-pr: #12 watching \(no change\)/g) ?? []).length,
    2,
    result.stdout,
  );
  // baseline + two liveness lines + the merge transition + terminal — nothing else.
  assert.equal(lines.length, 5, result.stdout);
});

test("budget expiry prints terminal budget-expired, exits 5, and a restart re-emits a baseline", (t) => {
  const args = ["--budget-minutes", "0.003"];
  const first = runWatch(t, [payload()], { args });
  assert.equal(first.status, 5, first.stdout);
  endsOnOneTerminalLine(first.stdout, /terminal budget-expired$/);
  const restart = runWatch(t, [payload()], { args });
  assert.equal(restart.status, 5, restart.stdout);
  assert.match(restart.stdout, /watch-pr: #12 baseline state=OPEN /, "restart must re-baseline");
});

test("a poll budget ends the same way: --budget-polls 3 reads the pull request exactly three times, then terminal budget-expired exits 5", (t) => {
  // The same claim as the minute budget — the watch ends on the budget, on one
  // terminal line, with the same reason and the same code — checked by COUNT
  // rather than by racing a wall clock against the polls' process spawns.
  const result = runWatch(t, [payload()], { args: ["--budget-polls", "3"] });
  assert.equal(result.status, 5, result.stdout);
  assert.equal(
    result.ghCalls.filter((call) => call.includes("query WatchSnapshot")).length,
    3,
    result.ghCalls.join("\n"),
  );
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal budget-expired"]);
  // Zero is not a budget: usage and exit 2, and no `terminal` line — bad usage
  // never starts a watch, so no `gh` is ever called (spawned bare on purpose:
  // `runWatch` reads the stub's log, and a usage exit writes none).
  const zero = spawnSync(process.execPath, [SCRIPT, "12", "--budget-polls", "0"], {
    encoding: "utf8",
    env: { ...process.env, REPO: "acme/widgets" },
  });
  assert.equal(zero.status, 2, zero.stderr);
  assert.match(zero.stderr, /usage: /);
  assert.deepEqual(terminalLines(zero.stdout), []);
});

// A runnable copy of the watcher with one edit applied — the only faithful
// control for a timing question, because a hand-written stand-in produces its
// output on a different schedule than the real poll loop. The copy lives
// outside `src/`, so its sibling imports are rewritten to file URLs; a copy
// left inside `src/` would be read by the suites that scan that directory.
function scriptVariant(root, name, edits) {
  const siblings = dirname(SCRIPT);
  let text = SOURCE.replace(
    // The quote is a character class so both spellings of a sibling import are
    // rewritten; the assertion below is what says the rewrite reached them all.
    /from ["']\.\/([^"']+)["']/g,
    (_, module) => `from ${JSON.stringify(pathToFileURL(join(siblings, module)).href)}`,
  );
  assert.doesNotMatch(text, /from ["']\.\//, "a sibling import survived the rewrite");
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `the variant's anchor is gone from the source: ${from}`);
    text = text.replace(from, to);
  }
  const file = join(root, name);
  writeFileSync(file, text);
  return file;
}

const scratch = (t, prefix) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

function spawnWatch(argv, env) {
  const child = spawn(process.execPath, argv, { stdio: ["ignore", "pipe", "pipe"], env });
  const seen = { stdout: "", stderr: "" };
  const startedAt = Date.now();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    seen.stderr += chunk;
  });
  const closed = new Promise((resolve) =>
    child.on("close", (status, signal) =>
      resolve({ ...seen, status, signal, ms: Date.now() - startedAt }),
    ),
  );
  const drain = () => {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      seen.stdout += chunk;
    });
  };
  return { child, closed, drain };
}

// A reader that is NOT draining, which is the only way a backlog builds: the
// parent blocks its own event loop, so nothing is read off the pipe until the
// block lifts. The listener is attached up front on purpose — node resumes a
// child's stdio when the child exits, and a listener attached after that point
// receives nothing at all, which reads like a total loss on every platform.
const stall = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Long enough to outlast the whole two-poll run: a stall the child OUTLIVES
// stages no backlog at all, and then both shapes deliver everything.
const STALL_MS = 3_000;

function runStalled(argv, env) {
  const watch = spawnWatch(argv, env);
  watch.drain();
  stall(STALL_MS);
  return watch.closed;
}

// Past the pipe buffer (64 KiB on darwin and linux alike) a write no longer
// completes synchronously, which is where the two shapes part company.
const BACKLOG_BYTES = 200 * 1024;

const backlogLabels = () => {
  const labels = [];
  for (let bytes = 0; bytes < BACKLOG_BYTES; bytes += 410)
    labels.push(`backlog-${labels.length}-${"z".repeat(400)}`);
  return labels;
};

test("a terminal line survives a stdout backlog past the pipe buffer, where the plain exit shape loses it", {
  timeout: 60_000,
}, async (t) => {
  const root = scratch(t, "watch-pr-backlog-");
  const labels = backlogLabels();
  const polls = [payload({ labels }), payload({ labels, mss: "DIRTY" })];
  // The CONTROL is this same watcher with the one edit reverted, so it runs the
  // same poll loop over the same fixture on the same schedule. Its loss is what
  // makes the survival below a measurement instead of a platform (or a machine
  // load) where nothing was ever at risk.
  const control = scriptVariant(root, "control.mjs", [
    ["process.exitCode = code;", "process.exit(code);"],
  ]);
  const args = ["12", ...FAST];
  const lost = await runStalled([control, ...args], watchEnv(makeFixture(t, polls)));
  assert.equal(lost.status, 6, `the control never reached its terminal: ${lost.stderr}`);
  if (lost.stdout.includes("terminal event")) {
    t.diagnostic(
      `the control kept its terminal line on ${platform()} (${lost.stdout.length} bytes arrived ` +
        `in ${lost.ms}ms against a ${STALL_MS}ms stall) — either a pipe write completes ` +
        "synchronously here or the run outlived the stall, so nothing staged the loss this pin " +
        "exists to catch",
    );
    t.skip("no observable backlog loss under these conditions");
    return;
  }
  t.diagnostic(
    `the control lost its terminal line on ${platform()}: ${lost.stdout.length} of ` +
      `${BACKLOG_BYTES} bytes arrived`,
  );

  const kept = await runStalled([SCRIPT, ...args], watchEnv(makeFixture(t, polls)));
  assert.equal(kept.status, 6, kept.stderr);
  assert.ok(
    kept.stdout.length > 64 * 1024,
    `${kept.stdout.length} bytes arrived — either no backlog was staged, or one was and the ` +
      "run was truncated at the pipe buffer",
  );
  const lines = kept.stdout.split("\n").filter(Boolean);
  assert.equal(lines.at(-1), "watch-pr: #12 terminal event", lines.at(-1)?.slice(0, 120));
});

test("a read end that CLOSES costs the report its text but never its exit code", {
  timeout: 30_000,
}, async (t) => {
  // Once the watcher reports an exit code, EPIPE must preserve it.
  // Before termination there is no code to preserve and a broken pipe
  // can still end the watcher with exit 1.
  const labels = backlogLabels();
  const polls = [payload({ labels }), payload({ labels, mss: "DIRTY" })];
  const watch = spawnWatch([SCRIPT, "12", ...FAST], watchEnv(makeFixture(t, polls)));
  // Closing on the FIRST chunk is what makes this deterministic: everything
  // still queued behind it — the terminal line among them — then meets a pipe
  // with no reader. A timer instead races the child's start-up.
  watch.child.stdout.once("data", () => watch.child.stdout.destroy());
  const dead = await watch.closed;
  assert.equal(
    dead.status,
    6,
    `the terminal code did not survive a closed read end: ${dead.stderr}`,
  );
  assert.equal(dead.signal, null);
  assert.doesNotMatch(dead.stderr, /EPIPE|Error/, dead.stderr);
});

// What the grace timer says on its way out, in the variant below only — and it
// says WHICH grace it was, because the value is what makes the announcement a
// discriminator rather than a mood. The shipped script stays silent: this is
// the instrument, not the behaviour.
const GRACE_MARK = "watch-pr: flush grace fired after ";
/** The variant's grace, as source text and as the value the mark must carry. */
const SHORT_GRACE_MS = "400";

// The timeout is a HANG guard and not a speed assertion — the value follows
// `automerge-stack.test.mjs` rather than the length of any grace,
// because a grace that regressed would hang here rather than fail, and a hung
// lane is not a red.
test("a read end held OPEN and never drained is bounded by the flush grace, not left to hang", {
  timeout: 180_000,
}, async (t) => {
  const root = scratch(t, "watch-pr-grace-");
  // Nothing here is timed, and nothing is given up for that. The arm
  // reads three things off the child, all of them observations: the reported
  // exit code survived a blocked reader (`status`), the exit came THROUGH the
  // grace rather than by another path (the mark exists), and the grace it came
  // through was the SHORTENED one (the mark carries the value).
  //
  // So the shortened grace is economy AND a checked precondition: at the
  // shipped 10s this arm would verify the same behaviour ten seconds later, but
  // it would no longer be verifying the harness, so it goes red instead
  // (measured here: 10377ms red with the shortening removed, against 0.69s
  // green with it). `scriptVariant` hard-errors on a missing anchor as well, so
  // `const FLUSH_GRACE_MS = 10_000;` is pinned to the source by the same line
  // that shortens it.
  //
  // There is no bound on elapsed time: a loaded machine breaks one while the
  // grace works, and an exit moved ahead of the timer stays inside it. It would
  // be a performance budget rather than a claim this script makes.
  //
  // A two-copy ordering test (a 20x longer grace still running when the short
  // one exits) was also built and rejected: at sixteen spinners it went red 4
  // times in 8 with the short copy taking 39-82 SECONDS. Once starvation
  // outlasts the LONGER grace both copies are merely overdue and their poll
  // work, not their graces, decides who exits first — 4-in-8 is a coin flip, so
  // what decides it there is scheduler noise rather than anything the arm means
  // to assert.
  const impatient = scriptVariant(root, "impatient.mjs", [
    ["const FLUSH_GRACE_MS = 10_000;", `const FLUSH_GRACE_MS = ${SHORT_GRACE_MS};`],
    [
      "setTimeout(() => process.exit(code), FLUSH_GRACE_MS)",
      `setTimeout(() => { process.stderr.write(${JSON.stringify(GRACE_MARK)} + ` +
        'FLUSH_GRACE_MS + "\\n"); process.exit(code); }, FLUSH_GRACE_MS)',
    ],
  ]);
  const labels = backlogLabels();
  const fixture = makeFixture(t, [payload({ labels }), payload({ labels, mss: "DIRTY" })]);
  // Nothing is ever read: node resumes a child's stdio only once it EXITS, so
  // this reader is the one that never takes delivery at all.
  const watch = spawnWatch([impatient, "12", ...FAST], watchEnv(fixture));
  t.after(() => watch.child.kill("SIGKILL"));
  const bounded = await watch.closed;
  assert.equal(bounded.status, 6, `the grace did not carry the code: ${bounded.stderr}`);
  // Three causes share this line and the message says so: the reader drained so
  // nothing ever blocked, the exit was moved ahead of the timer, or the
  // shortening stopped applying and the child announced a different grace.
  assert.ok(
    bounded.stderr.includes(`${GRACE_MARK}${SHORT_GRACE_MS}\n`),
    "the exit did not come through the shortened grace — the reader may have drained, the exit " +
      `may sit ahead of the timer, or the substitution may have stopped applying: ${bounded.stderr}`,
  );
  t.diagnostic(`a never-draining reader exited through the grace at ${bounded.ms}ms`);
});

test("baseline reports stack membership when present and stack=none otherwise (ADR-0150)", (t) => {
  const stacked = runWatch(t, [payload(), MERGED], {
    stack: { number: 7, size: 2, position: 1 },
  });
  assert.equal(stacked.status, 0, stacked.stdout);
  // No `#` on the stack number: a stack id is not a pull request number, and
  // GitHub renders `#2508` as a reference to whatever issue or PR holds that
  // number (measured: stack #2508 resolves to neither). Now that layer lines
  // print `#` on REAL PR numbers, an ambiguous `#` in the same log would be
  // this file's own doing — so the negative pin belongs here.
  assert.match(stacked.stdout, /watch-pr: #12 baseline [^\n]*stack=7 1\/2/);
  assert.doesNotMatch(stacked.stdout, /stack=#/);
  const plain = runWatch(t, [MERGED]);
  assert.equal(plain.status, 0, plain.stdout);
  assert.match(plain.stdout, /watch-pr: #12 baseline [^\n]*stack=none/);
});

test("a failed stack lookup warns and degrades to unstacked — the watch itself survives", (t) => {
  const result = runWatch(t, [MERGED], { stack: "fail" });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /watch-pr: warn: stack lookup failed — treating #12 as unstacked/);
  assert.match(result.stdout, /stack=none/);
});

test("a STACKED draft is a standing actionable event; an unstacked draft is not", (t) => {
  const stacked = runWatch(t, [payload({ draft: true })], {
    stack: { number: 7, size: 2, position: 2 },
  });
  assert.equal(stacked.status, 6, stacked.stdout);
  assert.match(
    stacked.stdout,
    /watch-pr: #12 stacked layer is DRAFT — automation skips the whole stack; mark it ready \(gh pr ready 12\)/,
  );
  const plain = runWatch(t, [payload({ draft: true }), MERGED]);
  assert.equal(plain.status, 0, plain.stdout);
  assert.doesNotMatch(plain.stdout, /stacked layer is DRAFT/);
});

// A stall needs a head the gate would actually judge, so every fixture below
// carries at least one green check-run. `checks: []` is the shape the gate reads
// as `no checks yet` and abstains on — it can no longer carry a stall claim
// here either, and an arm that kept it would pass, or stay silent, for
// a reason it does not name.
const JUDGED = [check("check")];

test("automerge stalled: CLEAN+approved+all green persisting seven polls exits with the merge recipe (ADR-0007)", (t) => {
  const ready = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: JUDGED });
  const result = runWatch(t, [ready]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 automerge stalled — [^\n]*unmerged for 7 polls/);
  assert.match(result.stdout, /gh pr merge 12 --squash/);
  assert.equal(prViews(result), 7, result.ghCalls.join("\n"));
  // One poll short and the automation's merge arrives: the merge is the
  // watch's only word, and no recipe was ever handed out.
  const landed = runWatch(t, [...times(6, ready), MERGED]);
  assert.equal(landed.status, 0, landed.stdout);
  assert.doesNotMatch(landed.stdout, /automerge stalled|gh pr merge/, landed.stdout);
  assert.deepEqual(terminalLines(landed.stdout), ["watch-pr: #12 terminal merged"]);
});

// The moment a pull request TURNS ready belongs to the merge automation: the
// settled change prints, says whose turn it is, and ends no watch. What ends
// one is the merge, or the stall when the automation does not come.
const APPROVED_WAITING = payload({
  mss: "BLOCKED",
  labels: ["claude-approved"],
  checks: [...JUDGED, check("e2e", "IN_PROGRESS", null)],
});
const APPROVED_GREEN = payload({
  mss: "CLEAN",
  labels: ["claude-approved"],
  checks: [...JUDGED, check("e2e")],
});
const TURNED_READY =
  /^watch-pr: #12 mergeStateStatus BLOCKED -> CLEAN \(claude-approved\+all judged checks green — the merge automation's turn, not an event\)$/m;
const TURNED_CLEAN_EVENT = /^watch-pr: #12 mergeStateStatus BLOCKED -> CLEAN$/m;

test("turning approved, green and CLEAN is the automation's turn: a line, no exit, and the merge ends the watch", (t) => {
  const result = runWatch(t, [APPROVED_WAITING, APPROVED_GREEN, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, TURNED_READY);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"]);
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  // UNSTABLE that red deploy previews alone explain is the same turn.
  const previews = runWatch(t, [
    APPROVED_WAITING,
    payload({
      mss: "UNSTABLE",
      labels: ["claude-approved"],
      checks: [...APPROVED_GREEN.statusCheckRollup, ...PR2490_PREVIEWS],
    }),
    MERGED,
  ]);
  assert.equal(previews.status, 0, previews.stdout);
  assert.match(
    previews.stdout,
    /^watch-pr: #12 mergeStateStatus BLOCKED -> UNSTABLE \([^\n]*the merge automation's turn, not an event\)$/m,
  );
});

test("a change to CLEAN the automation will not merge from still wakes the loop", (t) => {
  // The pull request's own opt-out label: the automation skips it.
  const HELD = ["claude-approved", "do-not-merge"];
  const optedOut = runWatch(t, [
    payload({ mss: "BLOCKED", labels: HELD, checks: APPROVED_WAITING.statusCheckRollup }),
    payload({ mss: "CLEAN", labels: HELD, checks: APPROVED_GREEN.statusCheckRollup }),
    MERGED,
  ]);
  // Nothing judged on the head: the gate abstains.
  const unjudged = runWatch(t, [
    payload({ mss: "BLOCKED", labels: ["claude-approved"] }),
    payload({ mss: "CLEAN", labels: ["claude-approved"] }),
    MERGED,
  ]);
  // Unapproved: the label is the automation's condition, and it is absent.
  const unapproved = runWatch(t, [
    payload({ mss: "BLOCKED", checks: APPROVED_WAITING.statusCheckRollup }),
    payload({ mss: "CLEAN", checks: APPROVED_GREEN.statusCheckRollup }),
    MERGED,
  ]);
  // A red check that is no deploy preview: the gate refuses this head.
  const red = runWatch(t, [
    APPROVED_WAITING,
    payload({
      mss: "UNSTABLE",
      labels: ["claude-approved"],
      checks: [...JUDGED, check("e2e"), check("advisory", "COMPLETED", "FAILURE")],
    }),
    MERGED,
  ]);
  for (const [result, line] of [
    [optedOut, TURNED_CLEAN_EVENT],
    [unjudged, TURNED_CLEAN_EVENT],
    [unapproved, TURNED_CLEAN_EVENT],
    [red, /^watch-pr: #12 mergeStateStatus BLOCKED -> UNSTABLE$/m],
  ]) {
    assert.equal(result.status, 6, result.stdout);
    assert.match(result.stdout, line);
    assert.doesNotMatch(result.stdout, /not an event/, result.stdout);
    assert.equal(prViews(result), 2, result.ghCalls.join("\n"));
  }
});

test("another event on the poll that turns ready still exits, with the turn named beside it", (t) => {
  const result = runWatch(t, [
    APPROVED_WAITING,
    payload({
      mss: "CLEAN",
      labels: ["claude-approved", "needs-docs"],
      checks: APPROVED_GREEN.statusCheckRollup,
    }),
    MERGED,
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 labels /);
  assert.match(result.stdout, TURNED_READY);
  assert.equal(prViews(result), 2, result.ghCalls.join("\n"));
});

test("an automation that never comes: the turn does not end the watch, the seventh ready poll does", (t) => {
  const result = runWatch(t, [APPROVED_WAITING, APPROVED_GREEN]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, TURNED_READY);
  assert.match(result.stdout, /watch-pr: #12 automerge stalled — [^\n]*unmerged for 7 polls/);
  // The waiting poll, then seven ready ones.
  assert.equal(prViews(result), 8, result.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
  // --ack-standing acknowledges a stall that stood when the watch started; this
  // one did not, so the same watch under the flag ends on the same poll.
  const acked = runWatch(t, [APPROVED_WAITING, APPROVED_GREEN], {
    args: ["--ack-standing", "--budget-polls", "12"],
  });
  assert.equal(acked.status, 6, acked.stdout);
  assert.equal(prViews(acked), 8, acked.ghCalls.join("\n"));
});

test("usage and both stall recipes name a bin and no path, from a foreign cwd and an empty root", (t) => {
  // A cwd that is NOT the repository root and MW_REPO_ROOT at an EMPTY root:
  // nothing a recipe could spell as a path exists under either, so a recipe
  // that still resolved one would be red here. The two it names are bins of
  // this package, so one case covers every cwd.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "watch-pr-cwd-")));
  const empty = realpathSync(mkdtempSync(join(tmpdir(), "watch-pr-root-")));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  });
  const ready = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: JUDGED });
  const env = { MW_REPO_ROOT: empty };
  const stacked = runWatch(t, [ready, ready, ready], {
    cwd,
    env,
    stack: { number: 7, size: 2, position: 1 },
  });
  assert.equal(stacked.status, 6, stacked.stdout);
  const stackLine = stacked.stdout.match(/^watch-pr: #12 automerge stalled — .*$/m);
  assert.ok(stackLine, stacked.stdout);
  assert.match(stackLine[0], /merge via `pnpm exec mw-automerge-stack 12` \(ADR-0150\)/);
  assert.doesNotMatch(stacked.stdout, /gh pr merge 12 --squash/);
  const single = runWatch(t, [ready, ready, ready], { cwd, env });
  assert.equal(single.status, 6, single.stdout);
  const singleLine = single.stdout.match(/^watch-pr: #12 automerge stalled — .*$/m);
  assert.ok(singleLine, single.stdout);
  // The merge is the whole recipe: GitHub deletes the head branch (ADR-0076).
  assert.match(
    singleLine[0],
    /; merge with `gh pr merge 12 --squash --match-head-commit [0-9a-f]{40}` \(GitHub deletes the head branch, ADR-0076\)$/,
  );
  for (const line of [stackLine[0], singleLine[0]]) {
    assert.doesNotMatch(line, /\//, line);
    assert.doesNotMatch(line, /scripts|\.mjs/, line);
  }
  // usage() from that cwd names the bin and no path at all.
  const usage = spawnSync(process.execPath, [SCRIPT], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, REPO: "acme/widgets" },
  });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /^usage: REPO=<owner>\/<repo> pnpm exec mw-watch-pr <pr-number> /m);
  assert.doesNotMatch(usage.stderr, /watch-pr\.mjs|scripts\//);
});

test("no stall event while an opt-out label or a non-CLEAN state remains", (t) => {
  const held = payload({
    mss: "CLEAN",
    labels: ["claude-approved", "do-not-merge"],
    checks: JUDGED,
  });
  const result = runWatch(t, [...times(8, held), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  // Positive control: the same fixture with the label REMOVED does stall. Both
  // arms are silent without it, so the assertion above attributes the silence to
  // `do-not-merge` — this is what makes that attribution measured rather than
  // assumed, and it is the arm the floor would otherwise silence for free.
  const unheld = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: JUDGED });
  const control = runWatch(t, [unheld, unheld, unheld]);
  assert.equal(control.status, 6, control.stdout);
  assert.match(control.stdout, /automerge stalled/);
  const blocked = payload({ mss: "BLOCKED", labels: ["claude-approved"], checks: JUDGED });
  const blockedRun = runWatch(t, [...times(8, blocked), MERGED]);
  assert.equal(blockedRun.status, 0, blockedRun.stdout);
  assert.doesNotMatch(blockedRun.stdout, /automerge stalled/);
});

// The merge hold's rows (merge-hold.yml) and the review's `claude-approved`
// status restate labels this watcher reads off the pull request. A held pull
// request wears a red `do-not-merge` row for as long as it is held, and GitHub
// reads that as UNSTABLE; the review writes the status red whenever it clears
// the approval.
test("a held pull request's red hold row is its hold, never a failed check", (t) => {
  const holdRow = check("do-not-merge", "COMPLETED", "FAILURE");
  const held = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved", "do-not-merge"],
    checks: [...JUDGED, holdRow],
  });
  const result = runWatch(t, [...times(4, held), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/);
  assert.match(result.stdout, /held for 3 polls by its own opt-out label "do-not-merge"/);
  // Positive control: a red row under any other name is still a failure.
  const other = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved", "do-not-merge"],
    checks: [...JUDGED, check("lint", "COMPLETED", "FAILURE")],
  });
  const control = runWatch(t, [other, MERGED]);
  assert.match(control.stdout, /check FAILED: lint/);
});

// Without a hold label a merge-hold row is judged like any row, as the gate
// judges it: a red one is a failure to rerun, a running one is pending, and
// neither is a head to call stalled or to merge by hand, whatever a red deploy
// preview says about UNSTABLE.
test("without a hold label a merge-hold row is judged, and no preview explains it away", (t) => {
  const preview = { context: "matchwire-dev - web", state: "FAILURE" };
  // One watch carries the three red rows. Each has its own `check FAILED` line,
  // and `failing-checks` is the set the stall reads, so a row that either one
  // leaves out is named by its absence.
  const names = ["approval-status", "do-not-merge", "merge-hold / do-not-merge"];
  const red = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [...JUDGED, preview, ...names.map((name) => check(name, "COMPLETED", "FAILURE"))],
  });
  const refused = runWatch(t, [...times(8, red), MERGED]);
  for (const name of names)
    assert.match(refused.stdout, new RegExp(`check FAILED: ${name} `), refused.stdout);
  assert.ok(refused.stdout.includes(`failing-checks=[${names.join(",")}]`), refused.stdout);
  assert.doesNotMatch(refused.stdout, /automerge stalled|gh pr merge/);
  const running = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [...JUDGED, preview, check("do-not-merge", "IN_PROGRESS", null)],
  });
  const result = runWatch(t, [...times(8, running), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled|gh pr merge/);
});

test("a red approval status is no failed check, and no stall either", (t) => {
  // CLEAN, so nothing but the status can explain the silence: the gate
  // refuses a red status whatever the label says.
  const cleared = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [...JUDGED, { context: "claude-approved", state: "FAILURE" }],
  });
  // The review that wrote the status red has not ended.
  const result = runWatch(t, [...times(8, cleared), MERGED], {
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ state: "pending" }) },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED|automerge stalled/);
  const approved = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [...JUDGED, { context: "claude-approved", state: "SUCCESS" }],
  });
  assert.match(runWatch(t, times(8, approved)).stdout, /automerge stalled/);
});

test("a SUCCESS commit status counts green for the stall detector; a PENDING one holds it", (t) => {
  // A deploy preview is ignored and a status alone leaves no judged rows.
  // Pair a non-preview status with a green check-run so only the pending
  // status can keep the stall detector silent.
  const status = (context, state) => ({ context, state });
  const ready = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [...JUDGED, status("buildkite/deploy", "SUCCESS")],
  });
  const stalled = runWatch(t, [ready, ready, ready]);
  assert.equal(stalled.status, 6, stalled.stdout);
  assert.match(stalled.stdout, /automerge stalled/);
  const pending = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [...JUDGED, status("buildkite/deploy", "PENDING")],
  });
  const held = runWatch(t, [...times(8, pending), MERGED]);
  assert.equal(held.status, 0, held.stdout);
  assert.doesNotMatch(held.stdout, /automerge stalled/);
  // …and the silence is the PENDING status's doing, not the floor's: the floor
  // is lifted here, so the abstention line must be absent too.
  assert.doesNotMatch(held.stdout, /no judged check-runs/);
});

test("a superseded fossil no longer mutes the automerge-stall detector", (t) => {
  const ready = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: FOSSIL });
  // The head names its two runs, the cancelled one and its green successor.
  const runs = [wfRun(31883974984), wfRun(31883976804, { conclusion: "success" })];
  const result = runWatch(t, [ready, ready, ready], { runs });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 automerge stalled — [^\n]*unmerged for 7 polls/);
});

test("the supersession prints its lineage once and does not repeat while the fossil persists", (t) => {
  const standing = payload({ checks: FOSSIL });
  const result = runWatch(t, [standing, standing, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 superseded cancelled check-run: commitlint — workflow=PR title run=31883974984 forgiven by success run=31883976804/,
  );
  assert.equal(
    (result.stdout.match(/superseded cancelled check-run/g) ?? []).length,
    1,
    result.stdout,
  );
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/);
  assert.doesNotMatch(result.stdout, /check FAILED/);
});

// Two lineages a single-character separator would FUSE. Both cancelled rows sit
// in run 100 and are forgiven by run 200; the first is check `a` under workflow
// `b:c`, the second check `a:b` under workflow `c`. Joined with `:` the two
// lineage keys are the same string (`a:b:c:100`), so the second decision
// overwrites the first in `supersededChecks` and one of the two forgiven fossils
// never prints its line — the classification stops being reconstructable from
// the log, which is the whole point of that line (docs/decisions/0007). Neither
// component is under this repo's control: `workflowName` is the workflow's
// display name and the check name is whatever the job is called, so no argument
// about "that character cannot appear" is available here. The JSON tuple is
// injective on the ENCODING rather than on the alphabet.
test("two lineages a `:` join would fuse each keep their own supersession line", (t) => {
  const fused = [
    jobRow("a", "CANCELLED", 100, { workflow: "b:c" }),
    jobRow("a", "SUCCESS", 200, { workflow: "b:c" }),
    jobRow("a:b", "CANCELLED", 100, { workflow: "c" }),
    jobRow("a:b", "SUCCESS", 200, { workflow: "c" }),
  ];
  // The collision is a fact about the naive join, asserted here rather than
  // assumed: without it a green below would also be produced by a fixture whose
  // two lineages never collided in the first place.
  assert.equal(["a", "b:c", "100"].join(":"), ["a:b", "c", "100"].join(":"));
  const result = runWatch(t, [payload({ checks: fused }), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /superseded cancelled check-run: a — workflow=b:c run=100 forgiven by success run=200/,
    result.stdout,
  );
  assert.match(
    result.stdout,
    /superseded cancelled check-run: a:b — workflow=c run=100 forgiven by success run=200/,
    result.stdout,
  );
  assert.equal(
    (result.stdout.match(/superseded cancelled check-run/g) ?? []).length,
    2,
    result.stdout,
  );
});

test("a cancelled row with no green sibling run stays check FAILED", (t) => {
  const unforgiven = {
    "no green sibling at all": [jobRow("commitlint", "CANCELLED", 31883974984)],
  };
  for (const [shape, checks] of Object.entries(unforgiven)) {
    const result = runWatch(t, [payload({ checks })]);
    assert.equal(result.status, 6, `${shape}\n${result.stdout}`);
    assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, shape);
    assert.doesNotMatch(result.stdout, /superseded cancelled/, shape);
  }
});

// Without a runs fixture, the watcher orders the two runs by the IDs
// in the rollup's detailsUrl fields. Failure supersession has its own prefix.
test("a FAILURE row is superseded by a LATER success run of its own workflow, on the rollup alone", (t) => {
  const result = runWatch(t, [
    payload({
      checks: [jobRow("commitlint", "FAILURE", 31883974984), FOSSIL[1]],
    }),
    MERGED,
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/);
  assert.match(
    result.stdout,
    /watch-pr: #12 superseded failed check-run: commitlint — workflow=PR title run=31883974984 forgiven by later success run=31883976804/,
    result.stdout,
  );
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/, result.stdout);
  assert.equal((result.stdout.match(/superseded failed check-run/g) ?? []).length, 1);
});

test("on the rollup alone a FAILURE row stays check FAILED when the same-workflow success is OLDER", (t) => {
  const unforgiven = {
    "the success run is OLDER than the failure": [
      jobRow("commitlint", "SUCCESS", 31883974984),
      jobRow("commitlint", "FAILURE", 31883976804),
    ],
  };
  for (const [shape, checks] of Object.entries(unforgiven)) {
    const result = runWatch(t, [payload({ checks })]);
    assert.equal(result.status, 6, `${shape}\n${result.stdout}`);
    assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, shape);
    assert.doesNotMatch(result.stdout, /superseded failed/, shape);
  }
});

// The whole `gh` budget a cancelled row costs, named endpoint by endpoint: ONE
// read of the head's workflow-run set, made before the baseline's own reads
// because the poll's own payload is what triggers it. Here that read errors, so
// the verdict degrades to the rollup — and the degraded verdict FORGIVES every
// fossil on this head, which settles it: the second poll reads nothing again.
test("a cancelled row costs one workflow-run read on its head, and the poll's own view", (t) => {
  const result = runWatch(t, [payload({ checks: FOSSIL }), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(
    result.ghCalls.map((call) =>
      call.includes("query WatchSnapshot") ? "own snapshot" : call.split(" ").slice(0, 2).join(" "),
    ),
    [
      "own snapshot",
      `api repos/acme/widgets/actions/runs?head_sha=${HEAD_SHA}&per_page=100&page=1`,
      "api repos/acme/widgets/pulls/12",
      "api repos/acme/widgets/pulls?state=open&head=acme%3Afeature%2Fwatched&per_page=100",
      // The base branch's required contexts, once per watch.
      "api repos/acme/widgets/rules/branches/main",
      "own snapshot",
    ],
    result.ghCalls.join("\n"),
  );
});

// The four-second `cancel-in-progress` window, as the rollup reports it: the
// killed run's fossil beside a successor row that has not concluded yet. The
// only difference from FOSSIL is that successor's STATUS.
const deferring = (status) => [
  jobRow("commitlint", "CANCELLED", 31883974984),
  runningRow("commitlint", status, 31883976804),
];
const DEFERRAL_LINE =
  /watch-pr: #12 awaiting successor run: commitlint — workflow=PR title run=31883974984 was CANCELLED and run=31883976804 has not concluded; deferring the verdict rather than reporting a failure/;

// AC-1 and AC-2. `status` is read as "not COMPLETED" rather than against a list
// of running spellings, so both observed ones take the same branch. One watch
// carries both, each in a workflow of its own with its own deferral line.
test("a cancelled row whose successor run is IN_PROGRESS or QUEUED defers the verdict instead of reporting check FAILED", (t) => {
  const standing = payload({
    checks: [
      ...deferring("IN_PROGRESS"),
      jobRow("labels", "CANCELLED", 31883974985, { workflow: "PR labels" }),
      runningRow("labels", "QUEUED", 31883976805, { workflow: "PR labels" }),
    ],
  });
  const result = runWatch(t, [standing, standing, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.match(result.stdout, DEFERRAL_LINE, result.stdout);
  assert.match(
    result.stdout,
    /awaiting successor run: labels — workflow=PR labels run=31883974985 was CANCELLED and run=31883976805 has not concluded/,
    result.stdout,
  );
  // Once per lineage, like the supersession: a fossil whose successor takes
  // twenty minutes must not reprint every poll.
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 2, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 terminal merged/);
});

// AC-3, and the anti-vacuity pin under AC-1: the deferral is a HOLD, not a
// blindfold. Nothing above distinguishes "held the verdict" from "stopped
// looking at cancelled rows", because both are silent — the difference is
// only visible when the successor CONCLUDES. Neutralise the deferral's release
// (make it permanent) and this test is the one that goes red.
test("a deferred verdict is released when the successor concludes: FAILURE reports check FAILED and exits", (t) => {
  const result = runWatch(t, [
    payload({ checks: deferring("IN_PROGRESS") }),
    payload({
      checks: [
        jobRow("commitlint", "CANCELLED", 31883974984),
        jobRow("commitlint", "FAILURE", 31883976804),
      ],
    }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, DEFERRAL_LINE, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 terminal event/, result.stdout);
  // The order is the evidence that poll 1 was held rather than merely quiet:
  // one deferral, then one failure, in that sequence.
  assert.equal((result.stdout.match(/check FAILED/g) ?? []).length, 1, result.stdout);
  assert.ok(
    result.stdout.indexOf("awaiting successor run") < result.stdout.indexOf("check FAILED"),
    result.stdout,
  );
});

// AC-4, AC-5, AC-6, and the reading of `pending` itself. Every shape here has a
// cancelled row and something that could be mistaken for a successor, and every
// one of them must still report. They kill four widenings the deferral invites:
// "any unfinished row anywhere", "any unfinished RUN regardless of workflow",
// "defer even where the lineage never resolved", and — the last two shapes —
// "a sibling that is merely NON-GREEN counts as one still running". That fourth
// one is the reading AC-2 names (`!== "COMPLETED"`, never `!green`) and the one
// the AC-3 fixture cannot see: there the successor's own row carries the
// fossil's check name, so `check FAILED` fires from that row whether or not the
// fossil was deferred. Measured: with only the first four shapes, rewriting
// `run.pending ||= !row.completed` as `!row.green` passed the whole suite.
test("deferral needs an unfinished sibling RUN of the SAME workflow — everything else stays check FAILED", (t) => {
  const undeferred = {
    "no successor run at all": [jobRow("commitlint", "CANCELLED", 31883974984)],
    "the sibling run CONCLUDED red — a second cancelled run": [
      jobRow("commitlint", "CANCELLED", 31883974984),
      jobRow("commitlint", "CANCELLED", 31883976804),
    ],
    "the sibling run CONCLUDED red — a FAILURE under a job name of its own": [
      jobRow("commitlint", "CANCELLED", 31883974984),
      jobRow("bundle", "FAILURE", 31883976804),
    ],
    "the only unfinished row sits inside the cancelled run itself": [
      jobRow("commitlint", "CANCELLED", 31883974984),
      runningRow("pr-title", "IN_PROGRESS", 31883974984),
    ],
    "the unfinished run belongs to another workflow": [
      jobRow("commitlint", "CANCELLED", 31883974984),
      runningRow("commitlint", "IN_PROGRESS", 31883976804, { workflow: "CI" }),
    ],
    "the fossil's detailsUrl carries no run id": [
      jobRow("commitlint", "CANCELLED", 31883974984, { url: "https://ci.example/opaque" }),
      runningRow("commitlint", "IN_PROGRESS", 31883976804),
    ],
  };
  for (const [shape, checks] of Object.entries(undeferred)) {
    const result = runWatch(t, [payload({ checks })]);
    assert.equal(result.status, 6, `${shape}\n${result.stdout}`);
    assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, shape);
    assert.doesNotMatch(result.stdout, /awaiting successor run/, shape);
  }
});

// The deferral silences ITS OWN row and nothing else. `deferred.size > 0` in
// place of `deferred.has(row)` — one held fossil suppressing every other row of
// the poll, across workflows — is the dangerous widening here: it does not make
// the watcher late, it makes it go QUIET on a failure that has already
// happened. Measured: without this test that mutation passed the whole suite.
test("a deferral silences its own row only: an unrelated failure in the same poll still reports", (t) => {
  const result = runWatch(t, [
    payload({
      checks: [
        jobRow("commitlint", "CANCELLED", 31883974984),
        runningRow("commitlint-again", "IN_PROGRESS", 31883976804),
        jobRow("build", "FAILURE", 40001, { workflow: "CI" }),
      ],
    }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /awaiting successor run: commitlint /, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: build /, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED: commitlint/, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 terminal event/, result.stdout);
});

// The deferral's report key, pinned exactly as the supersession's is above and
// against the same collision: two lineages a single-character join would FUSE
// (`a`/`b:c` and `a:b`/`c`, both from run 100). Keyed by name alone, the second
// overwrites the first and one held fossil never says it is held.
test("two deferred lineages a `:` join would fuse each keep their own line", (t) => {
  const fused = [
    jobRow("a", "CANCELLED", 100, { workflow: "b:c" }),
    runningRow("a", "IN_PROGRESS", 200, { workflow: "b:c" }),
    jobRow("a:b", "CANCELLED", 100, { workflow: "c" }),
    runningRow("a:b", "IN_PROGRESS", 200, { workflow: "c" }),
  ];
  assert.equal(["a", "b:c", "100"].join(":"), ["a:b", "c", "100"].join(":"));
  const result = runWatch(t, [payload({ checks: fused }), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /awaiting successor run: a — workflow=b:c run=100 was CANCELLED and run=200 has not concluded/,
    result.stdout,
  );
  assert.match(
    result.stdout,
    /awaiting successor run: a:b — workflow=c run=100 was CANCELLED and run=200 has not concluded/,
    result.stdout,
  );
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 2, result.stdout);
});

// The OTHER collision that key defends against, and the one the fused names
// above cannot see, because those two fossils have different check names: two
// fossils sharing a NAME, left by different runs of one workflow, both waiting
// on the same successor. Keyed by name alone the second overwrites the first
// and one held fossil never says it is held. Measured: with only the fused-name
// test above, keying `deferredChecks` by `decision.row.name` stayed green.
test("two deferred fossils sharing a check name each name their own run", (t) => {
  const checks = [
    jobRow("commitlint", "CANCELLED", 100),
    jobRow("commitlint", "CANCELLED", 200),
    runningRow("pr-title", "IN_PROGRESS", 300),
  ];
  const result = runWatch(t, [payload({ checks }), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /awaiting successor run: commitlint — workflow=PR title run=100 was CANCELLED and run=300 has not concluded/,
    result.stdout,
  );
  assert.match(
    result.stdout,
    /awaiting successor run: commitlint — workflow=PR title run=200 was CANCELLED and run=300 has not concluded/,
    result.stdout,
  );
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 2, result.stdout);
});

// AC-8: branch ORDER. A green sibling and an unfinished sibling at once —
// forgiveness wins, and the fossil does not also announce a deferral it is no
// longer in.
test("forgiveness outranks deferral when a green sibling and an unfinished one are both present", (t) => {
  const result = runWatch(t, [
    payload({
      checks: [
        jobRow("commitlint", "CANCELLED", 31883974984),
        jobRow("commitlint", "SUCCESS", 31883976804),
        runningRow("commitlint", "IN_PROGRESS", 31883979999),
      ],
    }),
    MERGED,
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /superseded cancelled check-run: commitlint — workflow=PR title run=31883974984 forgiven by success run=31883976804/,
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /awaiting successor run/, result.stdout);
});

// AC-7: the boundary with the code that reads `failingChecks`, held by a test
// rather than by a sentence in a Non-goals list.
//
// The FIXTURE is the test. `deferring()` gives the successor the fossil's own
// check name, so the failing set carries that name whether or not the fossil is
// in it, and a set assertion over it says nothing: measured, moving the
// deferral's `continue` one line up — so a deferred fossil leaves
// `failingChecks` as well — kept every assertion here GREEN on that fixture.
// A stall assertion cannot close it either, whatever the fixture: an unfinished
// run always contributes SOME non-green row, so `automergeReady` is false
// either way and `automerge stalled` is silent by construction. So the
// successor's row is a DIFFERENT job here, which makes `commitlint` present in
// the failing set for exactly one reason — the fossil is in it.
test("a deferred fossil stays in the failing-check set, and adds no stall path", (t) => {
  const ready = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [
      jobRow("commitlint", "CANCELLED", 31883974984),
      runningRow("pr-title", "IN_PROGRESS", 31883976804),
    ],
  });
  const result = runWatch(t, [...times(8, ready), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  // The bits every mergeability reader sees, named rather than counted.
  assert.match(
    result.stdout,
    /watch-pr: #12 baseline [^\n]*failing-checks=\[commitlint,pr-title\]/,
    result.stdout,
  );
  // …and the fossil is DEFERRED rather than merely unforgiven, without which
  // the line above is equally true of the behaviour this unit replaced.
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.match(result.stdout, /awaiting successor run: commitlint/, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/, result.stdout);
  // …and the silence is the fossil's doing rather than the judged-rows floor's.
  assert.doesNotMatch(result.stdout, /no judged check-runs/, result.stdout);
});

// The consumer that makes those bits matter, and the one place the difference
// surfaces as an EVENT rather than as a set: `reviewCheckGreen` asks the
// failing set about ONE name, so a deferred `review` fossil dropped from that
// set would report a review that never concluded as complete and fire
// `approval withheld` against a judge who has not spoken.
test("a deferred `review` fossil keeps the review check non-green: no approval-withheld event", (t) => {
  const checks = [
    jobRow("review", "CANCELLED", 31883974984),
    runningRow("review-again", "IN_PROGRESS", 31883976804),
  ];
  const result = runWatch(t, [payload({ checks }), payload({ checks }), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /approval withheld/, result.stdout);
  assert.match(result.stdout, /awaiting successor run: review /, result.stdout);
});

// The other half of that budget, and the one asymmetry in it: an UNFORGIVEN
// lineage re-reads, because the verdict it is waiting on lives in that set and
// nowhere else. A deferral therefore costs one read per poll — bounded, since
// MAX_DEFER_POLLS ends the wait — while a settled head costs nothing further.
test("a deferred fossil re-reads the run set each poll; a poll with no fossil reads none", (t) => {
  const held = payload({ checks: deferring("QUEUED") });
  const result = runWatch(t, [held, held, held, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(runSetReads(result), 3, result.ghCalls.join("\n"));
  assert.equal(
    result.ghCalls.filter((call) => call.includes("query WatchSnapshot")).length,
    4,
    result.ghCalls.join("\n"),
  );
});

// Readers count rows by log prefix. Count the emitted lines for all three
// cancellation outcomes and for a superseded failure in the same poll.
test("one poll carrying all four classifications prints exactly one line of each", (t) => {
  const result = runWatch(t, [
    payload({
      checks: [
        // forgiven: a green sibling run of the same workflow
        jobRow("commitlint", "CANCELLED", 100),
        jobRow("commitlint", "SUCCESS", 200),
        // deferred: a sibling run of the same workflow still going
        jobRow("build", "CANCELLED", 300, { workflow: "CI" }),
        runningRow("build-again", "IN_PROGRESS", 400, { workflow: "CI" }),
        // failed: no sibling run at all
        jobRow("docs", "CANCELLED", 500, { workflow: "Docs" }),
        // forgiven, the failed kind: a LATER success of the same workflow
        jobRow("lint", "FAILURE", 600, { workflow: "Lint" }),
        jobRow("lint", "SUCCESS", 700, { workflow: "Lint" }),
      ],
    }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  const count = (pattern) => (result.stdout.match(pattern) ?? []).length;
  assert.equal(count(/superseded cancelled check-run:/g), 1, result.stdout);
  assert.equal(count(/superseded failed check-run:/g), 1, result.stdout);
  assert.equal(count(/awaiting successor run:/g), 1, result.stdout);
  assert.equal(count(/check FAILED:/g), 1, result.stdout);
  // …and each line is about the row it should be about, so four lines from one
  // classification cannot satisfy the counts above.
  assert.match(result.stdout, /superseded cancelled check-run: commitlint /, result.stdout);
  assert.match(result.stdout, /superseded failed check-run: lint /, result.stdout);
  assert.match(result.stdout, /awaiting successor run: build /, result.stdout);
  assert.match(result.stdout, /check FAILED: docs /, result.stdout);
});

// ---------------------------------------------------------------------------
// The cancelled lineage is resolved through the head's WORKFLOW-RUN
// SET, the same numeric key the merge gate uses, so a successor GitHub has
// created but not started is visible. The rollup shows jobs, and a run whose
// jobs have not started leaves NO row at all — which is the window the rollup
// alone left open and the shape the incident on #2701 was reported from.
// ---------------------------------------------------------------------------

const FOSSIL_RUN = 32542156891;
const SUCCESSOR_RUN = 32542159707;
const PR_TITLE_WORKFLOW = 501;
const OTHER_WORKFLOW = 987;
// The rollup as the incident had it: ONE cancelled row and nothing beside it.
// `cancel-in-progress` killed this run BY creating its successor, so a successor
// always exists here — it is simply invisible to the rollup until a job starts.
const LONE_FOSSIL = [jobRow("commitlint", "CANCELLED", FOSSIL_RUN)];
const fossilRun = () => wfRun(FOSSIL_RUN, { workflow: PR_TITLE_WORKFLOW });
const successorRun = (status, conclusion) =>
  wfRun(SUCCESSOR_RUN, { workflow: PR_TITLE_WORKFLOW, status, conclusion });
const QUEUED_SUCCESSOR = [fossilRun(), successorRun("queued", null)];
const GREEN_SUCCESSOR = [fossilRun(), successorRun("completed", "success")];

// AC-1. The reported failure, and the whole unit in one fixture: on the rollup
// alone this fossil has no sibling of any kind, and the watcher printed
// `check FAILED` + `terminal event` for a head whose successor was already
// queued (measured against origin/main before this change).
test("a successor run that left no rollup row is seen, and the fossil's verdict is deferred", (t) => {
  const standing = payload({ checks: LONE_FOSSIL });
  const result = runWatch(t, [standing, standing, MERGED], { runs: QUEUED_SUCCESSOR });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.match(
    result.stdout,
    new RegExp(
      `awaiting successor run: commitlint — workflow=${PR_TITLE_WORKFLOW} run=${FOSSIL_RUN} ` +
        `was CANCELLED and run=${SUCCESSOR_RUN} has not concluded`,
    ),
    result.stdout,
  );
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 1, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"], result.stdout);
});

// AC-2. The same invisibility, resolved the other way: the successor has already
// finished green and STILL left no rollup row (its jobs were skipped by a path
// filter), so the rollup-only key saw no forgiver either.
test("a green successor that left no rollup row forgives the fossil", (t) => {
  const result = runWatch(t, [payload({ checks: LONE_FOSSIL }), MERGED], { runs: GREEN_SUCCESSOR });
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    new RegExp(
      `superseded cancelled check-run: commitlint — workflow=${PR_TITLE_WORKFLOW} ` +
        `run=${FOSSIL_RUN} forgiven by success run=${SUCCESSOR_RUN}`,
    ),
    result.stdout,
  );
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
});

// AC-3, AC-4, AC-5, AC-6 — the anti-vacuity pins under AC-1 and AC-2 together.
// Every shape here has a fossil the run set CAN resolve or deliberately cannot,
// and none of them may be forgiven or deferred: a wider read would trade a false
// wake for a silent hang, which is the worse of the two harms.
test("the run set forgives and defers only a real sibling — everything else stays check FAILED", (t) => {
  const unforgiven = {
    // AC-3: a genuine cancellation (a human pressed cancel, a timeout fired):
    // the head carries this run and no other. Neutralise the deferral and THIS
    // is the test that goes red, so AC-1 is a hold rather than a blindfold.
    "the head carries the fossil's run and nothing else": {
      checks: LONE_FOSSIL,
      runs: [fossilRun()],
    },
    // AC-5: NAME dedup, banned by ADR-0007 and now banned twice over — the
    // rollup carries a SUCCESS row under the fossil's own check name, and the
    // run set says that row's run belongs to a different workflow.
    "a same-named SUCCESS row comes from another workflow's run": {
      checks: [
        jobRow("commitlint", "CANCELLED", FOSSIL_RUN),
        jobRow("commitlint", "SUCCESS", SUCCESSOR_RUN, { workflow: "CI" }),
      ],
      runs: [
        fossilRun(),
        wfRun(SUCCESSOR_RUN, { workflow: OTHER_WORKFLOW, conclusion: "success" }),
      ],
    },
    // AC-6: unresolvable lineage, both ways it can happen. The second is the
    // one that pins the DIRECTION of the lookup: the run id is the handle and
    // the SET supplies the workflow, so a fossil the set does not carry has no
    // lineage and must not fall back to the display name. Its rollup therefore
    // carries a same-workflowName sibling row that HAS not concluded — under
    // any fallback to the rollup's own lineage that sibling defers the verdict
    // and the assertions below go red. Measured: without that row the fixture
    // survived a silent full fallback to `rollupLineage`, because a rollup with
    // no sibling at all condemns the fossil either way.
    "the fossil's detailsUrl carries no run id": {
      checks: [jobRow("commitlint", "CANCELLED", FOSSIL_RUN, { url: "https://ci.example/opaque" })],
      runs: QUEUED_SUCCESSOR,
    },
    "the fossil's own run is absent from the head's run set": {
      checks: [
        jobRow("commitlint", "CANCELLED", FOSSIL_RUN),
        runningRow("commitlint", "QUEUED", SUCCESSOR_RUN),
      ],
      runs: [successorRun("queued", null)],
    },
  };
  for (const [shape, { checks, runs }] of Object.entries(unforgiven)) {
    const result = runWatch(t, [payload({ checks })], { runs });
    assert.equal(result.status, 6, `${shape}\n${result.stdout}`);
    assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, shape);
    assert.doesNotMatch(result.stdout, /superseded cancelled/, shape);
    assert.doesNotMatch(result.stdout, /awaiting successor run/, shape);
    assert.match(result.stdout, /watch-pr: #12 terminal event/, shape);
  }
});

// The release, on the run-set path: nothing above separates "held the verdict"
// from "stopped looking", because both are silent. The successor's own
// CONCLUSION is the difference, and it arrives in the run set rather than in the
// rollup — this successor never leaves a row at all.
test("a verdict deferred on the run set is released when that run concludes red", (t) => {
  const standing = payload({ checks: LONE_FOSSIL });
  const result = runWatch(t, [standing, standing], {
    runReads: [QUEUED_SUCCESSOR, [fossilRun(), successorRun("completed", "failure")]],
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /awaiting successor run: commitlint/, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, result.stdout);
  assert.ok(
    result.stdout.indexOf("awaiting successor run") < result.stdout.indexOf("check FAILED"),
    result.stdout,
  );
  assert.match(result.stdout, /watch-pr: #12 terminal event/, result.stdout);
});

// The watch asks GitHub every question on every poll, and from the second
// asking on it sends the validator of the last answer (ADR-0087). Read off the
// wire: an unchanged run set keeps its validator and keeps the verdict
// deferred, a changed one is a fresh answer and releases it — and the review
// admission of the watched pull request and of its stack sibling, read once at
// the stall, reads under the same one memory.
test("each REST question is asked again with the last answer's validator, and a changed answer is read", (t) => {
  const validator = (call) => /-H If-None-Match: (\S+)/.exec(call)?.[1] ?? null;
  const everyRepeatConditional = (result) => {
    const asked = new Set();
    for (const call of result.ghCalls) {
      const path = call.split(" ")[1];
      if (path === "graphql") assert.equal(validator(call), null, call);
      else assert.equal(validator(call) !== null, asked.has(path), call);
      asked.add(path);
    }
  };
  const standing = payload({ checks: LONE_FOSSIL });
  const result = runWatch(t, [standing, standing, standing], {
    runReads: [
      QUEUED_SUCCESSOR,
      QUEUED_SUCCESSOR,
      [fossilRun(), successorRun("completed", "failure")],
    ],
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, result.stdout);
  const runs = result.ghCalls.filter((call) => call.includes("actions/runs")).map(validator);
  assert.equal(runs.length, 3, result.ghCalls.join("\n"));
  assert.equal(runs[0], null);
  assert.notEqual(runs[1], null);
  // The second answer was "not modified": the third question carries the same validator.
  assert.equal(runs[2], runs[1]);
  everyRepeatConditional(result);
  // Nothing on this head vouches for an approval, so no receipt is read.
  assert.equal(result.nativeReads.length, 0);

  const stacked = runWatch(
    t,
    [payload({ mss: "CLEAN", labels: ["claude-approved"], checks: [check("check")] })],
    {
      args: ["--ack-standing", "--budget-polls", "9"],
      stack: { number: 7, position: 1, size: 2 },
      layers: [layerRow(12, 1), layerRow(13, 2)],
    },
  );
  assert.equal(stacked.status, 5, stacked.stdout);
  assert.match(stacked.stdout, /automerge stalled/);
  assert.deepEqual(
    stacked.ghCalls
      // The layer list, not the once-per-watch head-filtered membership read.
      .filter((call) => call.includes("pulls?state=open&per_page=100"))
      .map(validator)
      .map(Boolean),
    [false, ...times(8, true)],
    stacked.ghCalls.join("\n"),
  );
  everyRepeatConditional(stacked);
  assert.deepEqual([...new Set(stacked.nativeReads.map((row) => row.pr))].sort(), [12, 13]);
  assert.deepEqual([...new Set(stacked.nativeReads.map((row) => row.conditional))], [1]);
});

// The review receipt is read where a line would vouch for the approval, and
// only there (ADR-0087): the stall, the acknowledged readiness and the
// self-hold. Counted by the one read each admission makes of the review
// workflow by its file name.
const RECEIPT_GREEN = payload({
  mss: "CLEAN",
  labels: ["claude-approved"],
  checks: [check("review"), check("check")],
});
const admissionsOf = (result, pr = 12) =>
  result.nativeReads.filter(
    (row) => row.pr === pr && row.path.endsWith("/actions/workflows/claude-review.yml"),
  ).length;
const refusedReceipt = (state = "failed") => ({
  REVIEW_TEST_OPTIONS: JSON.stringify({ state }),
});

test("an approved green pull request reads no receipt before the stall, and one at it", (t) => {
  const early = runWatch(t, [RECEIPT_GREEN], { args: ["--budget-polls", "6"] });
  assert.equal(early.status, 5, early.stdout);
  assert.equal(early.nativeReads.length, 0, JSON.stringify(early.nativeReads));
  assert.doesNotMatch(early.stdout, /automerge stalled|gh pr merge/);
  const stalled = runWatch(t, [RECEIPT_GREEN]);
  assert.equal(stalled.status, 6, stalled.stdout);
  assert.match(stalled.stdout, /automerge stalled — [^\n]*unmerged for 7 polls/);
  assert.equal(admissionsOf(stalled), 1, JSON.stringify(stalled.nativeReads));
});

test("a refused receipt stops the merge line, is said once, and is read again only when its key changes", (t) => {
  // Acknowledged so the refusal does not end the watch: the polls after it
  // read the refusal as the approval and ask nothing.
  const kept = runWatch(t, [RECEIPT_GREEN], {
    args: ["--ack-standing", "--budget-polls", "16"],
    env: refusedReceipt(),
  });
  assert.equal(kept.status, 5, kept.stdout);
  assert.equal((kept.stdout.match(/watch-pr: #12 review blocked:/g) ?? []).length, 1, kept.stdout);
  assert.equal(admissionsOf(kept), 1, JSON.stringify(kept.nativeReads));
  assert.doesNotMatch(
    kept.stdout,
    /automerge stalled|gh pr merge|ready to merge|merge blocked by acknowledged/,
  );
  // The approval status written again (the review cleared it and passed on a
  // new run) is a new key: the stall's patience starts over, the receipt is
  // read again, and the refusal now ends the watch.
  const status = (run) => ({
    context: "claude-approved",
    state: "SUCCESS",
    targetUrl: `https://github.com/acme/widgets/actions/runs/${run}`,
  });
  const at = (run) =>
    payload({
      mss: "CLEAN",
      labels: ["claude-approved"],
      checks: [check("review"), check("check"), status(run)],
    });
  const rewritten = runWatch(t, [...times(9, at(1)), at(2)], {
    args: ["--ack-standing"],
    env: refusedReceipt(),
  });
  assert.equal(rewritten.status, 6, rewritten.stdout);
  assert.equal(
    (rewritten.stdout.match(/watch-pr: #12 review blocked:/g) ?? []).length,
    2,
    rewritten.stdout,
  );
  assert.equal(admissionsOf(rewritten), 2, JSON.stringify(rewritten.nativeReads));
  assert.equal(prViews(rewritten), 16, rewritten.ghCalls.join("\n"));
  assert.doesNotMatch(rewritten.stdout, /automerge stalled|gh pr merge/);
});

test("an acknowledged watch that sees the pull request turn ready reports the stall's refusal as an event", (t) => {
  // The refusal could not have stood at the watch's start: the pull request
  // was not ready then, so nothing about it was acknowledged.
  const waiting = payload({
    mss: "BLOCKED",
    labels: ["claude-approved"],
    checks: [check("review"), check("check", "IN_PROGRESS", null)],
  });
  const result = runWatch(t, [waiting, RECEIPT_GREEN], {
    args: ["--ack-standing", "--budget-polls", "20"],
    env: refusedReceipt(),
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /the merge automation's turn, not an event/);
  assert.equal((result.stdout.match(/watch-pr: #12 review blocked:/g) ?? []).length, 1);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
  assert.doesNotMatch(result.stdout, /automerge stalled|gh pr merge/);
});

// AC-7. The degradation is the behaviour that shipped before this read existed,
// so it is pinned by the KEY it prints: `workflow=PR title` is the rollup's
// display name, which the run-set path can never produce. Every shape that can
// answer something which is not a run list takes it — `gh` prints an error body
// to STDOUT, so a parse alone would accept one.
test("an unreadable run set warns and degrades to the rollup's own weaker lineage", (t) => {
  const unreadable = {
    "the query errors": "fail",
    "the answer is not JSON": "gh: HTTP 404 Not Found\n",
    "the answer is JSON but not a list": '{"message":"Not Found"}\n',
    "a run carries a non-numeric id": [
      { id: `${FOSSIL_RUN}`, workflow_id: PR_TITLE_WORKFLOW, status: "completed" },
    ],
  };
  for (const [shape, runs] of Object.entries(unreadable)) {
    const result = runWatch(t, [payload({ checks: FOSSIL }), MERGED], { runs });
    assert.equal(result.status, 0, `${shape}\n${result.stdout}`);
    assert.match(result.stdout, /watch-pr: warn: workflow-run lookup failed for a{40}/, shape);
    assert.match(
      result.stdout,
      /superseded cancelled check-run: commitlint — workflow=PR title run=31883974984 forgiven by success run=31883976804/,
      shape,
    );
    assert.doesNotMatch(result.stdout, /check FAILED/, shape);
  }
});

// …and the warn is once per HEAD rather than once per read: a watch that polls
// for a day against a token without `actions: read` would otherwise print the
// same line 2880 times. Two failing reads here, because the degraded verdict
// DEFERS and an unforgiven lineage re-reads.
test("the degradation warns once per head however many reads fail on it", (t) => {
  const held = payload({ checks: deferring("QUEUED") });
  const result = runWatch(t, [held, held, MERGED], { runs: "fail" });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(runSetReads(result), 2, result.ghCalls.join("\n"));
  assert.equal((result.stdout.match(/workflow-run lookup failed/g) ?? []).length, 1, result.stdout);
  assert.match(result.stdout, DEFERRAL_LINE, result.stdout);
});

// ---------------------------------------------------------------------------
// The FAILED fossil on the run-set path. The retitle shape as a consumer pull request
// had it — `pr-title.yml` ran again on `edited` and passed, and the earlier
// failed run stayed on the head — is forgiven by the gate's own key: the same
// `workflow_id`, a LARGER run id, conclusion `success`. Everything narrower
// than that (an earlier success, another workflow, a later failure, a set that
// does not carry the fossil's run) stays `check FAILED`, and a later run still
// going is the same deferral a cancelled fossil gets.
// ---------------------------------------------------------------------------

const FAILED_RUN = 40313562211;
const RETITLE_RUN = 40313742814;
const LONE_FAILED = [jobRow("commitlint", "FAILURE", FAILED_RUN)];
const failedRun = () => wfRun(FAILED_RUN, { workflow: PR_TITLE_WORKFLOW, conclusion: "failure" });
const retitleRun = (status, conclusion) =>
  wfRun(RETITLE_RUN, { workflow: PR_TITLE_WORKFLOW, status, conclusion });
const FORGIVEN_FAILED_LINE = new RegExp(
  `superseded failed check-run: commitlint — workflow=${PR_TITLE_WORKFLOW} ` +
    `run=${FAILED_RUN} forgiven by later success run=${RETITLE_RUN}`,
);
const FAILED_DEFERRAL_LINE = new RegExp(
  `awaiting successor run: commitlint — workflow=${PR_TITLE_WORKFLOW} run=${FAILED_RUN} ` +
    `was FAILED and run=${RETITLE_RUN} has not concluded`,
);

// The rollup has both rows. The run set puts the title fix after the
// failure, so the watcher can proceed to the mergeability verdict.
test("a FAILURE row is superseded by a LATER success run of the same workflow in the run set", (t) => {
  const checks = [...LONE_FAILED, jobRow("commitlint", "SUCCESS", RETITLE_RUN)];
  const result = runWatch(t, [payload({ checks }), MERGED], {
    runs: [failedRun(), retitleRun("completed", "success")],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.match(result.stdout, FORGIVEN_FAILED_LINE, result.stdout);
  assert.equal((result.stdout.match(/superseded failed check-run/g) ?? []).length, 1);
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"], result.stdout);
});

// AC13. A run set that does not carry the fossil's run (another head's set, in
// practice). The ordered rule's own negatives are supersede-cancelled.test.mjs's.
test("a run set that does not carry the FAILURE row's run forgives nothing — check FAILED", (t) => {
  const unforgiven = {
    "the run set does not carry the fossil's run": {
      checks: LONE_FAILED,
      runs: [retitleRun("completed", "success")],
    },
  };
  for (const [shape, { checks, runs }] of Object.entries(unforgiven)) {
    const result = runWatch(t, [payload({ checks })], { runs });
    assert.equal(result.status, 6, `${shape}\n${result.stdout}`);
    assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, shape);
    assert.doesNotMatch(result.stdout, /superseded failed/, shape);
    assert.doesNotMatch(result.stdout, /awaiting successor run/, shape);
    assert.match(result.stdout, /watch-pr: #12 terminal event/, shape);
  }
});

// AC14. The minute after a retitle: the edited run exists and has not concluded.
// A verdict the watcher can DEFER exactly as it defers a cancelled fossil —
// reported once, out of `check FAILED`, resolved by the successor's own
// conclusion either way. One watch carries both statuses, each in a workflow of
// its own.
test("a FAILURE row whose LATER same-workflow run is in_progress or queued defers the verdict", (t) => {
  const LABELS = { workflow: 502 };
  const standing = payload({
    checks: [...LONE_FAILED, jobRow("labels", "FAILURE", 40313562212, { workflow: "PR labels" })],
  });
  const result = runWatch(t, [standing, standing, MERGED], {
    runs: [
      failedRun(),
      retitleRun("in_progress", null),
      wfRun(40313562212, { ...LABELS, conclusion: "failure" }),
      wfRun(40313742815, { ...LABELS, status: "queued", conclusion: null }),
    ],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.match(result.stdout, FAILED_DEFERRAL_LINE, result.stdout);
  assert.match(
    result.stdout,
    /awaiting successor run: labels — workflow=502 run=40313562212 was FAILED and run=40313742815 has not concluded/,
    result.stdout,
  );
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 2, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"], result.stdout);
});

test("a deferred FAILURE verdict is released by the later run: success forgives, failure reports", (t) => {
  const standing = payload({ checks: LONE_FAILED });
  const forgiven = runWatch(t, [standing, standing, MERGED], {
    runReads: [
      [failedRun(), retitleRun("queued", null)],
      [failedRun(), retitleRun("completed", "success")],
    ],
  });
  assert.equal(forgiven.status, 0, forgiven.stdout);
  assert.match(forgiven.stdout, FAILED_DEFERRAL_LINE, forgiven.stdout);
  assert.match(forgiven.stdout, FORGIVEN_FAILED_LINE, forgiven.stdout);
  assert.doesNotMatch(forgiven.stdout, /check FAILED/, forgiven.stdout);
  assert.ok(
    forgiven.stdout.indexOf("awaiting successor run") <
      forgiven.stdout.indexOf("superseded failed"),
    forgiven.stdout,
  );
  const reported = runWatch(t, [standing, standing], {
    runReads: [
      [failedRun(), retitleRun("queued", null)],
      [failedRun(), retitleRun("completed", "failure")],
    ],
  });
  assert.equal(reported.status, 6, reported.stdout);
  assert.match(reported.stdout, FAILED_DEFERRAL_LINE, reported.stdout);
  assert.match(reported.stdout, /watch-pr: #12 check FAILED: commitlint/, reported.stdout);
  assert.equal((reported.stdout.match(/check FAILED/g) ?? []).length, 1, reported.stdout);
  assert.ok(
    reported.stdout.indexOf("awaiting successor run") < reported.stdout.indexOf("check FAILED"),
    reported.stdout,
  );
});

// AC16. The metering with a failed fossil: a head whose only fossil is a failed
// row reads the run set once per poll while it stands unforgiven, and never
// again once it is forgiven — the cancelled fossil's ceiling and floor, with a
// larger population under them.
test("a FAILURE-only head reads the run set once per poll until forgiven, then never again", (t) => {
  const standing = payload({ checks: LONE_FAILED });
  const settled = runWatch(t, [standing, standing, standing, standing, standing, MERGED], {
    runs: [failedRun(), retitleRun("completed", "success")],
  });
  assert.equal(settled.status, 0, settled.stdout);
  assert.equal(runSetReads(settled), 1, settled.ghCalls.join("\n"));
  const acked = runWatch(t, [standing, standing, standing, standing, MERGED], {
    args: ["--ack-standing"],
    runs: [failedRun()],
  });
  assert.equal(acked.status, 0, acked.stdout);
  assert.match(acked.stdout, /watch-pr: #12 check FAILED: commitlint/, acked.stdout);
  assert.equal(runSetReads(acked), 4, acked.ghCalls.join("\n"));
});

// AC18. The symmetry fixture: a consumer's pull request head as the rollup and the run
// set reported it — four `PR title` runs, cancelled, cancelled, failure,
// success, in run-id order. `automerge-gate.test.mjs` runs the same
// four through the gate; both forgive three fossils and answer green.
const RETITLE_RUNS = [
  [40313529195, "CANCELLED"],
  [40313540541, "CANCELLED"],
  [40313562211, "FAILURE"],
  [40313742814, "SUCCESS"],
];
const retitleRollup = (rows) =>
  rows.map(([run, conclusion]) => jobRow("commitlint", conclusion, run));
const retitleRunSet = (rows) =>
  rows.map(([run, conclusion]) =>
    wfRun(run, { workflow: PR_TITLE_WORKFLOW, conclusion: conclusion.toLowerCase() }),
  );
test("the four-run retitle head: two cancelled fossils and one failed one, all forgiven, failing-checks empty", (t) => {
  const result = runWatch(t, [payload({ checks: retitleRollup(RETITLE_RUNS) }), MERGED], {
    runs: retitleRunSet(RETITLE_RUNS),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.equal((result.stdout.match(/superseded cancelled check-run/g) ?? []).length, 2);
  assert.match(
    result.stdout,
    new RegExp(
      `superseded failed check-run: commitlint — workflow=${PR_TITLE_WORKFLOW} ` +
        "run=40313562211 forgiven by later success run=40313742814",
    ),
    result.stdout,
  );
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/, result.stdout);
});

test("the four-run retitle head with the success run numbered BEFORE the failure stays check FAILED", (t) => {
  const reordered = [
    [40313529195, "SUCCESS"],
    [40313540541, "CANCELLED"],
    [40313562211, "CANCELLED"],
    [40313742814, "FAILURE"],
  ];
  const result = runWatch(t, [payload({ checks: retitleRollup(reordered) })], {
    runs: retitleRunSet(reordered),
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, result.stdout);
  assert.equal((result.stdout.match(/superseded cancelled check-run/g) ?? []).length, 2);
  assert.doesNotMatch(result.stdout, /superseded failed/, result.stdout);
});

// AC-8. The metering's floor: a head with no cancelled or failed row is the
// steady state of nearly every watch, and it must cost exactly what it cost
// before.
test("a rollup carrying no cancelled or failed row reads no run set at all", (t) => {
  const result = runWatch(t, [payload({ checks: [check("build"), check("lint")] }), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(runSetReads(result), 0, result.ghCalls.join("\n"));
});

// AC-9. The metering's ceiling on a settled head. A fossil stays in the rollup
// forever, so "read whenever a cancelled row is present" would be one call per
// poll for a day; forgiveness never reverses, so once every fossil on this head
// is forgiven the answer cannot change and is not asked for again.
test("a head whose fossils are all forgiven reads the run set once, however long the watch", (t) => {
  const standing = payload({ checks: LONE_FOSSIL });
  const result = runWatch(t, [standing, standing, standing, standing, standing, MERGED], {
    runs: GREEN_SUCCESSOR,
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(runSetReads(result), 1, result.ghCalls.join("\n"));
  assert.equal(
    (result.stdout.match(/superseded cancelled check-run/g) ?? []).length,
    1,
    result.stdout,
  );
});

// …and the memo is keyed by the HEAD, not by the watch: a push points the same
// process against a different SHA, whose runs are a different set entirely.
test("a new head SHA reads the run set again — a forgiven head forgives only itself", (t) => {
  const first = payload({ checks: LONE_FOSSIL });
  const second = payload({ checks: LONE_FOSSIL, head: "b".repeat(40) });
  const result = runWatch(t, [first, first, second, second, MERGED], { runs: GREEN_SUCCESSOR });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(runSetReads(result), 2, result.ghCalls.join("\n"));
});

// A new run can be cancelled on the same head after the watcher caches
// the run set. Reusing it would misreport the new run as unresolvable.
test("a new cancelled lineage on a settled head is read again, not answered from the memo", (t) => {
  const LATE_FOSSIL = 32542190000;
  const LATE_SUCCESSOR = 32542190001;
  const LATE_WORKFLOW = 733;
  const grown = payload({
    checks: [...LONE_FOSSIL, jobRow("db-int", "CANCELLED", LATE_FOSSIL, { workflow: "CI" })],
  });
  const result = runWatch(t, [payload({ checks: LONE_FOSSIL }), grown, grown, MERGED], {
    runReads: [
      GREEN_SUCCESSOR,
      [
        ...GREEN_SUCCESSOR,
        wfRun(LATE_FOSSIL, { workflow: LATE_WORKFLOW }),
        wfRun(LATE_SUCCESSOR, { workflow: LATE_WORKFLOW, conclusion: "success" }),
      ],
    ],
  });
  assert.equal(result.status, 0, result.stdout);
  // Answered from the memo, `db-int`'s run is absent from the set it holds and
  // the fossil reports as `check FAILED: db-int` + exit 6 (measured).
  assert.doesNotMatch(result.stdout, /check FAILED/, result.stdout);
  assert.match(result.stdout, /superseded cancelled check-run: db-int /, result.stdout);
  // Two reads, not one: the first fossil settled the head and the second
  // re-opened it. The third poll adds none — that handle has been asked about
  // now, and the head is settled again, so the invalidation cannot loop.
  assert.equal(runSetReads(result), 2, result.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"], result.stdout);
});

// The metering's true ceiling, measured rather than assumed: a GENUINELY
// cancelled fossil the loop started a watch over again with --ack-standing
// keeps the head unforgiven for as long as the watch runs, so the run set is
// read once per poll. That is the price of still noticing a re-run that
// forgives it, and at
// the default interval it is ~120 REST calls an hour — bounded, and named here
// so the budget is a measurement rather than a hope.
test("an acked standing fossil reads the run set once per poll, and never more", (t) => {
  const standing = payload({ checks: LONE_FOSSIL });
  const result = runWatch(t, [standing, standing, standing, standing, MERGED], {
    args: ["--ack-standing"],
    runs: [fossilRun()],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 check FAILED: commitlint/, result.stdout);
  assert.equal(runSetReads(result), 4, result.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"], result.stdout);
});

// AC-10. A deferral is a hold, and an unbounded hold is a hang: the successor
// may itself be cancelled, or starve on a saturated runner pool. Silence is
// never success, so the wait is reported as one event and the watch ends. The
// same bound caps what the deferral can spend — one run-set read per held poll.
test("a deferral that outlasts MAX_DEFER_POLLS is itself the event", (t) => {
  // A cancelled run and a failed one wait side by side, and each line names
  // how its own run ended.
  const checks = [...LONE_FOSSIL, jobRow("labels", "FAILURE", 100)];
  const runs = [
    ...QUEUED_SUCCESSOR,
    wfRun(100, { workflow: OTHER_WORKFLOW, conclusion: "failure" }),
    wfRun(200, { workflow: OTHER_WORKFLOW, status: "queued", conclusion: null }),
  ];
  const result = runWatch(t, [payload({ checks })], { runs });
  assert.equal(result.status, 6, result.stdout);
  assert.deepEqual(
    result.stdout.match(/(?<=deferred verdict outlasted ).*(?= has still not concluded)/g),
    [
      `20 polls: commitlint — workflow=${PR_TITLE_WORKFLOW} run=${FOSSIL_RUN} was CANCELLED and run=${SUCCESSOR_RUN}`,
      `20 polls: labels — workflow=${OTHER_WORKFLOW} run=100 was FAILED and run=200`,
    ],
    result.stdout,
  );
  // …on the twentieth poll and not one earlier: nineteen held polls emitted no
  // event, which is what the single terminal line and the read count together
  // say. `awaiting successor run` still printed exactly once for each run.
  assert.equal(runSetReads(result), 20, result.ghCalls.join("\n"));
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 2, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"], result.stdout);
});

// …and the streak is about ONE unbroken wait: a deferral that lifts drops it, so
// a fossil held, released by a re-run, and held again starts over rather than
// accumulating toward the bound across unrelated waits.
test("a deferral that lifts resets its streak rather than banking it", (t) => {
  // `build` keeps the head pending, so the poll without a successor holds the
  // fossil's failure instead of ending the watch.
  const waiting = payload({ checks: [...LONE_FOSSIL, check("build", "IN_PROGRESS", null)] });
  // Twelve polls wait on one successor, one poll sees it cancelled, and twelve
  // wait on the next: 24 in all, past the bound of 20, and neither wait reaches it.
  const cancelledSuccessor = [fossilRun(), successorRun("completed", "cancelled")];
  const secondWait = [
    ...cancelledSuccessor,
    wfRun(SUCCESSOR_RUN + 1, { workflow: PR_TITLE_WORKFLOW, status: "queued", conclusion: null }),
  ];
  const result = runWatch(t, [...Array(25).fill(waiting), MERGED], {
    runReads: [...Array(12).fill(QUEUED_SUCCESSOR), cancelledSuccessor, secondWait],
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(runSetReads(result), 25, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /deferred verdict outlasted/, result.stdout);
  assert.equal((result.stdout.match(/awaiting successor run/g) ?? []).length, 2, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"], result.stdout);
});

test("CLEAN -> UNKNOWN -> CLEAN is a recompute window: both edges are line-only and neither exits", (t) => {
  const result = runWatch(t, [
    payload({ mss: "CLEAN" }),
    payload({ mss: "UNKNOWN" }),
    payload({ mss: "CLEAN" }),
    payload({ mss: "DIRTY" }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 mergeStateStatus CLEAN -> UNKNOWN \(computing — not an event\)/,
  );
  assert.match(
    result.stdout,
    /watch-pr: #12 mergeStateStatus UNKNOWN -> CLEAN \(settled unchanged — no event\)/,
  );
  // The watch survived both edges and exited on poll 4's real transition —
  // four polls, one terminal line.
  assert.equal(prViews(result), 4, result.ghCalls.join("\n"));
  assert.equal(terminalLines(result.stdout).length, 1, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 mergeStateStatus CLEAN -> DIRTY$/m);
});

test("a real transition ACROSS the window reports settled -> settled, not UNKNOWN -> …", (t) => {
  const result = runWatch(t, [
    payload({ mss: "CLEAN" }),
    payload({ mss: "UNKNOWN" }),
    payload({ mss: "DIRTY" }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  // The pair a Gate 2 playbook reads. An implementation that merely suppressed
  // both edges of the window would drop this event entirely.
  assert.match(result.stdout, /watch-pr: #12 mergeStateStatus CLEAN -> DIRTY$/m);
  assert.doesNotMatch(result.stdout, /mergeStateStatus UNKNOWN -> DIRTY/);
  assert.match(result.stdout, /watch-pr: #12 terminal event/);
});

test("a settled MergeStateStatus outside the computing set stays terminal; a missing field reads `(unknown)`", (t) => {
  // HAS_HOOKS, a value GitHub added later: anything not in the computing set
  // is a settled value, so it reports the bare transition and exits.
  const hooks = runWatch(t, [payload({ mss: "CLEAN" }), payload({ mss: "HAS_HOOKS" })]);
  assert.equal(hooks.status, 6, hooks.stdout);
  assert.match(hooks.stdout, /^watch-pr: #12 mergeStateStatus CLEAN -> HAS_HOOKS$/m, hooks.stdout);
  assert.match(hooks.stdout, /watch-pr: #12 terminal event/, hooks.stdout);
  // A payload with NO mergeStateStatus field reads `(unknown)` and stays
  // SETTLED. The watcher losing its input is a different phenomenon from
  // GitHub declining to answer, and stays fail-closed.
  const fieldMissing = payload({ mss: "CLEAN" });
  delete fieldMissing.mergeStateStatus;
  const gone = runWatch(t, [payload({ mss: "CLEAN" }), fieldMissing]);
  assert.equal(gone.status, 6, gone.stdout);
  assert.match(gone.stdout, /^watch-pr: #12 mergeStateStatus CLEAN -> \(unknown\)$/m, gone.stdout);
});

test("a computing window outlasting UNKNOWN_POLLS is itself the event — 4 polls do not exit, the 5th does", (t) => {
  const clean = payload({ mss: "CLEAN" });
  const computing = payload({ mss: "UNKNOWN" });
  const merged = payload({ state: "MERGED", mss: "CLEAN", mergedAt: "2026-07-03T12:00:00Z" });
  const under = runWatch(t, [clean, computing, computing, computing, computing, merged]);
  assert.equal(under.status, 0, under.stdout);
  assert.doesNotMatch(under.stdout, /consecutive polls/);
  assert.doesNotMatch(under.stdout, /terminal event/);
  // The FIFTH, specifically: a one-sided pin ("it exits eventually") is also
  // satisfied by a limit of 1, which is the pre-fix bug.
  const over = runWatch(t, [clean, computing, computing, computing, computing, computing]);
  assert.equal(over.status, 6, over.stdout);
  assert.match(
    over.stdout,
    /watch-pr: #12 mergeStateStatus UNKNOWN for 5 consecutive polls — GitHub has not settled mergeability \(last settled: CLEAN\)/,
  );
  assert.equal(prViews(over), 6, over.ghCalls.join("\n"));
});

test("--ack-standing acknowledges the first computing-window report; a later real transition still exits", (t) => {
  const computing = payload({ mss: "UNKNOWN" });
  // Five UNKNOWN polls reach the limit at poll 6, then THREE more sit past it:
  // an acked watch must ride all of them in silence. Without those extra polls
  // the fixture cannot tell "reported once" from "reports every poll from here
  // on", which is the busy loop the acknowledgement exists to prevent.
  const window = [
    payload({ mss: "CLEAN" }),
    computing,
    computing,
    computing,
    computing,
    computing,
    computing,
    computing,
    computing,
    payload({ mss: "DIRTY" }),
  ];
  const bareRun = runWatch(t, window);
  assert.equal(bareRun.status, 6, bareRun.stdout);
  assert.match(bareRun.stdout, /UNKNOWN for 5 consecutive polls/);
  assert.doesNotMatch(bareRun.stdout, /mergeStateStatus CLEAN -> DIRTY/);
  assert.equal(prViews(bareRun), 6, bareRun.ghCalls.join("\n"));
  const ackedRun = runWatch(t, window, { args: ["--ack-standing"] });
  assert.equal(ackedRun.status, 6, ackedRun.stdout);
  // Any spelling of the limit line, so a re-report at "6 consecutive polls"
  // counts too — the whole window must produce exactly one.
  assert.equal((ackedRun.stdout.match(/consecutive polls/g) ?? []).length, 1, ackedRun.stdout);
  // …and the watch was still alive at poll 10 to see the real transition.
  assert.equal(prViews(ackedRun), 10, ackedRun.ghCalls.join("\n"));
  assert.match(ackedRun.stdout, /watch-pr: #12 mergeStateStatus CLEAN -> DIRTY$/m);
});

test("a watch started while mergeability is already computing seeds on the first settled value", (t) => {
  // No settled value exists yet, so the first one is a baseline, not a change.
  // The window's own report still stands behind it: silence is never success.
  const result = runWatch(t, [
    payload({ mss: "UNKNOWN" }),
    payload({ mss: "UNKNOWN" }),
    payload({ mss: "CLEAN" }),
    payload({ mss: "DIRTY" }),
  ]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*mergeStateStatus=UNKNOWN/);
  assert.match(
    result.stdout,
    /watch-pr: #12 mergeStateStatus UNKNOWN -> CLEAN \(first settled value — no event\)/,
  );
  assert.equal(prViews(result), 4, result.ghCalls.join("\n"));
  assert.match(result.stdout, /watch-pr: #12 mergeStateStatus CLEAN -> DIRTY$/m);
});

test("one computing poll no longer rewinds the automerge-stall streak (ADR-0007)", (t) => {
  const ready = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: JUDGED });
  const computing = payload({ mss: "UNKNOWN", labels: ["claude-approved"], checks: JUDGED });
  const result = runWatch(t, [ready, computing, ready]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 automerge stalled — [^\n]*unmerged for 7 polls/);
  // Seven polls, not nine: a streak reset by the computing poll would need two
  // more to rebuild, and on a repo whose `main` moves every few minutes it
  // never rebuilds at all.
  assert.equal(prViews(result), 7, result.ghCalls.join("\n"));
  // Negative arm: the streak spans the window but must never DECLARE inside
  // it. A window WIDE enough to carry the streak to the threshold on its own
  // is the case that matters — a one-poll window is a poll too short to tell
  // "spans" from "declares mid-window", and declaring there would hand out
  // `gh pr merge` for a PR whose recompute ends on DIRTY.
  const flipped = runWatch(t, [
    ...times(4, ready),
    ...times(3, computing),
    payload({ mss: "DIRTY", labels: ["claude-approved"], checks: JUDGED }),
  ]);
  assert.equal(flipped.status, 6, flipped.stdout);
  assert.doesNotMatch(flipped.stdout, /automerge stalled/);
  assert.equal(prViews(flipped), 8, flipped.ghCalls.join("\n"));
  assert.match(flipped.stdout, /watch-pr: #12 mergeStateStatus CLEAN -> DIRTY$/m);
});

test("--ack-standing acknowledges the first stall without exiting; a later NEW event still exits", (t) => {
  const ready = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: JUDGED });
  const result = runWatch(
    t,
    [...times(8, ready), payload({ mss: "DIRTY", labels: ["claude-approved"], checks: JUDGED })],
    {
      args: ["--ack-standing"],
    },
  );
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(/automerge stalled/g) ?? []).length, 1, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 mergeStateStatus CLEAN -> DIRTY/);
});

// ---- Deploy-preview status exclusion --------------------------------------
// The gate stopped judging Railway's PR preview statuses; this file went on
// reading a red one as a failed check. Two files must not classify one thing
// two ways, so the predicate is shared (deploy-preview.mjs) and
// the exclusion reaches BOTH inputs the previews contaminate here: the rollup
// rows, and GitHub's own mergeStateStatus.
//
// Measured on PR #2490 while open: MERGEABLE + UNSTABLE, 25/25
// check-runs green, three previews FAILURE and one SUCCESS — and this watcher
// woke the loop three times with `check FAILED` while never once reporting the
// stall the gate's own verdict says is there.

const escapeForRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
test("#2490's shape now reports the stall: red previews, UNSTABLE, every judged row green", (t) => {
  const ready = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [check("check"), check("dco"), ...PR2490_PREVIEWS],
  });
  const result = runWatch(t, [ready, ready, ready]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 automerge stalled — [^\n]*unmerged for 7 polls/);
  // The forgiveness is named, never silent: an UNSTABLE stall says what it let
  // past to get here.
  assert.match(
    result.stdout,
    /automerge stalled — UNSTABLE \(deploy previews only\)\+claude-approved/,
  );
  assert.match(result.stdout, /gh pr merge 12 --squash/);
  // Baseline reports no failing check at all, and no preview woke the loop.
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*failing-checks=\[\]/);
  assert.doesNotMatch(result.stdout, /check FAILED/);
});

test("every excluded preview is named in the log — an exclusion is never silent", (t) => {
  // BLOCKED keeps the stall out of the picture, so a red preview could only
  // wake the loop on its own — and the three #2490 wakes are gone.
  const standing = payload({ mss: "BLOCKED", checks: [check("check"), ...PR2490_PREVIEWS] });
  const result = runWatch(t, [standing, standing, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /check FAILED/);
  for (const row of PR2490_PREVIEWS) {
    assert.match(
      result.stdout,
      new RegExp(
        `excluded deploy-preview status: ${escapeForRe(row.context)} — state=${row.state}`,
      ),
      `${row.context} was excluded without saying so`,
    );
  }
  // Once per (context, state), not once per poll: a standing preview would
  // otherwise repaint the log for the whole watch.
  const lines = result.stdout.match(/excluded deploy-preview status: [^\n]*/g) ?? [];
  assert.equal(lines.length, PR2490_PREVIEWS.length, result.stdout);
});

test("a preview that CHANGES state says so once more, and only then", (t) => {
  const at = (state) =>
    payload({ mss: "BLOCKED", checks: [check("check"), previewRow("web", state)] });
  const result = runWatch(t, [at("PENDING"), at("PENDING"), at("FAILURE"), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  const lines = result.stdout.match(/excluded deploy-preview status: [^\n]*/g) ?? [];
  assert.equal(lines.length, 2, result.stdout);
  assert.match(lines[0], /state=PENDING/);
  assert.match(lines[1], /state=FAILURE/);
});

test("UNSTABLE with every preview green is NOT forgiven — nothing here explains it", (t) => {
  // Fail-closed: the exception exists to account for a specific contamination.
  // With no non-green preview there is nothing to account for, so an UNSTABLE
  // this file cannot explain refuses, exactly as it did before.
  const ready = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [check("check"), previewRow("web", "SUCCESS")],
  });
  const result = runWatch(t, [...times(8, ready), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
});

// A standing red row exits at the baseline poll, before any streak can build,
// so the refusals below start with --ack-standing: the watch survives past its
// own `check FAILED` and past the stall's patience. The stall's ack budget
// only suppresses the EXIT, never the line — so the absence of the line is
// still evidence the detector refused, not evidence it was silenced.
const SURVIVES_STANDING = { args: ["--ack-standing"] };

test("a red check-run beside a red preview is not forgiven: the stall stays silent", (t) => {
  // The dangerous shape — a preview EXPLAINS the UNSTABLE, so only the
  // every-judged-row-green half stands between this and a merge recipe handed
  // out for a pull request the gate would refuse.
  const ready = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [check("check"), check("build", "COMPLETED", "FAILURE"), ...PR2490_PREVIEWS],
  });
  const result = runWatch(t, [...times(8, ready), MERGED], SURVIVES_STANDING);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(result.stdout, /check FAILED: build/);
});

test("a red status from any OTHER producer keeps the stall silent under UNSTABLE", (t) => {
  const ready = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [
      check("check"),
      previewRow("web", "FAILURE"),
      { context: "buildkite/deploy", state: "FAILURE" },
    ],
  });
  const result = runWatch(t, [...times(8, ready), MERGED], SURVIVES_STANDING);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(result.stdout, /check FAILED: buildkite\/deploy/);
});

test("each near-miss context stays judged here, exactly as it does at the gate", (t) => {
  // The same four neighbours the gate pins, run through THIS classifier: a
  // loosened match would excuse them here and nowhere else, which is precisely
  // the divergence the shared predicate exists to prevent.
  const DEV_PROJECT = `${"matchwire"}-${"dev"}`;
  const NEAR_MISSES = [
    `${"matchwire"}-${"prod"} - backend`,
    `${DEV_PROJECT}-backend`,
    `deploy (${DEV_PROJECT} - web)`,
    `${"Matchwire"}-${"dev"} - web`,
  ];
  // One watch carries all four. A context that stays judged has its own
  // `check FAILED` line and its place in `failing-checks`, the set the stall
  // reads, so one that was excused is named by its absence.
  const ready = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [check("check"), ...NEAR_MISSES.map((context) => ({ context, state: "FAILURE" }))],
  });
  const result = runWatch(t, [...times(8, ready), MERGED], SURVIVES_STANDING);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/, result.stdout);
  assert.doesNotMatch(result.stdout, /excluded deploy-preview status/, result.stdout);
  for (const context of NEAR_MISSES)
    assert.match(result.stdout, new RegExp(`check FAILED: ${escapeForRe(context)} `), context);
  assert.ok(
    result.stdout.includes(`failing-checks=[${[...NEAR_MISSES].sort().join(",")}]`),
    result.stdout,
  );
});

// ---- The zero-judged-rows floor -------------------------------------------
// The merge gate abstains on a head carrying no judged check-run (`skip: no
// checks yet`, judged-rows.mjs), and `gh pr merge` — the recipe an
// unstacked stall prints — does not re-run it. Every green the stall detector
// asks for is a claim about a SET, and the empty set satisfies all of them, so a
// rollup carrying only deploy previews reached `automerge stalled` plus a merge
// recipe on a head CI had not reported on at all. ADR-0007 already ASSUMES this
// bound where it admits a conditional UNSTABLE — "the watcher has judged every
// row it did not exclude" — so what follows is that premise made true rather
// than a new rule.

test("previews-only rollup: the watcher abstains where the gate says no checks yet", (t) => {
  // The window #2513's conditional UNSTABLE opened: a re-push to an approved PR
  // keeps the label (which is per PR) while the rollup restarts empty (which is
  // per head), so for a few polls the previews are the only rows there are.
  const ready = payload({ mss: "UNSTABLE", labels: ["claude-approved"], checks: PR2490_PREVIEWS });
  const result = runWatch(t, [...times(8, ready), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  // Neither the claim nor the recipe it used to print.
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.doesNotMatch(result.stdout, /gh pr merge/);
  // Silence is never success (ADR-0087): it says what it is doing, in the gate's
  // own word, and says it once rather than every poll.
  assert.match(result.stdout, ABSTAINS);
  assert.match(result.stdout, /the merge gate abstains here \("no checks yet", ADR-0007\)/);
  assert.match(result.stdout, /this is NOT a stall and there is nothing to finish/);
  assert.equal(abstentions(result.stdout).length, 1, result.stdout);
});

test("a non-preview commit status alone does not lift the floor", (t) => {
  // The gate reads this same head as judged=0: commit statuses are rolled up on
  // a separate axis where an empty remainder counts as success, so a status is
  // never the row that makes a head judgeable. Counting it here would put the
  // watcher's floor BELOW the gate's — fail-open, and the exact asymmetry the
  // shared floor exists to remove.
  const ready = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [{ context: "buildkite/deploy", state: "SUCCESS" }],
  });
  const result = runWatch(t, [...times(8, ready), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(result.stdout, ABSTAINS);
});

test("the gate's own run alone does not lift the floor", (t) => {
  // `automerge` is the gate's own job, excluded there or it waits on itself. A
  // head carrying only that row is judged=0 on both sides.
  const ready = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [check("automerge")],
  });
  const result = runWatch(t, [...times(8, ready), MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(result.stdout, ABSTAINS);
});

test("a previews-only window banks no stall streak", (t) => {
  // mergeStateStatus is held at UNSTABLE across both phases on purpose, so the
  // only thing that changes between them is whether anything was judged.
  const previewsOnly = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: PR2490_PREVIEWS,
  });
  const judged = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [...JUDGED, ...PR2490_PREVIEWS],
  });
  // Three abstaining polls, then SIX judged ones — one short of the threshold.
  const short = runWatch(t, [...times(3, previewsOnly), ...times(6, judged), MERGED]);
  assert.equal(short.status, 0, short.stdout);
  assert.match(short.stdout, ABSTAINS);
  assert.doesNotMatch(short.stdout, /automerge stalled/);
  // A SEVENTH judged poll does stall, so the silence above belongs to the streak
  // rather than to the fixture — and the stall counts SEVEN polls, not ten: the
  // abstaining window contributed none of them.
  const full = runWatch(t, [...times(3, previewsOnly), judged]);
  assert.equal(full.status, 6, full.stdout);
  assert.match(full.stdout, /automerge stalled — [^\n]*unmerged for 7 polls/);
  assert.equal(prViews(full), 10, full.ghCalls.join("\n"));

  // The window in the MIDDLE, which is the shape that actually happens: a
  // re-push to an already-approved PR empties the rollup for a few polls while
  // the label survives it. Six stall-eligible polls bank a streak of 6, the
  // window must ZERO it, and the single judged poll afterwards must therefore be
  // streak 1 — not 7. Without the reset the automation is handed a merge recipe
  // on the very first poll of a head it has had no chance to act on. Note the
  // arms above cannot see this: their streak is still 0 entering the window, so
  // dropping the reset would leave both of them green.
  const rePush = runWatch(t, [...times(6, judged), previewsOnly, previewsOnly, judged, MERGED]);
  assert.equal(rePush.status, 0, rePush.stdout);
  assert.doesNotMatch(rePush.stdout, /automerge stalled/);
  // Control on the same shape: seven judged polls after the window do stall, and
  // count from the window's end rather than from the watch's start.
  const rePushFull = runWatch(t, [...times(6, judged), previewsOnly, previewsOnly, judged]);
  assert.equal(rePushFull.status, 6, rePushFull.stdout);
  assert.match(rePushFull.stdout, /automerge stalled — [^\n]*unmerged for 7 polls/);
  assert.equal(prViews(rePushFull), 15, rePushFull.ghCalls.join("\n"));
});

test("a stall re-declares after an abstaining window: a fresh head is a fresh report", (t) => {
  // A previews-only window clears stallEmitted. Once judged rows return,
  // --ack-standing has already covered the first stall, so the next one exits.
  const previewsOnly = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: PR2490_PREVIEWS,
  });
  const judged = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: [...JUDGED, ...PR2490_PREVIEWS],
  });
  const result = runWatch(t, [...times(7, judged), previewsOnly, previewsOnly, judged], {
    args: ["--ack-standing"],
  });
  // The first stall is the acknowledged one and does not exit; the second is a
  // new report and does.
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(/automerge stalled/g) ?? []).length, 2, result.stdout);
  // Both count from their own episode — seven polls each, never fourteen.
  for (const line of result.stdout.match(/automerge stalled[^\n]*/g) ?? []) {
    assert.match(line, /unmerged for 7 polls/, line);
  }
});

// ---- Ready but for the acknowledged set -----------------------------------
// Under --ack-standing the baseline's standing failures are ACKNOWLEDGED, and
// the transition into "every judged row green but for those names" used to be
// no event at all: watchers printed one `failing-checks [sbom-scan,vrt] ->
// [sbom-scan]` information line and sat for hours on a merge the loop could
// have made (ADR-0087). The transition is now reported once per
// episode and exits 6; on the baseline it prints and stays, like every other
// standing state under the flag.

const READY_LINE = /watch-pr: #12 merge blocked by acknowledged standing checks/g;
const readyLines = (stdout) => stdout.match(READY_LINE) ?? [];
/** The ADR-0087 shape at the start: `sbom-scan` red, `vrt` running, approved. */
const acked = (over = {}, checks = []) =>
  payload({
    labels: ["claude-approved"],
    checks: [check("sbom-scan", "COMPLETED", "FAILURE"), ...checks],
    ...over,
  });
const ACKED_PENDING = acked({}, [check("vrt", "IN_PROGRESS", null)]);
const ACKED_SETTLED = acked({}, [check("vrt")]);
const ACK = ["--ack-standing"];

test("AC-1/AC-8: the last pending row going green but for the acked red is the event — one line, exit 6", (t) => {
  const result = runWatch(t, [ACKED_PENDING, ACKED_SETTLED], { args: ACK });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /check FAILED: sbom-scan/);
  assert.equal(readyLines(result.stdout).length, 1, result.stdout);
  assert.match(
    result.stdout,
    /merge blocked by acknowledged standing checks \[sbom-scan\] — BLOCKED\+claude-approved\+every other judged check green on aaaaaaa; keep the PR open and recover the failed checks — DELIVERY\.md Gate 2\n/,
  );
  assert.doesNotMatch(result.stdout, /stacked:/);
  endsOnOneTerminalLine(result.stdout, /terminal event/);
});

// A base change leaves the label on and writes the approval status red: the
// approval is void, so the merge is no move of the loop's either.
test("a red approval status voids the acked-ready line", (t) => {
  const voided = { context: "claude-approved", state: "FAILURE" };
  const result = runWatch(
    t,
    [
      acked({}, [check("vrt", "IN_PROGRESS", null), voided]),
      acked({}, [check("vrt"), voided]),
      MERGED,
    ],
    { args: ACK },
  );
  assert.equal(readyLines(result.stdout).length, 0, result.stdout);
});

test("AC-2: the state already standing at baseline prints once and does not exit", (t) => {
  const result = runWatch(t, [ACKED_SETTLED], { args: [...ACK, "--budget-polls", "4"] });
  assert.equal(result.status, 5, result.stdout);
  assert.equal(readyLines(result.stdout).length, 1, result.stdout);
  assert.equal(prViews(result), 4);
});

test("AC-3: every missing term keeps the line off — seven arms against the AC-1 control", (t) => {
  // Each arm is AC-1's pair with ONE field changed on both polls, so the only
  // transition in the watch is `vrt` completing — nothing else can exit it.
  const pair = (over, vrt = check("vrt")) => [
    acked(over, [check("vrt", "IN_PROGRESS", null)]),
    acked(over, [vrt]),
  ];
  const previews = payload({ labels: ["claude-approved"], checks: PR2490_PREVIEWS });
  const redStatus = payload({
    labels: ["claude-approved"],
    checks: [{ context: "ci/other", state: "FAILURE" }],
  });
  const arms = {
    "a new red the set does not hold": pair({}, check("vrt", "COMPLETED", "FAILURE")),
    "no claude-approved": pair({ labels: [] }),
    "an opt-out label": pair({ labels: ["claude-approved", "do-not-merge"] }),
    draft: pair({ draft: true }),
    DIRTY: pair({ mss: "DIRTY" }),
    "previews only": [previews, previews],
    // A red NON-preview commit status is in the failing set yet is no judged
    // row: the floor term is the only thing keeping this head silent.
    "a red commit status and no check-run": [redStatus, redStatus],
  };
  for (const [arm, polls] of Object.entries(arms)) {
    const result = runWatch(t, polls, { args: [...ACK, "--budget-polls", "3"] });
    assert.deepEqual(readyLines(result.stdout), [], `${arm}\n${result.stdout}`);
    if (arm === "a new red the set does not hold") {
      // The unacknowledged name takes the settle path: reported, exit 6.
      assert.equal(result.status, 6, result.stdout);
      assert.match(result.stdout, /check FAILED: vrt/);
      assert.match(result.stdout, /checks settled on aaaaaaa: 1 failed \[vrt\]/);
    } else {
      assert.equal(result.status, 5, `${arm}\n${result.stdout}`);
    }
    assert.doesNotMatch(result.stdout, /approval withheld/, arm);
  }
});

test("AC-4: a head change discards the set — the new head's red is its own settle event", (t) => {
  const moved = acked({ head: "b".repeat(40) }, [check("vrt")]);
  const result = runWatch(t, [ACKED_SETTLED, moved], { args: ACK });
  assert.equal(result.status, 6, result.stdout);
  // The baseline's acknowledged line names the OLD head; nothing names the new.
  assert.equal(readyLines(result.stdout).length, 1, result.stdout);
  assert.match(result.stdout, /acknowledged standing checks \[sbom-scan\] — [^\n]* on aaaaaaa;/);
  assert.doesNotMatch(result.stdout, /acknowledged standing checks [^\n]* on bbbbbbb/);
  assert.match(
    result.stdout,
    /check FAILED: sbom-scan[^\n]*\nwatch-pr: #12 checks settled on bbbbbbb/,
  );
  // The arm that measures the DISCARD itself: with the baseline still pending
  // the latch is unset, so an undiscarded set would print the line on the new
  // head (measured by the judge's probe) instead of taking the settle path.
  const unlatched = runWatch(t, [ACKED_PENDING, moved], { args: ACK });
  assert.equal(unlatched.status, 6, unlatched.stdout);
  assert.deepEqual(readyLines(unlatched.stdout), [], unlatched.stdout);
  assert.match(unlatched.stdout, /checks settled on bbbbbbb: 1 failed \[sbom-scan\]/);
});

test("B3: one line per EPISODE — a re-run that re-opens the wait resets the latch", (t) => {
  // Baseline standing (printed, no exit), `vrt` re-run to pending (the predicate
  // goes false, the latch resets), settled again: the second line is the event.
  const result = runWatch(t, [ACKED_SETTLED, ACKED_PENDING, ACKED_SETTLED], { args: ACK });
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 3);
  assert.equal(readyLines(result.stdout).length, 2, result.stdout);
  endsOnOneTerminalLine(result.stdout, /terminal event/);
});

test("AC-5: without --ack-standing the set is empty and the line never prints", (t) => {
  const result = runWatch(t, [ACKED_SETTLED]);
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /check FAILED: sbom-scan/);
  assert.deepEqual(readyLines(result.stdout), []);
});

test("AC-6: nothing is declared inside the UNKNOWN window; the settled poll declares and exits", (t) => {
  const computing = acked({ mss: "UNKNOWN" }, [check("vrt")]);
  const result = runWatch(t, [ACKED_PENDING, computing, computing, ACKED_SETTLED], { args: ACK });
  assert.equal(result.status, 6, result.stdout);
  assert.equal(prViews(result), 4);
  assert.equal(readyLines(result.stdout).length, 1, result.stdout);
  assert.match(result.stdout, /\(computing — not an event\)[\s\S]*merge blocked by/);
});

test("AC-7: the acked name re-running green empties the set — the stall branch takes it, unchanged", (t) => {
  const pending = acked({ mss: "CLEAN" }, [check("vrt", "IN_PROGRESS", null)]);
  const green = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [check("sbom-scan"), check("vrt")],
  });
  // Under the flag the first stall is the acknowledged one (`stallAckBudget`,
  // unchanged): the line prints on poll 8 and the watch runs to its budget.
  const result = runWatch(t, [pending, green], {
    args: [...ACK, "--budget-polls", "9"],
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(
    result.stdout,
    /automerge stalled — CLEAN\+claude-approved\+all judged checks green but unmerged for 7 polls/,
  );
  assert.deepEqual(readyLines(result.stdout), []);
});

test("a later non-quota workflow failure keeps fallback without exposing partial lists or raw errors", (t) => {
  const wire = 'HTTP/2.0 500 Failure\nRetry-After: 60\r\n\r\n{"message":"wire-secret"}';
  const result = runWatch(t, [payload({ checks: FOSSIL }), MERGED], {
    runs: Array.from({ length: 101 }, (_, i) => wfRun(i + 1, { workflow: i + 1 })),
    wirePages: { "runs-page-2": wire },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /wire-secret/);
  assert.equal(runSetReads(result), 2);
});
test("own connections above one page count one logical poll", (t) => {
  const result = runWatch(t, [
    payload({
      state: "MERGED",
      labels: Array.from({ length: 101 }, (_, i) => `label-${i}`),
      checks: Array.from({ length: 102 }, (_, i) => check(`check-${i}`)),
    }),
  ]);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.ghCalls.filter((c) => c.includes("query WatchSnapshot")).length, 2);
  assert.equal(terminalLines(result.stdout).length, 1);
});

test("with neither REPO nor GH_REPO, harness.config.mjs's `repository` is the repository; the env wins over it; no config keeps usage", (t) => {
  const polls = () => [payload({ mss: "CLEAN", review: "APPROVED", checks: [] }), MERGED];
  const byEnv = runWatch(t, polls());
  assert.equal(byEnv.status, 0, byEnv.stdout);
  const root = mkdtempSync(join(tmpdir(), "watch-pr-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "harness.config.mjs"),
    'export default { repository: "acme/widgets" };\n',
  );
  const unset = { REPO: "", GH_REPO: "", MW_REPO_ROOT: root };
  const byConfig = runWatch(t, polls(), { env: unset });
  assert.equal(byConfig.status, byEnv.status, byConfig.stdout);
  assert.deepEqual(terminalLines(byConfig.stdout), terminalLines(byEnv.stdout));
  assert.ok(
    byConfig.ghCalls.some((call) => call.includes("acme/widgets")),
    byConfig.ghCalls.join("\n"),
  );
  const envWins = runWatch(t, polls(), { env: { ...unset, REPO: "other/name" } });
  assert.ok(
    envWins.ghCalls.some((call) => call.includes("other/name")),
    envWins.ghCalls.join("\n"),
  );
  assert.ok(
    !envWins.ghCalls.some((call) => call.includes("acme/widgets")),
    envWins.ghCalls.join("\n"),
  );
  const empty = mkdtempSync(join(tmpdir(), "watch-pr-empty-root-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const usage = spawnSync(process.execPath, [SCRIPT, "12"], {
    encoding: "utf8",
    env: { ...process.env, REPO: "", GH_REPO: "", MW_REPO_ROOT: empty },
  });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /usage: /);
});

// ---- Required check missing -----------------------------------------------
// As in #5867, a required check that never starts can leave both the
// failing and pending lists empty. The base branch supplies the missing name.
const BLOCKED_5867 = payload({ labels: ["claude-approved"], checks: PR5867_ROWS });
const BLOCKED_MISS = payload({ checks: MISSING_DB_INT });
const NEW_HEAD = "b".repeat(40);
const QUIET = ["--budget-polls", "6"];
const noMissReport = (result) => {
  assert.deepEqual(missingLines(result.stdout), [], result.stdout);
  assert.deepEqual(missingSummaries(result.stdout), [], result.stdout);
};

test("missing required check: a fan-in job that never started is named with the run to re-run, and exits 6 on the third poll", (t) => {
  const result = runWatch(t, [BLOCKED_5867], { rules: NINE_RULES, runs: PR5867_RUNS });
  assert.equal(result.status, 6, result.stdout);
  // The judgment's input is in the log: the branch and the set it was read for.
  assert.match(
    result.stdout,
    /watch-pr: #12 required contexts of main: \[check,cla,db-int,dco,e2e,fixed-quality,mutation,pg18-migrate-smoke,scan\]\n/,
  );
  assert.deepEqual(missingLines(result.stdout), ["watch-pr: #12 required check missing: db-int"]);
  const [summary, ...rest] = missingSummaries(result.stdout);
  assert.deepEqual(rest, [], result.stdout);
  assert.match(
    summary,
    /required checks missing on aaaaaaa: \[db-int\] required by main with no row/,
  );
  assert.match(summary, /BLOCKED for 3 polls/);
  // The CI run alone is a candidate: the `PR title` fossil left a red row and
  // has a later success, and E2E succeeded.
  assert.match(
    summary,
    new RegExp(
      `re-run candidates: run=${CI_RUN} attempt=1 \\(\\.github/workflows/ci\\.yml, failure\\); ` +
        "re-run one WHOLE with `gh run rerun <id>` \\(not `--failed`\\) — DELIVERY\\.md Gate 2$",
    ),
  );
  assert.equal((summary.match(/run=\d+/g) ?? []).length, 1, summary);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
  // Three polls of patience, exactly: the report is the STALL_POLLS-th miss.
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  // The required set is read once per watch, off the branch an unstacked pull
  // request merges into; the run set once per poll, shared with the fossil's
  // lineage.
  assert.equal(rulesReads(result, "main"), 1, result.ghCalls.join("\n"));
  assert.equal(runSetReads(result), 3, result.ghCalls.join("\n"));
});

test("missing required check: a run still in progress is waited on — the fan-in row may yet be created", (t) => {
  // In progress for the whole watch: nothing is reported, however long.
  const running = runWatch(t, [BLOCKED_MISS], {
    args: QUIET,
    rules: NINE_RULES,
    runs: PR5867_RUNS_RUNNING,
  });
  assert.equal(running.status, 5, running.stdout);
  noMissReport(running);
  assert.equal(runSetReads(running), 6, running.ghCalls.join("\n"));
  // The run ends and the row arrives with it: the ordinary case, and silent.
  const arrived = runWatch(
    t,
    [
      BLOCKED_MISS,
      BLOCKED_MISS,
      payload({ checks: [...MISSING_DB_INT, check("db-int")] }),
      payload({ checks: [...MISSING_DB_INT, check("db-int")] }),
      MERGED,
    ],
    { rules: NINE_RULES, runReads: [PR5867_RUNS_RUNNING, PR5867_RUNS_RUNNING, PR5867_RUNS] },
  );
  assert.equal(arrived.status, 0, arrived.stdout);
  noMissReport(arrived);
  // The run ends and the row never arrives: the count starts at the first poll
  // that saw every run completed, so the report is that poll plus two.
  const never = runWatch(t, [BLOCKED_MISS], {
    rules: NINE_RULES,
    runReads: [PR5867_RUNS_RUNNING, PR5867_RUNS_RUNNING, PR5867_RUNS],
  });
  assert.equal(never.status, 6, never.stdout);
  assert.equal(missingLines(never.stdout).length, 1, never.stdout);
  assert.equal(prViews(never), 5, never.ghCalls.join("\n"));
});

test("missing required check: a pending row keeps the event off and the run set unread", (t) => {
  const pending = payload({ checks: [...MISSING_DB_INT, check("vrt-2", "IN_PROGRESS", null)] });
  const result = runWatch(t, [pending], { args: QUIET, rules: NINE_RULES, runs: PR5867_RUNS });
  assert.equal(result.status, 5, result.stdout);
  noMissReport(result);
  assert.equal(runSetReads(result), 0, result.ghCalls.join("\n"));
});

test("missing required check: only BLOCKED counts — a DIRTY head and a CLEAN head report nothing and read nothing", (t) => {
  for (const poll of [
    // A conflicted head runs no `pull_request` workflow: `cla` alone is normal.
    payload({ mss: "DIRTY", checks: [check("cla")] }),
    payload({ mss: "CLEAN", checks: MISSING_DB_INT }),
    payload({ mss: "UNSTABLE", checks: MISSING_DB_INT }),
    payload({ mss: "BEHIND", checks: MISSING_DB_INT }),
  ]) {
    const result = runWatch(t, [poll], { args: QUIET, rules: NINE_RULES, runs: PR5867_RUNS });
    assert.equal(result.status, 5, result.stdout);
    noMissReport(result);
    assert.equal(runSetReads(result), 0, result.ghCalls.join("\n"));
  }
});

test("missing required check: no judged row, or no run at all, is a head nothing has reported on yet", (t) => {
  // Zero rows: every required context is "missing", and that proves nothing.
  const empty = runWatch(t, [payload({ checks: [] })], {
    args: QUIET,
    rules: NINE_RULES,
    runs: PR5867_RUNS,
  });
  assert.equal(empty.status, 5, empty.stdout);
  noMissReport(empty);
  assert.equal(runSetReads(empty), 0, empty.ghCalls.join("\n"));
  // A commit status alone is no judged check-run either.
  const statusOnly = runWatch(t, [payload({ checks: [{ context: "cla", state: "SUCCESS" }] })], {
    args: QUIET,
    rules: NINE_RULES,
    runs: PR5867_RUNS,
  });
  assert.equal(statusOnly.status, 5, statusOnly.stdout);
  noMissReport(statusOnly);
  // Rows but an EMPTY run set: "every run completed" must not hold vacuously.
  const noRuns = runWatch(t, [BLOCKED_MISS], { args: QUIET, rules: NINE_RULES, runs: [] });
  assert.equal(noRuns.status, 5, noRuns.stdout);
  noMissReport(noRuns);
  assert.equal(runSetReads(noRuns), 6, noRuns.ghCalls.join("\n"));
});

test("missing required check: an unreadable required set warns once and detects nothing; an empty one says nothing", (t) => {
  const unreadable = runWatch(t, [BLOCKED_MISS], {
    args: QUIET,
    rules: "fail",
    runs: PR5867_RUNS,
  });
  assert.equal(unreadable.status, 5, unreadable.stdout);
  assert.equal(
    (
      unreadable.stdout.match(
        /watch-pr: warn: required contexts of main unreadable — neither a cancelled required row on a sibling layer nor a required check missing from this head will be named/g,
      ) ?? []
    ).length,
    1,
    unreadable.stdout,
  );
  noMissReport(unreadable);
  assert.equal(runSetReads(unreadable), 0, unreadable.ghCalls.join("\n"));
  assert.equal(rulesReads(unreadable, "main"), 1, unreadable.ghCalls.join("\n"));
  // No ruleset on the branch: no line about required contexts at all, and the
  // same rows are waited on in silence, exactly as before this event existed.
  const none = runWatch(t, [BLOCKED_MISS], { args: QUIET, runs: PR5867_RUNS });
  assert.equal(none.status, 5, none.stdout);
  assert.doesNotMatch(none.stdout, /required c/, none.stdout);
  assert.equal(runSetReads(none), 0, none.ghCalls.join("\n"));
  assert.equal(rulesReads(none, "main"), 1, none.ghCalls.join("\n"));
  // A lookup that answers without a base branch has no ruleset to read, and
  // says so rather than detecting nothing in silence.
  const noBase = runWatch(t, [BLOCKED_MISS], {
    args: QUIET,
    rules: NINE_RULES,
    runs: PR5867_RUNS,
    wirePages: {
      "stack-page-1":
        'HTTP/2.0 200 OK\nContent-Type: application/json\r\n\r\n{"head":{"label":"acme:feature/watched"}}',
    },
  });
  assert.equal(noBase.status, 5, noBase.stdout);
  assert.match(noBase.stdout, /watch-pr: warn: required contexts of \(no base ref\) unreadable/);
  noMissReport(noBase);
  assert.equal(noBase.ghCalls.filter((call) => call.includes("rules/branches/")).length, 0);
});

test("missing required check: a row is there by its exact name, whatever kind of row it is", (t) => {
  // A commit status under the required name is a row; the event stays off.
  const status = payload({ checks: [...MISSING_DB_INT, { context: "db-int", state: "SUCCESS" }] });
  // …and so is a deploy-preview status, which every other judgement excludes.
  const previewRules = requiredRules(["check", "matchwire-dev - web"]);
  const preview = payload({ checks: [check("check"), previewRow("web", "FAILURE")] });
  for (const [poll, rules] of [
    [status, NINE_RULES],
    [preview, previewRules],
  ]) {
    const result = runWatch(t, [poll], { args: QUIET, rules, runs: PR5867_RUNS });
    assert.equal(result.status, 5, result.stdout);
    noMissReport(result);
  }
  // Positive control for the preview arm: the same rules without that row.
  const control = runWatch(t, [payload({ checks: [check("check")] })], {
    rules: previewRules,
    runs: PR5867_RUNS,
  });
  assert.equal(control.status, 6, control.stdout);
  assert.deepEqual(missingLines(control.stdout), [
    "watch-pr: #12 required check missing: matchwire-dev - web",
  ]);
  // A name that only STARTS with the required one is no row for it: AC1's head
  // carries `db-int-db`, `db-int-packages` and `db-int-web` and still misses
  // `db-int`. Several missing names each get their line, sorted.
  const two = runWatch(
    t,
    [payload({ checks: MISSING_DB_INT.filter((row) => row.name !== "e2e") })],
    {
      rules: NINE_RULES,
      runs: PR5867_RUNS,
    },
  );
  assert.equal(two.status, 6, two.stdout);
  assert.deepEqual(missingLines(two.stdout), [
    "watch-pr: #12 required check missing: db-int",
    "watch-pr: #12 required check missing: e2e",
  ]);
  assert.match(missingSummaries(two.stdout)[0], /: \[db-int,e2e\] required by main/);
});

test("missing required check: --ack-standing takes the first report as a line, reads nothing more for it, and exits on a new head's", (t) => {
  const moved = payload({ labels: ["claude-approved"], checks: PR5867_ROWS, head: NEW_HEAD });
  const result = runWatch(
    t,
    [BLOCKED_5867, BLOCKED_5867, BLOCKED_5867, BLOCKED_5867, moved, moved, moved],
    { args: ["--ack-standing"], rules: NINE_RULES, runs: PR5867_RUNS },
  );
  assert.equal(result.status, 6, result.stdout);
  const summaries = missingSummaries(result.stdout);
  assert.equal(summaries.length, 2, result.stdout);
  assert.match(summaries[0], /required checks missing on aaaaaaa:/);
  assert.match(summaries[1], /required checks missing on bbbbbbb:/);
  assert.equal(missingLines(result.stdout).length, 2, result.stdout);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
  assert.equal(prViews(result), 7, result.ghCalls.join("\n"));
  // Three reads to build each report and none on the fourth poll, where the
  // acknowledged miss is simply standing.
  assert.equal(runSetReads(result), 6, result.ghCalls.join("\n"));
  // Standing on one head, the acked watch never exits on it.
  const standing = runWatch(t, [BLOCKED_5867], {
    args: ["--ack-standing", ...QUIET],
    rules: NINE_RULES,
    runs: PR5867_RUNS,
  });
  assert.equal(standing.status, 5, standing.stdout);
  assert.equal(missingSummaries(standing.stdout).length, 1, standing.stdout);
  assert.equal(runSetReads(standing), 3, standing.ghCalls.join("\n"));
});

test("missing required check: an unforgiven fossil and a missing context on one poll share ONE run-set read", (t) => {
  // A lone cancelled row with no successor is `check FAILED` standing, which
  // the acked watch sits on — and re-reads the run set for on every poll.
  const LONE = 41818900009;
  const rows = [...MISSING_DB_INT, jobRow("commitlint", "CANCELLED", LONE)];
  const runs = [ciRun(), wfRun(LONE, { workflow: 699, attempt: 1, name: "PR title" })];
  const result = runWatch(t, [payload({ checks: rows })], {
    args: ["--ack-standing", "--budget-polls", "5"],
    rules: NINE_RULES,
    runs,
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /check FAILED: commitlint/);
  assert.equal(missingSummaries(result.stdout).length, 1, result.stdout);
  // The fossil's run left a red row and is `check FAILED`'s; CI is the candidate.
  assert.equal((missingSummaries(result.stdout)[0].match(/run=\d+/g) ?? []).length, 1);
  assert.match(missingSummaries(result.stdout)[0], new RegExp(`run=${CI_RUN} attempt=1 `));
  // Five polls, five reads: one a poll for the fossil, and the three polls the
  // miss was being counted on ride the same read rather than adding three.
  assert.equal(runSetReads(result), 5, result.ghCalls.join("\n"));
});

test("missing required check: an unreadable run set warns once per head and reports nothing; a head with no candidate says so", (t) => {
  const unreadable = runWatch(t, [BLOCKED_MISS], { args: QUIET, rules: NINE_RULES, runs: "fail" });
  assert.equal(unreadable.status, 5, unreadable.stdout);
  noMissReport(unreadable);
  assert.equal(
    (
      unreadable.stdout.match(
        /watch-pr: warn: workflow-run lookup failed for a{40} — required \[db-int\] has no row on this head/g,
      ) ?? []
    ).length,
    1,
    unreadable.stdout,
  );
  // It goes on asking: the lookup may answer on a later poll.
  assert.equal(runSetReads(unreadable), 6, unreadable.ghCalls.join("\n"));
  // Every run ended green and the row is still missing — a required workflow
  // that never started. Nothing to name, and the line says what to do instead.
  const green = runWatch(t, [BLOCKED_MISS], {
    rules: NINE_RULES,
    runs: [ciRun({ conclusion: "success" })],
  });
  assert.equal(green.status, 6, green.stdout);
  assert.match(
    missingSummaries(green.stdout)[0],
    /re-run candidates: none among this head's runs; find the workflow that emits the missing context and re-run it WHOLE with `gh run rerun <id>` \(not `--failed`\) — DELIVERY\.md Gate 2$/,
  );
  // A re-run that did not help is named with its attempt, which is what tells
  // the loop to stop re-running.
  const second = runWatch(t, [BLOCKED_MISS], { rules: NINE_RULES, runs: [ciRun({ attempt: 2 })] });
  assert.equal(second.status, 6, second.stdout);
  assert.match(missingSummaries(second.stdout)[0], new RegExp(`run=${CI_RUN} attempt=2 `));
});

test("missing required check: a poll inside the UNKNOWN window is not counted and resets nothing; a pending row or a changed missing set starts the count over", (t) => {
  const computing = payload({ mss: "UNKNOWN", checks: MISSING_DB_INT });
  const window = runWatch(t, [BLOCKED_MISS, BLOCKED_MISS, computing, BLOCKED_MISS], {
    rules: NINE_RULES,
    runs: PR5867_RUNS,
  });
  assert.equal(window.status, 6, window.stdout);
  assert.equal(missingSummaries(window.stdout).length, 1, window.stdout);
  assert.equal(prViews(window), 4, window.ghCalls.join("\n"));
  // The computing poll made no read of the run set.
  assert.equal(runSetReads(window), 3, window.ghCalls.join("\n"));
  // The condition lapsing — a pending row appears — is a different matter: the
  // two polls already counted are gone, and three more are needed.
  const pending = payload({ checks: [...MISSING_DB_INT, check("vrt-2", "IN_PROGRESS", null)] });
  const lapsed = runWatch(t, [BLOCKED_MISS, BLOCKED_MISS, pending, BLOCKED_MISS], {
    args: ["--budget-polls", "5"],
    rules: NINE_RULES,
    runs: PR5867_RUNS,
  });
  assert.equal(lapsed.status, 5, lapsed.stdout);
  noMissReport(lapsed);
  // A second required row going missing on the same head is a different set:
  // the two polls counted for the first are not carried over, and the report —
  // three polls later — names both.
  const both = payload({ checks: MISSING_DB_INT.filter((row) => row.name !== "e2e") });
  const widened = runWatch(t, [BLOCKED_MISS, BLOCKED_MISS, both], {
    rules: NINE_RULES,
    runs: PR5867_RUNS,
  });
  assert.equal(widened.status, 6, widened.stdout);
  assert.equal(prViews(widened), 5, widened.ghCalls.join("\n"));
  assert.deepEqual(missingLines(widened.stdout), [
    "watch-pr: #12 required check missing: db-int",
    "watch-pr: #12 required check missing: e2e",
  ]);
  assert.equal(missingSummaries(widened.stdout).length, 1, widened.stdout);
});

test("missing required check: the event reads no label — draft, held and unapproved pull requests all report", (t) => {
  for (const over of [
    { labels: [] },
    { labels: ["do-not-merge"] },
    { labels: ["claude-approved", "do-not-merge"] },
    { draft: true },
  ]) {
    const result = runWatch(t, [payload({ checks: MISSING_DB_INT, ...over })], {
      rules: NINE_RULES,
      runs: PR5867_RUNS,
    });
    assert.equal(result.status, 6, result.stdout);
    assert.equal(missingSummaries(result.stdout).length, 1, JSON.stringify(over));
    assert.equal(prViews(result), 3, JSON.stringify(over));
  }
});

// `claude-approved` is required and has no row, and nothing else is missing:
// the review writes that status from a run that is not among the head's runs.
const APPROVAL_RULES = requiredRules([...REQUIRED_NINE, "claude-approved"]);
const NO_APPROVAL_ROW = payload({ checks: [...MISSING_DB_INT, check("db-int")] });
const GREEN_RUNS = [ciRun({ conclusion: "success" })];
const reviewAnswers = (states) => ({ REVIEW_TEST_OPTIONS: JSON.stringify({ states }) });
const REVIEW_PENDING =
  /^watch-pr: #12 claude-approved has no row on aaaaaaa yet: native review pending \(run 30, attempt 1\) — the review writes it when it ends; re-run nothing, this watch waits \(not an event\)$/gm;
const FROM_REVIEW = "claude-approved comes from the review and from no run of this head: ";
const FROM_REVIEW_PATTERN = /claude-approved comes from the review/;

test("missing required check: claude-approved is not missing while a review of the head is queued or running", (t) => {
  const waiting = runWatch(t, [NO_APPROVAL_ROW], {
    args: ["--budget-polls", "10"],
    rules: APPROVAL_RULES,
    runs: GREEN_RUNS,
    env: reviewAnswers(["pending"]),
  });
  assert.equal(waiting.status, 5, waiting.stdout);
  noMissReport(waiting);
  assert.doesNotMatch(waiting.stdout, /gh run rerun|terminal event/);
  // One line for the review run, however long it runs.
  assert.equal((waiting.stdout.match(REVIEW_PENDING) ?? []).length, 1, waiting.stdout);
  // The count starts over on each answer, so the review is asked on every
  // third poll and on no other.
  assert.equal(admissionsOf(waiting), 3, JSON.stringify(waiting.nativeReads));
  // Another context missing on the same poll is still reported, alone.
  const both = runWatch(t, [BLOCKED_MISS], {
    rules: APPROVAL_RULES,
    runs: PR5867_RUNS,
    env: reviewAnswers(["pending"]),
  });
  assert.equal(both.status, 6, both.stdout);
  assert.deepEqual(missingLines(both.stdout), ["watch-pr: #12 required check missing: db-int"]);
  const [summary, ...rest] = missingSummaries(both.stdout);
  assert.deepEqual(rest, [], both.stdout);
  assert.match(summary, /: \[db-int\] required by main with no row/);
  assert.match(summary, new RegExp(`BLOCKED for 3 polls — re-run candidates: run=${CI_RUN} `));
  assert.doesNotMatch(summary, /claude-approved/);
  assert.equal((both.stdout.match(REVIEW_PENDING) ?? []).length, 1, both.stdout);
  // An acknowledged watch reports each context once: the other context on the
  // poll where the review is pending, `claude-approved` alone once the review
  // has ended without a verdict, and that second report is the event.
  const acked = runWatch(t, [BLOCKED_MISS], {
    args: ["--ack-standing"],
    rules: APPROVAL_RULES,
    runs: PR5867_RUNS,
    env: reviewAnswers([...times(5, "pending"), "failed"]),
  });
  assert.equal(acked.status, 6, acked.stdout);
  assert.deepEqual(missingLines(acked.stdout), [
    "watch-pr: #12 required check missing: db-int",
    "watch-pr: #12 required check missing: claude-approved",
  ]);
  assert.match(missingSummaries(acked.stdout)[1], /: \[claude-approved\] required by main /);
  assert.equal(admissionsOf(acked), 2, JSON.stringify(acked.nativeReads));
  // A review that then ends without a verdict is reported, three polls later.
  const ended = runWatch(t, [NO_APPROVAL_ROW], {
    rules: APPROVAL_RULES,
    runs: GREEN_RUNS,
    env: reviewAnswers([...times(5, "pending"), "failed"]),
  });
  assert.equal(ended.status, 6, ended.stdout);
  assert.equal(prViews(ended), 6, ended.ghCalls.join("\n"));
  assert.deepEqual(missingLines(ended.stdout), [
    "watch-pr: #12 required check missing: claude-approved",
  ]);
});

test("missing required check: any other answer of the review reports claude-approved with the review's state, and no advice to re-run", (t) => {
  for (const [state, answer] of [
    ["failed", "review blocked: run 30, attempt 1: latest review has no successful receipt"],
    ["missing", "review blocked: native review run missing"],
    ["changes", "review blocked: run 30, attempt 1: native review verdict is not PASS"],
    ["pass", "review admitted: native PASS (run 30, attempt 1)"],
  ]) {
    const result = runWatch(t, [NO_APPROVAL_ROW], {
      rules: APPROVAL_RULES,
      runs: PR5867_RUNS,
      env: reviewAnswers([state]),
    });
    assert.equal(result.status, 6, result.stdout);
    assert.deepEqual(
      missingLines(result.stdout),
      ["watch-pr: #12 required check missing: claude-approved"],
      state,
    );
    const [summary, ...rest] = missingSummaries(result.stdout);
    assert.deepEqual(rest, [], result.stdout);
    assert.equal(
      summary,
      "watch-pr: #12 required checks missing on aaaaaaa: [claude-approved] required by main " +
        "with no row, every workflow run of this head completed, BLOCKED for 3 polls — " +
        `${FROM_REVIEW}${answer} — DELIVERY.md Gate 2`,
    );
    assert.doesNotMatch(result.stdout, /re-run|gh run rerun/, state);
    assert.equal(admissionsOf(result), 1, state);
    endsOnOneTerminalLine(result.stdout, /terminal event$/);
  }
  // With another context missing too, each gets its own part of the line.
  const both = runWatch(t, [BLOCKED_MISS], {
    rules: APPROVAL_RULES,
    runs: PR5867_RUNS,
    env: reviewAnswers(["failed"]),
  });
  assert.equal(both.status, 6, both.stdout);
  assert.deepEqual(missingLines(both.stdout), [
    "watch-pr: #12 required check missing: claude-approved",
    "watch-pr: #12 required check missing: db-int",
  ]);
  assert.match(
    missingSummaries(both.stdout)[0],
    new RegExp(
      `: \\[claude-approved,db-int\\] required by main .* — ${FROM_REVIEW}review blocked: [^;]*; ` +
        `re-run candidates: run=${CI_RUN} attempt=1 `,
    ),
  );
});

test("missing required check: a review the watcher could not read reports nothing on that poll, and the report of another missing context asks no review", (t) => {
  const unread = runWatch(t, [NO_APPROVAL_ROW], {
    rules: APPROVAL_RULES,
    runs: GREEN_RUNS,
    env: reviewAnswers(["pass", "pass", "unavailable", "failed"]),
  });
  assert.equal(unread.status, 6, unread.stdout);
  // Poll 3 is a failed read and says nothing of the context; poll 4 reports.
  assert.match(unread.stdout, /watch-pr: #12 error: review admission: GitHub answered 503 /);
  assert.equal(prViews(unread), 4, unread.ghCalls.join("\n"));
  assert.equal(missingLines(unread.stdout).length, 1, unread.stdout);
  assert.match(missingSummaries(unread.stdout)[0], /BLOCKED for 4 polls — /);
  // The failed read counts as its poll's failure: a review that stays
  // unreadable ends the watch as any other read does.
  const dead = runWatch(t, [NO_APPROVAL_ROW], {
    rules: APPROVAL_RULES,
    runs: GREEN_RUNS,
    env: reviewAnswers(["unavailable"]),
  });
  assert.equal(dead.status, 4, dead.stdout);
  noMissReport(dead);
  endsOnOneTerminalLine(dead.stdout, /consecutive poll failures: review admission: /);
  // Without `claude-approved` among the missing contexts the report reads no
  // review, required or not. A red status asks by its own rule, once, on the
  // same third poll; a green one asks nothing.
  for (const rules of [NINE_RULES, APPROVAL_RULES]) {
    for (const [state, admissions] of [
      ["SUCCESS", 0],
      ["FAILURE", 1],
    ]) {
      const other = runWatch(
        t,
        [payload({ checks: [...MISSING_DB_INT, { context: "claude-approved", state }] })],
        { rules, runs: PR5867_RUNS, env: reviewAnswers(["pending"]) },
      );
      assert.equal(other.status, 6, other.stdout);
      assert.deepEqual(missingLines(other.stdout), [
        "watch-pr: #12 required check missing: db-int",
      ]);
      assert.equal(admissionsOf(other), admissions, JSON.stringify(other.nativeReads));
      assert.doesNotMatch(other.stdout, FROM_REVIEW_PATTERN);
    }
  }
});

// ---- A red approval status --------------------------------------------------
// The review writes `claude-approved` as a commit status on the head when it
// ends, from a run that is no check of that head. A red one is the only trace
// that a review which withheld its approval, or broke, leaves on the head, so
// the third poll that reads it asks the review admission (ADR-0087).
const REVIEW_RUN_URL = "https://github.com/acme/widgets/actions/runs/30";
const approvalStatus = (state, id) => ({
  context: "claude-approved",
  state,
  targetUrl: REVIEW_RUN_URL,
  ...(id === undefined ? {} : { id }),
});
/** A head whose approval status is red; `id` names the write of that status. */
const red = (id, over = {}) =>
  payload({ checks: [check("check"), approvalStatus("FAILURE", id)], ...over });
const RED_HEAD = red();
const WITHHELD =
  "watch-pr: #12 review completed WITHOUT claude-approved — approval withheld, read the review comment (run 30, attempt 1)";
const NO_VERDICT =
  "watch-pr: #12 review blocked: run 30, attempt 1: latest review has no successful receipt — " +
  "the review run ended without a verdict; run it again with `gh run rerun 30 --failed`";
const REVIEW_STILL_RUNS = "watch-pr: #12 review pending: native review pending (run 30, attempt 1)";
const RED_ADMITTED =
  "watch-pr: #12 claude-approved is red on aaaaaaa although review admitted: native PASS (run 30, attempt 1) — " +
  "the review passed and its status was not written; run the review run again with `gh run rerun 30`";
// Every line that the watch prints about the review of a red status.
const reviewLines = (stdout) =>
  stdout
    .split("\n")
    .filter((line) =>
      /review (pending|blocked|closed|admitted)|approval withheld|claude-approved is red/.test(
        line,
      ),
    );

test("red approval status: a review of the head that still runs is no event, and it is asked on every third poll", (t) => {
  // The red status is that of an earlier review of this head; the newest one
  // has not ended.
  const waiting = runWatch(t, [RED_HEAD], {
    args: ["--budget-polls", "10"],
    env: reviewAnswers(["pending"]),
  });
  assert.equal(waiting.status, 5, waiting.stdout);
  assert.deepEqual(reviewLines(waiting.stdout), [REVIEW_STILL_RUNS]);
  assert.doesNotMatch(waiting.stdout, /terminal event|gh run rerun/);
  assert.equal(admissionsOf(waiting), 3, JSON.stringify(waiting.nativeReads));
  // The first question is the third poll's, and no earlier poll asks.
  for (const [polls, admissions] of [
    ["2", 0],
    ["3", 1],
  ]) {
    const probe = runWatch(t, [RED_HEAD], {
      args: ["--budget-polls", polls],
      env: reviewAnswers(["pending"]),
    });
    assert.equal(probe.status, 5, probe.stdout);
    assert.equal(admissionsOf(probe), admissions, polls);
  }
});

test("red approval status: a review that withheld its approval stops the watch on the third poll and names the run", (t) => {
  const result = runWatch(t, [RED_HEAD], { env: reviewAnswers(["changes"]) });
  assert.equal(result.status, 6, result.stdout);
  assert.deepEqual(reviewLines(result.stdout), [WITHHELD]);
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  assert.equal(admissionsOf(result), 1, JSON.stringify(result.nativeReads));
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
});

test("red approval status: a review run that broke or was cancelled stops the watch and says how to run it again", (t) => {
  for (const state of ["failed", "cancelled"]) {
    const result = runWatch(t, [RED_HEAD], { env: reviewAnswers([state]) });
    assert.equal(result.status, 6, `${state}\n${result.stdout}`);
    assert.deepEqual(reviewLines(result.stdout), [NO_VERDICT], state);
    assert.equal(prViews(result), 3, state);
    endsOnOneTerminalLine(result.stdout, /terminal event$/);
  }
});

test("red approval status: every other refusal prints the admission's own line and stops the watch", (t) => {
  for (const [state, line] of [
    ["missing", "watch-pr: #12 review blocked: native review run missing"],
    // A run that succeeded has no failed job to run again: no command.
    [
      "retargeted",
      "watch-pr: #12 review blocked: run 30, attempt 1: latest review has no successful receipt",
    ],
    [
      "base",
      "watch-pr: #12 review blocked: run 30, attempt 1: review receipt does not match current PR/base/diff",
    ],
  ]) {
    const result = runWatch(t, [RED_HEAD], { env: reviewAnswers([state]) });
    assert.equal(result.status, 6, `${state}\n${result.stdout}`);
    assert.deepEqual(reviewLines(result.stdout), [line], state);
    assert.doesNotMatch(result.stdout, /gh run rerun/, state);
  }
  // The pull request closed between the snapshot and the question: a line and
  // no event, because the next snapshot ends the watch by itself.
  const closed = runWatch(t, [RED_HEAD], {
    args: ["--budget-polls", "4"],
    env: reviewAnswers(["merged"]),
  });
  assert.equal(closed.status, 5, closed.stdout);
  assert.equal(reviewLines(closed.stdout).length, 1, closed.stdout);
  assert.match(closed.stdout, /watch-pr: #12 review closed: /);
});

test("green approval status: a passed review whose merge is still to come asks nothing and reports nothing", (t) => {
  const approved = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: [check("check"), approvalStatus("SUCCESS")],
  });
  const result = runWatch(t, [approved, approved, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.nativeReads.length, 0, JSON.stringify(result.nativeReads));
  assert.deepEqual(reviewLines(result.stdout), []);
  endsOnOneTerminalLine(result.stdout, /terminal merged$/);
});

test("red approval status: a draft and a closed pull request are never asked about", (t) => {
  const draft = runWatch(t, [red(undefined, { draft: true })], {
    args: ["--budget-polls", "5"],
    env: reviewAnswers(["changes"]),
  });
  assert.equal(draft.status, 5, draft.stdout);
  assert.equal(draft.nativeReads.length, 0, JSON.stringify(draft.nativeReads));
  const closed = runWatch(t, [red(undefined, { state: "CLOSED" })], {
    env: reviewAnswers(["changes"]),
  });
  assert.equal(closed.status, 3, closed.stdout);
  assert.equal(closed.nativeReads.length, 0, JSON.stringify(closed.nativeReads));
});

test("red approval status: a review that runs and then ends without a verdict is reported once, on the poll that reads the end", (t) => {
  const result = runWatch(t, [RED_HEAD], {
    env: reviewAnswers([...times(5, "pending"), "failed"]),
  });
  assert.equal(result.status, 6, result.stdout);
  assert.deepEqual(reviewLines(result.stdout), [REVIEW_STILL_RUNS, NO_VERDICT]);
  assert.equal(prViews(result), 6, result.ghCalls.join("\n"));
  assert.equal(admissionsOf(result), 2, JSON.stringify(result.nativeReads));
});

test("red approval status: a reported refusal is kept, so it is neither asked about nor printed again", (t) => {
  // Acknowledged, so that the watch outlives its first report by ten polls.
  const kept = runWatch(t, [RED_HEAD], {
    args: ["--ack-standing", "--budget-polls", "13"],
    env: reviewAnswers(["failed"]),
  });
  assert.equal(kept.status, 5, kept.stdout);
  assert.deepEqual(reviewLines(kept.stdout), [NO_VERDICT]);
  assert.equal(admissionsOf(kept), 1, JSON.stringify(kept.nativeReads));
  // A head that also carries a green `review` check has said `approval
  // withheld` on its baseline: the same review is not reported a second time.
  const both = runWatch(
    t,
    [payload({ checks: [check("review"), check("check"), approvalStatus("FAILURE")] })],
    { args: ["--ack-standing", "--budget-polls", "6"], env: reviewAnswers(["changes"]) },
  );
  assert.equal(both.status, 5, both.stdout);
  assert.deepEqual(reviewLines(both.stdout), [
    "watch-pr: #12 review completed WITHOUT claude-approved — approval withheld, read the review comment",
  ]);
  assert.equal(admissionsOf(both), 1, JSON.stringify(both.nativeReads));
});

test("red approval status: a second attempt of the same run writes the same status again, and is asked about and reported", (t) => {
  // The second write has the state and the URL of the first, and a node id of
  // its own. Acknowledged, so that the first report does not end the watch.
  const result = runWatch(t, [...times(3, red("status-1")), red("status-2")], {
    args: ["--ack-standing"],
    env: reviewAnswers(["failed"]),
  });
  assert.equal(result.status, 6, result.stdout);
  assert.deepEqual(reviewLines(result.stdout), [NO_VERDICT, NO_VERDICT]);
  assert.equal(admissionsOf(result), 2, JSON.stringify(result.nativeReads));
  assert.equal(prViews(result), 6, result.ghCalls.join("\n"));
  // The same write read again is the same key: one question, one line.
  const same = runWatch(t, [red("status-1")], {
    args: ["--ack-standing", "--budget-polls", "8"],
    env: reviewAnswers(["failed"]),
  });
  assert.equal(same.status, 5, same.stdout);
  assert.equal(admissionsOf(same), 1, JSON.stringify(same.nativeReads));
});

test("red approval status: --ack-standing prints the first refusal without an exit, and the refusal after a new status exits", (t) => {
  const bare = runWatch(t, [RED_HEAD], {
    args: ["--budget-polls", "5"],
    env: reviewAnswers(["changes"]),
  });
  assert.equal(bare.status, 6, bare.stdout);
  const acked = runWatch(t, [RED_HEAD], {
    args: ["--ack-standing", "--budget-polls", "5"],
    env: reviewAnswers(["changes"]),
  });
  assert.equal(acked.status, 5, acked.stdout);
  assert.deepEqual(reviewLines(acked.stdout), [WITHHELD]);
  const again = runWatch(t, [...times(3, red("status-1")), red("status-2")], {
    args: ["--ack-standing"],
    env: reviewAnswers(["changes"]),
  });
  assert.equal(again.status, 6, again.stdout);
  assert.deepEqual(reviewLines(again.stdout), [WITHHELD, WITHHELD]);
});

// An acknowledged watch takes the first refusal that it reports as the one the
// driver already knows. A refusal of a review that the same watch read as
// running is not that one: it ended during this watch.
test("red approval status: --ack-standing exits on a refusal of a review that the same watch read as running", (t) => {
  const arms = [
    ["failed", NO_VERDICT],
    ["cancelled", NO_VERDICT],
    ["changes", WITHHELD],
  ];
  const results = arms.map(([state]) =>
    runWatch(t, [RED_HEAD], {
      args: ["--ack-standing", "--budget-polls", "10"],
      env: reviewAnswers([...times(5, "pending"), state]),
    }),
  );
  // Every arm is read before the first assertion, so that a failure names each.
  assert.deepEqual(
    results.map((result, i) => [arms[i][0], result.status]),
    arms.map(([state]) => [state, 6]),
  );
  for (const [i, [state, line]] of arms.entries()) {
    const result = results[i];
    assert.deepEqual(reviewLines(result.stdout), [REVIEW_STILL_RUNS, line], state);
    // The sixth poll reads the end, and the watch ends on it.
    assert.equal(prViews(result), 6, state);
    endsOnOneTerminalLine(result.stdout, /terminal event$/);
  }
});

// `claude-approved` has no row while the first review of a head runs: the
// ordinary start of an acknowledged watch on a new head.
const FIRST_REVIEW_ENDS = {
  rules: APPROVAL_RULES,
  runs: GREEN_RUNS,
  env: reviewAnswers([...times(5, "pending"), "failed"]),
};

test("missing required check: --ack-standing exits when a review that the same watch read as running ends and writes no row", (t) => {
  const result = runWatch(t, [NO_APPROVAL_ROW], {
    args: ["--ack-standing", "--budget-polls", "10"],
    ...FIRST_REVIEW_ENDS,
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(REVIEW_PENDING) ?? []).length, 1, result.stdout);
  assert.deepEqual(missingLines(result.stdout), [
    "watch-pr: #12 required check missing: claude-approved",
  ]);
  assert.match(missingSummaries(result.stdout)[0], FROM_REVIEW_PATTERN);
  assert.equal(prViews(result), 6, result.ghCalls.join("\n"));
});

test("missing required check: --ack-standing exits when a review that the same watch read as running ends and writes a red row", (t) => {
  // The review writes its red status on the sixth poll. The third poll that
  // reads that status asks, and its refusal ends the watch.
  const redRow = payload({
    checks: [...MISSING_DB_INT, check("db-int"), approvalStatus("FAILURE")],
  });
  const result = runWatch(t, [...times(5, NO_APPROVAL_ROW), redRow], {
    args: ["--ack-standing", "--budget-polls", "12"],
    ...FIRST_REVIEW_ENDS,
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(REVIEW_PENDING) ?? []).length, 1, result.stdout);
  // The line of the missing row names the running review, and it is no report.
  assert.deepEqual(reviewLines(result.stdout).slice(1), [NO_VERDICT]);
  noMissReport(result);
  assert.equal(prViews(result), 8, result.ghCalls.join("\n"));
});

test("red approval status: --ack-standing exits when a review that the same watch read as running passes and its status stays red", (t) => {
  const result = runWatch(t, [RED_HEAD], {
    args: ["--ack-standing", "--budget-polls", "10"],
    env: reviewAnswers([...times(5, "pending"), "pass"]),
  });
  assert.equal(result.status, 6, result.stdout);
  // The sixth poll reads the pass, and the seventh the status that is still red.
  assert.deepEqual(reviewLines(result.stdout), [REVIEW_STILL_RUNS, RED_ADMITTED]);
  assert.equal(prViews(result), 7, result.ghCalls.join("\n"));
});

test("missing required check: a review read as running leaves the report of another missing check acknowledged", (t) => {
  // `db-int` and `claude-approved` are both missing and the review still runs:
  // the report names `db-int` alone and carries no answer of the review, so it
  // is the acknowledged first report.
  const result = runWatch(t, [BLOCKED_MISS], {
    args: ["--ack-standing", "--budget-polls", "10"],
    rules: APPROVAL_RULES,
    runs: PR5867_RUNS,
    env: reviewAnswers(["pending"]),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.deepEqual(missingLines(result.stdout), ["watch-pr: #12 required check missing: db-int"]);
  assert.equal((result.stdout.match(REVIEW_PENDING) ?? []).length, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /terminal event/);
});

test("red approval status: a review read as running on one head leaves a refusal on the next head acknowledged", (t) => {
  // The watch reads the review of the first head as running. The head then
  // moves, and the first answer about the new head is a refusal: the watch
  // never read that review as running, so the acknowledgement covers it.
  const moved = red(undefined, { head: NEW_HEAD });
  const result = runWatch(t, [...times(3, RED_HEAD), moved], {
    args: ["--ack-standing", "--budget-polls", "12"],
    env: reviewAnswers([...times(5, "pending"), "failed"]),
  });
  assert.equal(result.status, 5, result.stdout);
  const lines = reviewLines(result.stdout);
  assert.equal(lines[0], REVIEW_STILL_RUNS, result.stdout);
  assert.equal(lines.length, 2, result.stdout);
  assert.match(lines[1], /^watch-pr: #12 review blocked: /);
  assert.doesNotMatch(result.stdout, /terminal event/);
});

test("red approval status: a passed review under a status that stays red is reported one poll later, and one that turns green is not", (t) => {
  const standing = runWatch(t, [RED_HEAD], { env: reviewAnswers(["pass"]) });
  assert.equal(standing.status, 6, standing.stdout);
  assert.deepEqual(reviewLines(standing.stdout), [RED_ADMITTED]);
  // Asked on the third poll, reported on the fourth, with no second question
  // and no read of the commits.
  assert.equal(prViews(standing), 4, standing.ghCalls.join("\n"));
  assert.equal(admissionsOf(standing), 1, JSON.stringify(standing.nativeReads));
  assert.equal(commitsReads(standing), 0, standing.ghCalls.join("\n"));
  // The status is written seconds before its run ends: green on the next poll.
  const written = runWatch(
    t,
    [...times(3, RED_HEAD), payload({ checks: [check("check"), approvalStatus("SUCCESS")] })],
    { args: ["--budget-polls", "8"], env: reviewAnswers(["pass"]) },
  );
  assert.equal(written.status, 5, written.stdout);
  assert.deepEqual(reviewLines(written.stdout), []);
  assert.equal(admissionsOf(written), 1, JSON.stringify(written.nativeReads));
});

// ---- Quiet notice -----------------------------------------------------------
// A watch with nothing to say had only the 24-hour budget behind it. The
// threshold is put on a chosen quiet poll through the config's `afterMinutes`;
// the baseline poll always speaks, so the N-th quiet poll is poll N+1.
const quietConfig = (polls, command) => ({
  watch: { quietNotice: { afterMinutes: quietAfterPolls(polls), ...(command ? { command } : {}) } },
});
const quietFor = (stdout) => stdout.match(QUIET_FOR) ?? [];
const quietEnded = (stdout) => stdout.match(QUIET_ENDED) ?? [];
const E2E_RUNNING = payload({ checks: [check("e2e", "IN_PROGRESS", null)] });

test("quiet notice: the threshold poll prints one `quiet for` line and starts the command once with the notice as ONE last argument; nothing before it", (t) => {
  // A name a shell would take apart: spaces, both quotes, a substitution.
  const name = `e2e "shard 1" 'x' $(touch pwned) \`id\``;
  const stuck = payload({ checks: [check(name, "IN_PROGRESS", null)] });
  const early = noticeRecorder(t);
  const before = runWatch(t, [stuck], {
    args: ["--budget-polls", "3", "--alive-every-polls", "2"],
    config: quietConfig(3, early.command),
  });
  assert.equal(before.status, 5, before.stdout);
  assert.deepEqual(quietFor(before.stdout), [], before.stdout);
  assert.deepEqual(early.calls(), []);
  // The liveness line is what a quiet poll may print: it does not start the count over.
  const recorder = noticeRecorder(t);
  const result = runWatch(t, [stuck], {
    args: ["--budget-polls", "4", "--alive-every-polls", "2"],
    config: quietConfig(3, recorder.command),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 watching \(no change\)/);
  const lines = quietFor(result.stdout);
  assert.equal(lines.length, 1, result.stdout);
  assert.match(lines[0], /notified$/);
  const calls = recorder.calls();
  assert.equal(calls.length, 1, JSON.stringify(calls));
  assert.equal(calls[0].length, 1, JSON.stringify(calls));
  const [message] = calls[0];
  assert.match(message, /^acme\/widgets #12 quiet for /);
  assert.ok(message.includes(name), message);
});

test("quiet notice: a poll that prints a line starts the count over", (t) => {
  // Polls 2-3 are quiet, poll 4 prints a line — a change of the pending set,
  // or the `error:` of a failed read — and the threshold of three is reached
  // again only on poll 7.
  for (const [polls, spoken, budget, notices] of [
    [[...times(3, payload()), E2E_RUNNING], /pending-checks \[\] -> \[e2e\]/, "6", 0],
    [[...times(3, payload()), E2E_RUNNING], /pending-checks \[\] -> \[e2e\]/, "7", 1],
    [[...times(3, payload()), "fail", payload()], /watch-pr: error: /, "6", 0],
    [[...times(3, payload()), "fail", payload()], /watch-pr: error: /, "7", 1],
  ]) {
    const recorder = noticeRecorder(t);
    const result = runWatch(t, polls, {
      args: ["--budget-polls", budget],
      config: quietConfig(3, recorder.command),
    });
    assert.equal(result.status, 5, result.stdout);
    assert.match(result.stdout, spoken);
    assert.equal(quietFor(result.stdout).length, notices, result.stdout);
    assert.equal(recorder.calls().length, notices);
  }
});

test("quiet notice: once per quiet run, `quiet ended after` before the first line that breaks it, and a later run notifies again", (t) => {
  // Threshold two: notice on poll 3, quiet through poll 5, a change on poll 6,
  // and the second run's notice on poll 8.
  const recorder = noticeRecorder(t);
  const polls = [...times(5, payload()), E2E_RUNNING];
  const still = runWatch(t, polls, {
    args: ["--budget-polls", "5"],
    config: quietConfig(2, recorder.command),
  });
  assert.equal(quietFor(still.stdout).length, 1, still.stdout);
  assert.deepEqual(quietEnded(still.stdout), [], still.stdout);
  assert.equal(recorder.calls().length, 1);
  const again = noticeRecorder(t);
  const result = runWatch(t, polls, {
    args: ["--budget-polls", "8"],
    config: quietConfig(2, again.command),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.equal(quietFor(result.stdout).length, 2, result.stdout);
  assert.equal(quietEnded(result.stdout).length, 1, result.stdout);
  assert.equal(again.calls().length, 2);
  const lines = result.stdout.split("\n").filter(Boolean);
  const ended = lines.findIndex((line) => line.includes("quiet ended after"));
  assert.match(lines[ended - 1], /quiet for /, result.stdout);
  assert.match(lines[ended + 1], /-checks \[\] -> \[e2e\]/, result.stdout);
  // The budget is no movement: the watch ends without a second `quiet ended`.
  assert.equal(lines.at(-1), "watch-pr: #12 terminal budget-expired");
  assert.match(lines.at(-2), /quiet for /, result.stdout);
});

test("quiet notice: the watch goes on, and a later event still reports and exits 6", (t) => {
  const recorder = noticeRecorder(t);
  const result = runWatch(t, [...times(4, payload()), payload({ labels: ["claude-approved"] })], {
    config: quietConfig(2, recorder.command),
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal(quietFor(result.stdout).length, 1, result.stdout);
  assert.equal(quietEnded(result.stdout).length, 1, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 labels \[\] -> \[claude-approved\]/);
  endsOnOneTerminalLine(result.stdout, /terminal event$/);
  assert.equal(prViews(result), 5, result.ghCalls.join("\n"));
  // The notice alone ends nothing: only the budget does, with its own code.
  const alone = runWatch(t, [payload()], {
    args: ["--budget-polls", "6"],
    config: quietConfig(2, noticeRecorder(t).command),
  });
  assert.equal(alone.status, 5, alone.stdout);
  assert.equal(quietFor(alone.stdout).length, 1, alone.stdout);
  assert.deepEqual(terminalLines(alone.stdout), ["watch-pr: #12 terminal budget-expired"]);
  assert.equal(prViews(alone), 6, alone.ghCalls.join("\n"));
});

test("quiet notice: a command that fails, cannot start or does not end is said on the line and the watch polls on; no command starts nothing", (t) => {
  const node = process.execPath;
  for (const [command, reason, env] of [
    [[node, "-e", "process.exit(3)"], /notice command failed/, {}],
    [[join(tmpdir(), "mw-no-such-notice-program")], /notice command failed/, {}],
    [
      [node, "-e", "setTimeout(() => {}, 60000)"],
      /notice command failed/,
      { MW_WATCH_NOTICE_TIMEOUT_MS: "200" },
    ],
  ]) {
    const result = runWatch(t, [payload()], {
      args: ["--budget-polls", "5"],
      config: quietConfig(2, command),
      env,
    });
    assert.equal(result.status, 5, result.stdout);
    const lines = quietFor(result.stdout);
    assert.equal(lines.length, 1, result.stdout);
    assert.match(lines[0], reason);
    assert.equal(prViews(result), 5, result.ghCalls.join("\n"));
  }
  const unset = runWatch(t, [payload()], {
    args: ["--budget-polls", "5"],
    config: quietConfig(2),
  });
  assert.equal(unset.status, 5, unset.stdout);
  assert.match(quietFor(unset.stdout)[0], /no notice command configured$/);
  // The default threshold is an hour of polls: no file, no line in five polls.
  const absent = runWatch(t, [payload()], { args: ["--budget-polls", "5"] });
  assert.deepEqual(quietFor(absent.stdout), [], absent.stdout);
});

test("quiet notice: a harness config the reader refuses ends the process before any watch starts", (t) => {
  const result = runWatch(t, [payload()], {
    config: { watch: { quietNotice: { command: "notify-send" } } },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /harness\.config\.mjs: watch\.quietNotice\.command must be null or/);
  assert.equal(result.stdout, "");
  assert.deepEqual(result.ghCalls, []);
});

// ---- A pull request the merge automation refuses for its commits ------------
// Only the maintainer in person merges a pull request in which a commit carries
// an update reader's patch (ADR-0209), and the merge automation refuses it for good.
// It therefore sits approved, green and unmerged, which is the state the three
// lines below read as a merge the loop should make. The watcher reads the
// commits right before such a line and says the automation's reason instead.
const PATCHED = [
  commitRow("chore(deps): update dependency left-pad to v2"),
  commitRow("fix: adapt to left-pad v2\n\nUpdate-Reader-Patch: 0123abcd"),
];
const COMMITS_LINE = /^watch-pr: #12 the merge automation refuses this pull request: .*$/gm;
const commitsLines = (stdout) => stdout.match(COMMITS_LINE) ?? [];
const commitsLine = (reason) =>
  `watch-pr: #12 the merge automation refuses this pull request: ${reason} — ` +
  "this is NOT a stall, and the loop is asked for no merge while this head stands";
const ASKS_FOR_A_MERGE =
  /automerge stalled|merge blocked by acknowledged|by its own opt-out label|gh pr merge|mw-automerge-stack/;
const STALL_READY = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: JUDGED });

test("a commit with an update reader's patch replaces the stall line with the automation's reason, and ends no watch", (t) => {
  const result = runWatch(t, [...times(9, STALL_READY), MERGED], { commits: PATCHED });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(commitsLines(result.stdout), [commitsLine(READER_PATCH_REASON)], result.stdout);
  assert.doesNotMatch(result.stdout, ASKS_FOR_A_MERGE, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"]);
});

test("the acknowledged readiness line and the opt-out line give way to the same reason", (t) => {
  const ready = runWatch(t, [ACKED_PENDING, ACKED_SETTLED, ACKED_SETTLED, MERGED], {
    args: ACK,
    commits: PATCHED,
  });
  assert.equal(ready.status, 0, ready.stdout);
  assert.deepEqual(commitsLines(ready.stdout), [commitsLine(READER_PATCH_REASON)], ready.stdout);
  assert.doesNotMatch(ready.stdout, ASKS_FOR_A_MERGE, ready.stdout);
  // The same fixture without the trailer is the event the flag exists for.
  const plain = runWatch(t, [ACKED_PENDING, ACKED_SETTLED, ACKED_SETTLED, MERGED], { args: ACK });
  assert.equal(plain.status, 6, plain.stdout);
  assert.equal(readyLines(plain.stdout).length, 1, plain.stdout);
  assert.deepEqual(commitsLines(plain.stdout), [], plain.stdout);

  const held = payload({
    mss: "CLEAN",
    labels: ["claude-approved", "do-not-merge"],
    checks: JUDGED,
  });
  const optOut = runWatch(t, [...times(5, held), MERGED], { commits: PATCHED });
  assert.equal(optOut.status, 0, optOut.stdout);
  assert.deepEqual(commitsLines(optOut.stdout), [commitsLine(READER_PATCH_REASON)], optOut.stdout);
  assert.doesNotMatch(optOut.stdout, ASKS_FOR_A_MERGE, optOut.stdout);
  const optOutPlain = runWatch(t, [...times(5, held), MERGED]);
  assert.equal(optOutPlain.status, 0, optOutPlain.stdout);
  assert.match(optOutPlain.stdout, /by its own opt-out label "do-not-merge"/);
  assert.deepEqual(commitsLines(optOutPlain.stdout), [], optOutPlain.stdout);
});

test("a stacked pull request whose own commits carry the patch gets the reason and no stack command", (t) => {
  const stack = { number: 7, size: 2, position: 1 };
  const result = runWatch(t, [...times(11, STALL_READY), MERGED], { stack, commits: PATCHED });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(commitsLines(result.stdout), [commitsLine(READER_PATCH_REASON)], result.stdout);
  assert.doesNotMatch(result.stdout, ASKS_FOR_A_MERGE, result.stdout);
  const plain = runWatch(t, [...times(11, STALL_READY), MERGED], { stack });
  assert.equal(plain.status, 6, plain.stdout);
  assert.match(plain.stdout, /automerge stalled — [^\n]*mw-automerge-stack 12/);
});

test("commits nobody could read in one page refuse like the merge automation, with its reason", (t) => {
  // A readable commit beside one without a message. The other answers that
  // cannot be read are approval-convention.test.mjs's.
  const commits = [commitRow("feat: one"), { sha: "d".repeat(40), commit: {} }];
  const result = runWatch(t, [...times(9, STALL_READY), MERGED], { commits });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(
    commitsLines(result.stdout),
    [commitsLine(COMMITS_UNREADABLE_REASON)],
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, ASKS_FOR_A_MERGE, result.stdout);
});

test("the stall line of a pull request without the patch is the line it was, to the character", (t) => {
  const result = runWatch(t, [STALL_READY], { commits: [commitRow("feat: a plain change")] });
  assert.equal(result.status, 6, result.stdout);
  assert.deepEqual(result.stdout.match(/^watch-pr: #12 automerge stalled .*$/gm), [
    "watch-pr: #12 automerge stalled — CLEAN+claude-approved+all judged checks green but unmerged for 7 polls; " +
      `merge with \`gh pr merge 12 --squash --match-head-commit ${HEAD_SHA}\` (GitHub deletes the head branch, ADR-0076)`,
  ]);
  assert.deepEqual(commitsLines(result.stdout), [], result.stdout);
});

test("the commits are read once per head, and only where a line that vouches is due", (t) => {
  // No line due: an unapproved pull request, and an approved one that merges
  // inside the automation's patience.
  const unapproved = runWatch(t, [...times(9, payload({ checks: JUDGED })), MERGED]);
  assert.equal(unapproved.status, 0, unapproved.stdout);
  assert.equal(commitsReads(unapproved), 0, unapproved.ghCalls.join("\n"));
  const landed = runWatch(t, [...times(6, STALL_READY), MERGED]);
  assert.equal(landed.status, 0, landed.stdout);
  assert.equal(commitsReads(landed), 0, landed.ghCalls.join("\n"));
  // A refused head is read once however long it stands.
  const refused = runWatch(t, [...times(20, STALL_READY), MERGED], { commits: PATCHED });
  assert.equal(refused.status, 0, refused.stdout);
  assert.equal(commitsLines(refused.stdout).length, 1, refused.stdout);
  assert.equal(commitsReads(refused), 1, refused.ghCalls.join("\n"));
  // A head that moves is read again where a line is next due: the patch was
  // dropped from the new head, so its stall is the stall.
  const moved = payload({
    mss: "CLEAN",
    labels: ["claude-approved"],
    checks: JUDGED,
    head: "b".repeat(40),
  });
  const rewritten = runWatch(t, [...times(9, STALL_READY), ...times(9, moved)], {
    commitReads: [PATCHED, [commitRow("fix: adapt to left-pad v2 by hand")]],
  });
  assert.equal(rewritten.status, 6, rewritten.stdout);
  assert.equal(commitsLines(rewritten.stdout).length, 1, rewritten.stdout);
  assert.match(rewritten.stdout, /automerge stalled — [^\n]*--match-head-commit b{40}/);
  assert.equal(commitsReads(rewritten), 2, rewritten.ghCalls.join("\n"));
});

test("a commits read that fails is a failed poll: no line vouches on it, and the next poll reads again", (t) => {
  const plain = runWatch(t, [STALL_READY], {
    commitReads: ["fail", [commitRow("feat: a plain change")]],
  });
  assert.equal(plain.status, 6, plain.stdout);
  const lines = plain.stdout.split("\n");
  const failed = lines.findIndex((line) =>
    /^watch-pr: #12 error: GitHub gave no response for repos\/acme\/widgets\/pulls\/12\/commits/.test(
      line,
    ),
  );
  const stalled = lines.findIndex((line) => /automerge stalled/.test(line));
  assert.ok(failed >= 0 && stalled > failed, plain.stdout);
  assert.equal((plain.stdout.match(/automerge stalled/g) ?? []).length, 1, plain.stdout);
  // The failed poll is the seventh, so the line it withheld prints on the eighth.
  assert.equal(prViews(plain), 8, plain.ghCalls.join("\n"));
  assert.equal(commitsReads(plain), 2, plain.ghCalls.join("\n"));

  const patched = runWatch(t, [...times(9, STALL_READY), MERGED], {
    commitReads: ["fail", PATCHED],
  });
  assert.equal(patched.status, 0, patched.stdout);
  assert.deepEqual(
    commitsLines(patched.stdout),
    [commitsLine(READER_PATCH_REASON)],
    patched.stdout,
  );
  assert.doesNotMatch(patched.stdout, ASKS_FOR_A_MERGE, patched.stdout);

  // A read that never answers ends the watch as an error, never as a stall.
  const dead = runWatch(t, [STALL_READY], { commits: "fail" });
  assert.equal(dead.status, 4, dead.stdout);
  assert.doesNotMatch(dead.stdout, ASKS_FOR_A_MERGE, dead.stdout);
  endsOnOneTerminalLine(
    dead.stdout,
    /terminal error \(\d+ consecutive poll failures: GitHub gave no response for repos\/acme\/widgets\/pulls\/12\/commits/,
  );
});
