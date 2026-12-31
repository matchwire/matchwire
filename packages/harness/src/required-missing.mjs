// The "required check missing" rule of the PR watcher (docs/decisions/0087,
// 0007): which contexts the base branch REQUIRES have no row at all on the
// head, whether the head's workflow runs have all ended, and which of those
// runs a whole re-run could plausibly bring the missing row back from.
//
// Every other judgement the watcher makes is about a row that EXISTS — red,
// pending, cancelled, forgiven. A required context with no row is in none of
// those sets, so a head whose fan-in job was never created read as
// `failing-checks=[] pending-checks=[]` while GitHub's ruleset refused the merge
// for it: a pull request sat `BLOCKED` for hours behind a `db-int` row that did
// not exist, in a CI run that ended `failure` with every job green (ADR-0007).
// The merge gate reads the same rows and is fail-closed in the other
// direction — it judges what is there, and the ruleset stops what is not — so
// this rule lives with the watcher alone and the gate does not import it.
//
// Pure functions over values the watcher has already read: no I/O, no clock,
// no repository name. The patience and the latch stay in `watch-pr.mjs`,
// because they are state across polls; of the report's lines, only how one
// re-run candidate is spelled lives here.

/** A completed run under one of these owes nobody a re-run. */
const SETTLED_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/**
 * The required contexts with no row on the head, sorted.
 *
 * Presence is by EXACT name and nothing else: a check run, a commit status and
 * a deploy-preview status all count, whatever their conclusion — a red row is
 * `check FAILED`'s business and a pending one is waited on — while `check-rest`
 * is no row for `check`. An unreadable set (`null`) and an empty one both
 * answer with no name: the caller detects nothing rather than guessing.
 *
 * @param {ReadonlySet<string> | null | undefined} required The base
 *   branch's required contexts, as `parseRequiredContexts` returns them.
 * @param {Iterable<string>} rowNames The name of every row in the head's rollup.
 * @returns {string[]}
 */
export function missingRequiredContexts(required, rowNames) {
  if (!(required instanceof Set) || required.size === 0) return [];
  const present = new Set(rowNames);
  return [...required].filter((name) => !present.has(name)).sort();
}

/**
 * Whether the head's workflow-run set says "nothing more is coming": at least
 * one run, and every one of them completed. A fan-in job's row is not created
 * until the jobs it `needs` have ended, so a run still in progress can
 * legitimately owe the row; the empty set proves nothing either way.
 *
 * @param {readonly {pending: boolean}[] | null} runs The run set, or `null`
 *   when it could not be read.
 * @returns {boolean}
 */
export const everyRunCompleted = (runs) =>
  Array.isArray(runs) && runs.length > 0 && runs.every((run) => run.pending === false);

/**
 * The runs worth re-running WHOLE to bring a missing row back, oldest first:
 * completed, concluded anything but success/skipped/neutral, having left no red
 * row in the rollup, with no successful run of the same workflow on this head.
 *
 * Each exclusion is a run something else already explains. A run that left a
 * red row failed for a reason `check FAILED` reports; a run whose workflow
 * also succeeded on this head is a `cancel-in-progress` fossil. What remains
 * is the #5867 shape — a run that ended red with nothing red in it — and the
 * runs that never got as far as a row (`action_required`, `startup_failure`).
 *
 * @template {{run: number, workflow: number, conclusion: string | null, pending: boolean}} Run
 * @param {readonly Run[]} runs The head's run set.
 * @param {Iterable<string | number>} redRuns Run ids of the rollup rows that
 *   completed non-green (the `detailsUrl` handle).
 * @returns {Run[]}
 */
export function rerunCandidates(runs, redRuns) {
  const red = new Set([...redRuns].map(String));
  const succeeded = new Set(
    runs.filter((run) => run.conclusion === "success").map((run) => run.workflow),
  );
  return runs
    .filter(
      (run) =>
        !run.pending &&
        !SETTLED_CONCLUSIONS.has(String(run.conclusion)) &&
        !red.has(String(run.run)) &&
        !succeeded.has(run.workflow),
    )
    .sort((a, b) => a.run - b.run);
}

/**
 * A run's workflow in words a reader can act on, on ONE line: the workflow
 * file's path (GitHub's stable spelling, and what `gh run view` prints), else
 * its display name, else the numeric id the lineage already speaks. The path
 * goes first because a run's `name` is `run-name` when the workflow sets one,
 * which is free text.
 *
 * @param {{path?: unknown, name?: unknown, workflow_id?: unknown}} wfRun A
 *   workflow run as `actions/runs` reports it.
 * @returns {string}
 */
export function workflowLabel(wfRun) {
  for (const value of [wfRun?.path, wfRun?.name]) {
    if (typeof value !== "string") continue;
    const line = value.replace(/\s+/g, " ").trim();
    if (line !== "") return line;
  }
  return `workflow=${wfRun?.workflow_id}`;
}

/**
 * One candidate as the summary line spells it. `attempt` is what the loop's
 * rule reads (re-run once, at attempt 1), so an unreadable one says so rather
 * than defaulting to a number.
 *
 * @param {{run: number, attempt: number | null, label: string, conclusion: string | null}} run
 * @returns {string}
 */
export const rerunCandidateLabel = (run) =>
  `run=${run.run} attempt=${run.attempt ?? "unknown"} (${run.label}, ${run.conclusion})`;
