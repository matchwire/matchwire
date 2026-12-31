#!/usr/bin/env node
// The automerge loop (docs/decisions/0007): list the open pull requests against
// the default branch and hand each native stack to `automerge-stack.mjs`, which
// judges every layer and merges the stack whole (ADR-0150). A pull request in no
// stack is not this file's: GitHub's own auto-merge lands it, turned on by
// `automerge-enable.mjs` after the review.
//
// Membership is read off the list row, where GitHub answers it reliably
// (ADR-0150). The pull request listed here targets the default branch, so it is
// the bottom of its stack. A `stack` this file cannot read is a failure: taken
// for "no stack", it would leave the stack waiting with nothing said.
//
// Failures ACCUMULATE and reach the exit status at the end (ADR-0115): one
// stack's refusal must not strand every other ready stack until the next
// trigger. An unreadable list is an `::error::` and exit 1, never an empty list
// and a green run.
//
// The list goes through `read-retry.ts`: a read GitHub transiently failed to
// answer (a 5xx, or no response) is made again, at most twice, on a pause budget
// the whole run shares with the driver. A driver that exits `UNREAD_EXIT` left a
// read unanswered, and its stack is named in an `::error::` with that read.
//
// An exhausted quota at the list is waited out when its reset is known and no
// more than five minutes away: while the merge token's quota is at zero no run can
// read the list, so waiting costs nothing another run could have merged. The run
// says so in a `::notice::`, waits until two seconds past the reset and reads
// once more. Once per run, outside the pause budget. A quota at the list that is
// not waited out ends the run red, and so does one the driver meets on its own
// reads, where each stack it could not read is named.
//
// Env: REPO (required), GATE_TOKEN (required: the driver's gate reads under
// GITHUB_TOKEN, and without it every stack would fail on a 403), GH_TOKEN (the
// merge token, inherited by `gh` and the driver), DEFAULT_BRANCH (defaults to
// `main`). Usage: `pnpm exec mw-automerge-loop`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LEDGER_ENV, UNREAD_EXIT, quotaRead, readJson, unreadNotes } from "./read-retry.ts";
import { stackMembership } from "./stack-hold.mjs";

const STACK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "automerge-stack.mjs");

/**
 * The candidate window: the largest page the pull request list serves in ONE
 * round trip (docs/decisions/0007).
 */
export const PR_LIST_LIMIT = 100;

/**
 * The stacks among the open pull requests, each by its bottom, or `null` when
 * the list is not a list of rows. Drafts and pull requests in no stack are left
 * out. A row whose `stack` cannot be read keeps its place with the `reason`.
 *
 * @param {unknown} rows The open pull request list (`repos/{repo}/pulls`) parsed.
 * @returns {({ pr: number, stack: number } | { pr: number, reason: string })[] | null}
 */
export function selectStacks(rows) {
  if (!Array.isArray(rows)) return null;
  const stacks = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object" || !Number.isInteger(row.number)) return null;
    if (row.draft === true) continue;
    const membership = stackMembership([row], row.number);
    if (membership.state === "stacked")
      stacks.push({ pr: row.number, stack: membership.stack.number });
    else if (membership.state === "unreadable")
      stacks.push({ pr: row.number, reason: membership.reason });
  }
  return stacks;
}

/**
 * The `::warning::` for a window that filled up, or `null`. Read off the
 * PRE-filter count: the page size bounds what is fetched, so a window full of
 * drafts is cut off all the same. A warning and not an error: nothing is
 * mis-merged, the overflow waits one cron interval.
 *
 * @param {number} fetched Rows the list returned.
 * @param {number} [limit]
 */
export function truncationWarning(fetched, limit = PR_LIST_LIMIT) {
  if (fetched < limit) return null;
  return (
    `::warning::automerge: the candidate window filled up — the list returned ${fetched} open PRs ` +
    `for a page of ${limit}, so any beyond that wait for the next */10 sweep. ` +
    "Raise PR_LIST_LIMIT in automerge-loop.mjs (@matchwire/harness) if this keeps happening."
  );
}

/**
 * What the stack driver's exit status means here (its contract is in
 * automerge-stack.mjs): 0 merged, 1 not ready and already explained, 5 a
 * refusal for a cancelled required check that the driver's repaint answered in
 * full, anything else — 2, 4, a signal — a failure this run must not stay
 * quiet about.
 *
 * @param {number | string | null} status Exit code, or the signal name.
 * @param {number} stackNumber
 * @param {number} pr
 * @returns {{ line: string | null, failed: boolean }}
 */
export function stackOutcome(status, stackNumber, pr) {
  if (status === 0) return { line: `stack #${stackNumber} merged`, failed: false };
  if (status === 1) return { line: null, failed: false };
  if (status === 5)
    return {
      line:
        `::notice::stack #${stackNumber} (PR #${pr}) was not merged: GitHub refused it for a ` +
        "cancelled required check, and mw-automerge-stack re-ran every run it chose — not " +
        "counted as a failure; the next automerge trigger re-evaluates",
      failed: false,
    };
  return {
    line: `::error::stack #${stackNumber} (PR #${pr}): mw-automerge-stack exited ${status}`,
    failed: true,
  };
}

/** How far away a quota reset may be and still be waited for. */
export const QUOTA_WAIT_LIMIT_MS = 300_000;
/** Waited past the reset: the runner's clock and GitHub's need not agree. */
export const QUOTA_WAIT_MARGIN_MS = 2_000;
/** Test seam (the `MW_*` convention): how long the wait really sleeps, in ms. */
export const QUOTA_SLEEP_ENV = "MW_AUTOMERGE_QUOTA_SLEEP_MS";

/** Why a quota was not waited out, spelled once. */
export const QUOTA_RESET_UNKNOWN = "not waited: the reset time is unknown";
export const QUOTA_STILL_EXHAUSTED =
  "not waited again: this run already waited once and the quota is still exhausted";
export const quotaResetTooFar = (minutes) =>
  `not waited: the reset is ${minutes} minutes away, past the 5-minute wait`;

/**
 * Whether the run waits for an exhausted quota's reset: once per run, only
 * for a reset that is known and no further away than the limit. The wait ends
 * the margin past the reset; a reset already behind `now` waits the margin.
 *
 * @param {{ retryAt: number | null }} failure The read failure (github-read.ts).
 * @param {number} now Epoch milliseconds.
 * @param {boolean} hasWaited Whether this run already waited for a reset.
 * @returns {{ waitMs: number } | { refusal: string }}
 */
export function quotaWait(failure, now, hasWaited) {
  if (hasWaited) return { refusal: QUOTA_STILL_EXHAUSTED };
  if (failure.retryAt === null) return { refusal: QUOTA_RESET_UNKNOWN };
  const away = failure.retryAt - now;
  if (away > QUOTA_WAIT_LIMIT_MS) return { refusal: quotaResetTooFar(Math.ceil(away / 60_000)) };
  return { waitMs: Math.max(away, 0) + QUOTA_WAIT_MARGIN_MS };
}

/** The run-level `::error::` for the accumulated failures, or `null` for none. */
export function failureSummary(failed) {
  if (failed.length === 0) return null;
  const list = failed.map((pr) => `#${pr}`).join(" ");
  return `::error::automerge: failed for ${list} — reasons are in the grouped log above`;
}

// Synchronous writes, so a line printed here is written before a child's inherited
// stdout rather than racing it through an asynchronous pipe.
const say = (line) => writeSync(1, `${line}\n`);
// The first line that says something: gh's 403 continues on a second line
// that starts with whitespace, and a blank one carries no reason.
export const firstLine = (text) =>
  String(text ?? "")
    .split("\n")
    .find((line) => line.trim() !== "") ?? "";

function main() {
  const env = process.env;
  const repo = env.REPO;
  if (!repo || !env.GATE_TOKEN) {
    writeSync(
      2,
      "usage: REPO=<owner>/<repo> GH_TOKEN=<merge-token> GATE_TOKEN=<github-token> [DEFAULT_BRANCH=main] pnpm exec mw-automerge-loop\n",
    );
    return 2;
  }
  // The run's pause budget and its unread sentences (read-retry.ts), shared
  // with the children through the environment. A ledger already named is the
  // caller's — a test holds the clock by handing one in.
  const ownLedger = env[LEDGER_ENV] ? null : mkdtempSync(join(tmpdir(), "mw-automerge-"));
  if (ownLedger !== null) env[LEDGER_ENV] = join(ownLedger, "ledger");
  try {
    return sweep(env, repo);
  } finally {
    if (ownLedger !== null) rmSync(ownLedger, { recursive: true, force: true });
  }
}

/**
 * The list, with an exhausted quota waited out once when `quotaWait` says so.
 * Any other failure, and a quota that is not waited out, is thrown.
 */
function readList(path, env) {
  let hasWaited = false;
  for (;;) {
    try {
      return readJson(path, env);
    } catch (error) {
      const quota = quotaRead(error);
      if (quota === null) throw error;
      const decision = quotaWait(quota.failure, Date.now(), hasWaited);
      if ("refusal" in decision) throw new Error(`${quota.message} — ${decision.refusal}`);
      hasWaited = true;
      say(
        "::notice::automerge: GitHub quota exhausted at the candidate list; reset at " +
          `${new Date(quota.failure.retryAt).toISOString()} — waiting ` +
          `${Math.ceil(decision.waitMs / 1000)}s, until ` +
          `${new Date(Date.now() + decision.waitMs).toISOString()}, then reading once more`,
      );
      // A seam that is not a number would wait for ever; it is ignored.
      const seam = Number(env[QUOTA_SLEEP_ENV] ?? Number.NaN);
      const sleepMs = Number.isFinite(seam) ? seam : decision.waitMs;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
    }
  }
}

function sweep(env, repo) {
  const base = env.DEFAULT_BRANCH || "main";
  let rows;
  try {
    rows = readList(
      `repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=${PR_LIST_LIMIT}`,
      env,
    );
  } catch (error) {
    say(`::error::automerge: candidate list unreadable: ${firstLine(error?.message)}`);
    return 1;
  }
  const stacks = selectStacks(rows);
  if (stacks === null) {
    say("::error::automerge: candidate list unreadable: not a list of {number, draft} rows");
    return 1;
  }
  const warning = truncationWarning(rows.length);
  if (warning !== null) say(warning);

  const failed = [];
  for (const { pr, stack, reason } of stacks) {
    say(`::group::PR #${pr}`);
    const { line, failed: isFailed } =
      reason === undefined
        ? driveStack(pr, stack, env)
        : { line: `::error::PR #${pr}: its stack is unreadable — ${reason}`, failed: true };
    if (line !== null) say(line);
    if (isFailed) failed.push(pr);
    say("::endgroup::");
  }
  const summary = failureSummary(failed);
  if (summary === null) return 0;
  say(summary);
  return 1;
}

function driveStack(pr, stack, env) {
  const driver = spawnSync(process.execPath, [STACK_SCRIPT, String(pr)], {
    stdio: ["ignore", "inherit", "inherit"],
    env,
  });
  const status = driver.status ?? driver.signal ?? driver.error?.code ?? "spawn failure";
  if (status !== UNREAD_EXIT) return stackOutcome(status, stack, pr);
  // The driver's own sentence for the read it could not make.
  const sentence = unreadNotes(env).at(-1) ?? "the read is named in the log above";
  return {
    line: `::error::PR #${pr}: stack #${stack} unread — ${sentence}`,
    failed: true,
  };
}

// realpath both sides (the test-lanes.mjs idiom): a symlinked checkout must not
// skip main() and exit 0 — the silent green this loop exists to refuse.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(main());
}
