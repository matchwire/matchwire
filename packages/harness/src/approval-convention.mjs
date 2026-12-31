// The approval label and status (docs/decisions/0007, docs/decisions/0004) and
// the hold labels, and the trailer of an update reader's patch
// (docs/decisions/0209), spelled once and shared by everything that reads or
// writes them.
import { appendFileSync } from "node:fs";

/**
 * The label the review workflow applies and the merge gate reads (ADR-0004),
 * and the context of the commit status that the review approval App writes on
 * the head the review judged.
 */
export const APPROVED_LABEL = "claude-approved";

/**
 * The step output that carries the last `claude-approved` status a step
 * decided: one line of JSON holding the head and the four fields of the status.
 * The step writes no status itself. The `approval-app` jobs of
 * `claude-review.yml` and `merge-hold.yml` read the output and POST those
 * fields as the review approval App, the status's one writer (ADR-0004). A
 * second decision in one step appends a second line, and GitHub keeps the last
 * value of a key.
 */
export const STATUS_OUTPUT = "written-status";

/**
 * Appends the status just decided to the step's output file; without one
 * (`GITHUB_OUTPUT` unset, a test) it writes nothing.
 *
 * @param {string | undefined} output The path in `GITHUB_OUTPUT`.
 * @param {string} sha The head the status is for.
 * @param {Record<string, string>} fields The fields the App will POST.
 */
export function recordStatus(output, sha, fields) {
  if (!output) return;
  appendFileSync(output, `${STATUS_OUTPUT}=${JSON.stringify({ sha, ...fields })}\n`);
}

/**
 * The hold labels: any one on a pull request keeps it from merging.
 * `merge-hold.mjs` turns the `do-not-merge` check red for it, the stack driver
 * skips its stack, and the watcher reports no stall for it (ADR-0007).
 */
export const OPT_OUT_LABEL = /^(do-not-merge|hold|wip)$/i;

/**
 * The jobs of `.github/workflows/merge-hold.yml` (`merge-hold.test.mjs` pins
 * the two lists together). Their rows restate the hold labels and the approval
 * the pull request already carries. The merge gate still judges them like any
 * row, so a hold added after the rail read the labels is still refused; what
 * they do not do is lift the zero-judged-rows floor (`judged-rows.mjs`), since
 * they stand on every head before any CI has reported. The watcher sets them
 * aside only while a hold label is on the pull request, where their red is the
 * hold and not a failure to repair (`watch-pr.mjs`). No other job whose row
 * stands on a pull request head may take these names; the `approval-app` job of
 * `claude-review.yml` runs on `workflow_run`, whose rows stand on the default
 * branch's commit.
 */
export const MERGE_HOLD_JOBS = Object.freeze(["do-not-merge", "approval-status", "approval-app"]);

/**
 * True for a merge-hold job's row, as this repository names it or as a caller
 * of the reusable workflow does (`<caller job> / do-not-merge`).
 *
 * @param {unknown} name A check run's name.
 */
export const isMergeHoldJob = (name) =>
  typeof name === "string" &&
  MERGE_HOLD_JOBS.some((job) => name === job || name.endsWith(` / ${job}`));

/**
 * The trailer that marks a commit as an isolated reader's patch (ADR-0209): the
 * model-free step that applies the patch writes one line that starts with it,
 * and the merge rails read it. `update-apply.mjs` writes it for the update
 * reader's patch, and the step that applies the patch of the reader of
 * production errors writes the same line. A pull request that carries such a
 * commit holds code that a model wrote from an outsider's text, so only the
 * maintainer in person merges it.
 */
export const READER_PATCH_TRAILER = "Update-Reader-Patch:";

/** True when a line of the commit message starts with the trailer. */
export const carriesReaderPatch = (message) =>
  typeof message === "string" &&
  message.split("\n").some((line) => line.startsWith(READER_PATCH_TRAILER));

/**
 * The one page of a pull request's commits that the rails and the merge hold
 * read. A pull request is one commit or a few; a full page may hide more, and
 * then no answer is taken from it.
 */
export const PULL_COMMITS_PAGE = 100;

/** The path of that one page, for `gh api`. */
export const pullCommitsPath = (repo, number) =>
  `repos/${repo}/pulls/${number}/commits?per_page=${PULL_COMMITS_PAGE}`;

export const READER_PATCH_REASON =
  "a commit carries an update reader's patch; the maintainer merges it in person";
export const COMMITS_UNREADABLE_REASON = "the pull request's commits are unreadable or fill a page";

/**
 * Why the commits of a pull request keep an automatic rail from merging it, or
 * null. `commits` is the answer to `pullCommitsPath`. Anything but one page of
 * commits with readable messages refuses, because a commit nobody read may be
 * the one that carries the trailer.
 */
export function readerPatchRefusal(commits) {
  if (!Array.isArray(commits) || commits.length === 0 || commits.length >= PULL_COMMITS_PAGE)
    return COMMITS_UNREADABLE_REASON;
  if (commits.some((commit) => typeof commit?.commit?.message !== "string"))
    return COMMITS_UNREADABLE_REASON;
  return commits.some((commit) => carriesReaderPatch(commit.commit.message))
    ? READER_PATCH_REASON
    : null;
}
