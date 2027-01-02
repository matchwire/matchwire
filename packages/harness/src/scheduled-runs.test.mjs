// The scheduled runs' mark and its reading (docs/decisions/0271): `judge` over
// a variable's value and the config's entries, `record` against a stand-in for
// `gh api` that keeps one variable and one workflow's runs, and the command
// spawned from a root with a config. `plan` gets a made-up home per state:
// the accounts it reads are folders built here, with made-up identifiers,
// and a stand-in for `gh api` that fails the case if it is asked anything.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { HARNESS_CONFIG_FILE, schedulesOf } from "./harness-config.mjs";
import {
  CLOCK_SKEW_MS,
  EXIT,
  judge,
  FILING_WORKFLOW,
  LANE_STALE_HOURS,
  LANE_WORKFLOW,
  main,
  openAccountOf,
  plan,
  readAccountStores,
  VARIABLE,
} from "./scheduled-runs.mjs";

const SCRIPT = fileURLToPath(new URL("./scheduled-runs.mjs", import.meta.url));
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-10T06:00:00.000Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
const ID = "sweep-renovate-prs";
// The name the application shows for that run's task under every account.
const TITLE = "Review updates";
// The one run these cases define: the config's defaults hold no entry, so the
// schedule is written here — `ONE` as `judge` and `plan` take it, `WRITTEN`
// as a root's config file spells it.
const ONE = {
  taskPrefix: "mw-",
  entries: {
    [ID]: { prompt: `/${ID}`, cron: "0 7 * * *", staleAfterHours: 48, title: TITLE },
  },
};
const WRITTEN = { entries: { [ID]: { cron: "0 7 * * *", title: TITLE } } };
const two = {
  taskPrefix: "mw-ee-",
  entries: {
    [ID]: { prompt: `/${ID}`, cron: "20 7 * * *", staleAfterHours: 48, title: TITLE },
    "sweep-sentry-issues": {
      prompt: "/sweep-sentry-issues",
      cron: "0 9 * * 1",
      staleAfterHours: 200,
      title: "Review reports",
    },
  },
};
// One skill under two definitions, neither named after it: each carries its
// own arguments, and the name the run records under.
const LOOP_DAY =
  "/loop-issues https://github.com/acme/app/labels/nightly --autonomous --scheduled-run loop-day";
const LOOP_NIGHT = "/loop-issues --max-units 1 --scheduled-run loop-night";
const DAY = "Day loop";
const NIGHT = "Night loop";
const loops = {
  taskPrefix: "mw-",
  entries: {
    "loop-day": { prompt: LOOP_DAY, cron: "0 9 * * *", staleAfterHours: 48, title: DAY },
    "loop-night": { prompt: LOOP_NIGHT, cron: "0 21 * * *", staleAfterHours: 48, title: NIGHT },
  },
};
const verdict = (marks, schedules = ONE, now = NOW) =>
  judge({ raw: typeof marks === "string" ? marks : JSON.stringify(marks), schedules, now });

/** A root whose config writes `schedules` out — the one run unless a case hands its own. */
const rootWith = (t, schedules = WRITTEN) => {
  const dir = mkdtempSync(join(tmpdir(), "mw-scheduled-runs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, HARNESS_CONFIG_FILE),
    `export default ${JSON.stringify({ schedules })};\n`,
  );
  return dir;
};

/**
 * `gh api` over one variable and two workflows' successful runs. `value`
 * undefined is a variable that does not exist, `filingRuns` undefined a
 * repository without that workflow; `calls` keeps every argv.
 */
function github({ value, laneRuns = [{ updated_at: ago(HOUR) }], filingRuns, fail = {} } = {}) {
  const state = { value, calls: [] };
  const ok = (body) => ({ status: 0, stdout: JSON.stringify(body), stderr: "" });
  const no = (stderr) => ({ status: 1, stdout: "", stderr });
  const api = (args) => {
    state.calls.push(args);
    const method = args[0] === "-X" ? args[1] : "GET";
    const path = args[0] === "-X" ? args[2] : args[0];
    const field = (name) =>
      args
        .find((arg, index) => args[index - 1] === "-f" && arg.startsWith(`${name}=`))
        ?.slice(name.length + 1);
    if (fail[method] !== undefined && !path.includes("/workflows/")) return no(fail[method]);
    if (path === `repos/o/r/actions/variables/${VARIABLE}` && method === "GET") {
      return state.value === undefined
        ? no("gh: Not Found (HTTP 404)\n")
        : ok({ name: VARIABLE, value: state.value });
    }
    if (path === `repos/o/r/actions/variables/${VARIABLE}` && method === "PATCH") {
      assert.notEqual(state.value, undefined, "PATCH of a variable that does not exist");
      state.value = field("value");
      return ok({});
    }
    if (path === "repos/o/r/actions/variables" && method === "POST") {
      assert.equal(state.value, undefined, "POST of a variable that exists");
      assert.equal(field("name"), VARIABLE);
      state.value = field("value");
      return ok({});
    }
    if (path === `repos/o/r/actions/workflows/${LANE_WORKFLOW}/runs?status=success&per_page=1`) {
      if (fail.lane !== undefined) return no(fail.lane);
      return ok({ workflow_runs: laneRuns });
    }
    if (path === `repos/o/r/actions/workflows/${FILING_WORKFLOW}/runs?status=success&per_page=1`) {
      return filingRuns === undefined
        ? no("gh: Not Found (HTTP 404)\n")
        : ok({ workflow_runs: filingRuns });
    }
    throw new Error(`unexpected gh api ${args.join(" ")}`);
  };
  return { api, state };
}

const run = async (t, argv, { schedules, env = { REPO: "o/r" }, now = NOW, ...hub } = {}) => {
  const { api, state } = github(hub);
  const out = [];
  const err = [];
  const code = await main(argv, {
    api,
    now,
    env,
    root: rootWith(t, schedules),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err, state };
};

test("judge: a fresh mark is green, a mark exactly at the limit is green, and one past it is red naming the id, the mark, the age, the task and the skill", () => {
  assert.deepEqual(verdict({ [ID]: ago(HOUR) }), {
    code: EXIT.green,
    lines: [`scheduled-runs: ok ${ID} — last start ${ago(HOUR)}, 1.0 h ago (limit 48 h)`],
  });
  assert.equal(verdict({ [ID]: ago(48 * HOUR) }).code, EXIT.green);
  const stale = verdict({ [ID]: ago(48 * HOUR + 1) });
  assert.equal(stale.code, EXIT.red);
  assert.equal(stale.lines.length, 1);
  assert.match(stale.lines[0], new RegExp(`^scheduled-runs: RED ${ID} — last start `));
  assert.ok(stale.lines[0].includes(ago(48 * HOUR + 1)), stale.lines[0]);
  assert.match(stale.lines[0], /48\.0 h ago \(limit 48 h\)/);
  // The task is named as the maintainer finds it on the screen, and by its id.
  assert.ok(
    stale.lines[0].includes(
      `scheduled task mw-sweep-renovate-prs, shown as "${TITLE}", on the maintainer's machine`,
    ),
    stale.lines[0],
  );
  assert.match(
    stale.lines[0],
    /sweep-renovate-prs skill \(does it still start with `record sweep-renovate-prs`\)/,
  );
  const older = verdict({ [ID]: ago(49 * HOUR) });
  assert.equal(older.code, EXIT.red);
  assert.match(older.lines[0], /49\.0 h ago/);
  // A definition named otherwise than its skill: the red names the skill its
  // prompt starts, and the argument that hands the skill the definition's name.
  const unnamed = verdict({ "loop-night": ago(HOUR) }, loops);
  assert.equal(unnamed.code, EXIT.red);
  assert.equal(
    unnamed.lines[0],
    `scheduled-runs: RED loop-day — no start is recorded in ${VARIABLE}. Look at the scheduled task mw-loop-day, shown as "${DAY}", on the maintainer's machine (is it registered under the account that is open, is its application open), and at this repository's loop-issues skill (does the prompt carry \`--scheduled-run loop-day\`, and does it still start with \`record loop-day\`).`,
  );
  assert.match(unnamed.lines[1], /^scheduled-runs: ok loop-night — /);
});

test("judge: an id with no mark is red, and so is every entry under an unset, blank or empty variable", () => {
  for (const raw of [undefined, "", "  \n", "{}"]) {
    const { code, lines } = judge({ raw, schedules: ONE, now: NOW });
    assert.equal(code, EXIT.red, JSON.stringify(raw));
    assert.match(lines[0], new RegExp(`RED ${ID} — no start is recorded in ${VARIABLE}`));
    assert.match(lines[0], /scheduled task mw-sweep-renovate-prs/);
  }
  // Each entry is judged by its own limit and named with the consumer's prefix.
  const mixed = verdict({ "sweep-sentry-issues": ago(100 * HOUR) }, two);
  assert.equal(mixed.code, EXIT.red);
  assert.match(
    mixed.lines[0],
    /RED sweep-renovate-prs — no start .* scheduled task mw-ee-sweep-renovate-prs/,
  );
  assert.match(mixed.lines[1], /ok sweep-sentry-issues — .* 100\.0 h ago \(limit 200 h\)/);
  assert.equal(
    verdict({ [ID]: ago(HOUR), "sweep-sentry-issues": ago(HOUR) }, two).code,
    EXIT.green,
  );
});

test("judge: no entry is green whatever the variable holds, and a mark of an id the config does not define is counted, not read", () => {
  const none = { taskPrefix: "mw-", entries: {} };
  for (const raw of [undefined, "not json", JSON.stringify({ [ID]: "yesterday" })]) {
    assert.deepEqual(judge({ raw, schedules: none, now: NOW }), {
      code: EXIT.green,
      lines: ["scheduled-runs: no scheduled run to judge"],
    });
  }
  const extra = verdict({ [ID]: ago(HOUR), retired: "never a time", other: ago(900 * HOUR) });
  assert.equal(extra.code, EXIT.green);
  assert.equal(
    extra.lines.at(-1),
    "scheduled-runs: 2 recorded id(s) the config does not define, not read",
  );
});

test("judge: a value that is no JSON object, a mark that is no UTC instant and a mark in the future are refused, never judged", async (t) => {
  const refused = async (raw, pattern) => {
    const { code, out, err } = await run(t, ["judge"], { env: { [VARIABLE]: raw } });
    assert.equal(code, EXIT.refused, raw);
    assert.deepEqual(out, [], raw);
    assert.match(err.join("\n"), pattern, raw);
  };
  await refused("{", /^scheduled-runs: refused — MW_SCHEDULED_RUNS is not JSON/);
  await refused("[]", /MW_SCHEDULED_RUNS is not a JSON object/);
  await refused('"2026-12-10T05:00:00Z"', /is not a JSON object/);
  await refused("null", /is not a JSON object/);
  for (const value of [
    1765342800000,
    null,
    "yesterday",
    "2026-12-10",
    "2026-12-10T05:00:00+09:00",
    "2026-13-40T05:00:00Z",
  ]) {
    await refused(
      JSON.stringify({ [ID]: value }),
      /MW_SCHEDULED_RUNS\.sweep-renovate-prs is not an ISO-8601 UTC instant/,
    );
  }
  await refused(
    JSON.stringify({ [ID]: new Date(NOW + CLOCK_SKEW_MS + 1).toISOString() }),
    /MW_SCHEDULED_RUNS\.sweep-renovate-prs is in the future/,
  );
  // Two clocks a little apart are not a forgery: inside the allowance the mark is now.
  const skewed = verdict({ [ID]: new Date(NOW + CLOCK_SKEW_MS).toISOString() });
  assert.equal(skewed.code, EXIT.green);
  assert.match(skewed.lines[0], /0\.0 h ago/);
});

test("judge as a command reads the variable from the environment and the entries from the root's config, and asks GitHub nothing", async (t) => {
  const green = await run(t, ["judge"], {
    env: { [VARIABLE]: JSON.stringify({ [ID]: ago(HOUR) }) },
  });
  assert.equal(green.code, EXIT.green);
  assert.deepEqual(green.state.calls, []);
  const red = await run(t, ["judge"], { env: {} });
  assert.equal(red.code, EXIT.red);
  assert.match(red.out[0], /RED sweep-renovate-prs/);
  assert.deepEqual(red.state.calls, []);
  const emptied = await run(t, ["judge"], { env: {}, schedules: { entries: { [ID]: null } } });
  assert.equal(emptied.code, EXIT.green);
  const unreadable = await run(t, ["judge"], {
    env: {},
    schedules: { entries: { [ID]: { cron: "daily" } } },
  });
  assert.equal(unreadable.code, EXIT.refused);
  assert.match(
    unreadable.err[0],
    /^scheduled-runs: refused — harness\.config\.mjs: schedules\.entries/,
  );
  const longer = await run(t, ["judge"], {
    env: { [VARIABLE]: JSON.stringify({ [ID]: ago(60 * HOUR) }) },
    schedules: { entries: { [ID]: { cron: "0 7 * * *", staleAfterHours: 72 } } },
  });
  assert.equal(longer.code, EXIT.green);
});

test("record: writes now under the id it was given, keeps every other id, and creates the variable when there is none", async (t) => {
  const instant = new Date(NOW).toISOString();
  const kept = await run(t, ["record", ID], {
    value: JSON.stringify({
      [ID]: ago(30 * HOUR),
      "sweep-sentry-issues": ago(5 * HOUR),
      retired: "x",
    }),
  });
  assert.equal(kept.code, 0);
  assert.deepEqual(JSON.parse(kept.state.value), {
    [ID]: instant,
    "sweep-sentry-issues": ago(5 * HOUR),
    retired: "x",
  });
  assert.deepEqual(kept.out, [`scheduled-runs: recorded ${ID} at ${instant} in ${VARIABLE}`]);
  assert.deepEqual(kept.err, []);
  assert.deepEqual(
    kept.state.calls.map((args) => (args[0] === "-X" ? args[1] : "GET")),
    ["GET", "PATCH", "GET", "GET"],
  );

  const created = await run(t, ["record", ID], { value: undefined });
  assert.equal(created.code, 0);
  assert.deepEqual(JSON.parse(created.state.value), { [ID]: instant });
  assert.equal(created.state.calls[1][1], "POST");

  // What it wrote is what `judge` reads green.
  assert.equal(judge({ raw: created.state.value, schedules: ONE, now: NOW }).code, EXIT.green);
});

test("record: an id the config does not define, and a variable it cannot read as marks, write nothing", async (t) => {
  const unknown = await run(t, ["record", "sweep-sentry-issues"], { value: "{}" });
  assert.equal(unknown.code, EXIT.refused);
  assert.deepEqual(unknown.state.calls, []);
  assert.equal(unknown.state.value, "{}");
  assert.match(
    unknown.err[0],
    /sweep-sentry-issues is no entry of schedules\.entries \(known: sweep-renovate-prs\); nothing written/,
  );
  const removed = await run(t, ["record", ID], { schedules: { entries: { [ID]: null } } });
  assert.equal(removed.code, EXIT.refused);
  assert.match(removed.err[0], /\(known: none\)/);

  const broken = await run(t, ["record", ID], { value: "[1]" });
  assert.equal(broken.code, 1);
  assert.equal(broken.state.value, "[1]");
  assert.equal(broken.state.calls.length, 1);
  assert.match(broken.err[0], /MW_SCHEDULED_RUNS is not a JSON object.*nothing written/);
});

test("record: a read or a write GitHub refuses is exit 1 with its reason, and nothing is reported as recorded", async (t) => {
  const unread = await run(t, ["record", ID], {
    value: "{}",
    fail: { GET: "gh: Bad credentials (HTTP 401)\n" },
  });
  assert.equal(unread.code, 1);
  assert.deepEqual(unread.out, []);
  assert.match(
    unread.err[0],
    /cannot read MW_SCHEDULED_RUNS — gh: Bad credentials \(HTTP 401\); nothing written/,
  );
  assert.equal(unread.state.calls.length, 1);
  for (const [value, method] of [
    ["{}", "PATCH"],
    [undefined, "POST"],
  ]) {
    const unwritten = await run(t, ["record", ID], {
      value,
      fail: { [method]: "gh: Resource not accessible by personal access token (HTTP 403)\n" },
    });
    assert.equal(unwritten.code, 1, method);
    assert.deepEqual(unwritten.out, [], method);
    assert.match(unwritten.err[0], /cannot write MW_SCHEDULED_RUNS — gh: Resource not accessible/);
    assert.equal(unwritten.state.value, value, method);
  }
});

test("record: says one line when the judging lane has no successful run inside its limit, and the exit code stays the write's", async (t) => {
  const line = async (hub) => {
    const { code, out, err } = await run(t, ["record", ID], { value: "{}", ...hub });
    assert.equal(code, 0);
    assert.deepEqual(err, []);
    assert.match(out[0], /^scheduled-runs: recorded /);
    assert.ok(out.length <= 2, out.join("\n"));
    return out[1];
  };
  assert.equal(await line({ laneRuns: [{ updated_at: ago(LANE_STALE_HOURS * HOUR) }] }), undefined);
  const stale = await line({ laneRuns: [{ updated_at: ago(LANE_STALE_HOURS * HOUR + 1) }] });
  assert.match(
    stale,
    /^scheduled-runs: renovate-liveness\.yml, the lane that reports a stopped scheduled run, has had no successful run since /,
  );
  assert.ok(stale.includes(ago(LANE_STALE_HOURS * HOUR + 1)), stale);
  assert.match(stale, /\(72\.0 h, limit 72 h\)/);
  assert.match(
    await line({ laneRuns: [] }),
    /has no successful run — read its newest run: it is red, or the workflow is disabled/,
  );
  assert.match(
    await line({ fail: { lane: "gh: Not Found (HTTP 404)\n" } }),
    /^scheduled-runs: could not read renovate-liveness\.yml's runs — gh: Not Found \(HTTP 404\)$/,
  );
  assert.match(await line({ laneRuns: [{}] }), /could not read .* carries no time$/);
  // The workflow that files the failures on main cannot file its own stop.
  assert.match(
    await line({ filingRuns: [{ updated_at: ago(LANE_STALE_HOURS * HOUR + 1) }] }),
    /^scheduled-runs: main-reds\.yml, the lane that files the failures on main, has had no successful run since /,
  );
  assert.equal(await line({ filingRuns: [{ updated_at: ago(HOUR) }] }), undefined);
});

test("record: the repository is REPO, then GH_REPO, then the config's, then gh's own placeholder", async (t) => {
  const first = (calls) => calls[0][0];
  const hub = github({ value: "{}" });
  const call = async (env, root) => {
    hub.state.calls.length = 0;
    await main(["record", ID], {
      api: (args) => {
        hub.state.calls.push(args);
        return { status: 1, stdout: "", stderr: "x" };
      },
      now: NOW,
      env,
      root,
      out() {},
      err() {},
    });
    return first(hub.state.calls);
  };
  const plain = rootWith(t);
  const configured = mkdtempSync(join(tmpdir(), "mw-scheduled-runs-"));
  t.after(() => rmSync(configured, { recursive: true, force: true }));
  writeFileSync(
    join(configured, HARNESS_CONFIG_FILE),
    `export default ${JSON.stringify({ repository: "c/c", schedules: WRITTEN })};\n`,
  );
  assert.equal(
    await call({ REPO: "a/a", GH_REPO: "b/b" }, configured),
    `repos/a/a/actions/variables/${VARIABLE}`,
  );
  assert.equal(
    await call({ GH_REPO: "b/b" }, configured),
    `repos/b/b/actions/variables/${VARIABLE}`,
  );
  assert.equal(await call({}, configured), `repos/c/c/actions/variables/${VARIABLE}`);
  assert.equal(await call({}, plain), `repos/{owner}/{repo}/actions/variables/${VARIABLE}`);
});

test("the command: anything but `judge` or `record <id>` is usage at exit 2, and the clock is no argument", async (t) => {
  for (const argv of [
    [],
    ["plan", "x"],
    ["compare"],
    ["judge", "x"],
    ["record"],
    ["record", ""],
    ["record", ID, "2026-01-01T00:00:00Z"],
    ["list"],
  ]) {
    const { code, err, state } = await run(t, argv);
    assert.equal(code, EXIT.refused, argv.join(" "));
    assert.match(
      err[0],
      /^usage: \[REPO=<owner>\/<repo>\] pnpm exec mw-scheduled-runs record <id>/,
    );
    assert.deepEqual(state.calls, []);
  }
  // Spawned for real, from a root that holds the config alone: the entry guard runs main, and
  // `judge` needs no install and no gh.
  const root = rootWith(t);
  const spawn = (args, env = {}) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, MW_REPO_ROOT: root, ...env },
    });
  const usage = spawn([]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^usage: /);
  const red = spawn(["judge"]);
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stdout, /RED sweep-renovate-prs — no start is recorded/);
  const green = spawn(["judge"], {
    [VARIABLE]: JSON.stringify({ [ID]: new Date().toISOString() }),
  });
  assert.equal(green.status, 0, green.stderr);
  const refused = spawn(["judge"], { [VARIABLE]: "nope" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /refused — MW_SCHEDULED_RUNS is not JSON/);
});

const MAIN = "/home/m/matchwire";
const NAME = `mw-${ID}`;
// One parent for every home a case builds; no case reads the machine's own.
const HOMES = mkdtempSync(join(tmpdir(), "mw-scheduled-homes-"));
after(() => rmSync(HOMES, { recursive: true, force: true }));
// Made-up identifiers in the shape the application hands a session.
const ACCOUNT = "a1b2c3d4-0000-4000-8000-000000000001";
const ORGANIZATION = "0f9e8d7c-0000-4000-8000-000000000002";
const SESSION = "local_00000000-0000-4000-8000-000000000003";
const OPEN = `${ACCOUNT}/${ORGANIZATION}`;
const OPEN_LABEL = "a1b2c3d4/0f9e8d7c";
const OTHER = "b2c3d4e5-0000-4000-8000-000000000004/1e0f9d8c-0000-4000-8000-000000000005";
const OTHER_LABEL = "b2c3d4e5/1e0f9d8c";
const ENV = {
  CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT,
  CLAUDE_CODE_ORGANIZATION_UUID: ORGANIZATION,
  CLAUDE_CODE_HOST_SESSION_ID: SESSION,
};
const WHO = { account: ACCOUNT, organization: ORGANIZATION, session: SESSION };
const SESSIONS = ["Library", "Application Support", "Claude", "claude-code-sessions"];
/**
 * A home with one folder per `<account>/<organization>` — its tasks, the text
 * of a file that is no store, or null for a folder with no task file. A
 * task's `prompt` is written to the folder all accounts share. `session` is
 * the folder the open account's session record names, or the record itself;
 * null writes none.
 */
function home(stores = {}, { folders = [], session = MAIN, dir } = {}) {
  const at = dir ?? mkdtempSync(join(HOMES, "home-"));
  const shared = join(at, ".claude", "scheduled-tasks");
  mkdirSync(join(at, ...SESSIONS), { recursive: true });
  for (const [pair, tasks] of Object.entries(stores)) {
    const folder = join(at, ...SESSIONS, ...pair.split("/"));
    mkdirSync(folder, { recursive: true });
    if (tasks === null) continue;
    const listed = typeof tasks === "string" ? [] : tasks;
    const body = { scheduledTasks: listed.map(({ prompt: _prompt, ...kept }) => kept) };
    writeFileSync(
      join(folder, "scheduled-tasks.json"),
      typeof tasks === "string" ? tasks : JSON.stringify(body),
    );
    for (const { id, prompt } of listed.filter((item) => item.prompt !== undefined)) {
      mkdirSync(join(shared, id), { recursive: true });
      writeFileSync(join(shared, id, "SKILL.md"), `---\nname: ${id}\n---\n\n${prompt}\n`);
    }
  }
  if (session !== null && OPEN in stores) {
    writeFileSync(
      join(at, ...SESSIONS, ACCOUNT, ORGANIZATION, `${SESSION}.json`),
      JSON.stringify(typeof session === "string" ? { cwd: session, originCwd: session } : session),
    );
  }
  for (const folder of folders) mkdirSync(join(shared, folder), { recursive: true });
  return at;
}
/** A task as an account's file holds it. */
const stored = (over = {}) => ({
  id: NAME,
  cronExpression: "0 7 * * *",
  enabled: true,
  cwd: MAIN,
  displayName: TITLE,
  prompt: `/${ID}`,
  ...over,
});
/** The plan over a made-up home: what the command computes, without the command. */
const planned = (stores, { schedules = ONE, ...options } = {}) => {
  const read = readAccountStores(home(stores, options), "darwin", WHO);
  return plan({ schedules, ...read, mainCheckout: MAIN });
};
const create = (taskId, over = {}) => ({
  definition: ID,
  tool: "create_scheduled_task",
  arguments: {
    taskId,
    title: TITLE,
    description: TITLE,
    prompt: `/${ID}`,
    cronExpression: "0 7 * * *",
    ...over,
  },
});
const update = (taskId, changes) => ({
  definition: ID,
  tool: "update_scheduled_task",
  arguments: { taskId, ...changes },
});
const remove = (taskId, definition = ID) => ({
  definition,
  tool: "delete_scheduled_task",
  arguments: { taskId },
});
const EQUAL = `definition ${ID} — ${NAME} equals the definition (${JSON.stringify(TITLE)}, 0 7 * * *)`;

test("open account: it is the two identifiers the application hands the session, and anything else is no account", () => {
  assert.deepEqual(openAccountOf(ENV), WHO);
  assert.deepEqual(openAccountOf({ ...ENV, CLAUDE_CODE_HOST_SESSION_ID: undefined }), {
    ...WHO,
    session: null,
  });
  // A session name that is no such name is no path segment.
  assert.equal(
    openAccountOf({ ...ENV, CLAUDE_CODE_HOST_SESSION_ID: "../../etc/passwd" }).session,
    null,
  );
  for (const env of [
    {},
    { ...ENV, CLAUDE_CODE_ACCOUNT_UUID: undefined },
    { ...ENV, CLAUDE_CODE_ORGANIZATION_UUID: "" },
    { ...ENV, CLAUDE_CODE_ACCOUNT_UUID: "../other" },
    { ...ENV, CLAUDE_CODE_ORGANIZATION_UUID: "a/b" },
  ]) {
    assert.equal(openAccountOf(env), null, JSON.stringify(env));
  }
});

test("stores: the reader returns each account's tasks with the prompt from the shared folder and the shown name or null, marks the open account, gives it an empty store when it has no file, and the reason for a file that is no store", () => {
  const dir = home();
  const outside = join(dir, ".claude", "outside", "SKILL.md");
  home(
    {
      [OPEN]: [stored({ model: "claude-opus-5-6" })],
      // An id that climbs out of the shared folder, and a path that points there.
      [OTHER]: [
        stored({ id: "../outside" }),
        stored({ id: "bare", filePath: outside, prompt: undefined, displayName: undefined }),
        stored({ id: "once", cronExpression: undefined, enabled: false, cwd: undefined }),
      ],
      "c3d4e5f6-x/2a1b0c9d-x": "{ not json",
      "d4e5f6a7-x/3b2c1d0e-x": JSON.stringify({ tasks: [] }),
      // A folder with no task file is an account that never held a task.
      "e5f6a7b8-x/4c3d2e1f-x": null,
    },
    { folders: ["left-over"], dir },
  );
  const read = (over) => ({
    id: NAME,
    cronExpression: "0 7 * * *",
    enabled: true,
    cwd: MAIN,
    model: null,
    title: TITLE,
    prompt: `/${ID}\n`,
    ...over,
  });
  const others = [
    {
      label: OTHER_LABEL,
      tasks: [
        read({ id: "../outside", prompt: null }),
        read({ id: "bare", prompt: null, title: null }),
        read({ id: "once", cronExpression: null, enabled: false, cwd: null }),
      ],
    },
    { label: "c3d4e5f6/2a1b0c9d", reason: "not JSON" },
    { label: "d4e5f6a7/3b2c1d0e", reason: "no scheduledTasks array of tasks with an id" },
  ];
  assert.deepEqual(readAccountStores(dir, "darwin", WHO), {
    stores: [
      { label: OPEN_LABEL, open: true, tasks: [read({ model: "claude-opus-5-6" })] },
      ...others,
    ],
    folders: ["left-over", NAME, "once"],
    sessionFolder: MAIN,
  });
  // With nobody open, no store is marked and no session is read.
  assert.deepEqual(readAccountStores(dir, "darwin").stores[0], {
    label: OPEN_LABEL,
    tasks: [read({ model: "claude-opus-5-6" })],
  });
  assert.equal("sessionFolder" in readAccountStores(dir, "darwin"), false);
  // The open account's folder with no task file is the open account holding nothing.
  const fresh = home({ [OPEN]: null, [OTHER]: [stored()] }, { session: null });
  assert.deepEqual(readAccountStores(fresh, "darwin", WHO).stores, [
    { label: OPEN_LABEL, open: true, tasks: [] },
    { label: OTHER_LABEL, tasks: [read()] },
  ]);
  // A file that is no store stays the open account's, so the command can refuse by its reason.
  const broken = home({ [OPEN]: "{ not json" });
  assert.deepEqual(readAccountStores(broken, "darwin", WHO).stores, [
    { label: OPEN_LABEL, open: true, reason: "not JSON" },
  ]);
  // Only the macOS layout was measured, and a home without it is not an empty machine.
  assert.deepEqual(readAccountStores(dir, "linux", WHO), {
    stores: [],
    folders: [],
    unread: "account stores: not read on linux",
  });
  const bare = mkdtempSync(join(HOMES, "home-"));
  assert.match(readAccountStores(bare, "darwin", WHO).unread, /claude-code-sessions: ENOENT$/);
});

test("session folder: it is the folder the session's record names, null when the record names two, and absent with no record", () => {
  const folderOf = (session) =>
    readAccountStores(home({ [OPEN]: [] }, { session }), "darwin", WHO).sessionFolder;
  assert.equal(folderOf(MAIN), MAIN);
  assert.equal(folderOf({ cwd: `${MAIN}/` }), `${MAIN}/`);
  assert.equal(folderOf({ cwd: `${MAIN}/.claude/worktrees/a`, originCwd: MAIN }), null);
  for (const session of [null, {}, { cwd: 7 }]) {
    const read = readAccountStores(home({ [OPEN]: [] }, { session }), "darwin", WHO);
    assert.equal("sessionFolder" in read, false, JSON.stringify(session));
  }
  // A session with no name has no record to find.
  const unnamed = readAccountStores(home({ [OPEN]: [] }), "darwin", { ...WHO, session: null });
  assert.equal("sessionFolder" in unnamed, false);
});

test("plan: a definition the open account lacks is one create with the definition's values under the first free name, and the model only when the definition names one", () => {
  assert.deepEqual(planned({ [OPEN]: [] }), {
    lines: [`definition ${ID} — no task under the open account; create ${NAME}`],
    steps: [create(NAME)],
    unconverged: 0,
  });
  const modelled = {
    ...ONE,
    entries: { [ID]: { ...ONE.entries[ID], model: "claude-opus-5-6" } },
  };
  assert.deepEqual(planned({ [OPEN]: [] }, { schedules: modelled }).steps, [
    create(NAME, { model: "claude-opus-5-6" }),
  ]);
  // Another account's task and a left-over prompt folder both hold a name: the folder is shared.
  const second = planned({ [OPEN]: [], [OTHER]: [stored()] });
  assert.deepEqual(second.steps, [create(`${NAME}-2`)]);
  const third = planned(
    { [OPEN]: [], [OTHER]: [stored()] },
    { folders: [`${NAME}-2`, `${NAME}-4`] },
  );
  assert.deepEqual(third.steps, [create(`${NAME}-3`)]);
  // A numbered name that is another definition's own name is that definition's.
  const numbered = {
    taskPrefix: "mw-",
    entries: {
      [ID]: ONE.entries[ID],
      [`${ID}-2`]: { ...ONE.entries[ID], prompt: `/${ID} --second`, title: "Second" },
    },
  };
  const both = planned({ [OPEN]: [], [OTHER]: [stored()] }, { schedules: numbered });
  assert.deepEqual(
    both.steps.map((step) => [step.definition, step.arguments.taskId]),
    [
      [ID, `${NAME}-3`],
      [`${ID}-2`, `${NAME}-2`],
    ],
  );
});

test("plan: a task that equals its definition is no step, under its own name or a numbered one", () => {
  for (const id of [NAME, `${NAME}-3`]) {
    assert.deepEqual(planned({ [OPEN]: [stored({ id })] }), {
      lines: [EQUAL.replace(NAME, id)],
      steps: [],
      unconverged: 0,
    });
  }
  // A definition that names no model accepts the one a task has.
  assert.deepEqual(planned({ [OPEN]: [stored({ model: "claude-opus-5-6" })] }).steps, []);
});

test("plan: a task that differs is one update carrying only the fields that differ, and a paused one is resumed", () => {
  const modelled = {
    ...ONE,
    entries: { [ID]: { ...ONE.entries[ID], model: "claude-opus-5-6" } },
  };
  for (const [over, changes, schedules] of [
    [{ cronExpression: "0 8 * * *" }, { cronExpression: "0 7 * * *" }],
    [{ cronExpression: undefined }, { cronExpression: "0 7 * * *" }],
    [{ prompt: `/${ID} --old` }, { prompt: `/${ID}` }],
    // A prompt folder that holds no file is a prompt nobody can start.
    [{ prompt: undefined }, { prompt: `/${ID}` }],
    [{ displayName: "Earlier name" }, { title: TITLE }],
    [{ displayName: undefined }, { title: TITLE }],
    [{ model: "claude-opus-5" }, { model: "claude-opus-5-6" }, modelled],
    [{}, { model: "claude-opus-5-6" }, modelled],
    [{ enabled: false }, { enabled: true }],
    [
      { enabled: false, cronExpression: "0 8 * * *", displayName: undefined },
      { cronExpression: "0 7 * * *", title: TITLE, enabled: true },
    ],
  ]) {
    const { lines, steps, unconverged } = planned({ [OPEN]: [stored(over)] }, { schedules });
    assert.deepEqual(steps, [update(NAME, changes)], JSON.stringify(over));
    assert.deepEqual(lines, [
      `definition ${ID} — ${NAME} differs in ${Object.keys(changes).join(", ")}; update it`,
    ]);
    assert.equal(unconverged, 0);
  }
});

test("plan: of several tasks of one definition under the open account one is kept — enabled before paused, equal before differing, the lower name first — and every other one is deleted", () => {
  const two = planned({ [OPEN]: [stored({ id: `${NAME}-2` }), stored()] });
  assert.deepEqual(two.steps, [remove(`${NAME}-2`)]);
  assert.deepEqual(two.lines, [
    EQUAL,
    `definition ${ID} — ${NAME}-2 is a second task of the definition under the open account; delete it`,
  ]);
  // The equal one is kept over the lower name that differs.
  const differing = planned({
    [OPEN]: [stored({ cronExpression: "0 8 * * *" }), stored({ id: `${NAME}-2` })],
  });
  assert.deepEqual(differing.steps, [remove(NAME)]);
  // An enabled one that differs is kept over a paused one that equals.
  const paused = planned({
    [OPEN]: [stored({ enabled: false }), stored({ id: `${NAME}-2`, displayName: undefined })],
  });
  assert.deepEqual(paused.steps, [remove(NAME), update(`${NAME}-2`, { title: TITLE })]);
});

test("plan: a task of the definition's name in a worktree of this checkout is deleted before the main checkout gets its own, and one in any other folder is another repository's and is left out", () => {
  const WORKTREE = `${MAIN}/.claude/worktrees/sample`;
  const stray = planned({ [OPEN]: [stored({ cwd: WORKTREE })] });
  assert.deepEqual(stray.steps, [remove(NAME), create(`${NAME}-2`)]);
  assert.match(stray.lines[1], /mw-sweep-renovate-prs was created in the worktree .*; delete it$/);
  // A paused one goes too: its title would refuse the creation.
  assert.deepEqual(planned({ [OPEN]: [stored({ cwd: WORKTREE, enabled: false })] }).steps, [
    remove(NAME),
    create(`${NAME}-2`),
  ]);
  // The prefix is not unique on a machine: the same name in another checkout is not this run.
  for (const cwd of ["/home/m/matchwire-site", `${MAIN}-ee`, undefined]) {
    assert.deepEqual(
      planned({ [OPEN]: [stored({ cwd, cronExpression: "0 2 * * *" })] }),
      {
        lines: [`definition ${ID} — no task under the open account; create ${NAME}-2`],
        steps: [create(`${NAME}-2`)],
        unconverged: 0,
      },
      String(cwd),
    );
  }
});

test("plan: a task in the main checkout that has the prefix and no definition is deleted, and any other task no definition owns is never touched", () => {
  const retired = planned({
    [OPEN]: [stored(), stored({ id: "mw-gone" }), stored({ id: "mw-gone-2", enabled: false })],
  });
  assert.deepEqual(retired, {
    lines: [
      EQUAL,
      "retired mw-gone — no definition has this name any more; delete it",
      "retired mw-gone-2 — no definition has this name any more; delete it",
    ],
    steps: [remove("mw-gone", null), remove("mw-gone-2", null)],
    unconverged: 0,
  });
  for (const over of [
    { id: "by-hand" },
    { id: "mw-gone", cwd: "/home/m/matchwire-site" },
    { id: "mw-gone", cwd: undefined },
  ]) {
    assert.deepEqual(planned({ [OPEN]: [stored(), stored(over)] }).steps, [], JSON.stringify(over));
  }
  // Another account is out of reach.
  assert.deepEqual(planned({ [OPEN]: [stored()], [OTHER]: [stored({ id: "mw-gone" })] }).steps, []);
});

test("plan: a session whose folder is not the main checkout creates nothing and says why, and still updates", () => {
  const WORKTREE = `${MAIN}/.claude/worktrees/sample`;
  const { lines, steps, unconverged } = planned({ [OPEN]: [] }, { session: WORKTREE });
  assert.deepEqual(steps, []);
  assert.equal(unconverged, 1);
  assert.match(
    lines[0],
    /^definition sweep-renovate-prs — no task under the open account, and none is created: .*this session's folder is \/home\/m\/matchwire\/\.claude\/worktrees\/sample, not the main checkout$/,
  );
  const split = planned({ [OPEN]: [] }, { session: { cwd: WORKTREE, originCwd: MAIN } });
  assert.equal(split.unconverged, 1);
  assert.match(split.lines[0], /this session's folder is not one folder, not the main checkout$/);
  const existing = planned({ [OPEN]: [stored({ displayName: undefined })] }, { session: WORKTREE });
  assert.deepEqual(existing, {
    lines: [`definition ${ID} — ${NAME} differs in title; update it`],
    steps: [update(NAME, { title: TITLE })],
    unconverged: 0,
  });
});

test("plan: another account is one line and never a step or a count, whether it lacks the definition, differs or could not be read", () => {
  const { lines, steps, unconverged } = planned({
    [OPEN]: [stored()],
    [OTHER]: [stored({ id: `${NAME}-2`, cronExpression: "0 8 * * *" })],
    "c3d4e5f6-x/2a1b0c9d-x": [stored({ id: "mw-by-hand", cwd: "/home/m/elsewhere" })],
    "d4e5f6a7-x/3b2c1d0e-x": [stored({ id: `${NAME}-3` })],
    "e5f6a7b8-x/4c3d2e1f-x": "{ not json",
    "f6a7b8c9-x/5d4e3f2a-x": [],
  });
  assert.deepEqual(lines, [
    EQUAL,
    `account ${OTHER_LABEL} — 1 of 1 definition(s) registered, 0 equal to the definition`,
    "account c3d4e5f6/2a1b0c9d — 0 of 1 definition(s) registered",
    "account d4e5f6a7/3b2c1d0e — 1 of 1 definition(s) registered, 1 equal to the definition",
    "account e5f6a7b8/4c3d2e1f — not read (not JSON)",
  ]);
  assert.deepEqual(steps, []);
  assert.equal(unconverged, 0);
});

test("plan: a definition that runs under Codex is one line, and nothing is created for it", () => {
  const codex = {
    taskPrefix: "mw-",
    entries: { [ID]: { ...ONE.entries[ID], runtime: "codex" } },
  };
  assert.deepEqual(planned({ [OPEN]: [], [OTHER]: [stored()] }, { schedules: codex }), {
    lines: [
      `definition ${ID} — runs under Codex; this command neither reads nor changes Codex automations`,
      `account ${OTHER_LABEL} — 0 of 0 definition(s) registered`,
    ],
    steps: [],
    unconverged: 0,
  });
});

/** `plan` as a command over a made-up home. */
const command = async (t, dir, { env = ENV, platform = "darwin", mainCheckout } = {}) => {
  const out = [];
  const err = [];
  const code = await main(["plan"], {
    api: () => assert.fail("plan asks GitHub nothing"),
    env,
    root: rootWith(t),
    mainCheckout: mainCheckout ?? (() => MAIN),
    stores: (open) => readAccountStores(dir, platform, open),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err };
};

test("plan as a command: it prints the checkout, the open account, the lines and one step per call, exits 1 while a step is left, and after the creation it prints no second one and exits 0 whatever another session added meanwhile", async (t) => {
  const dir = home({ [OPEN]: [], [OTHER]: [stored({ model: "claude-opus-5-6" })] });
  const first = await command(t, dir);
  assert.equal(first.code, EXIT.red);
  assert.deepEqual(first.err, []);
  assert.deepEqual(first.out, [
    `scheduled-runs: main checkout ${MAIN}`,
    `scheduled-runs: open account ${OPEN_LABEL}, session folder ${MAIN}`,
    `definition ${ID} — no task under the open account; create ${NAME}-2`,
    `account ${OTHER_LABEL} — 1 of 1 definition(s) registered, 1 equal to the definition`,
    `step ${JSON.stringify(create(`${NAME}-2`, { model: "claude-opus-5-6" }))}`,
    "scheduled-runs: 1 step(s) to carry out, 0 definition(s) this session cannot register",
  ]);
  // What the application writes for that call, and a task another session added in the same minute.
  const { arguments: made } = JSON.parse(first.out[4].slice("step ".length));
  home(
    {
      [OPEN]: [
        stored({
          id: made.taskId,
          displayName: made.title,
          prompt: made.prompt,
          model: made.model,
        }),
        stored({ id: "mw-ee-repair-main-reds", cwd: "/home/m/matchwire-ee", prompt: "/x" }),
      ],
    },
    { dir },
  );
  const second = await command(t, dir);
  assert.equal(second.code, EXIT.green, second.out.join("\n"));
  assert.deepEqual(second.out.slice(2), [
    EQUAL.replace(NAME, `${NAME}-2`).replace(/\)$/, ", claude-opus-5-6)"),
    `account ${OTHER_LABEL} — 1 of 1 definition(s) registered, 1 equal to the definition`,
    "scheduled-runs: the open account equals the definitions",
  ]);
  // With no record of the session, the folder the command runs in stands for it: no main checkout, no creation.
  const unrecorded = await command(t, home({ [OPEN]: [] }, { session: null }));
  assert.equal(unrecorded.code, EXIT.red);
  assert.match(unrecorded.out[1], /session folder .*mw-scheduled-runs-/);
  assert.match(unrecorded.out.at(-1), /0 step\(s\) to carry out, 1 definition\(s\) this session/);
});

test("plan as a command: no open account, no folder of that account, a task file that is no store, another system and an unresolved checkout are each exit 2 with the reason and no step", async (t) => {
  const refused = async (reason, dir, options) => {
    const { code, out, err } = await command(t, dir, options);
    assert.equal(code, EXIT.refused, reason.source);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.match(err[0], reason);
  };
  const dir = home({ [OPEN]: [] });
  await refused(/refused — this session names no open Claude account/, dir, { env: {} });
  await refused(
    /refused — the open account a1b2c3d4\/0f9e8d7c has no folder where the application keeps its tasks$/,
    home({ [OTHER]: [stored()] }),
  );
  await refused(
    /refused — the open account a1b2c3d4\/0f9e8d7c's task file is not JSON$/,
    home({ [OPEN]: "{ not json" }),
  );
  await refused(/refused — account stores: not read on linux$/, dir, { platform: "linux" });
  // An error that is no refusal is thrown, never printed as one.
  await assert.rejects(
    command(t, dir, {
      mainCheckout: () => {
        throw new Error("no checkout");
      },
    }),
    /^Error: no checkout$/,
  );
});

test("plan spawned for real takes no input and resolves the main checkout from git: stdin closed, it answers from the made-up home", (t) => {
  const root = realpathSync(rootWith(t));
  const git = spawnSync("git", ["init", "-q", root], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const dir = home({ [OPEN]: [] }, { session: root });
  const run = spawnSync(process.execPath, [SCRIPT, "plan"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: dir, MW_REPO_ROOT: root, ...ENV },
  });
  // Only the macOS layout is read: elsewhere the same command refuses, and still waits on nothing.
  if (process.platform !== "darwin") {
    assert.equal(run.status, EXIT.refused, run.stderr);
    assert.match(run.stderr, /refused — account stores: not read on /);
    return;
  }
  assert.equal(run.status, EXIT.red, run.stderr);
  const lines = run.stdout.trimEnd().split("\n");
  assert.equal(lines[0], `scheduled-runs: main checkout ${root}`);
  assert.equal(lines[1], `scheduled-runs: open account ${OPEN_LABEL}, session folder ${root}`);
  assert.deepEqual(
    JSON.parse(lines[3].slice("step ".length)),
    create(NAME, { model: "claude-opus-5-6" }),
  );
});

test("an unavailable prompt keeps its start deadline and leaves existing tasks alone", () => {
  const schedules = schedulesOf({
    entries: {
      pending: { cron: "0 9 * * *", prompt: false },
      absent: { cron: "30 9 * * *", prompt: false },
      ready: { cron: "0 10 * * *" },
    },
  });
  const mainCheckout = tmpdir();
  const tasks = ["mw-pending", "mw-pending-2"].map((id) => ({
    id,
    enabled: true,
    cwd: mainCheckout,
    prompt: "/existing",
  }));
  const result = plan({
    schedules,
    stores: [{ open: true, tasks }],
    mainCheckout,
    sessionFolder: mainCheckout,
  });
  assert.equal(result.unconverged, 2);
  assert.deepEqual(
    result.steps.map((step) => step.definition),
    ["ready"],
  );
  const marks = { pending: ago(49 * HOUR), absent: ago(0), ready: ago(0) };
  assert.equal(verdict(marks, schedules).code, EXIT.red);
  assert.equal(verdict({ ...marks, pending: ago(0) }, schedules).code, EXIT.green);
});
