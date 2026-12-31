import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HARNESS_TESTS, LANES, laneFiles } from "./test-lanes.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SCRIPTS_DIR);
const HARNESS_SRC_DIR = join(ROOT, "packages", "harness", "src");
const LANE_DIRS = [SCRIPTS_DIR, HARNESS_SRC_DIR];
const RUNNER = join(SCRIPTS_DIR, "test-lanes.mjs");
const isTest = (name) =>
  [".test.mjs", ".test.ts", ".test.mts"].some((suffix) => name.endsWith(suffix));

const PASSING = 'import { test } from "node:test";\ntest("ok", () => {});\n';
const FAILING =
  'import { test } from "node:test";\ntest("boom", () => { throw new Error("boom"); });\n';

/** A fixture dir carrying every ledger name (passing) plus `extra` files. */
function fixtureDir(t, { extra = {}, omit = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mw-test-lanes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of HARNESS_TESTS) {
    if (omit.includes(name)) continue;
    writeFileSync(join(dir, `${name}.test.mjs`), PASSING);
  }
  for (const [file, source] of Object.entries(extra)) writeFileSync(join(dir, file), source);
  return dir;
}

// The parent env is passed through UNCHANGED, NODE_TEST_CONTEXT included: this
// process runs under `node --test`, and a grandchild `node --test` that inherits
// the mark runs nothing at exit 0 ("called recursively … skipping"). Dropping the
// mark is the runner's job, so the red below is what proves it does.
function runCli(args, dir, runner = RUNNER, env = {}) {
  return spawnSync(process.execPath, [runner, ...args], {
    encoding: "utf8",
    env: { ...process.env, MW_TEST_LANES_DIR: dir, ...env },
  });
}

/** A temp root of this test's own for the runner: its lane parent is made, judged and swept there. */
function laneTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "mw-test-lanes-tmp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A suite that runs `body` (with node:fs, node:os and node:path in scope), then passes or fails. */
const suite = (body, outcome = "") =>
  `import * as fs from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nimport { test } from "node:test";\ntest("t", () => {\n${body}\n${outcome}\n});\n`;
const LEAVES_ONE = 'fs.mkdtempSync(join(tmpdir(), "left-behind-"));';
const leaves = (name) => `fs.mkdirSync(join(tmpdir(), ${JSON.stringify(name)}));`;

test("AC1: pr ∪ harness is exactly the real suites of both directories, disjoint, and harness is the ledger", () => {
  const all = LANE_DIRS.flatMap((dir) =>
    readdirSync(dir)
      .filter(isTest)
      .map((name) => join(dir, name)),
  ).sort();
  const pr = laneFiles("pr");
  const harness = laneFiles("harness");
  assert.deepEqual([...pr, ...harness].sort(), all);
  assert.deepEqual(
    pr.filter((file) => harness.includes(file)),
    [],
    "a file sits in both lanes",
  );
  assert.deepEqual(
    harness.map((file) => basename(file).replace(/\.test\.(mjs|ts|mts)$/, "")),
    HARNESS_TESTS,
  );
  // The second directory is really walked, and holds pr-lane suites.
  assert.ok(
    pr.some((file) => file.startsWith(`${HARNESS_SRC_DIR}${sep}`)),
    "the pr lane reaches packages/harness/src",
  );
  assert.deepEqual([...HARNESS_TESTS].sort(), HARNESS_TESTS, "the ledger is not sorted");
  // These judge the public tree (README prose, `.env.example`, `lefthook.yml`,
  // `.gitignore`), which no harness trigger path covers.
  for (const name of ["ee-dev-public-surface", "ee-vocabulary-guard"]) {
    assert.ok(!HARNESS_TESTS.includes(name), `${name} reads the public tree — a pr-lane suite`);
    assert.ok(
      pr.some((file) => basename(file) === `${name}.test.mjs`),
      `${name} left the pr lane`,
    );
  }
  assert.equal(new Set(HARNESS_TESTS).size, HARNESS_TESTS.length, "the ledger repeats a name");
  assert.ok(pr.length > 0, "the pr lane is empty");
});

function assertEnvSeamResolvesDirectory(dir, pr) {
  process.env.MW_TEST_LANES_DIR = dir;
  try {
    assert.deepEqual(laneFiles("pr"), pr);
  } finally {
    delete process.env.MW_TEST_LANES_DIR;
  }
}

test("AC2: a new test file lands in the pr lane by default, never in harness", (t) => {
  const dir = fixtureDir(t, { extra: { "zzz-new.test.mjs": PASSING, "not-a-test.mjs": "" } });
  const pr = laneFiles("pr", dir);
  const harness = laneFiles("harness", dir);
  assert.deepEqual(pr, [join(dir, "zzz-new.test.mjs")]);
  assert.ok(!harness.includes(join(dir, "zzz-new.test.mjs")));
  assert.equal(harness.length, HARNESS_TESTS.length);
  // The env seam resolves the same directory without the argument.
  assertEnvSeamResolvesDirectory(dir, pr);
  assert.throws(() => laneFiles("nightly", dir), /unknown lane "nightly"/);
});

test("TypeScript suites join the PR lane and cannot shadow a JavaScript suite", (t) => {
  const dir = fixtureDir(t, {
    extra: {
      "typed.test.ts":
        'import { test } from "node:test"; const value: number = 1; test("typed", () => { if (value !== 1) throw new Error("bad"); });\n',
    },
  });
  assert.deepEqual(laneFiles("pr", dir), [join(dir, "typed.test.ts")]);
  assert.equal(runCli(["pr"], dir).status, 0);
  writeFileSync(join(dir, "typed.test.mjs"), PASSING);
  assert.throws(() => laneFiles("pr", dir), /duplicate suite typed/);
});

test("two directories form one lane set — the union, a ledger name in either, a duplicate refused", (t) => {
  const first = fixtureDir(t, { omit: ["watch-pr"], extra: { "a.test.mjs": PASSING } });
  const second = mkdtempSync(join(tmpdir(), "mw-test-lanes-second-"));
  t.after(() => rmSync(second, { recursive: true, force: true }));
  writeFileSync(join(second, "watch-pr.test.mjs"), PASSING);
  writeFileSync(join(second, "b.test.mjs"), PASSING);
  const dirs = [first, second];
  assert.deepEqual(laneFiles("pr", dirs), [join(first, "a.test.mjs"), join(second, "b.test.mjs")]);
  const harness = laneFiles("harness", dirs);
  assert.ok(harness.includes(join(second, "watch-pr.test.mjs")));
  assert.equal(harness.length, HARNESS_TESTS.length);
  // The env seam carries several directories joined by the path delimiter.
  const run = runCli(["pr"], dirs.join(delimiter));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\bpass 2\b/);
  // The same suite name in both directories is the copy a move left behind.
  writeFileSync(join(second, "a.test.mjs"), PASSING);
  assert.throws(() => laneFiles("pr", dirs), /duplicate suite a/);
  rmSync(join(second, "a.test.mjs"));
  // A ledger name in neither directory is still missing.
  rmSync(join(second, "watch-pr.test.mjs"));
  assert.throws(() => laneFiles("harness", dirs), /watch-pr .* is listed but missing/);
});

test("AC3: a ledger name with no file behind it throws, and the CLI exits 1 naming it", (t) => {
  const dir = fixtureDir(t, { omit: ["watch-pr"], extra: { "a.test.mjs": PASSING } });
  assert.throws(() => laneFiles("pr", dir), /test-lanes: watch-pr .* is listed but missing/);
  assert.throws(() => laneFiles("harness", dir), /watch-pr .* is listed but missing/);
  for (const lane of LANES) {
    const run = runCli([lane], dir);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /watch-pr .* is listed but missing/);
  }
});

function assertMainGuardFiresThroughSymlink(t, clean) {
  const link = join(mkdtempSync(join(tmpdir(), "mw-test-lanes-link-")), "test-lanes.mjs");
  t.after(() => rmSync(dirname(link), { recursive: true, force: true }));
  symlinkSync(RUNNER, link);
  const linked = runCli(["bogus"], clean, link);
  assert.equal(linked.status, 2, `${linked.stdout}${linked.stderr}`);
  assert.match(linked.stderr, /^usage: /);
}

test("AC4: the CLI passes node --test's exit code through, exits 2 with usage on bad arguments and 1 on an empty lane", (t) => {
  const mixed = fixtureDir(t, { extra: { "a.test.mjs": PASSING, "b.test.mjs": FAILING } });
  const red = runCli(["pr"], mixed);
  assert.equal(red.status, 1, red.stderr);
  // Reporter-agnostic (`# fail 1` under tap, `ℹ fail 1` under spec).
  assert.match(red.stdout, /\bfail 1\b/);

  const clean = fixtureDir(t, { extra: { "a.test.mjs": PASSING } });
  const green = runCli(["pr"], clean);
  assert.equal(green.status, 0, green.stderr);
  assert.match(green.stdout, /\bpass 1\b/);
  assert.match(green.stdout, /\bfail 0\b/);

  for (const args of [[], ["foo"], ["pr", "harness"]]) {
    const usage = runCli(args, clean);
    assert.equal(usage.status, 2, `${JSON.stringify(args)}: ${usage.stderr}`);
    assert.match(usage.stderr, /^usage: node scripts\/test-lanes\.mjs <pr\|harness>/);
  }

  const onlyLedger = fixtureDir(t);
  const empty = runCli(["pr"], onlyLedger);
  assert.equal(empty.status, 1, empty.stderr);
  assert.match(empty.stderr, /the pr lane has no test files/);

  // Through a symlink the main guard still fires: argv[1] arrives unresolved
  // while import.meta.url is resolved, and a bare equality would skip main() and
  // exit 0 with no usage — the silent green (measured before realpath).
  assertMainGuardFiresThroughSymlink(t, clean);
});

test("AC5: no harness subject script is run by a root or workspace package.json script", () => {
  const manifests = ["package.json"];
  for (const group of ["apps", "packages"]) {
    for (const name of readdirSync(join(ROOT, group))) {
      manifests.push(join(group, name, "package.json"));
    }
  }
  const scriptLines = manifests.flatMap((manifest) => {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(ROOT, manifest), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
      throw error;
    }
    return Object.values(parsed.scripts ?? {}).map((value) => `${manifest}: ${value}`);
  });
  assert.ok(
    scriptLines.length > 20,
    `read ${scriptLines.length} script values — too few manifests`,
  );
  // The net catches: a name CI does run (`check-int-preconditions`, via the
  // workspaces' `test:int` scripts) is listed here to prove the instrument fires.
  assert.ok(
    scriptLines.some((line) => line.includes("check-int-preconditions.mjs")),
    "the reverse net stopped seeing check-int-preconditions in a test:int script",
  );
  for (const name of HARNESS_TESTS) {
    for (const extension of ["mjs", "ts", "mts"]) {
      const file = `${name}.${extension}`;
      const hits = scriptLines.filter((line) => line.includes(file));
      assert.deepEqual(
        hits,
        [],
        `${file} is run by a package.json script — it belongs in the pr lane`,
      );
    }
  }
});

test("AC6: `pnpm run test:harness` runs every harness-lane suite and no pr-lane one", (t) => {
  const dir = fixtureDir(t, { extra: { "pr-only.test.mjs": FAILING } });
  const run = spawnSync("pnpm", ["run", "test:harness"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, MW_TEST_LANES_DIR: dir },
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, new RegExp(`\\bpass ${HARNESS_TESTS.length}\\b`));
  assert.match(run.stdout, /\bfail 0\b/);
  assert.doesNotMatch(run.stdout, /\bfail [1-9]/);
});

test("a run's os.tmpdir() is a parent of the runner's own, under its TMPDIR, gone when it ends", (t) => {
  const tmp = laneTmp(t);
  const seen = join(laneTmp(t), "seen");
  const dir = fixtureDir(t, {
    extra: { "a.test.mjs": suite(`fs.writeFileSync(${JSON.stringify(seen)}, tmpdir());`) },
  });
  const run = runCli(["pr"], dir, RUNNER, { TMPDIR: tmp });
  assert.equal(run.status, 0, run.stderr);
  const parent = readFileSync(seen, "utf8");
  assert.equal(dirname(parent), tmp);
  assert.match(basename(parent), new RegExp(`^mw-test-lane-${run.pid}-[A-Za-z0-9]{6}$`));
  assert.deepEqual(readdirSync(tmp), []);
});

test("a green run that left a temp directory exits 1 naming it, and the parent is gone", (t) => {
  const tmp = laneTmp(t);
  const dir = fixtureDir(t, { extra: { "a.test.mjs": suite(LEAVES_ONE) } });
  const run = runCli(["pr"], dir, RUNNER, { TMPDIR: tmp });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /\bfail 0\b/);
  assert.match(run.stderr, /the pr lane passed, but 1 temp entry was left behind/);
  assert.match(run.stderr, /^ {2}left-behind-[A-Za-z0-9]{6}$/m);
  assert.deepEqual(readdirSync(tmp), []);
});

test("node-compile-cache is the one name a green run may leave — the exact name, not a prefix", (t) => {
  const tmp = laneTmp(t);
  const exact = fixtureDir(t, { extra: { "a.test.mjs": suite(leaves("node-compile-cache")) } });
  const green = runCli(["pr"], exact, RUNNER, { TMPDIR: tmp });
  assert.equal(green.status, 0, green.stderr);
  const longer = fixtureDir(t, { extra: { "a.test.mjs": suite(leaves("node-compile-cache-x")) } });
  const red = runCli(["pr"], longer, RUNNER, { TMPDIR: tmp });
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stderr, /^ {2}node-compile-cache-x$/m);
  assert.deepEqual(readdirSync(tmp), []);
});

test("a red run keeps node --test's exit code and says nothing of what it left; the parent is gone", (t) => {
  const tmp = laneTmp(t);
  const dir = fixtureDir(t, {
    extra: { "a.test.mjs": suite(LEAVES_ONE, 'throw new Error("boom");') },
  });
  const run = runCli(["pr"], dir, RUNNER, { TMPDIR: tmp });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /\bfail 1\b/);
  assert.doesNotMatch(run.stderr, /left behind/);
  assert.deepEqual(readdirSync(tmp), []);
});

test("a dead runner's parent is removed before the run; every other name stays", (t) => {
  const tmp = laneTmp(t);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const stale = join(tmp, `mw-test-lane-${dead}-AbC123`);
  mkdirSync(join(stale, "nested"), { recursive: true });
  const kept = [
    `mw-test-lane-${process.pid}-AbC123`, // its runner is alive: this process
    "mw-test-lane-1-AbC123", // pid 1 exists, whether or not this user may signal it
    "mw-test-lane-abc-AbC123", // no pid to read
    `other-${dead}-AbC123`, // not a lane parent
  ];
  for (const name of kept) mkdirSync(join(tmp, name));
  const file = `mw-test-lane-${dead}-XyZ789`; // the shape, but a file
  writeFileSync(join(tmp, file), "");
  const dir = fixtureDir(t, { extra: { "a.test.mjs": PASSING } });
  const run = runCli(["pr"], dir, RUNNER, { TMPDIR: tmp });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(stale), false);
  assert.deepEqual(readdirSync(tmp).sort(), [...kept, file].sort());
});

test("a suite's environment carries maintenance.auto=false after the git pairs that were there", (t) => {
  const seen = join(laneTmp(t), "seen");
  const dir = fixtureDir(t, {
    extra: {
      "a.test.mjs": suite(
        `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("GIT_CONFIG_")))));`,
      ),
    },
  });
  // Started without the pairs this process inherited from a runner of its own.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_CONFIG_")),
  );
  const before = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "t",
  };
  const run = spawnSync(process.execPath, [RUNNER, "pr"], {
    encoding: "utf8",
    env: { ...env, MW_TEST_LANES_DIR: dir, ...before },
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), {
    ...before,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "false",
  });
});
