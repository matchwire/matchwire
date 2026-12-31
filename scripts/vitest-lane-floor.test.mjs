// Drift guard for the shared unit-lane floor (docs/decisions/0178): every
// package that `pnpm test` runs through vitest must start from
// `unitLaneDefaults` in the root vitest.base.ts, and the floor must be a single
// number living in a single file.
//
// The flake this exists to prevent is not hypothetical. `pnpm test` is
// `turbo run test`, one `vitest run` per package; each sizes its pool from the
// whole machine, so the lanes starve each other and a wall-clock `testTimeout`
// stops measuring work. Five lanes were caught by vitest's inherited 5s default
// that way (db, web, evals, mcp and the edition lane the tree carried at the
// time) — mcp had already patched it locally, which is exactly the per-lane
// divergence test (iii) now forbids.
//
// (i) coverage: each vitest lane's config spreads the shared floor; (ii) cache
// honesty: the root `test` task hashes vitest.base.ts, or raising the floor
// replays every lane from cache and ships nothing; (iii) single source: no unit
// lane re-declares a shared knob locally; (iv) the pool cap stays keyed on
// `TURBO_HASH`, so it binds under the fan-out and leaves a standalone run at
// full width; (v) no per-test timeout argument sits at or below the floor.
//
// (v) is the same rule as (iii) one level down, and it is DELIBERATELY
// asymmetric. A per-test argument LARGER than the floor is a real decision —
// the repo-walking sweeps carry `SWEEP_TIMEOUT_MS = 60_000` because they cost
// more than any ordinary test, and the floor is a floor, not a ceiling. An
// argument at or below the floor is never a decision: below it silently
// NARROWS the lane's budget for the one test that asked for headroom, and
// equal to it restates the floor's number in a second place, where the next
// change to vitest.base.ts will not reach. Both are the per-test whack-a-mole
// this ADR replaced.
//
// The detector sanitizes strings and comments, then balance-scans the argument
// list of every `it(`/`test(` call, so a numeric literal elsewhere in a test
// body cannot be mistaken for a timeout. It reads the two places vitest takes a
// per-test timeout: the trailing argument, and the `timeout` key of an options
// object (`it(name, { timeout: 60_000 }, body)`). Either is a numeric literal
// or an identifier resolved through a file-local `const NAME = <number>`;
// anything else it cannot read as a number is ignored, so it under-reports
// rather than inventing violations — which is why the pins below assert the
// scope and all THREE spellings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unitLaneDefaults } from "../vitest.base.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_LAYERS = ["apps", "packages"];

/** The export every unit lane spreads, and the file that defines it. */
const FLOOR_EXPORT = "unitLaneDefaults";
const BASE_FILE = "vitest.base.ts";

/**
 * Knobs the floor holds: one value, one file, no per-lane copies. `sequence` is
 * the dispatch order (the `LaneSequencer` beside the floor), which a lane
 * stating its own would take back from the shared decision.
 */
const SHARED_KNOBS = ["testTimeout", "maxWorkers", "sequence"];

/**
 * The scripts `pnpm test` runs per package: the unit lane, and the release
 * lane that carries the unit tests whose result depends on a file a release
 * commit writes (`*.release.test.*`, docs/decisions/0062) — the same kind of test under the
 * same fan-out, so the same floor.
 */
const LANE_SCRIPTS = ["test", "test:release"];

/**
 * Packages whose `test` or `test:release` script drives vitest, as
 * `{ name, dir, config }` — `config` repo-relative, `name` carrying the
 * script when it is not `test`. A script that runs something else (the
 * `node --test` lanes in apps/docs and apps/web-e2e) is not a vitest lane and
 * carries no floor.
 */
function listVitestLanes() {
  const lanes = [];
  for (const layer of WORKSPACE_LAYERS) {
    for (const entry of readdirSync(join(REPO_ROOT, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = `${layer}/${entry.name}`;
      const manifestPath = join(REPO_ROOT, dir, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      for (const laneScript of LANE_SCRIPTS) {
        const script = manifest.scripts?.[laneScript] ?? "";
        if (!/\bvitest\b/.test(script)) continue;
        // `--config <file>` when the lane names one (packages/db keeps the
        // DB-free lane in vitest.unit.config.ts), else vitest's own default.
        const named = script.match(/--config[= ]+(\S+)/)?.[1];
        lanes.push({
          name: laneScript === "test" ? manifest.name : `${manifest.name} (${laneScript})`,
          dir,
          config: `${dir}/${named ?? "vitest.config.ts"}`,
        });
      }
    }
  }
  return lanes;
}

const lanes = listVitestLanes();

test("the workspace has vitest lanes to police", () => {
  assert.ok(lanes.length >= 15, `expected the vitest lanes to be discovered, saw ${lanes.length}`);
  // The release lanes are among them, each through its own config.
  assert.deepEqual(
    lanes.filter((lane) => lane.name.endsWith("(test:release)")).map((lane) => lane.config),
    [
      "apps/backend/vitest.release.config.ts",
      "apps/web/vitest.release.config.ts",
      "packages/mcp/vitest.release.config.ts",
    ],
  );
});

// --- (i) coverage -------------------------------------------------------------

test("every vitest lane spreads the shared floor from the root vitest.base.ts", () => {
  const gaps = [];
  for (const lane of lanes) {
    const path = join(REPO_ROOT, lane.config);
    if (!existsSync(path)) {
      gaps.push(`${lane.name}: no ${lane.config} — a lane without a config cannot carry the floor`);
      continue;
    }
    const source = readFileSync(path, "utf8");
    const imports = new RegExp(
      `import\\s*\\{[^}]*\\b${FLOOR_EXPORT}\\b[^}]*\\}\\s*from\\s*["'][^"']*vitest\\.base["']`,
    ).test(source);
    const spreads = new RegExp(`\\.\\.\\.\\s*${FLOOR_EXPORT}\\b`).test(source);
    if (!imports || !spreads)
      gaps.push(`${lane.name}: ${lane.config} does not spread ${FLOOR_EXPORT}`);
  }
  assert.deepEqual(
    gaps,
    [],
    `add \`...${FLOOR_EXPORT}\` (imported from the root ${BASE_FILE}) to the lane's \`test\` block`,
  );
});

// --- (ii) cache honesty -------------------------------------------------------

test("the root test and test:release tasks hash vitest.base.ts, so raising the floor cannot replay from cache", () => {
  const turboConfig = readFileSync(join(REPO_ROOT, "turbo.json"), "utf8");
  const tasks = JSON.parse(turboConfig.replace(/^\s*\/\/.*$/gm, "")).tasks;
  for (const laneScript of LANE_SCRIPTS) {
    const inputs = tasks[laneScript]?.inputs ?? [];
    assert.ok(
      inputs.includes(`$TURBO_ROOT$/${BASE_FILE}`),
      `turbo hashes \`${laneScript}\` package-scoped; declare $TURBO_ROOT$/${BASE_FILE} in tasks.${laneScript}.inputs`,
    );
    assert.ok(
      inputs.includes("$TURBO_DEFAULT$"),
      "declaring inputs replaces the default set — keep $TURBO_DEFAULT$ alongside it",
    );
    // The pool cap reads TURBO_HASH and the lane's name (test (iv) below).
    assert.deepEqual(tasks[laneScript]?.passThroughEnv, ["TURBO_HASH", "npm_package_name"]);
  }
});

// --- (iii) single source ------------------------------------------------------

test("no unit lane re-declares a shared knob — each is one value in one file", () => {
  const local = [];
  for (const knob of SHARED_KNOBS) {
    for (const lane of lanes) {
      if (!existsSync(join(REPO_ROOT, lane.config))) continue;
      const source = readFileSync(join(REPO_ROOT, lane.config), "utf8");
      if (new RegExp(`\\b${knob}\\s*:`).test(source)) local.push(`${lane.config}: ${knob}`);
    }
  }
  assert.deepEqual(
    local,
    [],
    `change it in ${BASE_FILE} instead — a local override is how the lanes diverged before`,
  );
});

// --- (iv) the pool cap binds under the fan-out, and only there ----------------

test("the pool cap binds where TURBO_HASH is set and nowhere else", () => {
  // Unconditional would tax every standalone `pnpm --filter … test` and watch
  // run for contention only the fan-out has; keyed on another variable, the
  // cap would never bind under turbo and the lanes would starve as before.
  // That turbo sets TURBO_HASH in every task is turbo's, not this file's.
  const { TURBO_HASH: _hash, npm_package_name: _name, ...env } = process.env;
  const base = pathToFileURL(join(REPO_ROOT, BASE_FILE)).href;
  const maxWorkers = (extra) => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { unitLaneDefaults } = await import(${JSON.stringify(base)});
process.stdout.write(JSON.stringify(unitLaneDefaults.maxWorkers ?? null));`,
      ],
      { encoding: "utf8", env: { ...env, ...extra } },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(maxWorkers({ TURBO_HASH: "0123456789abcdef" }), 2);
  assert.equal(maxWorkers({}), null);
});

// --- (v) a per-test argument may only RAISE the floor ------------------------

/** Directories with no authored test sources under them. */
const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".react-router",
  ".turbo",
  "coverage",
]);

/**
 * Unit-lane test files. `*.integration.test.ts` is every lane config's
 * exclusion and belongs to the `test:int` lanes, which set their 30s
 * independently (ADR-0056) — their larger per-test arguments are theirs to keep.
 */
const UNIT_TEST_FILE = /(?<!\.integration)\.test\.tsx?$/;

/** Blanks out string and comment CONTENT, preserving offsets and line breaks. */
function sanitize(source) {
  let out = "";
  let index = 0;
  const blank = (character) => (character === "\n" ? "\n" : " ");
  while (index < source.length) {
    const here = source[index];
    const next = source[index + 1];
    if (here === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") out += blank(source[index++]);
      continue;
    }
    if (here === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      const stop = close === -1 ? source.length : close + 2;
      while (index < stop) out += blank(source[index++]);
      continue;
    }
    if (here === '"' || here === "'" || here === "`") {
      out += " ";
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") {
          out += "  ";
          index += 2;
          continue;
        }
        const closing = source[index] === here;
        out += blank(source[index]);
        index += 1;
        if (closing) break;
      }
      continue;
    }
    out += here;
    index += 1;
  }
  return out;
}

/** Argument text of the call whose `(` sits at `open`, paren-balanced. */
function callArgumentText(source, open) {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    const here = source[index];
    if (here === "(" || here === "[" || here === "{") depth += 1;
    else if (here === ")" || here === "]" || here === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return null;
}

/** Split argument text on its top-level commas. */
function topLevelArguments(text) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const here = text[index];
    if (here === "(" || here === "[" || here === "{") depth += 1;
    else if (here === ")" || here === "]" || here === "}") depth -= 1;
    else if (here === "," && depth === 0) {
      args.push(text.slice(start, index));
      start = index + 1;
    }
  }
  args.push(text.slice(start));
  const trimmed = args.map((argument) => argument.trim());
  // A trailing comma leaves one empty tail; every other empty is a real
  // argument whose content sanitize() blanked (a string name), and dropping
  // those would miscount the arity the timeout position depends on.
  if (trimmed.at(-1) === "") trimmed.pop();
  return trimmed;
}

/**
 * The value text of the top-level `timeout` key when `argument` is an object
 * literal, else null. A shorthand `{ timeout }`, a spread and a quoted key are
 * not read.
 */
function optionsTimeoutText(argument) {
  if (!argument.startsWith("{") || !argument.endsWith("}")) return null;
  for (const property of topLevelArguments(argument.slice(1, -1))) {
    const value = property.match(/^timeout\s*:\s*([\s\S]+)$/)?.[1];
    if (value !== undefined) return value.trim();
  }
  return null;
}

/**
 * Every `it(`/`test(` (incl. `.each`/`.skipIf`) that states a timeout this
 * detector can read as a number: `shape` is "argument" for the trailing
 * argument and "options" for an options object's `timeout` key.
 */
function perTestTimeouts(file) {
  const raw = readFileSync(join(REPO_ROOT, file), "utf8");
  const source = sanitize(raw);
  const constants = new Map(
    [...source.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(\d[\d_]*)\s*;/g)].map(
      ([, name, literal]) => [name, Number(literal.replaceAll("_", ""))],
    ),
  );
  const found = [];
  for (const match of source.matchAll(/\b(?:it|test)(?:\.\w+(?:\([^)]*\))?)*\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const text = callArgumentText(source, open);
    if (text === null) continue;
    const args = topLevelArguments(text);
    if (args.length < 3) continue; // name + body only: no timeout stated
    const line = raw.slice(0, match.index).split("\n").length;
    const numberOf = (written) =>
      /^\d[\d_]*$/.test(written)
        ? Number(written.replaceAll("_", ""))
        : (constants.get(written) ?? null);
    const trailing = numberOf(args.at(-1));
    if (trailing !== null) found.push({ file, line, value: trailing, shape: "argument" });
    // The first argument is the test's name, never its options.
    for (const argument of args.slice(1)) {
      const written = optionsTimeoutText(argument);
      const value = written === null ? null : numberOf(written);
      if (value !== null) found.push({ file, line, value, shape: "options" });
    }
  }
  return found;
}

const unitTestFiles = (() => {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(`${dir}/${entry.name}`);
      } else if (entry.isFile() && UNIT_TEST_FILE.test(entry.name)) {
        files.push(`${dir}/${entry.name}`);
      }
    }
  };
  for (const layer of WORKSPACE_LAYERS) walk(layer);
  return files;
})();

const perTestOverrides = unitTestFiles.flatMap(perTestTimeouts);

/** The floor's own number, read from the export every lane spreads. */
const floorMs = unitLaneDefaults.testTimeout;

test("the sweep reaches the unit test files and reads all three spellings of a per-test timeout", () => {
  // A broken walk or a detector that silently parses nothing would otherwise
  // pass an empty set. Pin the scope, and pin one known example of EACH
  // spelling the detector must read — a bare literal argument, a file-local
  // constant argument and an options object's `timeout` key.
  assert.ok(
    unitTestFiles.length > 400,
    `expected the unit test files, saw ${unitTestFiles.length}`,
  );
  assert.ok(Number.isFinite(floorMs) && floorMs > 0, `read no testTimeout from ${BASE_FILE}`);
  const seen = (file) => perTestOverrides.some((override) => override.file === file);
  assert.ok(seen("apps/web/app/production-boot.test.ts"), "numeric literal argument not detected");
  assert.ok(
    seen("packages/db/src/open-thread-reachability.test.ts"),
    "SWEEP_TIMEOUT_MS constant argument not detected",
  );
  assert.ok(
    perTestOverrides.some(
      (override) =>
        override.shape === "options" &&
        override.file === "apps/backend/src/instrument-model-call-errors.release.test.ts",
    ),
    "options object `timeout` key not detected",
  );
});

test("no per-test timeout argument sits at or below the shared floor", () => {
  const narrowing = perTestOverrides
    .filter((override) => override.value <= floorMs)
    .map((override) => `${override.file}:${override.line} → ${override.value}ms`);
  assert.deepEqual(
    narrowing,
    [],
    `delete the argument and let the lane's ${floorMs}ms floor apply — only a LARGER budget is a decision`,
  );
});
