// Is one stack layer's head GREEN (docs/decisions/0007), read off a GraphQL
// statusCheckRollup — the rule the pull-request watcher needs about its SIBLING
// layers, and the row normalisation it already applies to its own.
//
// A native stack merges whole (docs/decisions/0150): `automerge-stack.mjs` runs
// `automerge-gate.mjs` per layer and merges only when all of them pass.
// `stack-hold.mjs` gave the watcher the CHEAP half of that conjunction
// — draft, opt-out label, approval, head SHA, the open run's shape — leaving out
// the gate's own question. One layer can still be running E2E while its siblings
// are approved and green; those siblings must not declare `automerge stalled`
// and print a recipe that would skip on `gate not green`.
//
// Pure functions only: nothing here starts a subprocess, reads the environment,
// or names a repository — the invariant `stack-hold.mjs`, `judged-rows.mjs` and
// `deploy-preview.mjs` keep, and what lets a watcher holding no token beyond read
// share a decision with a script that merges. The caller fetches the rollup.
//
// The reduction is the GATE's, assembled from the modules the gate itself uses,
// so the two cannot answer one head two ways: deploy previews excluded
// (`deploy-preview.mjs`), the gate's own job and the zero-judged-rows floor from
// `judged-rows.mjs`, a CANCELLED fossil forgiven by a green sibling run and a
// FAILED one forgiven by a later successful run of its workflow
// (`supersede-cancelled.mjs`). Measured against `automerge-gate.mjs --sha` on
// thirteen real layer heads, the two agreed on every one, a CANCELLED
// `commitlint` row included.
//
// No verdict is ever DEFERRED the way `watch-pr.mjs` defers its own (`awaiting
// successor run:`, ADR-0007): the watched PR exits on its verdict, while a
// sibling's only answer either way is "wait". So the weaker lineage below just
// holds, which is the cheap direction for the reason `stack-hold.mjs` states at
// length — a suppressed real stall costs delay, bounded by `automerge.yml`'s
// cron sweep, while a false stall repeats on every layer at once and burns the
// baseline of each new start of the watch (ADR-0087).
import { APPROVED_LABEL, isMergeHoldJob } from "./approval-convention.mjs";
import { isDeployPreview } from "./deploy-preview.mjs";
import { NO_JUDGED_ROWS_REASON, hasNoJudgedRows, isJudgedRow } from "./judged-rows.mjs";
import { SUPERSEDING_CONCLUSIONS, supersedeCancelled } from "./supersede-cancelled.mjs";

/** A rollup row is green iff completed with an allowlisted conclusion. */
const GREEN_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * The gate's own two words for a head that is not green, spelled exactly as
 * `automerge-gate.mjs` prints them. Not imported — the gate is an executable
 * script that queries GitHub on import — so a test reads the gate's source and
 * pins both the words and their ORDER. A watcher reciting a word the gate does
 * not use is one classification away from disagreeing with the gate.
 */
export const FAILING_CHECKS_REASON = "failing checks";
export const CHECKS_PENDING_REASON = "checks pending";

/**
 * The third kind, and the one the gate does NOT have: a CANCELLED row the gate
 * forgives (green sibling run, same head) whose NAME is a required context of
 * the base branch. The gate reads such a layer green; GitHub reads the newest
 * row per context name and workflow and refuses the stack merge on it, and the merge path
 * then re-runs the fossil (`repaint-cancelled.mjs`, ADR-0007). Until that
 * re-run finishes, the stack is held by nothing the other two kinds can name,
 * and the watcher would print `watching (no change)` while nothing moves.
 * Reported LAST: a layer that is red or still running says that first, since
 * the fossil only matters once everything else on the head is green.
 */
export const CANCELLED_REQUIRED_REASON = "cancelled required row";

/**
 * The clause a sibling-layer hold prints for that kind: the layer, the first
 * name (sorted) and how many more the same layer carries.
 *
 * @param {number | null} pr The layer.
 * @param {readonly string[]} names Sorted, de-duplicated required names.
 */
export const cancelledRequiredClause = (pr, names) =>
  `${CANCELLED_REQUIRED_REASON} on #${pr}: ${names[0]}` +
  (names.length > 1 ? ` (+${names.length - 1} more)` : "");

/**
 * What a caller says when the LAYER ROLLUP payload could not be read — fail-closed
 * and named, so the suppression is never silent (ADR-0087). Deliberately unlike
 * `stack-hold.mjs`'s `LAYERS_UNREADABLE_REASON` and unlike every clause
 * `layerHoldReason` returns: a reader has to tell three things apart — a person
 * holding the stack, a watcher blind to the layer LIST, one blind to its CHECKS.
 */
export const LAYER_ROLLUPS_UNREADABLE_REASON = "layer check rollups unreadable";

/**
 * Layers a caller may project into one read before the answer stops being
 * evidence. The batched query costs about 302 bytes per layer (measured on the
 * shipped query, 3.61 KB for twelve), so fifty is 14.9 KB — a safety valve rather than a
 * measured ceiling, failing CLOSED on a stack past it. What it bounds is what the
 * caller PROJECTS into one read, which is not necessarily every layer: a caller
 * that leaves out the rows this rule promises to skip spends the valve on the
 * rest.
 */
export const MAX_LAYERS = 50;

// `detailsUrl` addresses the job inside its workflow run — the only place the
// rollup carries a run id.
const runIdOf = (detailsUrl) =>
  (typeof detailsUrl === "string" ? /\/actions\/runs\/(\d+)/.exec(detailsUrl)?.[1] : null) ?? null;

/**
 * One `statusCheckRollup` node, normalised to the row shape the stall detector
 * already reads. `watch-pr.mjs` consumes THIS function for its own layer, so one
 * implementation classifies the watched pull request and its siblings — two
 * mappings for one thing have drifted apart before (ADR-0007). A node carrying neither
 * `status` nor `state` falls to the CHECK-RUN side, the fail-closed direction: a
 * check run is a JUDGED row, so an unrecognisable node counts toward the floor
 * and the failure buckets instead of vanishing from both.
 *
 * @param {unknown} node One rollup node: a CheckRun or a StatusContext.
 */
export function rollupRow(node) {
  // Check-run rows carry status/conclusion; StatusContext rows (commit statuses)
  // carry only `state` and would otherwise read as permanently non-green, muting
  // the stall event on exactly the PRs that stall. They carry no
  // workflow lineage either, so they never supersede.
  const isStatusContext = node?.status == null && typeof node?.state === "string";
  const completed = isStatusContext
    ? node.state !== "PENDING" && node.state !== "EXPECTED"
    : node?.status === "COMPLETED";
  return {
    name: node?.name ?? node?.context ?? "(unnamed)",
    url: node?.detailsUrl ?? node?.targetUrl ?? "(no url)",
    completed,
    // Not a merge-decision input (ADR-0007), and only a StatusContext row can be
    // one — a check run borrowing the name is a producer the gate judges.
    preview: isStatusContext && isDeployPreview(node?.context),
    // The approval status and the merge-hold jobs' rows restate the label and
    // the hold labels the readers already read off the pull request
    // (`approval-convention.mjs`), so they are no check to judge or to repair.
    signal: isStatusContext ? node?.context === APPROVED_LABEL : isMergeHoldJob(node?.name),
    state: isStatusContext ? node.state : null,
    green: isStatusContext
      ? node.state === "SUCCESS"
      : completed && GREEN_CONCLUSIONS.has(node?.conclusion),
    cancelled: !isStatusContext && completed && node?.conclusion === "CANCELLED",
    // The second fossil kind (ADR-0007): a FAILED check run, which only a LATER
    // successful run of the same workflow forgives.
    failed: !isStatusContext && completed && node?.conclusion === "FAILURE",
    // What a run must have produced to forgive a failed row: at least one
    // SUCCESS, since a run that skipped everything judged nothing.
    succeeded: !isStatusContext && completed && node?.conclusion === "SUCCESS",
    // The shared rule speaks REST's lowercase conclusions; the rollup speaks
    // GraphQL's uppercase ones. This is the whole translation.
    forgiving:
      !isStatusContext &&
      completed &&
      SUPERSEDING_CONCLUSIONS.has(String(node?.conclusion ?? "").toLowerCase()),
    workflow: isStatusContext ? null : (node?.workflowName ?? null),
    run: isStatusContext ? null : runIdOf(node?.detailsUrl),
    // The row TYPE, which the gate gets for free from two separate endpoints and
    // a rollup reader derives — the whole adapter the floor needs.
    checkRun: !isStatusContext,
  };
}

/**
 * The rollup-derived lineage, in the shape `supersedeCancelled` takes. A run
 * EXISTS here only where it left a rollup row; its conclusion is derived,
 * counting green only when every row it left behind is SUCCESS/SKIPPED (and
 * `success` only when at least one of them is SUCCESS — a run that skipped every
 * job concludes `skipped`, which forgives a cancelled row and not a failed one);
 * and its key is the workflow's display NAME plus the run id inside
 * `detailsUrl`. Both weaknesses narrow forgiveness rather than widen it
 * (ADR-0007). The creation-order key a failed row is placed in time by is that
 * same run id as a number, so the ordered rule holds on this path exactly as on
 * the run set. `green` alone folds "still running" and "finished red" into one
 * false, and those are the two futures a fossil's verdict turns on — `pending`
 * is that second bit, derived over the same rows in the same pass, and
 * `watch-pr.mjs`'s deferral is its only reader (a sibling layer holds either
 * way).
 *
 * @param {readonly ReturnType<typeof rollupRow>[]} rows Every row on the head.
 * @param {readonly ReturnType<typeof rollupRow>[]} fossilRows The CANCELLED and
 *   FAILED subset.
 */
export function rollupLineage(rows, fossilRows) {
  const runs = new Map();
  for (const row of rows) {
    if (row.workflow === null || row.run === null) continue;
    const key = JSON.stringify([row.workflow, row.run]);
    const run = runs.get(key) ?? {
      workflow: row.workflow,
      run: row.run,
      green: true,
      succeeded: false,
      pending: false,
    };
    run.green &&= row.forgiving;
    run.succeeded ||= row.succeeded;
    run.pending ||= !row.completed;
    runs.set(key, run);
  }
  return {
    cancelled: fossilRows.map((row) => ({
      row,
      workflow: row.workflow,
      run: row.run,
      conclusion: row.failed ? "failure" : "cancelled",
      order: orderOf(row.run),
    })),
    runList: [...runs.values()].map((run) => ({
      workflow: run.workflow,
      run: run.run,
      conclusion: runConclusion(run),
      order: orderOf(run.run),
      pending: run.pending,
    })),
  };
}

// The rollup's run id is a digit string out of `detailsUrl`; as a number it is
// GitHub's creation order. Anything else is no order (the rule fails closed).
const orderOf = (run) => (typeof run === "string" && /^\d+$/.test(run) ? Number(run) : null);

function runConclusion(run) {
  if (!run.green) return null;
  return run.succeeded ? "success" : "skipped";
}

/**
 * Why this ONE layer's head is not green, or `null` when it is — as the CLAUSE a
 * caller prints and the KIND a caller latches on. The two are separate because
 * a caller latching on "have I already reported this?" must not read a changed
 * row LIST as a new observation: while CI spins up the pending rows genuinely
 * differ every poll, and a latch keyed on the whole clause then resets every
 * poll, never reaches its threshold, and goes silent for the whole watch — the
 * failure ADR-0087 bans, arrived at from the other side.
 *
 * The gate's order, kept: the floor first (zero judged rows is an abstention, not
 * a green), then failing before pending, so a head carrying both gets one answer
 * from both instruments. The clause names the ROWS, sorted and de-duplicated: a
 * bare "not green" would be the silent suppression ADR-0087 bans.
 *
 * `acknowledged` is the watcher's ACKNOWLEDGED SET (ADR-0087): the names its
 * `--ack-standing` baseline announced as standing failures on its own head. A
 * COMPLETED non-green row carrying one of those names is not counted as failing
 * here, because the rule of DELIVERY.md Gate 2 is that a red every pull request shows
 * alike — the same workflow leaving the same name red on every layer — is no
 * reason to wait, and forgiving it by NAME on a sibling is that rule read off
 * the stack. The forgiveness is narrow on purpose: a PENDING row keeps holding
 * whatever its name (the stack has not settled), an acknowledged row still
 * counts toward the floor (it is a judged row the gate refuses, not a row that
 * vanished), and a red under any OTHER name holds as before. Anything that is
 * not a `Set` forgives nothing — the fail-closed direction. The option reaches
 * only this file's one importer, the watcher; the merge gate never sees it and
 * stays fail-closed on such a head.
 *
 * `requiredContexts` is the base branch's required-context set (from
 * `repos/{repo}/rules/branches/{base}`), read once by the caller; anything that
 * is not a `Set` — the read failed, the caller holds no such read — reports no
 * cancelled-required hold at all. Fail-OPEN on purpose and on this kind only:
 * the caller reports and merges nothing, and a hold this kind fails to name is
 * the pre-existing silence, never a wrong merge.
 *
 * @param {unknown} nodes This head's `statusCheckRollup` nodes.
 * @param {{ acknowledged?: unknown, requiredContexts?: unknown }} [options]
 * @returns {{kind: string, reason: string, names?: string[]} | null}
 */
export function layerChecksVerdict(nodes, { acknowledged, requiredContexts } = {}) {
  const acked = acknowledged instanceof Set ? acknowledged : new Set();
  const rows = (Array.isArray(nodes) ? nodes : []).map(rollupRow);
  // Asked of the whole set rather than of the failure buckets: a preview is a
  // StatusContext and so was never a judged row to begin with.
  if (hasNoJudgedRows(rows)) {
    return { kind: NO_JUDGED_ROWS_REASON, reason: NO_JUDGED_ROWS_REASON };
  }
  const cancelledRows = rows.filter((row) => row.cancelled);
  const { cancelled, runList } = rollupLineage(
    rows,
    rows.filter((row) => row.cancelled || row.failed),
  );
  const { superseded } = supersedeCancelled(cancelled, runList);
  const failing = [];
  const pending = [];
  for (const row of rows) {
    if (row.preview) continue; // excluded from the decision, both buckets (ADR-0007)
    // The approval status is the layer's label, read off the layer already. A
    // merge-hold row is judged here as the gate judges it: a held layer holds
    // the stack by its label (`stack-hold.mjs`) whatever its rows say.
    if (row.signal && !row.checkRun) continue;
    // The gate's own job, excluded there or it waits on itself — and excluded
    // here for the same reason, since a watcher that blocked on it would report
    // a layer as red for running the very check that is asking.
    if (row.checkRun && !isJudgedRow(row)) continue;
    // A green sibling run (cancelled) or a later success (failed) already
    // carried this workflow.
    if (superseded.has(row)) continue;
    if (row.green) continue;
    // Completed AND acknowledged: the watcher's own head wears this red too and
    // the loop already knows. Pending stays pending whatever the name.
    if (row.completed && acked.has(row.name)) continue;
    (row.completed ? failing : pending).push(row.name);
  }
  const verdictOf = (kind, names) => ({
    kind,
    reason: `has ${kind} [${[...new Set(names)].sort().join(",")}]`,
  });
  if (failing.length > 0) return verdictOf(FAILING_CHECKS_REASON, failing);
  if (pending.length > 0) return verdictOf(CHECKS_PENDING_REASON, pending);
  if (requiredContexts instanceof Set) {
    const fossils = cancelledRows
      .filter((row) => superseded.has(row) && requiredContexts.has(row.name))
      .map((row) => row.name);
    if (fossils.length > 0) {
      const names = [...new Set(fossils)].sort();
      return {
        kind: CANCELLED_REQUIRED_REASON,
        reason: `${CANCELLED_REQUIRED_REASON}: ${names.join(",")}`,
        names,
      };
    }
  }
  return null;
}

/**
 * The batched rollup read as layer entries — or `null` for anything that is not
 * one.
 *
 * Same shape check, and the same reason for it, as `parseOpenPullsPage`: a
 * subprocess's exit status is all that separates a payload from an error body
 * unless somebody looks at the bytes, and the real client prints a 404 body to
 * STDOUT. So the accepted shape is narrow — ONE JSON array of
 * `{pr:<number>, rows:<array>, total:<number>}` — and everything else answers
 * "unreadable", which answers "held". The empty ARRAY parses fine and is returned
 * as one: "no layers" differs from "no answer", and the caller refuses it a layer
 * at a time. `total` is the rollup's own `totalCount`, and requiring it to EQUAL
 * the rows projected is the gate's `fetched N, API total_count=M` check in the
 * other payload's clothes: without it a head past the page size comes back
 * silently short, and a short rollup reads GREEN — fail-OPEN, the one direction
 * that puts the false stall back.
 *
 * Where the caller's page size is the binding limit, that refusal is a PERMANENT
 * hold on that layer, and the gate would still have judged it (it paginates to
 * `MAX_PAGES × PER_PAGE`). That asymmetry is stated rather than closed: measured
 * across 24 real heads the rollups ran 24–37 rows against a
 * hundred-row page, so it is 63 rows of headroom away, and holding is the
 * direction this file takes whenever it cannot see.
 *
 * @param {unknown} payload The raw projected output.
 * @returns {{pr: number, rows: unknown[], total: number}[] | null} The entries as
 *   projected — `total` is checked here and PASSED THROUGH, never stripped, so a
 *   caller reading an entry sees the same three fields the query produced.
 */
export function parseLayerRollups(payload) {
  if (typeof payload !== "string") return null;
  const text = payload.trim();
  if (text === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // Fail-closed rather than truncating: vouching for a partial set is the one
  // direction that resurrects the false stall.
  if (parsed.length > MAX_LAYERS) return null;
  for (const entry of parsed) {
    const isNotJsonObject = entry === null || typeof entry !== "object" || Array.isArray(entry);
    if (isNotJsonObject) return null;
    if (typeof entry.pr !== "number" || !Array.isArray(entry.rows)) return null;
    if (typeof entry.total !== "number" || entry.total !== entry.rows.length) return null;
  }
  return parsed;
}

/**
 * Is any SIBLING layer's CI holding this stack, and which?
 *
 * The composite for a caller watching one layer, and the mirror of
 * `stackHoldReason`: shape check, then each layer bottom-to-top, the watched
 * pull request skipped, the first hold found reported because it is the lowest
 * and a stack merges bottom-up. `kind` rides beside `reason` for the latch's
 * sake (see `layerChecksVerdict`): `reason` is PRINTED, `kind` is COMPARED.
 *
 * `watchedPr` is skipped rather than judged, and the boundary is mechanical
 * (the watcher states the watched row's own reasons): a caller reaching this rule has
 * already judged its own checks, so re-answering them would put this file's
 * vocabulary on a row it has no business describing. A layer the payload does not
 * carry is UNREADABLE for that layer, named by its number — the projection and
 * the layer list disagree, so neither is evidence about that layer.
 *
 * `acknowledged` is passed through to every sibling's verdict unchanged (see
 * `layerChecksVerdict`); omitted, nothing is forgiven. `requiredContexts` is
 * passed through the same way; omitted, no cancelled-required hold is named.
 * That kind's clause names the LAYER as well as the row, because the layer is
 * what a reader re-runs against.
 *
 * @param {{ layers?: unknown, payload?: unknown, watchedPr?: unknown,
 *   acknowledged?: unknown, requiredContexts?: unknown }} input
 * @returns {{ pr: number | null, reason: string, kind: string } | null}
 */
export function stackChecksHoldReason({
  layers,
  payload,
  watchedPr,
  acknowledged,
  requiredContexts,
} = {}) {
  const unreadable = (pr) => ({
    pr,
    reason: LAYER_ROLLUPS_UNREADABLE_REASON,
    kind: LAYER_ROLLUPS_UNREADABLE_REASON,
  });
  const rollups = parseLayerRollups(payload);
  if (rollups === null) return unreadable(null);
  const byPr = new Map(rollups.map((entry) => [String(entry.pr), entry.rows]));
  for (const row of Array.isArray(layers) ? layers : []) {
    const number = row?.number ?? null;
    if (String(number) === String(watchedPr)) continue;
    const rows = byPr.get(String(number));
    if (rows === undefined) return unreadable(number);
    const verdict = layerChecksVerdict(rows, { acknowledged, requiredContexts });
    if (verdict === null) continue;
    if (verdict.kind === CANCELLED_REQUIRED_REASON) {
      return {
        pr: number,
        kind: verdict.kind,
        reason: cancelledRequiredClause(number, verdict.names),
      };
    }
    return { pr: number, kind: verdict.kind, reason: verdict.reason };
  }
  return null;
}
