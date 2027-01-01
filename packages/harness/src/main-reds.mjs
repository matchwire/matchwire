#!/usr/bin/env node
// The reds of the default branch that stop nothing, one line each (ADR-0262).
// A push to `main` whose `ci.yml` job fails stops nothing and files nothing,
// so a test that fails some of the time can stand red on `main` for hours
// until a pull request that has nothing to do with it runs the same test and
// is refused. A job a schedule starts is the same: nothing waits on it, and a
// nightly job stood red for a month with no issue. `main-reds-file.mjs` runs the
// same readings once a day in CI and files what no issue names yet. This
// command prints them for a person.
//
// Four readings, each with its own count line. The first is the `ci.yml` runs
// a push to `main` started inside the window, and the jobs of every run that
// did not end green on its first attempt — `filter=all`, so a job that failed
// and was re-run to green is still a line. A green first attempt is not asked
// for its jobs, which keeps an ordinary day at a handful of requests. Every
// job of such a run that failed or timed out is a line, whatever its name — no
// table of lanes, so a job added to `ci.yml` tomorrow is read without an edit.
// Only the core skips the jobs in `FAN_IN_JOBS`: each only repeats
// the results of the jobs it waits on and would be a second line for the same
// failure; the count line says how many of them were red. A fan-in job nobody
// added to the table is one line too many, never a red unread.
//
// The second is every other run a push started inside the same window and
// that ended red, whatever the workflow — no table of names — on `main` or on
// a tag. The run list is asked three times, once per red conclusion
// (`failure`, `timed_out`, `startup_failure`), because the unfiltered list of
// a week of pushes is past the thousand rows GitHub returns and a filtered one
// is a handful; it is asked with no branch, so the runs a release tag started
// are on the same three lists. A `ci.yml` run of `main` on those lists is
// counted and not asked for its jobs: the first reading has it, by job id.
// Every other run of `main` is asked for the jobs of its newest attempt, and a
// red job is a line per `<file>#<job name>`, as in the schedule reading and
// for its reason: what breaks such a workflow — a token, an index, the
// network — stays broken push after push, and a line per push would be a new
// id on the same issue nearly thirty times a day. A row whose ref is not
// `main` says only the ref's name, so the name is asked for once: a tag is
// read as a run of `main` is, and anything else — a branch somebody pushed, a
// tag since deleted — is counted and is no line, because a pull request's
// branch has its own reader. A job name that carries the tag's name has it
// replaced by `<tag>` in the key, or a red that stands release after release
// would be a new key each time. What a list filtered by conclusion cannot show
// is a run that did not END red: one re-run to green, or one cancelled with a
// red job in it. Outside `ci.yml` those are no line. The end-to-end workflow
// does not run on a push.
//
// The third is every run a finished run started on `main` (the `workflow_run`
// event) inside the same window and that ended red, on the same three lists by
// conclusion and for the same reason — a day of them is past a thousand rows.
// The lists do not say which run started a row, so it is not asked. The rows
// are gathered by workflow file, and only the newest red run of each file is
// asked for its jobs: these workflows run once per finished run, a bad day
// holds two hundred red ones, and a request each would spend a loop's hour.
// A line is `<file>#<job name>` and its `red runs` is the file's red runs, not
// the job's. A job that was red only in an older run of the file is no line.
//
// The fourth is every run a schedule started on `main` in the eight days up to
// the window's end, whatever the workflow — one list, no table of names — and
// the jobs of each run that completed without ending green. A red job is a
// line per workflow file and job name, not per night: the key
// `<file>#<job name>` stays the same while the job keeps failing, so one issue
// names it once. Eight days holds one run of a weekly schedule with a day to
// spare for a late start. A run that failed with no red job — it started
// none, or every job it did start was cut short — is a line under the job
// name `(no red job)`. GitHub answers a filtered run list with at most a
// thousand rows; eight days above that come back short of their count and are
// an unread, not a partial reading.
//
// The workflows no reading asks for their jobs are in `UNREAD_WORKFLOWS`, each
// with its reason, and the second, third and fourth readings leave out the
// same table: a row of one is counted, and the count line says so.
//
// What it prints is a reading and a count: a reading's count line says how
// many runs were read — for the second and third, how many red runs their
// three lists returned whole — so no line above it means "no red"; a reading that
// failed, came back short or in another shape prints no count, the other
// readings are still printed, and the exit is 3. It never re-runs a job and
// writes nothing anywhere.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadHarnessConfig } from "./harness-config.mjs";
import { readPagedEnvelope } from "./paged-read.mjs";
import { repoRoot } from "./repo-root.mjs";

export const WORKFLOW = "ci.yml";
export const BRANCH = "main";
const CORE = "matchwire/matchwire";
const CHECKOUT = "{owner}/{repo}";
/**
 * The jobs of the core's `ci.yml` that are never a line, each with why. A job belongs
 * here only when its result is computed from other jobs' results and it runs
 * nothing of its own; every other job is read, listed anywhere or not.
 */
export const FAN_IN_JOBS = new Map([
  ["check", "it repeats the results of the check-* jobs, vrt and harness, which it waits on"],
]);
/** The longest window `<hours>` takes: one week. */
export const MAX_HOURS = 168;
/** How far back from the window's end the schedule runs are read: eight days. */
export const SCHEDULE_HOURS = 192;
/**
 * The run conclusions the second and third readings list their runs by, one
 * list each: the reds of a run itself. GitHub's run list takes a conclusion in
 * its `status` parameter.
 */
export const PUSH_RED_CONCLUSIONS = ["failure", "timed_out", "startup_failure"];
/**
 * The workflows whose runs are listed and not read, each with why. A workflow
 * belongs here only by a decision of its own: its red run is itself the
 * announcement to the owner of the one pull request it ran for, or its red
 * run has another reader who acts on it. A queue that only receives the red
 * is no such reader, so the production deploy is read here (ADR-0115). A red
 * nobody has got to yet is answered by the issue that names it.
 */
export const UNREAD_WORKFLOWS = new Map([
  [
    "claude-review.yml",
    "its red run is a review that failed closed on one pull request, and that pull request's owner reads it (ADR-0004)",
  ],
]);
/** What a job name's tag is replaced by in the key of a run a tag started. */
export const TAG = "<tag>";

export const USAGE =
  "usage: [REPO=<owner>/<repo>] pnpm exec mw-main-reds <hours> | --since <T> [--until <T>]\n" +
  `  <hours>: the window ends now and is at most ${MAX_HOURS} hours long\n` +
  "  <T>: a UTC instant to the second, 2026-11-23T18:45:00Z\n" +
  `  the red push runs of the workflows other than ${WORKFLOW}, on ${BRANCH} and on tags, are read for the same window\n` +
  `  the red runs a finished run started on ${BRANCH} are read for the same window\n` +
  `  the schedule runs are read for the ${SCHEDULE_HOURS} hours before the window's end\n` +
  "  exit 0: read (each reading's count line counts its runs), 2: usage, 3: a reading unread";

/** A job conclusion that is a red of the job itself; `cancelled` is somebody's decision. */
const RED = new Set(["failure", "timed_out"]);
/** A run conclusion that is a red even when no job of the run is. */
const RUN_RED = new Set(PUSH_RED_CONCLUSIONS);
/** The job name of a line for a red run that has no red job. */
export const NO_JOB = "(no red job)";
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const toInstant = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const isInstant = (text) =>
  typeof text === "string" &&
  INSTANT.test(text) &&
  Number.isFinite(Date.parse(text)) &&
  toInstant(Date.parse(text)) === text;

/**
 * The window the arguments name, or null when they name none.
 *
 * @param {string[]} argv `<hours>`, or `--since <T>` with an optional `--until <T>`.
 * @param {number} now Milliseconds; the end of an `<hours>` window and the default `--until`.
 * @returns {{since: string, until: string} | null}
 */
export function parseWindow(argv, now) {
  if (argv.length === 1 && /^\d+$/.test(argv[0])) {
    const hours = Number(argv[0]);
    if (hours < 1 || hours > MAX_HOURS) return null;
    return { since: toInstant(now - hours * 3_600_000), until: toInstant(now) };
  }
  if (argv[0] !== "--since") return null;
  const [, since, flag, given, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== "--until")) return null;
  const until = flag === undefined ? toInstant(now) : given;
  if (!isInstant(since) || !isInstant(until) || since >= until) return null;
  return { since, until };
}

/** A run whose jobs are worth a request: anything but a first attempt that ended green. */
export const needsJobs = (run) =>
  !(run.status === "completed" && run.conclusion === "success" && run.run_attempt === 1);

const isRun = (run) =>
  Number.isSafeInteger(run?.id) &&
  typeof run.status === "string" &&
  typeof run.head_sha === "string" &&
  Number.isSafeInteger(run.run_attempt);

const isJob = (job) =>
  Number.isSafeInteger(job?.id) &&
  typeof job.name === "string" &&
  typeof job.html_url === "string" &&
  Number.isSafeInteger(job.run_attempt) &&
  Array.isArray(job.steps);

/** The step a red job stopped in: the first that failed, else the first cut short. */
function stoppedIn(job) {
  const step =
    job.steps.find((candidate) => RED.has(candidate?.conclusion)) ??
    job.steps.find((candidate) => candidate?.conclusion === "cancelled");
  return typeof step?.name === "string" ? step.name : "(no failed step)";
}

// gh resolves the placeholder itself. If the URL cannot identify the core,
// keep the line: a consumer's job with the same name may run the checks.
const isCore = (repo, job) =>
  repo === CHECKOUT
    ? job.html_url.toLowerCase().startsWith(`https://github.com/${CORE}/actions/runs/`)
    : repo.toLowerCase() === CORE;

/** Return one run's red jobs and count only the summaries omitted from its lines. */
export function redJobs(run, jobs, repo = CHECKOUT, fanIn = new Map()) {
  const reds = [];
  for (const job of jobs) {
    if (!RED.has(job.conclusion)) continue;
    if (FAN_IN_JOBS.has(job.name) && isCore(repo, job)) {
      fanIn.set(job.name, (fanIn.get(job.name) ?? 0) + 1);
      continue;
    }
    reds.push({
      at: job.started_at ?? run.created_at ?? "",
      lane: job.name,
      runId: run.id,
      jobId: job.id,
      attempt: job.run_attempt,
      sha: run.head_sha.slice(0, 9),
      step: stoppedIn(job),
      url: job.html_url,
    });
  }
  return reds;
}

/** One red of `ci.yml` as a tab-separated line, one per failed job of each attempt. */
export const lineOf = (red) =>
  [
    red.at,
    red.lane,
    `run ${red.runId}`,
    `job ${red.jobId}`,
    `attempt ${red.attempt}`,
    red.sha,
    red.step,
    red.url,
  ].join("\t");

export class Unread extends Error {}

/** One `total_count` envelope read whole, or `Unread` naming what was being read. */
function paged(api, what, base, key) {
  try {
    return readPagedEnvelope(api, base, key);
  } catch (error) {
    const reason = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    throw new Unread(`${what}: ${error.message}${reason}`);
  }
}

/** One run's jobs, every row a job, or `Unread`. */
function jobsOf(api, repo, run, filter) {
  const what = `the jobs of run ${run.id}`;
  const jobs = paged(
    api,
    what,
    `repos/${repo}/actions/runs/${run.id}/jobs?filter=${filter}&`,
    "jobs",
  );
  if (!jobs.every(isJob)) throw new Unread(`${what}: a row is not a job`);
  return jobs;
}

/**
 * Every red job of the window except the core's summaries, oldest first, with the
 * two counts the summary states and how many red jobs of each fan-in name were
 * left out. Throws `Unread` when any read is short, malformed or failed.
 *
 * @param {(path: string) => unknown} api One GitHub REST read, parsed.
 * @param {string} repo `owner/repo`, or gh's `{owner}/{repo}` placeholder.
 * @param {{since: string, until: string}} window
 */
export function readReds(api, repo, { since, until }) {
  const runs = paged(
    api,
    `the ${WORKFLOW} runs`,
    `repos/${repo}/actions/workflows/${WORKFLOW}/runs?branch=${BRANCH}&event=push&created=${since}..${until}&`,
    "workflow_runs",
  );
  if (!runs.every(isRun)) throw new Unread(`the ${WORKFLOW} runs: a row is not a run`);
  const asked = runs.filter(needsJobs);
  const reds = [];
  const fanIn = new Map();
  for (const run of asked) {
    const jobs = jobsOf(api, repo, run, "all");
    reds.push(...redJobs(run, jobs, repo, fanIn));
  }
  reds.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.jobId - b.jobId));
  return { runCount: runs.length, askedCount: asked.length, fanIn, reds };
}

const isScheduleRun = (run) =>
  Number.isSafeInteger(run?.id) &&
  typeof run.status === "string" &&
  typeof run.path === "string" &&
  typeof run.created_at === "string";

/** A push row also says its ref: a branch's or a tag's name, or null when GitHub kept none. */
const isPushRun = (run) =>
  isScheduleRun(run) && (typeof run.head_branch === "string" || run.head_branch === null);

/** `eval.yml` of `.github/workflows/eval.yml`, whatever ref the path carries after an `@`. */
export const workflowFile = (run) => run.path.split("@")[0].split("/").pop();

/** A schedule run whose jobs are worth a request: one that completed and did not end green. */
export const scheduleNeedsJobs = (run) =>
  run.status === "completed" && run.conclusion !== "success";

/** The eight days of schedule runs that end where the window ends. */
export const scheduleWindow = (until) => ({
  since: toInstant(Date.parse(until) - SCHEDULE_HOURS * 3_600_000),
  until,
});

/**
 * The red jobs of the newest attempt of each run, one row per workflow file
 * and job name, ordered by each row's newest red, oldest first. `nameOf` is
 * the job name the key carries. Throws `Unread` when a jobs read is short,
 * malformed or failed.
 */
function keyedReds(api, repo, asked, nameOf = (_run, name) => name) {
  const rows = new Map();
  const add = (run, name, at, step, url) => {
    const file = workflowFile(run);
    const key = `${file}#${name}`;
    const row = rows.get(key) ?? { key, file, name, at: "", runIds: new Set() };
    row.runIds.add(run.id);
    if (at >= row.at) Object.assign(row, { at, step, url });
    rows.set(key, row);
  };
  for (const run of asked) {
    const red = jobsOf(api, repo, run, "latest").filter((job) => RED.has(job.conclusion));
    for (const job of red) {
      add(
        run,
        nameOf(run, job.name),
        job.started_at ?? run.created_at,
        stoppedIn(job),
        job.html_url,
      );
    }
    // A red run with no red job — it could not start, or its jobs were all
    // cut short — has no job to be read by, and would read as no red.
    if (red.length === 0 && RUN_RED.has(run.conclusion)) {
      add(run, NO_JOB, run.created_at, `(run ${run.conclusion})`, run.html_url ?? `run ${run.id}`);
    }
  }
  return [...rows.values()]
    .map(({ runIds, ...row }) => ({ ...row, redRuns: runIds.size }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key < b.key ? -1 : 1));
}

/** The runs of one event that ended red, by the three lists, or `Unread`. */
function redRuns(api, repo, what, query, isRow) {
  const runs = new Map();
  for (const conclusion of PUSH_RED_CONCLUSIONS) {
    const named = `the ${conclusion} ${what}`;
    const listed = paged(
      api,
      named,
      `repos/${repo}/actions/runs?${query}&status=${conclusion}&`,
      "workflow_runs",
    );
    if (!listed.every(isRow)) throw new Unread(`${named}: a row is not a run`);
    // A list that ignored its filter would answer every run of the window.
    if (!listed.every((run) => run.conclusion === conclusion)) {
      throw new Unread(`${named}: a row is not a ${conclusion} run`);
    }
    for (const run of listed) runs.set(run.id, run);
  }
  return [...runs.values()];
}

/**
 * Whether a ref name a push row carries is a tag's: one read, or `Unread`.
 * GitHub answers every tag the name is a prefix of, in name order, so a tag
 * of exactly that name is the first row of the first page.
 */
function isTag(api, repo, name) {
  const what = `whether ${name} is a tag`;
  let refs;
  try {
    refs = api(
      `repos/${repo}/git/matching-refs/tags/${name.split("/").map(encodeURIComponent).join("/")}`,
    );
  } catch (error) {
    throw new Unread(`${what}: ${error.message}`);
  }
  if (!Array.isArray(refs) || !refs.every((row) => typeof row?.ref === "string")) {
    throw new Unread(`${what}: not a list of refs`);
  }
  return refs.some((row) => row.ref === `refs/tags/${name}`);
}

/**
 * The red jobs of the push runs that ended red, on `main` outside `ci.yml`
 * and on tags, one row per workflow file and job name, as `readScheduleReds`
 * returns them. `runCount` is the red runs the three lists returned,
 * `ciCount` the `ci.yml` ones of `main` among them, which the first reading
 * reads by job id, `tagCount` the ones a tag started that were read, and
 * `otherCount` the ones on a ref that is neither. Throws `Unread` when any
 * read is short, malformed or failed, or when a list answers a run of another
 * conclusion than the one it was asked for.
 *
 * @param {(path: string) => unknown} api One GitHub REST read, parsed.
 * @param {string} repo `owner/repo`, or gh's `{owner}/{repo}` placeholder.
 * @param {{since: string, until: string}} window
 */
export function readPushReds(api, repo, { since, until }) {
  const runs = redRuns(api, repo, "push runs", `event=push&created=${since}..${until}`, isPushRun);
  const unread = new Map();
  const tags = new Map();
  const asked = [];
  let ciCount = 0;
  let tagCount = 0;
  let otherCount = 0;
  for (const run of runs) {
    const file = workflowFile(run);
    const ref = run.head_branch;
    if (UNREAD_WORKFLOWS.has(file)) unread.set(file, (unread.get(file) ?? 0) + 1);
    else if (ref === BRANCH) {
      if (file === WORKFLOW) ciCount += 1;
      else asked.push(run);
    } else {
      // One read per name, however many red runs the ref has.
      if (ref && !tags.has(ref)) tags.set(ref, isTag(api, repo, ref));
      if (ref && tags.get(ref)) {
        tagCount += 1;
        asked.push(run);
      } else otherCount += 1;
    }
  }
  // The tag's own name inside a job name changes release by release; the key must not.
  const reds = keyedReds(api, repo, asked, (run, name) =>
    run.head_branch === BRANCH ? name : name.split(run.head_branch).join(TAG),
  );
  return {
    runCount: runs.length,
    ciCount,
    tagCount,
    otherCount,
    askedCount: asked.length,
    unread,
    reds,
  };
}

/**
 * The red jobs of the runs a finished run started on `main` and that ended
 * red, one row per workflow file and job name, read from the newest red run
 * of each file only; a row's `redRuns` is its file's red runs. `runCount` is
 * the red runs the three lists returned and `fileCount` the workflow files
 * they belong to. Throws `Unread` as `readPushReds` does.
 *
 * @param {(path: string) => unknown} api One GitHub REST read, parsed.
 * @param {string} repo `owner/repo`, or gh's `{owner}/{repo}` placeholder.
 * @param {{since: string, until: string}} window
 */
export function readCompletionReds(api, repo, { since, until }) {
  const runs = redRuns(
    api,
    repo,
    "runs a finished run started",
    `branch=${BRANCH}&event=workflow_run&created=${since}..${until}`,
    isScheduleRun,
  );
  const unread = new Map();
  const counts = new Map();
  const newest = new Map();
  for (const run of runs) {
    const file = workflowFile(run);
    counts.set(file, (counts.get(file) ?? 0) + 1);
    if (UNREAD_WORKFLOWS.has(file)) {
      unread.set(file, counts.get(file));
      continue;
    }
    const held = newest.get(file);
    const newer =
      held === undefined ||
      run.created_at > held.created_at ||
      (run.created_at === held.created_at && run.id > held.id);
    if (newer) newest.set(file, run);
  }
  const asked = [...newest.values()];
  const reds = keyedReds(api, repo, asked).map((row) => ({
    ...row,
    redRuns: counts.get(row.file),
  }));
  return { runCount: runs.length, fileCount: counts.size, askedCount: asked.length, unread, reds };
}

/**
 * The red jobs of the schedule runs, one row per workflow file and job name,
 * ordered by each row's newest red, oldest first. A row carries the newest
 * red's time, stopped step and URL, and in how many of the runs the job was
 * red. Throws `Unread` when any read is short, malformed or failed.
 *
 * @param {(path: string) => unknown} api One GitHub REST read, parsed.
 * @param {string} repo `owner/repo`, or gh's `{owner}/{repo}` placeholder.
 * @param {{since: string, until: string}} window
 */
export function readScheduleReds(api, repo, { since, until }) {
  const runs = paged(
    api,
    "the schedule runs",
    `repos/${repo}/actions/runs?branch=${BRANCH}&event=schedule&created=${since}..${until}&`,
    "workflow_runs",
  );
  if (!runs.every(isScheduleRun)) throw new Unread("the schedule runs: a row is not a run");
  const unread = new Map();
  const asked = [];
  for (const run of runs) {
    const file = workflowFile(run);
    if (UNREAD_WORKFLOWS.has(file)) unread.set(file, (unread.get(file) ?? 0) + 1);
    else if (scheduleNeedsJobs(run)) asked.push(run);
  }
  const reds = keyedReds(api, repo, asked);
  return { runCount: runs.length, askedCount: asked.length, unread, reds };
}

/** One keyed red as a tab-separated line; the `<file>#<job name>` key is what an issue names. */
export const scheduleLineOf = (red) =>
  [red.at, red.key, red.step, `red runs ${red.redRuns}`, red.url].join("\t");

/** The count line's tail for the runs of `UNREAD_WORKFLOWS`: how many of which, and why. */
const notRead = (unread) =>
  [...unread]
    .map(([file, count]) => `; ${count} of them ${file}, not read: ${UNREAD_WORKFLOWS.get(file)}`)
    .join("");

/**
 * One GitHub REST request through gh, parsed: a read, or a POST of `body`. A
 * failure throws gh's first stderr line, or the spawn failure's message.
 */
export function ghApi(path, body) {
  const post = body === undefined ? [] : ["-X", "POST", "--input", "-"];
  try {
    const stdout = execFileSync("gh", ["api", ...post, path], {
      encoding: "utf8",
      input: body === undefined ? "" : JSON.stringify(body),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    throw new Error(stderr.split("\n").find(Boolean) ?? String(error?.message ?? error));
  }
}

/** The repository to read: `REPO`, `GH_REPO`, the config's, or gh's placeholder for the checkout. */
export const repositoryOf = (env, config) =>
  env.REPO || env.GH_REPO || config.repository || CHECKOUT;

/** The `ci.yml` reds as the other readings key theirs: one row per job name, its newest red. */
function byJobName(reds) {
  const rows = new Map();
  for (const red of reds) {
    const key = `${WORKFLOW}#${red.lane}`;
    const row = rows.get(key) ?? { key, file: WORKFLOW, name: red.lane, runIds: new Set() };
    row.runIds.add(red.runId);
    // `reds` come oldest first, so the last one is the newest.
    rows.set(key, Object.assign(row, { at: red.at, step: red.step, url: red.url }));
  }
  return [...rows.values()].map(({ runIds, ...row }) => ({ ...row, redRuns: runIds.size }));
}

/**
 * The four readings, in order, each run on its own by calling it. A reading
 * answers the lines to print, its count line and its reds as keyed rows, or
 * throws `Unread`.
 *
 * @param {(path: string) => unknown} api One GitHub REST read, parsed.
 * @param {string} repo `owner/repo`, or gh's `{owner}/{repo}` placeholder.
 * @param {{since: string, until: string}} window
 */
export const readingsOf = (api, repo, window) => [
  () => {
    const read = readReds(api, repo, window);
    const left = [...FAN_IN_JOBS]
      .filter(([name]) => read.fanIn.has(name))
      .map(([name, why]) => `; ${read.fanIn.get(name)} red ${name}, no line: ${why}`)
      .join("");
    return {
      lines: read.reds.map(lineOf),
      count:
        `main-reds: read ${read.runCount} ${WORKFLOW} push runs on ${BRANCH} (${window.since}..${window.until}) ` +
        `and the jobs of ${read.askedCount} — ${read.reds.length} red jobs${left}`,
      reds: byJobName(read.reds),
    };
  },
  () => {
    const read = readPushReds(api, repo, window);
    const other =
      read.otherCount > 0
        ? `; ${read.otherCount} of them on a ref that is neither ${BRANCH} nor a tag, not read`
        : "";
    return {
      lines: read.reds.map(scheduleLineOf),
      count:
        `main-reds: listed ${read.runCount} red push runs on ${BRANCH} and on tags (${window.since}..${window.until}), ` +
        `${read.ciCount} of them ${WORKFLOW}, read above by job, and ${read.tagCount} a tag started; ` +
        `read the jobs of ${read.askedCount} — ${read.reds.length} red workflow#job keys${notRead(read.unread)}${other}`,
      reds: read.reds,
    };
  },
  () => {
    const read = readCompletionReds(api, repo, window);
    return {
      lines: read.reds.map(scheduleLineOf),
      count:
        `main-reds: listed ${read.runCount} red runs a finished run started on ${BRANCH} (${window.since}..${window.until}), ` +
        `of ${read.fileCount} workflows; read the jobs of the newest of each, ${read.askedCount} — ` +
        `${read.reds.length} red workflow#job keys${notRead(read.unread)}`,
      reds: read.reds,
    };
  },
  () => {
    const eight = scheduleWindow(window.until);
    const read = readScheduleReds(api, repo, eight);
    return {
      lines: read.reds.map(scheduleLineOf),
      count:
        `main-reds: read ${read.runCount} schedule runs on ${BRANCH} (${eight.since}..${eight.until}) ` +
        `and the jobs of ${read.askedCount} — ${read.reds.length} red workflow#job keys${notRead(read.unread)}`,
      reds: read.reds,
    };
  },
];

/**
 * @param {string[]} argv
 * @param {{api?: (path: string) => unknown, now?: number, env?: Record<string, string | undefined>,
 *   root?: string, out?: (line: string) => void, err?: (line: string) => void}} [seams]
 * @returns {Promise<number>} The exit code.
 */
export async function main(argv, seams = {}) {
  const {
    api = ghApi,
    now = Date.now(),
    env = process.env,
    root = repoRoot(),
    out = (line) => console.log(line),
    err = (line) => console.error(line),
  } = seams;
  const window = parseWindow(argv, now);
  if (window === null) {
    err(USAGE);
    return 2;
  }
  const repo = repositoryOf(env, await loadHarnessConfig(root));
  let status = 0;
  for (const reading of readingsOf(api, repo, window)) {
    try {
      const { lines, count } = reading();
      for (const line of [...lines, count]) out(line);
    } catch (error) {
      if (!(error instanceof Unread)) throw error;
      err(`main-reds: unread — ${error.message}. Report it and go on; it holds no iteration.`);
      status = 3;
    }
  }
  return status;
}

// Run only as a command: the bin shim's symlinked argv[1] and a direct path
// both pass, and an import by a suite runs nothing.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main(process.argv.slice(2));
}
