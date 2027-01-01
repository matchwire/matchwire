// Treat scripts and harness suites as one set so a copied file cannot run twice
// (ADR-0220). New suites run on every PR by default. Only list suites whose subjects and
// inputs all trigger the harness job. A suite that judges other tracked content would
// otherwise miss relevant changes. Give each run a private temporary directory to detect
// leaks without touching another checkout's fixtures. Disable automatic Git maintenance
// in local fixtures so it cannot race cleanup.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gitFixtureEnv } from "../packages/harness/src/git-fixture-env.mjs";

/** Base names (no `.test.mjs`) of the harness-lane suites, sorted; launcher per line. */
export const HARNESS_TESTS = [
  "check-app-edition", // harness/.apm/skills (verify)
  "check-db-port", // justfile
  "check-ee-dev-fresh", // justfile
  "dev-auth-base-url", // justfile
  "ee-dev", // justfile
  "egress-proxy", // update-reader container
  "ensure-deps", // harness/ hook
  "env-block", // worktree-create + ee-dev lib
  "error-apply", // a scheduled run of the repository that holds the error queue
  "error-reader", // started by a workflow of the repository that holds the error queue
  "error-verdict", // error-reader lib
  "format-changed", // harness/ hook
  "graphify-refresh", // lefthook + harness/ hook
  "guard-agent-background", // harness/ hook
  "guard-bash-background", // harness/ hook
  "guard-subagent-sendmessage", // harness/ hook
  "isolated-reader", // update-reader lib
  "layer-checks", // watch-pr lib
  "merged-gates", // justfile
  "model-relay", // update-reader container
  "open-stack", // justfile
  "post-write", // harness/ hook
  "progress-ledger", // justfile
  "required-missing", // watch-pr lib
  "stop-gate", // harness/ hook
  "sync-main-checkout", // justfile + harness/.apm/skills (ship-issue)
  "test-int", // justfile
  "unit-activity", // github-unit lib
  "update-apply", // harness/.apm/skills (apply-update-verdicts)
  "update-reader", // .github/workflows/update-reader.yml
  "update-verdict", // update-reader lib
  "verify-stack-sync", // harness/.apm/skills (ship-issue)
  "watch-pr", // harness/.apm/skills (ship-issue)
  "watch-pr-quota", // harness/.apm/skills (ship-issue)
  "watch-pr-stack", // harness/.apm/skills (ship-issue)
  "watch-snapshot", // watch-pr transport
  "worktree-clean", // justfile
  "worktree-create", // justfile
  "worktree-sweep", // justfile
];

export const LANES = ["pr", "harness"];

const TEST_SUFFIXES = [".test.mjs", ".test.ts", ".test.mts"];
const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
/** The published harness package's sources, their suites beside them. */
const HARNESS_SRC_DIR = join(SCRIPTS_DIR, "..", "packages", "harness", "src");

/**
 * The directories the lanes are read from. `MW_TEST_LANES_DIR` is the test-only
 * injection seam (the `MW_*_CHECK_ROOT` shape of the check-* guards): one
 * directory, or several joined by the platform's path delimiter; the default
 * is this file's own `scripts/` and `packages/harness/src/`.
 */
function lanesDirs() {
  const seam = process.env.MW_TEST_LANES_DIR;
  return seam === undefined ? [SCRIPTS_DIR, HARNESS_SRC_DIR] : seam.split(delimiter);
}

function markSuitePresent(file, suffix, present, dir) {
  const name = file.slice(0, -suffix.length);
  if (present.has(name)) throw new Error(`test-lanes: duplicate suite ${name}`);
  present.set(name, join(dir, file));
}

/**
 * Absolute paths of the test files in `lane`, sorted by suite name. `harness`
 * is the ledger; `pr` is everything else — so a file is in exactly one lane and
 * the two lanes together are the whole of every directory walked (`dirs`: one
 * path or several). A ledger entry with no file behind it throws: a deleted or
 * renamed suite must leave the ledger in the same commit.
 */
export function laneFiles(lane, dirs = lanesDirs()) {
  if (!LANES.includes(lane)) {
    throw new Error(`test-lanes: unknown lane ${JSON.stringify(lane)} (pr | harness)`);
  }
  const present = new Map();
  for (const dir of typeof dirs === "string" ? [dirs] : dirs) {
    for (const file of readdirSync(dir)) {
      const suffix = TEST_SUFFIXES.find((candidate) => file.endsWith(candidate));
      if (!suffix) continue;
      markSuitePresent(file, suffix, present, dir);
    }
  }
  const missing = HARNESS_TESTS.filter((name) => !present.has(name));
  if (missing.length > 0) {
    throw new Error(
      missing
        .map((name) => `test-lanes: ${name} (${TEST_SUFFIXES.join(", ")}) is listed but missing`)
        .join("\n"),
    );
  }
  const harness = new Set(HARNESS_TESTS);
  return [...present.keys()]
    .filter((name) => harness.has(name) === (lane === "harness"))
    .sort()
    .map((name) => present.get(name));
}

const LANE_PARENT = /^mw-test-lane-(\d+)-[A-Za-z0-9]{6}$/;
/** The one name a green run may leave: a tool's cache, the same name every run. */
const UNCOUNTED_LEFTOVER = "node-compile-cache";

function isGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/**
 * Removes the lane parents under `base` whose runner no longer exists. It
 * asserts nothing: an entry it cannot read or remove, or that someone else
 * removed first, is left alone, and so is every name it does not recognise.
 */
function sweepDeadLaneParents(base) {
  let names = [];
  try {
    names = readdirSync(base);
  } catch {}
  for (const name of names) {
    const match = LANE_PARENT.exec(name);
    if (!match || !isGone(Number(match[1]))) continue;
    try {
      if (lstatSync(join(base, name)).isDirectory()) {
        rmSync(join(base, name), { recursive: true, force: true });
      }
    } catch {}
  }
}

/** Runs `node --test` under `baseEnv`, inside a temp parent of its own; `left` is what a green run left there. */
function spawnNodeTest(files, baseEnv) {
  sweepDeadLaneParents(tmpdir());
  const parent = mkdtempSync(join(tmpdir(), `mw-test-lane-${process.pid}-`));
  const env = { ...baseEnv, TMPDIR: parent };
  delete env.NODE_TEST_CONTEXT;
  try {
    const child = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", env });
    const left =
      child.status === 0
        ? readdirSync(parent)
            .filter((name) => name !== UNCOUNTED_LEFTOVER)
            .sort()
        : [];
    return { child, left };
  } finally {
    try {
      rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      process.stderr.write(`test-lanes: could not remove ${parent}: ${error.message}\n`);
    }
  }
}

function main(argv) {
  const [lane, ...rest] = argv;
  const hasBadArguments = lane === undefined || rest.length > 0 || !LANES.includes(lane);
  if (hasBadArguments) {
    process.stderr.write("usage: node scripts/test-lanes.mjs <pr|harness>\n");
    return 2;
  }
  let files;
  try {
    files = laneFiles(lane);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  if (files.length === 0) {
    process.stderr.write(
      `test-lanes: the ${lane} lane has no test files in ${lanesDirs().join(", ")}\n`,
    );
    return 1;
  }
  // The suites' environment is built before the temp parent exists, so a
  // refusal leaves nothing behind.
  let baseEnv;
  try {
    baseEnv = gitFixtureEnv(process.env);
  } catch (error) {
    process.stderr.write(`test-lanes: ${error.message}\n`);
    return 1;
  }
  // `node --test` marks its children with NODE_TEST_CONTEXT, and a `node --test`
  // started under that mark runs NO files ("called recursively … skipping") at
  // exit 0 — measured. This runner is always a fresh top-level run, so the mark
  // never describes it; dropping it keeps the exit code below a real verdict
  // when a test file spawns this runner (scripts/test-lanes.test.mjs does).
  let run;
  try {
    run = spawnNodeTest(files, baseEnv);
  } catch (error) {
    process.stderr.write(
      `test-lanes: could not make the lane's temp directory: ${error.message}\n`,
    );
    return 1;
  }
  const { child, left } = run;
  if (child.error) {
    process.stderr.write(`test-lanes: could not start node --test: ${child.error.message}\n`);
    return 1;
  }
  if (child.status === null) {
    process.stderr.write(`test-lanes: node --test ended by signal ${child.signal}\n`);
    return 1;
  }
  if (left.length > 0) {
    process.stderr.write(
      `test-lanes: the ${lane} lane passed, but ${left.length} temp ${left.length === 1 ? "entry was" : "entries were"} left behind — a test made these under os.tmpdir() and never removed them. Remove them in the test file that makes them (node:test \`after\`):\n${left.map((name) => `  ${name}\n`).join("")}`,
    );
    return 1;
  }
  return child.status;
}

// realpath both sides (the check-int-preconditions.mjs idiom): argv[1] is not
// resolved while import.meta.url is, so a symlinked checkout would skip main()
// and exit 0 — the silent green this runner exists to refuse.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(main(process.argv.slice(2)));
}
