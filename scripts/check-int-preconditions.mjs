// Integration tests import workspace dependencies from `dist`. A stale build can silently
// test old code. Missing dependencies can also make Stryker omit tests and inflate its
// score. Run this check from the package manifest so stale builds cannot disable it. A
// checkout can advance source timestamps without changing the build hash. Stop even then
// because timestamps alone cannot prove a cached build is current. `just test-int` forces
// a rebuild of flagged packages. MW_SKIP_INT_PRECHECK=1 bypasses this check.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Source files that never reach `dist` — editing one must not flag a package. */
const NON_BUILT_SOURCE = /\.test\.(ts|tsx|mts)$/;

/** Walk up from `start` to the checkout root (the one that holds pnpm-workspace.yaml). */
function findRepoRoot(start) {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no pnpm-workspace.yaml found above ${start}`);
    dir = parent;
  }
}

/**
 * Workspace members as `name → { dir, built }`. `built` marks a package whose
 * consumers resolve it through `dist` (a dist-referencing entry point plus a
 * `build` script and a `src/` tree) — only those can go stale.
 *
 * Reads the single-level `<dir>/*` globs out of pnpm-workspace.yaml by naive
 * line parsing.
 */
export function readWorkspacePackages(root) {
  const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const globs = [];
  let inPackages = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^packages:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const entry = /^\s+-\s*["']?([^"'#]+?)["']?\s*$/.exec(line);
    if (entry) {
      globs.push(entry[1]);
      continue;
    }
    if (line.trim() !== "") break;
  }

  // Fail CLOSED: an unparsed workspace list would yield an empty dependency
  // closure and pass everything silently — the exact failure mode this gate
  // exists to end.
  if (globs.length === 0) {
    throw new Error(`no workspace globs parsed from ${join(root, "pnpm-workspace.yaml")}`);
  }

  const packages = new Map();
  for (const glob of globs) {
    if (!glob.endsWith("/*")) continue;
    const parent = join(root, glob.slice(0, -2));
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent)) {
      const dir = join(parent, entry);
      const manifestPath = join(dir, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (typeof manifest.name !== "string") continue;
      const entryPoints = JSON.stringify([manifest.main, manifest.module, manifest.exports]);
      packages.set(manifest.name, {
        dir,
        manifest,
        built:
          entryPoints.includes("dist") &&
          typeof manifest.scripts?.build === "string" &&
          existsSync(join(dir, "src")),
      });
    }
  }
  if (packages.size === 0) {
    throw new Error(`no workspace packages found under ${root}`);
  }
  return packages;
}

/**
 * Every workspace package `name` depends on, transitively, EXCLUDING itself:
 * a lane runs its own package from `src`, so its own `dist` is irrelevant and
 * flagging it would be a false positive.
 */
export function dependencyClosure(name, packages) {
  const seen = new Set();
  const queue = [name];
  while (queue.length > 0) {
    const current = queue.shift();
    const entry = packages.get(current);
    if (!entry) continue;
    const deps = { ...entry.manifest.dependencies, ...entry.manifest.devDependencies };
    for (const dep of Object.keys(deps)) {
      if (!packages.has(dep) || seen.has(dep) || dep === name) continue;
      seen.add(dep);
      queue.push(dep);
    }
  }
  return [...seen].sort();
}

/** Newest mtime (ms) under `dir`, or null when it holds no matching file. */
function latestMtime(dir, { skip = () => false } = {}) {
  if (!existsSync(dir)) return null;
  let newest = null;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || skip(entry.name)) continue;
      const { mtimeMs } = statSync(path);
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    }
  };
  walk(dir);
  return newest;
}

/**
 * Violations for `name`'s lane: every dependency whose `dist` is missing or
 * older than its `src`. All of them, not just the first — a single-violation
 * report turns one rebuild into a game of whack-a-mole.
 */
export function checkPreconditions(root, name, packages = readWorkspacePackages(root)) {
  const violations = [];
  for (const dep of dependencyClosure(name, packages)) {
    const entry = packages.get(dep);
    if (!entry?.built) continue;
    const src = latestMtime(join(entry.dir, "src"), {
      skip: (file) => NON_BUILT_SOURCE.test(file),
    });
    if (src === null) continue;
    const dist = latestMtime(join(entry.dir, "dist"));
    if (dist === null) {
      violations.push({ package: dep, reason: "missing", src, dist });
    } else if (dist < src) {
      violations.push({ package: dep, reason: "stale", src, dist });
    }
  }
  return violations;
}

const iso = (ms) => (ms === null ? "—" : new Date(ms).toISOString());

/** Why a stale dist matters, per caller: the integration lanes or `mutate`. */
const CONSEQUENCES = {
  integration: (name) => [
    `integration-test precondition failed: ${name} has stale build output`,
    "",
    `${name}'s integration tests load workspace dependencies from dist (ADR-0056).`,
    "A stale build can run old code and cause misleading SQL or vocabulary errors.",
  ],
  mutate: (name) => [
    `mutation-test precondition failed: ${name} has stale build output`,
    "",
    "No mutation run was started. StrykerJS would run",
    `${name}'s tests against its workspace dependencies' BUILT dist: a test file`,
    "that cannot load counts as no tests, so the score omits every mutant it would",
    "have killed, and an out-of-date dist runs OLD code (ADR-0045).",
  ],
};

/** Human-readable failure text: what is stale, why it matters, how to fix it. */
export function formatViolations(name, violations, { purpose = "integration" } = {}) {
  const width = Math.max(...violations.map((v) => v.package.length));
  const lines = violations.map((v) =>
    v.reason === "missing"
      ? `  - ${v.package.padEnd(width)}  dist/ is missing`
      : `  - ${v.package.padEnd(width)}  dist/ is older than src/ (${iso(v.dist)} < ${iso(v.src)})`,
  );
  const build = `pnpm turbo run build --filter=${name}^...`;
  // A dist that is only older by its timestamp: the plain build
  // hits turbo's cache and changes nothing, so the message names the one that works.
  const replayed = violations.some((v) => v.reason === "stale")
    ? [
        "If turbo answers `cache hit` and this still fails, only the timestamps of src",
        "moved (a rebase or a checkout rewrote the files): build without the cache.",
        "",
        `  ${build} --force`,
        "",
      ]
    : [];
  return [
    ...CONSEQUENCES[purpose](name),
    "",
    "Not up to date:",
    ...lines,
    "",
    "Rebuild, then re-run:",
    "",
    `  ${build}`,
    "",
    ...replayed,
    purpose === "mutate"
      ? `\`pnpm exec turbo run mutate --filter=${name}\` runs this build before it mutates, from turbo's cache when it has one. Escape hatch: MW_SKIP_INT_PRECHECK=1.`
      : "`just test-int` does this for you. Escape hatch: MW_SKIP_INT_PRECHECK=1.",
  ].join("\n");
}

/** Package under test: the first non-flag argument, else the manifest in cwd. */
function packageUnderTest(argv) {
  const named = argv.find((arg) => arg !== "" && !arg.startsWith("--"));
  if (named !== undefined) return named;
  const manifest = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
  return manifest.name;
}

function main() {
  if (process.env.MW_SKIP_INT_PRECHECK === "1") return;
  // MW_INT_PRECHECK_ROOT is a test-only seam so the CLI's exit-code contract
  // can run against a fixture workspace; only its test sets it.
  const root =
    process.env.MW_INT_PRECHECK_ROOT ?? findRepoRoot(dirname(fileURLToPath(import.meta.url)));
  const args = process.argv.slice(2);
  const name = packageUnderTest(args);
  const violations = checkPreconditions(root, name);
  if (violations.length === 0) return;
  const purpose = args.includes("--mutate") ? "mutate" : "integration";
  console.error(formatViolations(name, violations, { purpose }));
  process.exitCode = 1;
}

// realpath both sides: argv[1] is not resolved while import.meta.url is, so a
// symlinked checkout would skip main() and exit 0 — a silent pass, which is
// precisely what this gate must never do.
const mainModulePath = realpathSync(process.argv[1] ?? "");
if (mainModulePath === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
