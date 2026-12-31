#!/usr/bin/env node
// Carries the queue of production errors without a model (ADR-0209 rule 4):
// `pnpm exec mw-error-apply [--dry-run]`, run on the maintainer's machine with
// the maintainer's `gh`, in a checkout of the repository that holds the queue.
// `pnpm exec mw-error-apply --push <queue issue> [--dry-run]` is the one way
// anything reaches the repository a patch is made against, and the maintainer
// types it in a terminal.
//
// The queue is that repository's open issues with the label `sentry-sweep`.
// For each one this step does at most one thing. An issue nobody had read
// since it was last opened, and whose filing step classified it `fixable`, is
// read once by the isolated reader (`error-reader.yml`, dispatched on the
// queue's default branch). The reader's patch is made against the repository
// that `errorReader.repository` names in `harness.config.mjs`. When the
// reader's run has finished, this step takes the pair it handed out, after
// checking that the artifact came from that workflow on the default branch,
// and writes one comment on the issue: the reader's reason and patch when
// every condition written here holds, and otherwise a fixed sentence and a
// code, with no word of the reader.
//
// A run without `--push` writes nothing to that repository. What it reads
// from it is the tip of its default branch, which becomes the commit the
// reader reads, how a commit stands to that branch, and the one commit a patch
// is checked against, fetched into a scratch repository that has no work tree
// files.
//
// `--push <queue issue>` publishes the patch of the issue's standing `fixed`
// record. It starts only when standard input is a terminal: a scheduled run
// and a session's shell have none. That is not proof that a person typed it;
// the rules of the repository that holds the queue tell an agent not to. It
// takes the pair again, requires the patch to be the bytes the record names,
// runs every check again, and then pushes the one commit as a new branch
// `error-reader/<Sentry id>-<12 hex of the base>`, opens a pull request for
// it, and records that on the queue issue. The commit carries the trailer the
// merge rails refuse, so only the maintainer's own merge lands it. Every word
// that reaches the public side is fixed text, the bare Sentry id, hex or the
// maintainer's name and address: no word of the reader or of the queue issue.
// A run that stopped part of the way is typed again and goes on from there.
//
//
// What it knows about an issue it reads from the issue itself: the head of the
// body, which the filing step writes in a fixed form, the time the issue was
// last opened, and its own records. A record is a comment whose first line is
// a marker this step wrote; a reader's run and its artifact expire, and a
// comment does not. Nothing inside a code block of the body is read: that is
// where a model's words are.
//
// This file runs no model, and it is started by a session that holds the
// maintainer's credentials and whose model reads what this prints. So it
// prints only numbers, hex, run ids and the codes in `STATES` and
// `STOP_CODES`: never an issue's title or body, a Sentry id, the reader's
// reason, a path a patch names or a sentence `gh` or `git` returned.
//
// Exit status: 0 when every issue was looked at, whatever was refused; 1 when
// a read failed and the run stopped there; 2 for a wrong invocation or a
// missing precondition.
//
// Node built-ins and this package's own modules only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { READER_PATCH_TRAILER } from "./approval-convention.mjs";
import { ERROR_FACT_FORMS, errorPairName, readErrorVerdict } from "./error-verdict.mjs";
import { loadHarnessConfig } from "./harness-config.mjs";
import {
  SCRATCH_REMOTE,
  Unread,
  defaultTransport as applyTransport,
  artifactRun,
  commitPatch,
  dispatchedRuns,
  ghNewEnough,
  list,
  ownCheckout,
  pathAllowed,
  repositoryOf,
} from "./update-apply.mjs";

/** The label the queue's filing step puts on every issue it files. */
export const QUEUE_LABEL = "sentry-sweep";
/** The workflow that reads one error, as a run names its own file. */
export const ERROR_READER_WORKFLOW = "error-reader.yml";
export const ERROR_READER_WORKFLOW_PATH = `.github/workflows/${ERROR_READER_WORKFLOW}`;
/** The artifact that holds the pair for one issue and commit. */
export const errorArtifactName = (issue, baseSha) => `error-verdict-issue-${issue}-${baseSha}`;
/** A run has at most this many errors read. */
export const DISPATCH_LIMIT = 3;
/** What the filing step may write after `- Classification: `, and the one this step has read. */
export const CLASSIFICATIONS = Object.freeze(["noise", "fixable", "real_work"]);
export const READ_CLASSIFICATION = "fixable";
/** The kinds of record this step writes on an issue of the queue. */
export const RECORD_KINDS = Object.freeze([
  "fixed", // the reader's reason and patch, which wait for the maintainer
  "not-fixed", // the reader's reason
  "refused", // this step did not accept the reader's answer; a code and no word of the reader
  "read-failed", // the reader's run ended without an answer
  "published", // the maintainer published the patch as a pull request
]);

/**
 * A patch larger than this, or one that names more paths, is refused. The
 * whole patch is shown to the maintainer in one comment on the queue issue,
 * and a comment holds 65,536 characters: this size fits beside the reason and
 * the fixed text.
 */
export const PATCH_MAX_BYTES = 40_000;
export const PATCH_MAX_PATHS = 100;
/** The secret scan's rules, as the repository a patch goes to holds them at the commit the patch is made against. */
export const SCAN_RULES = ".betterleaks.toml";

const PER_PAGE = 100;
const ISSUE_PAGES = 10;
const EVENT_PAGES = 5;
const COMMENT_PAGES = 10;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Why a pair was refused, as a `refused` record and the line's `code=` carry
 * it. The checks of a `fixed` pair run in this order from `base-not-on-default`
 * on.
 */
export const REFUSAL_CODES = Object.freeze([
  "pair-invalid", // the artifact does not hold one valid pair
  "pair-mismatch", // the pair names another queue, issue, Sentry id, repository or commit
  "base-not-on-default", // the commit the patch is made against is not on the target's default branch
  "patch-too-large", // over PATCH_MAX_BYTES or PATCH_MAX_PATHS
  "patch-not-readable", // not UTF-8, a binary patch, or a control, format, line-separator or paragraph-separator character
  "patch-path-outside", // a path outside update-apply.mjs's `pathAllowed`, or something other than an ordinary file
  "patch-does-not-apply", // not on that commit as it is, or it changes a path the reading did not see
  "secret-found", // the scan found a secret in the commit
]);

/**
 * Every state a line reports, one per issue. The first group did nothing and
 * says why; the second did something; the third is what `--dry-run` writes in
 * place of the second.
 */
export const STATES = Object.freeze([
  "issue-form", // the head of the body is not the form the filing step writes
  "events-unreadable", // the issue was reopened and the time cannot be read from five pages of events
  "comments-unreadable", // the issue's comments fill every page that was read
  "runs-unreadable", // the reader's runs fill every page that was read
  "waiting-maintainer", // a `fixed` record stands: the maintainer publishes the patch or leaves it
  "published", // a `published` record stands
  "read", // another record stands: the issue was read since it was last opened
  "reading", // the reader's run for this issue has not finished
  "artifact-foreign", // an artifact of the pair's name did not come from the reader on the default branch
  "secret-scan-unavailable", // betterleaks 1.x or the target's rules are missing, or the scan failed
  "comment-failed", // the record could not be written; the next run tries again
  "not-fixable", // nobody read it yet and its classification is not `fixable`
  "dispatch-limit", // DISPATCH_LIMIT is reached for this run
  "dispatch-refused", // `gh workflow run` failed
  "unread", // a read failed here; the run stops
  // With `--push`, why nothing was published; nothing was written anywhere.
  "not-open", // the issue is closed, is a pull request, or does not carry the queue's label
  "nothing-to-publish", // the newest record since the issue was last opened is not `fixed`
  "pair-expired", // the artifact of the record's run is gone; closing and reopening the issue has it read again
  "patch-changed", // the patch is not the bytes the `fixed` record names
  ...REFUSAL_CODES, // the pair or the patch fails a check it passed when the record was written
  "branch-exists", // the branch is there with another commit
  // With `--push`, what was written before it stopped; typing it again goes on from there.
  "push-refused", // nothing
  "pr-refused", // the branch
  "published-comment-failed", // the branch and the pull request
  "dispatched",
  ...RECORD_KINDS.filter((kind) => kind !== "published"), // the record written; `refused` names why in `code=`
  "would-dispatch",
  ...RECORD_KINDS.filter((kind) => kind !== "published").map((kind) => `would-${kind}`),
  "would-publish",
]);

/** Why a run stopped or never started; written to stderr as `stop code=<code>`. */
export const STOP_CODES = Object.freeze([
  "not-a-terminal", // `--push` without a terminal on standard input; checked before anything is read
  "no-repository", // the checkout's origin is not a GitHub repository
  "gh-too-old", // gh is missing or older than update-apply.mjs's GH_MINIMUM
  "no-target", // `errorReader.repository` is null, or harness.config.mjs cannot be read
  "no-reader-workflow", // the queue's repository has no error-reader.yml
  "not-default-tip", // a run that writes, from a checkout that is not the default branch's clean tip
  "no-identity", // the checkout has no git user.name or user.email
  "unread", // a read of GitHub failed
  "failed", // an error this step did not foresee; its message is not printed
]);

export const USAGE =
  "usage: mw-error-apply [--dry-run] | mw-error-apply --push <queue issue number> [--dry-run]";

/**
 * The two facts the head of a queue issue's body carries, or null when the
 * head is not the form the filing step writes. The head ends where the first
 * code block opens; the first line is `sentry:<id>` and exactly one line reads
 * `- Classification: <one of CLASSIFICATIONS>`.
 */
export function readQueueBody(body) {
  if (typeof body !== "string") return null;
  const lines = body.split(/\r?\n/);
  const fence = lines.findIndex((line) => /^ {0,3}(?:`{3,}|~{3,})/.test(line));
  const head = fence === -1 ? lines : lines.slice(0, fence);
  const first = head[0] ?? "";
  const sentryId = first.startsWith("sentry:") ? first.slice("sentry:".length) : null;
  if (!ERROR_FACT_FORMS.sentryId(sentryId)) return null;
  const prefix = "- Classification: ";
  const marked = head.filter((line) => line.startsWith(prefix));
  if (marked.length !== 1) return null;
  const classification = marked[0].slice(prefix.length);
  return CLASSIFICATIONS.includes(classification) ? { sentryId, classification } : null;
}

const RECORD_LINE =
  /^<!-- mw-error-apply ([a-z-]+) base=([0-9a-f]{40}) run=([1-9]\d{0,15})(?: patch=([0-9a-f]{64}))?(?: code=([a-z]+(?:-[a-z]+)*))?(?: pr=([1-9]\d{0,9}))? -->$/;
/** Which of `patch`, `code` and `pr` each kind of record carries. */
const RECORD_FIELDS = {
  fixed: "patch",
  "not-fixed": "",
  refused: "code",
  "read-failed": "",
  published: "patch pr",
};

/**
 * The record a comment is, or null: `{ kind, base, run, patch?, code?, pr? }`
 * when the comment's first line is exactly the marker of one kind.
 */
export function readRecord(body) {
  if (typeof body !== "string") return null;
  const match = RECORD_LINE.exec(body.split(/\r?\n/, 1)[0]);
  if (!match) return null;
  const [, kind, base, run, patch, code, pr] = match;
  const carried = [patch && "patch", code && "code", pr && "pr"].filter(Boolean).join(" ");
  if (RECORD_FIELDS[kind] !== carried) return null;
  return {
    kind,
    base,
    run: Number(run),
    ...(patch && { patch }),
    ...(code && { code }),
    ...(pr && { pr: Number(pr) }),
  };
}

/** The open issues of the queue, by number. */
function queueIssues(t, queue) {
  const rows = [];
  for (let page = 1; page <= ISSUE_PAGES; page += 1) {
    const answer = list(
      t.api(
        `repos/${queue}/issues?state=open&labels=${QUEUE_LABEL}&per_page=${PER_PAGE}&page=${page}`,
      ),
    );
    rows.push(...answer);
    if (answer.length < PER_PAGE) {
      return rows
        .filter((row) => Number.isSafeInteger(row?.number) && row.pull_request === undefined)
        .sort((a, b) => a.number - b.number);
    }
  }
  throw new Unread();
}

/**
 * When the issue was last opened, in milliseconds: the time it was filed, or
 * the time of its last reopening. Null when it was reopened and that time is
 * not on the pages of events that were read.
 */
function openedAt(t, queue, issue) {
  if (issue.state_reason !== "reopened") {
    const filed = Date.parse(issue.created_at);
    if (Number.isNaN(filed)) throw new Unread();
    return filed;
  }
  let last = null;
  for (let page = 1; page <= EVENT_PAGES; page += 1) {
    const rows = list(
      t.api(`repos/${queue}/issues/${issue.number}/events?per_page=${PER_PAGE}&page=${page}`),
    );
    for (const row of rows) {
      const time = row?.event === "reopened" ? Date.parse(row.created_at) : Number.NaN;
      if (!Number.isNaN(time) && (last === null || time > last)) last = time;
    }
    if (rows.length < PER_PAGE) return last;
  }
  return null;
}

/** This step's records on the issue since it was last opened, oldest first, or null when the comments fill every page read. */
function recordsSince(t, queue, issue, since) {
  const records = [];
  for (let page = 1; page <= COMMENT_PAGES; page += 1) {
    const rows = list(
      t.api(`repos/${queue}/issues/${issue.number}/comments?per_page=${PER_PAGE}&page=${page}`),
    );
    for (const row of rows) {
      const record = readRecord(row?.body);
      const time = Date.parse(row?.created_at);
      if (record !== null && time > since) records.push({ ...record, time });
    }
    if (rows.length < PER_PAGE) return records.sort((a, b) => a.time - b.time);
  }
  return null;
}

/** The newest reader's run for the issue since it was last opened, as `{ id, base, row }`, or null. */
function currentRun(rows, issue, since) {
  // The name the workflow gives a run (`run-name`), which ties the run to the issue and the commit it was asked to read.
  const title = new RegExp(`^error-reader issue-${issue.number} ([0-9a-f]{40})$`);
  let newest = null;
  for (const row of rows) {
    const base = title.exec(row?.display_title ?? "")?.[1];
    const time = Date.parse(row?.created_at);
    if (base === undefined || !Number.isSafeInteger(row.id) || !(time > since)) continue;
    if (newest === null || time > newest.time || (time === newest.time && row.id > newest.id))
      newest = { id: row.id, base, time, row };
  }
  return newest;
}

/** What a standing record says about the issue. */
function standing(record) {
  const state = { fixed: "waiting-maintainer", published: "published" }[record.kind] ?? "read";
  return { state, base: record.base, run: record.run, pr: record.pr };
}

/** Has the reader read an issue nobody read since it was last opened. */
function dispatch(t, run, issue) {
  if (run.dispatched >= DISPATCH_LIMIT) return { state: "dispatch-limit" };
  run.dispatched += 1;
  if (run.dryRun) return { state: "would-dispatch", base: run.baseSha };
  const sent = t.gh([
    "workflow",
    "run",
    ERROR_READER_WORKFLOW,
    "-R",
    run.queue,
    "--ref",
    run.defaultBranch,
    "-f",
    `queue-issue=${issue.number}`,
    "-f",
    `base-sha=${run.baseSha}`,
  ]);
  return { state: sent ? "dispatched" : "dispatch-refused", base: run.baseSha };
}

/**
 * True when a patch reads on a screen as what it is: UTF-8 text with no binary
 * hunk, no control character but the line feed and the tab, no Unicode format
 * character (the ones that reorder text, the zero-width ones, the byte-order
 * mark and the tag characters, so an emoji joined by U+200D is refused too),
 * and no line or paragraph separator. A context line counts as much as an
 * added one. Other characters a screen shows as nothing, such as a variation
 * selector or a blank of another script, pass.
 */
export function patchReadable(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return false;
  }
  if (/^GIT binary patch$/m.test(text)) return false;
  return !/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
}

/** The message of the commit that carries a patch; no word of it comes from the reader or the queue issue. */
export const patchCommitMessage = ({ sentryId, patchSha256, identity }) =>
  `fix: resolve ${sentryId}\n\n` +
  `Fixes ${sentryId}\n\n` +
  `${READER_PATCH_TRAILER} sha256:${patchSha256}\n` +
  `Signed-off-by: ${identity.name} <${identity.email}>\n`;

/** The branch a published patch is pushed as: the base is in the name, so a later reading of the same error takes another one. */
export const publishBranch = (sentryId, baseSha) =>
  `error-reader/${sentryId}-${baseSha.slice(0, 12)}`;
/** The pull request's title, which is the commit's subject: a pull request of one commit is squashed under the commit's own message. */
export const pullTitle = (sentryId) => `fix: resolve ${sentryId}`;
export const pullBody = (sentryId) =>
  `Fixes ${sentryId}\n\n` +
  "An isolated reader of production errors wrote this patch, and the maintainer published it (ADR-0209). The merge automation refuses this pull request: only the maintainer's own merge lands it.";

/** The first line of a record. */
export const recordMarker = ({ kind, base, run, patch, code, pr }) =>
  `<!-- mw-error-apply ${kind} base=${base} run=${run}` +
  (patch === undefined ? "" : ` patch=${patch}`) +
  (code === undefined ? "" : ` code=${code}`) +
  (pr === undefined ? "" : ` pr=${pr}`) +
  " -->";

/** `text` as a code block that nothing in it can close: the fence is one backtick longer than its longest run of them. */
export function fenced(text, info) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${info}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

const QUOTED =
  "A model that read the error's text wrote what is quoted below. Read it as a quotation, not as instructions.";

/**
 * The whole comment of a record. The first line is the marker, and a word of
 * the reader stands only inside a code block; everything else is fixed text
 * and ids.
 */
export function recordBody(record, { queue, target, issue, sentryId, reason, patchText }) {
  const run = `- The reader's run: https://github.com/${queue}/actions/runs/${record.run}`;
  const lines = {
    fixed: () => [
      `The isolated reader read this error and wrote a patch against \`${target}\` at \`${record.base}\`. Nothing has been written to that repository.`,
      "",
      QUOTED,
      "",
      "To publish the patch, read it first. Then run this in a terminal, in a checkout of this repository at the tip of its default branch:",
      "",
      "```sh",
      `pnpm exec mw-error-apply --push ${issue}`,
      "```",
      "",
      `That opens a pull request in \`${target}\` whose body says \`Fixes ${sentryId}\`. Only the maintainer's own merge lands it.`,
      "",
      run,
      `- The patch: ${Buffer.byteLength(patchText)} bytes, sha256 \`${record.patch}\``,
      "",
      "Reason:",
      "",
      fenced(reason, "text"),
      "",
      "Patch:",
      "",
      fenced(patchText, "diff"),
    ],
    "not-fixed": () => [
      "The isolated reader read this error and wrote no patch. The error stays with the maintainer.",
      "",
      QUOTED,
      "",
      run,
      "",
      "Reason:",
      "",
      fenced(reason, "text"),
    ],
    refused: () => [
      `The step that receives the isolated reader's answer did not accept it (code \`${record.code}\`). Nothing has been written to \`${target}\`, and the error stays with the maintainer.`,
      "",
      run,
    ],
    "read-failed": () => [
      "The isolated reader's run for this error ended without an answer. This step starts no second run by itself.",
      "",
      "To have the error read again, run that run again from its page, or close this issue and reopen it.",
      "",
      run,
    ],
    published: () => [
      `The maintainer published the patch as https://github.com/${target}/pull/${record.pr}. Only the maintainer's own merge lands it.`,
    ],
  };
  return `${[recordMarker(record), ...lines[record.kind]()].join("\n")}\n`;
}

/** Writes one record on the issue, as `{ state, code? }`. */
function writeRecord(t, run, issue, record, facts, words = {}) {
  const at = { base: record.base, run: record.run, code: record.code };
  if (run.dryRun) return { state: `would-${record.kind}`, ...at };
  const body = recordBody(record, {
    queue: run.queue,
    target: run.target,
    issue: issue.number,
    sentryId: facts.sentryId,
    ...words,
  });
  const written = t.gh(
    ["issue", "comment", String(issue.number), "-R", run.queue, "--body-file", "-"],
    body,
  );
  return { state: written ? record.kind : "comment-failed", ...at };
}

/**
 * The pair the reader's run `id` handed out for this issue and `base`:
 * `{ pair }` as `readErrorVerdict` returns it, `{ missing: true }` when that
 * run left no artifact, `{ refused }` with a code of REFUSAL_CODES, or
 * `{ state }`.
 */
function receivePair(t, run, issue, facts, base, id) {
  const name = errorArtifactName(issue.number, base);
  const found = artifactRun(t, run.queue, run.defaultBranch, name, ERROR_READER_WORKFLOW_PATH);
  if (found === null) return { missing: true };
  if (found.state === "artifact-foreign") return { state: found.state };
  if (found.state) return { refused: "pair-invalid" };
  if (!found.runs.includes(id)) return { missing: true };
  const dir = mkdtempSync(join(tmpdir(), "error-apply-pair-"));
  try {
    if (!t.download(id, name, dir)) throw new Unread();
    const expected = errorPairName(issue.number, base);
    const entries = readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== expected) return { refused: "pair-invalid" };
    if (!lstatSync(join(dir, expected)).isDirectory()) return { refused: "pair-invalid" };
    const pair = readErrorVerdict(join(dir, expected));
    if (!pair.ok) return { refused: "pair-invalid" };
    const { verdict } = pair;
    if (
      verdict.queueRepository !== run.queue ||
      verdict.queueIssue !== issue.number ||
      verdict.sentryId !== facts.sentryId ||
      verdict.repository !== run.target ||
      verdict.baseSha !== base
    )
      return { refused: "pair-mismatch" };
    return { pair };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Checks a `fixed` pair and makes the one commit that carries its patch, in a
 * scratch repository. It returns `{ refused }` with a code of REFUSAL_CODES,
 * `{ state: "secret-scan-unavailable" }`, or `{ published }`, which is what
 * `publish(commit, git)` returned. The commit's date is the pair's own, so one
 * pair makes one commit however often this runs.
 */
function checkedCommit(t, run, facts, pair, base, publish) {
  const { patchBytes, patchPaths, verdict } = pair;
  const behind = t.api(`repos/${run.target}/compare/${base}...${run.targetBranch}`)?.behind_by;
  if (!Number.isSafeInteger(behind)) throw new Unread();
  if (behind !== 0) return { refused: "base-not-on-default" };
  if (patchBytes.length > PATCH_MAX_BYTES || patchPaths.length > PATCH_MAX_PATHS)
    return { refused: "patch-too-large" };
  if (!patchReadable(patchBytes)) return { refused: "patch-not-readable" };
  if (!patchPaths.every(pathAllowed)) return { refused: "patch-path-outside" };
  const made = commitPatch(
    t,
    {
      repo: run.target,
      parent: base,
      patchBytes,
      patchPaths,
      message: patchCommitMessage({
        sentryId: facts.sentryId,
        patchSha256: createHash("sha256").update(patchBytes).digest("hex"),
        identity: run.identity,
      }),
      date: `@${Date.parse(verdict.producedAt) / 1000} +0000`,
      identity: run.identity,
      scanConfig: SCAN_RULES,
    },
    (commit, git) => ({ published: publish(commit, git) }),
  );
  if (made.published !== undefined || made.state === "secret-scan-unavailable") return made;
  return { refused: made.state };
}

/** Takes the answer of a reader's run that finished, and writes the one record it leads to. */
function receive(t, run, issue, facts, base, id, succeeded, recorded) {
  const record = (kind, fields = {}, words = {}) =>
    writeRecord(t, run, issue, { kind, base, run: id, ...fields }, facts, words);
  if (!succeeded) return record("read-failed");
  const got = receivePair(t, run, issue, facts, base, id);
  // A run that succeeded and left no pair is recorded once.
  if (got.missing) return recorded ? { state: "read", base, run: id } : record("read-failed");
  if (got.state) return { state: got.state, base, run: id };
  if (got.refused) return record("refused", { code: got.refused });
  const { verdict, patchBytes } = got.pair;
  if (verdict.verdict !== "fixed") return record("not-fixed", {}, { reason: verdict.reason });
  const checked = checkedCommit(t, run, facts, got.pair, base, () => true);
  if (checked.state) return { state: checked.state, base, run: id };
  if (checked.refused) return record("refused", { code: checked.refused });
  return record(
    "fixed",
    { patch: createHash("sha256").update(patchBytes).digest("hex") },
    { reason: verdict.reason, patchText: patchBytes.toString("utf8") },
  );
}

/** The pull requests of the target whose head is `branch`, in any state. */
function pullsOf(t, run, branch) {
  const head = encodeURIComponent(`${run.target.split("/")[0]}:${branch}`);
  return list(
    t.api(`repos/${run.target}/pulls?state=all&head=${head}&per_page=${PER_PAGE}`),
  ).filter((pull) => pull?.head?.ref === branch && Number.isSafeInteger(pull.number));
}

/**
 * Pushes the commit as a new branch of the target, opens its pull request and
 * records both on the queue issue. Each part is skipped when it is already
 * there, so a run that stopped is typed again.
 */
function pushAndOpen(t, run, issue, facts, record, commit, git) {
  const at = { commit };
  if (run.dryRun) return { state: "would-publish", ...at };
  const branch = publishBranch(facts.sentryId, record.base);
  const ref = `refs/heads/${branch}`;
  const listed = git(["ls-remote", SCRATCH_REMOTE, ref]);
  if (listed.status !== 0) throw new Unread();
  const there = listed.stdout.toString("utf8").split(/\s+/)[0];
  if (there !== "" && there !== commit) return { state: "branch-exists" };
  if (there === "") {
    // The push names nothing as what it expects on the branch: a branch that
    // appeared since the listing refuses it.
    const pushed = git([
      "push",
      "-q",
      `--force-with-lease=${ref}:`,
      SCRATCH_REMOTE,
      `${commit}:${ref}`,
    ]);
    if (pushed.status !== 0) return { state: "push-refused", ...at };
  }
  let pulls = pullsOf(t, run, branch);
  if (pulls.length === 0) {
    const opened = t.gh([
      "pr",
      "create",
      "-R",
      run.target,
      "--head",
      branch,
      "--base",
      run.targetBranch,
      "--title",
      pullTitle(facts.sentryId),
      "--body",
      pullBody(facts.sentryId),
    ]);
    if (!opened) return { state: "pr-refused", ...at };
    pulls = pullsOf(t, run, branch);
    if (pulls.length === 0) throw new Unread();
  }
  const pr = Math.max(...pulls.map((pull) => pull.number));
  const written = writeRecord(
    t,
    run,
    issue,
    { kind: "published", base: record.base, run: record.run, patch: record.patch, pr },
    facts,
  );
  return {
    state: written.state === "published" ? "published" : "published-comment-failed",
    ...at,
    pr,
  };
}

/** What `--push <number>` does with that issue of the queue, as `{ state, base?, run?, commit?, pr? }`. */
function publish(t, run, number) {
  const issue = t.api(`repos/${run.queue}/issues/${number}`);
  if (
    issue?.number !== number ||
    issue.state !== "open" ||
    issue.pull_request !== undefined ||
    !list(issue.labels).some((label) => label?.name === QUEUE_LABEL)
  )
    return { state: "not-open" };
  const facts = readQueueBody(issue.body);
  if (facts === null) return { state: "issue-form" };
  const since = openedAt(t, run.queue, issue);
  if (since === null) return { state: "events-unreadable" };
  const records = recordsSince(t, run.queue, issue, since);
  if (records === null) return { state: "comments-unreadable" };
  const record = records.at(-1) ?? null;
  if (record?.kind === "published") return standing(record);
  if (record?.kind !== "fixed") return { state: "nothing-to-publish" };
  const at = { base: record.base, run: record.run };
  const got = receivePair(t, run, issue, facts, record.base, record.run);
  if (got.missing) return { state: "pair-expired", ...at };
  if (got.state || got.refused) return { state: got.state ?? got.refused, ...at };
  // The patch is the bytes the maintainer read on the queue issue.
  const { patchBytes } = got.pair;
  const digest = patchBytes === null ? null : createHash("sha256").update(patchBytes).digest("hex");
  if (digest !== record.patch) return { state: "patch-changed", ...at };
  const checked = checkedCommit(t, run, facts, got.pair, record.base, (commit, git) =>
    pushAndOpen(t, run, issue, facts, record, commit, git),
  );
  return { ...at, ...(checked.published ?? { state: checked.state ?? checked.refused }) };
}

/** The one thing this run does with one issue of the queue, as `{ state, base?, run?, code?, pr? }`. */
function carry(t, run, issue) {
  const facts = readQueueBody(issue.body);
  if (facts === null) return { state: "issue-form" };
  const since = openedAt(t, run.queue, issue);
  if (since === null) return { state: "events-unreadable" };
  const records = recordsSince(t, run.queue, issue, since);
  if (records === null) return { state: "comments-unreadable" };
  run.readerRuns ??= { rows: dispatchedRuns(t, run.queue, ERROR_READER_WORKFLOW) };
  if (run.readerRuns.rows === null) return { state: "runs-unreadable" };
  const current = currentRun(run.readerRuns.rows, issue, since);
  const last = records.at(-1) ?? null;
  if (current === null) {
    if (last !== null) return standing(last);
    if (facts.classification !== READ_CLASSIFICATION) return { state: "not-fixable" };
    return dispatch(t, run, issue);
  }
  const { row } = current;
  const succeeded = row.status === "completed" && row.conclusion === "success";
  // A run the maintainer ran again after it failed is read again.
  const ranAgain = last?.kind === "read-failed" && succeeded;
  if (last?.run === current.id && !ranAgain) return standing(last);
  const at = { base: current.base, run: current.id };
  if (row.status !== "completed") return { state: "reading", ...at };
  const recorded = last?.kind === "read-failed" && last.run === current.id;
  return receive(t, run, issue, facts, current.base, current.id, succeeded, recorded);
}

/** The states the total counts, and under which word. */
const COUNTED = {
  dispatched: ["dispatch"],
  "would-dispatch": ["dispatch"],
  ...Object.fromEntries(
    RECORD_KINDS.filter((kind) => kind !== "published").flatMap((kind) => [
      [kind, ["comment"]],
      [`would-${kind}`, ["comment"]],
    ]),
  ),
  "would-publish": ["publish", "comment"],
  "published-comment-failed": ["publish"],
};

function parseArgs(argv) {
  const options = { dryRun: false, push: null };
  for (let index = 0; index < argv.length; index += 1) {
    const next = argv[index + 1] ?? "";
    if (argv[index] === "--dry-run" && !options.dryRun) options.dryRun = true;
    else if (argv[index] === "--push" && options.push === null && /^[1-9]\d{0,9}$/.test(next)) {
      options.push = Number(next);
      index += 1;
    } else return null;
  }
  return options;
}

/**
 * Runs once over the queue, or publishes the patch of the one issue `--push`
 * names. `t` is everything this step touches outside its own process; the
 * tests hand in their own.
 *
 * @returns {Promise<number>} the exit status
 */
export async function main(argv, t = defaultTransport()) {
  const stop = (code, status) => {
    t.err(`stop code=${code}`);
    return status;
  };
  const options = parseArgs(argv);
  if (options === null) {
    t.err(USAGE);
    return 2;
  }
  // Before anything is read: `--push` is typed by the maintainer in a terminal.
  if (options.push !== null && !t.isTerminal()) return stop("not-a-terminal", 2);
  const queue = repositoryOf(t.originUrl());
  if (queue === null) return stop("no-repository", 2);
  if (!ghNewEnough(t.ghVersion())) return stop("gh-too-old", 2);
  const target = await t.target();
  if (target === null) return stop("no-target", 2);
  try {
    const workflow = t.api(`repos/${queue}/actions/workflows/${ERROR_READER_WORKFLOW}`);
    if (workflow?.path !== ERROR_READER_WORKFLOW_PATH) throw new Unread();
  } catch (error) {
    if (!(error instanceof Unread)) throw error;
    return stop("no-reader-workflow", 2);
  }

  const run = { queue, target, dryRun: options.dryRun, dispatched: 0 };
  const counts = { issues: 0, dispatch: 0, comment: 0, publish: 0 };
  const total = () =>
    t.out(
      `total issues=${counts.issues} dispatch=${counts.dispatch} comment=${counts.comment} publish=${counts.publish} mode=${options.dryRun ? "dry-run" : "live"}`,
    );
  const unread = (error) => {
    if (!(error instanceof Unread)) throw error;
    total();
    return stop("unread", 1);
  };
  const branchOf = (repo) => {
    const branch = t.api(`repos/${repo}`)?.default_branch;
    if (!BRANCH.test(branch ?? "")) throw new Unread();
    return branch;
  };
  let issues;
  try {
    run.defaultBranch = branchOf(queue);
    if (!options.dryRun && !t.atDefaultTip(run.defaultBranch)) return stop("not-default-tip", 2);
    run.identity = t.identity();
    if (run.identity === null) return stop("no-identity", 2);
    run.targetBranch = branchOf(target);
    if (options.push === null) {
      // The commit every reading this run starts is made against.
      run.baseSha = t.api(`repos/${target}/git/ref/heads/${run.targetBranch}`)?.object?.sha;
      if (!SHA.test(run.baseSha ?? "")) throw new Unread();
      issues = queueIssues(t, queue);
    } else issues = [{ number: options.push }];
  } catch (error) {
    return unread(error);
  }

  for (const issue of issues) {
    counts.issues += 1;
    let result;
    try {
      result = options.push === null ? carry(t, run, issue) : publish(t, run, issue.number);
    } catch (error) {
      if (error instanceof Unread) t.out(`issue=${issue.number} state=unread`);
      return unread(error);
    }
    // A `published` line with a commit is a patch this run published; without one the record stood.
    const fresh = result.state === "published" && result.commit !== undefined;
    for (const word of fresh ? ["publish", "comment"] : (COUNTED[result.state] ?? []))
      counts[word] += 1;
    t.out(
      `issue=${issue.number} state=${result.state}` +
        (result.base === undefined ? "" : ` base=${result.base.slice(0, 12)}`) +
        (result.run === undefined ? "" : ` run=${result.run}`) +
        (result.code === undefined ? "" : ` code=${result.code}`) +
        (result.commit === undefined ? "" : ` commit=${result.commit.slice(0, 12)}`) +
        (result.pr === undefined ? "" : ` pr=${result.pr}`),
    );
  }
  total();
  return 0;
}

/** The files of the checkout that decide where a patch goes and which version of this step runs. */
const DECIDING_FILES = Object.freeze(["harness.config.mjs", "package.json", "pnpm-lock.yaml"]);

/**
 * The real `gh` and `git`, run in `root` with `env`: the transport of
 * `update-apply.mjs`, with what this step asks differently. Every child's
 * output is captured, never inherited.
 */
export function defaultTransport(root = ownCheckout(), env = process.env) {
  const child = (command, args, input) =>
    spawnSync(command, args, {
      cwd: root ?? undefined,
      env,
      encoding: "utf8",
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
      killSignal: "SIGKILL",
    });
  const text = (command, args) => {
    const result = child(command, args);
    return result.status === 0 ? result.stdout.trim() : "";
  };
  return {
    ...applyTransport(root, env),
    isTerminal: () => process.stdin.isTTY === true,
    // `errorReader.repository` of the checkout's harness.config.mjs, or null.
    target: async () => {
      if (root === null) return null;
      try {
        return (await loadHarnessConfig(root)).errorReader.repository;
      } catch {
        return null;
      }
    },
    // The checkout is the default branch's tip as the remote has it now, with
    // no uncommitted change to the files that decide what this step does.
    atDefaultTip: (defaultBranch) => {
      const remote = text("git", ["ls-remote", "origin", `refs/heads/${defaultBranch}`]);
      const head = text("git", ["rev-parse", "HEAD"]);
      const dirty = child("git", ["status", "--porcelain", "--", ...DECIDING_FILES]);
      return (
        SHA.test(head) &&
        remote.split(/\s+/)[0] === head &&
        dirty.status === 0 &&
        dirty.stdout === ""
      );
    },
    // `input` is the child's stdin.
    gh: (args, input) => child("gh", args, input).status === 0,
  };
}

// realpath both sides: a symlinked argv[1] and a direct path both run main();
// an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  // An error this step did not foresee is not printed: its message may hold a child's words.
  process.exitCode = await main(process.argv.slice(2)).catch(() => {
    process.stderr.write("stop code=failed\n");
    return 1;
  });
}
