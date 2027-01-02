#!/usr/bin/env node
// Carries the open Renovate pull requests of this repository without a model
// (ADR-0209 rules 4 and 5): `node packages/harness/src/update-apply.mjs
// [--dry-run] [--pr <number>]`, run on the maintainer's machine with the
// maintainer's `gh`.
//
// For each open Renovate pull request it does at most one thing. It has the
// update reader read a head nobody read yet (`update-reader.yml`, dispatched
// on the default branch). It takes the pair the reader handed out for the
// head as it is now, after checking that the artifact came from that workflow
// on the default branch. What it then does with the pair is decided by the
// conditions written here and by nothing the reader wrote; where a condition
// fails it does nothing and reports a fixed code. For the verdict `fixed` it
// puts the patch on the pull request's branch as one commit, when the patch
// stays inside `ALLOWED_FILES` and `ALLOWED_TREES`; that commit carries the
// trailer the merge rails refuse, so the maintainer merges the pull request in
// person. For `merge-as-is` it merges an untouched, green head whose commit is
// 14 days old.
//
// Two acts need no reading. A red head whose failing checks all failed on the
// commit of the default branch it was built on, and pass on that branch's tip,
// gets the label Renovate takes as a request to rebuild the branch
// (`REFRESH_LABEL`), once a head and `REFRESH_LIMIT` times a run: Renovate
// rebuilds it, so every commit stays Renovate's. A pull request this step
// cannot move, because the reader declined it or because it is red after the
// reader passed it, gets the label that says a decision waits for the
// maintainer. A head the reader passed (`merge-as-is`) that is red as its base
// was, while the tip does not pass those checks yet, waits without that label
// for a later run; a head the reader declined does not wait for the tip and
// gets the label, unless the rebuild above can be requested in this run, which
// comes before any verdict. A failing row that the merge gate forgives,
// because another run of its workflow on the head superseded it, is no failing
// check here either.
//
// A repository whose checkout holds no `update-reader.yml` in the commit it is
// at has no reader, and nothing above that needs a verdict happens there. The
// run reads no reader's run and no pair, and dispatches, commits and merges
// nothing. It still requests the rebuild under the same conditions. It puts
// the label that waits for the maintainer on an untouched red head for which
// it cannot request one: a check that fails on the head did not fail on the
// commit the head was built on, or a rebuild was already requested for this
// head. A red head that waits for the tip waits without the label, and a green
// head is reported as `no-reader` and left to Renovate or to the maintainer.
//
// The line of a pull request whose pair was read ends with the three measures
// the reader's stage sealed in it: `agent-seconds`, `model-requests` and
// `registry-requests`. They say whether the agent tried the install before it
// answered: a declined head with `registry-requests=0` was declined without
// one. A pair sealed before the form had measures prints none.
//
// This file runs no model, and it is started by a session that holds the
// maintainer's credentials and whose model reads what this prints. So it
// prints only numbers, hex, run ids and words fixed in this package: never a
// title, a body, a branch name, the verdict's reason, a path a patch names or a
// sentence `gh` or `git` returned. A check's name is compared and sent back to
// GitHub as an encoded query value, and never printed. It checks out no file of
// a pull request's branch and runs none: the patch is applied to the index of a
// scratch repository that has no work tree files and no hooks.
//
// It writes only when the checkout it lives in is the default branch's tip
// (`--dry-run` reads from any checkout), because this file is what sets the
// bounds.
//
// Exit status: 0 when every pull request was looked at, whatever was refused;
// 1 when a read failed and the run stopped there; 2 for a wrong invocation or
// a missing precondition.
//
// Node built-ins and this package's own modules only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  READER_PATCH_TRAILER,
  carriesReaderPatch,
  pullCommitsPath,
} from "./approval-convention.mjs";
import { RENOVATE_LOGIN, holdLabel, renovateWroteEvery } from "./merge-hold.mjs";
import { repoRoot } from "./repo-root.mjs";
import { supersedeCancelled } from "./supersede-cancelled.mjs";
import { readUpdateVerdict } from "./update-verdict.mjs";

/** The workflow that reads a pull request, as a run names its own file. */
export const READER_WORKFLOW = "update-reader.yml";
export const READER_WORKFLOW_PATH = `.github/workflows/${READER_WORKFLOW}`;
/** The name the workflow gives a run (`run-name`), which ties the run to the head it was asked to read. */
export const readerRunTitle = (number, head) => `update-reader pr-${number} ${head}`;
/** The artifact that holds the pair for one head. */
export const pairArtifactName = (number, head) => `update-verdict-pr-${number}-${head}`;

/** A run has at most this many heads read. */
export const DISPATCH_LIMIT = 3;
/** A head is merged on the reader's word only when its commit is at least this old. */
export const MIN_HEAD_AGE_HOURS = 14 * 24;
/** Renovate pull requests that someone other than Renovate merged, per 24 hours, this step's included. */
export const MERGE_LIMIT = 5;
/**
 * The label Renovate takes as a request to rebuild a branch on the default
 * branch's tip, and removes when it has: the default of its `rebaseLabel`,
 * which `renovate.json` leaves unset.
 */
export const REFRESH_LABEL = "rebase";
/** A run requests at most this many rebuilds: each one is a full CI run of its pull request. */
export const REFRESH_LIMIT = 10;
/** A patch larger than this, or one that names more paths, is not applied. */
export const APPLY_PATCH_MAX_BYTES = 262_144;
export const APPLY_PATCH_MAX_PATHS = 100;
/**
 * What a patch may touch: these files at the root, and anything under one
 * directory of these trees, except the harness package (this step and the merge
 * gate live there) and a Dockerfile. Everything else is refused, and so is every path with a
 * segment that starts with a dot. `pathAllowed` is the reading; the spec and
 * the README restate it.
 */
export const ALLOWED_FILES = Object.freeze(["pnpm-lock.yaml", "biome.json"]);
export const ALLOWED_TREES = Object.freeze(["apps", "packages"]);
export const REFUSED_PACKAGES = Object.freeze(["packages/harness"]);
/**
 * A file whose name holds this is refused wherever it is: CI builds a pull
 * request's images from the head's Dockerfiles. The one image build that is
 * handed a secret, docker.yml's `ee` job, starts for no pull request;
 * this refusal stands beside that condition and does not replace it.
 */
export const REFUSED_NAME = /dockerfile/i;
/** The modes a patch may leave a path with: a file, an executable file, or nothing (a deletion). */
const FILE_MODES = Object.freeze(["100644", "100755", "000000"]);

/**
 * True when a patch may touch `path`. Every character is printable ASCII, and
 * names are compared without case: a checkout on macOS folds case and
 * compatible Unicode letters (`harneſs` is `harness` there), so a name outside
 * ASCII could land on a refused directory while reading as another one.
 */
export function pathAllowed(path) {
  if (typeof path !== "string" || !/^[\x20-\x7e]+$/.test(path)) return false;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part.startsWith("."))) return false;
  if (parts.length === 1) return ALLOWED_FILES.includes(path);
  if (parts.length < 3 || !ALLOWED_TREES.includes(parts[0])) return false;
  if (REFUSED_PACKAGES.includes(`${parts[0]}/${parts[1]}`.toLowerCase())) return false;
  return !REFUSED_NAME.test(parts.at(-1));
}

/** The message of the commit that carries a patch; no word of it comes from the reader. */
export const patchCommitMessage = ({ number, patchSha256, run, identity }) =>
  `fix(deps): apply the update reader's patch (#${number})\n\n` +
  `${READER_PATCH_TRAILER} sha256:${patchSha256}\n` +
  `Update-Reader-Run: ${run}\n` +
  `Signed-off-by: ${identity.name} <${identity.email}>\n`;

/** The comment written on a pull request after its patch is pushed; fixed text and ids only. */
export const patchComment = ({ repo, number, head, commit, run }) =>
  [
    `The update reader's patch is on this branch as commit ${commit}.`,
    "",
    `- The reader's run: https://github.com/${repo}/actions/runs/${run}`,
    "- From here on this pull request merges only when the maintainer merges it in person: the automatic merge refuses a pull request that carries this commit.",
    `- The reader's reason is in that run's artifact \`${pairArtifactName(number, head)}\`.`,
  ].join("\n");

/** The first `gh` whose `run download` keeps an artifact's names inside the target directory (CVE-2024-54132). */
export const GH_MINIMUM = [2, 63, 1];

// The label the loop puts on an issue or a pull request whose next step is the
// maintainer's decision; this step leaves such a pull request to the maintainer.
const HUMAN_LABEL = "needs-human";
const HOUR_MS = 3_600_000;
// A fetch or a push over a slow line; every other child keeps two minutes.
const GIT_TIMEOUT_MS = 600_000;
const PER_PAGE = 100;
const OPEN_PAGES = 10;
const CLOSED_PAGES = 5;
const RUN_PAGES = 10;
// A reader's run older than this no longer counts as a reading of its head.
const RUN_WINDOW_HOURS = 30 * 24;
// `compare` lists at most this many files; a full list may hide more.
const COMPARE_FILES = 300;
// A pair is a verdict of 16 KiB and a patch of 1 MiB at most; nothing larger is downloaded.
const PAIR_ARTIFACT_MAX_BYTES = 2 * 1_048_576;
const SHA = /^[0-9a-f]{40}$/;
// How automerge-gate.mjs ends when it is given no head.
const GATE_USAGE_EXIT = 2;
// How a check run ends when it does not make its commit red.
const GREEN_CONCLUSIONS = Object.freeze(["success", "neutral", "skipped"]);
// The conclusions of a row that another run of its workflow can supersede (`supersede-cancelled.mjs`).
const FOSSIL_CONCLUSIONS = Object.freeze(["cancelled", "failure"]);

/**
 * Every state a line reports, one per pull request. The first group did
 * nothing and says why; the second did something; the third is what
 * `--dry-run` writes in place of the second.
 */
export const STATES = Object.freeze([
  "not-renovate", // `--pr` named a pull request this step does not take
  "held", // a hold label is on it
  "needs-human", // the label that says a decision waits for the maintainer is on it
  "no-reader", // the head is green and this repository has no reader's workflow: nothing is done with it
  "refresh-pending", // REFRESH_LABEL is on it: Renovate has not taken the request yet
  "waiting-maintainer", // a commit carries the reader's patch: the maintainer merges it
  "not-pristine", // someone other than Renovate committed, or the commits cannot be read on one page
  "head-moved", // the head changed while it was read
  "reading", // a reader's run for this head has not finished
  "read-failed", // a reader's run for this head ended without a pair
  "runs-unreadable", // the reader's runs fill every page that was read
  "artifact-foreign", // an artifact of the pair's name did not come from the reader on the default branch
  "pair-invalid", // the artifact does not hold one valid pair
  "pair-mismatch", // the pair names another repository, pull request, branch or head
  "reader-declined", // the verdict is do-not-merge; a run that writes puts the needs-human label on it
  "checks-pending",
  "checks-red", // the checks are red, and the verdict is merge-as-is or the repository has no reader; a run that writes puts the needs-human label on it, unless the head is red as its base was and waits for the tip
  "checks-unknown", // the gate refused for a reason other than red or pending
  "too-young", // the head's commit is younger than MIN_HEAD_AGE_HOURS
  "head-time-unreadable", // the head's commit time is missing or in the future
  "toolchain-update", // it changes `packageManager` or `mise.toml`
  "files-unreadable", // its changed files fill the list that was read
  "merge-limit", // MERGE_LIMIT is reached for these 24 hours
  "dispatch-limit", // DISPATCH_LIMIT is reached for this run
  "dispatch-refused", // `gh workflow run` failed
  "refresh-limit", // REFRESH_LIMIT is reached for this run
  "refresh-refused", // the write of REFRESH_LABEL failed
  "label-refused", // the reader declined it, or it is red after merge-as-is or where no reader exists, and the write of the needs-human label failed
  "patch-too-large", // over APPLY_PATCH_MAX_BYTES or APPLY_PATCH_MAX_PATHS
  "patch-path-outside", // the patch names a path outside the allowed ones
  "patch-does-not-apply", // not on this head as it is, or it changes a path the reading did not see
  "secret-scan-unavailable", // betterleaks 1.x or its configuration is missing, or the scan failed
  "secret-found", // the scan found a secret in the commit
  "push-refused", // the branch moved, or GitHub refused the push
  "merge-refused", // `gh pr merge` failed
  "unread", // a read failed here; the run stops
  "dispatched",
  "refresh-requested", // REFRESH_LABEL was written: Renovate rebuilds the branch
  "patched",
  "patched-comment-failed", // the commit is on the branch; the comment was not written
  "merged",
  "would-dispatch",
  "would-refresh",
  "would-patch",
  "would-merge",
]);

/** Why a run stopped or never started; written to stderr as `stop code=<code>`. */
export const STOP_CODES = Object.freeze([
  // automerge-gate.mjs does not start in this checkout, so no head's checks can
  // be judged. The known cause is a checkout whose packages were never
  // installed: run `pnpm install --frozen-lockfile` there, behind the
  // `launcher` of its harness.config.mjs.
  "gate-cannot-start",
  "no-repository", // the checkout's origin is not a GitHub repository
  "no-identity", // the checkout has no git user.name or user.email
  "gh-too-old", // gh is missing or older than GH_MINIMUM
  "not-default-tip", // a run that writes, from a checkout that is not the default branch's clean tip
  "unread", // a read of GitHub or of the checkout's own commit failed
]);

export const USAGE =
  "usage: node packages/harness/src/update-apply.mjs [--dry-run] [--pr <number>]";

/** A read that GitHub did not answer, or answered with something that is not the form asked for. */
export class Unread extends Error {}

export function list(value) {
  if (!Array.isArray(value)) throw new Unread();
  return value;
}

const GITHUB_REMOTE =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;

/** `owner/name` of a GitHub remote URL, or null. */
export function repositoryOf(url) {
  const match = GITHUB_REMOTE.exec(String(url).trim());
  return match ? match[1] : null;
}

/** True when `gh --version`'s first line names GH_MINIMUM or later. */
export function ghNewEnough(versionText) {
  const match = /^gh version (\d+)\.(\d+)\.(\d+)/.exec(String(versionText));
  if (!match) return false;
  const have = match.slice(1, 4).map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== GH_MINIMUM[index]) return have[index] > GH_MINIMUM[index];
  }
  return true;
}

/** True for a pull request this step takes. */
function isRenovatePull(pull, repo, defaultBranch) {
  return (
    pull?.state === "open" &&
    pull.draft === false &&
    pull.user?.login === RENOVATE_LOGIN &&
    pull.base?.ref === defaultBranch &&
    typeof pull.head?.ref === "string" &&
    pull.head.ref.startsWith("renovate/") &&
    pull.head.repo?.full_name === repo &&
    SHA.test(pull.head.sha ?? "") &&
    Number.isSafeInteger(pull.number)
  );
}

function openRenovatePulls(t, repo, defaultBranch) {
  const rows = [];
  for (let page = 1; page <= OPEN_PAGES; page += 1) {
    const answer = list(
      t.api(
        `repos/${repo}/pulls?state=open&base=${defaultBranch}&per_page=${PER_PAGE}&page=${page}`,
      ),
    );
    rows.push(...answer);
    if (answer.length < PER_PAGE) {
      return rows
        .filter((pull) => isRenovatePull(pull, repo, defaultBranch))
        .sort((a, b) => a.number - b.number);
    }
  }
  throw new Unread();
}

/** `pristine`, or the state that says why the pull request is not. */
function commitState(pull, commits) {
  if (!Array.isArray(commits) || commits.length === 0 || commits.length >= PER_PAGE)
    return "not-pristine";
  if (commits.some((commit) => typeof commit?.commit?.message !== "string")) return "not-pristine";
  if (commits[commits.length - 1].sha !== pull.head.sha) return "head-moved";
  if (commits.some((commit) => carriesReaderPatch(commit.commit.message)))
    return "waiting-maintainer";
  return renovateWroteEvery(commits) ? "pristine" : "not-pristine";
}

/** `green`, `red`, `pending` or `unknown`, from the gate's exit status and its own fixed line. */
function checksOf(t, sha) {
  const gate = t.gate(sha);
  if (gate.status === 0) return "green";
  if (gate.status === 3) throw new Unread();
  const lines = String(gate.stdout ?? "").split("\n");
  if (gate.status === 1 && lines.includes("automerge-gate: skip: failing checks")) return "red";
  if (gate.status === 1 && lines.includes("automerge-gate: skip: checks pending")) return "pending";
  return "unknown";
}

/** True for a successful run of the workflow at `workflowPath`, dispatched by hand on the default branch of this repository. */
function isReaderRun(run, id, repo, defaultBranch, workflowPath) {
  return (
    run?.id === id &&
    run.path === workflowPath &&
    run.event === "workflow_dispatch" &&
    run.head_branch === defaultBranch &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.repository?.full_name === repo &&
    run.head_repository?.full_name === repo
  );
}

/**
 * The runs that hold the artifact `name`: `{ run, runs }` (the newest run and
 * every run), null when no artifact has the name, or `{ state }`. The name is
 * one any workflow can give an artifact, so every artifact that carries it has
 * to come from a successful run of the workflow at `workflowPath`, dispatched
 * by hand on the default branch.
 */
export function artifactRun(t, repo, defaultBranch, name, workflowPath) {
  const answer = t.api(`repos/${repo}/actions/artifacts?name=${name}&per_page=${PER_PAGE}`);
  const live = list(answer?.artifacts).filter(
    (artifact) => artifact?.name === name && artifact.expired === false,
  );
  if (live.length === 0) return null;
  if (live.length >= PER_PAGE) return { state: "artifact-foreign" };
  const runs = [];
  for (const artifact of live) {
    const id = artifact.workflow_run?.id;
    if (!Number.isSafeInteger(id)) return { state: "artifact-foreign" };
    const run = t.api(`repos/${repo}/actions/runs/${id}`);
    if (!isReaderRun(run, id, repo, defaultBranch, workflowPath))
      return { state: "artifact-foreign" };
    if (!(artifact.size_in_bytes <= PAIR_ARTIFACT_MAX_BYTES))
      return { state: "pair-invalid", run: id };
    runs.push(id);
  }
  return { run: Math.max(...runs), runs };
}

/** The reader's run that holds the pair for this head, as `artifactRun` answers. */
const pairRun = (t, repo, defaultBranch, pull) =>
  artifactRun(
    t,
    repo,
    defaultBranch,
    pairArtifactName(pull.number, pull.head.sha),
    READER_WORKFLOW_PATH,
  );

/** The pair of this head as `readUpdateVerdict` returns it, or `{ state }`. */
function receivePair(t, repo, pull, run) {
  const dir = mkdtempSync(join(tmpdir(), "update-apply-pair-"));
  try {
    if (!t.download(run, pairArtifactName(pull.number, pull.head.sha), dir)) throw new Unread();
    const expected = `pr-${pull.number}-${pull.head.sha}`;
    const entries = readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== expected) return { state: "pair-invalid" };
    if (!lstatSync(join(dir, expected)).isDirectory()) return { state: "pair-invalid" };
    const pair = readUpdateVerdict(join(dir, expected));
    if (!pair.ok) return { state: "pair-invalid", code: pair.code };
    const { verdict } = pair;
    if (
      verdict.repository !== repo ||
      verdict.pullRequest !== pull.number ||
      verdict.headSha !== pull.head.sha ||
      verdict.branch !== pull.head.ref
    )
      return { state: "pair-mismatch" };
    return pair;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The recent runs of the workflow file `workflow` that were dispatched by hand, or null when they fill every page read. */
export function dispatchedRuns(t, repo, workflow) {
  const runs = [];
  const oldest = t.now() - RUN_WINDOW_HOURS * HOUR_MS;
  for (let page = 1; page <= RUN_PAGES; page += 1) {
    const answer = t.api(
      `repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=${PER_PAGE}&page=${page}`,
    );
    const rows = list(answer?.workflow_runs);
    runs.push(...rows);
    if (rows.length < PER_PAGE) return runs;
    if (rows.some((run) => !(Date.parse(run?.created_at) >= oldest))) return runs;
  }
  return null;
}

function packageManagerAt(t, repo, sha) {
  const file = t.api(`repos/${repo}/contents/package.json?ref=${sha}`);
  if (file?.encoding !== "base64" || typeof file.content !== "string") throw new Unread();
  try {
    return JSON.parse(Buffer.from(file.content, "base64").toString("utf8")).packageManager;
  } catch {
    throw new Unread();
  }
}

/** Null, or why the pull request's changed files keep the reader's word from merging it. */
function toolchainBlock(t, repo, defaultBranch, pull) {
  const compared = t.api(`repos/${repo}/compare/${defaultBranch}...${pull.head.sha}`);
  const files = list(compared?.files);
  const base = compared.merge_base_commit?.sha;
  if (!SHA.test(base ?? "")) throw new Unread();
  if (files.length >= COMPARE_FILES) return "files-unreadable";
  const names = files.flatMap((file) => [file?.filename, file?.previous_filename]);
  if (names.includes("mise.toml")) return "toolchain-update";
  if (!names.includes("package.json")) return null;
  const before = packageManagerAt(t, repo, base);
  const after = packageManagerAt(t, repo, pull.head.sha);
  return typeof before === "string" && before === after ? null : "toolchain-update";
}

/**
 * How many Renovate pull requests someone other than Renovate merged in the
 * last 24 hours, read from GitHub so that every account and machine counts
 * the same; MERGE_LIMIT when the closed list is longer than the pages read.
 */
function mergedByOthers(t, repo, defaultBranch) {
  const since = t.now() - 24 * HOUR_MS;
  let count = 0;
  for (let page = 1; page <= CLOSED_PAGES; page += 1) {
    const rows = list(
      t.api(
        `repos/${repo}/pulls?state=closed&base=${defaultBranch}&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`,
      ),
    );
    for (const row of rows) {
      if (!(Date.parse(row?.updated_at) >= since)) return count;
      if (row.user?.login !== RENOVATE_LOGIN || !(Date.parse(row.merged_at) >= since)) continue;
      const merger = t.api(`repos/${repo}/pulls/${row.number}`)?.merged_by?.login;
      if (typeof merger !== "string") throw new Unread();
      if (merger !== RENOVATE_LOGIN) count += 1;
    }
    if (rows.length < PER_PAGE) return count;
  }
  return MERGE_LIMIT;
}

/**
 * Null when every condition of a merge on the reader's word holds besides the
 * verdict itself and the checks, or the state that names the first that does
 * not.
 */
function mergeBlock(t, run, pull, commits) {
  const time = Date.parse(commits[commits.length - 1].commit?.committer?.date);
  if (Number.isNaN(time) || time > t.now()) return "head-time-unreadable";
  if (t.now() - time < MIN_HEAD_AGE_HOURS * HOUR_MS) return "too-young";
  const toolchain = toolchainBlock(t, run.repo, run.defaultBranch, pull);
  if (toolchain !== null) return toolchain;
  run.merged ??= mergedByOthers(t, run.repo, run.defaultBranch);
  return run.merged >= MERGE_LIMIT ? "merge-limit" : null;
}

const checkRunsPath = (repo, sha, name) =>
  `repos/${repo}/commits/${sha}/check-runs?${
    name === undefined ? "" : `check_name=${encodeURIComponent(name)}&`
  }per_page=${PER_PAGE}`;

/** The check runs of a commit, all of them or those named `name`, or null when they fill the page. */
function checkRuns(t, repo, sha, name) {
  const rows = list(t.api(checkRunsPath(repo, sha, name))?.check_runs);
  if (rows.length >= PER_PAGE) return null;
  return name === undefined ? rows : rows.filter((row) => row?.name === name);
}

// GitHub holds one label for a name whatever its case.
const isLabel = (label, name) =>
  typeof label?.name === "string" && label.name.toLowerCase() === name;

const ended = (row) => row?.status === "completed";
const endedGreen = (row) => ended(row) && GREEN_CONCLUSIONS.includes(row.conclusion);

/**
 * The failing rows of a head without those the merge gate forgives
 * (`automerge-gate.mjs`): a cancelled row beside a green run of the same
 * workflow on the head, and a failed row before a later run of it that
 * succeeded. The rule is the gate's own (`supersedeCancelled`), keyed as the
 * gate keys it, by the workflow run of a row's check suite. Nothing is
 * forgiven when the head's runs fill the page.
 */
function standing(t, repo, sha, failing) {
  const fossils = failing.filter((row) => FOSSIL_CONCLUSIONS.includes(row.conclusion));
  if (fossils.length === 0) return failing;
  const runs = list(
    t.api(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=${PER_PAGE}`)?.workflow_runs,
  );
  if (runs.length >= PER_PAGE) return failing;
  const id = (value) => (typeof value === "number" ? value : null);
  const bySuite = new Map(runs.map((row) => [id(row?.check_suite_id), row]));
  bySuite.delete(null);
  const lineage = (row, conclusion) => ({
    workflow: id(row?.workflow_id),
    run: id(row?.id),
    conclusion,
    order: id(row?.id),
  });
  const { superseded } = supersedeCancelled(
    fossils.map((row) => ({
      row,
      ...lineage(bySuite.get(id(row.check_suite?.id)), row.conclusion),
    })),
    runs.map((row) => lineage(row, row?.conclusion)),
  );
  return failing.filter((row) => !superseded.has(row));
}

/** True when the newest completed check run named `name` on `base` did not end green. */
function failedOn(t, repo, base, name) {
  const rows = (checkRuns(t, repo, base, name) ?? []).filter(ended);
  const newest = Math.max(...rows.map((row) => Date.parse(row.completed_at)));
  if (!Number.isFinite(newest)) return false;
  return rows
    .filter((row) => Date.parse(row.completed_at) === newest)
    .every((row) => !endedGreen(row));
}

/** True when `tip` has a check run named `name` and every one of them succeeded. */
function passesOn(t, repo, tip, name) {
  const rows = checkRuns(t, repo, tip, name);
  return (
    rows !== null &&
    rows.length > 0 &&
    rows.every((row) => ended(row) && row.conclusion === "success")
  );
}

/**
 * How a red head stands to the commit of the default branch it was built on:
 * `repaired` when every check that fails on the head also failed on that
 * commit and passes on the branch's tip, `waiting` when every one failed on
 * that commit and the tip does not pass them all yet, and `own` otherwise. A
 * head built on the tip is never `repaired`, since no commit both fails and
 * passes a check, and a head rebuilt on a tip that passes cannot be `repaired`
 * again: that keeps a head that is red for its own reason from being rebuilt
 * every morning (ADR-0260).
 */
function redByItsBase(t, run, pull) {
  const failing = standing(
    t,
    run.repo,
    pull.head.sha,
    (checkRuns(t, run.repo, pull.head.sha) ?? []).filter((row) => ended(row) && !endedGreen(row)),
  ).map((row) => row.name);
  if (failing.length === 0) return "own";
  if (failing.some((name) => typeof name !== "string" || name === "")) return "own";
  const compared = t.api(`repos/${run.repo}/compare/${run.defaultBranch}...${pull.head.sha}`);
  const base = compared?.merge_base_commit?.sha;
  const tip = compared?.base_commit?.sha;
  if (!SHA.test(base ?? "") || !SHA.test(tip ?? "")) throw new Unread();
  // Several heads built in the same red hour share a base and a failing check.
  run.checked ??= new Map();
  const once = (key, read) => {
    if (!run.checked.has(key)) run.checked.set(key, read());
    return run.checked.get(key);
  };
  const names = [...new Set(failing)];
  if (
    !names.every((name) => once(`failed ${base} ${name}`, () => failedOn(t, run.repo, base, name)))
  )
    return "own";
  return names.every((name) =>
    once(`passes ${tip} ${name}`, () => passesOn(t, run.repo, tip, name)),
  )
    ? "repaired"
    : "waiting";
}

/**
 * True when a rebuild was already requested for this head, or that cannot be
 * told: the pull request's events hold a `labeled` event for REFRESH_LABEL
 * that is not older than the head's commit, or they fill the page. Renovate
 * removes the label when it takes the request, so the label alone forgets.
 */
function refreshRequested(t, run, pull, commits) {
  const since = Date.parse(commits[commits.length - 1].commit?.committer?.date);
  if (Number.isNaN(since)) return true;
  const events = list(t.api(`repos/${run.repo}/issues/${pull.number}/events?per_page=${PER_PAGE}`));
  if (events.length >= PER_PAGE) return true;
  return events.some(
    (event) =>
      event?.event === "labeled" &&
      isLabel(event.label, REFRESH_LABEL) &&
      !(Date.parse(event.created_at) < since),
  );
}

/** Writes one label, whose name is a constant of this file, on a pull request. GitHub creates a label that does not exist yet. */
const addLabel = (t, run, pull, label) =>
  t.gh([
    "api",
    "--silent",
    "--method",
    "POST",
    `repos/${run.repo}/issues/${pull.number}/labels`,
    "-f",
    `labels[]=${label}`,
  ]);

/** Asks Renovate once to rebuild a head whose base was repaired, or null when a rebuild was already asked for this head. */
function refresh(t, run, pull, commits) {
  if (refreshRequested(t, run, pull, commits)) return null;
  if (run.refreshed >= REFRESH_LIMIT) return { state: "refresh-limit" };
  run.refreshed += 1;
  if (run.dryRun) return { state: "would-refresh" };
  return { state: addLabel(t, run, pull, REFRESH_LABEL) ? "refresh-requested" : "refresh-refused" };
}

/** Marks a pull request this step cannot move as waiting for the maintainer; the line keeps `state`. */
function deadEnd(t, run, pull, state) {
  if (run.dryRun || addLabel(t, run, pull, HUMAN_LABEL)) return { state, labelled: true };
  return { state: "label-refused" };
}

const CHECK_STATE = { red: "checks-red", pending: "checks-pending", unknown: "checks-unknown" };

const sameSet = (left, right) =>
  left.length === right.length &&
  [...left].sort().every((value, index) => value === [...right].sort()[index]);

/**
 * Makes one commit that carries a patch, in a scratch repository, and hands it
 * to `publish` while that repository still exists. The commit's parent is
 * `parent`, fetched from `repo` alone with its trees; the scratch repository
 * holds no work tree file, and the patch is applied to the index, so no file
 * of the parent is written to this machine and none can run. `message` and
 * `date` are the commit's whole message and its author and committer date.
 * `scanConfig`, when given, is the path in the parent's tree of the betterleaks
 * rules to scan the commit with; without it the transport's own rules are
 * used.
 *
 * It returns what `publish(commit, git)` returns, where `git` runs in the
 * scratch repository with `repo` as its remote, or `{ state }` when the patch
 * does not apply as it was read, leaves something other than ordinary files,
 * or the scan did not pass. Nothing is pushed here.
 */
export function commitPatch(
  t,
  { repo, parent, patchBytes, patchPaths, message, date, identity, scanConfig },
  publish,
) {
  const dir = mkdtempSync(join(tmpdir(), "update-apply-work-"));
  try {
    const work = join(dir, "work");
    const patchFile = join(dir, "fix.patch");
    writeFileSync(patchFile, patchBytes);
    const remote = t.remote(repo);
    const git = (args, options = {}) => t.git([...remote, ...args], { cwd: work, ...options });
    const must = (args, options) => {
      const result = git(args, options);
      if (result.status !== 0) throw new Unread();
      return result.stdout.toString("utf8").trim();
    };
    if (t.git(["init", "-q", "--template=", work], { cwd: dir }).status !== 0) throw new Unread();
    // The one commit and its trees. A blob arrives only when the patch touches
    // its file: the parent's content is not downloaded.
    must([
      "fetch",
      "-q",
      "--no-tags",
      "--depth",
      "1",
      "--filter=blob:none",
      SCRATCH_REMOTE,
      parent,
    ]);
    if (must(["rev-parse", "FETCH_HEAD"]) !== parent) throw new Unread();
    must(["read-tree", parent]);
    if (git(["apply", "--cached", "--whitespace=nowarn", patchFile]).status !== 0)
      return { state: "patch-does-not-apply" };
    // `--missing-ok`: the tree names blobs that were never fetched.
    const tree = must(["write-tree", "--missing-ok"]);
    // What changed is exactly what the reading of the patch saw.
    const changed = git([
      "diff-tree",
      "-r",
      "-z",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      parent,
      tree,
    ]);
    if (changed.status !== 0) throw new Unread();
    // `:<old mode> <new mode> <old id> <new id> <status>`, then the path.
    const fields = changed.stdout.toString("utf8").split("\0").filter(Boolean);
    const changedPaths = fields.filter((_, index) => index % 2 === 1);
    if (!sameSet(changedPaths, patchPaths)) return { state: "patch-does-not-apply" };
    // A patch leaves ordinary files: no link, which would name a path outside
    // the list, and no repository inside the repository.
    const modes = fields.filter((_, index) => index % 2 === 0).map((entry) => entry.split(" ")[1]);
    if (!modes.every((mode) => FILE_MODES.includes(mode))) return { state: "patch-path-outside" };
    const { name, email } = identity;
    const commit = must(["commit-tree", tree, "-p", parent], {
      input: message,
      env: {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
        GIT_COMMITTER_DATE: date,
      },
    });
    if (!SHA.test(commit)) throw new Unread();
    // Unlike the pre-commit hook, a scan that cannot run pushes nothing.
    let scan = "unavailable";
    if (scanConfig === undefined) scan = t.scan(work, `${parent}..${commit}`);
    else {
      // The rules as the parent's tree holds them, written beside the scratch
      // repository and never into it.
      const rules = git(["cat-file", "blob", `${parent}:${scanConfig}`]);
      if (rules.status === 0) {
        const rulesFile = join(dir, "betterleaks.toml");
        writeFileSync(rulesFile, rules.stdout);
        scan = t.scan(work, `${parent}..${commit}`, rulesFile);
      }
    }
    if (scan !== "clean")
      return { state: scan === "found" ? "secret-found" : "secret-scan-unavailable" };
    return publish(commit, git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Puts the patch on the pull request's branch as one commit whose parent is
 * the head the reader read.
 */
function applyPatch(t, run, pull, pair, readerRun) {
  const { patchBytes, patchPaths } = pair;
  if (patchBytes.length > APPLY_PATCH_MAX_BYTES || patchPaths.length > APPLY_PATCH_MAX_PATHS)
    return { state: "patch-too-large" };
  if (!patchPaths.every(pathAllowed)) return { state: "patch-path-outside" };
  const head = pull.head.sha;
  const made = {
    repo: run.repo,
    parent: head,
    patchBytes,
    patchPaths,
    message: patchCommitMessage({
      number: pull.number,
      patchSha256: createHash("sha256").update(patchBytes).digest("hex"),
      run: readerRun,
      identity: run.identity,
    }),
    date: `@${Math.floor(t.now() / 1000)} +0000`,
    identity: run.identity,
  };
  return commitPatch(t, made, (commit, git) => {
    if (run.dryRun) return { state: "would-patch" };
    // The push names the head it expects on the branch: a branch that moved
    // since the reader read it refuses the push, and so does one that is gone,
    // which a plain push would create again.
    const ref = `refs/heads/${pull.head.ref}`;
    const pushed = git([
      "push",
      "-q",
      `--force-with-lease=${ref}:${head}`,
      SCRATCH_REMOTE,
      `${commit}:${ref}`,
    ]);
    if (pushed.status !== 0) return { state: "push-refused" };
    const body = patchComment({
      repo: run.repo,
      number: pull.number,
      head,
      commit,
      run: readerRun,
    });
    const commented = t.gh(["pr", "comment", String(pull.number), "-R", run.repo, "--body", body]);
    return { state: commented ? "patched" : "patched-comment-failed", commit };
  });
}

/** What to do with a head that has a pair. */
function carryPair(t, run, pull, commits, pair, readerRun, checks, waiting) {
  const { verdict } = pair;
  if (verdict.verdict === "do-not-merge") return deadEnd(t, run, pull, "reader-declined");
  if (verdict.verdict === "fixed") return applyPatch(t, run, pull, pair, readerRun);
  // A head that is red as its base was is no dead end while the tip may yet
  // pass those checks: a later run asks for its rebuild.
  if (checks === "red" && !waiting) return deadEnd(t, run, pull, CHECK_STATE.red);
  if (checks !== "green") return { state: CHECK_STATE[checks] };
  const block = mergeBlock(t, run, pull, commits);
  if (block !== null) return { state: block };
  // Counted before it is sent, so that a merge whose answer was lost still counts.
  run.merged += 1;
  if (run.dryRun) return { state: "would-merge" };
  // Counted again on the server right before the merge: another account's run
  // may have merged since this run first counted. The larger number stands.
  const others = mergedByOthers(t, run.repo, run.defaultBranch) + 1;
  if (others > run.merged) run.merged = others;
  if (run.merged > MERGE_LIMIT) return { state: "merge-limit" };
  const merged = t.gh([
    "pr",
    "merge",
    String(pull.number),
    "-R",
    run.repo,
    "--squash",
    "--match-head-commit",
    pull.head.sha,
  ]);
  return { state: merged ? "merged" : "merge-refused" };
}

/** What to do with a head that has no pair: have it read once, when a reading can lead somewhere. */
function carryUnread(t, run, pull, commits, checks) {
  run.readerRuns ??= { rows: dispatchedRuns(t, run.repo, READER_WORKFLOW) };
  if (run.readerRuns.rows === null) return { state: "runs-unreadable" };
  const title = readerRunTitle(pull.number, pull.head.sha);
  const mine = run.readerRuns.rows.filter((row) => row?.display_title === title);
  if (mine.some((row) => row.status !== "completed")) return { state: "reading" };
  if (mine.length > 0) return { state: "read-failed" };
  if (checks === "pending" || checks === "unknown") return { state: CHECK_STATE[checks] };
  if (checks === "green") {
    const block = mergeBlock(t, run, pull, commits);
    if (block !== null) return { state: block };
  }
  if (run.dispatched >= DISPATCH_LIMIT) return { state: "dispatch-limit" };
  run.dispatched += 1;
  if (run.dryRun) return { state: "would-dispatch" };
  const sent = t.gh([
    "workflow",
    "run",
    READER_WORKFLOW,
    "-R",
    run.repo,
    "--ref",
    run.defaultBranch,
    "-f",
    `pull-request=${pull.number}`,
    "-f",
    `head=${pull.head.sha}`,
  ]);
  return { state: sent ? "dispatched" : "dispatch-refused" };
}

/**
 * What to do with an untouched head where no reader exists, once no rebuild
 * was requested for it in this run. A red head is a dead end unless it is red
 * as its base was and the tip does not pass those checks yet.
 */
function carryWithoutReader(t, run, pull, checks, byBase) {
  if (checks === "green") return { state: "no-reader" };
  if (checks !== "red") return { state: CHECK_STATE[checks] };
  if (byBase === "waiting") return { state: CHECK_STATE.red };
  return deadEnd(t, run, pull, CHECK_STATE.red);
}

/** The one thing this run does with one pull request, as `{ state, run?, code?, measures? }`. */
function carry(t, run, pull) {
  if (holdLabel(pull) !== null) return { state: "held" };
  if ((pull.labels ?? []).some((label) => isLabel(label, HUMAN_LABEL)))
    return { state: "needs-human" };
  const commits = t.api(pullCommitsPath(run.repo, pull.number));
  const state = commitState(pull, commits);
  if (state !== "pristine") return { state };
  if ((pull.labels ?? []).some((label) => isLabel(label, REFRESH_LABEL)))
    return { state: "refresh-pending" };
  const checks = checksOf(t, pull.head.sha);
  const byBase = checks === "red" ? redByItsBase(t, run, pull) : "own";
  // Before any reading: a rebuilt head is another head, and it is read then.
  const refreshed = byBase === "repaired" ? refresh(t, run, pull, commits) : null;
  if (refreshed !== null) return refreshed;
  if (!run.reader) return carryWithoutReader(t, run, pull, checks, byBase);
  const found = pairRun(t, run.repo, run.defaultBranch, pull);
  if (found === null) return carryUnread(t, run, pull, commits, checks);
  if (found.state) return found;
  const pair = receivePair(t, run.repo, pull, found.run);
  if (pair.state) return { ...pair, run: found.run };
  const waiting = byBase === "waiting";
  const carried = carryPair(t, run, pull, commits, pair, found.run, checks, waiting);
  return { ...carried, run: found.run, measures: pair.verdict.measures };
}

/** The states the total counts, and under which word. */
const COUNTED = {
  dispatched: "dispatch",
  "would-dispatch": "dispatch",
  "refresh-requested": "refresh",
  "would-refresh": "refresh",
  patched: "patch",
  "patched-comment-failed": "patch",
  "would-patch": "patch",
  merged: "merge",
  "would-merge": "merge",
};

function parseArgs(argv) {
  const options = { dryRun: false, pr: null };
  for (let index = 0; index < argv.length; index += 1) {
    const next = argv[index + 1] ?? "";
    if (argv[index] === "--dry-run" && !options.dryRun) options.dryRun = true;
    else if (argv[index] === "--pr" && options.pr === null && /^[1-9]\d{0,9}$/.test(next)) {
      options.pr = Number(next);
      index += 1;
    } else return null;
  }
  return options;
}

/** The pull requests of this run. One `--pr` that is refused here gives [], after its line. */
function selectPulls(t, run, pr) {
  if (pr === null) return openRenovatePulls(t, run.repo, run.defaultBranch);
  const pull = t.api(`repos/${run.repo}/pulls/${pr}`);
  if (isRenovatePull(pull, run.repo, run.defaultBranch)) return [pull];
  t.out(`pr=${pr} state=not-renovate`);
  return [];
}

/**
 * Runs once over the open Renovate pull requests, or over the one `--pr`
 * names. `t` is everything this step touches outside its own process; the
 * tests hand in their own.
 *
 * @returns {number} the exit status
 */
export function main(argv, t = defaultTransport()) {
  const stop = (code, status) => {
    t.err(`stop code=${code}`);
    return status;
  };
  const options = parseArgs(argv);
  if (options === null) {
    t.err(USAGE);
    return 2;
  }
  // First, because a gate that crashes exits 1, as one that refuses a head does.
  if (!t.gateStarts()) return stop("gate-cannot-start", 2);
  const repo = repositoryOf(t.originUrl());
  if (repo === null) return stop("no-repository", 2);
  if (!ghNewEnough(t.ghVersion())) return stop("gh-too-old", 2);
  const identity = t.identity();
  if (identity === null) return stop("no-identity", 2);

  const run = {
    repo,
    identity,
    dryRun: options.dryRun,
    dispatched: 0,
    refreshed: 0,
    defaultBranch: null,
    reader: true,
  };
  // Under --dry-run every count is what a run that writes would have written.
  const counts = { prs: 0, dispatch: 0, patch: 0, merge: 0, refresh: 0, label: 0 };
  const total = () =>
    t.out(
      `total prs=${counts.prs} dispatch=${counts.dispatch} patch=${counts.patch} merge=${counts.merge} refresh=${counts.refresh} label=${counts.label} mode=${options.dryRun ? "dry-run" : "live"}`,
    );
  const unread = (error) => {
    if (!(error instanceof Unread)) throw error;
    total();
    return stop("unread", 1);
  };
  let pulls;
  try {
    run.defaultBranch = t.api(`repos/${repo}`)?.default_branch;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(run.defaultBranch ?? "")) throw new Unread();
    if (!options.dryRun && !t.atDefaultTip(run.defaultBranch)) return stop("not-default-tip", 2);
    // Read once, before any pull request: a run is with a reader or without
    // one from its first line to its last.
    run.reader = t.readerDeployed();
    pulls = selectPulls(t, run, options.pr);
  } catch (error) {
    return unread(error);
  }

  for (const pull of pulls) {
    counts.prs += 1;
    const head = `pr=${pull.number} head=${pull.head.sha.slice(0, 12)}`;
    let result;
    try {
      result = carry(t, run, pull);
    } catch (error) {
      if (error instanceof Unread) t.out(`${head} state=unread`);
      return unread(error);
    }
    const done = COUNTED[result.state];
    if (done !== undefined) counts[done] += 1;
    if (result.labelled) counts.label += 1;
    t.out(
      `${head} state=${result.state}` +
        (result.run === undefined ? "" : ` run=${result.run}`) +
        (result.commit === undefined ? "" : ` commit=${result.commit.slice(0, 12)}`) +
        (result.code === undefined ? "" : ` code=${result.code}`) +
        (result.measures === undefined
          ? ""
          : ` agent-seconds=${result.measures.agentSeconds} model-requests=${result.measures.modelRequests} registry-requests=${result.measures.registryRequests}`),
    );
  }
  total();
  return 0;
}

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The checkout a run works on: the repository root (the cwd, or
 * `MW_REPO_ROOT`; ADR-0250), when that directory is itself the top of a git
 * work tree and this file runs from inside it. Anything else is null, which
 * ends the run at `no-repository`: a root that is not a checkout, a directory
 * inside another checkout, or a copy of this file that the named checkout does
 * not hold, so that the tip `atDefaultTip` reads is the tip of the code that
 * runs. That holds in this repository, where the file is tracked; run from an
 * installed package the file sits under `node_modules`, and what fixes its
 * code is the consumer's lockfile.
 */
export function ownCheckout(root = repoRoot(), here = HERE) {
  const top = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (top.status !== 0) return null;
  try {
    const checkout = realpathSync(top.stdout.trim());
    if (checkout !== realpathSync(root)) return null;
    return realpathSync(here).startsWith(`${checkout}${sep}`) ? checkout : null;
  } catch {
    return null;
  }
}

/** The name the scratch repository's one remote has in the `-c` options that describe it. */
export const SCRATCH_REMOTE = "origin";

/**
 * The `-c` options that give the scratch repository its remote: the address,
 * and that blobs left out of a fetch are fetched from it when git needs one.
 * They are passed on each command line and written to no configuration.
 */
export const scratchRemote = (url) => [
  "-c",
  `remote.${SCRATCH_REMOTE}.url=${url}`,
  "-c",
  `remote.${SCRATCH_REMOTE}.promisor=true`,
  "-c",
  `remote.${SCRATCH_REMOTE}.partialclonefilter=blob:none`,
];

/** The exit status betterleaks is told to use for a finding, so that a finding is not mistaken for a failure to scan. */
const SCAN_FOUND_EXIT = 9;

/**
 * The environment of the git that works in the scratch repository: no
 * configuration of the user or the system (no hook path, no rewrite of the
 * remote's address, no attribute driver), no prompt, and none of the variables
 * that point git at another repository. A test's `GIT_CONFIG_COUNT` triple
 * stays, since it is how the test lanes turn automatic maintenance off.
 */
function scratchGitEnv(env, extra = {}) {
  const kept = Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("GIT_") || key.startsWith("GIT_CONFIG_")),
  );
  return {
    ...kept,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

/**
 * The real `gh`, `git`, betterleaks and gate, run in `root` with `env`. Every
 * child's output is captured, never inherited, so nothing a child prints
 * reaches this process's own output.
 */
export function defaultTransport(root = ownCheckout(), env = process.env) {
  const child = (
    command,
    args,
    { encoding, cwd = root ?? undefined, timeout = 120_000, input, childEnv = env } = {},
  ) =>
    spawnSync(command, args, {
      cwd,
      env: childEnv,
      encoding,
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout,
      killSignal: "SIGKILL",
    });
  const text = (command, args) => {
    const result = child(command, args, { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : "";
  };
  const originUrl = () => (root === null ? "" : text("git", ["remote", "get-url", "origin"]));
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    now: () => Date.now(),
    originUrl,
    ghVersion: () => text("gh", ["--version"]),
    identity: () => {
      const name = text("git", ["config", "user.name"]);
      const email = text("git", ["config", "user.email"]);
      return /^[^<>\n]+$/.test(name) && /^[^<>\s]+@[^<>\s]+$/.test(email) ? { name, email } : null;
    },
    // The checkout is the default branch's tip as the remote has it now, with
    // no uncommitted change to this package or to the secret scan's rules.
    atDefaultTip: (defaultBranch) => {
      const remote = text("git", ["ls-remote", "origin", `refs/heads/${defaultBranch}`]);
      const head = text("git", ["rev-parse", "HEAD"]);
      const dirty = child(
        "git",
        ["status", "--porcelain", "--", "packages/harness", ".betterleaks.toml"],
        { encoding: "utf8" },
      );
      return (
        SHA.test(head) &&
        remote.split(/\s+/)[0] === head &&
        dirty.status === 0 &&
        dirty.stdout === ""
      );
    },
    // Whether the commit the checkout is at holds the reader's workflow. The
    // commit and not the work tree: `atDefaultTip` looks for no uncommitted
    // change to a workflow file, so one deleted or added in the work tree
    // would otherwise change what a run at a clean tip does.
    readerDeployed: () => {
      const listed = child(
        "git",
        ["ls-tree", "--full-tree", "--name-only", "HEAD", "--", READER_WORKFLOW_PATH],
        { encoding: "utf8" },
      );
      const names = listed.status === 0 ? listed.stdout.trim() : null;
      if (names === READER_WORKFLOW_PATH) return true;
      if (names === "") return false;
      throw new Unread();
    },
    api: (path) => {
      const result = child("gh", ["api", path], { encoding: "utf8" });
      if (result.status !== 0) throw new Unread();
      try {
        return JSON.parse(result.stdout);
      } catch {
        throw new Unread();
      }
    },
    gh: (args) => child("gh", args).status === 0,
    // Whether the merge gate gets as far as its own usage exit. It is started
    // without a head, so it asks GitHub nothing, and with a `REPO`, so it does
    // not open harness.config.mjs for one.
    gateStarts: () =>
      child(process.execPath, [join(HERE, "automerge-gate.mjs")], {
        childEnv: { ...env, REPO: "none/none" },
      }).status === GATE_USAGE_EXIT,
    gate: (sha) => {
      const result = child(process.execPath, [join(HERE, "automerge-gate.mjs"), "--sha", sha], {
        encoding: "utf8",
        childEnv: { ...env, REPO: repositoryOf(originUrl()) ?? "" },
      });
      return { status: result.status, stdout: result.stdout };
    },
    download: (run, name, dir) =>
      child("gh", [
        "run",
        "download",
        String(run),
        "-R",
        repositoryOf(originUrl()),
        "-n",
        name,
        "-D",
        dir,
      ]).status === 0,
    // The scratch repository's git. `input` is the child's stdin.
    git: (args, { cwd, input, env: extra } = {}) => {
      const result = child("git", args, {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        childEnv: scratchGitEnv(env, extra),
        input,
      });
      return { status: result.status, stdout: result.stdout ?? Buffer.alloc(0) };
    },
    // Where the scratch repository fetches from and pushes to: the repository
    // of the checkout's origin over HTTPS, with `gh` as the one credential
    // helper, named on the command line and written to no configuration.
    remote: (repo) => [
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      ...scratchRemote(`https://github.com/${repo}.git`),
    ],
    // `clean`, `found` or `unavailable`, from betterleaks 1.x over the commits
    // of `range` with the rules in `config`: by default the checkout's own,
    // which are the default branch's when this step writes.
    scan: (dir, range, config = join(root ?? "", ".betterleaks.toml")) => {
      const version = child("betterleaks", ["version"], { encoding: "utf8" });
      if (version.status !== 0 || !/^1\./.test(version.stdout.trim()) || !existsSync(config))
        return "unavailable";
      // The git that betterleaks starts reads the scratch repository under
      // the same environment as this step's own git.
      const scanned = child(
        "betterleaks",
        [
          "git",
          dir,
          "--redact",
          "--no-banner",
          "--no-color",
          "--exit-code",
          String(SCAN_FOUND_EXIT),
          "--config",
          config,
          `--log-opts=${range}`,
        ],
        { childEnv: scratchGitEnv(env) },
      );
      if (scanned.status === 0) return "clean";
      return scanned.status === SCAN_FOUND_EXIT ? "found" : "unavailable";
    },
  };
}

// realpath both sides: a symlinked argv[1] and a direct path both run main();
// an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = main(process.argv.slice(2));
}
