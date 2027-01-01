// Acceptance tests for the conventions `watch-pr.mjs` observes around the
// merge itself: the stack hold that names the layer a whole-stack merge waits
// for, the self-hold that names the watched PR's own opt-out label, and the
// CI hold that waits on the other layers' checks. Split out of
// `watch-pr.test.mjs` along its subject boundary so the harness lane runs the
// two files in parallel; the fixtures both files share live in
// `watch-pr-fixtures.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ABSTAINS,
  CI_RUN,
  MERGED,
  MISSING_DB_INT,
  NINE_RULES,
  PR2490_PREVIEWS,
  PR5867_RUNS,
  check,
  jobRow,
  layerRollup,
  layerRow,
  missingLines,
  missingSummaries,
  noticeRecorder,
  openPullsReads,
  payload,
  prViews,
  QUIET_FOR,
  quietAfterPolls,
  rollupReadCount,
  rulesReads,
  runWatch,
  terminalLines,
  times,
  writeMembership,
} from "./watch-pr-fixtures.mjs";

// ---- A stack whose OTHER layers hold the merge ----------------------------
// A native stack merges whole (ADR-0150): `automerge-stack.mjs` merges only when
// every open layer passes, so a stall claim about one layer is a claim about all
// of them. Every predicate the stall detector reads is about the watched PR's own
// row, so a stack held one layer down — an opt-out label, a draft, a missing
// approval, a gap in the open run — read as `automerge stalled` on every layer
// above, forever, with a `automerge-stack.mjs` recipe that would have skipped.
// The rule is shared with the driver (stack-hold.mjs); what these arms
// pin is the watcher's side: a LINE, on the stall cadence, naming the layer.

const HOLD_LINE = /watch-pr: #12 stack 7 held for \d+ polls — /;
const holds = (stdout) => stdout.match(/stack 7 held for \d+ polls/g) ?? [];
// The watched PR sits on TOP of a two-layer stack, which is the shape Gate 2
// met on #2508: the upper layer went CLEAN + approved + green while the lower
// one was held.
const TOP_OF_TWO = { number: 7, size: 2, position: 2 };
const READY = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: [check("check")] });
/** The two open layers, with the BOTTOM one mutated by `below`. */
const twoLayers = (below = {}) => [layerRow(11, 1, below), layerRow(12, 2)];

function assertStalledNotHeld(control) {
  assert.equal(control.status, 6, control.stdout);
  assert.match(control.stdout, /automerge stalled/);
  assert.match(control.stdout, /mw-automerge-stack 12/);
  assert.deepEqual(holds(control.stdout), []);
}

test("a sibling layer holding an opt-out label suppresses the stall and names that layer", (t) => {
  const result = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "do-not-merge"] }),
  });
  assert.equal(result.status, 0, result.stdout);
  // Neither the claim nor the recipe: `automerge-stack.mjs` would skip on this
  // very label, so handing it out is instructing the loop to run a no-op.
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.doesNotMatch(result.stdout, /mw-automerge-stack 12/);
  // Silence is never success (ADR-0087): the suppression names itself, names the
  // layer by its REAL pull request number, and says it once rather than per poll.
  assert.match(result.stdout, HOLD_LINE);
  assert.match(
    result.stdout,
    /stack 7 held for 3 polls — #11 carries opt-out label "do-not-merge" \(holds it and every layer above\); a native stack merges whole \(ADR-0150\)/,
  );
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"]);
});

test("a sibling layer sitting in draft suppresses the stall the same way", (t) => {
  const result = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ draft: true }),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(
    result.stdout,
    /stack 7 held for 3 polls — #11 is a draft — mark it ready \(gh pr ready 11\)/,
  );
});

test("an open run with a gap, or one missing the watched PR, holds structurally", (t) => {
  const gapped = { number: 7, size: 3, position: 3 };
  const gap = runWatch(t, [...times(8, READY), MERGED], {
    stack: gapped,
    layers: [
      layerRow(11, 1, { size: 3 }),
      layerRow(12, 3, { size: 3 }), // position 2 has neither merged nor stayed open
    ],
  });
  assert.equal(gap.status, 0, gap.stdout);
  assert.doesNotMatch(gap.stdout, /automerge stalled/);
  assert.match(
    gap.stdout,
    /stack 7 held for 3 polls — open layers are not a contiguous run to the top \(positions \[1,3\], size 3\)/,
  );
  const control = runWatch(t, [READY, READY, READY], {
    stack: gapped,
    layers: [
      layerRow(11, 1, { size: 3 }),
      layerRow(13, 2, { size: 3 }),
      layerRow(12, 3, { size: 3 }),
    ],
  });
  assert.equal(control.status, 6, control.stdout);
  assert.match(control.stdout, /automerge stalled/);
  // A list that does not carry the watched PR: the one row this watch can check
  // against its own arguments is absent, so nothing else in the list is evidence.
  const orphan = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: [layerRow(11, 1), layerRow(99, 2)],
  });
  assert.equal(orphan.status, 0, orphan.stdout);
  assert.doesNotMatch(orphan.stdout, /automerge stalled/);
  assert.match(orphan.stdout, /stack 7 held for 3 polls — open layer list unreadable/);
});

test("an unreadable layer list holds fail-closed, under a reason word no human hold uses", (t) => {
  const failed = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: "fail",
  });
  assert.equal(failed.status, 0, failed.stdout);
  assert.doesNotMatch(failed.stdout, /automerge stalled/);
  assert.match(failed.stdout, /stack 7 held for 3 polls — open layer list unreadable/);
  // A client that exits 0 with something that is not a list — the 404 body `gh`
  // prints to STDOUT, measured on the label probe's endpoint.
  const notAList = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: '{"message":"Not Found","status":"404"}\n',
  });
  assert.equal(notAList.status, 0, notAList.stdout);
  assert.match(notAList.stdout, /stack 7 held for 3 polls — open layer list unreadable/);
  // The two words differ, by identity in the LOG: a reader has to be able to
  // tell "somebody is holding this stack" from "this watcher could not see it",
  // because only the first has a person behind it. Neither run may borrow the
  // other's vocabulary.
  assert.doesNotMatch(failed.stdout, /carries opt-out label/);
  const human = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "hold"] }),
  });
  assert.equal(human.status, 0, human.stdout);
  assert.match(human.stdout, /#11 carries opt-out label "hold"/);
  assert.doesNotMatch(human.stdout, /open layer list unreadable/);
});

const HELD_BELOW = twoLayers({ labels: ["claude-approved", "do-not-merge"] });
const CLEAR_BELOW = twoLayers();

test("the held polls bank no stall streak: a release starts the stall's patience over", (t) => {
  // The bottom layer's label comes off mid-watch, and the watched PR's own
  // payload never changes — a sibling's labels are not in this PR's rollup, so
  // nothing here is an actionable diff.
  //
  // Start with two ready polls. At zero, resetting the streak on hold
  // would have no observable effect.
  //
  // And the discriminator is WHICH POLL stalls, not the "9 polls" in the message:
  // a watcher that kept the banked 2 also reaches 9 and also prints "9 polls" —
  // two polls earlier. `prViews` counts the polls, so it separates them.
  const result = runWatch(t, [READY], {
    stack: TOP_OF_TWO,
    layerReads: [CLEAR_BELOW, CLEAR_BELOW, HELD_BELOW, HELD_BELOW, HELD_BELOW, CLEAR_BELOW],
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls/);
  assert.match(result.stdout, /automerge stalled — [^\n]*unmerged for 9 polls/);
  // Fourteen polls: 2 banked, 3 held (the bank zeroed), then the stack of two's
  // 9 fresh ready ones. Twelve would mean the held window banked its
  // predecessors' streak.
  assert.equal(prViews(result), 14, result.ghCalls.join("\n"));
  // And the release is not itself an event — the stall is, nine polls later.
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
});

test("a hold resets the stall latch, so a stack held after an acked stall stalls again", (t) => {
  // The other half of the reset: `stallEmitted`. It only matters once a stall has
  // ALREADY been emitted in this watch, which needs --ack-standing — the first
  // stall spends the ack budget instead of exiting. Then a hold, then a release:
  // the second stall has to speak, or a stack that was briefly held goes quiet
  // for the rest of the watch.
  const result = runWatch(t, [READY], {
    stack: TOP_OF_TWO,
    layerReads: [
      ...times(9, CLEAR_BELOW), // first stall, acked — no exit
      ...times(3, HELD_BELOW), // hold line, and the latch goes back
      CLEAR_BELOW, // …then nine fresh ready polls
    ],
    args: ["--ack-standing", "--budget-polls", "24"],
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(/automerge stalled/g) ?? []).length, 2, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls/);
  assert.equal(prViews(result), 21, result.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
});

// Count polls to avoid racing the clock while the subprocesses start.
// The hold appears on poll three. Four polls allow one hold line and one
// terminal line on budget exhaustion (exit 5), with no terminal event.
const heldToBudget = (polls) => ["--budget-polls", String(polls)];

test("the layer hold adds no exit path: a stack held to the budget still ends on one terminal line", (t) => {
  // Silence is never success (ADR-0087) is enforced here as an invariant of the
  // FILE, not of one repair: every exit prints exactly one `terminal` line. Every
  // branch the sibling-layer hold adds is a LINE, so a watch it holds open ends
  // the only way it can — on the budget — and still on one terminal line.
  const result = runWatch(t, [READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "wip"] }),
    args: heldToBudget(4),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls — #11 carries opt-out label "wip"/);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal budget-expired"]);
  // Many held polls, still one line and still no event.
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /terminal event/);
});

// ---- The watched pull request's OWN opt-out label -------------------------
// The mirror of the block above, and the asymmetry it closes: an opt-out on a
// SIBLING was reported by name, while an opt-out on the WATCHED row made the
// merge condition false and the watcher went quiet — 25 polls of `watching (no
// change)`, measured, which is not neutral silence but an active claim that
// nothing is happening. What these arms pin is that the same hold now says so
// on the same cadence, LINE ONLY, in a sentence that makes no claim about
// layers, and without moving `automergeReady`'s value or reading the sibling
// list.

/** The whole sentence, with the poll count and the label captured. */
const SELF_HOLD_LINE =
  /watch-pr: #12 held for (\d+) polls by its own opt-out label "([^"]+)" — nothing else on this pull request.s own row is holding it, so this is NOT a stall and the loop has no move while that label sits there/;
/** Every self-hold line, as `holds()` is for the sibling-layer line. */
const selfHolds = (stdout) =>
  stdout.match(/held for \d+ polls by its own opt-out label "[^"]+"/g) ?? [];
/** `READY`, plus the opt-out label — the one term between it and a stall. */
const selfHeld = (label = "do-not-merge", override = {}) =>
  payload({
    mss: "CLEAN",
    labels: ["claude-approved", label].sort(),
    checks: [check("check")],
    ...override,
  });
const SELF_HELD = selfHeld();

test("the watched PR's own opt-out label names itself on the STALL_POLLS cadence (AC-1)", (t) => {
  const result = runWatch(t, [SELF_HELD, SELF_HELD, SELF_HELD, SELF_HELD, SELF_HELD, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(selfHolds(result.stdout).length, 1, result.stdout);
  const [, polls, label] = SELF_HOLD_LINE.exec(result.stdout) ?? [];
  assert.equal(polls, "3", result.stdout);
  assert.equal(label, "do-not-merge", result.stdout);
  // …and NOT before the cadence. The threshold needs its own arms: "exactly one
  // line over five polls" is equally true of a branch that fires on poll 1 and
  // latches, so the count alone cannot see the threshold at all.
  const onePoll = runWatch(t, [SELF_HELD, MERGED]);
  assert.equal(onePoll.status, 0, onePoll.stdout);
  assert.deepEqual(selfHolds(onePoll.stdout), [], onePoll.stdout);
  const twoPolls = runWatch(t, [SELF_HELD, SELF_HELD, MERGED]);
  assert.equal(twoPolls.status, 0, twoPolls.stdout);
  assert.deepEqual(selfHolds(twoPolls.stdout), [], twoPolls.stdout);
  // The two silences above are the threshold and not a dead branch: the same
  // fixture ONE poll longer prints. Without this arm both would pass over a
  // deleted `console.log`.
  const threePolls = runWatch(t, [SELF_HELD, SELF_HELD, SELF_HELD, MERGED]);
  assert.equal(selfHolds(threePolls.stdout).length, 1, threePolls.stdout);
});

test("the line is DECLARED only on a settled poll, though the streak spans the window (AC-1)", (t) => {
  // The threshold poll falling INSIDE GitHub's recompute window is what
  // separates `>= STALL_POLLS && settledNow` from two weaker spellings, and no
  // other arm in this file reaches that poll. Both weakenings were measured to
  // survive every other assertion here before this arm existed: dropping
  // `&& settledNow` declares from inside the window at 3 polls, and
  // `=== STALL_POLLS` never declares at all — the one poll whose streak EQUALS
  // the threshold is the unsettled one, so the latch is skipped and the streak
  // walks past it forever.
  const computing = selfHeld("do-not-merge", { mss: "UNKNOWN" });
  const result = runWatch(t, [SELF_HELD, SELF_HELD, computing, SELF_HELD, SELF_HELD, MERGED]);
  assert.equal(result.status, 0, result.stdout);
  // FOUR polls, not three and not none: the streak counted the computing poll
  // (it spans the window, exactly as the stall streak does) while the line
  // waited for the next settled one.
  assert.deepEqual(
    selfHolds(result.stdout),
    ['held for 4 polls by its own opt-out label "do-not-merge"'],
    result.stdout,
  );
  // …and the window was really a window. Without this the arm could be a plain
  // five-poll hold that happens to say 4, which would pin nothing.
  assert.match(
    result.stdout,
    /mergeStateStatus CLEAN -> UNKNOWN \(computing — not an event\)/,
    result.stdout,
  );
});

test("the self-hold is a LINE: no event, no exit path, no layer claim, `automergeReady` unmoved (AC-2, AC-4, AC-6)", (t) => {
  const merged = runWatch(t, [...times(8, SELF_HELD), MERGED]);
  assert.equal(merged.status, 0, merged.stdout);
  assert.equal(selfHolds(merged.stdout).length, 1, merged.stdout);
  assert.deepEqual(terminalLines(merged.stdout), ["watch-pr: #12 terminal merged"]);
  assert.doesNotMatch(merged.stdout, /terminal event/, merged.stdout);
  // It fires unstacked, and every clause in `stack-hold.mjs` takes a LAYER for
  // its subject, so borrowing one would be a false sentence here (AC-4).
  assert.match(merged.stdout, /baseline [^\n]*stack=none/, merged.stdout);
  const line = merged.stdout.split("\n").find((row) => /by its own opt-out label/.test(row));
  assert.doesNotMatch(line, /stack|layer|層/i, line);
  // The three branches `automergeReady` gates stay silent (AC-6).
  assert.doesNotMatch(merged.stdout, /automerge stalled/, merged.stdout);
  assert.doesNotMatch(merged.stdout, /ready to merge|merge blocked by acknowledged/, merged.stdout);
  assert.doesNotMatch(merged.stdout, ABSTAINS, merged.stdout);
  assert.deepEqual(holds(merged.stdout), [], merged.stdout);
  // Held to the budget instead — the only way a watch this branch holds open
  // can end. Still one terminal line, still no event (the invariant the
  // sibling-layer hold is pinned on too).
  const budget = runWatch(t, [SELF_HELD], { args: heldToBudget(4) });
  assert.equal(budget.status, 5, budget.stdout);
  assert.equal(selfHolds(budget.stdout).length, 1, budget.stdout);
  assert.deepEqual(terminalLines(budget.stdout), ["watch-pr: #12 terminal budget-expired"]);
  assert.doesNotMatch(budget.stdout, /terminal event/, budget.stdout);
});

test("one line per EPISODE: a release resets the streak and the latch (AC-3)", (t) => {
  const long = runWatch(t, [...Array.from({ length: 25 }, () => SELF_HELD), MERGED]);
  assert.equal(long.status, 0, long.stdout);
  assert.equal(selfHolds(long.stdout).length, 1, long.stdout);
  // Release, then re-hold. The term broken is the FAILING-CHECK one rather than
  // the label, and that is forced rather than chosen: a label change is
  // actionable and exits the watch, so no single watch can ever see a label go
  // and come back. A PENDING StatusContext row is non-green (so
  // `readyButForOptOut` is false — the reset this arm is about) and not
  // COMPLETED (so it is failing-check SET churn, which is line-only), which is
  // what lets one watch span all three episodes.
  const released = selfHeld("do-not-merge", {
    checks: [check("check"), { context: "buildkite/deploy", state: "PENDING" }],
  });
  const cycle = runWatch(t, [
    SELF_HELD,
    SELF_HELD,
    SELF_HELD,
    SELF_HELD,
    released,
    released,
    released,
    released,
    SELF_HELD,
    SELF_HELD,
    SELF_HELD,
    SELF_HELD,
    MERGED,
  ]);
  assert.equal(cycle.status, 0, cycle.stdout);
  // Two lines, and BOTH say `3 polls`: the second episode counted from zero. A
  // latch that reset while the streak did not would read `7 polls` here, which
  // the length assertion alone cannot see.
  assert.deepEqual(
    selfHolds(cycle.stdout),
    [
      'held for 3 polls by its own opt-out label "do-not-merge"',
      'held for 3 polls by its own opt-out label "do-not-merge"',
    ],
    cycle.stdout,
  );
  // The middle episode really was a release: its four polls printed nothing.
  assert.equal(
    selfHolds(runWatch(t, [released, released, released, released, MERGED]).stdout).length,
    0,
  );
});

test("while anything ELSE also holds, the self-hold stays silent — five arms (AC-5)", (t) => {
  // Each arm is `SELF_HELD` plus exactly ONE override, so the control below —
  // the same five polls with no override at all — IS "that arm with its one
  // factor resolved", for every arm at once. Without it, a dead branch would
  // satisfy all four silences for free.
  const arms = [
    ["a non-CLEAN merge state", { mss: "BLOCKED" }],
    // A PENDING status row rather than a FAILURE check-run: the latter emits
    // `check FAILED`, which is actionable and exits at poll 1, so the arm would
    // be silent because the watch ended rather than because the branch held.
    [
      "a row in the failing-check set",
      { checks: [check("check"), { context: "buildkite/deploy", state: "PENDING" }] },
    ],
    ["a draft", { draft: true }],
    ["a missing approval label", { labels: ["do-not-merge"] }],
    // An empty set also satisfies failingChecks.length === 0. A green
    // status alone leaves no judged check-runs, so the gate would still
    // abstain after label removal. Both hold messages must exclude this case.
    [
      "a head with no judged check-run",
      { checks: [{ context: "buildkite/deploy", state: "SUCCESS" }] },
    ],
  ];
  // The swept set's cardinality, by IDENTITY: emptied, every assertion in the
  // loop runs zero times and this test passes over nothing at all.
  assert.deepEqual(
    arms.map(([what]) => what),
    [
      "a non-CLEAN merge state",
      "a row in the failing-check set",
      "a draft",
      "a missing approval label",
      "a head with no judged check-run",
    ],
  );
  for (const [what, override] of arms) {
    const held = selfHeld("do-not-merge", override);
    const run = runWatch(t, [held, held, held, held, MERGED]);
    assert.deepEqual(selfHolds(run.stdout), [], `${what}\n${run.stdout}`);
  }
  const control = runWatch(t, [SELF_HELD, SELF_HELD, SELF_HELD, SELF_HELD, MERGED]);
  assert.equal(selfHolds(control.stdout).length, 1, control.stdout);
});

test("all three opt-out spellings fire, and the line carries the one actually worn (AC-7)", (t) => {
  const spellings = ["do-not-merge", "hold", "wip"];
  // Identity on the swept set, for the reason the arms above carry one.
  assert.deepEqual(spellings, ["do-not-merge", "hold", "wip"]);
  for (const label of spellings) {
    const held = selfHeld(label);
    const run = runWatch(t, [held, held, held, held, MERGED]);
    assert.equal(run.status, 0, run.stdout);
    assert.equal(selfHolds(run.stdout).length, 1, run.stdout);
    assert.equal(SELF_HOLD_LINE.exec(run.stdout)?.[2], label, run.stdout);
  }
});

test("a self-held layer never reads the sibling list: the check sits outside `automergeReady` (AC-8)", (t) => {
  // The structural exclusion, as a COUNT off the gh log rather than a reading
  // of the source: the self-hold sits before the chain and reads no
  // sibling, while `stackHold` stays behind `automergeReady` and
  // `readyButForAcked`, both of which this very label makes false. So the two can
  // never print together, and the self-held layer spends no `gh` call on the
  // sibling list.
  const result = runWatch(t, [SELF_HELD, SELF_HELD, SELF_HELD, SELF_HELD, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "do-not-merge"] }),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(selfHolds(result.stdout).length, 1, result.stdout);
  assert.deepEqual(holds(result.stdout), [], result.stdout);
  assert.equal(openPullsReads(result), 0, result.ghCalls.join("\n"));
  // Non-vacuity on both halves: the SAME stack and the SAME sibling hold, one
  // label lighter on the watched row, does read the list and does print the
  // layer line — so the zero above is the placement and not an absent fixture.
  const control = runWatch(t, [READY, READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "do-not-merge"] }),
  });
  assert.equal(control.status, 0, control.stdout);
  assert.equal(holds(control.stdout).length, 1, control.stdout);
  assert.ok(openPullsReads(control) > 0, control.ghCalls.join("\n"));
  assert.deepEqual(selfHolds(control.stdout), [], control.stdout);
  // …and the SENTENCE must not out-run what those zero reads can know. This
  // fixture's sibling #11 also holds (it wears the opt-out label too), so a
  // line claiming that everything the merge automation needs is present, or
  // that removing THIS label is what stands between here and a merge, is
  // false: `automerge-stack.mjs` judges every layer and skips while any one of
  // them holds (ADR-0150). The line is scoped to the row it actually read.
  const selfLine = result.stdout.split("\n").find((row) => /by its own opt-out label/.test(row));
  assert.ok(selfLine, result.stdout);
  // The two claims this sentence RETIRED, held as pattern objects that are used
  // BOTH ways below — never hand-copied into a second literal. A pin "proven to
  // fire" against a copy is evidence about the copy: measured here, a typo in
  // the doesNotMatch side alone left this test green while its twin went on
  // passing. One object, two directions, so an edit to it cannot be silent.
  const RETIRED_OVERCLAIMS = [
    /everything else the merge automation needs/,
    /nothing to finish until that label is removed/,
  ];
  // Check both patterns by identity. An empty list would skip every assertion.
  assert.deepEqual(RETIRED_OVERCLAIMS.map(String), [
    String(/everything else the merge automation needs/),
    String(/nothing to finish until that label is removed/),
  ]);
  // The sentence this branch shipped before the claim was scoped — the exact
  // thing a revert would reintroduce.
  const RETIRED_SENTENCE =
    'watch-pr: #12 held for 3 polls by its own opt-out label "do-not-merge" — everything ' +
    "else the merge automation needs is present, so this is NOT a stall and there is " +
    "nothing to finish until that label is removed";
  for (const pattern of RETIRED_OVERCLAIMS) {
    // It fires on the sentence it exists to forbid…
    assert.match(RETIRED_SENTENCE, pattern);
    // …and the SAME object does not fire on the one that ships.
    assert.doesNotMatch(selfLine, pattern, selfLine);
  }
  assert.match(selfLine, /nothing else on this pull request's own row is holding it/, selfLine);
});

// ---- The same stack's layers, judged by their CI --------------------------
// The cheap rule answers draft / opt-out / approval / head SHA — everything
// readable off the open pull request list. The other half of the merge
// condition is the merge gate's own question: one layer can still be running
// E2E while every other layer sits approved and green. So a poll the cheap
// rule cleared asks `layer-checks.mjs` too, off ONE batched GraphQL
// read. These arms pin the watcher's side: the same LINE, on the same cadence,
// naming the same kind of layer — and no new exit path.

const BELOW = 11; // the bottom layer of TOP_OF_TWO's pair
// The three pairs below differ from each other by exactly ONE row's CONCLUSION,
// which is what makes each one the other's positive control. An earlier
// revision's difference was the row's PRESENCE, and a stub that never read
// `conclusion` at all —
// "unfinished row ⇒ pending, two rows ⇒ failing" — passed every arm in this
// section (measured by the step 7 judge).
const greenPair = [
  layerRollup(BELOW, [check("check"), check("db-int")]),
  layerRollup(12, [check("check")]),
];
/** The same pair with the BOTTOM layer's `db-int` still running / red. */
const belowPending = [
  layerRollup(BELOW, [check("check"), check("db-int", "IN_PROGRESS", null)]),
  layerRollup(12, [check("check")]),
];
const belowFailing = [
  layerRollup(BELOW, [check("check"), check("db-int", "COMPLETED", "FAILURE")]),
  layerRollup(12, [check("check")]),
];

test("a sibling layer whose CI is still running suppresses the stall and names the row", (t) => {
  const result = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowPending,
  });
  assert.equal(result.status, 0, result.stdout);
  // Neither the claim nor the recipe: `automerge-stack.mjs` would skip on
  // `layer #11 gate not green`, so handing it out instructs a no-op.
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.doesNotMatch(result.stdout, /mw-automerge-stack 12/);
  assert.match(
    result.stdout,
    /stack 7 held for 3 polls — #11 has checks pending \[db-int\]; a native stack merges whole \(ADR-0150\)/,
  );
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"]);
  // Positive control, one conclusion of difference — and the one control for
  // every hold arm in this file: a readable, wholly clear and green stack stalls.
  const control = runWatch(t, [READY, READY, READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: greenPair,
  });
  assertStalledNotHeld(control);
});

test("a sibling layer whose CI is RED holds under the gate's other word", (t) => {
  const result = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowFailing,
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(result.stdout, /stack 7 held for 3 polls — #11 has failing checks \[db-int\]/);
  assert.equal(holds(result.stdout).length, 1, result.stdout);
});

// The shape ADR-0007 records: a sibling layer whose `mutation` row was
// cancelled by a second run of the same workflow that finished green. The gate
// forgives the fossil, so the layer reads GREEN to both instruments — and
// GitHub's stack merge refuses it on the newest row per required name, which
// left the watcher saying `watching (no change)` for an hour.
const belowFossil = [
  layerRollup(BELOW, [
    check("check"),
    jobRow("mutation", "CANCELLED", 41, { workflow: "Mutation" }),
    jobRow("mutation", "SUCCESS", 42, { workflow: "Mutation" }),
  ]),
  layerRollup(12, [check("check")]),
];
const MAIN_RULES = [
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: { required_status_checks: [{ context: "check" }, { context: "mutation" }] },
  },
];

test("a sibling's forgiven CANCELLED row under a REQUIRED name is a named hold, not `no change`", (t) => {
  const result = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowFossil,
    rules: MAIN_RULES,
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.match(
    result.stdout,
    /stack 7 held for 3 polls — #11 cancelled required row on #11: mutation; a native stack merges whole \(ADR-0150\)/,
  );
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"]);
  // The rules are read ONCE per watch, on the baseline, never per poll.
  assert.equal(result.ghCalls.filter((call) => call.includes("rules/branches/main")).length, 1);
  assert.doesNotMatch(result.stdout, /required contexts of main unreadable/);
  // Positive control A: the ruleset read fails (a 403). The hold has no set to
  // name a row from, the warn line says so, and the watch reads exactly as it
  // did before this kind existed — the fossil is forgiven, the stack stalls.
  const unreadable = runWatch(t, [READY, READY, READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowFossil,
    rules: "fail",
  });
  assert.equal(unreadable.status, 6, unreadable.stdout);
  assert.match(unreadable.stdout, /watch-pr: warn: required contexts of main unreadable/);
  assert.deepEqual(holds(unreadable.stdout), []);
  assert.match(unreadable.stdout, /automerge stalled/);
  // Positive control B: the same rows under a ruleset that does not require
  // `mutation` — that row cannot be what GitHub refuses on.
  const notRequired = runWatch(t, [READY, READY, READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowFossil,
    rules: [
      MAIN_RULES[0],
      { ...MAIN_RULES[1], parameters: { required_status_checks: [{ context: "check" }] } },
    ],
  });
  assert.equal(notRequired.status, 6, notRequired.stdout);
  assert.deepEqual(holds(notRequired.stdout), []);
});

test("a layer that is BOTH held and red reports the label, which is the driver's order", (t) => {
  // `automerge-stack.mjs` walks every layer's labels before it spawns a gate, so
  // the two instruments must agree about a doubly-held layer's reason.
  const result = runWatch(t, [READY, READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "do-not-merge"] }),
    rollups: belowFailing,
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /stack 7 held for 3 polls — #11 carries opt-out label "do-not-merge" \(holds it and every layer above\); a native stack/,
  );
  assert.doesNotMatch(result.stdout, /failing checks/);
  // …and the cheap answer costs no read, which is the placement below.
  assert.equal(rollupReadCount(result), 0, result.ghCalls.join("\n"));
});

/**
 * The batched read's query, verbatim, for the two-layer stack whose
 * only sibling is #11 under `REPO=acme/widgets`. An edit of the query builder
 * that changes this query is red against it.
 */
const QUERY = `query WatchSiblings { repository(owner: "acme", name: "widgets") { l0: pullRequest(number: 11) { number commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { totalCount nodes { ... on CheckRun { name status conclusion detailsUrl checkSuite { workflowRun { workflow { name } } } } ... on StatusContext { context state targetUrl } } } } } } } } } }`;

test("the rollup read is made on the poll the cheap rule cleared, and nowhere else", (t) => {
  // The placement, as a COUNT derived from the gh log rather than a line number.
  const unstacked = runWatch(t, [READY, READY, READY]);
  assert.equal(unstacked.status, 6, unstacked.stdout);
  assert.match(unstacked.stdout, /automerge stalled/);
  assert.equal(rollupReadCount(unstacked), 0, unstacked.ghCalls.join("\n"));
  assert.equal(openPullsReads(unstacked), 0, unstacked.ghCalls.join("\n"));
  const blocked = payload({
    mss: "BLOCKED",
    labels: ["claude-approved"],
    checks: [check("check")],
  });
  const notReady = runWatch(t, [blocked, blocked, blocked, blocked, MERGED], {
    stack: TOP_OF_TWO,
  });
  assert.equal(notReady.status, 0, notReady.stdout);
  assert.equal(rollupReadCount(notReady), 0, notReady.ghCalls.join("\n"));
  assert.equal(openPullsReads(notReady), 0, notReady.ghCalls.join("\n"));
  // Nothing judged: the abstention answers first, nothing to explain yet.
  const previewsOnly = payload({
    mss: "UNSTABLE",
    labels: ["claude-approved"],
    checks: PR2490_PREVIEWS,
  });
  const abstaining = runWatch(t, [previewsOnly, previewsOnly, previewsOnly, previewsOnly, MERGED], {
    stack: TOP_OF_TWO,
  });
  assert.equal(abstaining.status, 0, abstaining.stdout);
  assert.match(abstaining.stdout, ABSTAINS);
  assert.equal(rollupReadCount(abstaining), 0, abstaining.ghCalls.join("\n"));
  assert.equal(openPullsReads(abstaining), 0, abstaining.ghCalls.join("\n"));
  // A layer the CHEAP rule refused costs nothing: `cheap ?? ci` puts the read
  // behind a state, not behind an evaluation order.
  const heldCheap = runWatch(t, [READY, READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers({ labels: ["claude-approved", "hold"] }),
  });
  assert.equal(heldCheap.status, 0, heldCheap.stdout);
  assert.equal(rollupReadCount(heldCheap), 0, heldCheap.ghCalls.join("\n"));
  // …and the eligible poll reads once, beside the layer list.
  const eligible = runWatch(t, [READY, READY, READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: greenPair,
  });
  assert.equal(eligible.status, 6, eligible.stdout);
  assert.equal(rollupReadCount(eligible), 9, eligible.ghCalls.join("\n"));
  assert.equal(openPullsReads(eligible), 9, eligible.ghCalls.join("\n"));
  // …and WHAT that call carries, pinned by IDENTITY rather than by a list of
  // tokens. A list misses the breakage that nobody thought to name, such as
  // dropping ` number` from the selection or swapping the VALUES behind
  // `owner:`/`name:`, and the `gh` stub notices neither: it reads no field of the
  // query.
  //
  // An identity pin has no such frontier: an edit to this query is red, and a
  // deliberate edit updates the pin beside the code it describes. The cost is
  // that this literal must be re-copied when the query legitimately changes,
  // which is the trade a token list keeps failing to make.
  const [call] = eligible.ghCalls.filter((line) => line.includes("query WatchSiblings"));
  const query = call.slice(call.indexOf("query=") + "query=".length);
  assert.equal(
    query,
    QUERY,
    "the batched GraphQL query changed — re-read it, then update this pin",
  );
  assert.ok(!call.includes("--jq"), "raw envelope must reach the reader");
  // The watched pull request is dropped from the QUERY and not merely from the
  // walk. Implied by the identity above, said out loud because it is the one
  // property the self-hold boundary turns on.
  assert.ok(!query.includes("pullRequest(number: 12)"), "the watched PR is in the query");
  // …and the alias is per-INDEX, which ONE sibling cannot show: with a single
  // layer to ask about, a constant `l0` and a computed `l${index}` emit the same
  // string. A three-layer stack separates them, so the property is measured
  // rather than admitted as a residue.
  const three = { number: 7, size: 3, position: 3 };
  const wide = runWatch(t, [READY, READY, READY], {
    stack: three,
    layers: [
      layerRow(11, 1, { size: 3 }),
      layerRow(13, 2, { size: 3 }),
      layerRow(12, 3, { size: 3 }),
    ],
    rollups: [
      layerRollup(11, [check("check")]),
      layerRollup(13, [check("check")]),
      layerRollup(12, [check("check")]),
    ],
  });
  assert.equal(wide.status, 6, wide.stdout);
  const [wideCall] = wide.ghCalls.filter((line) => line.includes("query WatchSiblings"));
  assert.match(wideCall, /l0: pullRequest\(number: 11\) /, wideCall);
  assert.match(wideCall, /l1: pullRequest\(number: 13\) /, wideCall);
});

test("an unreadable rollup holds fail-closed, under a word no other hold uses", (t) => {
  const failed = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: "fail",
  });
  assert.equal(failed.status, 0, failed.stdout);
  assert.doesNotMatch(failed.stdout, /automerge stalled/);
  assert.match(failed.stdout, /stack 7 held for 3 polls — layer check rollups unreadable/);
  // A client that exits 0 with something else — the 404 body `gh` prints.
  const notAList = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: '{"message":"Not Found","status":"404"}\n',
  });
  assert.equal(notAList.status, 0, notAList.stdout);
  assert.match(notAList.stdout, /stack 7 held for 3 polls — layer check rollups unreadable/);
  // THREE observations, three words, pinned pairwise in the LOG: a person
  // holding the stack, a watcher blind to the layer LIST, one blind to its
  // CHECKS. Only the first has a person behind it.
  assert.doesNotMatch(failed.stdout, /open layer list unreadable/);
  assert.doesNotMatch(failed.stdout, /carries opt-out label/);
  const listGone = runWatch(t, [...times(8, READY), MERGED], {
    stack: TOP_OF_TWO,
    layers: "fail",
  });
  assert.equal(listGone.status, 0, listGone.stdout);
  assert.match(listGone.stdout, /stack 7 held for 3 polls — open layer list unreadable/);
  assert.doesNotMatch(listGone.stdout, /layer check rollups unreadable/);
});

test("a hold whose reason CHANGES rings again; one that does not rings once", (t) => {
  // ADR-0087 reaches the latch as well as the branch: a layer that stopped
  // lacking approval and started failing CI is a NEW observation, and a latch
  // keyed only on "still held" reports it as the old one for the whole watch.
  const noApproval = twoLayers({ labels: [] });
  const changed = runWatch(t, [READY, READY, READY, READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layerReads: [noApproval, noApproval, noApproval, twoLayers()],
    rollups: belowPending,
  });
  assert.equal(changed.status, 0, changed.stdout);
  assert.equal(holds(changed.stdout).length, 2, changed.stdout);
  assert.match(changed.stdout, /stack 7 held for 3 polls — #11 lacks claude-approved/);
  assert.match(changed.stdout, /stack 7 held for 3 polls — #11 has checks pending \[db-int\]/);
  assert.doesNotMatch(changed.stdout, /automerge stalled/);
  assert.deepEqual(terminalLines(changed.stdout), ["watch-pr: #12 terminal merged"]);
  // Anti-vacuity: over the same length, an unchanged reason rings exactly once —
  // without it the arm above passes on a watcher that prints every held poll.
  const steady = runWatch(t, [READY, READY, READY, READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowPending,
  });
  assert.equal(steady.status, 0, steady.stdout);
  assert.equal(holds(steady.stdout).length, 1, steady.stdout);
});

test("a hold whose ROWS change but whose class does not still rings exactly once", (t) => {
  // The other half of AC-15. The latch compares the hold's CLASS (`kind`), never
  // the clause it prints, and the clause names the ROWS — which genuinely differ
  // every poll while a sibling's CI spins up. Latch on the clause and every poll
  // resets it, the streak never reaches STALL_POLLS, and the watcher says NOTHING
  // for the whole hold: ADR-0087's ban reached from the other side.
  const names = (...rows) => [
    layerRollup(BELOW, [check("check"), ...rows]),
    layerRollup(12, [check("check")]),
  ];
  // The discriminator is WHICH POLL speaks, never the count: a clause-latched
  // watcher also prints once, three polls later. So the watch ENDS on the third
  // poll's heels. Measured: latch on `reason` and this arm reports `holds = 0`.
  const result = runWatch(t, [READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollupReads: [
      names(check("db-int", "IN_PROGRESS", null)),
      names(check("db-int", "IN_PROGRESS", null), check("review", "QUEUED", null)),
      names(check("review", "IN_PROGRESS", null)),
    ],
  });
  assert.equal(result.status, 0, result.stdout);
  // ONE line, on the third poll, naming the rows THAT poll actually saw.
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls — #11 has checks pending \[review\]/);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal merged"]);
});

test("a released CI hold starts the stall's patience over", (t) => {
  // The hold must arrive with a streak ALREADY BANKED or the reset it pins is a
  // no-op (measured): two ready polls, three held, then release.
  // The discriminator is WHICH POLL stalls — a watcher keeping the banked 2 also
  // reaches 9, two polls earlier — so `prViews` separates them.
  const result = runWatch(t, [READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollupReads: [greenPair, greenPair, belowPending, belowPending, belowPending, greenPair],
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls — #11 has checks pending \[db-int\]/);
  assert.match(result.stdout, /automerge stalled — [^\n]*unmerged for 9 polls/);
  // Fourteen polls: 2 banked, 3 held (the bank zeroed), then 9 fresh ready ones.
  assert.equal(prViews(result), 14, result.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
});

// The stall's patience follows the stack (ADR-0007): the automation judges a
// stack one layer after another, so the watcher waits five polls and two more
// per layer, at most twenty, before it asks a hand to merge what the automation
// is still judging. The layers counted are the stack's size as read with the
// membership: the stack of four below is watched from its third layer with two
// layers still open, so its position would stall on poll 11 and its open
// layers on poll 9.
test("a stack's stall waits two polls per layer past five, and never past twenty", (t) => {
  const partlyLanded = [layerRow(12, 3, { size: 4 }), layerRow(13, 4, { size: 4 })];
  const patience = [
    [{ number: 7, size: 2, position: 2 }, 9],
    [{ number: 7, size: 4, position: 3 }, 13, { layers: partlyLanded }],
    [{ number: 7, size: 50, position: 50 }, 20],
  ];
  for (const [stack, polls, layers = {}] of patience) {
    const { size } = stack;
    // One poll short of the patience the watch says nothing and ends on its
    // budget: on the stack of four that is 330 to 360 seconds standing ready,
    // past the 252 the automation was measured still judging one.
    const early = runWatch(t, [READY], {
      stack,
      ...layers,
      args: ["--budget-polls", String(polls - 1)],
    });
    assert.equal(early.status, 5, `size ${size}: ${early.stdout}`);
    assert.doesNotMatch(early.stdout, /automerge stalled|mw-automerge-stack|gh pr merge/);
    const stalled = runWatch(t, [READY], { stack, ...layers });
    assert.equal(stalled.status, 6, `size ${size}: ${stalled.stdout}`);
    assert.match(
      stalled.stdout,
      new RegExp(
        `automerge stalled — [^\\n]*unmerged for ${polls} polls; stacked: merge via \`pnpm exec mw-automerge-stack 12\``,
      ),
    );
    assert.equal(prViews(stalled), polls, `size ${size}: ${stalled.ghCalls.join("\n")}`);
  }
});

// A layer turning ready is the stack merge's cue on either watch: the settled
// change is a line, and what ends a representative's watch is the whole stack
// standing ready for its patience — nine polls for a stack of two.
const LAYER_WAITING = payload({
  mss: "BLOCKED",
  labels: ["claude-approved"],
  checks: [check("check"), check("e2e", "IN_PROGRESS", null)],
});
const LAYER_TURNED_READY =
  /^watch-pr: #12 mergeStateStatus BLOCKED -> CLEAN \(claude-approved\+all judged checks green — the merge automation's turn, not an event\)$/m;

test("a stacked layer turning ready wakes neither watch; the representative stalls on the ninth ready poll", (t) => {
  const follower = runWatch(t, [LAYER_WAITING, READY, MERGED], {
    args: ["--layer-only"],
    stack: TOP_OF_TWO,
  });
  assert.equal(follower.status, 0, follower.stdout);
  assert.match(follower.stdout, LAYER_TURNED_READY);
  assert.deepEqual(terminalLines(follower.stdout), ["watch-pr: #12 terminal merged"]);
  // A follower makes no stall claim however long its own row stands ready:
  // ten polls, one past the representative's patience, end on the budget.
  const waiting = runWatch(t, [READY], {
    args: ["--layer-only", "--budget-polls", "10"],
    stack: TOP_OF_TWO,
  });
  assert.equal(waiting.status, 5, waiting.stdout);
  assert.doesNotMatch(waiting.stdout, /automerge stalled|mw-automerge-stack|gh pr merge|held for/);
  const representative = runWatch(t, [LAYER_WAITING, READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: greenPair,
  });
  assert.equal(representative.status, 6, representative.stdout);
  assert.match(representative.stdout, LAYER_TURNED_READY);
  assert.match(
    representative.stdout,
    /automerge stalled — [^\n]*unmerged for 9 polls; stacked: merge via `pnpm exec mw-automerge-stack 12`/,
  );
  assert.equal(prViews(representative), 10, representative.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(representative.stdout), ["watch-pr: #12 terminal event"]);
});

test("the CI hold adds no exit path: held to the budget, still one terminal line", (t) => {
  const result = runWatch(t, [READY], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: belowFailing,
    args: heldToBudget(4),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls — #11 has failing checks \[db-int\]/);
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal budget-expired"]);
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /terminal event/);
});

test("no sibling-hold line ever names the WATCHED pull request as the holder", (t) => {
  // The self-hold boundary, made mechanical: the self-hold line holds the
  // watched row's own reasons, and every sibling-hold line names a SIBLING by
  // its number. The
  // WATCHED layer's own rollup is red while its own row stays CLEAN + approved
  // + green (the poll payload and the rollup fixture are independent). Delete
  // the `watchedPr` skip and this run prints `#12 has failing checks [db-int]`
  // — measured. The rule itself is `stack-hold` and `layer-checks`'s.
  const run = runWatch(t, [READY, READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: twoLayers(),
    rollups: [
      layerRollup(BELOW, [check("check"), check("db-int")]),
      layerRollup(12, [check("check"), check("db-int", "COMPLETED", "FAILURE")]),
    ],
  });
  assert.ok(run.stdout.includes("watch-pr: #12 "), run.stdout);
  assert.equal(run.stdout.match(/held for \d+ polls — #12 /g), null, run.stdout);
  // And where the WATCHED pull request wears the opt-out itself, nothing here
  // reads and no sibling-hold words appear — that line is the self-hold's.
  const selfHeldPayload = payload({
    mss: "CLEAN",
    labels: ["claude-approved", "do-not-merge"],
    checks: [check("check")],
  });
  const own = runWatch(
    t,
    [selfHeldPayload, selfHeldPayload, selfHeldPayload, selfHeldPayload, MERGED],
    { stack: TOP_OF_TWO },
  );
  assert.equal(own.status, 0, own.stdout);
  assert.equal(rollupReadCount(own), 0, own.ghCalls.join("\n"));
  for (const word of ["layer check rollups unreadable", "has failing checks", "has checks pending"])
    assert.ok(!own.stdout.includes(word), `${word} leaked onto the watched PR`);
});

// ---- Ready but for the acknowledged set, on a STACK -----------------------
// The watched layer's own row can be "green but for the acknowledged names"
// while a sibling is still running or red under another name, and a native
// stack merges whole (ADR-0150). So the readiness event asks the two sibling
// rules at the same place the stall does — the cheap rule unchanged, the CI rule
// forgiving a sibling's COMPLETED red by NAME when the name is acknowledged —
// and holds, line-only, on the same cadence, until every open layer reads the
// same modulo those names. The stall branch passes no set: the gate forgives
// nothing by name, and neither does the branch that recites its verdict.

const READY_LINE = /merge blocked by acknowledged standing checks/g;
const readyLines = (stdout) => stdout.match(READY_LINE) ?? [];
const ACK = ["--ack-standing"];
/** The watched layer at the BOTTOM of two, the sibling #13 above it. */
const BOTTOM_OF_TWO = { number: 7, size: 2, position: 1 };
const ABOVE = 13;
const withAbove = (above = {}) => [layerRow(12, 1), layerRow(ABOVE, 2, above)];
const ackedOwn = (vrt) =>
  payload({
    labels: ["claude-approved"],
    checks: [check("sbom-scan", "COMPLETED", "FAILURE"), vrt],
  });
const OWN_PENDING = ackedOwn(check("vrt", "IN_PROGRESS", null));
const OWN_SETTLED = ackedOwn(check("vrt"));
/** The sibling wearing the same acknowledged red, with `vrt` in the given state. */
const siblingWith = (...rows) => [
  layerRollup(ABOVE, [check("sbom-scan", "COMPLETED", "FAILURE"), ...rows]),
];
const SIBLING_PENDING = siblingWith(check("vrt", "IN_PROGRESS", null));
const SIBLING_SETTLED = siblingWith(check("vrt"));

test("AC-10/AC-14: a sibling still pending holds line-only; its settle is the event, read every eligible poll", (t) => {
  const result = runWatch(t, [OWN_PENDING, OWN_SETTLED, OWN_SETTLED, OWN_SETTLED, OWN_SETTLED], {
    args: ACK,
    stack: BOTTOM_OF_TWO,
    layers: withAbove(),
    rollupReads: [SIBLING_PENDING, SIBLING_PENDING, SIBLING_PENDING, SIBLING_SETTLED],
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /stack 7 held for 3 polls — #13 has checks pending \[vrt\]; a native stack merges whole/,
  );
  assert.equal(holds(result.stdout).length, 1, result.stdout);
  assert.equal(readyLines(result.stdout).length, 1, result.stdout);
  assert.match(
    result.stdout,
    /acknowledged standing checks \[sbom-scan\] — BLOCKED\+claude-approved\+every other judged check green on aaaaaaa; keep the PR open and recover the failed checks — DELIVERY\.md Gate 2; stacked: every open layer reads the same modulo \[sbom-scan\]\n/,
  );
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  // The placement: no read on the baseline (own row still pending), one per eligible
  // poll after — polls 2–5, the fourth read being the one that settled.
  assert.equal(openPullsReads(result), 4, result.ghCalls.join("\n"));
  assert.equal(rollupReadCount(result), 4, result.ghCalls.join("\n"));
  assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
});

test("AC-11: a sibling red under a name the set does not hold keeps holding", (t) => {
  const result = runWatch(t, [OWN_PENDING, OWN_SETTLED], {
    args: [...ACK, "--budget-polls", "5"],
    stack: BOTTOM_OF_TWO,
    layers: withAbove(),
    rollups: siblingWith(check("vrt"), check("lint", "COMPLETED", "FAILURE")),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls — #13 has failing checks \[lint\]/);
  assert.deepEqual(readyLines(result.stdout), []);
});

test("AC-12: a cheap hold holds as before", (t) => {
  // One arm: the clauses are `stackHoldReason`'s, shared with the stall branch.
  const result = runWatch(t, [OWN_PENDING, OWN_SETTLED], {
    args: [...ACK, "--budget-polls", "5"],
    stack: BOTTOM_OF_TWO,
    layers: withAbove({ labels: [] }),
    rollups: SIBLING_SETTLED,
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /held for 3 polls — #13 lacks claude-approved/);
  assert.deepEqual(readyLines(result.stdout), []);
  // The cheap answer costs no rollup read, the driver's order.
  assert.equal(rollupReadCount(result), 0, result.ghCalls.join("\n"));
});

test("AC-13: an unreadable rollup holds fail-closed under its own word", (t) => {
  const rollupsGone = runWatch(t, [OWN_PENDING, OWN_SETTLED], {
    args: [...ACK, "--budget-polls", "5"],
    stack: BOTTOM_OF_TWO,
    layers: withAbove(),
    rollups: "fail",
  });
  assert.equal(rollupsGone.status, 5, rollupsGone.stdout);
  assert.match(rollupsGone.stdout, /stack 7 held for 3 polls — layer check rollups unreadable/);
  assert.deepEqual(readyLines(rollupsGone.stdout), []);
});

test("AC-14: the placement — zero reads while the own row is not ready, one on an acknowledged baseline", (t) => {
  // A new red the set does not hold: never eligible, never read.
  const unheld = runWatch(t, [OWN_PENDING, ackedOwn(check("vrt", "COMPLETED", "FAILURE"))], {
    args: ACK,
    stack: BOTTOM_OF_TWO,
    layers: withAbove(),
    rollups: SIBLING_SETTLED,
  });
  assert.equal(unheld.status, 6, unheld.stdout);
  assert.match(unheld.stdout, /check FAILED: vrt/);
  assert.equal(openPullsReads(unheld), 0, unheld.ghCalls.join("\n"));
  assert.equal(rollupReadCount(unheld), 0, unheld.ghCalls.join("\n"));
  // Already standing at baseline: the line prints there, the latch holds, and
  // the steady state reads nothing further.
  const standing = runWatch(t, [OWN_SETTLED], {
    args: [...ACK, "--budget-polls", "4"],
    stack: BOTTOM_OF_TWO,
    layers: withAbove(),
    rollups: SIBLING_SETTLED,
  });
  assert.equal(standing.status, 5, standing.stdout);
  assert.equal(readyLines(standing.stdout).length, 1, standing.stdout);
  assert.match(standing.stdout, /stacked: every open layer reads the same modulo \[sbom-scan\]/);
  assert.equal(openPullsReads(standing), 1, standing.ghCalls.join("\n"));
  assert.equal(rollupReadCount(standing), 1, standing.ghCalls.join("\n"));
});

test("AC-15: the stall branch passes no set — an acknowledged name red on a sibling still holds the stall", (t) => {
  // The own row's `sbom-scan` is acknowledged at baseline and re-runs green;
  // the sibling keeps it red. `automergeReady` asks the gate's own question,
  // which forgives nothing by name.
  const own = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: [check("sbom-scan")] });
  const result = runWatch(t, [{ ...OWN_SETTLED, mergeStateStatus: "CLEAN" }, own, own, own], {
    args: [...ACK, "--budget-polls", "9"],
    stack: BOTTOM_OF_TWO,
    layers: withAbove(),
    rollups: SIBLING_SETTLED,
  });
  assert.equal(result.status, 5, result.stdout);
  assert.match(result.stdout, /stack 7 held for 3 polls — #13 has failing checks \[sbom-scan\]/);
  assert.doesNotMatch(result.stdout, /automerge stalled/);
  // …and the ready line fired once, on the baseline, before the re-run.
  assert.equal(readyLines(result.stdout).length, 1, result.stdout);
});

const RECEIPT_READY = payload({
  mss: "CLEAN",
  labels: ["claude-approved"],
  checks: [check("review"), check("check")],
});
// The other refusals of the admission are review-reuse.test.mjs's.
test("native base evidence blocks watcher readiness and manual merge advice", (t) => {
  const result = runWatch(t, [RECEIPT_READY], {
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ state: "base" }) },
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /review blocked: [^\n]*review receipt does not match current PR\/base\/diff/,
  );
  assert.doesNotMatch(
    result.stdout,
    /automerge stalled|ready to merge|merge blocked by acknowledged|gh pr merge/,
  );
});
// The receipt is read where a line would vouch for the approval: on an
// unstacked pull request that is the stall, on its seventh ready poll. A
// pending answer is not kept, so the next ready poll reads it again.
const STALL_POLL = 7;
test("native pending waits, and valid current evidence recovers with a pinned merge recipe", (t) => {
  const result = runWatch(t, Array(5).fill(RECEIPT_READY), {
    env: {
      REVIEW_TEST_OPTIONS: JSON.stringify({
        states: [...times(STALL_POLL, "pending"), "pass"],
      }),
    },
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(/review pending:/g) ?? []).length, 1, result.stdout);
  assert.match(result.stdout, /automerge stalled — [^\n]*unmerged for 8 polls/);
  assert.match(
    result.stdout,
    new RegExp(`gh pr merge 12 --squash --match-head-commit ${"a".repeat(40)}`),
  );
});
// GitHub answered the admission's pull request read with a 503 — a read that
// failed this poll, never a blocked review.
const TRANSIENT_LINE =
  /watch-pr: #12 error: review admission: GitHub answered 503 for repos\/[^/ ]+\/[^/ ]+\/pulls\/12\n/g;
const admissionStates = (...states) => ({
  env: { REVIEW_TEST_OPTIONS: JSON.stringify({ states }) },
});
test("one poll's 503 inside the admission is a named read failure, and the next poll admits", (t) => {
  const result = runWatch(
    t,
    Array(6).fill(RECEIPT_READY),
    admissionStates(...times(STALL_POLL, "unavailable"), "pass"),
  );
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(TRANSIENT_LINE) ?? []).length, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /review blocked|review pending|unreadable/);
  // The watch went on past the failed poll to the admitted state's own event.
  assert.match(
    result.stdout,
    new RegExp(`gh pr merge 12 --squash --match-head-commit ${"a".repeat(40)}`),
  );
});
test("the same 503 on K consecutive polls ends the watch through exit 4, though every snapshot read", (t) => {
  const result = runWatch(t, Array(6).fill(RECEIPT_READY), {
    args: ["--max-consecutive-errors", "3"],
    ...admissionStates("unavailable"),
  });
  // The stall's poll and the two after it each asked once.
  assert.equal(prViews(result), STALL_POLL + 2, result.ghCalls.join("\n"));
  assert.equal(result.status, 4, result.stdout);
  assert.equal((result.stdout.match(TRANSIENT_LINE) ?? []).length, 3, result.stdout);
  const terminals = terminalLines(result.stdout);
  assert.equal(terminals.length, 1, result.stdout);
  assert.match(
    terminals[0],
    /^watch-pr: #12 terminal error \(3 consecutive poll failures: review admission: GitHub answered 503 for repos\/[^/ ]+\/[^/ ]+\/pulls\/12\)$/,
  );
  assert.doesNotMatch(
    result.stdout,
    /review blocked|ready to merge|merge blocked by acknowledged|automerge stalled|gh pr merge/,
  );
  // A poll that read everything puts the count back to zero: two failures, one
  // poll whose admission answered (pending, so the stall waits on), then three
  // more are needed.
  const reset = runWatch(t, Array(8).fill(RECEIPT_READY), {
    args: ["--max-consecutive-errors", "3"],
    ...admissionStates(
      ...times(STALL_POLL - 1, "pass"),
      "unavailable",
      "unavailable",
      "pending",
      "unavailable",
    ),
  });
  assert.equal(reset.status, 4, reset.stdout);
  assert.equal((reset.stdout.match(TRANSIENT_LINE) ?? []).length, 5, reset.stdout);
});
test("a 404 inside the admission is still a blocked review and its event", (t) => {
  const result = runWatch(t, [RECEIPT_READY], admissionStates("notfound"));
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 review blocked: GitHub answered 404 for repos\/[^/ ]+\/[^/ ]+\/pulls\/12\n/,
  );
  assert.doesNotMatch(result.stdout, /error: review admission/);
});
test("another event on the poll whose admission failed transiently is still that poll's event", (t) => {
  // A label that leaves approval and every check as they were arrives on the
  // stall's poll, whose admission GitHub failed to answer.
  const relabelled = payload({
    mss: "CLEAN",
    labels: ["claude-approved", "infra"],
    checks: [check("review"), check("check")],
  });
  const result = runWatch(
    t,
    [...times(STALL_POLL - 1, RECEIPT_READY), relabelled],
    admissionStates("unavailable"),
  );
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 labels \[claude-approved\] -> \[claude-approved,infra\]/,
  );
  assert.equal((result.stdout.match(TRANSIENT_LINE) ?? []).length, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /review blocked/);
});
test("a probe whose last poll meets the 503 prints the failure and ends on its budget", (t) => {
  const result = runWatch(t, [RECEIPT_READY], {
    args: ["--budget-polls", String(STALL_POLL)],
    ...admissionStates("unavailable"),
  });
  assert.equal(result.status, 5, result.stdout);
  assert.equal((result.stdout.match(TRANSIENT_LINE) ?? []).length, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /review blocked|ready to merge|merge blocked by acknowledged/);
});
test("a sibling layer's 503 is counted the same way, not reported as a sibling review hold", (t) => {
  // A layer nobody could read must not let the stall's patience run out
  // underneath it.
  const result = runWatch(t, Array(8).fill(RECEIPT_READY), {
    args: ["--max-consecutive-errors", "5"],
    stack: { number: 900, size: 2, position: 2 },
    layers: [
      layerRow(11, 1, { stackNumber: 900, size: 2 }),
      layerRow(12, 2, { stackNumber: 900, size: 2 }),
    ],
    env: {
      REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, state: "unavailable" }),
    },
  });
  assert.equal(result.status, 4, result.stdout);
  assert.equal(
    (
      result.stdout.match(
        /watch-pr: #12 error: review admission: layer #11 GitHub answered 503 for repos\/[^/ ]+\/[^/ ]+\/pulls\/11\n/g,
      ) ?? []
    ).length,
    5,
    result.stdout,
  );
  assert.match(
    result.stdout,
    /terminal error \(5 consecutive poll failures: review admission: layer #11 /,
  );
  assert.doesNotMatch(
    result.stdout,
    /sibling review blocked|review blocked|ready to merge|merge blocked by acknowledged|gh pr merge|automerge stalled|mw-automerge-stack|held for/,
  );
});
test("a 503 between two polls of one acknowledged standing state reports that state once", (t) => {
  // An acknowledged refusal: the same evidence after the failed read is not news.
  const refused = runWatch(t, Array(5).fill(RECEIPT_READY), {
    args: ["--ack-standing", "--budget-polls", "10"],
    ...admissionStates(...times(STALL_POLL - 1, "pass"), "unavailable", "failed"),
  });
  assert.equal(refused.status, 5, refused.stdout);
  assert.equal((refused.stdout.match(/review blocked:/g) ?? []).length, 1, refused.stdout);
  assert.equal((refused.stdout.match(TRANSIENT_LINE) ?? []).length, 1, refused.stdout);
  // A pending review is not announced a second time either.
  const pending = runWatch(t, Array(5).fill(RECEIPT_READY), {
    args: ["--budget-polls", "9"],
    ...admissionStates(...times(STALL_POLL - 1, "pass"), "pending", "unavailable", "pending"),
  });
  assert.equal(pending.status, 5, pending.stdout);
  assert.equal((pending.stdout.match(/review pending:/g) ?? []).length, 1, pending.stdout);
  // An acknowledged stall: the failed read neither restarts its patience nor
  // declares it again.
  const stalled = runWatch(t, Array(16).fill(RECEIPT_READY), {
    args: ["--ack-standing", "--budget-polls", "16"],
    ...admissionStates(...times(STALL_POLL - 1, "pass"), "unavailable", "pass"),
  });
  assert.equal(stalled.status, 5, stalled.stdout);
  assert.equal((stalled.stdout.match(/automerge stalled/g) ?? []).length, 1, stalled.stdout);
  assert.equal((stalled.stdout.match(TRANSIENT_LINE) ?? []).length, 1, stalled.stdout);
  // Readiness but for an acknowledged red check, standing when the watch
  // starts: the failed read does not make it a transition.
  const ackedReady = payload({
    labels: ["claude-approved"],
    checks: [check("review"), check("sbom-scan", "COMPLETED", "FAILURE")],
  });
  const ready = runWatch(t, Array(5).fill(ackedReady), {
    args: ["--ack-standing", "--budget-polls", "5"],
    ...admissionStates("pass", "unavailable", "pass"),
  });
  assert.equal(ready.status, 5, ready.stdout);
  assert.equal(
    (ready.stdout.match(/merge blocked by acknowledged standing checks/g) ?? []).length,
    1,
    ready.stdout,
  );
  // The opt-out hold's patience counts the polls that read approval, and only
  // those: three of them, with the failed read between, still make the line.
  const held = runWatch(t, [SELF_HELD, SELF_HELD, SELF_HELD, SELF_HELD, MERGED], {
    ...admissionStates("pass", "unavailable", "pass"),
  });
  assert.equal(held.status, 0, held.stdout);
  assert.deepEqual(
    selfHolds(held.stdout),
    ['held for 3 polls by its own opt-out label "do-not-merge"'],
    held.stdout,
  );
  // The same on a stack, where the read that failed is a sibling layer's: an
  // acknowledged sibling hold is not reported again.
  // The stack of two stalls on its ninth ready poll.
  const sibling = runWatch(t, Array(6).fill(RECEIPT_READY), {
    args: ["--ack-standing", "--budget-polls", "13"],
    stack: { number: 900, size: 2, position: 2 },
    layers: [
      layerRow(11, 1, { stackNumber: 900, size: 2 }),
      layerRow(12, 2, { stackNumber: 900, size: 2 }),
    ],
    env: {
      REVIEW_TEST_OPTIONS: JSON.stringify({
        pr: 11,
        states: [...times(8, "pass"), "unavailable", "changes"],
      }),
    },
  });
  assert.equal(sibling.status, 5, sibling.stdout);
  assert.equal(
    (sibling.stdout.match(/sibling review blocked: layer #11/g) ?? []).length,
    1,
    sibling.stdout,
  );
});
// The fourth place that asks: a red `claude-approved` status on the head, on
// its third poll.
const RED_STATUS = payload({
  checks: [check("check"), { context: "claude-approved", state: "FAILURE" }],
});
test("a 503 inside the admission that a red approval status asks for is a failed read and no event, and the next poll asks again", (t) => {
  const result = runWatch(
    t,
    [RED_STATUS],
    admissionStates("pass", "pass", "unavailable", "failed"),
  );
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(TRANSIENT_LINE) ?? []).length, 1, result.stdout);
  // Poll 3 reports nothing; poll 4 reads the review and reports it.
  assert.equal(prViews(result), 4, result.ghCalls.join("\n"));
  assert.equal((result.stdout.match(/review blocked: /g) ?? []).length, 1, result.stdout);
  // A review that stays unreadable ends the watch as any other failed read does.
  const dead = runWatch(t, [RED_STATUS], {
    args: ["--max-consecutive-errors", "3"],
    ...admissionStates("unavailable"),
  });
  assert.equal(dead.status, 4, dead.stdout);
  assert.equal(prViews(dead), 5, dead.ghCalls.join("\n"));
  assert.doesNotMatch(dead.stdout, /review blocked|terminal event/);
});
test("a follower asks about a red approval status on its own layer, and about no sibling", (t) => {
  const result = runWatch(t, [RED_STATUS], {
    args: ["--layer-only"],
    stack: { number: 7, position: 1, size: 2 },
    ...admissionStates("changes"),
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(
    result.stdout,
    /watch-pr: #12 review completed WITHOUT claude-approved — approval withheld, read the review comment \(run 30, attempt 1\)\n/,
  );
  assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
  assert.deepEqual([...new Set(result.nativeReads.map((row) => row.pr))], [12]);
});
test("a PR that merged between snapshot and admission prints closed once and raises no event", (t) => {
  const result = runWatch(t, Array(5).fill(RECEIPT_READY), {
    args: ["--budget-polls", "8"],
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ state: "merged" }) },
  });
  assert.equal(result.status, 5, result.stdout);
  assert.equal((result.stdout.match(/review closed:/g) ?? []).length, 1);
  assert.match(result.stdout, /review closed: PR #12 is merged/);
  assert.doesNotMatch(
    result.stdout,
    /review blocked:|automerge stalled|ready to merge|merge blocked by acknowledged|gh pr merge/,
  );
});
test("a PR that merges partway through the admission prints closed, not blocked, and the watch ends merged", (t) => {
  const result = runWatch(t, [...times(STALL_POLL, RECEIPT_READY), MERGED], {
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ state: "landing" }) },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal((result.stdout.match(/review closed: PR #12 is merged/g) ?? []).length, 1);
  assert.doesNotMatch(result.stdout, /review blocked:/);
  assert.match(result.stdout, /terminal merged/);
});
test("a merged sibling layer is reported closed, not blocked, without an event", (t) => {
  const result = runWatch(t, Array(5).fill(RECEIPT_READY), {
    args: ["--budget-polls", "12"],
    stack: { number: 900, size: 2, position: 2 },
    layers: [
      layerRow(11, 1, { stackNumber: 900, size: 2 }),
      layerRow(12, 2, { stackNumber: 900, size: 2 }),
    ],
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, state: "merged" }) },
  });
  assert.equal(result.status, 5, result.stdout);
  assert.equal((result.stdout.match(/sibling review closed: layer #11/g) ?? []).length, 1);
  assert.doesNotMatch(
    result.stdout,
    /review blocked:|automerge stalled|ready to merge|merge blocked by acknowledged|gh pr merge/,
  );
});
test("invalid lower-layer receipt prevents sibling ready and stall claims", (t) => {
  const result = runWatch(t, [RECEIPT_READY], {
    stack: { number: 900, size: 2, position: 2 },
    layers: [
      layerRow(11, 1, { stackNumber: 900, size: 2 }),
      layerRow(12, 2, { stackNumber: 900, size: 2 }),
    ],
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, state: "changes" }) },
  });
  assert.equal(result.status, 6, result.stdout);
  assert.match(result.stdout, /sibling review blocked: layer #11/);
  assert.doesNotMatch(
    result.stdout,
    /automerge stalled|ready to merge|merge blocked by acknowledged|gh pr merge/,
  );
});
test("a sibling's refusal is kept until that layer's head moves, then read again", (t) => {
  const layers = (sha) => [
    layerRow(11, 1, { stackNumber: 900, size: 2, sha }),
    layerRow(12, 2, { stackNumber: 900, size: 2 }),
  ];
  // The stack of two stalls on its ninth ready poll; the refusal is
  // acknowledged, holds the stack, and is not read again while #11's head
  // stands. From the thirteenth layer read #11 has a new head: the stall's
  // patience starts over, and the second refusal ends the watch.
  const result = runWatch(t, [RECEIPT_READY], {
    args: ["--ack-standing", "--budget-polls", "40"],
    stack: { number: 900, size: 2, position: 2 },
    layerReads: [...times(12, layers()), layers("b".repeat(40))],
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, state: "changes" }) },
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal(
    (result.stdout.match(/sibling review blocked: layer #11/g) ?? []).length,
    2,
    result.stdout,
  );
  assert.equal(
    result.nativeReads.filter(
      (row) => row.pr === 11 && row.path.endsWith("/actions/workflows/claude-review.yml"),
    ).length,
    2,
  );
  assert.equal(prViews(result), 21, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /automerge stalled|mw-automerge-stack|gh pr merge/);
});
test("a sibling whose review is still pending at the stall holds the stack recipe without an event", (t) => {
  const result = runWatch(t, [RECEIPT_READY], {
    args: ["--budget-polls", "12"],
    stack: { number: 900, size: 2, position: 2 },
    layers: [
      layerRow(11, 1, { stackNumber: 900, size: 2 }),
      layerRow(12, 2, { stackNumber: 900, size: 2 }),
    ],
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, state: "pending" }) },
  });
  assert.equal(result.status, 5, result.stdout);
  assert.equal((result.stdout.match(/sibling review pending: layer #11/g) ?? []).length, 1);
  assert.doesNotMatch(result.stdout, /automerge stalled|mw-automerge-stack|gh pr merge/);
});
// An acknowledged watch takes the first refusal that it reports as the one the
// driver already knows. A refusal of a review that the same watch read as
// running ended during this watch, so it is an event (ADR-0087).
test("an acknowledged watch exits when its own review, read as running at the stall, ends without a verdict", (t) => {
  // Labelled and green: the stall's poll asks, the review still runs, and the
  // next ready poll reads its end.
  const result = runWatch(t, [RECEIPT_READY], {
    args: ["--ack-standing", "--budget-polls", "12"],
    env: {
      REVIEW_TEST_OPTIONS: JSON.stringify({ states: [...times(STALL_POLL, "pending"), "failed"] }),
    },
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(/review pending:/g) ?? []).length, 1, result.stdout);
  assert.equal((result.stdout.match(/#12 review blocked:/g) ?? []).length, 1, result.stdout);
  assert.equal(prViews(result), STALL_POLL + 1, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /automerge stalled|ready to merge|gh pr merge/);
});
test("an acknowledged watch exits when a sibling's review, read as running at the stall, withholds its approval", (t) => {
  // The stack of two stalls on its ninth ready poll, where the review of #11
  // still runs. The tenth poll reads its verdict.
  const result = runWatch(t, [RECEIPT_READY], {
    args: ["--ack-standing", "--budget-polls", "14"],
    stack: { number: 900, size: 2, position: 2 },
    layers: [
      layerRow(11, 1, { stackNumber: 900, size: 2 }),
      layerRow(12, 2, { stackNumber: 900, size: 2 }),
    ],
    env: {
      REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, states: [...times(9, "pending"), "changes"] }),
    },
  });
  assert.equal(result.status, 6, result.stdout);
  assert.equal((result.stdout.match(/sibling review pending: layer #11/g) ?? []).length, 1);
  assert.equal((result.stdout.match(/sibling review blocked: layer #11/g) ?? []).length, 1);
  assert.equal(prViews(result), 10, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /automerge stalled|mw-automerge-stack|gh pr merge/);
});
test("a sibling reviewed again on the same head is read again", (t) => {
  const layers = (labels) => [
    layerRow(11, 1, { stackNumber: 900, size: 2, labels }),
    layerRow(12, 2, { stackNumber: 900, size: 2 }),
  ];
  // #11 is refused at the ninth poll, loses its label on the thirteenth, gets it
  // back with a passing receipt on the same head, and the stall's patience then
  // runs again to an admitted stall.
  const result = runWatch(t, [RECEIPT_READY], {
    args: ["--ack-standing", "--budget-polls", "24"],
    stack: { number: 900, size: 2, position: 2 },
    layerReads: [
      ...times(12, layers(["claude-approved"])),
      layers([]),
      layers(["claude-approved"]),
    ],
    env: {
      REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 11, states: [...times(9, "changes"), "pass"] }),
    },
  });
  assert.equal(result.status, 5, result.stdout);
  assert.equal((result.stdout.match(/sibling review blocked: layer #11/g) ?? []).length, 1);
  assert.equal(
    result.nativeReads.filter(
      (row) => row.pr === 11 && row.path.endsWith("/actions/workflows/claude-review.yml"),
    ).length,
    2,
  );
  assert.match(result.stdout, /automerge stalled — [^\n]*mw-automerge-stack 12/);
});
test("an unknown evaluated head never produces a merge recipe", (t) => {
  const result = runWatch(t, [{ ...RECEIPT_READY, headRefOid: null }]);
  assert.equal(result.status, 6, result.stdout);
  assert.doesNotMatch(result.stdout, /gh pr merge/);
});

// One full-stack representative plus own-layer followers: the CLI performs the
// real admission, with the existing transport counting its JSON/diff/downloads.
const roleGreen = payload({ mss: "CLEAN", labels: ["claude-approved"], checks: [check("check")] });
const roleLayers = Array.from({ length: 7 }, (_, i) => layerRow(12 + i, i + 1, { size: 7 }));
const roleArgs = ["--ack-standing", "--budget-polls", "3"];
const counts = (result) =>
  Object.fromEntries(
    ["json", "diff", "download"].map((kind) => [
      kind,
      result.nativeReads.filter((row) => row.kind === kind).length,
    ]),
  );

test("no role reads a receipt before the stall; the representative reads every layer's once at it", (t) => {
  const totals = { json: 0, diff: 0, download: 0 };
  let wrappers = 0;
  for (let i = 0; i < 7; i += 1) {
    const follower = i > 0;
    const result = runWatch(t, [roleGreen], {
      pr: 12 + i,
      args: [...roleArgs, ...(follower ? ["--layer-only"] : [])],
      stack: { number: 7, position: i + 1, size: 7 },
      layers: roleLayers,
    });
    assert.equal(result.status, 5, result.stdout + result.stderr);
    for (const [kind, count] of Object.entries(counts(result))) totals[kind] += count;
    wrappers += result.ghCalls.length;
    if (follower) {
      assert.equal(openPullsReads(result), 0);
      assert.equal(rollupReadCount(result), 0);
      assert.doesNotMatch(
        result.stdout,
        /automerge stalled|ready to merge|merge blocked by acknowledged|automerge-stack|gh pr merge|stack 7 held/,
      );
    }
  }
  t.diagnostic(`bounded: ${JSON.stringify(totals)}; wrapper gh calls=${wrappers}`);
  assert.deepEqual(totals, { json: 0, diff: 0, download: 0 });
  // What one admission reads: the review-run history three times, each walk
  // two questions (up to the last full hour, and from it to now), 29 other
  // JSON reads, three diffs and one download.
  const HISTORY_WALKS = 3;
  const perAdmission = { json: 29 + HISTORY_WALKS * 2, diff: 3, download: 1 };
  const admitted = (admissions) =>
    Object.fromEntries(
      Object.entries(perAdmission).map(([kind, count]) => [kind, count * admissions]),
    );
  // A stack of seven stalls on its nineteenth ready poll: the representative
  // admits itself and its six siblings there, once each.
  const stalled = runWatch(t, [roleGreen], {
    args: ["--ack-standing", "--budget-polls", "19"],
    stack: { number: 7, position: 1, size: 7 },
    layers: roleLayers,
  });
  assert.equal(stalled.status, 5, stalled.stdout);
  assert.match(stalled.stdout, /automerge stalled — [^\n]*unmerged for 19 polls/);
  assert.deepEqual(counts(stalled), admitted(7));
  const single = runWatch(t, [roleGreen], { args: ["--ack-standing", "--budget-polls", "7"] });
  assert.match(single.stdout, /automerge stalled/);
  assert.deepEqual(counts(single), admitted(1));
  // The history's share is exactly its two questions per walk, on one page each.
  const history = single.nativeReads.filter((row) => row.path.includes("created="));
  assert.equal(history.length, HISTORY_WALKS * 2);
  // Half of them open at the pull request's creation; the rest are the short window.
  assert.equal(
    history.filter((row) => row.path.includes("created=2019-12-01T00")).length,
    HISTORY_WALKS,
  );
});

// The fixture's single pull request read has no `stack` key, the shape GitHub
// answered with for hours on 2026-12-15; the row in the open list filtered to
// the head branch carries it (ADR-0150).
const MEMBERSHIP_READ = "pulls?state=open&head=acme%3Afeature%2Fwatched&per_page=100";
const membershipReads = (result) =>
  result.ghCalls.filter((call) => call.includes(MEMBERSHIP_READ)).length;

test("the representative reads membership off its head-filtered row: stack on the baseline, rules off the stack's base", (t) => {
  const result = runWatch(t, [roleGreen, MERGED], {
    stack: { number: 7, size: 2, position: 2 },
    rules: NINE_RULES,
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*stack=7 2\/2/);
  assert.equal(membershipReads(result), 1, result.ghCalls.join("\n"));
  // The layer's own base is the layer below; the stack's base is `main`, and
  // only the membership row carries it.
  assert.equal(rulesReads(result, "main"), 1, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /stack lookup failed/);
});

test("a representative whose membership row is unreadable warns, reads no ruleset and watches on unstacked", (t) => {
  const http = (body) => `HTTP/2.0 200 OK\nContent-Type: application/json\r\n\r\n${body}`;
  for (const body of ["[]", JSON.stringify([{ number: 12, stack: { number: 7 } }])]) {
    const result = runWatch(t, [roleGreen, MERGED], {
      stack: { number: 7, size: 2, position: 2 },
      rules: NINE_RULES,
      wirePages: { "member-page-1": http(body) },
    });
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /watch-pr: warn: stack lookup failed — treating #12 as unstacked/);
    assert.match(result.stdout, /watch-pr: #12 baseline [^\n]*stack=none/);
    // Not the layer's own base either: that is the layer below, whose rules are empty.
    assert.equal(
      result.ghCalls.filter((call) => call.includes("rules/branches/")).length,
      0,
      result.ghCalls.join("\n"),
    );
  }
});

test("a watch started on a pull request that is no longer open does not ask the open list", (t) => {
  const result = runWatch(t, [MERGED], { stack: { number: 7, size: 2, position: 1 } });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(membershipReads(result), 0, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /stack lookup failed/);
});

test("a follower reads membership off its head-filtered row on every poll and keeps watching", (t) => {
  const result = runWatch(t, [roleGreen, roleGreen, MERGED], {
    args: ["--layer-only"],
    stack: { number: 7, size: 2, position: 2 },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /terminal merged/);
  assert.equal(membershipReads(result), 2, result.ghCalls.join("\n"));
  assert.doesNotMatch(result.stdout, /layer-only stack membership/);
});

test("layer-only rejects absent/unreadable membership, preserves own terminal and failure events", (t) => {
  for (const stack of [undefined, "fail", { number: 7 }, { number: 7, position: 3, size: 2 }]) {
    const result = runWatch(t, [roleGreen], { args: ["--layer-only"], stack });
    assert.equal(result.status, 4, result.stdout);
    assert.match(result.stdout, /layer-only stack membership/);
    assert.equal(result.nativeReads.length, 0);
  }
  for (const [poll, code, text] of [
    [MERGED, 0, /terminal merged/],
    [payload({ state: "CLOSED" }), 3, /closed-without-merge/],
    [payload({ checks: [check("check", "COMPLETED", "FAILURE")] }), 6, /check FAILED/],
    [payload({ draft: true }), 6, /DRAFT/],
  ]) {
    const result = runWatch(t, [poll], {
      args: ["--layer-only"],
      stack: { number: 7, position: 2, size: 2 },
    });
    assert.equal(result.status, code, result.stdout);
    assert.match(result.stdout, text);
    assert.equal(openPullsReads(result), 0);
    assert.doesNotMatch(
      result.stdout,
      /ready to merge|merge blocked by acknowledged|automerge stalled|gh pr merge|automerge-stack/,
    );
  }
});

test("the representative's stall refuses on its own receipt, and a follower reads none", (t) => {
  // Blocked states share one watcher branch; each state's refusal is
  // review-reuse.test.mjs's. A stack of two stalls on its ninth poll.
  for (const state of ["failed", "pending"]) {
    const result = runWatch(t, [roleGreen], {
      args: ["--ack-standing", "--budget-polls", "10"],
      stack: { number: 7, position: 1, size: 2 },
      env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 12, state }) },
    });
    assert.match(result.stdout, state === "pending" ? /review pending/ : /review blocked/);
    assert.doesNotMatch(
      result.stdout,
      /automerge stalled|ready to merge|merge blocked by acknowledged/,
    );
  }
  // A follower prints no line that vouches for the approval, so it never asks.
  const follower = runWatch(t, [roleGreen], {
    args: ["--ack-standing", "--budget-polls", "10", "--layer-only"],
    stack: { number: 7, position: 1, size: 2 },
    env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr: 12, state: "failed" }) },
  });
  assert.equal(follower.status, 5, follower.stdout);
  assert.equal(follower.nativeReads.length, 0, JSON.stringify(follower.nativeReads));
  assert.doesNotMatch(
    follower.stdout,
    /review blocked|automerge stalled|ready to merge|merge blocked by acknowledged/,
  );
});

test("actual handles join before promotion, recover membership errors and collapse to standalone", async (t) => {
  // The fixture follows the operator steps of DELIVERY.md directly over actual processes;
  // it introduces no automatic coordinator or duplicate lifecycle state machine.
  const first = runWatch(t, [roleGreen, MERGED], {
    start: true,
    args: ["--ack-standing"],
    stack: { number: 7, position: 1, size: 2 },
  });
  const follower = runWatch(t, [roleGreen], {
    start: true,
    pr: 13,
    args: ["--layer-only", "--ack-standing", "--interval-seconds", "1"],
    stack: { number: 7, position: 2, size: 2 },
  });
  const ended = await first.joined;
  assert.equal(ended.status, 0, ended.stdout);
  assert.notEqual(first.child.exitCode, null);
  follower.child.kill("SIGTERM");
  const stopped = await follower.joined;
  assert.equal(stopped.signal, "SIGTERM");
  // Native membership is unreadable on a freshly started follower: it exits rather
  // than authorizing a duplicate representative or sleeping forever.
  const unknown = runWatch(t, [roleGreen], { pr: 13, args: ["--layer-only"], stack: "fail" });
  assert.equal(unknown.status, 4, unknown.stdout);
  // After native reconciliation shows the survivor unstacked, ordinary mode
  // resumes its own events and ends with the final native merged observation.
  const promoted = runWatch(t, [roleGreen, MERGED], {
    start: true,
    pr: 13,
    args: ["--ack-standing"],
  });
  const final = await promoted.joined;
  assert.equal(final.status, 0, final.stdout);
  assert.match(final.stdout, /stack=none/);
  assert.notEqual(promoted.child.exitCode, null);
});

test("layer-only detects membership movement and reads no receipt for a new head", async (t) => {
  const watch = runWatch(t, [roleGreen], {
    start: true,
    args: ["--layer-only", "--ack-standing", "--interval-seconds", "0.1"],
    stack: { number: 7, position: 2, size: 2 },
  });
  await new Promise((resolve) => {
    let output = "";
    watch.child.stdout.on("data", (data) => {
      output += data;
      if (output.includes("baseline")) resolve();
    });
  });
  writeMembership(watch.fixture, 12, { number: 8, position: 1, size: 1 });
  const result = await watch.joined;
  assert.equal(result.status, 4, result.stdout);
  assert.match(result.stdout, /membership unavailable or changed/);
  assert.equal(openPullsReads(result), 0);
  const moved = runWatch(t, [roleGreen, { ...roleGreen, headRefOid: "b".repeat(40) }], {
    args: ["--layer-only", ...roleArgs],
    stack: { number: 7, position: 2, size: 2 },
  });
  assert.equal(moved.status, 5, moved.stdout);
  assert.equal(moved.nativeReads.length, 0, JSON.stringify(moved.nativeReads));
  assert.doesNotMatch(
    moved.stdout,
    /ready to merge|merge blocked by acknowledged|automerge stalled/,
  );
});

test("layer-only never claims acknowledged readiness or sibling holds", (t) => {
  for (const options of [
    { poll: OWN_SETTLED, layers: withAbove() },
    { poll: roleGreen, layers: withAbove({ labels: ["do-not-merge"] }) },
  ]) {
    const result = runWatch(t, [options.poll], {
      args: [...roleArgs, "--layer-only"],
      stack: BOTTOM_OF_TWO,
      layers: options.layers,
    });
    assert.equal(result.status, 5, result.stdout);
    assert.equal(openPullsReads(result), 0);
    assert.doesNotMatch(
      result.stdout,
      /ready to merge|merge blocked by acknowledged|automerge stalled|stack 7 held|gh pr merge|automerge-stack/,
    );
  }
});

test("a failed later open-list page holds the stack without using its earlier page", (t) => {
  const result = runWatch(t, [READY, READY, READY, MERGED], {
    stack: TOP_OF_TWO,
    layers: Array.from({ length: 101 }, (_, i) => layerRow(i + 100, i + 1, { size: 101 })),
    wirePages: {
      "layers-page-2":
        'HTTP/2.0 500 Failure\nContent-Type: application/json\r\n\r\n{"message":"wire-secret"}',
    },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /open layer list unreadable/);
  assert.doesNotMatch(result.stdout + result.stderr, /wire-secret/);
});

// AC9. A stacked layer merges into the STACK's base, so that branch's
// ruleset is the one whose required contexts its head has to carry — never the
// layer below, whose rules are empty (the stub answers `[]` for any branch but
// `main`, as a feature branch does for real). An upper layer is BLOCKED as a
// matter of course, so the event's mergeability term never mutes it.
test("an upper layer names its own missing required context off the stack's base, as follower and as representative", (t) => {
  for (const role of [["--layer-only"], []]) {
    const result = runWatch(t, [payload({ checks: MISSING_DB_INT })], {
      args: role,
      stack: TOP_OF_TWO,
      rules: NINE_RULES,
      runs: PR5867_RUNS,
    });
    assert.equal(result.status, 6, `${role}: ${result.stdout}`);
    assert.match(result.stdout, /watch-pr: #12 required contexts of main: \[check,cla,db-int,/);
    assert.deepEqual(missingLines(result.stdout), ["watch-pr: #12 required check missing: db-int"]);
    assert.match(
      missingSummaries(result.stdout)[0],
      new RegExp(`re-run candidates: run=${CI_RUN} attempt=1 `),
    );
    assert.deepEqual(terminalLines(result.stdout), ["watch-pr: #12 terminal event"]);
    assert.equal(prViews(result), 3, result.ghCalls.join("\n"));
    // One rules read per watch, of `main` and of nothing else.
    assert.equal(rulesReads(result, "main"), 1, result.ghCalls.join("\n"));
    assert.equal(result.ghCalls.filter((call) => call.includes("rules/branches/")).length, 1);
    // The event is this layer's own: it asks nothing of its siblings.
    assert.equal(openPullsReads(result), 0);
    assert.equal(rollupReadCount(result), 0);
  }
  // Negative control: `main` carries no ruleset here, so nothing is required of
  // this head.
  const control = runWatch(t, [payload({ checks: MISSING_DB_INT })], {
    args: ["--layer-only", "--budget-polls", "5"],
    stack: TOP_OF_TWO,
    runs: PR5867_RUNS,
  });
  assert.equal(control.status, 5, control.stdout);
  assert.deepEqual(missingSummaries(control.stdout), []);
});

test("quiet notice: a --layer-only watch prints the line and leaves the command to the representative", (t) => {
  // A stopped stack goes quiet on every layer at once; one notice is enough.
  const watch = (args) => {
    const recorder = noticeRecorder(t);
    const result = runWatch(t, [payload()], {
      args: [...args, "--budget-polls", "5"],
      stack: TOP_OF_TWO,
      config: {
        watch: { quietNotice: { afterMinutes: quietAfterPolls(2), command: recorder.command } },
      },
    });
    assert.equal(result.status, 5, result.stdout);
    const lines = result.stdout.match(QUIET_FOR) ?? [];
    assert.equal(lines.length, 1, result.stdout);
    return { line: lines[0], calls: recorder.calls() };
  };
  const follower = watch(["--layer-only"]);
  assert.match(follower.line, /notice left to the stack's representative watch$/);
  assert.deepEqual(follower.calls, []);
  const representative = watch([]);
  assert.match(representative.line, /notified$/);
  assert.equal(representative.calls.length, 1);
});
