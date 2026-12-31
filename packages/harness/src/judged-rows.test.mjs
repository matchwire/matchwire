// Acceptance tests for the shared zero-judged-rows floor (docs/decisions/0007):
// which rows count toward the merge decision, and what zero of them
// means. The merge gate and the PR watcher both get the answer from HERE: the
// gate once abstained on a head no check-run had reported on while the watcher
// called that same head stalled and printed `gh pr merge`, which does not re-run
// the gate. That they still agree, in the gate's own words, is held where each
// one judges (`automerge-gate.test.mjs`, `layer-checks.test.mjs`,
// `watch-pr.test.mjs`), which a floor or a reason that differs on either side
// turns red.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasNoJudgedRows, isJudgedRow, selectJudgedRows } from "./judged-rows.mjs";

// The witness is spelled from fragments whose split points differ from the
// module's, so a verbatim replace-all over `judged-rows.mjs` cannot move the
// rule and the thing pinning it in one edit.
const SELF = `${"auto"}${"merge"}`;

const checkRun = (name) => ({ checkRun: true, name });
// A StatusContext row, as the watcher's adapter tags it. Deploy previews are
// these too, but that is the preview rule's business — here the row is set aside
// for being a STATUS, whatever its name.
const statusRow = (name) => ({ checkRun: false, name });

test("a judged row is a check-run that is not the gate's own job, pinned by identity", () => {
  const rows = [
    checkRun("check"),
    checkRun("dco"),
    checkRun(SELF),
    statusRow("buildkite/deploy"),
    statusRow("some/other-producer"),
  ];
  // The selected set BY IDENTITY rather than by a count: naming the two
  // survivors is exactly what a cardinality floor could not say, and scope loss
  // is what a floor over a set this size fails to catch.
  assert.deepEqual(
    selectJudgedRows(rows).map((row) => row.name),
    ["check", "dco"],
  );
  assert.equal(hasNoJudgedRows(rows), false);
});

test("each row the floor does not count leaves a head at zero judged rows", () => {
  // One assertion per SHAPE: a shared fixture could not say which shape failed
  // to lift the floor, and each of these is a real head measured on this repo.
  const ALONE = [
    ["the gate's own run", checkRun(SELF)],
    ["a deploy-preview status", statusRow("a preview context")],
    ["a non-preview commit status", statusRow("buildkite/deploy")],
  ];
  for (const [label, row] of ALONE) {
    assert.equal(isJudgedRow(row), false, label);
    assert.equal(hasNoJudgedRows([row]), true, label);
  }
  // A merge-hold job's row is judged, so a red or running hold still blocks,
  // but it stands on every head before any CI reports (merge-hold.yml), so it
  // lifts no floor, under its own name or a reusable caller's.
  for (const name of ["do-not-merge", "approval-status", "merge-hold / do-not-merge"]) {
    assert.equal(isJudgedRow(checkRun(name)), true, name);
    assert.equal(hasNoJudgedRows([checkRun(name)]), true, name);
  }
  assert.equal(hasNoJudgedRows([checkRun("do-not-merge"), checkRun("check")]), false);
  // …and the empty head, which is the shape both callers started from.
  assert.equal(hasNoJudgedRows([]), true);
});

test("a row the caller did not tag is not judged — a missing adapter abstains", () => {
  // The direction is the point. An untagged row leaves the floor DOWN, so a
  // caller that forgets its adapter abstains on every head — the gate blocks,
  // the watcher stays quiet — rather than merging heads nobody judged. Only an
  // exact `true` counts, so a truthy near-miss cannot wave a head through.
  for (const row of [
    { name: "check" },
    { name: "check", checkRun: "true" },
    { name: "check", checkRun: 1 },
    { name: "check", checkRun: false },
  ]) {
    assert.equal(isJudgedRow(row), false, JSON.stringify(row));
  }
  // Nothing readable at all is not judged either, and never throws.
  for (const row of [undefined, null, 0, "", []]) {
    assert.equal(isJudgedRow(row), false, JSON.stringify(row ?? null));
  }
});

test("a check-run with an unreadable name still counts as judged", () => {
  // The opposite direction from the tag above, because the mistake costs the
  // opposite thing: dropping a row for having no readable name would take it out
  // of the caller's FAILURE set as well, and a nameless failed row that stops
  // blocking is a merge the gate would have refused.
  for (const name of [undefined, null, 0, ""]) {
    assert.equal(isJudgedRow({ checkRun: true, name }), true, JSON.stringify(name ?? null));
  }
  // The exclusion is an exact match, never a prefix or a case fold: a DIFFERENT
  // job whose name merely contains the gate's own stays judged.
  for (const name of [`${SELF}-stack`, `re${SELF}`, SELF.toUpperCase(), ` ${SELF}`]) {
    assert.equal(isJudgedRow(checkRun(name)), true, name);
  }
});

test("the floor gives the same answer before and after selection", () => {
  // The watcher asks this of a RAW array and the gate of an already SELECTED
  // one. Both have to be right, or the order of the two calls becomes a rule
  // nobody wrote down and a caller can get wrong silently.
  const POPULATIONS = [
    [],
    [checkRun(SELF)],
    [statusRow("buildkite/deploy")],
    [checkRun("check")],
    [checkRun("check"), checkRun(SELF), statusRow("buildkite/deploy")],
  ];
  for (const rows of POPULATIONS) {
    assert.equal(
      hasNoJudgedRows(selectJudgedRows(rows)),
      hasNoJudgedRows(rows),
      JSON.stringify(rows),
    );
  }
});

test("selection passes rows through by identity, with every other field intact", () => {
  // The gate's supersession set is a `Set` of ROW OBJECTS, so a filter that
  // rebuilt its rows would silently break forgiveness — and no assertion about
  // names would notice, because the names would all still be right.
  const row = { checkRun: true, name: "check", check_suite: { id: 7 }, conclusion: "cancelled" };
  const selected = selectJudgedRows([row, checkRun(SELF)]);
  assert.deepEqual(selected, [row]);
  assert.equal(selected[0], row);
  assert.equal(selected[0].check_suite.id, 7);
  assert.equal(selected[0].conclusion, "cancelled");
});
