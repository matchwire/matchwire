// The supersession rule (docs/decisions/0007), implemented once and shared by
// the merge gate, the PR watcher and the stack's sibling-layer reader so the
// three can never drift. The file and function keep the name they had when the
// rule covered only cancelled rows: the rule now covers two kinds of fossil, a
// CANCELLED row and a FAILED row, and the two are forgiven by different evidence.
//
// Callers pass OPAQUE lineage keys, never payloads: the gate keys on the
// numeric workflow/run ids it resolves through `check_suite_id`, the watcher on
// the same pair read off the head's run set (or, degraded, the rollup's
// `workflowName` plus the run id inside `detailsUrl`). Keys are compared with
// `===` and only ever against keys from the same caller, so each side may use
// the most faithful key it can see while payload shape (REST snake_case vs
// GraphQL camelCase) stays in that caller's adapter. The one value the rule
// reads as more than an identity is `order`, a NUMBER the caller supplies
// separately: the run id, which GitHub assigns in creation order and which
// every read path already carries (the REST run set and the rollup's
// `detailsUrl` alike). `run` itself stays opaque.

// Run conclusions that forgive a cancelled row. Narrower than the gate's green
// allowlist on purpose: a run-level `neutral` has never been observed and has
// no structural necessity, so the fail-closed relaxation stays minimal.
export const SUPERSEDING_CONCLUSIONS = new Set(["success", "skipped"]);

// The one run conclusion that forgives a FAILED row. A `skipped` run judged
// nothing, so it is no later verdict on the code the failure judged.
const FAILURE_SUPERSEDING_CONCLUSIONS = new Set(["success"]);

// The fossil kinds this rule knows. A caller that omits the kind means a
// cancelled row.
const CANCELLED = "cancelled";
const FAILURE = "failure";

const resolved = (key) => key !== null && key !== undefined && key !== "";
const ordered = (order) => typeof order === "number" && Number.isFinite(order);

function isUnresolvableLineage(workflow, run) {
  return !resolved(workflow) || !resolved(run);
}

const isSibling = (candidate, fossil) =>
  candidate.workflow === fossil.workflow && resolved(candidate.run) && candidate.run !== fossil.run;

const forgivingConclusions = (fossil) =>
  fossil.conclusion === FAILURE ? FAILURE_SUPERSEDING_CONCLUSIONS : SUPERSEDING_CONCLUSIONS;

// Whether `candidate` is a run that can carry a later verdict for `fossil`: the
// SAME workflow, a DIFFERENT run (a fossil's own run is never evidence about
// it), and, for a failed fossil, CREATED AFTER it. A cancelled fossil takes a
// sibling from either side, because a cancelled run carries no failure
// evidence that run order could hide; a failed one takes only a later run,
// because a green run from before the failure is not a newer verdict, and a
// failed fossil or candidate without a numeric order is never a successor
// (fail-closed). The watcher's deferral asks this same question of a run that
// has not concluded yet, so the two can never disagree about which runs are a
// fossil's successors.
export function isSuccessorRun(candidate, fossil) {
  if (!isSibling(candidate, fossil)) return false;
  if (fossil.conclusion !== FAILURE) return true;
  return ordered(candidate.order) && ordered(fossil.order) && candidate.order > fossil.order;
}

function forgives(candidate, fossil) {
  return (
    forgivingConclusions(fossil).has(candidate.conclusion) && isSuccessorRun(candidate, fossil)
  );
}

// A failed fossil is forgiven by the NEWEST later success, so the log names the
// run whose verdict now stands; a cancelled one by the first green sibling
// found.
function pickForgiver(runs, fossil) {
  const forgivers = runs.filter((candidate) => forgives(candidate, fossil));
  if (fossil.conclusion !== FAILURE) return forgivers[0];
  return forgivers.reduce((best, run) => (best && best.order >= run.order ? best : run), undefined);
}

// Why a fossil stands. A failed fossil whose order is missing, or beside a
// same-workflow success whose order is missing, cannot be placed in time at all,
// which is a different observation from "no success came later".
function reasonUnforgiven(runs, fossil) {
  if (fossil.conclusion !== FAILURE) return "no-green-sibling";
  if (!ordered(fossil.order)) return "unresolvable-order";
  const unplaced = runs.some(
    (candidate) =>
      isSibling(candidate, fossil) &&
      !ordered(candidate.order) &&
      FAILURE_SUPERSEDING_CONCLUSIONS.has(candidate.conclusion),
  );
  return unplaced ? "unresolvable-order" : "no-later-success";
}

/**
 * Decide which fossils a later or sibling run supersedes.
 *
 * A CANCELLED fossil (the default) is forgiven by any OTHER run of the same
 * workflow that concluded `success` or `skipped`, order-agnostic. A
 * FAILED fossil is forgiven only by a run of the same workflow that concluded
 * `success` and whose `order` is greater than the fossil's: the same
 * workflow judged the same head again, later, and passed it.
 *
 * @param {{row: unknown, workflow: unknown, run: unknown, conclusion?: "cancelled"|"failure",
 *   order?: unknown}[]} fossils One entry per fossil row, `workflow`/`run` null
 *   when the caller cannot resolve that row's lineage, `order` the numeric
 *   creation-order key of the row's run.
 * @param {{workflow: unknown, run: unknown, conclusion: unknown, order?: unknown}[]} runs
 *   Every run the caller can see on the head SHA.
 * @returns {{superseded: Set<unknown>, decisions: {row: unknown, workflow: unknown,
 *   run: unknown, conclusion: string, order: unknown, superseded: boolean, reason: string|null,
 *   by: {run: unknown, conclusion: unknown}|null}[]}} `decisions` keeps the input
 *   order, and every unforgiven row carries a reason code
 *   (`unresolvable-lineage` / `unforgivable-conclusion` / `no-green-sibling` for
 *   a cancelled row / `no-later-success` or `unresolvable-order` for a failed
 *   one) — the log wording belongs to the caller. `unresolvable-order` is the
 *   rule's own closure rather than a path a caller walks today: every adapter
 *   either supplies a numeric order or no lineage at all (a non-numeric id is
 *   `unresolvable-lineage` first), so only the tests reach it.
 */
export function supersedeCancelled(fossils, runs) {
  const decisions = fossils.map(({ row, workflow, run, conclusion, order }) => {
    const kind = conclusion ?? CANCELLED;
    const lineage = {
      row,
      workflow: workflow ?? null,
      run: run ?? null,
      conclusion: kind,
      order: order ?? null,
      by: null,
    };
    if (isUnresolvableLineage(workflow, run)) {
      return { ...lineage, superseded: false, reason: "unresolvable-lineage" };
    }
    // Any other non-green conclusion is no fossil at all: the caller asked
    // about a row this rule never forgives, and the answer is fail-closed.
    if (kind !== CANCELLED && kind !== FAILURE) {
      return { ...lineage, superseded: false, reason: "unforgivable-conclusion" };
    }
    const fossil = { workflow, run, conclusion: kind, order };
    const forgiver = pickForgiver(runs, fossil);
    if (!forgiver) return { ...lineage, superseded: false, reason: reasonUnforgiven(runs, fossil) };
    return {
      ...lineage,
      superseded: true,
      reason: null,
      by: { run: forgiver.run, conclusion: forgiver.conclusion },
    };
  });
  return {
    superseded: new Set(decisions.filter((d) => d.superseded).map((d) => d.row)),
    decisions,
  };
}
