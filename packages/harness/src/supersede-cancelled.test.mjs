// Unit tests for the shared supersession rule (docs/decisions/0007): a
// cancelled row is forgiven only by ANOTHER run of the SAME workflow concluding
// success or skipped, in either direction; a failed row only by a LATER run of
// the same workflow concluding success; and every unforgiven row
// carries a reason code instead of a silent block. Lineage keys are opaque to
// the rule, so both the merge gate's numeric ids and the watcher's
// display-name/string-id pairs are exercised here; the one value read as more
// than an identity is `order`, the numeric run id.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SUPERSEDING_CONCLUSIONS,
  isSuccessorRun,
  supersedeCancelled,
} from "./supersede-cancelled.mjs";

const fossil = (row = "cancelled-row", workflow = 7, run = 100) => ({ row, workflow, run });
const wfRun = (workflow, run, conclusion) => ({ workflow, run, conclusion });
// The failed fossil and the ordered run: `order` is the run id, as every caller
// supplies it, spelled separately here so a test can take it away.
const failed = (row = "failed-row", workflow = 7, run = 100, order = run) => ({
  row,
  workflow,
  run,
  conclusion: "failure",
  order,
});
const orderedRun = (workflow, run, conclusion, order = run) => ({
  workflow,
  run,
  conclusion,
  order,
});

test("a green sibling run of the same workflow supersedes, newer or older alike", () => {
  for (const siblingRun of [99, 101]) {
    const { superseded, decisions } = supersedeCancelled(
      [fossil()],
      [wfRun(7, 100, "cancelled"), wfRun(7, siblingRun, "success")],
    );
    assert.ok(superseded.has("cancelled-row"), `run ${siblingRun}`);
    assert.deepEqual(decisions[0].by, { run: siblingRun, conclusion: "success" });
    assert.equal(decisions[0].reason, null);
  }
});

test("skipped supersedes and neutral does not — the forgiving set is closed", () => {
  assert.deepEqual([...SUPERSEDING_CONCLUSIONS], ["success", "skipped"]);
  const skipped = supersedeCancelled([fossil()], [wfRun(7, 101, "skipped")]);
  assert.ok(skipped.superseded.has("cancelled-row"));
  const neutral = supersedeCancelled([fossil()], [wfRun(7, 101, "neutral")]);
  assert.equal(neutral.superseded.size, 0);
  assert.equal(neutral.decisions[0].reason, "no-green-sibling");
});

test("a green run of another workflow never supersedes — lineage is per workflow", () => {
  const { superseded, decisions } = supersedeCancelled([fossil()], [wfRun(8, 101, "success")]);
  assert.equal(superseded.size, 0);
  assert.equal(decisions[0].reason, "no-green-sibling");
});

test("the cancelled row's OWN run cannot supersede it, whatever it concluded", () => {
  const { superseded, decisions } = supersedeCancelled([fossil()], [wfRun(7, 100, "success")]);
  assert.equal(superseded.size, 0);
  assert.equal(decisions[0].reason, "no-green-sibling");
});

test("an unresolvable lineage is fail-closed even when a green sibling exists", () => {
  for (const broken of [{ workflow: null, run: 100 }, { workflow: 7, run: null }, {}]) {
    const { superseded, decisions } = supersedeCancelled(
      [{ row: "cancelled-row", ...broken }],
      [wfRun(7, 101, "success")],
    );
    assert.equal(superseded.size, 0, JSON.stringify(broken));
    assert.equal(decisions[0].reason, "unresolvable-lineage");
    assert.equal(decisions[0].by, null);
  }
});

test("a run whose own lineage key is missing is no evidence", () => {
  const { superseded } = supersedeCancelled([fossil()], [wfRun(7, null, "success")]);
  assert.equal(superseded.size, 0);
});

test("decisions keep the input order so a caller can log one line per row", () => {
  const { decisions } = supersedeCancelled(
    [fossil("first", 7, 100), fossil("second", 8, 200), fossil("third", 9, 300)],
    [wfRun(8, 201, "success")],
  );
  assert.deepEqual(
    decisions.map((decision) => [decision.row, decision.superseded, decision.reason]),
    [
      ["first", false, "no-green-sibling"],
      ["second", true, null],
      ["third", false, "no-green-sibling"],
    ],
  );
});

test("string lineage keys work exactly as numeric ones — keys are opaque", () => {
  const { superseded, decisions } = supersedeCancelled(
    [{ row: "commitlint", workflow: "PR title", run: "31883974984" }],
    [
      { workflow: "PR title", run: "31883974984", conclusion: null },
      { workflow: "PR title", run: "31883976804", conclusion: "success" },
    ],
  );
  assert.ok(superseded.has("commitlint"));
  assert.deepEqual(decisions[0].by, { run: "31883976804", conclusion: "success" });
});

// ---------------------------------------------------------------------------
// The FAILED fossil. The retitle shape — `pr-title.yml` runs again on
// `edited`, passes, and the earlier failed run stays on the head — is forgiven
// only on the narrower evidence the ADR names: the SAME workflow judged the SAME
// head AGAIN, LATER, and passed. Order is the run id, and it is the whole
// difference from the cancelled rule.
// ---------------------------------------------------------------------------

test("AC1 a failed row is forgiven by a LATER success run of the same workflow", () => {
  const { superseded, decisions } = supersedeCancelled(
    [failed()],
    [orderedRun(7, 100, "failure"), orderedRun(7, 101, "success")],
  );
  assert.ok(superseded.has("failed-row"));
  assert.deepEqual(decisions[0].by, { run: 101, conclusion: "success" });
  assert.equal(decisions[0].reason, null);
  assert.equal(decisions[0].conclusion, "failure");
  assert.equal(decisions[0].order, 100);
  // Two later successes: the NEWEST is named, because its verdict is the one
  // that stands.
  const newest = supersedeCancelled(
    [failed()],
    [orderedRun(7, 102, "success"), orderedRun(7, 100, "failure"), orderedRun(7, 101, "success")],
  );
  assert.deepEqual(newest.decisions[0].by, { run: 102, conclusion: "success" });
});

test("AC2 a LATER failure of the same workflow forgives nothing: the newest verdict is red", () => {
  const { superseded, decisions } = supersedeCancelled(
    [failed()],
    [orderedRun(7, 100, "failure"), orderedRun(7, 101, "failure")],
  );
  assert.equal(superseded.size, 0);
  assert.equal(decisions[0].reason, "no-later-success");
  assert.equal(decisions[0].by, null);
});

test("AC3 a success run from BEFORE the failure forgives nothing — the failed rule is ordered", () => {
  const { superseded, decisions } = supersedeCancelled(
    [failed()],
    [orderedRun(7, 99, "success"), orderedRun(7, 100, "failure")],
  );
  assert.equal(superseded.size, 0);
  assert.equal(decisions[0].reason, "no-later-success");
  // The contrast that makes the order the whole difference: the same shape
  // with a CANCELLED fossil is forgiven (order-agnostic).
  const cancelled = supersedeCancelled(
    [{ ...failed(), conclusion: "cancelled" }],
    [orderedRun(7, 99, "success"), orderedRun(7, 100, "cancelled")],
  );
  assert.ok(cancelled.superseded.has("failed-row"));
});

test("AC4 a later success of ANOTHER workflow forgives nothing — lineage stays per workflow", () => {
  const { superseded, decisions } = supersedeCancelled(
    [failed()],
    [orderedRun(7, 100, "failure"), orderedRun(8, 101, "success")],
  );
  assert.equal(superseded.size, 0);
  assert.equal(decisions[0].reason, "no-later-success");
});

test("AC5 a later skipped run forgives a cancelled row and not a failed one: it judged nothing", () => {
  const runs = [orderedRun(7, 100, "failure"), orderedRun(7, 101, "skipped")];
  const skippedAfterFailure = supersedeCancelled([failed()], runs);
  assert.equal(skippedAfterFailure.superseded.size, 0);
  assert.equal(skippedAfterFailure.decisions[0].reason, "no-later-success");
  const skippedAfterCancel = supersedeCancelled([{ ...failed(), conclusion: "cancelled" }], runs);
  assert.ok(skippedAfterCancel.superseded.has("failed-row"));
  assert.deepEqual(skippedAfterCancel.decisions[0].by, { run: 101, conclusion: "skipped" });
});

test("AC6 a failed row that cannot be placed in time is fail-closed: unresolvable order", () => {
  // The fossil carries no order (absent, null, a STRING id, NaN)…
  for (const order of [null, "101", Number.NaN]) {
    const { superseded, decisions } = supersedeCancelled(
      [failed("failed-row", 7, 100, order)],
      [orderedRun(7, 100, "failure"), orderedRun(7, 101, "success")],
    );
    assert.equal(superseded.size, 0, JSON.stringify(order));
    assert.equal(decisions[0].reason, "unresolvable-order", JSON.stringify(order));
  }
  const { order: _dropped, ...orderless } = failed();
  const absent = supersedeCancelled([orderless], [orderedRun(7, 101, "success")]);
  assert.equal(absent.superseded.size, 0);
  assert.equal(absent.decisions[0].reason, "unresolvable-order");
  // …or the same-workflow success does. Beside an EARLIER ordered success too,
  // because "no success came later" is a different observation from "a success
  // exists that cannot be placed".
  const unplaced = supersedeCancelled(
    [failed()],
    [orderedRun(7, 99, "success"), orderedRun(7, 101, "success", null)],
  );
  assert.equal(unplaced.superseded.size, 0);
  assert.equal(unplaced.decisions[0].reason, "unresolvable-order");
  // A CANCELLED fossil never needs an order: the same missing values forgive.
  const cancelled = supersedeCancelled(
    [{ ...orderless, conclusion: "cancelled" }],
    [orderedRun(7, 101, "success", null)],
  );
  assert.ok(cancelled.superseded.has("failed-row"));
});

test("AC7 a fossil with no conclusion is a cancelled row, forgiven order-agnostically as before", () => {
  const { superseded, decisions } = supersedeCancelled(
    [fossil()],
    [orderedRun(7, 99, "success"), orderedRun(7, 100, "cancelled")],
  );
  assert.ok(superseded.has("cancelled-row"));
  assert.equal(decisions[0].conclusion, "cancelled");
  assert.equal(decisions[0].order, null);
});

test("any other non-green conclusion is no fossil at all, whatever runs stand beside it", () => {
  for (const conclusion of ["timed_out", "action_required", "startup_failure", "neutral"]) {
    const { superseded, decisions } = supersedeCancelled(
      [{ ...failed(), conclusion }],
      [orderedRun(7, 101, "success")],
    );
    assert.equal(superseded.size, 0, conclusion);
    assert.equal(decisions[0].reason, "unforgivable-conclusion", conclusion);
  }
});

test("isSuccessorRun is the deferral's key: a failed fossil waits only on a LATER run", () => {
  const failedFossil = { workflow: 7, run: 100, conclusion: "failure", order: 100 };
  const cancelledFossil = { workflow: 7, run: 100, conclusion: "cancelled", order: 100 };
  const later = { workflow: 7, run: 101, conclusion: null, order: 101, pending: true };
  const earlier = { workflow: 7, run: 99, conclusion: null, order: 99, pending: true };
  const other = { workflow: 8, run: 101, conclusion: null, order: 101, pending: true };
  const self = { workflow: 7, run: 100, conclusion: null, order: 100, pending: true };
  const unordered = { workflow: 7, run: 101, conclusion: null, pending: true };
  assert.equal(isSuccessorRun(later, failedFossil), true);
  assert.equal(isSuccessorRun(earlier, failedFossil), false);
  assert.equal(isSuccessorRun(other, failedFossil), false);
  assert.equal(isSuccessorRun(self, failedFossil), false);
  assert.equal(isSuccessorRun(unordered, failedFossil), false);
  // A cancelled fossil takes a sibling from either side, as the rule does.
  assert.equal(isSuccessorRun(later, cancelledFossil), true);
  assert.equal(isSuccessorRun(earlier, cancelledFossil), true);
  assert.equal(isSuccessorRun(unordered, cancelledFossil), true);
  assert.equal(isSuccessorRun(other, cancelledFossil), false);
  assert.equal(isSuccessorRun(self, cancelledFossil), false);
});
