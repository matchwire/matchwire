#!/usr/bin/env node
// The existing publisher's attempt/receipt entrypoints (ADR-0004, ADR-0040).
// Comments are advisory; only native attempt/artifact evidence admits reuse.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactName,
  capture,
  carry,
  clearApproval,
  execution,
  latestPrior,
  newAttempt,
  parseReceipt,
  publishWithRetry,
  readAttempt,
  transport,
} from "./review-receipt.ts";
import { recordStatus } from "./approval-convention.mjs";
import { BOT, guard } from "./review-prepare.ts";
import { summarize } from "./review-result-summary.mjs";

// One publication is the guard and the publisher together: the guard's reads
// are the first reads of every attempt, so a transient failure there (a 503
// on the pull request read, say) restarts the publication like any other.
export const publishGuarded = (t, context, receipt, prior, upload, options = {}) =>
  publishWithRetry(t, receipt, prior, upload, { ...options, before: () => guard(t, context) });

// Every write reads the guard first and then goes out as it was asked for. A
// status the run decides is a write too, made later by the review approval
// App, so handing it on reads the guard first as well: the recorder must be in
// place before the guard, or nothing is guarded and the call fails.
export function guardWrites(t, context, check = guard) {
  const mutate = t.mutate;
  const record = t.recordStatus;
  assert(typeof record === "function", "guard the writes after the status recorder is in place");
  t.mutate = (method, path, fields) => {
    check(t, context);
    mutate(method, path, fields);
  };
  t.recordStatus = (sha, fields) => {
    check(t, context);
    record(sha, fields);
  };
  return t;
}
// Each `claude-approved` status the run decides becomes the step's output, the
// last one winning, for the job that writes it as the review approval App
// (ADR-0004). No output file, no output.
export function recordStatuses(t, output) {
  t.recordStatus = (sha, fields) => recordStatus(output, sha, fields);
  return t;
}
// The decision comes before any removal (ADR-0004). A carry leaves the label
// and the status as they are, and publication writes both again for the head.
// Anything else takes the approval off the head before the model runs: its
// label, and its status turns red until the run publishes a verdict. A decision
// that cannot be completed cannot tell an unchanged head from a changed one,
// so it takes the approval off too, and then fails. `current` builds the
// receipt of the running review from its own reads, which belong to the
// decision. Every write here goes through the guarded transport.
export async function decide(t, context, run, current) {
  let decided;
  try {
    const receipt = current();
    const prior = latestPrior(t, receipt);
    decided = { receipt, prior, root: await carry(t, receipt, prior) };
  } catch (error) {
    try {
      clearApproval(t, context.identity, run);
    } catch (refused) {
      throw new Error(`${error.message}; the approval was not removed: ${refused.message}`, {
        cause: error,
      });
    }
    throw error;
  }
  if (!decided.root) clearApproval(t, context.identity, run);
  return decided;
}
// The first line of every summary comment. GitHub does not show it.
export const SUMMARY_MARKER = "<!-- claude-review-summary -->";
// The review's summary goes into the comment that an earlier review wrote as a
// summary, and into a new comment when there is none. The job's account alone
// does not identify that comment: other jobs comment as the same account, so
// the account's newest comment can be a CLA prompt or a plan (ADR-0004). Every
// page is read before anything is written, and a failed read throws: a post
// after a partial read would add a second summary.
export function postSummary(t, repo, pr, summary) {
  let own = null;
  for (let page = 1; ; page++) {
    const batch = t.api(`repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    assert(Array.isArray(batch), "comments unreadable");
    for (const comment of batch) {
      if (comment?.user?.login !== BOT || typeof comment.body !== "string") continue;
      if (comment.body.split(/\r?\n/, 1)[0] !== SUMMARY_MARKER) continue;
      assert(Number.isSafeInteger(comment.id) && comment.id > 0, "comments unreadable");
      if (own === null || comment.id > own) own = comment.id;
    }
    if (batch.length < 100) break;
    assert(page < 100, "comments pagination limit");
  }
  const fields = { body: `${SUMMARY_MARKER}\n${summary}` };
  if (own === null) t.mutate("POST", `repos/${repo}/issues/${pr}/comments`, fields);
  else t.mutate("PATCH", `repos/${repo}/issues/comments/${own}`, fields);
}
function outputs(values) {
  for (const [key, value] of Object.entries(values)) {
    assert(!/[\r\n]/.test(String(value)), "invalid output");
    const line = `${key}=${value}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
    else process.stdout.write(line);
  }
}
function save(path, state) {
  writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
}
function readSdk(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
function selected(dir, outcome) {
  try {
    return readAttempt(dir, process.cwd(), outcome);
  } catch {
    return null;
  }
}
async function main() {
  const env = process.env;
  const mode = process.argv[2];
  if (mode === "allocate") {
    outputs({ dir: newAttempt(env.RUNNER_TEMP || tmpdir(), process.cwd()) });
    return;
  }
  const pr = Number(env.PR),
    repo = env.REPO;
  assert(repo && Number.isSafeInteger(pr) && pr > 0, "missing repository/PR");
  if (mode !== "clear") assert(env.HAS_CLAUDE_AUTH === "true", "missing review auth");
  const t = recordStatuses(transport(repo, pr), env.GITHUB_OUTPUT);
  const context = env.REVIEW_CONTEXT ? JSON.parse(readFileSync(env.REVIEW_CONTEXT, "utf8")) : null;
  if (["clear", "decide", "publish"].includes(mode)) {
    assert(context, "missing trusted review context");
    // `publish` runs this guard as the first read of each of its attempts.
    if (mode !== "publish") guard(t, context);
    guardWrites(t, context);
  }
  if (mode === "clear") {
    // A run without model authentication decides nothing, so the approval
    // leaves the head it would have judged: its label, and its status turns red.
    clearApproval(t, context.identity, Number(env.GITHUB_RUN_ID));
    return;
  }
  if (mode === "decide") {
    const run = Number(env.GITHUB_RUN_ID);
    const { receipt, prior, root } = await decide(t, context, run, () => {
      const receipt = {
        version: 2,
        execution: "workflow_run",
        mode: "full",
        verdict: "PASS",
        selected: 1,
        outcome: "success",
        root: null,
        identity: capture(t, { id: Number(env.REPOSITORY_ID), name: repo }, pr),
        native: execution(t, run, Number(env.GITHUB_RUN_ATTEMPT), env.WORKFLOW_SHA),
      };
      parseReceipt(Buffer.from(JSON.stringify(receipt)));
      return receipt;
    });
    const directory = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "review-control-"));
    const statePath = join(directory, "state.json");
    save(statePath, { receipt, prior, root, directory });
    outputs({
      reuse: Boolean(root),
      state: statePath,
      receipt: join(directory, "receipt.json"),
      artifact: artifactName(receipt.native.run, receipt.native.attempt),
    });
    return;
  }
  assert(env.REVIEW_STATE, "missing control state");
  const state = JSON.parse(readFileSync(env.REVIEW_STATE, "utf8"));
  if (mode === "select") {
    const first = selected(env.FIRST_DIR, env.REVIEW_OUTCOME);
    const retry = first ? null : selected(env.RETRY_DIR, env.RETRY_OUTCOME);
    const result = first || retry;
    const executionFile = first ? env.FIRST_EXEC : env.RETRY_EXEC;
    if (!result) {
      console.error(
        `::error::No usable review verdict after the in-run retry; review outcome '${env.REVIEW_OUTCOME}', retry '${env.RETRY_OUTCOME}'; ${summarize(readSdk(env.RETRY_EXEC || env.FIRST_EXEC))}. Fail-closed: no approval. Inspect the SDK result before deciding whether to retry or re-split.`,
      );
      process.exitCode = 1;
      return;
    }
    state.receipt.verdict = result.verdict;
    state.receipt.selected = first ? 1 : 2;
    state.summary = result.summary;
    save(env.REVIEW_STATE, state);
    outputs({ execution_file: executionFile || "" });
    return;
  }
  if (mode === "prepare") {
    if (state.root) {
      state.receipt = { ...state.receipt, mode: "carry", selected: 0, root: state.root };
      state.summary =
        "✅ Claude review: no blockers — unchanged diff, verified native full-review PASS carried forward.";
    } else assert(typeof state.summary === "string", "no selected successful output");
    const receipt = parseReceipt(Buffer.from(JSON.stringify(state.receipt)));
    writeFileSync(join(state.directory, "receipt.json"), JSON.stringify(receipt), {
      flag: "wx",
      mode: 0o600,
    });
    writeFileSync(join(state.directory, "review-summary.md"), `${state.summary}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    save(env.REVIEW_STATE, state);
    return;
  }
  if (mode === "summary") {
    postSummary(t, repo, pr, readFileSync(join(state.directory, "review-summary.md"), "utf8"));
    return;
  }
  if (mode === "publish") {
    const receipt = parseReceipt(readFileSync(join(state.directory, "receipt.json")));
    const upload = {
      run: receipt.native.run,
      attempt: receipt.native.attempt,
      artifact: Number(env.ARTIFACT_ID),
      digest: env.ARTIFACT_DIGEST,
    };
    assert(
      Number.isSafeInteger(upload.artifact) &&
        upload.artifact > 0 &&
        /^[a-f0-9]{64}$/.test(upload.digest),
      "missing successful upload",
    );
    await publishGuarded(t, context, receipt, state.prior, upload);
    return;
  }
  throw new Error("usage: mw-review-reuse clear|decide|allocate|select|prepare|publish|summary");
}
// realpath both sides (the automerge-loop.mjs idiom): the bin shim's symlinked
// argv[1] and a direct path both run main(); an import by name does not.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    console.error(`review-reuse: ${error.message}`);
    process.exitCode = 1;
  });
}
