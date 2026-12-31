// git-fixture-env.mjs (ADR-0220): the pair it adds and what it leaves alone,
// and — on the installed git — that a commit under it starts no maintenance
// child while the same commit without it starts one. That second half is the
// instrument's proof: the day git stops starting that child it goes red, and
// this module can be folded away.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  GIT_FIXTURE_CONFIG_KEY,
  GIT_FIXTURE_CONFIG_VALUE,
  gitFixtureEnv,
  gitStarts,
  maintenanceChildStarts,
  readGitTraceEvents,
} from "./git-fixture-env.mjs";

const PAIR = (index) => ({
  [`GIT_CONFIG_KEY_${index}`]: "maintenance.auto",
  [`GIT_CONFIG_VALUE_${index}`]: "false",
});

test("an empty environment gains the one pair, and the argument is not changed", () => {
  assert.deepEqual(
    [GIT_FIXTURE_CONFIG_KEY, GIT_FIXTURE_CONFIG_VALUE],
    ["maintenance.auto", "false"],
  );
  const env = { PATH: "/usr/bin" };
  assert.deepEqual(gitFixtureEnv(env), { PATH: "/usr/bin", GIT_CONFIG_COUNT: "1", ...PAIR(0) });
  assert.deepEqual(env, { PATH: "/usr/bin" });
  assert.deepEqual(gitFixtureEnv({ GIT_CONFIG_COUNT: "" }), { GIT_CONFIG_COUNT: "1", ...PAIR(0) });
});

test("after two pairs it is the third, and the two stay as they were", () => {
  const before = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "t",
    GIT_CONFIG_KEY_1: "commit.gpgsign",
    GIT_CONFIG_VALUE_1: "false",
  };
  assert.deepEqual(gitFixtureEnv(before), { ...before, GIT_CONFIG_COUNT: "3", ...PAIR(2) });
});

test("applied twice it is still one pair; a later `true` is answered, a count that is no count is refused", () => {
  const once = gitFixtureEnv({});
  assert.deepEqual(gitFixtureEnv(once), once);
  assert.notEqual(gitFixtureEnv(once), once);
  // git reads the last pair naming a key, so a `true` that is there already is
  // outvoted by a pair after it, never rewritten.
  const on = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "Maintenance.Auto",
    GIT_CONFIG_VALUE_0: "true",
  };
  assert.deepEqual(gitFixtureEnv(on), { ...on, GIT_CONFIG_COUNT: "2", ...PAIR(1) });
  // The LAST pair is the one git reads: a `false` with a `true` after it is on.
  const offThenOn = {
    ...once,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "true",
  };
  assert.deepEqual(gitFixtureEnv(offThenOn), { ...offThenOn, GIT_CONFIG_COUNT: "3", ...PAIR(2) });
  // git's keys are case-insensitive: the pair is recognised however it is spelled.
  const spelled = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "Maintenance.Auto",
    GIT_CONFIG_VALUE_0: "false",
  };
  assert.deepEqual(gitFixtureEnv(spelled), spelled);
  assert.throws(() => gitFixtureEnv({ GIT_CONFIG_COUNT: "two" }), /GIT_CONFIG_COUNT is "two"/);
});

/** One commit in a fresh repository under `env`, traced; returns the trace's events. */
function tracedCommit(t, env) {
  const root = mkdtempSync(join(tmpdir(), "mw-git-fixture-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trace = join(root, "trace");
  const repo = join(root, "repo");
  mkdirSync(trace);
  mkdirSync(repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  const git = (args, extra = {}) => {
    const result = spawnSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...env, ...extra },
    });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  };
  git(["init", "-q", "-b", "main"]);
  git(["add", "."]);
  git(
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "one",
    ],
    { GIT_TRACE2_EVENT: trace },
  );
  return readGitTraceEvents(trace);
}

test("on the installed git a commit under the environment starts no maintenance child, and the same commit without it starts one", (t) => {
  // Cut off from the machine's and the user's configuration, so the control
  // reads git's own default and not a `maintenance.auto` somebody set.
  const bare = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const quiet = tracedCommit(t, gitFixtureEnv(bare));
  assert.equal(gitStarts(quiet, "commit"), 1, "the trace does not hold the commit");
  assert.deepEqual(maintenanceChildStarts(quiet), []);

  const control = tracedCommit(t, bare);
  assert.equal(gitStarts(control, "commit"), 1);
  const started = maintenanceChildStarts(control);
  assert.equal(
    started.length,
    1,
    "git no longer starts `maintenance run --auto` after a commit — git-fixture-env.mjs may have nothing left to do",
  );
  assert.deepEqual(started[0].argv.slice(0, 4), ["git", "maintenance", "run", "--auto"]);
});
