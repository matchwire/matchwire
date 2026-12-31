#!/usr/bin/env node
// Fail-closed automerge check gate (docs/decisions/0007): is this head green?
// It judges the rows on the head alone and names no pull request, so a green is
// no approval: the stack driver asks it for each layer and then reads that
// layer's holds, commits and review receipt itself.
// Exits 0 only when every check-run on the head SHA is
// completed with an allowlisted conclusion (success/neutral/skipped) AND every
// commit status OTHER than the ephemeral deploy previews is success (an empty
// remainder counts as success).
// Anything else — a failing/pending/unknown row, zero check-runs, or ANY query
// error — exits non-zero with a one-line `automerge-gate: skip: …` reason.
//
// Fail-closed by design: a token without the Checks permission gets a 403, which
// must never be swallowed and interpreted as an empty green result. Any `gh`
// non-zero exit, unparsable payload, or a fetched-row count that disagrees with
// the API's total_count blocks the merge instead.
//
// Same-named check-runs are never deduped: the REST list (default
// filter=latest) returns the latest attempt per check *suite*, so same-named
// jobs from different workflows each appear as separate rows.
// Every row is judged — a green row can never shadow a red same-named row by
// its name; only the workflow-run lineage below can forgive one.
//
// Two narrow supersession exceptions, one rule. First: a completed `cancelled`
// row is forgiven when ANY OTHER run (order-agnostic) of the SAME workflow on
// this head SHA concluded `success` or `skipped` — the fossil a
// `cancel-in-progress` concurrency group leaves behind when one workflow starts
// twice for one SHA through separate events. Both runs executed the same code
// under the same workflow definition, and a cancelled run carries no failure
// evidence that run ordering could hide; `skipped` counts because a workflow
// whose job conditions all reject this event can
// conclude skipped without producing a success. Second: a completed
// `failure` row is forgiven only when a LATER run (a larger run id) of the SAME
// workflow on this head SHA concluded `success` — the fossil a retitle leaves
// when `pr-title.yml` runs again on `edited`. The same workflow judged the same
// code again, after the failure, and passed it; that is the fact a `gh run
// rerun` of the red run produces too, with the old row left visible, and it has
// the shape of what GitHub itself reads (the newest suite per context and workflow, which
// the run id approximates — docs/decisions/0007). A green run from
// BEFORE the failure, a green run of another workflow, and a later run that
// also failed forgive nothing. The rule itself lives in
// `supersede-cancelled.mjs`, shared with `watch-pr.mjs` and
// `layer-checks.mjs`; this file only adapts REST payloads to its
// opaque lineage keys and its numeric order key, and writes the log lines.
// Lineage is resolved via workflow runs (`check_suite_id` → run), never by
// check-run name. Everything else — any other non-green conclusion, a fossil
// without its forgiving run, an unresolvable lineage, or a workflow-runs query
// failure — still blocks, and each unforgiven fossil logs its reason before the
// verdict. With zero cancelled or failed rows the workflow-runs API is never
// queried.
//
// One narrow status exclusion: Railway's PR preview deploys are the one
// commit-status producer besides the approval (`claude-approved`, which the
// gate judges like any other status), and they grade an ephemeral
// environment rather than the diff — `main`'s ruleset never required them, and
// a preview whose Postgres cloned without credentials was blocking stacks
// GitHub itself reported MERGEABLE. Which contexts those are lives in
// `deploy-preview.mjs`, shared with `watch-pr.mjs`; this file
// only adapts REST's `status.context` to it, rolls up what remains, and
// writes the log lines. Everything else keeps the fail-closed stance: an unknown
// producer blocks.
//
// The zero-check-run floor itself — which rows are judged, and that none of them
// means abstain rather than merge — lives in `judged-rows.mjs`, shared
// with `watch-pr.mjs`. This file only tags the endpoint's rows
// as check-runs and writes the log lines.
//
// One class of read failure is NOT a skip (docs/decisions/0007): a read GitHub
// transiently failed to answer — a 5xx, or no response — is read again
// (`read-retry.ts`, at most twice, on the run's shared pause budget), and one
// still unanswered ends the gate with exit 3 and an `automerge-gate: unread: …`
// line. Exit 1 says "this head is not mergeable now"; exit 3 says "nobody could
// tell", and the loop counts it as a failure instead of a quiet pass-over. A
// caller that only asks zero-or-not is unaffected: both refuse the merge.
//
// Exit codes: 0 = green; 1 = skip (reason printed); 2 = usage; 3 = unread.
//
// Runs under GITHUB_TOKEN (checks:read + statuses:read + actions:read), never the merge token.
// Started by path, by the stack driver for each layer (`automerge-stack.mjs`) and
// by the step that carries Renovate's pull requests (`update-apply.mjs`); also
// runnable manually:
//   REPO=<owner>/<repo> node packages/harness/src/automerge-gate.mjs --sha <head-sha>
import { isDeployPreview } from "./deploy-preview.mjs";
import { loadHarnessConfig } from "./harness-config.mjs";
import { repoRoot } from "./repo-root.mjs";
import {
  NO_JUDGED_ROWS_REASON,
  SELF_CHECK_NAME,
  hasNoJudgedRows,
  selectJudgedRows,
} from "./judged-rows.mjs";
// The `total_count` envelope paging rule — its page bounds, its loop and its
// partial-read identity — lives in one module, shared with the whole-stack merge
// driver (paged-read.mjs) so a short read cannot block a merge here and
// be acted on there.
import { readPagedEnvelope } from "./paged-read.mjs";
import { UNREAD_EXIT, noteUnread, readJson, transientRead } from "./read-retry.ts";
import { supersedeCancelled } from "./supersede-cancelled.mjs";

const GREEN_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

// GitHub's own `state` rolls up EVERY status, so once the previews are removed
// the remainder has to be rolled up here. Fail-closed: only an all-`success`
// remainder is success, and any state this does not recognise returns
// `unknown`, which the verdict below refuses.
function deriveCombinedState(statuses) {
  if (statuses.length === 0) return "success";
  for (const decisive of ["failure", "error", "pending"]) {
    if (statuses.some((status) => status?.state === decisive)) return decisive;
  }
  return statuses.every((status) => status?.state === "success") ? "success" : "unknown";
}

// Every read, under the gate token, read again while GitHub transiently fails.
const gateEnv = { ...process.env, GH_TOKEN: process.env.GATE_TOKEN ?? process.env.GH_TOKEN };
const read = (path) => readJson(path, gateEnv);

function skip(reason) {
  console.log(`automerge-gate: skip: ${reason}`);
  process.exit(1);
}

// Ends the gate when `failure` is a read GitHub transiently failed to answer
// even after its retries; returns otherwise.
function exitIfUnread(failure) {
  if (!transientRead(failure)) return;
  console.log(`automerge-gate: unread: ${noteUnread(failure)}`);
  process.exit(UNREAD_EXIT);
}

const args = process.argv.slice(2);
// `REPO`/`GH_REPO` first; with neither, the consumer's `harness.config.mjs`
// `repository` — read only then, so a run with the env set never
// opens the file.
const repo =
  process.env.REPO || process.env.GH_REPO || (await loadHarnessConfig(repoRoot())).repository;
const sha = args[0] === "--sha" ? args[1] : undefined;
if (!repo || !sha) {
  console.error(
    "usage: REPO=<owner>/<repo> node packages/harness/src/automerge-gate.mjs --sha <head-sha>",
  );
  process.exit(2);
}
console.log(`automerge-gate: judging ${repo}@${sha}`);

// The paged list fetch, whose fetched-row count is verified against the API's
// total_count — a silent partial read must block, not merge. The loop and that
// identity are the shared rule (`./paged-read.mjs`); what stays here is the
// VERB. The module throws, and each reason becomes one of this gate's skip
// sentences, which is where a reader of an automerge run log meets it.
//
// `base` must end in `?` or `&`; `key` names the payload's list property, and
// `label` names the endpoint in those sentences — the two differ, because
// `check_runs` is not what a human reading the log is looking for.
function fetchPaged(base, key, label) {
  try {
    return readPagedEnvelope(read, base, key);
  } catch (error) {
    exitIfUnread(error);
    if (error?.reason === "partial") {
      skip(
        `gate query failed (fetched ${error.fetched} ${label}, API total_count=${error.totalCount})`,
      );
    }
    if (error?.reason === "malformed") skip(`gate query failed (malformed ${label} payload)`);
    // Anything else is a read that never answered — including an error this
    // mapping does not recognise, which ends in the same refusal. An uncaught
    // throw would exit 1 too, so what this buys is not the exit code but the
    // reason line: the run log keeps the gate's own word for why it refused.
    skip(`gate query failed (${label} query error)`);
  }
}

const checkRunRows = fetchPaged(
  `repos/${repo}/commits/${sha}/check-runs?`,
  "check_runs",
  "check-runs",
);

let combined;
try {
  combined = read(`repos/${repo}/commits/${sha}/status`);
} catch (error) {
  exitIfUnread(error);
  skip("gate query failed (combined-status query error)");
}
if (typeof combined?.state !== "string" || !Array.isArray(combined.statuses)) {
  skip("gate query failed (malformed combined-status payload)");
}
// Deploy previews are excluded (`./deploy-preview.mjs`); what is left is
// rolled up here. GitHub reports an empty list as state "pending", so
// emptiness — not the state — is the success signal, and an all-preview list
// is empty by the same rule.
const previewStatuses = combined.statuses.filter((status) => isDeployPreview(status?.context));
const judgedStatuses = combined.statuses.filter((status) => !isDeployPreview(status?.context));
const combinedState = deriveCombinedState(judgedStatuses);

// Log EVERY decision input before the verdict: a post-incident reader must be
// able to reconstruct the judgment from the automerge run log alone.
for (const row of checkRunRows) {
  console.log(
    `automerge-gate: check-run name=${row.name} status=${row.status} conclusion=${row.conclusion ?? ""} suite=${row.check_suite?.id ?? ""} app=${row.app?.slug ?? ""}`,
  );
}
// Which rows count lives in `./judged-rows.mjs`, shared with the watcher; this
// file only tags them as check-runs (both are, at this endpoint) and writes
// the log lines. The tag is added by spread, so `check_suite`/`status`/
// `conclusion` ride along and the supersession set below can key on identity.
const judged = selectJudgedRows(checkRunRows.map((row) => ({ ...row, checkRun: true })));
console.log(
  // Both counts are one number here — a mismatch already skipped above.
  `automerge-gate: check-runs fetched=${checkRunRows.length} total_count=${checkRunRows.length} judged=${judged.length} (excluding "${SELF_CHECK_NAME}")`,
);
// Every excluded context by name and state: the exclusion is a merge decision
// input like any other, and a post-incident reader must see which statuses were
// set aside — not merely that some were.
for (const status of previewStatuses) {
  console.log(
    `automerge-gate: excluded deploy-preview status context=${status?.context} state=${status?.state}`,
  );
}
console.log(
  `automerge-gate: combined status state=${combined.state} statuses=${combined.statuses.length} effective=${combinedState} excluded=${previewStatuses.length} judged=${judgedStatuses.length}`,
);

// No judged row but a merge hold's means that the checks have not reported or
// cannot be seen — both non-mergeable. The floor and its reason are the
// watcher's too (`./judged-rows.mjs`).
if (hasNoJudgedRows(judged)) skip(NO_JUDGED_ROWS_REASON);

// Supersession (see header): forgive a cancelled row
// only when another run of the SAME workflow on this SHA concluded green
// (success/skipped), order-agnostic, and a failed row only when a LATER run of
// the same workflow concluded success — both matched through the workflow-run
// lineage (check_suite id → run), never by check-run name (docs/decisions/0007:
// a green row must not shadow a red same-named row). Every unforgiven fossil
// logs its reason so the next incident is diagnosable from the run log.
// A red or pending head with zero fossils makes zero extra API calls.
const superseded = new Set();
const FOSSIL_CONCLUSIONS = new Set(["cancelled", "failure"]);
const fossilRows = judged.filter(
  (row) => row.status === "completed" && FOSSIL_CONCLUSIONS.has(row.conclusion),
);
if (fossilRows.length > 0) {
  const workflowRuns = fetchPaged(
    `repos/${repo}/actions/runs?head_sha=${sha}&`,
    "workflow_runs",
    "workflow-runs",
  );
  const runBySuite = new Map();
  for (const wfRun of workflowRuns) {
    if (typeof wfRun?.check_suite_id === "number") runBySuite.set(wfRun.check_suite_id, wfRun);
  }
  // The adapter: REST ids are the lineage keys, and a non-numeric id is no key
  // at all — the shared rule then reports an unresolvable lineage. The run id
  // is also the creation-order key a failed row is placed in time by.
  const id = (value) => (typeof value === "number" ? value : null);
  const { decisions } = supersedeCancelled(
    fossilRows.map((row) => {
      const origin = runBySuite.get(row.check_suite?.id);
      return {
        row,
        workflow: id(origin?.workflow_id),
        run: id(origin?.id),
        conclusion: row.conclusion,
        order: id(origin?.id),
      };
    }),
    workflowRuns.map((wfRun) => ({
      workflow: id(wfRun?.workflow_id),
      run: id(wfRun?.id),
      conclusion: wfRun?.conclusion,
      order: id(wfRun?.id),
    })),
  );
  // The log's own word for each fossil kind: `cancelled` / `failed`.
  const KIND = { cancelled: "cancelled", failure: "failed" };
  const WHY = {
    "no-green-sibling": "no green sibling run",
    "no-later-success": "no later success run",
    "unresolvable-order": "unresolvable order",
  };
  for (const decision of decisions) {
    const { row, workflow, run, by, reason } = decision;
    const kind = KIND[decision.conclusion];
    // Every unforgiven row logs its reason, so a blocked supersession is
    // distinguishable from a missing one in the run log.
    if (!decision.superseded) {
      console.log(
        reason === "unresolvable-lineage"
          ? `automerge-gate: ${kind} check-run name=${row.name} suite=${row.check_suite?.id ?? ""} not superseded (unresolvable lineage)`
          : `automerge-gate: ${kind} check-run name=${row.name} suite=${row.check_suite?.id} run=${run} not superseded (${WHY[reason] ?? reason}, workflow=${workflow})`,
      );
      continue;
    }
    console.log(
      `automerge-gate: superseded ${kind} check-run name=${row.name} suite=${row.check_suite?.id} run=${run} by ${by.run > run ? "newer" : "older"} ${by.conclusion} run=${by.run} (workflow ${workflow})`,
    );
    superseded.add(row);
  }
}

function isFailingRow(row) {
  return (
    row.status === "completed" && !GREEN_CONCLUSIONS.has(row.conclusion) && !superseded.has(row)
  );
}

// Green is an allowlist, not a blocklist: unknown conclusions/states block.
const failing = judged.some((row) => isFailingRow(row));
const pending = judged.some((row) => row.status !== "completed");
const isRed = failing || combinedState === "failure" || combinedState === "error";
if (isRed) skip("failing checks");
if (pending || combinedState === "pending") skip("checks pending");
if (combinedState !== "success") skip(`failing checks (combined status ${combinedState})`);

console.log(
  `automerge-gate: green — ${judged.length} check-run(s) green, combined status success (${judgedStatuses.length} judged, ${previewStatuses.length} deploy-preview excluded)`,
);
