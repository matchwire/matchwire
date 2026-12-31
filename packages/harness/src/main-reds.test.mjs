// main-reds.mjs against the answers GitHub gave for this repository's own
// history (ADR-0262; main-reds-fixture.json, whose `note` says what was kept): a week in
// which jobs were red on `main`, the visual and integration ones among them,
// two shorter windows inside it, and the refusals — a read that failed, ended
// short or answered another shape prints no count.
// The schedule reading is held to main-reds-schedule-fixture.json the same
// way: the fourteen days around 2026-10-24, the night a nightly job went red
// and stayed red for a month with no issue.
// The reading of the other workflows' push runs is held to
// main-reds-push-fixture.json: the same week, whose only red push runs on
// `main` outside ci.yml were two of release.yml, and the 23 hours after it, which
// had none — and, since the lists
// are asked with no branch, the day of 2026-11-02 on which twelve releases in
// a row left publish.yml red on their tags, and the eight days to 2026-11-26.
// The reading of the runs a finished run started is held to
// main-reds-ci-completion-fixture.json: those eight days, 23 red runs of four
// workflows.
// Nothing here reaches the network. On the disk it reads those four files and
// two directories of its own under the system's temporary one: an empty one
// that every run takes as the checkout, so that no run reads the
// harness.config.mjs of the checkout the suite runs in, and one that holds
// such a file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HARNESS_CONFIG_FILE } from "./harness-config.mjs";
import {
  FAN_IN_JOBS,
  lineOf,
  MAX_HOURS,
  NO_JOB,
  main,
  needsJobs,
  parseWindow,
  PUSH_RED_CONCLUSIONS,
  redJobs,
  SCHEDULE_HOURS,
  scheduleLineOf,
  scheduleNeedsJobs,
  scheduleWindow,
  TAG,
  UNREAD_WORKFLOWS,
  USAGE,
  workflowFile,
} from "./main-reds.mjs";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./main-reds-fixture.json", import.meta.url), "utf8"),
);
const SCHEDULE = JSON.parse(
  readFileSync(new URL("./main-reds-schedule-fixture.json", import.meta.url), "utf8"),
);
const PUSH = JSON.parse(
  readFileSync(new URL("./main-reds-push-fixture.json", import.meta.url), "utf8"),
);
const COMPLETION = JSON.parse(
  readFileSync(new URL("./main-reds-ci-completion-fixture.json", import.meta.url), "utf8"),
);
const REPO = "matchwire/matchwire";
const RUNS_PATH =
  /^repos\/([^?]+)\/actions\/workflows\/ci\.yml\/runs\?branch=main&event=push&created=([^.&]+)\.\.([^.&]+)&per_page=(\d+)&page=(\d+)$/;
const JOBS_PATH =
  /^repos\/([^?]+)\/actions\/runs\/(\d+)\/jobs\?filter=all&per_page=(\d+)&page=(\d+)$/;
const SCHEDULE_RUNS_PATH =
  /^repos\/([^?]+)\/actions\/runs\?branch=main&event=schedule&created=([^.&]+)\.\.([^.&]+)&per_page=(\d+)&page=(\d+)$/;
const PUSH_RED_PATH =
  /^repos\/([^?]+)\/actions\/runs\?event=push&created=([^.&]+)\.\.([^.&]+)&status=([a-z_]+)&per_page=(\d+)&page=(\d+)$/;
const COMPLETION_RED_PATH =
  /^repos\/([^?]+)\/actions\/runs\?branch=main&event=workflow_run&created=([^.&]+)\.\.([^.&]+)&status=([a-z_]+)&per_page=(\d+)&page=(\d+)$/;
const TAG_PATH = /^repos\/([^?]+)\/git\/matching-refs\/tags\/(.+)$/;
const SCHEDULE_JOBS_PATH =
  /^repos\/([^?]+)\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=(\d+)&page=(\d+)$/;

/** Whether a run was created inside a span of instants, both ends included. */
const createdIn = ({ created_at: at }, since, until) => at >= since && at <= until;
const page = (rows, perPage, number) => rows.slice((number - 1) * perPage, number * perPage);

/**
 * GitHub as the fixture remembers it: the run list filtered by the `created`
 * range the path carries, newest first, and the jobs of the runs it holds.
 * Any other path is a throw, so a request the module was not meant to make is
 * an unread and a red test. `calls` keeps every path asked. The schedule runs
 * are none unless a test hands some in, so the push tests read an empty list;
 * so are the red push runs listed by conclusion. `pushLists` holds recorded
 * answers by window and conclusion and answers only those windows; `pushRuns`
 * are rows filtered the way GitHub filters them. `pushJobs` are read with
 * `filter=latest`, as the schedule runs' jobs are. `completionLists`,
 * `completionRuns` and `completionJobs` are the same three for the runs a
 * finished run started. `tags` is what the refs endpoint answers by name; a
 * name it does not hold is a throw, so a tag asked for needlessly is a red
 * test.
 */
function github({
  runs = FIXTURE.runs.workflow_runs,
  jobs = FIXTURE.jobs,
  scheduleRuns = [],
  scheduleJobs = {},
  pushLists = {},
  pushRuns = [],
  pushJobs = {},
  completionLists = {},
  completionRuns = [],
  completionJobs = {},
  tags = {},
} = {}) {
  const calls = [];
  const latestJobs = { ...scheduleJobs, ...pushJobs, ...completionJobs };
  const redList = (match, lists, rows) => {
    const [, , since, until, conclusion, perPage, number] = match;
    const recorded = lists[`${since}..${until}`]?.[conclusion];
    const listed =
      recorded?.workflow_runs ??
      rows.filter((run) => run.conclusion === conclusion && createdIn(run, since, until));
    return {
      total_count: recorded?.total_count ?? listed.length,
      workflow_runs: page(listed, Number(perPage), Number(number)),
    };
  };
  const api = (path) => {
    calls.push(path);
    const scheduled = path.match(SCHEDULE_RUNS_PATH);
    if (scheduled) {
      const [, , since, until, perPage, number] = scheduled;
      const inWindow = scheduleRuns.filter((run) => createdIn(run, since, until));
      return {
        total_count: inWindow.length,
        workflow_runs: page(inWindow, Number(perPage), Number(number)),
      };
    }
    const pushRed = path.match(PUSH_RED_PATH);
    if (pushRed) return redList(pushRed, pushLists, pushRuns);
    const completionRed = path.match(COMPLETION_RED_PATH);
    if (completionRed) return redList(completionRed, completionLists, completionRuns);
    const tag = path.match(TAG_PATH);
    if (tag && tags[decodeURIComponent(tag[2])] !== undefined) {
      return tags[decodeURIComponent(tag[2])];
    }
    const latest = path.match(SCHEDULE_JOBS_PATH);
    if (latest && latestJobs[latest[2]] !== undefined) {
      const answer = latestJobs[latest[2]];
      return {
        total_count: answer.total_count,
        jobs: page(answer.jobs, Number(latest[3]), Number(latest[4])),
      };
    }
    const list = path.match(RUNS_PATH);
    if (list) {
      const [, , since, until, perPage, number] = list;
      const inWindow = runs.filter((run) => run.created_at >= since && run.created_at <= until);
      return {
        total_count: inWindow.length,
        workflow_runs: page(inWindow, Number(perPage), Number(number)),
      };
    }
    const of = path.match(JOBS_PATH);
    if (of && jobs[of[2]] !== undefined) {
      const answer = jobs[of[2]];
      return {
        total_count: answer.total_count,
        jobs: page(answer.jobs, Number(of[3]), Number(of[4])),
      };
    }
    throw new Error(`no such read in the fixture: ${path}`);
  };
  return { api, calls };
}

// The checkout of every run that names no other: it holds no
// harness.config.mjs, so a run with neither REPO nor GH_REPO reads none.
const ROOT = mkdtempSync(join(tmpdir(), "mw-main-reds-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** One run of `main` with everything it wrote. */
async function run(
  argv,
  { api, now = Date.parse("2026-11-24T04:40:00Z"), env = { REPO }, root = ROOT } = {},
) {
  const stdout = [];
  const stderr = [];
  const status = await main(argv, {
    api,
    now,
    env,
    root,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
  });
  return { status, stdout, stderr };
}

/** The fixture's GitHub with the real fortnight of schedule runs in it. */
const scheduled = (more = {}) =>
  github({
    scheduleRuns: SCHEDULE.runs.workflow_runs,
    scheduleJobs: SCHEDULE.jobs,
    ...more,
  });
const scheduleJobsAsked = (calls) =>
  calls.map((path) => path.match(SCHEDULE_JOBS_PATH)?.[2]).filter(Boolean);
/** The fixture's GitHub with the recorded red push runs of both windows in it. */
const pushed = (more = {}) =>
  github({ pushLists: PUSH.lists, pushJobs: PUSH.jobs, tags: PUSH.tags, ...more });
const pushListsAsked = (calls) =>
  calls.map((path) => path.match(PUSH_RED_PATH)?.[4]).filter(Boolean);
const completionListsAsked = (calls) =>
  calls.map((path) => path.match(COMPLETION_RED_PATH)?.[4]).filter(Boolean);
const tagsAsked = (calls) => calls.map((path) => path.match(TAG_PATH)?.[2]).filter(Boolean);
/** The push reading's count line: what the lists held, and what was read of it. */
const pushCount = (window, runs, ci, tag, asked, keyCount, tail = "") =>
  `main-reds: listed ${runs} red push runs on main and on tags (${window}), ${ci} of them ci.yml, read above by job, and ${tag} a tag started; read the jobs of ${asked} — ${keyCount} red workflow#job keys${tail}`;
/** The count line of a push reading whose three lists held no red run. */
const noPush = (since, until) => pushCount(`${since}..${until}`, 0, 0, 0, 0, 0);
/** The count line of the reading of the runs a finished run started. */
const completionCount = (window, runs, files, asked, keyCount, tail = "") =>
  `main-reds: listed ${runs} red runs a finished run started on main (${window}), of ${files} workflows; read the jobs of the newest of each, ${asked} — ${keyCount} red workflow#job keys${tail}`;
/** The same line when the three lists held no red run. */
const noCompletion = (since, until) => completionCount(`${since}..${until}`, 0, 0, 0, 0);
/** A count line's tail for one workflow of the table: how many of its runs, and why they are not read. */
const notRead = (count, file) =>
  `; ${count} of them ${file}, not read: ${UNREAD_WORKFLOWS.get(file)}`;
const KEYED_INSTRUCTION =
  "main-reds: for each workflow#job line above: if an open issue names the key, nothing; if an issue closed after the line's time names it, nothing; if an issue covers the same failure, add the key there; otherwise file one. Never re-run the job";
/** The schedule reading's own lines: the rows keyed `<file>#<job>`, its count line and its instruction. */
const scheduleLines = (lines) =>
  lines.filter(
    (line) =>
      /^[^\t]+\t[^\t]+\.ya?ml#/.test(line) || / schedule runs | workflow#job line /.test(line),
  );
const keys = (lines) =>
  lines.filter((line) => line.includes("\t")).map((line) => line.split("\t")[1]);
/** The count line of a schedule reading that found no run at all. */
const noSchedule = (until) =>
  `main-reds: read 0 schedule runs on main (${scheduleWindow(until).since}..${until}) and the jobs of 0 — 0 red workflow#job keys`;

const jobIds = (lines) => lines.map((line) => line.match(/\tjob (\d+)\t/)?.[1]).filter(Boolean);
const jobsAsked = (calls) => calls.map((path) => path.match(JOBS_PATH)?.[2]).filter(Boolean);
/** The count line's tail when the fan-in job was red: how many, and why it is no line. */
const fanIn = (check) =>
  check > 0 ? `; ${check} red check, no line: ${FAN_IN_JOBS.get("check")}` : "";

test("the week: seventeen reds oldest first, the eight visual and integration ones among them by name and step, and the check fan-in counted without a line", async () => {
  const { api, calls } = github();
  const window = ["--since", "2026-11-18T15:00:00Z", "--until", "2026-11-25T15:00:00Z"];
  const result = await run(window, { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stderr, []);
  const rows = result.stdout.slice(0, 17).map((line) => line.split("\t"));
  assert.deepEqual(
    rows.map((row) => `${row[3]} ${row[1]}`),
    [
      "job 135377335142 check-tests",
      "job 135446777231 check-tests",
      "job 135548497459 check-tests",
      "job 135548497478 vrt",
      "job 136964392908 check-tests",
      "job 136989574215 db-int-backend (1)",
      "job 136990628724 db-int",
      "job 137105300021 check-tests",
      "job 137115222377 vrt",
      "job 137242276425 vrt",
      "job 137246674551 check-tests",
      "job 137376911281 check-backend",
      "job 137584033305 vrt",
      "job 137584033392 check-tests",
      "job 137707341247 db-int-db (2)",
      "job 137709901050 db-int",
      "job 137931912266 check-tests",
    ],
  );
  const times = rows.map((row) => row[0]);
  assert.deepEqual(times, [...times].sort());
  // The eight nobody read before: each with the step it stopped in. The two
  // named `db-int` were the fan-in of the lanes then, and a job of that name
  // is read now that it runs the suites itself.
  assert.deepEqual(
    rows.filter((row) => !row[1].startsWith("check-")).map((row) => `${row[3]} | ${row[6]}`),
    [
      "job 135548497478 | Install Playwright Chromium",
      "job 136989574215 | Integration tests (@matchwire/backend, real ParadeDB)",
      "job 136990628724 | Require every integration lane to be green",
      "job 137115222377 | Install Playwright Chromium",
      "job 137242276425 | Install Playwright Chromium",
      "job 137584033305 | Install Playwright Chromium",
      "job 137707341247 | Integration tests (@matchwire/db, real ParadeDB)",
      "job 137709901050 | Require every integration lane to be green",
    ],
  );
  assert.deepEqual(result.stdout.slice(17), [
    `main-reds: read 195 ci.yml push runs on main (2026-11-18T15:00:00Z..2026-11-25T15:00:00Z) and the jobs of 14 — 17 red jobs${fanIn(9)}`,
    "main-reds: for each line above: if an issue names its job id, nothing; if an issue covers the same failure, add the id there; otherwise file one. Never re-run the job",
    noPush("2026-11-18T15:00:00Z", "2026-11-25T15:00:00Z"),
    noCompletion("2026-11-18T15:00:00Z", "2026-11-25T15:00:00Z"),
    noSchedule("2026-11-25T15:00:00Z"),
  ]);
  // The fixture holds what the count line says was left out, and nothing else red.
  const all = Object.values(FIXTURE.jobs).flatMap((answer) => answer.jobs);
  const red = (name) =>
    all.filter((job) => job.name === name && job.conclusion === "failure").length;
  assert.deepEqual([red("check"), red("db-int")], [9, 2]);
  assert.equal(all.filter((job) => job.conclusion === "failure").length, 17 + 9);
  assert.equal(all.filter((job) => job.conclusion === "timed_out").length, 0);
  // A lane somebody cut short is no line: the one cancelled vrt of the week.
  const cut = all.filter((job) => job.conclusion === "cancelled");
  assert.deepEqual(
    cut.map((job) => `${job.id} ${job.name}`),
    ["135472918823 vrt"],
  );
  assert.equal(jobIds(result.stdout).includes("135472918823"), false);
  // What is asked does not depend on which jobs are lines: two pages of the
  // list, the jobs of the fourteen runs that did not end green, the three
  // lists of red push runs, the three of the red runs a finished run started
  // and the schedule runs' one list.
  assert.deepEqual(jobsAsked(calls).sort(), [
    "44470143315",
    "44491147080",
    "44498836791",
    "44520778428",
    "44943097763",
    "44951296010",
    "44988859462",
    "44992114821",
    "45033579471",
    "45035002369",
    "45077182609",
    "45142608036",
    "45178927620",
    "45242880629",
  ]);
  assert.equal(calls.filter((path) => RUNS_PATH.test(path)).length, 2);
  assert.equal(calls.length, 2 + 14 + 3 + 3 + 1);
});

test("the shorter night: the one red is the merge push's check-tests job, seven minutes after the merge", async () => {
  const { api, calls } = github();
  const result = await run(["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-24T04:40:00Z"], {
    api,
  });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stderr, []);
  assert.deepEqual(result.stdout, [
    [
      "2026-11-23T18:52:10Z",
      "check-tests",
      "run 45242880629",
      "job 137931912266",
      "attempt 1",
      "ba9c428f5",
      "Run pnpm turbo run test test:release --filter=@matchwire/web",
      "https://github.com/matchwire/matchwire/actions/runs/45242880629/job/137931912266",
    ].join("\t"),
    `main-reds: read 13 ci.yml push runs on main (2026-11-23T18:45:00Z..2026-11-24T04:40:00Z) and the jobs of 1 — 1 red jobs${fanIn(1)}`,
    "main-reds: for each line above: if an issue names its job id, nothing; if an issue covers the same failure, add the id there; otherwise file one. Never re-run the job",
    noPush("2026-11-23T18:45:00Z", "2026-11-24T04:40:00Z"),
    noCompletion("2026-11-23T18:45:00Z", "2026-11-24T04:40:00Z"),
    noSchedule("2026-11-24T04:40:00Z"),
  ]);
  // Twelve green first attempts were not asked for their jobs.
  assert.deepEqual(jobsAsked(calls), ["45242880629"]);
  // The reads after it are the three lists of red push runs, the three of the red runs a finished run started and the schedule runs' one list.
  assert.equal(calls.length, 2 + 3 + 3 + 1);
  assert.ok(
    calls.every((path) => path.startsWith(`repos/${REPO}/`)),
    calls.join("\n"),
  );
});

test("the day before: five reds oldest first, the visual lane's two among them, and no line for the fan-in job", async () => {
  const { api, calls } = github();
  const result = await run(["--since", "2026-11-22T11:00:00Z", "--until", "2026-11-23T12:00:00Z"], {
    api,
  });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(jobIds(result.stdout), [
    "137242276425",
    "137246674551",
    "137376911281",
    "137584033305",
    "137584033392",
  ]);
  const lanes = result.stdout.slice(0, 5).map((line) => line.split("\t")[1]);
  assert.deepEqual(lanes, ["vrt", "check-tests", "check-backend", "vrt", "check-tests"]);
  // A lane that never reached its tests is a line like any other.
  assert.match(result.stdout[1], /\tInstall Playwright Chromium for docs browser contracts\t/);
  assert.match(
    result.stdout[2],
    /\tRun pnpm turbo run test test:release --filter=@matchwire\/backend\t/,
  );
  assert.ok(result.stdout[5].endsWith(`— 5 red jobs${fanIn(3)}`), result.stdout[5]);
  assert.equal(result.stdout.length, 10);
  // 45033579471 failed in vrt alone, and its fan-in job, run before that job waited on vrt, was green: one line, and no red check.
  assert.deepEqual(jobsAsked(calls).sort(), [
    "45033579471",
    "45035002369",
    "45077182609",
    "45142608036",
  ]);
  // That run's three reds are two lines: the fan-in job is the one that is none.
  assert.equal(result.stdout.filter((line) => line.includes("\trun 45142608036\t")).length, 2);
  assert.deepEqual(
    result.stdout.slice(0, 5).filter((line) => FAN_IN_JOBS.has(line.split("\t")[1])),
    [],
  );
});

test("a window with no red says how many runs it read and nothing else", async () => {
  const { api, calls } = github();
  const result = await run(["--since", "2026-11-24T00:00:00Z", "--until", "2026-11-24T04:40:00Z"], {
    api,
  });
  assert.deepEqual(result, {
    status: 0,
    stdout: [
      "main-reds: read 7 ci.yml push runs on main (2026-11-24T00:00:00Z..2026-11-24T04:40:00Z) and the jobs of 0 — 0 red jobs",
      noPush("2026-11-24T00:00:00Z", "2026-11-24T04:40:00Z"),
      noCompletion("2026-11-24T00:00:00Z", "2026-11-24T04:40:00Z"),
      noSchedule("2026-11-24T04:40:00Z"),
    ],
    stderr: [],
  });
  assert.equal(calls.length, 1 + 3 + 3 + 1);
});

test("<hours> ends the window now, and without REPO gh fills the repository from the checkout", async (t) => {
  const { api, calls } = github();
  const result = await run(["24"], { api, env: {} });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.match(calls[0], /^repos\/\{owner\}\/\{repo\}\/actions\/workflows\/ci\.yml\/runs\?/);
  assert.match(calls[0], /&created=2026-11-23T04:40:00Z\.\.2026-11-24T04:40:00Z&/);
  assert.deepEqual(jobIds(result.stdout), [
    "137584033305",
    "137584033392",
    "137707341247",
    "137709901050",
    "137931912266",
  ]);
  const named = await run(["24"], {
    api: github().api,
    env: { GH_REPO: "o/r" },
  });
  assert.equal(named.status, 0);
  // With neither variable, the repository is the one the checkout's
  // harness.config.mjs names, and the checkout is the root handed in.
  const configured = mkdtempSync(join(tmpdir(), "mw-main-reds-"));
  t.after(() => rmSync(configured, { recursive: true, force: true }));
  writeFileSync(
    join(configured, HARNESS_CONFIG_FILE),
    `export default ${JSON.stringify({ repository: "c/c" })};\n`,
  );
  const consumer = github();
  const read = await run(["24"], { api: consumer.api, env: {}, root: configured });
  assert.equal(read.status, 0, read.stderr.join("\n"));
  assert.ok(consumer.calls.length > 0);
  assert.deepEqual(
    consumer.calls.filter((path) => !path.startsWith("repos/c/c/")),
    [],
  );
});

test("an unread is exit 3 with no count: the list failing, a jobs read failing, a row that is not a run or a job", async () => {
  // The ci.yml reading is the one refused here; the three readings after it,
  // which found no run, still print their own counts.
  const unread = async (api, pattern) => {
    const result = await run(
      ["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-24T04:40:00Z"],
      { api },
    );
    assert.equal(result.status, 3);
    assert.deepEqual(result.stdout, [
      noPush("2026-11-23T18:45:00Z", "2026-11-24T04:40:00Z"),
      noCompletion("2026-11-23T18:45:00Z", "2026-11-24T04:40:00Z"),
      noSchedule("2026-11-24T04:40:00Z"),
    ]);
    assert.equal(result.stderr.length, 1);
    assert.match(result.stderr[0], pattern);
    assert.match(result.stderr[0], /Report it and go on; it holds no iteration\.$/);
  };
  // Nothing answers: every reading is unread and nothing is counted.
  const dark = await run(["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-24T04:40:00Z"], {
    api: () => {
      throw new Error("gh: HTTP 502");
    },
  });
  assert.equal(dark.status, 3);
  assert.deepEqual(dark.stdout, []);
  assert.deepEqual(dark.stderr, [
    "main-reds: unread — the ci.yml runs: workflow_runs query error (gh: HTTP 502). Report it and go on; it holds no iteration.",
    "main-reds: unread — the failure push runs: workflow_runs query error (gh: HTTP 502). Report it and go on; it holds no iteration.",
    "main-reds: unread — the failure runs a finished run started: workflow_runs query error (gh: HTTP 502). Report it and go on; it holds no iteration.",
    "main-reds: unread — the schedule runs: workflow_runs query error (gh: HTTP 502). Report it and go on; it holds no iteration.",
  ]);
  // The red run's jobs are not in this GitHub: the red found nowhere is not "no red".
  await unread(
    github({ jobs: {} }).api,
    /unread — the jobs of run 45242880629: jobs query error \(no such read in the fixture: repos\/.*\)\./,
  );
  // A short page and another shape are paged-read.mjs's refusals, held in paged-read.test.mjs.
  const { api } = github();
  await unread(
    (path) =>
      RUNS_PATH.test(path) ? { total_count: 1, workflow_runs: [{ id: "45242880629" }] } : api(path),
    /the ci\.yml runs: a row is not a run\./,
  );
  await unread(
    (path) =>
      JOBS_PATH.test(path) ? { total_count: 1, jobs: [{ id: 1, name: "check-tests" }] } : api(path),
    /the jobs of run 45242880629: a row is not a job\./,
  );
});

test("a job re-run to green, a lane that timed out, a job nobody listed, the db-int job and a run still going are each a line; a cancelled lane and a red fan-in job are none", async () => {
  const runOf = (id, more) => ({
    id,
    created_at: "2026-11-24T01:00:00Z",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    head_sha: "0123456789abcdef",
    ...more,
  });
  const jobOf = (id, more) => ({
    id,
    name: "check-tests",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    started_at: "2026-11-24T01:00:10Z",
    html_url: `https://github.example/job/${id}`,
    steps: [],
    ...more,
  });
  const failed = [
    { number: 1, name: "Set up job", conclusion: "success" },
    { number: 2, name: "Unit tests", conclusion: "failure" },
  ];
  const answer = (jobs) => ({ total_count: jobs.length, jobs });
  const { api, calls } = github({
    runs: [
      runOf(4, { status: "in_progress", conclusion: null }),
      runOf(3, { conclusion: "cancelled" }),
      runOf(2, { conclusion: "failure" }),
      runOf(1, { run_attempt: 2 }),
      runOf(5),
    ],
    jobs: {
      1: answer([
        jobOf(11, { conclusion: "failure", steps: failed }),
        jobOf(12, { run_attempt: 2 }),
      ]),
      2: answer([
        jobOf(21, {
          name: "check-backend",
          conclusion: "timed_out",
          started_at: "2026-11-24T01:00:20Z",
          steps: [
            { number: 1, name: "Set up job", conclusion: "success" },
            { number: 2, name: "Backend tests", conclusion: "cancelled" },
          ],
        }),
        // No table names this job: it is a line because it is red.
        jobOf(22, {
          name: "pg18-migrate-smoke",
          conclusion: "timed_out",
          started_at: "2026-11-24T01:00:25Z",
          steps: [
            {
              number: 1,
              name: "Migrate on PostgreSQL 18",
              conclusion: "cancelled",
            },
          ],
        }),
        jobOf(23, { name: "check", conclusion: "failure", steps: failed }),
        jobOf(24, { name: "db-int", conclusion: "timed_out", steps: [] }),
      ]),
      3: answer([
        jobOf(31, {
          conclusion: "cancelled",
          steps: [{ number: 1, name: "Unit tests", conclusion: "cancelled" }],
        }),
      ]),
      4: answer([
        jobOf(41, {
          name: "check-static",
          conclusion: "failure",
          started_at: "2026-11-24T01:00:30Z",
          steps: [],
        }),
        jobOf(42, {
          status: "in_progress",
          conclusion: null,
          started_at: null,
        }),
      ]),
    },
  });
  const result = await run(["--since", "2026-11-24T00:00:00Z"], { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(
    result.stdout.slice(0, 5).map((line) => line.split("\t").slice(1, 7).join(" | ")),
    [
      "check-tests | run 1 | job 11 | attempt 1 | 012345678 | Unit tests",
      "db-int | run 2 | job 24 | attempt 1 | 012345678 | (no failed step)",
      "check-backend | run 2 | job 21 | attempt 1 | 012345678 | Backend tests",
      "pg18-migrate-smoke | run 2 | job 22 | attempt 1 | 012345678 | Migrate on PostgreSQL 18",
      "check-static | run 4 | job 41 | attempt 1 | 012345678 | (no failed step)",
    ],
  );
  assert.match(result.stdout[5], /read 5 ci\.yml push runs .* and the jobs of 4 — 5 red jobs; /);
  assert.ok(result.stdout[5].endsWith(`— 5 red jobs${fanIn(1)}`), result.stdout[5]);
  assert.equal(result.stdout.length, 10);
  assert.deepEqual(jobsAsked(calls).sort(), ["1", "2", "3", "4"]);
});

test("a fan-in job red beside a lane somebody cancelled: no line and no instruction, and the count line still says it was red", async () => {
  const job = (id, name, conclusion) => ({
    id,
    name,
    status: "completed",
    conclusion,
    run_attempt: 1,
    started_at: "2026-11-24T01:00:10Z",
    html_url: `https://github.example/job/${id}`,
    steps: [],
  });
  const { api } = github({
    runs: [
      {
        id: 1,
        created_at: "2026-11-24T01:00:00Z",
        status: "completed",
        conclusion: "failure",
        run_attempt: 1,
        head_sha: "0123456789abcdef",
      },
    ],
    jobs: {
      1: {
        total_count: 2,
        jobs: [job(11, "check-tests", "cancelled"), job(12, "check", "failure")],
      },
    },
  });
  const result = await run(["--since", "2026-11-24T00:00:00Z"], { api });
  assert.deepEqual(result, {
    status: 0,
    stdout: [
      `main-reds: read 1 ci.yml push runs on main (2026-11-24T00:00:00Z..2026-11-24T04:40:00Z) and the jobs of 1 — 0 red jobs${fanIn(1)}`,
      noPush("2026-11-24T00:00:00Z", "2026-11-24T04:40:00Z"),
      noCompletion("2026-11-24T00:00:00Z", "2026-11-24T04:40:00Z"),
      noSchedule("2026-11-24T04:40:00Z"),
    ],
    stderr: [],
  });
});

test("the night it went red: read to 2026-10-25, eval.yml#retrieval-live is a line whose newest red is the 10-24 run's golden retrieval step", async () => {
  const { api, calls } = scheduled();
  const result = await run(["--since", "2026-10-24T00:00:00Z", "--until", "2026-10-25T00:00:00Z"], {
    api,
  });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stderr, []);
  // The push readings come first, each its own count; the fixture holds no push of that day.
  assert.match(result.stdout[0], /^main-reds: read 0 ci\.yml push runs .* — 0 red jobs$/);
  assert.equal(result.stdout[1], noPush("2026-10-24T00:00:00Z", "2026-10-25T00:00:00Z"));
  assert.equal(result.stdout[2], noCompletion("2026-10-24T00:00:00Z", "2026-10-25T00:00:00Z"));
  const lines = result.stdout.slice(3);
  assert.deepEqual(lines, scheduleLines(result.stdout));
  const line = lines.find((row) => row.split("\t")[1] === "eval.yml#retrieval-live");
  assert.deepEqual(line.split("\t"), [
    "2026-10-24T07:33:23Z",
    "eval.yml#retrieval-live",
    "Golden retrieval with real embeddings (record-only)",
    // The other red of the eight days is 10-19's, which stopped in another step: one line, the newest step.
    "red runs 2",
    "https://github.com/matchwire/matchwire/actions/runs/40074594111/job/120815145682",
  ]);
  // One line per workflow file and job name, ordered by each one's newest red.
  assert.deepEqual(keys(lines), [
    "harness-tests.yml#Quality writer",
    "model-ledger.yml#ledger",
    "harness-tests.yml#Quality daily MCP",
    "harness-tests.yml#Quality diagnosis start",
    "eval.yml#eval",
    "eval.yml#retrieval-live",
    "renovate-liveness.yml#probe",
    "harness-tests.yml#Quality daily collection",
  ]);
  const times = lines.slice(0, 8).map((row) => row.split("\t")[0]);
  assert.deepEqual(times, [...times].sort());
  // Eight nights of the same red job are one line that says eight.
  assert.match(
    lines[4],
    /^2026-10-24T07:33:23Z\teval\.yml#eval\tPromptfoo live eval \(floor threshold\)\tred runs 8\t/,
  );
  // The weekly job that was red six days before the end is inside the eight days.
  assert.match(lines[1], /^2026-10-19T02:36:05Z\tmodel-ledger\.yml#ledger\t.*\tred runs 1\t/);
  assert.deepEqual(lines.slice(8), [
    "main-reds: read 93 schedule runs on main (2026-10-17T00:00:00Z..2026-10-25T00:00:00Z) and the jobs of 26 — 8 red workflow#job keys",
    "main-reds: for each workflow#job line above: if an open issue names the key, nothing; if an issue closed after the line's time names it, nothing; if an issue covers the same failure, add the key there; otherwise file one. Never re-run the job",
  ]);
  // One list, then the jobs of the 26 runs that completed without ending green: no green run was asked.
  // Before them, the ci.yml list, the three lists of red push runs and the three of the red runs a finished run started.
  assert.equal(scheduleJobsAsked(calls).length, 26);
  assert.equal(calls.length, 1 + 3 + 3 + 1 + 26);
  const asked = new Set(scheduleJobsAsked(calls));
  for (const row of SCHEDULE.runs.workflow_runs) {
    if (row.conclusion === "success") assert.equal(asked.has(String(row.id)), false);
  }
});

test("a cancelled run, a run that was all skipped and a run still going are counted as read and are no line", async () => {
  // The real ones first: the fortnight holds one cancelled harness-tests.yml run and two skipped codeql.yml runs.
  const real = SCHEDULE.runs.workflow_runs.filter(
    (row) => row.conclusion === "cancelled" || row.conclusion === "skipped",
  );
  const only = await run(["--since", "2026-10-19T12:00:00Z", "--until", "2026-10-20T00:00:00Z"], {
    api: scheduled({ scheduleRuns: real }).api,
  });
  assert.equal(only.status, 0, only.stderr.join("\n"));
  assert.deepEqual(scheduleLines(only.stdout), [
    "main-reds: read 3 schedule runs on main (2026-10-12T00:00:00Z..2026-10-20T00:00:00Z) and the jobs of 3 — 0 red workflow#job keys",
  ]);
  // A run still going is not asked for its jobs: it is neither red nor green yet.
  const going = {
    id: 7,
    path: ".github/workflows/eval.yml",
    created_at: "2026-10-19T23:50:00Z",
    status: "in_progress",
    conclusion: null,
    run_attempt: 1,
  };
  const { api, calls } = scheduled({ scheduleRuns: [going, ...real] });
  const result = await run(["--since", "2026-10-19T12:00:00Z", "--until", "2026-10-20T00:00:00Z"], {
    api,
  });
  assert.match(
    scheduleLines(result.stdout)[0],
    /read 4 schedule runs .* and the jobs of 3 — 0 red workflow#job keys$/,
  );
  assert.equal(scheduleLines(result.stdout).length, 1);
  assert.equal(scheduleJobsAsked(calls).includes("7"), false);
});

const scheduleRunOf = (id, file, more) => ({
  id,
  path: `.github/workflows/${file}`,
  created_at: "2026-10-24T05:00:00Z",
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  ...more,
});
const scheduleJobOf = (id, name, more) => ({
  id,
  name,
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  started_at: "2026-10-24T05:00:10Z",
  html_url: `https://github.example/job/${id}`,
  steps: [
    { number: 1, name: "Set up job", conclusion: "success" },
    { number: 2, name: "Do the work", conclusion: "failure" },
  ],
  ...more,
});
const answerOf = (jobs) => ({ total_count: jobs.length, jobs });

test("no table of workflows: a schedule run of a workflow nobody listed is a line, a timed-out job too, and a workflow left out is counted with its reason", async () => {
  // The whole table: a workflow joins it by a decision of its own, and an addition is an edit here.
  assert.deepEqual([...UNREAD_WORKFLOWS.keys()], ["claude-review.yml"]);
  const { api, calls } = github({
    scheduleRuns: [
      scheduleRunOf(1, "brand-new.yaml"),
      // No table member runs on a schedule today; claude-review.yml stands in to show this reading leaves out the same table.
      scheduleRunOf(2, "claude-review.yml"),
      scheduleRunOf(3, "claude-review.yml", {
        created_at: "2026-10-23T05:00:00Z",
      }),
      scheduleRunOf(4, "brand-new.yaml", {
        created_at: "2026-10-23T05:00:00Z",
      }),
    ],
    scheduleJobs: {
      1: answerOf([
        scheduleJobOf(11, "sweep"),
        scheduleJobOf(12, "slow", { conclusion: "timed_out", steps: [] }),
        scheduleJobOf(13, "stopped", { conclusion: "cancelled" }),
        scheduleJobOf(14, "left out", { conclusion: "skipped" }),
      ]),
      4: answerOf([
        scheduleJobOf(41, "sweep", {
          started_at: "2026-10-23T05:00:10Z",
          steps: [{ number: 1, name: "An older step", conclusion: "failure" }],
        }),
      ]),
    },
  });
  const result = await run(["--since", "2026-10-24T00:00:00Z", "--until", "2026-10-25T00:00:00Z"], {
    api,
  });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(scheduleLines(result.stdout), [
    "2026-10-24T05:00:10Z\tbrand-new.yaml#slow\t(no failed step)\tred runs 1\thttps://github.example/job/12",
    "2026-10-24T05:00:10Z\tbrand-new.yaml#sweep\tDo the work\tred runs 2\thttps://github.example/job/11",
    `main-reds: read 4 schedule runs on main (2026-10-17T00:00:00Z..2026-10-25T00:00:00Z) and the jobs of 2 — 2 red workflow#job keys${notRead(2, "claude-review.yml")}`,
    "main-reds: for each workflow#job line above: if an open issue names the key, nothing; if an issue closed after the line's time names it, nothing; if an issue covers the same failure, add the key there; otherwise file one. Never re-run the job",
  ]);
  // The jobs of the workflow left out were never asked for.
  assert.deepEqual(scheduleJobsAsked(calls).sort(), ["1", "4"]);
});

test("a line is its job's newest red whatever order the runs come in, counts runs and not jobs, and a run that failed with no job is a line too", async () => {
  const { api } = github({
    scheduleRuns: [
      // Oldest first, the reverse of what GitHub answers.
      scheduleRunOf(1, "nightly.yml", { created_at: "2026-10-22T05:00:00Z" }),
      scheduleRunOf(2, "nightly.yml", { created_at: "2026-10-23T05:00:00Z" }),
      scheduleRunOf(3, "broken.yml", {
        conclusion: "startup_failure",
        html_url: "https://github.example/run/3",
      }),
      scheduleRunOf(4, "broken.yml", {
        created_at: "2026-10-23T05:00:00Z",
        conclusion: "cancelled",
      }),
    ],
    scheduleJobs: {
      1: answerOf([
        scheduleJobOf(11, "sweep", {
          started_at: "2026-10-22T05:00:10Z",
          steps: [{ number: 1, name: "The older step", conclusion: "failure" }],
        }),
      ]),
      2: answerOf([
        // Two red jobs of one name in one run are one red run; one never started.
        scheduleJobOf(21, "sweep", { started_at: null }),
        scheduleJobOf(22, "sweep", { started_at: "2026-10-23T05:00:10Z" }),
      ]),
      3: answerOf([]),
      4: answerOf([]),
    },
  });
  const result = await run(["--since", "2026-10-24T00:00:00Z", "--until", "2026-10-25T00:00:00Z"], {
    api,
  });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(scheduleLines(result.stdout).slice(0, 3), [
    "2026-10-23T05:00:10Z\tnightly.yml#sweep\tDo the work\tred runs 2\thttps://github.example/job/22",
    `2026-10-24T05:00:00Z\tbroken.yml#${NO_JOB}\t(run startup_failure)\tred runs 1\thttps://github.example/run/3`,
    "main-reds: read 4 schedule runs on main (2026-10-17T00:00:00Z..2026-10-25T00:00:00Z) and the jobs of 4 — 2 red workflow#job keys",
  ]);
  // A job that never started takes its run's time.
  const lone = github({
    scheduleRuns: [scheduleRunOf(2, "nightly.yml", { created_at: "2026-10-23T05:00:00Z" })],
    scheduleJobs: {
      2: answerOf([scheduleJobOf(21, "sweep", { started_at: null })]),
    },
  });
  const alone = await run(["--since", "2026-10-24T00:00:00Z", "--until", "2026-10-25T00:00:00Z"], {
    api: lone.api,
  });
  assert.match(scheduleLines(alone.stdout)[0], /^2026-10-23T05:00:00Z\tnightly\.yml#sweep\t/);
});

test("eight days with no red job: the schedule count line alone, and no instruction", async () => {
  const green = SCHEDULE.runs.workflow_runs.filter((row) => row.conclusion === "success");
  const { api, calls } = scheduled({ scheduleRuns: green });
  const result = await run(["--since", "2026-10-24T00:00:00Z", "--until", "2026-10-25T00:00:00Z"], {
    api,
  });
  assert.deepEqual(result, {
    status: 0,
    stdout: [
      "main-reds: read 0 ci.yml push runs on main (2026-10-24T00:00:00Z..2026-10-25T00:00:00Z) and the jobs of 0 — 0 red jobs",
      noPush("2026-10-24T00:00:00Z", "2026-10-25T00:00:00Z"),
      noCompletion("2026-10-24T00:00:00Z", "2026-10-25T00:00:00Z"),
      "main-reds: read 67 schedule runs on main (2026-10-17T00:00:00Z..2026-10-25T00:00:00Z) and the jobs of 0 — 0 red workflow#job keys",
    ],
    stderr: [],
  });
  assert.equal(calls.length, 1 + 3 + 3 + 1);
});

test("the schedule reading unread is exit 3 without its count, and the readings above it are whole", async () => {
  const window = ["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-24T04:40:00Z"];
  const bad = [scheduleRunOf(1, "eval.yml", { created_at: "2026-11-23T07:00:00Z" })];
  const unread = async (api, pattern) => {
    const result = await run(window, { api });
    assert.equal(result.status, 3);
    // The ci.yml reading: its one red line, its count and its instruction;
    // then the count of the other workflows' push runs, and of the runs a finished run started.
    assert.equal(result.stdout.length, 5);
    assert.equal(result.stdout[3], noPush("2026-11-23T18:45:00Z", "2026-11-24T04:40:00Z"));
    assert.equal(result.stdout[4], noCompletion("2026-11-23T18:45:00Z", "2026-11-24T04:40:00Z"));
    assert.deepEqual(jobIds(result.stdout), ["137931912266"]);
    assert.match(result.stdout[1], /^main-reds: read 13 ci\.yml push runs .* — 1 red jobs; /);
    assert.deepEqual(scheduleLines(result.stdout), []);
    assert.equal(result.stderr.length, 1);
    assert.match(result.stderr[0], pattern);
    assert.match(result.stderr[0], /Report it and go on; it holds no iteration\.$/);
  };
  const { api } = github({
    scheduleRuns: bad,
    scheduleJobs: { 1: answerOf([scheduleJobOf(11, "eval")]) },
  });
  const whole = await run(window, { api });
  assert.equal(whole.status, 0, whole.stderr.join("\n"));
  assert.deepEqual(keys(scheduleLines(whole.stdout)), ["eval.yml#eval"]);
  await unread((path) => {
    if (SCHEDULE_RUNS_PATH.test(path)) throw new Error("gh: HTTP 502");
    return api(path);
  }, /^main-reds: unread — the schedule runs: workflow_runs query error \(gh: HTTP 502\)\./);
  // The red run's jobs are not in this GitHub: the red found nowhere is not "no red".
  await unread(
    github({ scheduleRuns: bad }).api,
    /unread — the jobs of run 1: jobs query error \(no such read in the fixture: repos\/.*\)\./,
  );
  await unread(
    (path) =>
      SCHEDULE_RUNS_PATH.test(path)
        ? { total_count: 1, workflow_runs: [{ id: 1, status: "completed" }] }
        : api(path),
    /the schedule runs: a row is not a run\./,
  );
  await unread(
    (path) =>
      SCHEDULE_JOBS_PATH.test(path)
        ? { total_count: 1, jobs: [{ id: 11, name: "eval" }] }
        : api(path),
    /the jobs of run 1: a row is not a job\./,
  );
});

test("the eight days end where the window ends, whatever its start", async () => {
  assert.equal(SCHEDULE_HOURS, 192);
  assert.deepEqual(scheduleWindow("2026-10-25T00:00:00Z"), {
    since: "2026-10-17T00:00:00Z",
    until: "2026-10-25T00:00:00Z",
  });
  const { api, calls } = scheduled();
  await run(["1"], { api, now: Date.parse("2026-10-25T00:00:00Z") });
  const listOf = (asked) => asked.find((path) => SCHEDULE_RUNS_PATH.test(path));
  assert.match(
    listOf(calls),
    /\/actions\/runs\?branch=main&event=schedule&created=2026-10-17T00:00:00Z\.\.2026-10-25T00:00:00Z&/,
  );
  const wide = scheduled();
  await run(["--since", "2026-10-01T00:00:00Z", "--until", "2026-10-25T00:00:00Z"], {
    api: wide.api,
  });
  assert.equal(listOf(wide.calls), listOf(calls));
});

const WEEK = ["--since", "2026-11-18T15:00:00Z", "--until", "2026-11-25T15:00:00Z"];
const EIGHT_DAYS = "2026-11-18T15:00:00Z..2026-11-26T15:00:00Z";
const RELEASE_DAY = "2026-11-02T03:00:00Z..2026-11-03T03:00:00Z";
const windowOf = (span) => ["--since", span.split("..")[0], "--until", span.split("..")[1]];
/** The lines from just after the line that includes `after` (and its instruction) through the line that includes `through`. */
const between = (lines, after, through) => {
  const from = lines.findIndex((line) => line.includes(after)) + 1;
  const to = lines.findIndex((line) => line.includes(through)) + 1;
  return lines.slice(lines[from]?.startsWith("main-reds: for each ") ? from + 1 : from, to);
};
/** The push reading's own lines: everything after the ci.yml reading and through its count line. */
const pushLines = (lines) =>
  between(lines, " ci.yml push runs on main ", " red push runs on main ");
/** The lines of the reading of the runs a finished run started, through its count line. */
const completionLines = (lines) =>
  between(lines, " red push runs on main ", " red runs a finished run started on main ");
const RELEASE_PLEASE_LINE = [
  "2026-11-20T21:46:52Z",
  "release.yml#release-please",
  "Run googleapis/release-please-action@45996ed1f6d02564a971a2fa1b5860e934307cf7",
  "red runs 2",
  "https://github.com/matchwire/matchwire/actions/runs/44823307115/job/136589431566",
].join("\t");
/** The red deploy of the tag v30.222.2: the job that stopped the release before production changed. */
const DEPLOY_GATE_LINE = [
  "2026-11-19T20:59:18Z",
  "deploy-prod.yml#rc-verify",
  "install the release's EE into apps/backend (the root migrate's installed arm)",
  "red runs 1",
  "https://github.com/matchwire/matchwire/actions/runs/44614053542/job/135877877028",
].join("\t");

test("the week outside ci.yml: two red runs of release.yml are one line, the newer one's job and step, the thirteen ci.yml runs are counted and not asked again, and the tag's deploy is a line by the job that stopped it", async () => {
  const { api, calls } = pushed();
  const result = await run(WEEK, { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stderr, []);
  assert.deepEqual(pushLines(result.stdout), [
    DEPLOY_GATE_LINE,
    RELEASE_PLEASE_LINE,
    pushCount("2026-11-18T15:00:00Z..2026-11-25T15:00:00Z", 16, 13, 1, 3, 2),
  ]);
  // The line is the newer red's: job 136589431566 of run 44823307115, by its own start.
  const newer = PUSH.jobs["44823307115"].jobs[0];
  assert.deepEqual([newer.id, newer.started_at], [136589431566, "2026-11-20T21:46:52Z"]);
  assert.ok(PUSH.jobs["44662121061"].jobs[0].started_at < newer.started_at);
  // Its instruction follows it, then the two readings after it; the ci.yml reading above is what it was.
  const at = result.stdout.findIndex((line) => line.includes(" red push runs on main "));
  assert.deepEqual(result.stdout.slice(at + 1), [
    KEYED_INSTRUCTION,
    noCompletion("2026-11-18T15:00:00Z", "2026-11-25T15:00:00Z"),
    noSchedule("2026-11-25T15:00:00Z"),
  ]);
  assert.equal(jobIds(result.stdout).length, 17);
  assert.equal(
    result.stdout[17],
    `main-reds: read 195 ci.yml push runs on main (2026-11-18T15:00:00Z..2026-11-25T15:00:00Z) and the jobs of 14 — 17 red jobs${fanIn(9)}`,
  );
  // What this reading asked: the three lists, one page each, whether v30.222.2 is a tag, and the
  // newest attempt of the two runs of main and of the deploy's run 44614053542.
  assert.deepEqual(pushListsAsked(calls), PUSH_RED_CONCLUSIONS);
  assert.deepEqual(
    calls.filter((path) => PUSH_RED_PATH.test(path)).map((path) => path.match(PUSH_RED_PATH)[6]),
    ["1", "1", "1"],
  );
  assert.deepEqual(scheduleJobsAsked(calls), ["44823307115", "44662121061", "44614053542"]);
  assert.deepEqual(tagsAsked(calls), ["v30.222.2"]);
  // The first reading's requests are the ones it made without this reading, and no ci.yml run is asked twice.
  assert.equal(jobsAsked(calls).length, 14);
  assert.equal(new Set(jobsAsked(calls)).size, 14);
  assert.equal(calls.length, 2 + 14 + 3 + 1 + 3 + 3 + 1);
});

test("the 23 hours after the week: no red push run on any ref, the count line alone and three requests", async () => {
  const { api, calls } = pushed({ runs: [] });
  const result = await run(["--since", "2026-11-25T15:00:00Z", "--until", "2026-11-26T14:00:00Z"], {
    api,
  });
  assert.deepEqual(result, {
    status: 0,
    stdout: [
      "main-reds: read 0 ci.yml push runs on main (2026-11-25T15:00:00Z..2026-11-26T14:00:00Z) and the jobs of 0 — 0 red jobs",
      noPush("2026-11-25T15:00:00Z", "2026-11-26T14:00:00Z"),
      noCompletion("2026-11-25T15:00:00Z", "2026-11-26T14:00:00Z"),
      noSchedule("2026-11-26T14:00:00Z"),
    ],
    stderr: [],
  });
  assert.deepEqual(pushListsAsked(calls), PUSH_RED_CONCLUSIONS);
  assert.equal(calls.length, 1 + 3 + 3 + 1);
});

test("the release day: twelve tags in a row left publish.yml red and are one line keyed without the tag's name, each tag asked for once, and the thirteen deploys that stopped at migrate are one line too", async () => {
  const { api, calls } = pushed({ runs: [] });
  const result = await run(windowOf(RELEASE_DAY), { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stderr, []);
  assert.deepEqual(pushLines(result.stdout), [
    [
      "2026-11-02T20:21:28Z",
      "release.yml#release-please",
      "Run googleapis/release-please-action@45996ed1f6d02564a971a2fa1b5860e934307cf7",
      "red runs 1",
      "https://github.com/matchwire/matchwire/actions/runs/41518448206/job/125527928482",
    ].join("\t"),
    [
      "2026-11-03T02:14:55Z",
      `publish.yml#smoke (${TAG})`,
      "The installed release leaves no unmet or missing peer",
      "red runs 12",
      "https://github.com/matchwire/matchwire/actions/runs/41564717545/job/125683909268",
    ].join("\t"),
    [
      "2026-11-03T02:54:08Z",
      "deploy-prod.yml#migrate",
      "migrate",
      "red runs 13",
      "https://github.com/matchwire/matchwire/actions/runs/41568145169/job/125697015112",
    ].join("\t"),
    pushCount(RELEASE_DAY, 28, 2, 25, 26, 3),
  ]);
  assert.equal(TAG, "<tag>");
  // The job's own name carries the tag, a different one each release; no key does.
  const names = Object.values(PUSH.jobs)
    .flatMap((answer) => answer.jobs)
    .filter((job) => job.conclusion === "failure" && job.name.startsWith("smoke"))
    .map((job) => job.name);
  assert.equal(new Set(names).size, 12);
  assert.equal(names.includes("smoke (v30.198.1)"), true);
  assert.deepEqual(
    keys(result.stdout).filter((key) => /v\d+\.\d+/.test(key)),
    [],
  );
  // Thirteen tags, one read each, though twelve of them started two red runs; v30.198.2 started a deploy only.
  assert.deepEqual(
    tagsAsked(calls).sort(),
    Object.keys(PUSH.tags).filter((tag) => tag !== "v30.222.2"),
  );
  assert.equal(tagsAsked(calls).length, 13);
  // The jobs of the twelve publish.yml runs, of release.yml's one and of the thirteen deploy-prod.yml runs.
  assert.deepEqual(
    scheduleJobsAsked(calls).sort(),
    Object.keys(PUSH.jobs)
      .filter((id) => id.startsWith("41"))
      .sort(),
  );
  assert.equal(scheduleJobsAsked(calls).length, 26);
  assert.equal(calls.length, 1 + 3 + 13 + 26 + 3 + 1);
});

const pushRunOf = (id, file, more) => ({
  id,
  path: `.github/workflows/${file}`,
  head_branch: "main",
  created_at: "2026-11-24T01:00:00Z",
  status: "completed",
  conclusion: "failure",
  html_url: `https://github.example/run/${id}`,
  ...more,
});

test("a consumer's ci.yml failure is one line by job id, even after a successful rerun", async () => {
  const infra = "matchwire/matchwire-infra";
  const ee = "matchwire/matchwire-ee";
  const at = "2026-11-24T01:00:10Z";
  const url = (repo) => `https://github.com/${repo}/actions/runs/1/job/11`;
  for (const [env, name, html_url, rerun] of [
    [{ REPO: infra, GH_REPO: REPO }, "check", url(infra), false],
    [{ GH_REPO: ee }, "check", url(ee), false],
    [{ REPO: ee }, "db-int", url(ee), false],
    [{ REPO: "matchwire/matchwire-site" }, "ci", url("matchwire/matchwire-site"), false],
    [{ REPO: "other/matchwire" }, "check", url(REPO), false],
    [{}, "check", url(infra), true],
    [{}, "check", "https://github.example/job/11", false],
  ]) {
    const row = pushRunOf(1, "ci.yml", {
      head_sha: "0123456789abcdef",
      run_attempt: rerun ? 2 : 1,
      conclusion: rerun ? "success" : "failure",
    });
    const jobs = [
      scheduleJobOf(11, name, {
        started_at: at,
        html_url,
        conclusion: rerun ? "timed_out" : "failure",
      }),
    ];
    if (rerun) {
      jobs.push(
        scheduleJobOf(12, name, {
          run_attempt: 2,
          conclusion: "success",
          started_at: "2026-11-24T02:00:10Z",
          html_url: html_url.replace("/job/11", "/job/12"),
          steps: [],
        }),
      );
    }
    for (const [hours, since] of [
      ["24", "2026-11-23T04:40:00Z"],
      ["48", "2026-11-22T04:40:00Z"],
    ]) {
      const { api, calls } = github({ runs: [row], jobs: { 1: answerOf(jobs) }, pushRuns: [row] });
      const result = await run([hours], { api, env });
      assert.equal(result.status, 0, result.stderr.join("\n"));
      const target = env.REPO ?? env.GH_REPO ?? "{owner}/{repo}";
      assert.ok(calls.every((path) => path.startsWith(`repos/${target}/`)));
      const span = `${since}..2026-11-24T04:40:00Z`;
      assert.deepEqual(
        result.stdout.filter((line) => line.includes("\t")),
        [
          [at, name, "run 1", "job 11", "attempt 1", "012345678", "Do the work", html_url].join(
            "\t",
          ),
        ],
      );
      assert.equal(
        result.stdout[1],
        `main-reds: read 1 ci.yml push runs on main (${span}) and the jobs of 1 — 1 red jobs`,
      );
      const listed = rerun ? 0 : 1;
      assert.equal(result.stdout[3], pushCount(span, listed, listed, 0, 0, 0));
    }
  }
});

test("no table of push workflows: a workflow nobody listed is a line, a timed-out job and a run that could not start too, and the workflow left out is counted with its reason", async () => {
  const { api, calls } = github({
    runs: [],
    pushRuns: [
      pushRunOf(1, "brand-new.yaml"),
      pushRunOf(2, "slow.yml", { conclusion: "timed_out" }),
      pushRunOf(3, "broken.yml", { conclusion: "startup_failure" }),
      // No table member runs on a push to main today; claude-review.yml stands in to show this reading leaves out the same table.
      pushRunOf(4, "claude-review.yml"),
      pushRunOf(5, "ci.yml"),
      // Outside the window, and a conclusion no list asks for: neither is listed.
      pushRunOf(6, "brand-new.yaml", { created_at: "2026-11-23T23:59:59Z" }),
      pushRunOf(7, "brand-new.yaml", { conclusion: "cancelled" }),
    ],
    pushJobs: {
      1: answerOf([
        scheduleJobOf(11, "build", { started_at: "2026-11-24T01:00:10Z" }),
        scheduleJobOf(12, "stopped", { conclusion: "cancelled" }),
        scheduleJobOf(13, "fine", { conclusion: "success" }),
      ]),
      2: answerOf([
        scheduleJobOf(21, "crawl", {
          conclusion: "timed_out",
          started_at: "2026-11-24T01:00:20Z",
          steps: [],
        }),
      ]),
      3: answerOf([]),
    },
  });
  const result = await run(["--since", "2026-11-24T00:00:00Z"], { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(pushLines(result.stdout), [
    `2026-11-24T01:00:00Z\tbroken.yml#${NO_JOB}\t(run startup_failure)\tred runs 1\thttps://github.example/run/3`,
    "2026-11-24T01:00:10Z\tbrand-new.yaml#build\tDo the work\tred runs 1\thttps://github.example/job/11",
    "2026-11-24T01:00:20Z\tslow.yml#crawl\t(no failed step)\tred runs 1\thttps://github.example/job/21",
    pushCount(
      "2026-11-24T00:00:00Z..2026-11-24T04:40:00Z",
      5,
      1,
      0,
      3,
      3,
      notRead(1, "claude-review.yml"),
    ),
  ]);
  // The jobs of ci.yml's run and of the workflow left out were never asked for here.
  assert.deepEqual(scheduleJobsAsked(calls).sort(), ["1", "2", "3"]);
  assert.deepEqual(jobsAsked(calls), []);
});

test("a red that stands push after push is one line: the newest job, and the number of red runs", async () => {
  const { api } = github({
    runs: [],
    pushRuns: [
      // Oldest first, the reverse of what GitHub answers.
      pushRunOf(1, "release.yml", { created_at: "2026-11-24T01:00:00Z" }),
      pushRunOf(2, "release.yml", { created_at: "2026-11-24T02:00:00Z" }),
      pushRunOf(3, "release.yml", { created_at: "2026-11-24T03:00:00Z" }),
    ],
    pushJobs: {
      1: answerOf([
        scheduleJobOf(11, "tag", {
          started_at: "2026-11-24T01:00:10Z",
          steps: [{ number: 1, name: "The older step", conclusion: "failure" }],
        }),
      ]),
      2: answerOf([scheduleJobOf(21, "tag", { started_at: "2026-11-24T02:00:10Z" })]),
      3: answerOf([scheduleJobOf(31, "tag", { started_at: "2026-11-24T03:00:10Z" })]),
    },
  });
  const result = await run(["--since", "2026-11-24T00:00:00Z"], { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stdout.slice(1, 3), [
    "2026-11-24T03:00:10Z\trelease.yml#tag\tDo the work\tred runs 3\thttps://github.example/job/31",
    pushCount("2026-11-24T00:00:00Z..2026-11-24T04:40:00Z", 3, 0, 0, 3, 1),
  ]);
});

test("a ref that is not main is read only when it is a tag: a branch, a name that only begins a tag's, and a run with no ref are counted and are no line, and a tag with two red runs is asked about once", async () => {
  const { api, calls } = github({
    runs: [],
    pushRuns: [
      pushRunOf(1, "ship.yml", { head_branch: "v1.2.3" }),
      pushRunOf(2, "ship.yml", { head_branch: "v1.2.3", created_at: "2026-11-24T02:00:00Z" }),
      pushRunOf(3, "ship.yml", { head_branch: "feature/x" }),
      pushRunOf(4, "ship.yml", { head_branch: null }),
      pushRunOf(5, "ship.yml", { head_branch: "v1.2" }),
      // A workflow of the table is counted before its ref is looked at: no read of `v9`.
      pushRunOf(6, "claude-review.yml", { head_branch: "v9" }),
      // ci.yml away from main is not the first reading's, and its branch is no tag.
      pushRunOf(7, "ci.yml", { head_branch: "feature/x" }),
      // A name is asked for as a path: its `#` and its space are escaped, its `/` is kept.
      pushRunOf(8, "ship.yml", { head_branch: "rel/1.0#a b" }),
    ],
    pushJobs: {
      1: answerOf([
        scheduleJobOf(11, "publish (v1.2.3)", { started_at: "2026-11-24T01:00:10Z" }),
        scheduleJobOf(12, "smoke", { started_at: "2026-11-24T01:00:20Z" }),
      ]),
      2: answerOf([scheduleJobOf(21, "publish (v1.2.3)", { started_at: "2026-11-24T02:00:10Z" })]),
    },
    tags: {
      // GitHub answers every tag the name begins: the tag itself, and for `v1.2` only longer ones.
      "v1.2.3": [{ ref: "refs/tags/v1.2.3" }, { ref: "refs/tags/v1.2.30" }],
      "v1.2": [{ ref: "refs/tags/v1.2.3" }, { ref: "refs/tags/v1.2.30" }],
      "feature/x": [],
      "rel/1.0#a b": [],
    },
  });
  const result = await run(["--since", "2026-11-24T00:00:00Z"], { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(pushLines(result.stdout), [
    "2026-11-24T01:00:20Z\tship.yml#smoke\tDo the work\tred runs 1\thttps://github.example/job/12",
    `2026-11-24T02:00:10Z\tship.yml#publish (${TAG})\tDo the work\tred runs 2\thttps://github.example/job/21`,
    pushCount(
      "2026-11-24T00:00:00Z..2026-11-24T04:40:00Z",
      8,
      0,
      2,
      2,
      2,
      `${notRead(1, "claude-review.yml")}; 5 of them on a ref that is neither main nor a tag, not read`,
    ),
  ]);
  assert.deepEqual(tagsAsked(calls), ["v1.2.3", "feature/x", "v1.2", "rel/1.0%23a%20b"]);
  assert.deepEqual(scheduleJobsAsked(calls), ["1", "2"]);
});

/**
 * One keyed reading refused in every way a list or a jobs read can be, each
 * time with the other three readings whole. `more` holds one red run of the
 * reading under test, `is` picks its list of one conclusion out of the paths.
 */
async function refusedReading({ more, listPath, what, lines }) {
  const window = ["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-24T04:40:00Z"];
  const { api } = github(more);
  const whole = await run(window, { api });
  assert.equal(whole.status, 0, whole.stderr.join("\n"));
  const [from, to] = lines(whole.stdout);
  const unread = async (refusing, pattern) => {
    const result = await run(window, { api: refusing });
    assert.equal(result.status, 3);
    // Every line of the other three readings, as they are without the refusal.
    assert.deepEqual(result.stdout, [...whole.stdout.slice(0, from), ...whole.stdout.slice(to)]);
    assert.equal(result.stderr.length, 1);
    assert.match(result.stderr[0], pattern);
    assert.match(result.stderr[0], /Report it and go on; it holds no iteration\.$/);
  };
  const listOf = (conclusion) => (path) => path.match(listPath)?.[4] === conclusion;
  // Any one of the three lists refused is the whole reading unread, the last as much as the first.
  for (const conclusion of PUSH_RED_CONCLUSIONS) {
    const is = listOf(conclusion);
    await unread(
      (path) => {
        if (is(path)) throw new Error("gh: HTTP 502");
        return api(path);
      },
      new RegExp(
        `^main-reds: unread — the ${conclusion} ${what}: workflow_runs query error \\(gh: HTTP 502\\)\\.`,
      ),
    );
    await unread(
      (path) => (is(path) ? { ...api(path), total_count: 101 } : api(path)),
      new RegExp(`the ${conclusion} ${what}: fetched \\d workflow_runs, API total_count=101\\.`),
    );
    await unread(
      (path) => (is(path) ? [] : api(path)),
      new RegExp(`the ${conclusion} ${what}: malformed workflow_runs payload\\.`),
    );
    await unread(
      (path) =>
        is(path) ? { total_count: 1, workflow_runs: [{ id: 1, status: "completed" }] } : api(path),
      new RegExp(`the ${conclusion} ${what}: a row is not a run\\.`),
    );
    // A list that ignored its filter answers runs of another conclusion.
    await unread(
      (path) =>
        is(path)
          ? {
              total_count: 1,
              workflow_runs: [pushRunOf(9, "llms.yml", { conclusion: "success" })],
            }
          : api(path),
      new RegExp(`the ${conclusion} ${what}: a row is not a ${conclusion} run\\.`),
    );
  }
  await unread(
    (path) =>
      path.includes("/runs/1/jobs?")
        ? { total_count: 1, jobs: [{ id: 11, name: "tag" }] }
        : api(path),
    /the jobs of run 1: a row is not a job\./,
  );
  return { whole, unread, api };
}

const BESIDE = {
  scheduleRuns: [scheduleRunOf(2, "eval.yml", { created_at: "2026-11-23T07:00:00Z" })],
  scheduleJobs: { 2: answerOf([scheduleJobOf(21, "eval")]) },
};
const NO_SUCH_JOBS =
  /unread — the jobs of run 1: jobs query error \(no such read in the fixture: repos\/.*\)\./;

test("the other workflows' push reading unread is exit 3 without its count, and the readings before and after it are whole", async () => {
  const more = {
    ...BESIDE,
    pushRuns: [pushRunOf(1, "release.yml", { head_branch: "v1.2.3" })],
    pushJobs: { 1: answerOf([scheduleJobOf(11, "tag")]) },
    tags: { "v1.2.3": [{ ref: "refs/tags/v1.2.3" }] },
  };
  const { whole, unread, api } = await refusedReading({
    more,
    listPath: PUSH_RED_PATH,
    what: "push runs",
    lines: () => [3, 6],
  });
  assert.deepEqual(keys(whole.stdout.slice(3)), ["release.yml#tag", "eval.yml#eval"]);
  assert.equal(whole.stdout.length, 3 + 3 + 1 + 3);
  // The red run's jobs unread: the red found nowhere is not "no red".
  await unread(github({ ...more, pushJobs: {} }).api, NO_SUCH_JOBS);
  // A row that does not say its ref at all is not a push run.
  await unread(
    (path) =>
      PUSH_RED_PATH.test(path) && path.includes("status=failure")
        ? {
            total_count: 1,
            workflow_runs: [{ ...pushRunOf(1, "release.yml"), head_branch: undefined }],
          }
        : api(path),
    /the failure push runs: a row is not a run\./,
  );
  // Whether the ref is a tag unread: the run is neither read nor counted as some branch's.
  await unread(
    github({ ...more, tags: {} }).api,
    /^main-reds: unread — whether v1\.2\.3 is a tag: no such read in the fixture: repos\/.*\/git\/matching-refs\/tags\/v1\.2\.3\./,
  );
  for (const answer of [{ message: "Not Found" }, [{ sha: "0123" }], null]) {
    await unread(
      (path) => (TAG_PATH.test(path) ? answer : api(path)),
      /whether v1\.2\.3 is a tag: not a list of refs\./,
    );
  }
});

const completionRunOf = (id, file, more) => {
  const { head_branch: _none, ...row } = pushRunOf(id, file, more);
  return row;
};

test("the eight days of runs a finished run started: 23 red runs of four workflows are three lines, each from its workflow's newest red run alone, and the eight failed-closed reviews are counted and not read", async () => {
  const [span, lists] = Object.entries(COMPLETION.lists)[0];
  assert.equal(span, EIGHT_DAYS);
  assert.deepEqual(Object.keys(lists), PUSH_RED_CONCLUSIONS);
  assert.deepEqual(
    Object.values(lists).map((answer) => [answer.total_count, answer.workflow_runs.length]),
    [
      [23, 23],
      [0, 0],
      [0, 0],
    ],
  );
  const filesOf = (file) => lists.failure.workflow_runs.filter((row) => workflowFile(row) === file);
  assert.deepEqual(
    ["automerge.yml", "claude-review.yml", "release.yml", "renovate-ai-fix.yml"].map(
      (file) => filesOf(file).length,
    ),
    [6, 8, 1, 8],
  );
  // The fixture holds the jobs of each read workflow's newest red run, and of no other run.
  const newestOf = (file) =>
    String(filesOf(file).reduce((a, b) => (a.created_at > b.created_at ? a : b)).id);
  const asked = ["release.yml", "automerge.yml", "renovate-ai-fix.yml"].map(newestOf);
  assert.deepEqual(asked, ["45651563754", "45648869231", "45606288258"]);
  assert.deepEqual(Object.keys(COMPLETION.jobs).sort(), [...asked].sort());

  const { api, calls } = pushed({
    runs: [],
    completionLists: COMPLETION.lists,
    completionJobs: COMPLETION.jobs,
  });
  const result = await run(windowOf(EIGHT_DAYS), { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(result.stderr, []);
  assert.deepEqual(result.stdout, [
    `main-reds: read 0 ci.yml push runs on main (${EIGHT_DAYS}) and the jobs of 0 — 0 red jobs`,
    // The push reading of the eight days is the week's: the tag's deploy and release.yml, a line each.
    DEPLOY_GATE_LINE,
    RELEASE_PLEASE_LINE,
    pushCount(EIGHT_DAYS, 16, 13, 1, 3, 2),
    KEYED_INSTRUCTION,
    [
      "2026-11-25T11:38:25Z",
      "renovate-ai-fix.yml#draft",
      "Draft a fix as the model author, or leave a needs-human comment saying why not",
      "red runs 8",
      "https://github.com/matchwire/matchwire/actions/runs/45606288258/job/139177880316",
    ].join("\t"),
    [
      "2026-11-25T15:49:31Z",
      "automerge.yml#automerge",
      "Merge PRs approved by Claude review with green checks",
      "red runs 6",
      "https://github.com/matchwire/matchwire/actions/runs/45648869231/job/139327915589",
    ].join("\t"),
    [
      "2026-11-25T16:10:40Z",
      "release.yml#pull-request",
      "Run googleapis/release-please-action@45996ed1f6d02564a971a2fa1b5860e934307cf7",
      "red runs 1",
      "https://github.com/matchwire/matchwire/actions/runs/45651563754/job/139337136915",
    ].join("\t"),
    completionCount(EIGHT_DAYS, 23, 4, 3, 3, notRead(8, "claude-review.yml")),
    KEYED_INSTRUCTION,
    noSchedule("2026-11-26T15:00:00Z"),
  ]);
  assert.equal(completionLines(result.stdout).length, 4);
  // What this reading asked: its three lists, one page each, and three runs' jobs — 20 other red runs were asked for nothing.
  assert.deepEqual(completionListsAsked(calls), PUSH_RED_CONCLUSIONS);
  assert.deepEqual(
    calls
      .filter((path) => COMPLETION_RED_PATH.test(path))
      .map((path) => path.match(COMPLETION_RED_PATH)[6]),
    ["1", "1", "1"],
  );
  assert.deepEqual(scheduleJobsAsked(calls), [
    "44823307115",
    "44662121061",
    "44614053542",
    ...asked,
  ]);
  assert.deepEqual(tagsAsked(calls), ["v30.222.2"]);
  assert.equal(calls.length, 1 + 3 + 1 + 3 + 3 + 3 + 1);
});

test("no table of workflows a finished run starts: one nobody listed is a line from its newest red run and says how many were red, a timed-out job and a run that could not start too, and a workflow left out is counted with its reason", async () => {
  const { api, calls } = github({
    runs: [],
    completionRuns: [
      // Not in GitHub's order: the newest is found by its time, and of two created in one second, by the larger id.
      completionRunOf(1, "brand-new.yaml", { created_at: "2026-11-24T03:00:00Z" }),
      completionRunOf(2, "brand-new.yaml", { created_at: "2026-11-24T03:00:00Z" }),
      completionRunOf(3, "brand-new.yaml", { created_at: "2026-11-24T02:00:00Z" }),
      completionRunOf(4, "slow.yml", { conclusion: "timed_out" }),
      completionRunOf(5, "broken.yml", { conclusion: "startup_failure" }),
      completionRunOf(6, "claude-review.yml"),
      completionRunOf(7, "claude-review.yml", { created_at: "2026-11-24T02:00:00Z" }),
      // Outside the window, and a conclusion no list asks for: neither is listed.
      completionRunOf(8, "brand-new.yaml", { created_at: "2026-11-23T23:59:59Z" }),
      completionRunOf(9, "brand-new.yaml", { conclusion: "cancelled" }),
    ],
    // Runs 1 and 3 hold no jobs here: asking for them would be an unread.
    completionJobs: {
      2: answerOf([
        scheduleJobOf(21, "build", { started_at: "2026-11-24T03:00:10Z" }),
        scheduleJobOf(22, "stopped", { conclusion: "cancelled" }),
      ]),
      4: answerOf([
        scheduleJobOf(41, "crawl", {
          conclusion: "timed_out",
          started_at: "2026-11-24T01:00:20Z",
          steps: [],
        }),
      ]),
      5: answerOf([]),
    },
  });
  const result = await run(["--since", "2026-11-24T00:00:00Z"], { api });
  assert.equal(result.status, 0, result.stderr.join("\n"));
  assert.deepEqual(completionLines(result.stdout), [
    `2026-11-24T01:00:00Z\tbroken.yml#${NO_JOB}\t(run startup_failure)\tred runs 1\thttps://github.example/run/5`,
    "2026-11-24T01:00:20Z\tslow.yml#crawl\t(no failed step)\tred runs 1\thttps://github.example/job/41",
    "2026-11-24T03:00:10Z\tbrand-new.yaml#build\tDo the work\tred runs 3\thttps://github.example/job/21",
    completionCount(
      "2026-11-24T00:00:00Z..2026-11-24T04:40:00Z",
      7,
      4,
      3,
      3,
      notRead(2, "claude-review.yml"),
    ),
  ]);
  assert.equal(result.stdout.at(-2), KEYED_INSTRUCTION);
  assert.deepEqual(scheduleJobsAsked(calls).sort(), ["2", "4", "5"]);
  assert.deepEqual(completionListsAsked(calls), PUSH_RED_CONCLUSIONS);
  // Asked of main alone, by the event a finished run starts a run with.
  assert.ok(
    calls
      .filter((path) => COMPLETION_RED_PATH.test(path))
      .every((path) => path.includes("/actions/runs?branch=main&event=workflow_run&created=")),
  );
});

test("the reading of the runs a finished run started unread is exit 3 without its count, and the readings before and after it are whole", async () => {
  const more = {
    ...BESIDE,
    pushRuns: [pushRunOf(3, "release.yml")],
    pushJobs: { 3: answerOf([scheduleJobOf(31, "tag")]) },
    completionRuns: [completionRunOf(1, "release.yml")],
    completionJobs: { 1: answerOf([scheduleJobOf(11, "pull-request")]) },
  };
  const { whole, unread } = await refusedReading({
    more,
    listPath: COMPLETION_RED_PATH,
    what: "runs a finished run started",
    lines: () => [6, 9],
  });
  assert.deepEqual(keys(whole.stdout.slice(3)), [
    "release.yml#tag",
    "release.yml#pull-request",
    "eval.yml#eval",
  ]);
  assert.equal(whole.stdout.length, 3 + 3 + 3 + 3);
  // The red run's jobs unread: the red found nowhere is not "no red".
  await unread(github({ ...more, completionJobs: {} }).api, NO_SUCH_JOBS);
});

test("the pure pieces: which runs are asked, which jobs are red, and one line's eight fields", () => {
  const green = { status: "completed", conclusion: "success", run_attempt: 1 };
  assert.equal(needsJobs(green), false);
  for (const other of [
    { run_attempt: 2 },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { status: "queued", conclusion: null },
  ]) {
    assert.equal(needsJobs({ ...green, ...other }), true, JSON.stringify(other));
  }
  const landing = FIXTURE.runs.workflow_runs.find((row) => row.id === 45242880629);
  const reds = redJobs(landing, FIXTURE.jobs["45242880629"].jobs);
  assert.deepEqual(
    reds.map((red) => red.jobId),
    [137931912266],
  );
  assert.equal(lineOf(reds[0]).split("\t").length, 8);
  // The job left out is this one name and no other; a name beside it is read,
  // `db-int` among them, the one job that runs the integration suites.
  assert.deepEqual([...FAN_IN_JOBS.keys()], ["check"]);
  const fanInJob = FIXTURE.jobs["45242880629"].jobs.find((job) => job.name === "check");
  assert.equal(fanInJob.conclusion, "failure");
  assert.deepEqual(redJobs(landing, [fanInJob]), []);
  assert.deepEqual(
    redJobs(landing, [
      { ...fanInJob, name: "checks" },
      { ...fanInJob, name: "db-int-db (2)" },
      { ...fanInJob, name: "db-int" },
    ]).map((red) => red.lane),
    ["checks", "db-int-db (2)", "db-int"],
  );
  // The schedule pieces: the file of a path, which runs are asked, and one line's five fields.
  assert.equal(workflowFile({ path: ".github/workflows/eval.yml" }), "eval.yml");
  assert.equal(workflowFile({ path: ".github/workflows/eval.yml@refs/heads/main" }), "eval.yml");
  const done = { status: "completed", conclusion: "failure" };
  assert.equal(scheduleNeedsJobs(done), true);
  assert.equal(scheduleNeedsJobs({ ...done, conclusion: "cancelled" }), true);
  assert.equal(scheduleNeedsJobs({ ...done, conclusion: "success" }), false);
  assert.equal(scheduleNeedsJobs({ status: "in_progress", conclusion: null }), false);
  assert.equal(
    scheduleLineOf({
      at: "T",
      key: "a.yml#b",
      step: "s",
      redRuns: 3,
      url: "u",
    }),
    "T\ta.yml#b\ts\tred runs 3\tu",
  );
});

test("the arguments name one window or none: usage is exit 2 before any read", async () => {
  const now = Date.parse("2026-11-24T04:40:00Z");
  assert.deepEqual(parseWindow(["1"], now), {
    since: "2026-11-24T03:40:00Z",
    until: "2026-11-24T04:40:00Z",
  });
  assert.deepEqual(parseWindow([String(MAX_HOURS)], now)?.since, "2026-11-17T04:40:00Z");
  assert.deepEqual(parseWindow(["--since", "2026-11-23T18:45:00Z"], now), {
    since: "2026-11-23T18:45:00Z",
    until: "2026-11-24T04:40:00Z",
  });
  const refused = [
    [],
    ["0"],
    [String(MAX_HOURS + 1)],
    ["24h"],
    ["24", "extra"],
    ["--until", "2026-11-24T04:40:00Z"],
    ["--since"],
    ["--since", "2026-11-23"],
    ["--since", "2026-11-23T18:45:00+09:00"],
    ["--since", "2026-02-30T00:00:00Z"],
    ["--since", "2026-13-01T00:00:00Z"],
    ["--since", "2026-11-23T25:00:00Z"],
    ["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-23T18:61:00Z"],
    ["--since", "2026-11-23T18:45:00Z", "--until"],
    ["--since", "2026-11-23T18:45:00Z", "--to", "2026-11-24T04:40:00Z"],
    ["--since", "2026-11-24T04:40:00Z", "--until", "2026-11-24T04:40:00Z"],
    ["--since", "2026-11-23T18:45:00Z", "--until", "2026-11-24T04:40:00Z", "more"],
    ["--since", "2026-11-25T00:00:00Z"],
  ];
  for (const argv of refused) {
    assert.equal(parseWindow(argv, now), null, argv.join(" "));
    const { api, calls } = github();
    assert.deepEqual(
      await run(argv, { api }),
      { status: 2, stdout: [], stderr: [USAGE] },
      argv.join(" "),
    );
    assert.deepEqual(calls, []);
  }
});
