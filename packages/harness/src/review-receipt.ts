// Native evidence for the existing review publisher (ADR-0004, ADR-0040).
// Trusted execution and reviewed source have separate native identities.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { APPROVED_LABEL } from "./approval-convention.mjs";
import {
  GitHubReadError,
  githubRead,
  readTarget,
  responseFailure,
  STORAGE_TARGET,
  transient,
  unreadable,
  type ReadFailure,
  type ReadMemory,
} from "./github-read.ts";
import { PagedReadError, readPagedEnvelope } from "./paged-read.mjs";
import { route, routing, superseded, upstream, type Upstream } from "./review-trigger.ts";

export const ZIP_LIMIT = 1024 * 1024;
// A diff counts every removed line, so a change that drops generated files is
// far larger than what it asks a reader to judge: 294 old schema snapshots are
// 104 MiB. It has the bound that review-prepare.ts gives git's own output.
const DIFF_LIMIT = 256 * 1024 * 1024;
export const JSON_LIMIT = 64 * 1024;
export const UPLOAD_STEP = "Upload review receipt";
export const MODEL_STEPS = ["Review against .claude/REVIEW.md", "Retry review once"] as const;
export type Verdict = "PASS" | "CHANGES_REQUESTED";
type Repo = { id: number; name: string };
type Side = { repo: Repo; sha: string; ref: string };
// `diff` hashes the compare bytes as GitHub rendered them. GitHub abbreviates
// the same blob to seven or eight characters on the `index` lines from one read
// of the same head and base to the next, so the hash is kept as a record and
// never compared: the shas fix the compare's content, and the patch-id answers
// for it. The field stays because released readers still parse and compare it.
export type Identity = {
  repo: Repo;
  pr: number;
  head: Side;
  base: Side;
  mergeBase: string;
  diff: string;
  patch: string;
};
export function sameSubject(actual: Identity, expected: Identity, message: string) {
  const { diff: _actual, ...a } = actual;
  const { diff: _expected, ...e } = expected;
  assert.deepEqual(a, e, message);
}
export type Execution = {
  workflow: number;
  path: string;
  revision: string;
  control: string;
  run: number;
  attempt: number;
  upstream?: Upstream;
};
export type Root = { run: number; attempt: number; artifact: number; digest: string };
export type Receipt = {
  version: 2;
  execution: "workflow_run";
  mode: "full" | "carry";
  identity: Identity;
  native: Execution;
  verdict: Verdict;
  selected: 0 | 1 | 2;
  outcome: "success";
  root: Root | null;
};
export type Api = (path: string) => unknown;
export type Transport = {
  api: Api;
  diff: (identity: Pick<Identity, "base" | "head">) => Buffer;
  download: (id: number, digest: string) => Promise<Receipt>;
  mutate: (method: string, path: string, fields?: Record<string, string>) => void;
  // Hears each `claude-approved` status the run decides: the review
  // workflow's CLI hands it on as a step output (`recordStatus`), and the job
  // that holds the review approval App's token writes it (ADR-0004).
  recordStatus?: (sha: string, fields: Record<string, string>) => void;
};
type Row = Record<string, unknown>;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
function object(x: unknown): Row {
  assert(x && typeof x === "object" && !Array.isArray(x), "expected object");
  return x as Row;
}
function keys(x: unknown, names: string[]): Row {
  const row = object(x);
  assert.deepEqual(Object.keys(row).sort(), names.sort(), "unexpected fields");
  return row;
}
function integer(x: unknown): asserts x is number {
  assert(typeof x === "number" && Number.isSafeInteger(x) && x > 0, "expected positive integer");
}
function string(x: unknown): asserts x is string {
  assert(
    typeof x === "string" && x.length > 0 && !/[\r\n\0]/.test(x),
    "expected single-line string",
  );
}
function sha(x: unknown): asserts x is string {
  string(x);
  assert(SHA.test(x), "invalid commit");
}
function digest(x: unknown): asserts x is string {
  string(x);
  assert(DIGEST.test(x), "invalid digest");
}
function repo(x: unknown) {
  const r = keys(x, ["id", "name"]);
  integer(r.id);
  string(r.name);
  assert(/^[\w.-]+\/[\w.-]+$/.test(r.name));
}
function side(x: unknown) {
  const s = keys(x, ["repo", "sha", "ref"]);
  repo(s.repo);
  sha(s.sha);
  string(s.ref);
}
export function parseReceipt(bytes: Buffer): Receipt {
  assert(bytes.length <= JSON_LIMIT, "receipt too large");
  const r = keys(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), [
    "version",
    "execution",
    "mode",
    "identity",
    "native",
    "verdict",
    "selected",
    "outcome",
    "root",
  ]);
  assert(
    r.version === 2 && r.execution === "workflow_run" && r.outcome === "success",
    "unsupported protocol",
  );
  assert(r.verdict === "PASS" || r.verdict === "CHANGES_REQUESTED", "invalid verdict");
  const i = keys(r.identity, ["repo", "pr", "head", "base", "mergeBase", "diff", "patch"]);
  repo(i.repo);
  integer(i.pr);
  side(i.head);
  side(i.base);
  sha(i.mergeBase);
  digest(i.diff);
  sha(i.patch);
  const n = keys(r.native, [
    "workflow",
    "path",
    "revision",
    "control",
    "run",
    "attempt",
    "upstream",
  ]);
  const u = keys(n.upstream, ["run", "attempt"]);
  integer(u.run);
  integer(u.attempt);
  assert(n.revision === n.control, "trusted control revision differs");
  integer(n.workflow);
  string(n.path);
  sha(n.revision);
  sha(n.control);
  integer(n.run);
  integer(n.attempt);
  assert(n.path === ".github/workflows/claude-review.yml", "wrong workflow path");
  if (r.mode === "full") {
    assert(r.root === null && (r.selected === 1 || r.selected === 2), "invalid full receipt");
  } else {
    assert(r.mode === "carry" && r.selected === 0 && r.verdict === "PASS", "invalid carry receipt");
    const root = keys(r.root, ["run", "attempt", "artifact", "digest"]);
    integer(root.run);
    integer(root.attempt);
    integer(root.artifact);
    digest(root.digest);
  }
  return r as unknown as Receipt;
}
export function hash(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function artifactName(run: number, attempt: number) {
  return `review-receipt-${run}-${attempt}`;
}
export function stripMarkers(body: string) {
  return body.replace(/<!--\s*mw-review-state\b[\s\S]*?(?:-->|$)/g, "").trimEnd();
}
export function newAttempt(parent: string, workspace: string) {
  const outside = realpathSync(parent);
  assert(
    outside !== realpathSync(workspace) && !outside.startsWith(`${realpathSync(workspace)}${sep}`),
    "attempt parent inside checkout",
  );
  const dir = mkdtempSync(join(outside, "review-attempt-"));
  assert(
    dir !== realpathSync(workspace) && !dir.startsWith(`${realpathSync(workspace)}${sep}`),
    "attempt inside checkout",
  );
  return dir;
}
export function readAttempt(dir: string, workspace: string, outcome: string) {
  assert(outcome === "success", "model step did not succeed");
  assert(
    lstatSync(dir).isDirectory() && !lstatSync(dir).isSymbolicLink(),
    "invalid attempt directory",
  );
  assert(
    realpathSync(dir) === resolve(dir) &&
      realpathSync(dir) !== realpathSync(workspace) &&
      !realpathSync(dir).startsWith(`${realpathSync(workspace)}${sep}`),
    "attempt path escape",
  );
  const read = (name: string, limit: number) => {
    const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const s = fstatSync(fd);
      assert(s.isFile() && s.nlink === 1 && s.size <= limit, "invalid output file");
      const b = readFileSync(fd);
      assert(b.length <= limit);
      return new TextDecoder("utf-8", { fatal: true }).decode(b);
    } finally {
      closeSync(fd);
    }
  };
  const line = read("verdict.txt", 32);
  assert(/^(PASS|CHANGES_REQUESTED)\n?$/.test(line), "unusable verdict");
  return {
    verdict: line.replace(/\n$/, "") as Verdict,
    summary: stripMarkers(read("review-summary.md", JSON_LIMIT)),
  };
}
function nativeRepo(x: unknown): Repo {
  const r = object(x);
  integer(r.id);
  string(r.full_name);
  return { id: r.id, name: r.full_name };
}
function nativeSide(x: unknown): Side {
  const s = object(x);
  sha(s.sha);
  string(s.ref);
  return { repo: nativeRepo(s.repo), sha: s.sha, ref: s.ref };
}
// A PR that is no longer open is out of the admission's reach, not a refusal
// of its evidence: the reader names the fact and leaves the terminal state to
// the next native snapshot (merged or closed without merge). That holds for a
// PR that stops being open partway through an admission too.
export class PullRequestClosed extends Error {
  constructor(pr: number, merged: boolean) {
    super(`PR #${pr} is ${merged ? "merged" : "closed"}; review admission does not apply`);
  }
}
// A job that ended in success lists at least one step, and every step it lists
// has ended. For a while after the job ends GitHub can answer its step listing
// short of that — no steps, or steps still pending with no conclusion. Such an
// answer says nothing yet about the upload and model steps the evidence is
// judged by, so it is neither read as their failure nor read past: the reader
// names the fact and the next read judges the settled listing in full.
export class StepsNotYetReadable extends Error {
  constructor(run: number, attempt: number) {
    super(`native review steps not yet readable (run ${run}, attempt ${attempt})`);
  }
}
function unsettled(job: Row) {
  if (job.status !== "completed" || job.conclusion !== "success") return false;
  if (!Array.isArray(job.steps) || job.steps.length === 0) return true;
  return job.steps.some((s: unknown) => {
    const step = object(s);
    return step.status !== "completed" || step.conclusion == null;
  });
}
function binding(x: unknown, expected: Repo, pr: number) {
  const p = object(x);
  assert(p.number === pr, "PR not eligible");
  if (p.state !== "open") throw new PullRequestClosed(pr, p.merged === true);
  assert(p.draft === false, "PR not eligible");
  const value = { repo: expected, pr, head: nativeSide(p.head), base: nativeSide(p.base) };
  assert.deepEqual(value.base.repo, expected);
  assert.deepEqual(value.head.repo, expected);
  return value;
}
// The diff shows no content of a binary file, so `git patch-id` hashes the two
// blob ids of its `index` line, and GitHub abbreviates those to a length that
// changes between reads. This writes them in one form first: the old id as its
// first seven characters, the new id in full from the compare's file list, and
// a deleted file's new id as seven zeros. That list ends at 300 files. A new id
// that begins no listed id, or two different ones, becomes the head commit, so
// the patch is stable on that head and differs on every other. For a text file
// `git patch-id` reads the content and never the ids.
function subjectPatch(bytes: Buffer, compared: Row, head: string) {
  const listed = (Array.isArray(compared.files) ? compared.files : []).map((x) => object(x).sha);
  const full = (id: string) => {
    const named = new Set(listed.filter((x) => typeof x === "string" && x.startsWith(id)));
    return named.size === 1 ? [...named][0] : head;
  };
  // A line of a file's content starts with a space, `+`, `-` or `\`, so these
  // lines are always headers. Git writes the deletion right above the ids; the
  // zeros alone do not tell it from an id that begins with zeros.
  const text = bytes
    .toString("latin1")
    .replace(
      /(^|\n)(deleted file mode \d+\n)?index ([a-f0-9]+)\.\.([a-f0-9]+)/g,
      (_line, start, deleted = "", before, after) =>
        `${start}${deleted}index ${before.slice(0, 7)}..${deleted ? "0000000" : full(after)}`,
    );
  const patch = execFileSync("git", ["patch-id", "--stable"], {
    input: Buffer.from(text, "latin1"),
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: ZIP_LIMIT,
  })
    .trim()
    .split(/\s+/)[0];
  sha(patch);
  return patch;
}
export function capture(t: Transport, expected: Repo, pr: number): Identity {
  assert.deepEqual(nativeRepo(t.api(`repos/${expected.name}`)), expected, "repository changed");
  const path = `repos/${expected.name}/pulls/${pr}`;
  const before = binding(t.api(path), expected, pr);
  const bytes = t.diff(before);
  const compared = object(
    t.api(`repos/${expected.name}/compare/${before.base.sha}...${before.head.sha}`),
  );
  const mergeBase = object(compared.merge_base_commit).sha;
  sha(mergeBase);
  assert.deepEqual(binding(t.api(path), expected, pr), before, "PR changed during diff read");
  const patch = subjectPatch(bytes, compared, before.head.sha);
  return { ...before, mergeBase, diff: hash(bytes), patch };
}
function rows(api: Api, path: string, key: string): Row[] {
  const seen = new Set<number>();
  return readPagedEnvelope(api, `${path}${path.includes("?") ? "&" : "?"}`, key).map(
    (x: unknown) => {
      const r = object(x);
      integer(r.id);
      assert(!seen.has(r.id), "duplicate native row");
      seen.add(r.id);
      return r;
    },
  );
}
function time(x: unknown) {
  string(x);
  const t = Date.parse(x);
  assert(Number.isFinite(t), "invalid native timestamp");
  return t;
}
function checkRun(run: Row, current: Receipt, id: number, attempt: number) {
  assert(run.id === id && run.run_attempt === attempt, "wrong native attempt");
  assert(
    run.workflow_id === current.native.workflow &&
      run.path === current.native.path &&
      run.event === current.execution,
    "wrong native workflow",
  );
  assert.deepEqual(nativeRepo(run.repository), current.identity.repo, "wrong native repository");
  assert.deepEqual(
    nativeRepo(run.head_repository),
    current.identity.head.repo,
    "wrong head repository",
  );
}
function association(run: Row, current: Receipt) {
  return routing(run.display_title).pr === current.identity.pr;
}
export function latestPrior(t: Transport, current: Receipt): Row | null {
  return latestRun(t, current, true);
}
// Search the PR's entire native lifetime: an old run may be rerun today.
// GitHub caps filtered searches at 1,000; split only oversized time windows.
// A bounded read failure blocks this PR, never silently discards older attempts.
export function trustedHistory(api: Api, current: Receipt): Row[] {
  const { identity: i, native: n } = current;
  const pr = object(api(`repos/${i.repo.name}/pulls/${i.pr}`));
  assert(pr.number === i.pr, "wrong history PR");
  const start = Math.floor(time(pr.created_at) / 1000);
  const end = Math.ceil(Date.now() / 1000);
  assert(start <= end, "future PR creation");
  let requests = 0;
  const bounded: Api = (path) => {
    assert(++requests <= 40, "review history request budget exceeded");
    return api(path);
  };
  const date = (seconds: number) => new Date(seconds * 1000).toISOString();
  const collect = (lo: number, hi: number): Row[] => {
    const base = `repos/${i.repo.name}/actions/workflows/${n.workflow}/runs?event=workflow_run&created=${encodeURIComponent(`${date(lo)}..${date(hi)}`)}&`;
    try {
      return readPagedEnvelope(bounded, base, "workflow_runs", 1000).map(object);
    } catch (error) {
      if (
        !(
          error instanceof PagedReadError &&
          error.reason === "partial" &&
          (error.totalCount ?? 0) > 1000
        )
      )
        throw error;
      assert(lo < hi, "review history exceeds one-second search capacity");
      const middle = Math.floor((lo + hi) / 2);
      return [...collect(lo, middle), ...collect(middle + 1, hi)];
    }
  };
  // Asked in two windows: up to the last full hour, and from it to the present
  // second. The first keeps one spelling for an hour, so a conditional reader
  // can be told it is unchanged (docs/decisions/0087), and it closed in the
  // past, so no run created during the walk can shift its pages; the second
  // ends where the one window always did. Together they are that one window.
  const hour = Math.floor(end / 3600) * 3600;
  const result =
    hour > start ? [...collect(start, hour - 1), ...collect(hour, end)] : collect(start, end);
  const seen = new Set<number>();
  for (const run of result) {
    integer(run.id);
    assert(!seen.has(run.id), "duplicate native history row");
    seen.add(run.id);
  }
  return result;
}
function routed(title: unknown) {
  try {
    routing(title);
    return true;
  } catch {
    return false;
  }
}
// A first attempt that failed before any job started ran no step, so it holds
// no verdict, receipt, label or comment, and its name is the workflow's own
// rather than a routed one. Setting it aside reads the history as if its DCO
// completion had never arrived. Every other unrouted run is refused by the
// caller, and so is any read here that cannot be completed.
function failedAtStartup(api: Api, current: Receipt, listed: Row) {
  const name = current.identity.repo.name;
  const run = object(api(`repos/${name}/actions/runs/${listed.id}`));
  integer(run.run_attempt);
  checkRun(run, current, listed.id as number, run.run_attempt);
  return (
    run.run_attempt === 1 &&
    run.status === "completed" &&
    run.conclusion === "failure" &&
    !routed(run.display_title) &&
    rows(api, `repos/${name}/actions/runs/${listed.id}/attempts/1/jobs`, "jobs").length === 0 &&
    rows(api, `repos/${name}/actions/runs/${listed.id}/artifacts`, "artifacts").length === 0
  );
}
// A first attempt whose upload step did not run uploaded no receipt, and the
// verdict is published only after the upload. The run's jobs say so by
// themselves, and the run must also hold no artifact: a listing can lose an
// artifact (a deletion by hand), and the step record cannot be changed. A
// listing of steps that has not settled proves nothing, so such a run stays.
function uploadedNothing(api: Api, name: string, id: number) {
  return (
    rows(api, `repos/${name}/actions/runs/${id}/artifacts`, "artifacts").length === 0 &&
    rows(api, `repos/${name}/actions/runs/${id}/attempts/1/jobs`, "jobs").every(
      (job) =>
        job.status === "completed" &&
        !unsettled(job) &&
        Array.isArray(job.steps) &&
        job.steps.every((s: unknown) => {
          const step = object(s);
          return (
            step.status === "completed" &&
            step.conclusion != null &&
            (step.name !== UPLOAD_STEP || step.conclusion === "skipped")
          );
        }),
    )
  );
}
function latestRun(t: Transport, current: Receipt, prior: boolean): Row | null {
  const { identity: i, native: n } = current;
  const candidates: Row[] = [];
  const history = trustedHistory(t.api, current);
  let routingReads = 0;
  let startupFailures = 0;
  let setAside = 0;
  for (const listed of history) {
    integer(listed.run_attempt);
    checkRun(listed, current, listed.id as number, listed.run_attempt);
    if (listed.run_attempt === 1 && !routed(listed.display_title)) {
      assert(++startupFailures <= 20, "startup-failed review run budget exceeded");
      if (failedAtStartup(t.api, current, listed)) continue;
    }
    const hint = routing(listed.display_title);
    if (hint.pr !== i.pr) {
      if (hint.pr > 0 && hint.head === i.head.sha) {
        assert(++routingReads <= 20, "review routing validation budget exceeded");
        const source = upstream(t.api, i.repo, route(listed.display_title), false);
        assert(
          source.pr === hint.pr && source.run.head_sha === hint.head,
          "review routing association moved",
        );
      }
      if (hint.pr === 0) {
        assert(++routingReads <= 20, "unassociated review routing budget exceeded");
        const source = upstream(t.api, i.repo, route(listed.display_title), false, false).run;
        assert(source.head_sha === hint.head, "wrong unassociated review head");
        if (object(source.head_repository).id === i.repo.id) {
          // Only a complete unique bare-array result proves an unrelated PR.
          const linked = t.api(
            `repos/${i.repo.name}/commits/${hint.head}/pulls?per_page=100&page=1`,
          );
          assert(Array.isArray(linked) && linked.length === 1, "unresolved review association");
          assert(
            linked.every((value) => {
              const pr = object(value);
              integer(pr.number);
              return pr.number !== i.pr;
            }),
            "ambiguous target PR review routing",
          );
        }
      }
      continue;
    }
    if (prior && listed.id === n.run && n.attempt === 1) continue;
    assert(candidates.length < 100, "target review history budget exceeded");
    const latest = object(t.api(`repos/${i.repo.name}/actions/runs/${listed.id}`));
    integer(latest.run_attempt);
    checkRun(latest, current, listed.id as number, latest.run_attempt);
    let run = latest;
    if (prior && latest.id === n.run) {
      assert(latest.run_attempt === n.attempt, "current run was rerun");
      run = object(t.api(`repos/${i.repo.name}/actions/runs/${n.run}/attempts/${n.attempt - 1}`));
      checkRun(run, current, n.run, n.attempt - 1);
    }
    assert(association(run, current), "review routing moved");
    // An earlier review run that was never started again, ended without
    // success and uploaded nothing, and whose DCO attempt has been started
    // again since, is set aside like a startup failure: the receipt is
    // uploaded before the verdict is published, so its one attempt published
    // none, and the review of the newer DCO attempt answers for the same head
    // (ADR-0004). A run whose upload step ran, or that holds an artifact, may
    // have published a verdict (a later job failed, or the run was cancelled
    // after the publication), so it stays. So does a run that was started again: an earlier attempt of
    // it may have published, and GitHub does not keep that attempt's artifact
    // listed (seen on runs 51544114025 and 50779782422). A run still going, and a run that ended in success with any
    // verdict, are never set aside. Only the search for an earlier review does
    // this; an admission reads the newest review run as it is.
    if (
      prior &&
      latest.run_attempt === 1 &&
      run.status === "completed" &&
      run.conclusion !== "success" &&
      uploadedNothing(t.api, i.repo.name, run.id as number) &&
      superseded(t.api, i.repo, route(run.display_title))
    ) {
      assert(++setAside <= 20, "superseded review run budget exceeded");
      continue;
    }
    candidates.push(run);
  }
  if (candidates.length === 0) return null;
  // Start times have one-second resolution and only the newest second decides.
  // A non-success attempt there is taken as the later one, so a tied PASS never
  // carries or admits; the highest id only makes that choice repeatable.
  const top = Math.max(...candidates.map((run) => time(run.run_started_at)));
  const newest = candidates.filter((run) => time(run.run_started_at) === top);
  if (newest.length === 1) return newest[0] ?? null;
  const unsettled = newest.filter(
    (run) => run.status !== "completed" || run.conclusion !== "success",
  );
  assert(unsettled.length > 0, "ambiguous attempt order");
  return unsettled.reduce((a, b) => ((b.id as number) > (a.id as number) ? b : a));
}
function sameHistory(a: Row | null, b: Row | null) {
  assert.deepEqual(
    a && [a.id, a.run_attempt, a.status, a.conclusion, a.head_sha],
    b && [b.id, b.run_attempt, b.status, b.conclusion, b.head_sha],
    "review history changed",
  );
}
// `newest` says how the DCO attempt that the run names is judged (`upstream`,
// review-trigger.ts): as the newest attempt of its DCO run for the review that
// an admission reads, and by its own record for an earlier review, whose
// verdict stands when the DCO run was started again.
async function evidence(
  t: Transport,
  current: Receipt,
  run: Row,
  newest: boolean,
  expected?: Root,
): Promise<{ receipt: Receipt; root: Root } | null> {
  const { identity: i } = current;
  const id = run.id;
  const attempt = run.run_attempt;
  integer(id);
  integer(attempt);
  checkRun(run, current, id, attempt);
  assert(association(run, current), "wrong PR association");
  if (run.status !== "completed" || run.conclusion !== "success") return null;
  const latest = object(t.api(`repos/${i.repo.name}/actions/runs/${id}`));
  integer(latest.run_attempt);
  checkRun(latest, current, id, latest.run_attempt);
  if (latest.run_attempt !== attempt) return null;
  const exact = object(t.api(`repos/${i.repo.name}/actions/runs/${id}/attempts/${attempt}`));
  assert.deepEqual(
    [exact.status, exact.conclusion, exact.head_sha],
    [run.status, run.conclusion, run.head_sha],
    "attempt changed",
  );
  checkRun(exact, current, id, attempt);
  const artifacts = rows(
    t.api,
    `repos/${i.repo.name}/actions/runs/${id}/artifacts`,
    "artifacts",
  ).filter((a) => a.name === artifactName(id, attempt));
  assert(artifacts.length <= 1, "duplicate receipt artifacts");
  const artifact = artifacts[0];
  if (!artifact || artifact.expired === true) return null;
  const a = object(t.api(`repos/${i.repo.name}/actions/artifacts/${artifact.id}`));
  assert.deepEqual(a, artifact, "artifact metadata changed");
  assert(
    a.expired === false &&
      typeof a.size_in_bytes === "number" &&
      a.size_in_bytes > 0 &&
      a.size_in_bytes <= ZIP_LIMIT,
    "invalid artifact size",
  );
  string(a.digest);
  assert(/^sha256:[a-f0-9]{64}$/.test(a.digest), "missing native digest");
  const root: Root = { run: id, attempt, artifact: a.id as number, digest: a.digest.slice(7) };
  if (expected) assert.deepEqual(root, expected, "root identity changed");
  const ar = object(a.workflow_run);
  assert(
    ar.id === id &&
      ar.repository_id === i.repo.id &&
      ar.head_repository_id === i.head.repo.id &&
      ar.head_sha === run.head_sha &&
      ar.head_branch === run.head_branch,
    "wrong artifact binding",
  );
  const jobs = rows(
    t.api,
    `repos/${i.repo.name}/actions/runs/${id}/attempts/${attempt}/jobs`,
    "jobs",
  );
  if (jobs.some(unsettled)) throw new StepsNotYetReadable(id, attempt);
  const publishers = jobs.filter(
    (j) => Array.isArray(j.steps) && j.steps.some((s: unknown) => object(s).name === UPLOAD_STEP),
  );
  assert(publishers.length === 1, "missing/duplicate upload job");
  const job = publishers[0];
  assert(job);
  assert(
    job.run_id === id &&
      job.run_attempt === attempt &&
      job.head_sha === run.head_sha &&
      job.status === "completed" &&
      job.conclusion === "success",
    "unsuccessful upload job",
  );
  const steps = (job.steps as unknown[]).map(object);
  const uploads = steps.filter((s) => s.name === UPLOAD_STEP);
  const upload = uploads[0];
  assert(upload);
  assert(
    uploads.length === 1 && upload.conclusion === "success" && upload.status === "completed",
    "upload failed",
  );
  const created = time(a.created_at);
  assert(
    created >= time(run.run_started_at) &&
      created >= time(job.started_at) &&
      created <= time(job.completed_at) &&
      created >= time(upload.started_at) &&
      created <= time(upload.completed_at),
    "artifact outside upload interval",
  );
  const receipt = await t.download(root.artifact, root.digest);
  assert.deepEqual(receipt.identity.repo, i.repo);
  assert(receipt.identity.pr === i.pr);
  assert.deepEqual(receipt.identity.head.repo, i.head.repo);
  assert.deepEqual(receipt.identity.base.repo, i.base.repo);
  // Refs move legitimately over a PR's life (a base retarget, a head branch
  // rename); the trust anchors are repo, PR number, shas and patch-id.
  // A receipt taken under other refs is stale, not contradictory: it cannot be
  // carried, and the compare below would read shas that the retarget may have
  // made unreachable. Full review instead.
  if (receipt.identity.head.ref !== i.head.ref || receipt.identity.base.ref !== i.base.ref)
    return null;
  assert(
    receipt.native.run === id &&
      receipt.native.attempt === attempt &&
      receipt.native.workflow === current.native.workflow &&
      receipt.native.path === current.native.path,
    "receipt native mismatch",
  );
  assert(receipt.execution === current.execution, "wrong receipt execution mode");
  assert(
    receipt.version === 2 &&
      receipt.native.revision === run.head_sha &&
      receipt.native.control === run.head_sha,
    "untrusted execution revision",
  );
  const ref = route(run.display_title);
  assert.deepEqual(receipt.native.upstream, ref, "upstream receipt mismatch");
  const source = upstream(t.api, i.repo, ref, newest || "earlier", true, i.pr);
  assert(
    source.pr === i.pr &&
      routing(run.display_title).head === source.run.head_sha &&
      source.run.head_sha === receipt.identity.head.sha,
    "wrong upstream subject",
  );
  const compared = object(
    t.api(
      `repos/${i.repo.name}/compare/${receipt.identity.base.sha}...${receipt.identity.head.sha}`,
    ),
  );
  assert(
    object(compared.merge_base_commit).sha === receipt.identity.mergeBase,
    "receipt merge base mismatch",
  );
  const originalDiff = t.diff(receipt.identity);
  const originalPatch = subjectPatch(originalDiff, compared, receipt.identity.head.sha);
  if (originalPatch !== receipt.identity.patch) {
    // An earlier release hashed a binary file's abbreviated ids. Its receipt
    // cannot be compared, so it is stale, not contradictory. A line of a file's
    // content never starts with `Binary files `.
    assert(/(^|\n)Binary files /.test(originalDiff.toString("latin1")), "receipt patch mismatch");
    return null;
  }
  if (receipt.mode === "full") {
    const model = steps.filter((s) => s.name === MODEL_STEPS[receipt.selected - 1]);
    assert(
      model.length === 1 && model[0]?.status === "completed" && model[0]?.conclusion === "success",
      "model step failed",
    );
  }
  return { receipt, root };
}
export async function carry(t: Transport, current: Receipt, prior: Row | null) {
  if (!prior) return null;
  const priorEvidence = await evidence(t, current, prior, false);
  return fullRoot(t, current, priorEvidence);
}
async function fullRoot(
  t: Transport,
  current: Receipt,
  priorEvidence: Awaited<ReturnType<typeof evidence>>,
) {
  if (priorEvidence?.receipt.verdict !== "PASS") return null;
  let full = priorEvidence;
  if (priorEvidence.receipt.mode === "carry") {
    const root = priorEvidence.receipt.root;
    assert(root);
    const latest = object(t.api(`repos/${current.identity.repo.name}/actions/runs/${root.run}`));
    if (
      latest.run_attempt !== root.attempt ||
      latest.status !== "completed" ||
      latest.conclusion !== "success"
    )
      return null;
    const found = await evidence(t, current, latest, false, root);
    if (!found) return null;
    assert(found.receipt.mode === "full" && found.receipt.verdict === "PASS", "invalid full root");
    full = found;
  }
  if (
    priorEvidence.receipt.identity.patch !== current.identity.patch ||
    full.receipt.identity.patch !== current.identity.patch
  )
    return null;
  return full.root;
}

// `pending` is a review run still running, or one that ended in success with
// its receipt in place while GitHub's listing of the job's steps has not
// settled: both are read again, and neither admits. `closed` is the reader's
// own PR no longer open (merged or closed without merge): consumers skip it as
// non-admitted, the watcher prints it once and raises no event. A 404 is
// `blocked`, the workflow lookup's included: a repository whose review
// workflow the token cannot read is not admitted, and so is a head whose
// review workflow has no run in the protocol history (`native review run
// missing`), whatever event ran the workflow on it.
export type Admission = {
  state: "admitted" | "pending" | "blocked" | "closed";
  reason: string;
  failure?: ReadFailure;
};
// The same answer with what it is about, for a caller that words its own line
// from it instead of reading the reason: the review run that was judged, and
// that run's verdict once its receipt was read. `verdict` is `null` when the
// run left no receipt to read, and absent when the answer came before that
// question (a run still going, a run of another head, a read that failed).
export type ReviewRun = { id: number; attempt: number; conclusion: string | null };
export type ReviewAnswer = Admission & { run?: ReviewRun; verdict?: Verdict | null };
const REVIEW_PATH = ".github/workflows/claude-review.yml";

// An admission about to refuse evidence asks once more whether its PR is still
// open: a merge between the last PR read and the evidence reads empties the
// associations the evidence is judged by. The answer moves a refusal to
// `closed` and nowhere else; an open PR, another PR's row or a read that fails
// keeps the refusal.
function closedSince(t: Transport, repoName: string, pr: number): string | null {
  try {
    const p = object(t.api(`repos/${repoName}/pulls/${pr}`));
    if (p.number !== pr || p.state !== "closed") return null;
    return new PullRequestClosed(pr, p.merged === true).message;
  } catch {
    return null;
  }
}

// Read-only consumers resolve the workflow themselves, never from an artifact.
// Repeated observations close detected movement, not the remote mutation window.
export async function admitReview(
  repoName: string,
  pr: number,
  expectedHead: string,
  t: Transport = transport(repoName, pr),
): Promise<Admission> {
  const { state, reason, failure } = await reviewAnswer(repoName, pr, expectedHead, t);
  return failure === undefined ? { state, reason } : { state, reason, failure };
}
export async function reviewAnswer(
  repoName: string,
  pr: number,
  expectedHead: string,
  t: Transport = transport(repoName, pr),
): Promise<ReviewAnswer> {
  let attempt = "";
  let about: Pick<ReviewAnswer, "run" | "verdict"> = {};
  try {
    sha(expectedHead);
    integer(pr);
    const expected = nativeRepo(t.api(`repos/${repoName}`));
    assert(expected.name === repoName, "wrong repository");
    const identity = capture(t, expected, pr);
    assert(identity.head.sha === expectedHead, "PR head changed");
    const workflow = object(t.api(`repos/${repoName}/actions/workflows/claude-review.yml`));
    integer(workflow.id);
    assert(workflow.path === REVIEW_PATH && workflow.state === "active", "wrong review workflow");
    const current: Receipt = {
      version: 2,
      execution: "workflow_run",
      mode: "full",
      identity,
      native: {
        workflow: workflow.id,
        path: REVIEW_PATH,
        revision: expectedHead,
        control: expectedHead,
        run: 1,
        attempt: 1,
      },
      verdict: "PASS",
      selected: 1,
      outcome: "success",
      root: null,
    };
    const run = latestRun(t, current, false);
    assert(run, "native review run missing");
    attempt = `run ${run.id}, attempt ${run.run_attempt}: `;
    about = {
      run: {
        id: run.id as number,
        attempt: run.run_attempt as number,
        conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
      },
    };
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(String(run.status)))
      return {
        state: "pending",
        reason: `native review pending (run ${run.id}, attempt ${run.run_attempt})`,
        ...about,
      };
    assert(
      upstream(t.api, identity.repo, route(run.display_title), true, true, pr).run.head_sha ===
        expectedHead,
      "latest review belongs to another head",
    );
    const found = await evidence(t, current, run, true);
    about = { ...about, verdict: found ? found.receipt.verdict : null };
    assert(found, "latest review has no successful receipt");
    assert(found.receipt.verdict === "PASS", "native review verdict is not PASS");
    sameSubject(
      found.receipt.identity,
      identity,
      "review receipt does not match current PR/base/diff",
    );
    const root = await fullRoot(t, current, found);
    assert(root, "review full PASS root invalid");
    sameSubject(capture(t, expected, pr), identity, "PR/base/diff changed during admission");
    sameHistory(run, latestRun(t, current, false));
    assert.deepEqual(
      await fullRoot(t, current, found),
      root,
      "review root changed during admission",
    );
    const artifact = object(t.api(`repos/${repoName}/actions/artifacts/${root.artifact}`));
    assert(
      artifact.expired === false && artifact.digest === `sha256:${root.digest}`,
      "review root artifact changed",
    );
    sameHistory(run, latestRun(t, current, false));
    return {
      state: "admitted",
      reason: `native PASS (run ${run.id}, attempt ${run.run_attempt})`,
      ...about,
    };
  } catch (error) {
    if (error instanceof PullRequestClosed) return { state: "closed", reason: error.message };
    if (error instanceof StepsNotYetReadable)
      return { state: "pending", reason: error.message, ...about };
    const failure = error instanceof PagedReadError ? error.cause : error;
    if (failure instanceof GitHubReadError)
      return { state: "blocked", reason: failure.message, failure: failure.failure };
    const closed = closedSince(t, repoName, pr);
    if (closed !== null) return { state: "closed", reason: closed };
    const reason =
      error instanceof Error ? error.message.split("\n")[0] : "native review unreadable";
    return {
      state: "blocked",
      reason: `${attempt}${reason ?? "native review unreadable"}`,
      ...about,
    };
  }
}

// The approval as a commit status on the head the run judged: a required
// check can name a status, and a status belongs to one head, so a push leaves
// the next head with none (ADR-0004, ADR-0007). The run is the review's own.
// This job only decides it and hands it to the transport's recorder: the job
// that holds the review approval App's token is its one writer, because the
// ruleset counts the status only when the App wrote it last (ADR-0004).
export type Judged = Pick<Identity, "repo" | "head">;
export function approvalStatus(
  t: Transport,
  i: Judged,
  run: number,
  state: "success" | "failure",
  description: string,
) {
  integer(run);
  sha(i.head.sha);
  const fields = {
    state,
    context: APPROVED_LABEL,
    description,
    target_url: `https://github.com/${i.repo.name}/actions/runs/${run}`,
  };
  t.recordStatus?.(i.head.sha, fields);
}
export function clearApproval(t: Transport, i: Judged & Pick<Identity, "pr">, run: number) {
  const path = `repos/${i.repo.name}/issues/${i.pr}/labels`;
  const labels = () => {
    const rows = object(t.api(`repos/${i.repo.name}/pulls/${i.pr}`)).labels;
    assert(Array.isArray(rows), "labels unreadable");
    return rows.map((x) => {
      const name = object(x).name;
      string(name);
      return name;
    });
  };
  if (labels().includes(APPROVED_LABEL)) t.mutate("DELETE", `${path}/${APPROVED_LABEL}`);
  assert(!labels().includes(APPROVED_LABEL), "approval not removed");
  approvalStatus(t, i, run, "failure", `No Claude review PASS on this head (run ${run})`);
}
export async function publish(t: Transport, receipt: Receipt, prior: Row | null, upload: Root) {
  assert(
    upload.run === receipt.native.run && upload.attempt === receipt.native.attempt,
    "wrong current upload",
  );
  const path = `repos/${receipt.identity.repo.name}`;
  const a = object(t.api(`${path}/actions/artifacts/${upload.artifact}`));
  assert(
    a.name === artifactName(upload.run, upload.attempt) &&
      a.expired === false &&
      a.digest === `sha256:${upload.digest}`,
    "current upload failed",
  );
  const binding = object(a.workflow_run);
  assert(
    binding.id === receipt.native.run &&
      binding.repository_id === receipt.identity.repo.id &&
      binding.head_repository_id === receipt.identity.head.repo.id &&
      binding.head_sha === receipt.native.control,
    "wrong current artifact binding",
  );
  assert.deepEqual(
    await t.download(upload.artifact, upload.digest),
    receipt,
    "uploaded receipt differs",
  );
  sameSubject(
    capture(t, receipt.identity.repo, receipt.identity.pr),
    receipt.identity,
    "PR/diff changed before publication",
  );
  const now = object(t.api(`${path}/actions/runs/${receipt.native.run}`));
  checkRun(now, receipt, receipt.native.run, receipt.native.attempt);
  assert(binding.head_branch === now.head_branch, "current artifact branch mismatch");
  assert(
    now.status === "in_progress" && now.head_sha === receipt.native.control,
    "current run no longer active",
  );
  assert.deepEqual(route(now.display_title), receipt.native.upstream);
  const source = upstream(t.api, receipt.identity.repo, route(now.display_title));
  assert(
    source.pr === receipt.identity.pr &&
      routing(now.display_title).pr === source.pr &&
      routing(now.display_title).head === source.run.head_sha &&
      source.run.head_sha === receipt.identity.head.sha,
    "upstream changed before publication",
  );
  const currentPrior = latestPrior(t, receipt);
  sameHistory(prior, currentPrior);
  if (receipt.mode === "carry")
    assert.deepEqual(await carry(t, receipt, currentPrior), receipt.root, "carry root changed");
  if (receipt.verdict === "PASS") {
    // The label first: a failed label write then hands on no green status, and
    // the ruleset never counts the label alone (ADR-0004).
    t.mutate("POST", `${path}/issues/${receipt.identity.pr}/labels`);
    approvalStatus(
      t,
      receipt.identity,
      receipt.native.run,
      "success",
      `Claude review PASS (run ${receipt.native.run})`,
    );
  } else clearApproval(t, receipt.identity, receipt.native.run);
}
// A verdict the model already produced is published again from its first read
// when GitHub was transiently unavailable (`transient`, github-read.ts) — the
// reader itself reads once. Safe to restart: `publish` re-verifies everything by
// reading and ends in writes that repeat safely: the same label written and
// the same status decided again, or a removal that reads the label first and
// the same failure status decided again. `before` is the caller's own reads ahead
// of the publisher (the CLI's guard) and belongs to each attempt, so a restart
// begins there. Three attempts; a Retry-After longer
// than the scheduled wait is honoured up to RETRY_AFTER_LIMIT_MS, past which
// the failure stands. Anything not transient (a mismatch, a 4xx, quota) fails
// on its first attempt.
const PUBLISH_WAITS_MS = [10_000, 30_000];
const RETRY_AFTER_LIMIT_MS = 60_000;
export async function publishWithRetry(
  t: Transport,
  receipt: Receipt,
  prior: Row | null,
  upload: Root,
  {
    wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    report = (line: string) => console.error(line),
    now = Date.now,
    before = () => {},
  } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      before();
      return await publish(t, receipt, prior, upload);
    } catch (error) {
      const read = error instanceof PagedReadError ? error.cause : error;
      const scheduled = PUBLISH_WAITS_MS[attempt - 1];
      if (!(read instanceof GitHubReadError) || !transient(read.failure) || scheduled === undefined)
        throw error;
      const delay = Math.max(scheduled, (read.failure.retryAfter ?? 0) - now());
      if (delay > RETRY_AFTER_LIMIT_MS) throw error;
      report(
        `review-reuse: publish attempt ${attempt} of ${PUBLISH_WAITS_MS.length + 1} failed: ${read.message}; reading again in ${Math.ceil(delay / 1000)}s`,
      );
      await wait(delay);
    }
  }
}
export function readArchive(bytes: Buffer, expectedDigest: string): Receipt {
  assert(
    bytes.length <= ZIP_LIMIT && hash(bytes) === expectedDigest,
    "archive size/digest mismatch",
  );
  const parent = mkdtempSync(join(tmpdir(), "review-archive-"));
  try {
    const archive = join(parent, "receipt.zip");
    writeFileSync(archive, bytes, { flag: "wx", mode: 0o600 });
    const unzip = (args: string[], maxBuffer: number) => {
      const r = spawnSync("unzip", args, {
        env: { ...process.env, LC_ALL: "C" },
        timeout: 10000,
        maxBuffer,
        // A child may ignore or stall on SIGTERM, and spawnSync waits for it to exit.
        killSignal: "SIGKILL",
      });
      assert(!r.error && r.status === 0 && r.stderr.length === 0, "invalid/unsupported ZIP");
      return r.stdout;
    };
    assert(
      unzip(["-Z", "-1", archive], JSON_LIMIT).toString() === "receipt.json\n",
      "unexpected ZIP entries",
    );
    const listing = unzip(["-Z", "-l", archive], JSON_LIMIT).toString();
    assert(
      /^-[rwx-]{9}\s+\S+\s+unx\s+\d+\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+receipt\.json$/m.test(listing),
      "unsupported ZIP file metadata",
    );
    return parseReceipt(unzip(["-p", archive, "receipt.json"], JSON_LIMIT));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}
// A rejected request names how it ended in this file's own words: the error's
// message can carry the signed URL, so only its code is read.
const rejection = (error: unknown) => {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "UND_ERR_SOCKET" || code === "ECONNRESET"
    ? "connection closed"
    : "request failed";
};
const storageFailure = (reason: string, silent = false) =>
  unreadable(STORAGE_TARGET, reason, {
    host: "artifact-storage",
    storage: true,
    silent,
  });
export async function downloadReceipt(
  repoName: string,
  id: number,
  expectedDigest: string,
  request: typeof fetch = fetch,
  token: string = process.env.GH_TOKEN ?? "",
) {
  integer(id);
  digest(expectedDigest);
  const target = `actions/artifacts/${id}/zip`;
  const signal = AbortSignal.timeout(15000);
  // Each host's request that rejects before any response — a pooled
  // connection the host already dropped — gets one fresh request to the same
  // URL under the same 15-second signal. A response — any status — is never
  // retried, nor is a timeout (the signal is already aborted) or a body that
  // stops partway.
  const api = () =>
    request(`https://api.github.com/repos/${repoName}/actions/artifacts/${id}/zip`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
      redirect: "manual",
      signal,
    });
  const response = await api()
    .catch((error) => {
      if (signal.aborted) throw error;
      return api();
    })
    .catch((error: unknown) => {
      throw unreadable(target, signal.aborted ? "timed out" : rejection(error), {
        host: "api.github.com",
        silent: true,
      });
    });
  if (response.status !== 302) {
    const headers: string[] = [];
    response.headers.forEach((value, key) => {
      headers.push(key, value);
    });
    let body = Buffer.alloc(0);
    let incomplete = false;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (body.length + chunk.value.length > JSON_LIMIT) {
            incomplete = true;
            break;
          }
          body = Buffer.concat([body, chunk.value]);
        }
      } catch {
        incomplete = true;
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (incomplete) throw unreadable(target, "incomplete body", { host: "api.github.com" });
    throw new GitHubReadError(
      responseFailure(response.status, headers, body, "api.github.com", Date.now(), false, target),
    );
  }
  let location: URL;
  try {
    location = new URL(response.headers.get("location") ?? "");
  } catch {
    throw unreadable(target, "redirect location", { host: "api.github.com" });
  }
  assert(
    location.protocol === "https:" && !location.username && !location.password,
    "invalid artifact redirect",
  );
  // The storage location gets the same one fresh request as the API read above.
  const storage = () => request(location, { redirect: "error", signal });
  const result = await storage()
    .catch((error) => {
      if (signal.aborted) throw error;
      return storage();
    })
    .catch((error: unknown) => {
      throw storageFailure(signal.aborted ? "timed out" : rejection(error), true);
    });
  if (result.status !== 200)
    throw new GitHubReadError(
      responseFailure(result.status, [], Buffer.alloc(0), "artifact-storage", Date.now(), true),
    );
  if (!result.body) throw storageFailure("no body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = result.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw storageFailure("incomplete body");
      });
      if (done) break;
      size += value.length;
      assert(size <= ZIP_LIMIT, "archive too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const length = result.headers.get("content-length");
  if (length !== null) assert(Number(length) === size, "incomplete archive download");
  try {
    return readArchive(Buffer.concat(chunks), expectedDigest);
  } catch {
    throw storageFailure("archive");
  }
}
// The first line that gh printed, which for a refused write is GitHub's own
// reason. One line and at most 200 characters, because a workflow annotation
// carries it.
function firstLine(error: unknown) {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = Buffer.isBuffer(stderr) || typeof stderr === "string" ? stderr.toString() : "";
  const line = text
    .split(/[\r\n]+/)
    .map((part) => part.replace(/\p{Cc}+/gu, " ").trim())
    .find((part) => part.length > 0);
  return line === undefined ? null : line.slice(0, 200);
}
export function transport(
  repoName: string,
  // The PR scopes a transport; the test seam in review-consumer-fixtures selects
  // its fixture by it, while the native reads below are keyed by shas and paths.
  _pr: number,
  token: string | undefined = process.env.GH_TOKEN,
  // A watcher's own memory makes `api` and `diff` conditional reads
  // (github-read.ts); without one they are asked unconditionally.
  memory?: ReadMemory,
): Transport {
  const gh = (args: string[], target: string) => {
    try {
      return execFileSync("gh", args, {
        timeout: 30000,
        maxBuffer: 64 * ZIP_LIMIT,
        env: { ...process.env, GH_DEBUG: "", ...(token === undefined ? {} : { GH_TOKEN: token }) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      throw unreadable(target, firstLine(error) ?? "gh failed");
    }
  };
  return {
    api: (path) => {
      const bytes = githubRead(
        path,
        undefined,
        { ...process.env, ...(token === undefined ? {} : { GH_TOKEN: token }) },
        undefined,
        undefined,
        memory,
      );
      try {
        return JSON.parse(bytes.toString());
      } catch {
        throw unreadable(readTarget(path), "body is not JSON");
      }
    },
    diff: (identity) =>
      githubRead(
        `repos/${repoName}/compare/${identity.base.sha}...${identity.head.sha}`,
        "application/vnd.github.diff",
        { ...process.env, ...(token === undefined ? {} : { GH_TOKEN: token }) },
        DIFF_LIMIT,
        undefined,
        memory,
      ),
    download: (id, digest) =>
      downloadReceipt(
        repoName,
        id,
        digest,
        fetch,
        token ??
          process.env.GITHUB_TOKEN ??
          gh(["auth", "token"], "gh auth token").toString().trim(),
      ),
    // A write that names no fields is one of the two label writes.
    mutate: (method, path, fields = method === "POST" ? { "labels[]": APPROVED_LABEL } : {}) => {
      gh(
        [
          "api",
          "--method",
          method,
          path,
          ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]),
        ],
        `${method} ${readTarget(path)}`,
      );
    },
  };
}
export function execution(t: Transport, run: number, attempt: number, revision: string): Execution {
  const native = object(t.api(`repos/${process.env.REPO}/actions/runs/${run}`));
  assert(
    native.id === run && native.run_attempt === attempt && native.event === "workflow_run",
    "invalid current execution",
  );
  integer(native.workflow_id);
  assert(native.path === ".github/workflows/claude-review.yml");
  sha(revision);
  assert(native.head_sha === revision, "wrong trusted revision");
  return {
    workflow: native.workflow_id,
    path: native.path,
    revision,
    control: revision,
    run,
    attempt,
    upstream: route(native.display_title),
  };
}
