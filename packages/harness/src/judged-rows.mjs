// The "zero judged rows → abstain" floor (docs/decisions/0007), implemented once
// and shared by the merge gate and the PR watcher so the two can never drift.
//
// ADR-0007 does not merely permit this floor, it ASSUMES it: the Consequences
// that admit a conditional `UNSTABLE` rest on "the watcher has judged every row
// it did not exclude". With zero judged rows that premise is vacuously true and
// therefore carries nothing, while `gh pr merge` — the recipe an unstacked stall
// prints — does not re-run the gate. So a head no check-run has reported on
// reached `automerge stalled` plus a merge recipe, on a head the gate reads as
// `no checks yet` and refuses. This module is what makes the ADR's premise true
// rather than assumed.
//
// Callers pass ROWS THEY HAVE ALREADY TAGGED, never a raw payload, because the
// two sides do not receive the same shape:
//
//   the gate    reads two endpoints that are separate at the source —
//               `commits/{sha}/check-runs` (check-runs) and
//               `commits/{sha}/status` (commit statuses) — and floors only the
//               first, rolling the second up with an empty remainder counting
//               as success.
//   the watcher reads ONE `statusCheckRollup` in which check-runs and
//               StatusContext rows are mixed, and tells them apart by shape
//               (a StatusContext carries `state` and no `status`).
//
// Unlike the deploy-preview rule (`deploy-preview.mjs`), whose two
// callers spell one identical context string, there is no single field here
// both payloads carry — so the row TYPE stays each caller's adapter to supply
// as `checkRun`, and what is shared is which rows are judged and what zero of
// them means. Those are the two things that forked.
//
// The floor is check-runs ONLY, and that is the narrow direction on purpose.
// Counting the watcher's non-preview commit statuses toward it would lift the
// floor on a head the gate still reads as `judged=0` (measured: four preview
// statuses, zero check-runs → `skip: no checks yet`), which is fail-OPEN and
// rebuilds the very asymmetry this module removes.

import { isMergeHoldJob } from "./approval-convention.mjs";

/** The gate's own job, excluded or it waits on itself. */
export const SELF_CHECK_NAME = "automerge";

/** The gate's existing word for the floor, so both sides say the same thing. */
export const NO_JUDGED_ROWS_REASON = "no checks yet";

/**
 * True for a row the caller judges: a check-run that is not the gate's own job.
 *
 * Both halves fail CLOSED, in opposite directions, because the two mistakes
 * have opposite costs. An untagged row (`checkRun` anything but exactly `true`)
 * is NOT judged, so a caller that forgets its adapter floors on every head and
 * abstains — the gate blocks, the watcher stays quiet. An unreadable NAME, by
 * contrast, still counts as judged: dropping it would take it out of the
 * caller's failure set as well, and a nameless failed row that no longer blocks
 * is a merge the gate would have refused.
 *
 * @param {unknown} row A row the caller has tagged with `checkRun`.
 */
export const isJudgedRow = (row) => row?.checkRun === true && row?.name !== SELF_CHECK_NAME;

/**
 * True for a judged row that also lifts the floor. A merge-hold job's row is
 * judged (a red or running `do-not-merge` still blocks) but lifts nothing: it
 * stands on every head before any CI has reported, so counting it would put
 * the floor below "no checks yet" on exactly the heads the floor exists for.
 *
 * @param {unknown} row A row the caller has tagged with `checkRun`.
 */
export const liftsFloor = (row) => isJudgedRow(row) && !isMergeHoldJob(row?.name);

/**
 * The judged subset, every other field passed through untouched — callers
 * depend on row IDENTITY downstream (the gate's supersession set is keyed on
 * it), so this filters and never rebuilds.
 *
 * @param {readonly unknown[]} rows
 */
export const selectJudgedRows = (rows) => rows.filter(isJudgedRow);

/**
 * The floor itself. Idempotent under `selectJudgedRows`, so passing an already
 * selected array and passing the raw one give the same answer and a caller
 * cannot get the order wrong.
 *
 * @param {readonly unknown[]} rows
 */
export const hasNoJudgedRows = (rows) => !rows.some(liftsFloor);
