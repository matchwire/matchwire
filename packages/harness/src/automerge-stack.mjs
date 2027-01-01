#!/usr/bin/env node
// Fail-closed whole-stack automerge (docs/decisions/0150): given the BOTTOM
// pull request of a native GitHub stack (the one automerge.yml enumerates —
// it targets the default branch), judge EVERY unmerged layer and, only when
// all of them are ready, merge the whole stack in one asynchronous merge.
//
// Ready, per layer: not draft, `claude-approved` present (ADR-0004), no
// opt-out label (do-not-merge/hold/wip — an opt-out on a layer holds that
// layer AND everything above it, because a stack merges bottom-up), the
// automerge-gate (ADR-0007) judges the head's rows green (`--sha`, rows only),
// and the review receipt admits that head — read once per layer, after the
// layer list is read again, right before the merge is sent. No commit of the
// layer carries the trailer of an update reader's patch (ADR-0209), read at
// that same moment. The first three — everything readable off the
// open-pull-request list — come from `stack-hold.mjs`, shared with the
// pull-request watcher so the two can never classify one held stack two ways.
// The gate stays here: it needs a second token and a child process per layer,
// which a read-only watcher has no business holding. Any layer not ready skips
// the whole run with a one-line reason — partial merges are deliberately not
// attempted: each partial merge restacks the remaining layers server-side,
// which re-runs their CI and review for no benefit when the stack is meant to
// merge together (ADR-0150: restack rounds cost hours).
//
// Before the first gate the driver reads the layers' review conversations. When
// one is open and the base branch requires them resolved, GitHub would refuse
// the merge, so the run ends there with a notice and exit 1 (ADR-0007). Another
// repository's branch may not require it, and an open one holds nothing there.
//
// The synchronous merge endpoints cannot merge a stacked pull request;
// the Stacks merge API is asynchronous — submit, then poll the returned uuid
// until merged/failed (public preview; see docs/decisions/0150 for the
// adoption context and endpoint contract).
//
// Tokens: reads and the merge submit run under GH_TOKEN (the release App's
// token — a merge by GITHUB_TOKEN would not trigger push-to-main workflows,
// ADR-0007); the gate child runs under GATE_TOKEN (GITHUB_TOKEN — the merge
// token asks for no Checks permission), and so do the repaint's own
// Checks/Actions reads, for the same reason. The one other write on the merge
// token is `gh run rerun`: GITHUB_TOKEN has no `actions: write` here and
// ADR-0007 refuses to grant it, so the merge token itself must carry Actions
// write — `gh run rerun` GETs the run before it POSTs, and a token without the
// permission fails that GET with 403 (ADR-0007).
//
// Exit codes: 0 = stack merged; 1 = skip (not ready, reason printed), or a wait
// for a review conversation, printed as a `::notice::`;
// 2 = usage; 3 = unread — a read on the way to the merge (the bottom pull
// request, the open list, a layer's commits, its gate or its admission) that
// GitHub transiently failed to answer even after `read-retry.ts` read it
// again, or one of this script's own reads under the merge token (the bottom
// pull request, the open list, a layer's commits) that found no quota left, or
// a read of the conversations or the branch rules that failed in any way;
// the loop counts each as a failure. A quota spent at a layer's gate or its
// admission, which read under GATE_TOKEN, is the skip of exit 1
// (docs/decisions/0007); 4 = merge submit/poll failed
// (message printed — the next automerge trigger re-evaluates from scratch);
// 5 = the merge was refused for a cancelled required check and the repaint
// below re-ran EVERY run it chose, so the refusal has already been answered
// and the loop writes a notice instead of a failure. The submit,
// the poll, the gap diagnosis and the repaint are not retried.
//
// One rejection class gets a repair pass before its exit 4 or 5: the server
// refusing the merge because a REQUIRED status check is `cancelled`
// (docs/decisions/0007). The gate forgives such a row when a green sibling run
// of the same workflow exists — a relaxation of JUDGEMENT, never a claim made
// to GitHub, which reads one latest row per context name and workflow and reads a cancelled
// one as not-green. So the two disagree by construction, the tools report the
// stack ready, and only the merge keeps failing (ADR-0007 counts the hand-typed
// re-runs this cost). This script therefore prints a manual re-run recipe
// unconditionally and, on top of that floor, re-runs the forgiven fossils once
// so the row GitHub reads latest becomes the green attempt. Re-evaluation is
// left to the existing `workflow_run` trigger and the cron backstop:
// waiting here would hold one pull request for a whole extra CI round. Every
// fence and reason code lives in `repaint-cancelled.mjs`.
// Only a repaint that chose at least one run and re-ran all of them ends in
// exit 5; no target, a read that stopped it, the cap, or a single failed
// re-run keeps exit 4 and the red run. A re-run moves its run to attempt 2,
// which the rule never chooses again, so one head reaches exit 5 at most
// twice (the second time only through the insurance's widening) before the
// next refusal finds nothing to repaint and is red again.
//
// Usage (from automerge.yml, or manually):
//   REPO=<owner>/<repo> GATE_TOKEN=<github-token> \
//     pnpm exec mw-automerge-stack <bottom-pr-number> \
//     [--poll-seconds N=10] [--timeout-seconds T=900]
import { admitReview, transport } from "./review-receipt.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPROVED_LABEL,
  COMMITS_UNREADABLE_REASON,
  pullCommitsPath,
  readerPatchRefusal,
} from "./approval-convention.mjs";
import { firstLine } from "./automerge-loop.mjs";
import { loadHarnessConfig } from "./harness-config.mjs";
// The `total_count` envelope paging rule — its page bounds, its loop and its
// partial-read identity — lives in one module, shared with the gate
// (paged-read.mjs) so a short read cannot block a merge there and be
// repainted from here. It throws; the verb stays below.
import { readPagedEnvelope } from "./paged-read.mjs";
import {
  UNREAD_EXIT,
  noteUnread,
  quotaRead,
  readJson,
  retryingTransport,
  transientRead,
} from "./read-retry.ts";
import { GitHubReadError, transient } from "./github-read.ts";
import { openConversations, requiresResolution } from "./open-conversations.ts";
// The repaint rule (its fences, its reason codes, its recipe) lives in one
// module; this file only adapts REST payloads to it and writes the log lines.
import {
  WORKFLOWS_DIR,
  approvalMutatingWorkflowPaths,
  formatRepaintRecipe,
  matchesCancelledRequiredCheckRejection,
  parseRequiredContexts,
  selectRepaintTargets,
} from "./repaint-cancelled.mjs";
import { repoRoot } from "./repo-root.mjs";
// The layer rule lives in one module so nothing else can classify a held stack a
// second way (stack-hold.mjs).
import {
  EMPTY_MERGED_LAYER_CLAUSE,
  MAX_PAGES as OPEN_PULLS_MAX_PAGES,
  OPEN_PULLS_PER_PAGE,
  OPEN_PULLS_TRUNCATED_REASON,
  emptyMergedDiff,
  gapPositions,
  layerHoldReason,
  layerLabelNames,
  layerRunReason,
  openPullsTruncated,
  optOutLabelOf,
  selectStackLayers,
  stackMembership,
} from "./stack-hold.mjs";

const GATE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "automerge-gate.mjs");
const SECOND_MS = 1000;
// The merge was refused and the repaint answered the refusal in full (see the
// exit codes above); `automerge-loop.mjs`'s `stackOutcome` reads it.
const REPAINTED_EXIT = 5;
// GitHub's whole refusal when an open conversation is the only reason. With a
// second reason the text goes on after this sentence, and that is a failure.
const CONVERSATION_REFUSAL =
  "A conversation must be resolved before this pull request can be merged.";

function usage() {
  console.error(
    "usage: REPO=<owner>/<repo> GATE_TOKEN=<token> pnpm exec mw-automerge-stack " +
      "<bottom-pr-number> [--poll-seconds N] [--timeout-seconds T]",
  );
  process.exit(2);
}

function skip(reason) {
  console.log(`automerge-stack: skip: ${reason}`);
  process.exit(1);
}

// Ends the run when `failure` is unread: a throw, or a blocked admission, that
// is a read GitHub transiently failed to answer even after its retries, or a
// throw from one of this script's own reads that found no quota left. Returns
// otherwise, and so for a quota spent inside a blocked admission, which the
// caller prints as a skip.
function exitIfUnread(failure) {
  if (!(transientRead(failure) || quotaRead(failure) || transient(failure?.failure))) return;
  console.log(`automerge-stack: unread: ${noteUnread(failure)}`);
  process.exit(UNREAD_EXIT);
}

function fail(reason) {
  console.log(`automerge-stack: FAILED: ${reason}`);
  process.exit(4);
}

// `REPO`/`GH_REPO` first; with neither, the consumer's `harness.config.mjs`
// `repository` — read only then, so a run with the env set never
// opens the file.
const repo =
  process.env.REPO || process.env.GH_REPO || (await loadHarnessConfig(repoRoot())).repository;
const options = { "--poll-seconds": 10, "--timeout-seconds": 900 };
let bottomPr;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (Object.hasOwn(options, argv[i])) {
    const value = Number(argv[i + 1]);
    if (!Number.isFinite(value) || value <= 0) usage();
    options[argv[i]] = value;
    i += 1;
  } else if (bottomPr === undefined && /^\d+$/.test(argv[i])) {
    bottomPr = argv[i];
  } else {
    usage();
  }
}
if (!repo || bottomPr === undefined) usage();

function api(args) {
  return JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }));
}

// The Checks and Actions APIs, read under the SAME token the gate child gets.
// The merge token cannot call the Checks API (see Tokens above), and
// `actions: read` is granted to GITHUB_TOKEN in automerge.yml — so the repaint's
// evidence reads must not inherit the ambient merge token the way `api()` does.
// The re-run write below deliberately still uses that one: GITHUB_TOKEN holds no
// `actions: write`, and this decision refuses to grant it (docs/decisions/0007).
function gateApi(args) {
  return JSON.parse(
    execFileSync("gh", ["api", ...args], {
      encoding: "utf8",
      env: { ...process.env, GH_TOKEN: process.env.GATE_TOKEN ?? process.env.GH_TOKEN },
    }),
  );
}

let bottom;
try {
  bottom = readJson(`repos/${repo}/pulls/${bottomPr}`);
} catch (error) {
  exitIfUnread(error);
  skip("query failed (cannot read the bottom pull request)");
}

// Enumerate the stack's OPEN layers from the open-PR list (documented fields
// only: every stacked PR carries the stack object). This endpoint answers with a
// BARE ARRAY and no `total_count`, so the fetched-count identity the repaint's
// `gatePagedRows` runs below has nothing to compare here: what bounds this
// read is the page cap alone, and a read that ENDS at the cap cannot be told
// from one the cap cut short. The rule for that lives with the watcher's
// (stack-hold.mjs), because both readers of this endpoint have to answer
// a clipped list the same way.
function readOpenRows() {
  let openRows = [];
  let pagesRead = 0;
  let lastPageRowCount = 0;
  for (let page = 1; page <= OPEN_PULLS_MAX_PAGES; page += 1) {
    let rows;
    try {
      rows = readJson(
        `repos/${repo}/pulls?state=open&per_page=${OPEN_PULLS_PER_PAGE}&page=${page}`,
      );
    } catch (error) {
      exitIfUnread(error);
      skip("query failed (open pull request list)");
    }
    if (!Array.isArray(rows)) skip("query failed (malformed open pull request list)");
    openRows = openRows.concat(rows);
    pagesRead = page;
    lastPageRowCount = rows.length;
    if (rows.length < OPEN_PULLS_PER_PAGE) break;
  }
  // Before ANY layer is judged: a truncated list is not a short list. This
  // endpoint sorts by `created` descending, so what a clipped read drops is the
  // OLDEST rows — and a stack's layers are created bottom-up, which makes the
  // dropped ones the BOTTOM layers and leaves a survivor set that runs contiguously
  // to the top, the exact shape the structural check below passes. What
  // refuses that set afterwards, the bottom layer's missing row and on the
  // second read the comparison with the first, does not name the cap.
  if (openPullsTruncated(pagesRead, lastPageRowCount)) skip(OPEN_PULLS_TRUNCATED_REASON);
  return openRows;
}
// Membership comes off the bottom layer's OWN ROW in that list, never off the
// single pull request read above: that read does not reliably carry `stack`
// (ADR-0150), and the list rows do. The single read stays for the base ref the
// repaint keys on and for its unread handling.
const openRows = readOpenRows();
const bottomMembership = stackMembership(openRows, bottomPr);
if (bottomMembership.state === "unstacked") {
  skip(`#${bottomPr} carries no stack object — not a stacked pull request`);
}
if (bottomMembership.state === "unreadable") {
  skip(`#${bottomPr} stack membership unreadable (${bottomMembership.reason})`);
}
const stack = bottomMembership.stack;
console.log(
  `automerge-stack: #${bottomPr} is stack #${stack.number} position ${stack.position}/${stack.size}`,
);
const layers = selectStackLayers(openRows, stack.number);

function closedPullsPage(page) {
  const rows = api([
    `repos/${repo}/pulls?state=closed&per_page=${OPEN_PULLS_PER_PAGE}&page=${page}`,
  ]);
  if (!Array.isArray(rows)) throw new Error("malformed");
  return rows;
}

function sayEmptyMergedRecovery(full, gapRow, say, position) {
  const branch = full?.head?.ref ?? gapRow?.head?.ref ?? "<layer-branch>";
  const bottomOpen = layers[0]?.head?.ref ?? `PR #${layers[0]?.number}'s branch`;
  say(`gap position ${position} (#${gapRow.number}): ${EMPTY_MERGED_LAYER_CLAUSE}`);
  say(
    `recovery: find the pre-sync SHA with git reflog ${branch}, then cherry-pick that layer's commits onto the lowest open layer (${bottomOpen})`,
  );
  say(
    "recovery: push again with gh stack sync, then run pnpm exec mw-verify-stack-sync to check that every layer ref advanced (trust the ✓ only after reading exit 0)",
  );
}

// The open layers must be one contiguous run ending at the top of the stack
// (merged layers vanish from the bottom only — stacks merge bottom-up). Any
// gap or a missing top means a state this script does not understand: block.
//
// But BEFORE the skip, diagnose the gap: an accident recorded in ADR-0150 left
// exactly this shape behind — the sync converged a layer's ref, GitHub
// auto-marked its diff-empty PR merged, and the ledger read "merged" while the
// layer's content had reached no branch. The diagnosis is fail-open printing
// only: the judgement lives in `stack-hold.mjs` (gapPositions/emptyMergedDiff,
// beside the layer rules for the same one-classifier reason), this pass only
// prints, an unreadable API answer prints "undetermined" instead of a verdict, and
// the skip's exit 1 contract to automerge.yml is unchanged either way.
function diagnoseGapLayers() {
  const say = (line) => console.log(`automerge-stack: ${line}`);
  const gaps = gapPositions(layers, stack.size);
  if (gaps.length === 0) return;
  // The gap layers left the OPEN list, so they sit in the closed one. Same
  // paging bounds as the open read; membership is the stack object, as ever.
  let closedRows = [];
  try {
    for (let page = 1; page <= OPEN_PULLS_MAX_PAGES; page += 1) {
      const rows = closedPullsPage(page);
      closedRows = closedRows.concat(rows.filter((row) => row?.stack?.number === stack.number));
      if (rows.length < OPEN_PULLS_PER_PAGE) break;
    }
  } catch {
    say(`gap position(s) ${gaps.join(",")}: undetermined(closed pull request list unreadable)`);
    return;
  }
  for (const position of gaps) {
    const gapRow = closedRows.find((closed) => closed?.stack?.position === position);
    if (!gapRow) {
      say(`gap position ${position}: undetermined(no closed pull request carries this position)`);
      continue;
    }
    // The list row carries no additions/deletions (measured) — one read per
    // gap layer, and a gap is at most a handful of layers.
    let full;
    try {
      full = api([`repos/${repo}/pulls/${gapRow.number}`]);
    } catch {
      say(`gap position ${position} (#${gapRow.number}): undetermined(pull request read failed)`);
      continue;
    }
    const verdict = emptyMergedDiff(full);
    if (verdict === null) {
      say(
        `gap position ${position} (#${gapRow.number}): undetermined(additions/deletions unreadable)`,
      );
      continue;
    }
    if (verdict === false) {
      say(
        `gap position ${position} (#${gapRow.number}): merged/closed with a real diff — not the empty-merged shape`,
      );
      continue;
    }
    sayEmptyMergedRecovery(full, gapRow, say, position);
  }
}
const runReason = layerRunReason(layers, stack.size);
if (runReason !== null) {
  diagnoseGapLayers();
  skip(runReason);
}

// Judge every layer, log every decision input, and only then act. Approval is
// unconditional here: this script exists for the repository that runs the
// convention, and reading approval out of the merge condition is the one
// mistake that routes around a review.
for (const row of layers) {
  console.log(
    `automerge-stack: layer #${row.number} position=${row.stack.position} draft=${row.draft} ` +
      `approved=${layerLabelNames(row).includes(APPROVED_LABEL)} ` +
      `opt-out=${optOutLabelOf(row) ?? "none"} head=${row.head?.sha ?? "(missing)"}`,
  );
  const holdReason = layerHoldReason(row);
  if (holdReason !== null) skip(`layer #${row.number} ${holdReason}`);
}

// Any failure is red, a 4xx too: a quiet skip over a permission that the merge
// token lacks would hold every stack on green runs.
function readOrUnread(what, read) {
  try {
    return read();
  } catch (error) {
    const why = error instanceof GitHubReadError ? error.message : "the answer is unusable";
    console.log(`automerge-stack: unread: ${noteUnread({ reason: `${what}: ${why}` })}`);
    process.exit(UNREAD_EXIT);
  }
}
const readOpenConversations = () =>
  readOrUnread("review conversations", () =>
    openConversations(
      repo,
      layers.map((row) => row.number),
      (fields) => readJson("graphql", process.env, fields),
    ),
  );
function waitForConversations(waiting) {
  const list = waiting.map(({ number, open }) => `#${number} (${open})`).join(", ");
  console.log(
    `::notice::automerge-stack: stack #${stack.number} (PR #${bottomPr}) waits for review ` +
      `conversations to be resolved: ${list} — not counted as a failure; the next automerge ` +
      "trigger looks again",
  );
  process.exit(1);
}
const openAtStart = readOpenConversations();
if (
  openAtStart.length > 0 &&
  readOrUnread("branch rules", () => requiresResolution(repo, layers[0].base?.ref, readJson))
)
  waitForConversations(openAtStart);

for (const row of layers) {
  const gate = spawnSync(process.execPath, [GATE_SCRIPT, "--sha", row.head.sha], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: process.env.GATE_TOKEN ?? process.env.GH_TOKEN },
  });
  process.stdout.write(gate.stdout ?? "");
  // The gate named its unread read in its own line and in the run's ledger.
  if (gate.status === UNREAD_EXIT) {
    console.log(`automerge-stack: unread: layer #${row.number} gate`);
    process.exit(UNREAD_EXIT);
  }
  if (gate.status !== 0) skip(`layer #${row.number} gate not green`);
}

const refreshed = selectStackLayers(readOpenRows(), stack.number);
const membership = (rows) =>
  JSON.stringify(
    rows.map((row) => [row.number, row.head?.sha, row.base?.sha, row.base?.ref, row.stack]),
  );
if (membership(refreshed) !== membership(layers)) skip("stack membership/head/base changed");
// The receipt is read here, once per layer, and not in the gates above: this
// read comes after the list was read again, right before the merge is sent, so
// it is the one that sees a head or base that moved while the gates ran.
for (const row of refreshed) {
  const hold = layerHoldReason(row);
  if (hold !== null) skip(`layer #${row.number} ${hold}`);
  // A layer that carries an update reader's patch is the maintainer's to merge
  // in person (docs/decisions/0209); the gate names no pull
  // request, so the read is made here, beside the receipt's.
  let commits;
  try {
    commits = readJson(pullCommitsPath(repo, row.number));
  } catch (error) {
    exitIfUnread(error);
    skip(`layer #${row.number} ${COMMITS_UNREADABLE_REASON}`);
  }
  const patchRefusal = readerPatchRefusal(commits);
  if (patchRefusal !== null) skip(`layer #${row.number} ${patchRefusal}`);
  const admission = await admitReview(
    repo,
    row.number,
    row.head.sha,
    retryingTransport(transport(repo, row.number, process.env.GATE_TOKEN ?? process.env.GH_TOKEN)),
  );
  if (admission.state !== "admitted") {
    exitIfUnread(admission);
    skip(`layer #${row.number} ${admission.reason}`);
  }
}
const top = layers[layers.length - 1];
console.log(`automerge-stack: all ${layers.length} layer(s) ready — merging up to #${top.number}`);

// Submit the asynchronous stack merge for the TOP layer: it merges every
// unmerged layer below it in one operation. `sha` pins the expected top head
// so a race with a late push fails the submit instead of merging stale code.
let submitted;
try {
  submitted = api([
    "--method",
    "PUT",
    `repos/${repo}/pulls/${top.number}/merge-async`,
    "-f",
    "merge_method=squash",
    "-f",
    `sha=${top.head.sha}`,
  ]);
} catch (error) {
  // A 409 (merge already pending) still carries the existing uuid in the
  // response body, which execFileSync surfaces on the error's stdout.
  try {
    submitted = JSON.parse(error?.stdout ?? "");
  } catch {
    fail(`merge submit failed: ${(error?.message ?? "unknown error").split("\n")[0]}`);
  }
}
if (submitted?.status === "merged") {
  console.log(`automerge-stack: merged (already) — sha ${submitted?.details?.sha ?? "(unknown)"}`);
  process.exit(0);
}
const uuid = submitted?.details?.uuid;
if (!uuid) fail(`merge submit returned no uuid (status ${submitted?.status ?? "(none)"})`);
console.log(`automerge-stack: merge ${uuid} ${submitted.status} — polling`);

// The repaint's evidence reads, through the shared envelope rule
// (`./paged-read.mjs`) — the same loop and the same partial-read identity the
// gate runs, so a read the gate would refuse a merge on cannot be repainted
// from here. The adapter is all this file adds: the rule hands a URL, `gateApi`
// wants an argv array, and which token that array runs under is `gateApi`'s
// business. The rule throws; the `catch` in the pass below is the verb — a
// silent partial read must yield NO repaint rather than a repaint chosen from
// half the evidence.
const gatePagedRows = (base, key) => readPagedEnvelope((url) => gateApi([url]), base, key);

// Repaint the cancelled required rows the gate forgave, on the stack's heads.
// Every input is read fail-closed and the manual recipe is printed BEFORE any
// re-run fires, so an unreadable fence, the cap, or a token without the
// permission all degrade to the recipe rather than to silence. Nothing merged
// either way; the return value says only whether the refusal was answered in
// full — at least one target, and every one of them re-run.
function repaintCancelledRequiredRows() {
  const say = (line) => console.log(`automerge-stack: ${line}`);
  say("rejection names a cancelled required check — repainting the rows the gate forgave");

  // The branch the stack merges into, which is the branch whose ruleset decides
  // which contexts are required. It is the bottom layer's base ref (automerge
  // enumerates pull requests targeting the default branch), already in hand.
  const baseRef = bottom?.base?.ref;
  let requiredContexts = null;
  try {
    if (typeof baseRef !== "string" || baseRef === "") throw new Error("no base ref");
    requiredContexts = parseRequiredContexts(
      gateApi([`repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}`]),
    );
  } catch {
    requiredContexts = null;
  }

  let approvalMutatingPaths = null;
  try {
    approvalMutatingPaths = approvalMutatingWorkflowPaths(join(repoRoot(), WORKFLOWS_DIR));
  } catch {
    approvalMutatingPaths = null;
  }

  // One entry per layer, kept separate: forgiveness is a same-head-SHA question
  // (docs/decisions/0007), so another layer's green run must never forgive this
  // layer's fossil.
  const heads = [];
  let readFailure = null;
  for (const layer of layers) {
    const sha = layer.head?.sha;
    try {
      // EVERY row, not only the cancelled ones: the rule's newest-suite fence
      // needs the green row that shadows a fossil, and the row GitHub reads
      // for a name is decided over the whole head (`repaint-cancelled.mjs`).
      // A row still running carries no conclusion and is judged by nothing.
      const rows = gatePagedRows(`repos/${repo}/commits/${sha}/check-runs?`, "check_runs").map(
        (checkRun) => ({
          name: checkRun?.name,
          suite: checkRun?.check_suite?.id,
          conclusion: checkRun?.status === "completed" ? checkRun?.conclusion : null,
        }),
      );
      const runs = gatePagedRows(
        `repos/${repo}/actions/runs?head_sha=${sha}&`,
        "workflow_runs",
      ).map((wfRun) => ({
        id: wfRun?.id,
        workflow: wfRun?.workflow_id,
        suite: wfRun?.check_suite_id,
        path: wfRun?.path,
        attempt: wfRun?.run_attempt,
        conclusion: wfRun?.conclusion,
      }));
      heads.push({ sha, rows, runs });
    } catch {
      readFailure = `check-run/workflow-run read failed on layer #${layer.number}`;
      break;
    }
  }

  const selection = readFailure
    ? { targets: [], decisions: [], blocked: readFailure, widened: null, candidates: null }
    : selectRepaintTargets({ heads, requiredContexts, approvalMutatingPaths });

  for (const line of formatRepaintRecipe({ repo, ...selection })) say(line);
  if (selection.widened !== null) say(selection.widened);
  // Every unrepainted row names its reason, exactly as the gate names every
  // unforgiven one — a declined repaint must never be silent.
  for (const decision of selection.decisions) {
    if (decision.reason === null) continue;
    say(
      `cancelled check-run name=${decision.name} suite=${decision.suite ?? ""} ` +
        `run=${decision.run ?? ""} not repainted (${decision.reason})`,
    );
  }

  if (selection.targets.length === 0) {
    say(`repainted 0 run(s) — ${selection.blocked ?? "no forgiven required cancelled row"}`);
    return false;
  }
  // One failure never stops the rest: the re-runs are independent, and the log
  // line is how we learn whether the merge token holds the permission at all —
  // so gh's own reason (`HTTP 403: Resource not accessible by integration`)
  // rides on that line, captured rather than inherited: inherited
  // stderr goes wherever the runner's buffering puts it, which was once a
  // separate line nobody could tie to its target.
  let allRepainted = true;
  for (const id of selection.targets) {
    try {
      execFileSync("gh", ["run", "rerun", String(id), "-R", repo], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      say(`repainted run ${id} — the next automerge trigger re-evaluates`);
    } catch (error) {
      const reason = firstLine(error?.stderr) || firstLine(error?.message) || "unknown error";
      say(`repaint failed for run ${id}: ${reason}`);
      allRepainted = false;
    }
  }
  return allRepainted;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const startedAt = Date.now();
let consecutiveErrorCount = 0;
for (;;) {
  const pendingMs = Date.now() - startedAt;
  if (pendingMs >= options["--timeout-seconds"] * SECOND_MS) {
    fail(
      `merge ${uuid} still pending after ${options["--timeout-seconds"]}s — it may yet merge; the next automerge trigger re-evaluates`,
    );
  }
  await sleep(options["--poll-seconds"] * SECOND_MS);
  let mergePoll;
  try {
    mergePoll = api([`repos/${repo}/pulls/${top.number}/merge-async/${uuid}`]);
    consecutiveErrorCount = 0;
  } catch (error) {
    consecutiveErrorCount += 1;
    console.log(
      `automerge-stack: poll error (${consecutiveErrorCount}): ${(error?.message ?? "").split("\n")[0]}`,
    );
    if (consecutiveErrorCount >= 5)
      fail(`merge ${uuid} poll failed ${consecutiveErrorCount} times in a row`);
    continue;
  }
  const status = mergePoll?.status ?? "(none)";
  if (status === "merged") {
    console.log(`automerge-stack: merged — sha ${mergePoll?.details?.sha ?? "(unknown)"}`);
    process.exit(0);
  }
  if (status === "failed") {
    // The FAILED line is printed for every refusal, and exit 4 stays the
    // contract for every refusal that neither the repaint answered in full nor
    // an open conversation explains (the loop turns it into an `::error::` and a
    // red run). The repaint runs only for the one rejection class it can repair
    // — every message but these two costs not one extra API call — and only a
    // full repaint ends in exit 5.
    const message = mergePoll?.details?.message;
    console.log(`automerge-stack: FAILED: merge ${uuid} failed: ${message ?? "(no message)"}`);
    if (matchesCancelledRequiredCheckRejection(message) && repaintCancelledRequiredRows())
      process.exit(REPAINTED_EXIT);
    // A conversation opened after the first read. GitHub has just applied the
    // requirement, so the rules are not read.
    if (message === CONVERSATION_REFUSAL) {
      const openNow = readOpenConversations();
      if (openNow.length > 0) waitForConversations(openNow);
    }
    process.exit(4);
  }
  if (status !== "pending" && status !== "enqueued")
    fail(`merge ${uuid} unexpected status "${status}"`);
}
