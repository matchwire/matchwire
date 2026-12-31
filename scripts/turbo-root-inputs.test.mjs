// Drift guard for repo-reaching test tasks (docs/decisions/0062): a package
// whose tests read files it neither owns nor depends on must declare those
// trees in `test.inputs`, or turbo hashes only the package and a violation
// introduced elsewhere merges on a cache hit.
//
// (i) detector: resolve every package-escaping path expression in every test
// file to a real target, and drop the ones a workspace dependency edge already
// hashes in — the files the dependency's `build` hashes, which since (ix) are
// not its Markdown or its test files; (ii) coverage: each surviving target must actually appear in the
// task's hashed inputs, read back from the dry run — comparing against real
// hashed files rather than glob strings, so a declaration that misses one of
// several trees a package reads still fails; (iii) no stale declaration: a
// package whose tests read nothing outside it declares no repo-reaching
// input. A test file is held to the
// task that runs it: `*.release.test.*` to its package's `test:release`,
// `*.integration.test.*` to its `test:int`, every other to `test`.
//
// The path resolver understands the idioms this repo actually uses (a `..`
// chain from the file's own directory, and `const` bindings built from
// import.meta.url); anything it cannot resolve to a path that exists on disk is
// ignored, so the guard under-reports rather than inventing requirements. A
// target directory is satisfied by ANY hashed file under it — it proves the
// tree is wired in, not that a runtime walk visits only hashed bytes. Two
// shapes of a read by name are outside the resolver: a read made inside a
// module the test imports (only test files are read), and a name held in a
// list and joined onto the root where the list is walked (only the strings
// inside a `join`/`resolve` call are read — the root alone resolves, and the
// root is wired in by any one file outside the package). The test that holds
// such a list holds it against its own task's declared inputs instead, in
// both directions; a test that reads one file by name spells the name inside
// the call.
//
// (iv) the root manifest depends on no workspace package: turbo folds every
// internal dependency of the root `package.json` into the GLOBAL hash
// (`globalCacheInputs.hashOfInternalDependencies`) and offers no setting to
// leave one out, so while `@matchwire/harness` was a root devDependency a
// one-line change under `packages/harness/src/` re-hashed all 63 tasks. The
// public tree runs the package's members by path instead
// (`node packages/harness/src/<x>.mjs`).
//
// (v) no product workspace package depends on `@matchwire/harness` either:
// a dependent and its own dependents go cold on every harness commit (with
// `apps/backend` and `packages/evals` depending on it, the same one-line
// change moved 12 tasks — the harness's 3, backend's, evals' and web-e2e's;
// cutting backend alone still moved 12, evals alone 7, both 3), and the
// dependency crosses ADR-0250's distribution boundary: the harness is a
// consumer repository's registry devDependency, never the product's. A pure
// contract both sides need is copied, with its wire format pinned by spelling
// on each side.
//
// (vi) a `test`, `test:release`, `test:int` or `typecheck` task names every task it waits
// for that the package graph does not order: the root `dependsOn: ["^build"]` waits only
// for the builds of the package's own workspace dependencies, so a lane that
// runs another package's source by relative path, or reads its own `dist/`,
// starts before that build exists — red on a tree without dist, and green
// only by the accident of an earlier `pnpm build`. The declarations are a
// closed table read back from the dry run's `dependencies`, pinned from both
// sides: a row that loses its `dependsOn` fails, and so does a task that
// starts naming a build without a row here. A package-level `dependsOn`
// replaces the root's, so each lane's resolved definition is also held to
// still carry `^build`. The table pins declarations; it does not discover a
// new reader — that is a sweep over a tree without dist.
//
// (vii) a release commit re-runs the release lanes and nothing else: the
// files release-please writes — the root manifest, its own manifest and
// changelog, and every `extra-files` entry of release-please-config.json —
// are hashed by no cached task but a `test:release`, they are not global
// inputs, and no task waits for a `test:release`. A task's hash is its own
// inputs, its dependencies' hashes and the global inputs, so with those three
// held a release commit cannot move any other hash; one dry run says it,
// without a second tree to compare against. The same lane is where a test
// whose RESULT depends on those files lives: a test outside it that reads one
// turns red on (i)+(ii), since `test` no longer hashes it. A reader whose result
// does not depend on the value — a module that loads the version file to
// start — is not a test input and stays where it is.
//
// (viii) a glob over the whole repository leaves generated files out. An
// explicit `inputs` glob does not read `.gitignore`, so
// `$TURBO_ROOT$/apps/**/*.ts` hashes a `dist` type file, a route type file
// or a mutation sandbox as soon as one exists, and the task's hash then
// follows what an earlier command left in the tree rather than the source.
// The three tasks that carry such a glob negate the names those files live
// under, and two readings hold that: the real tree — the negations are the
// recorded ones, none of the three hashes a file git ignores, and every
// tracked `.ts`/`.tsx` under `apps/` and `packages/` is still hashed, no
// tracked file of any kind sitting under a negated name — and a
// workspace of its own under a temp directory, where the generated shapes
// are planted: the three hashes stay, a source edit moves them, and with the
// negations taken out of the copies the planted files are hashed. The real
// tree is never written to. A walker of the three tasks reads the names it
// leaves alone from the same negations, through a module each of the three
// packages holds (`src/testing/generated-names.ts`): the copies are one text,
// and only a test file imports one, since the module opens the package's
// `turbo.json` and a built package sits beside none. The import is read as a
// string the module spells, so a specifier assembled at run time is not seen.
// The names are then written in the three `turbo.json` files and here, and a
// module under the three packages' `src/` that spells two of them — as whole
// strings, or inside one regular expression — is a row of a closed table with
// the sentence saying what the names are there. A name assembled from parts
// or held as an object's bare key is not seen, and one name alone is a path
// segment, not a list.
//
// (ix) a build hashes what its tool reads. tsup and `tsc -p
// tsconfig.build.json` read the source their entries reach and their own
// configuration, so the root `build` leaves a package's Markdown, its test
// files and the Dockerfile at its root out of the hash; otherwise a README
// line moves the package's build and, through `^build`, every dependent's
// build, type check and tests. apps/web leaves the same three kinds out
// though Tailwind walks the package for class names: its stylesheet tells the
// walk not to read them (`@source not` in app/app.css, one line per
// negation), and the app's own test has Tailwind read those lines
// (apps/web/app-css-sources.test.ts). Three readings hold the rule. The real
// tree's dry run: the one build that hashes such a file is the docs', whose
// tool reads them, and every other build hashes every other tracked file of
// its package. The real tree's source: what `pnpm run build` runs in a
// package whose build is narrow is one of the two entry tools with no hook
// around it, or the web app's recorded pair; a tsup config is one
// `defineConfig` call over an object literal whose entries are plain source
// files and whose options are the recorded ones; the web app's declaration
// project compiles none of the three kinds, none of its modules hands Vite a
// pattern to read files by (`import.meta.glob`, or a dynamic import or a URL
// from the module whose path is assembled where it is passed), and its
// `public/`, copied whole into the build, holds none; and no module of the package spells the end of the path
// of a file the build leaves out, or a path out of the package onto another
// package's prose or test file. A workspace of its own, with the real
// dependency edges: an edit to prose, to test files or to the Dockerfile moves
// the edited package's own type check and no build; a source edit moves the
// build and everything after it. The module reader reads strings: a name or a
// path out of the package assembled from parts, a file met in a directory walk,
// a path spelled from the repository's root or from the working directory, and
// a specifier carrying a query are outside it — but for the web app's modules,
// where Vite reads `./NOTES.md?raw` as the file and the reader does too.
//
// (x) a type check hashes every file its compiler reads. `tsc --noEmit`
// follows imports out of the package — a helper importing another package's
// source or a locale catalog by relative path — and a file reached that way
// that the task does not hash lets an edit there replay the old green. Two
// results are set side by side, with no spelling read from either: the files
// TypeScript's own program holds for the package's `tsconfig.json` (built,
// never checked), and the files the dry run says the `typecheck` task, a
// task it waits for, or the global inputs hash. A tracked file in the first
// and not in the second is red, the package's own included. Untracked files are
// outside it: a dependency's `dist` belongs to (vi), `node_modules` to the
// lockfile. On a tree without `dist` an import of a dependency does not
// resolve, so a read reached only through its declarations is not seen; CI
// runs this after `pnpm build`. The reading says which files, not which part
// of one the result depends on.
//
// (xi) a negation inside a tree a test walks is the pair of the walk. (i)+(ii)
// read a directory as wired in once ANY file under it is hashed, so they stay
// green when a task's inputs negate part of a tree its test walks whole — and
// turbo then replays a result over a file the walk read. One such pair
// exists: the web app's LLM seam guard walks `packages/mcp/src` without its
// test files, and `@matchwire/web#test` leaves those names out of the hash,
// so a pull request that edits only an MCP test file does not re-run the web
// app's tests. The walk's side is the guard's own test (the tree it read
// holds no `.test.` name). The declaration's side is here, in two readings.
// The real tree's dry run: every tracked file under the tree whose name does
// not carry `.test.` is hashed by the task and no file whose name does is —
// a negation that widens, narrows or goes is red — and the web app's test
// files that reach the tree, a path under it or a directory above it short
// of the root are a closed table, so a second reader is an edit here, where
// whether it opens test files is asked. A workspace of its own: an edit to test
// files under the tree leaves every task of the web app still; an edit to a
// module or to a helper under `testing/` moves its test. The rule is held for
// this pair alone: which files a walk visits is not something a string reader
// can say, so every other directory target keeps (i)+(ii)'s reading.
//
// (xii) a test that walks from the root sits where the walk is hashed.
// (i)+(ii) take the repository's root as wired in once the task hashes ANY
// file outside its package, so a test that lists `apps/` and `packages/` from
// a task that hashes a few of their trees stays green here while turbo
// replays it over an edit to the rest. The three tasks of (viii) hash every
// tracked `.ts` and `.tsx` under both layers, and a sweep over the
// repository's source lives in one of them. The test files that bind the
// root or a layer and spell a listing call are a closed table, read from the
// real tree and pinned from both sides: a row in one of the three tasks
// carries a marker, and a row anywhere else carries a sentence saying where
// its walk stays — written by whoever read the walk, since a reader of
// strings finds who lists, never what a listing opens. Three limits stand. A
// walk made through a helper module is not seen, nor is a root bound by an
// idiom the resolver does not read, nor a listing spelled any other way than
// the six calls (one imported under another name, a `git ls-files` run in a
// child process). And a file opened by name is (i)+(ii)'s to hold, not this
// table's. Inside the three tasks the repo-wide hash is of `.ts` and `.tsx`,
// so a walk there that reads `.json` names the trees it reads it under, and
// the task's own inputs hash every tracked `.json` of each: the rows that
// spell `.json` are a second closed table, each with its trees (none, where
// the spelling is not a read). Two limits stand for it. A row's trees are its
// author's reading — the guard holds that they are hashed whole, not that the
// test stays inside them. And a walk that reads a fourth kind of file is not
// picked up by this table. A row of the three tasks also leaves alone what
// the task's inputs leave out: it binds what its package's
// `generatedNames()` returns and asks both sets — `.directories.has(…)`
// before it descends, `.files.has(…)` before it reads — or it is a row of a
// third closed table, with the sentence saying why its walk meets no
// generated file. The reading is of the program's shape: that the two calls
// are spelled on a name bound to a call of `generatedNames` in a file that
// spells the module's specifier — not that they stand where the walk
// branches, nor that the function called is the module's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix as posixPath, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE_LAYERS = ["apps", "packages"];
const ROOT_DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

/** `section:name` of every root dependency whose range is a `workspace:` link. */
export function rootWorkspaceDependencies(manifest) {
  return ROOT_DEPENDENCY_SECTIONS.flatMap((section) =>
    Object.entries(manifest[section] ?? {})
      .filter(([, range]) => typeof range === "string" && range.startsWith("workspace:"))
      .map(([name]) => `${section}:${name}`),
  );
}

const HARNESS = "@matchwire/harness";
const PACKAGE_DEPENDENCY_SECTIONS = [...ROOT_DEPENDENCY_SECTIONS, "peerDependencies"];

const HARNESS_DIR = "packages/harness";
/** A range that names the harness under another key: `workspace:@matchwire/harness@*`, `npm:@matchwire/harness@1`. */
const HARNESS_ALIAS = /^(?:workspace|npm):@matchwire\/harness(?:@|$)/;

/**
 * Whether `range`, declared by the manifest at `dir`, reaches the harness
 * under a key other than its name: a `workspace:`/`npm:` alias by name, or a
 * `link:`/`file:` path that resolves to `packages/harness`.
 */
function reachesHarness(dir, range) {
  if (typeof range !== "string") return false;
  if (HARNESS_ALIAS.test(range)) return true;
  const path = /^(?:link|file):(.*)$/.exec(range)?.[1];
  return (
    path !== undefined &&
    posixPath.normalize(posixPath.join(dir, path)).replace(/\/$/, "") === HARNESS_DIR
  );
}

/**
 * `dir:section` of every workspace manifest other than the harness's own that
 * names `@matchwire/harness` in any dependency section — by key whatever the
 * range (a registry range is the same dependency edge for turbo), or by a
 * range that reaches the harness under any key (`reachesHarness`).
 */
export function harnessDependents(packages) {
  return packages
    .filter((pkg) => pkg.name !== HARNESS)
    .flatMap((pkg) =>
      PACKAGE_DEPENDENCY_SECTIONS.filter((section) => {
        const entries = pkg.manifest[section] ?? {};
        return (
          HARNESS in entries ||
          Object.values(entries).some((range) => reachesHarness(pkg.dir, range))
        );
      }).map((section) => `${pkg.dir}:${section}`),
    );
}

const RELEASE_TASK = "test:release";
const INTEGRATION_TASK = "test:int";
const ORDERED_TASKS = new Set(["test", RELEASE_TASK, INTEGRATION_TASK, "typecheck"]);
/** The tasks a PR runs from the cache; `mutate` and the dev tasks are uncached. */
const CACHED_TASKS = ["build", "typecheck", "test", RELEASE_TASK, INTEGRATION_TASK];
/** The lanes only some packages have; the dry run prints a row for every package. */
const PARTIAL_LANES = new Set([RELEASE_TASK, INTEGRATION_TASK]);
/** What `turbo --dry=json` prints as the command of a task whose package has no such script. */
const NO_SCRIPT = "<NONEXISTENT>";

/** The files `release-type: node` writes for the root release besides `extra-files`. */
const RELEASE_STRATEGY_FILES = ["package.json", ".release-please-manifest.json", "CHANGELOG.md"];

/**
 * Repo-relative paths of every file a release commit writes: the node
 * strategy's own three and each `extra-files` entry, a bare path or an
 * object's `path`. The one release is the root's (`packages: { ".": {} }`),
 * so an entry's path is read from the repository root; a second release
 * path, or an entry that is a glob, is refused rather than guessed.
 */
export function releaseWrittenFiles(config) {
  // A package-level `extra-files` would be a second list this reader does
  // not see, so the root release is held to carrying no options of its own.
  assert.deepEqual(
    config.packages,
    { ".": {} },
    "release-please-config.json releases more than the root, or gives the root release its own options",
  );
  const extras = (config["extra-files"] ?? []).map((entry) => {
    if (typeof entry === "string") return entry;
    assert.ok(
      typeof entry?.path === "string" && entry.glob === undefined,
      `unreadable extra-files entry ${JSON.stringify(entry)}`,
    );
    return entry.path;
  });
  return [...RELEASE_STRATEGY_FILES, ...extras].map((path) => path.replace(/^\//, ""));
}

/**
 * `taskId: file` for every task other than a `test:release` whose hashed
 * inputs carry a file a release commit writes. `tasks` are the dry run's
 * (`taskId`, `task`, `directory`, `inputs` keyed by package-relative path).
 */
export function releaseFilesHashedOutsideReleaseLane(tasks, releaseFiles) {
  const written = new Set(releaseFiles);
  return tasks
    .filter((task) => task.task !== RELEASE_TASK)
    .flatMap((task) =>
      Object.keys(task.inputs ?? {})
        .map((key) => posixPath.normalize(posixPath.join(task.directory, key)))
        .filter((path) => written.has(path))
        .map((path) => `${task.taskId}: ${path}`),
    )
    .sort();
}

/** `taskId → dependency` for every task that waits for a `test:release`. */
export function releaseLaneDependents(tasks) {
  return tasks
    .flatMap((task) =>
      task.dependencies
        .filter((dependency) => dependency.endsWith(`#${RELEASE_TASK}`))
        .map((dependency) => `${task.taskId} → ${dependency}`),
    )
    .sort();
}

/**
 * `taskId → [dependency taskId]` for every `ORDERED_TASKS` task that waits
 * for a task the package graph alone would not put in front of it: its own
 * package's, or one of a package outside its workspace dependency closure.
 * Under the root `^build` every dependency is the build of a package inside
 * that closure, so whatever is left was named in a `dependsOn`. The closure
 * follows what turbo's package graph follows: a `workspace:` range in one of
 * three sections. A `peerDependencies` entry is not an edge there, and
 * neither is a workspace package's name under a registry range (measured on
 * turbo 2.10.12: a peer-only `workspace:*`, or `^99.0.0` under
 * `devDependencies`, adds nothing to the dependent's `test`; `workspace:*`
 * under `optionalDependencies` adds the build), so a build named for either
 * is a named build. `tasks` are the dry run's (`taskId`, `task`, `package`,
 * `dependencies`); `packages` carry `name` and `manifest`.
 */
export function namedDependencies(tasks, packages) {
  const workspaceNames = new Set(packages.map((pkg) => pkg.name));
  const direct = new Map(
    packages.map((pkg) => [
      pkg.name,
      ROOT_DEPENDENCY_SECTIONS.flatMap((section) => Object.entries(pkg.manifest[section] ?? {}))
        .filter(
          ([name, range]) =>
            workspaceNames.has(name) && typeof range === "string" && range.startsWith("workspace:"),
        )
        .map(([name]) => name),
    ]),
  );
  const closureOf = (name) => {
    const seen = new Set();
    const queue = [...(direct.get(name) ?? [])];
    while (queue.length > 0) {
      const next = queue.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(direct.get(next) ?? []));
    }
    return seen;
  };
  const named = {};
  for (const task of [...tasks].sort((a, b) => a.taskId.localeCompare(b.taskId))) {
    if (!ORDERED_TASKS.has(task.task)) continue;
    const closure = closureOf(task.package);
    const outside = task.dependencies
      .filter((dependency) => !closure.has(dependency.slice(0, dependency.lastIndexOf("#"))))
      .sort();
    if (outside.length > 0) named[task.taskId] = outside;
  }
  return named;
}

/**
 * TaskIds of the `ORDERED_TASKS` tasks whose resolved `dependsOn` no longer
 * carries `^build`: a package-level `dependsOn` replaces the root's instead of
 * adding to it, so a declaration that names only its extra build stops
 * waiting for the package's own dependencies.
 */
export function lanesWithoutUpstreamBuilds(tasks) {
  return tasks
    .filter((task) => ORDERED_TASKS.has(task.task))
    .filter((task) => !(task.resolvedTaskDefinition?.dependsOn ?? []).includes("^build"))
    .map((task) => task.taskId)
    .sort();
}

/**
 * Every task an `ORDERED_TASKS` task names beyond `^build`, with the read that
 * needs it. A new row states its read the same way. A release lane waits for
 * its own package's unit lane so the two never share the machine (the root
 * `test:release`).
 */
const NAMED_DEPENDENCIES = {
  "@matchwire/backend#test:release": ["@matchwire/backend#test"],
  // `client-address-dist.test.ts` loads this package's own `dist/`.
  "@matchwire/cache#test": ["@matchwire/cache#build"],
  // `src/version.release.test.ts` copies this package's own `dist/` into a
  // registry layout and imports it.
  "@matchwire/mcp#test:release": ["@matchwire/mcp#build", "@matchwire/mcp#test"],
  // `scrub-hooks-dist.test.ts` reads this package's own `dist/`.
  "@matchwire/observability#test": ["@matchwire/observability#build"],
  // `helpers/*.test.ts` run `apps/backend/src/testing/*` by relative path, and
  // that source imports `@matchwire/mcp` from its dist; web-e2e depends on
  // neither package.
  "@matchwire/web-e2e#test": ["@matchwire/backend#build"],
  // `helpers/fixed-quality-runner.ts` reaches the backend's source types, and
  // through them `@matchwire/mcp`'s `.d.ts`.
  "@matchwire/web-e2e#typecheck": ["@matchwire/backend#build"],
  // `app/testing/production-server.ts` boots this package's own `build/`.
  "@matchwire/web#test:int": ["@matchwire/web#build"],
  "@matchwire/web#test:release": ["@matchwire/web#test"],
};

/**
 * The root turbo.json adds the shared unit-lane floor (vitest.base.ts,
 * docs/decisions/0178) to EVERY `test` task through `globalDependencies`, so
 * no lane can opt out of it and neither guard below is about it;
 * `scripts/vitest-lane-floor.test.mjs` checks its correctness instead.
 */
const isRootSharedInput = (path) => /^(?:\.\.\/)+vitest\.base\.ts$/.test(path);
/**
 * The root `test:release` lists the root manifest, and a release lane with
 * `inputs` of its own lists it again: it is what the lane exists to read.
 */
const isRootSharedReleaseInput = (path) =>
  isRootSharedInput(path) || /^(?:\.\.\/)+package\.json$/.test(path);
/**
 * What every integration lane runs with and no test file names: the gate its
 * script calls first, and the workflow and the action that decide its
 * database. A package-level `inputs` replaces the root's, so each lane is held
 * to carrying all three.
 */
const INTEGRATION_SHARED_INPUTS = [
  "scripts/check-int-preconditions.mjs",
  ".github/workflows/ci.yml",
  ".github/actions/ephemeral-db/action.yml",
];
/**
 * Inputs an integration lane reads through a module or a child process, which
 * the resolver does not follow, each with the read that needs it.
 */
const INTEGRATION_INDIRECT_INPUTS = {
  // `testing/quality-revisions.ts` runs `pnpm install --frozen-lockfile` in a
  // second checkout of the tree.
  "@matchwire/backend": ["pnpm-lock.yaml", "pnpm-workspace.yaml"],
};
const isSharedInput = (pkg, lane, glob) => {
  if (lane === RELEASE_TASK) return isRootSharedReleaseInput(glob);
  if (lane !== INTEGRATION_TASK) return isRootSharedInput(glob);
  const path = glob.replace(/^(?:\.\.\/)+/, "");
  return [...INTEGRATION_SHARED_INPUTS, ...(INTEGRATION_INDIRECT_INPUTS[pkg.name] ?? [])].includes(
    path,
  );
};
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".react-router", ".turbo"]);
const TEST_FILE_PATTERN = /\.test\.(?:tsx?|mts|mjs|js)$/;
/** A test the release lane runs: each lane's vitest config reads the same name. */
const RELEASE_TEST_FILE_PATTERN = /\.release\.test\.(?:tsx?|mts|mjs|js)$/;
/** A test the integration lane runs, by the name each lane's vitest config reads. */
const INTEGRATION_TEST_FILE_PATTERN = /\.integration\.test\.(?:tsx?|mts|mjs|js)$/;
/** The task that runs `file`. */
const laneOf = (file) => {
  if (RELEASE_TEST_FILE_PATTERN.test(file)) return RELEASE_TASK;
  return INTEGRATION_TEST_FILE_PATTERN.test(file) ? INTEGRATION_TASK : "test";
};
const LANES = ["test", RELEASE_TASK, INTEGRATION_TASK];

const posix = (path) => path.split(sep).join("/");
/** A path as spelled, then as a module specifier resolves to a file: an extension added, `.js` for its TypeScript source. */
const asResolved = (path) => [
  path,
  ...[".ts", ".tsx", ".mts", ".mjs", ".js"].map((suffix) => `${path}${suffix}`),
  path.replace(/\.js$/, ".ts"),
  path.replace(/\.js$/, ".tsx"),
  path.replace(/\.mjs$/, ".mts"),
];
const repoRelative = (absolute) => posix(relative(REPO_ROOT, absolute));

/** Every workspace package as `{ name, dir, manifest, matchwireDeps }`, dir repo-relative. */
function listWorkspacePackages() {
  const packages = [];
  for (const layer of WORKSPACE_LAYERS) {
    for (const entry of readdirSync(join(REPO_ROOT, layer), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = `${layer}/${entry.name}`;
      const manifestPath = join(REPO_ROOT, dir, "package.json");
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const deps = { ...manifest.dependencies, ...manifest.devDependencies };
      packages.push({
        name: manifest.name,
        dir,
        manifest,
        matchwireDeps: new Set(Object.keys(deps).filter((d) => d.startsWith("@matchwire/"))),
      });
    }
  }
  return packages;
}

function listTestFiles(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(join(REPO_ROOT, current), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(`${current}/${entry.name}`);
      } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
        files.push(`${current}/${entry.name}`);
      }
    }
  };
  walk(dir);
  return files;
}

/** Quoted string literals of a `join(…)`/`resolve(…)` argument list, in order. */
function literalArguments(argumentText) {
  return [...argumentText.matchAll(/["']([^"'\n]*)["']/g)].map(([, literal]) => literal);
}

/** The argument text of every `join(…)` / `resolve(…)` call, paren-balanced. */
function pathCalls(source) {
  const calls = [];
  for (const match of source.matchAll(/\b(?:join|resolve)\s*\(/g)) {
    let depth = 1;
    let index = match.index + match[0].length;
    for (; index < source.length && depth > 0; index++) {
      if (source[index] === "(") depth++;
      else if (source[index] === ")") depth--;
    }
    if (depth === 0) calls.push(source.slice(match.index + match[0].length, index - 1));
  }
  return calls;
}

/**
 * `const NAME = <path expression>` bindings resolved to absolute directories.
 * Seeded with the file's own directory (`dirname(fileURLToPath(import.meta.url))`
 * and `new URL(".", import.meta.url)`), then iterated so a binding built from an
 * earlier one — the `REPO_ROOT` → `CONTRACTS` chain — resolves too.
 */
function resolveBindings(source, fileDir) {
  const bindings = new Map();
  const literalOrBinding = (token) => {
    const trimmed = token.trim();
    if (bindings.has(trimmed)) return bindings.get(trimmed);
    if (
      /^(?:dirname\s*\(\s*fileURLToPath|fileURLToPath)/.test(trimmed) ||
      /import\.meta\.url/.test(trimmed)
    )
      return fileDir;
    return null;
  };
  for (let pass = 0; pass < 4; pass++) {
    for (const [, name, expression] of source.matchAll(
      /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]*(?:\([^;]*\))?[^;\n]*);/g,
    )) {
      if (bindings.has(name)) continue;
      const [call] = pathCalls(expression);
      if (call === undefined) {
        const direct = literalOrBinding(expression);
        if (direct !== null) bindings.set(name, direct);
        continue;
      }
      const base = literalOrBinding(call.split(",")[0]);
      if (base === null) continue;
      bindings.set(name, resolve(base, ...literalArguments(call)));
    }
  }
  return bindings;
}

function addResolvedCandidate(call, candidates, from) {
  const segments = literalArguments(call).map((segment) => segment.split("${")[0]);
  if (segments.length > 0) candidates.add(resolve(from, ...segments));
}

/**
 * Repo-relative targets one test file reaches outside `packageDir`: literal
 * `../`-prefixed specifiers, and `join()`/`resolve()` calls rooted at the file's
 * directory or a resolved binding. A target counts only when it exists on disk,
 * which drops traversal strings used as test fixtures.
 */
function escapingTargets(file, packageDir) {
  return escapingTargetsOf(readFileSync(join(REPO_ROOT, file), "utf8"), file, packageDir);
}

/** `escapingTargets` over a source handed in: `file` says only where its `..` chains start. */
function escapingTargetsOf(source, file, packageDir) {
  const fileDir = join(REPO_ROOT, dirname(file));
  const bindings = resolveBindings(source, fileDir);
  const candidates = new Set();

  for (const [, literal] of source.matchAll(/["'`](\.\.\/[^"'`\n]*)["'`]/g)) {
    candidates.add(resolve(fileDir, literal.split("${")[0]));
  }
  for (const call of pathCalls(source)) {
    const base = call.split(",")[0].trim();
    const from =
      bindings.get(base) ?? (/import\.meta\.url|^__dirname$/.test(base) ? fileDir : null);
    if (from === null) continue;
    addResolvedCandidate(call, candidates, from);
  }

  const targets = new Set();
  for (const candidate of candidates) {
    // As spelled, or as a specifier resolves: an import names a module without
    // its extension, or by `.js` for its TypeScript source.
    const target = asResolved(repoRelative(candidate)).find((path) =>
      existsSync(join(REPO_ROOT, path)),
    );
    if (
      target === undefined ||
      // outside the repo entirely
      target.startsWith("..") ||
      target === packageDir ||
      target.startsWith(`${packageDir}/`)
    )
      continue;
    targets.add(target);
  }
  return targets;
}

/**
 * One `turbo run build typecheck test test:release test:int --dry=json`;
 * returns the run's global inputs and its tasks by taskId — every cached task
 * a PR runs. A package without a script still gets a row for the task (command
 * `<NONEXISTENT>`, nothing runs). For the release and integration lanes those
 * rows are dropped: the root task's inputs, and the release lane's wait for
 * `test`, would otherwise read as lanes that do not exist.
 */
function dryRun() {
  const result = spawnSync("pnpm", ["exec", "turbo", "run", ...CACHED_TASKS, "--dry=json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
  });
  assert.equal(result.status, 0, `turbo dry run failed: ${result.stderr}`);
  const run = JSON.parse(result.stdout);
  return {
    globalFiles: Object.keys(run.globalCacheInputs.files),
    tasks: new Map(
      run.tasks
        .filter((task) => !(PARTIAL_LANES.has(task.task) && task.command === NO_SCRIPT))
        .map((task) => [task.taskId, task]),
    ),
  };
}

const workspacePackages = listWorkspacePackages();
const byDir = [...workspacePackages].sort((a, b) => b.dir.length - a.dir.length);
const ownerOf = (target) =>
  byDir.find((pkg) => target === pkg.dir || target.startsWith(`${pkg.dir}/`)) ?? null;

const { globalFiles, tasks } = dryRun();

/** Hashed inputs of a package's `lane` task, as repo-relative paths. */
function hashedInputs(pkg, lane) {
  const inputs = tasks.get(`${pkg.name}#${lane}`)?.inputs ?? {};
  return Object.keys(inputs).map((key) => repoRelative(resolve(REPO_ROOT, pkg.dir, key)));
}

let trackedMemo;
/** `trackedFiles()`, read once. */
const trackedOnce = () => {
  trackedMemo ??= trackedFiles();
  return trackedMemo;
};

/**
 * Whether a dependency edge hashes `target` into its dependents: `^build`
 * folds the owner's `build` hash in — a package without a build script has
 * the task and its hash all the same — and that hash carries the files the
 * build hashes, not the package's Markdown, test files or Dockerfile, which
 * the root `build` leaves out ((ix) below). So the edge covers a target only
 * when the build hashes every tracked file at or under it; `trackedPaths` and
 * `buildInputs` are repo-relative.
 */
export function coveredByBuildEdge(target, trackedPaths, buildInputs) {
  const hashed = new Set(buildInputs);
  return trackedPaths
    .filter((path) => path === target || path.startsWith(`${target}/`))
    .every((path) => hashed.has(path));
}

/** Targets the tests of a package's `lane` read that no workspace dependency edge hashes in. */
function escapingTargetsNeedingDeclaration(pkg, lane) {
  const needed = new Map();
  for (const file of listTestFiles(pkg.dir)) {
    if (laneOf(file) !== lane) continue;
    for (const target of escapingTargets(file, pkg.dir)) {
      const owner = ownerOf(target);
      if (
        owner &&
        pkg.matchwireDeps.has(owner.name) &&
        coveredByBuildEdge(target, trackedOnce(), hashedInputs(owner, "build"))
      )
        continue;
      if (!needed.has(target)) needed.set(target, file);
    }
  }
  return needed;
}

// --- (i)+(ii) every escaping read is actually hashed --------------------------

test("every file a test reads outside its package is hashed into the task that runs it", () => {
  const gaps = [];
  for (const pkg of workspacePackages) {
    for (const lane of LANES) {
      const needed = escapingTargetsNeedingDeclaration(pkg, lane);
      if (needed.size === 0) continue;
      const inputs = hashedInputs(pkg, lane);
      for (const [target, file] of needed) {
        const isDirectory = statSync(join(REPO_ROOT, target)).isDirectory();
        const covered =
          target === ""
            ? inputs.some((input) => !input.startsWith(`${pkg.dir}/`))
            : inputs.some((input) =>
                isDirectory ? input.startsWith(`${target}/`) : input === target,
              );
        if (!covered)
          gaps.push(`${pkg.name}#${lane}: ${file} reads ${target || "the repo root"}, unhashed`);
      }
    }
  }
  assert.deepEqual(
    gaps,
    [],
    "add the tree to the task's `inputs` in the package's turbo.json using a $TURBO_ROOT$ glob — or, for a file a release commit writes, move the test to a `*.release.test.*` file: only `test:release` hashes those",
  );
  // …and the resolver reads a name where a call spells it, and only there. A
  // name held in a list and joined onto the root resolves the root alone, and
  // a read inside an imported module resolves nothing: neither shape is held
  // above, so each is held by the test that holds the list (the header).
  const rootBinding =
    'const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");\n';
  const resolved = (body) =>
    [...escapingTargetsOf(rootBinding + body, "packages/y/src/a.test.ts", "packages/y")].sort();
  assert.deepEqual(resolved('readFileSync(join(repoRoot, "docker", ".env.example"), "utf8");'), [
    "",
    "docker/.env.example",
  ]);
  assert.deepEqual(
    resolved(
      'const SOURCES = ["docker/.env.example"];\nSOURCES.map((rel) => readFileSync(join(repoRoot, rel), "utf8"));',
    ),
    [""],
  );
  // The same call-spelled read, placed in a module: read as that module it
  // resolves, and the test file that imports the module resolves nothing —
  // and only test files are handed to the resolver.
  assert.deepEqual(
    [
      ...escapingTargetsOf(
        `${rootBinding}export const gather = () => readFileSync(join(repoRoot, "mise.toml"), "utf8");`,
        "packages/y/src/inputs.ts",
        "packages/y",
      ),
    ].sort(),
    ["", "mise.toml"],
  );
  assert.deepEqual(
    [
      ...escapingTargetsOf(
        'import { gather } from "./inputs";\ngather();',
        "packages/y/src/a.test.ts",
        "packages/y",
      ),
    ],
    [],
  );
  // On the real tree: the evals turbo-input test imports the purpose catalog,
  // whose list names files outside the package, and resolves the root alone —
  // a resolver that began to follow imports would name them here.
  assert.deepEqual(
    [...escapingTargets("packages/evals/src/test-task-inputs.test.ts", "packages/evals")],
    [""],
  );
  // …and the edge reader FIRES on each shape it exists for, and only on those:
  // a dependency's test file, its README, a directory that holds either — not
  // a source file the build hashes, a directory of such files, or a path git
  // does not track (a `dist` the build itself writes).
  const paths = ["packages/y/src/a.ts", "packages/y/src/a.test.ts", "packages/y/README.md"];
  const built = ["packages/y/src/a.ts", "packages/y/contracts/b.json"];
  const covered = (target) =>
    coveredByBuildEdge(target, [...paths, "packages/y/contracts/b.json"], built);
  assert.deepEqual(
    [
      "packages/y/src/a.test.ts",
      "packages/y/README.md",
      "packages/y/src",
      "packages/y",
      "packages/y/src/a.ts",
      "packages/y/contracts",
      "packages/y/dist",
    ].filter((target) => !covered(target)),
    ["packages/y/src/a.test.ts", "packages/y/README.md", "packages/y/src", "packages/y"],
  );
});

test("no package declares repo-reaching test inputs it does not need", () => {
  const stale = workspacePackages.flatMap((pkg) =>
    LANES.filter((lane) => escapingTargetsNeedingDeclaration(pkg, lane).size === 0)
      .filter((lane) =>
        (tasks.get(`${pkg.name}#${lane}`)?.resolvedTaskDefinition?.inputs ?? []).some(
          (glob) => glob.startsWith("..") && !isSharedInput(pkg, lane, glob),
        ),
      )
      .map((lane) => `${pkg.name}#${lane}`),
  );
  assert.deepEqual(stale, [], "remove the unused `inputs` declaration");
});

// A vitest glob as a RegExp over a package-relative path: a double star and
// its slash are any depth, a single star stays within a segment.
function globPattern(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replaceAll("\u0000", "(?:.*/)?");
  return new RegExp(`^${escaped}$`);
}

// The string literals of the first `key: [ … ]` array in a vitest config's
// source, comment lines set aside. Only whole `//` lines: a glob spells the
// opening and the closing of a block comment itself.
function configGlobs(commented, key) {
  const source = commented.replace(/^\s*\/\/.*$/gm, "");
  const list = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(source)?.[1] ?? "";
  return [...list.matchAll(/["']([^"'\n]+)["']/g)].map(([, glob]) => glob);
}

/**
 * Every way a package's release lane and its file names disagree. The guards
 * above hold a test file to a task by its NAME; vitest runs it by the two
 * configs' globs. So the release config's `include` must be release-named
 * globs only, the unit config must exclude each of them by the same spelling,
 * and every release-named file must match one — or a file named for the
 * release lane sits where that glob does not reach, the unit lane runs it,
 * and the unit task hashes none of what it reads. `files` are
 * package-relative.
 */
export function releaseLaneMisses(files, releaseConfig, unitConfig) {
  const include = configGlobs(releaseConfig, "include");
  const misses = [];
  if (include.length === 0) misses.push("the release config states no include");
  // An `exclude` of its own would take a release file out of the one lane
  // that runs it.
  if (/\bexclude\s*:/.test(releaseConfig)) misses.push("the release config states an exclude");
  for (const glob of include) {
    if (!/\.release\.test\.[\w{},]+$/.test(glob))
      misses.push(`the release lane includes ${glob}, which is not a release test name`);
    if (!configGlobs(unitConfig, "exclude").includes(glob))
      misses.push(`the unit lane does not exclude ${glob}`);
  }
  const patterns = include.map(globPattern);
  for (const file of files) {
    if (!patterns.some((pattern) => pattern.test(file)))
      misses.push(`${file} is named for the release lane and its include does not match it`);
  }
  return misses;
}

/** The one spelling of a package's `test:release` script. */
const RELEASE_SCRIPT = "vitest run --config vitest.release.config.ts";

/** The config a package's vitest script names, package-relative. */
const vitestConfigOf = (script) =>
  /--config[= ]+(\S+)/.exec(script ?? "")?.[1] ?? "vitest.config.ts";

test("a release test file is run by the release lane and by no other: the two vitest configs agree with the name", () => {
  const misses = [];
  for (const pkg of workspacePackages) {
    const releaseScript = pkg.manifest.scripts?.[RELEASE_TASK];
    if (typeof releaseScript !== "string") continue;
    // The whole script: a file filter after the config would narrow the lane
    // below its include.
    if (releaseScript !== RELEASE_SCRIPT)
      misses.push(`${pkg.name}: its script is ${releaseScript}`);
    const read = (config) => readFileSync(join(REPO_ROOT, pkg.dir, config), "utf8");
    const files = listTestFiles(pkg.dir)
      .filter((file) => laneOf(file) === RELEASE_TASK)
      .map((file) => file.slice(pkg.dir.length + 1));
    for (const miss of releaseLaneMisses(
      files,
      read(vitestConfigOf(releaseScript)),
      read(vitestConfigOf(pkg.manifest.scripts?.test)),
    )) {
      misses.push(`${pkg.name}: ${miss}`);
    }
  }
  assert.deepEqual(
    misses,
    [],
    "put the file where the release lane's `include` reaches, and keep the same glob in the unit lane's `exclude`",
  );
  // …and the reader FIRES on each shape it exists for: a release-named file
  // beside the glob's directory, one in another extension, an include the unit
  // lane does not exclude, an include that is not a release name, and none.
  const releaseConfig = `export default defineConfig({ test: { ...unitLaneDefaults, include: ["app/**/*.release.test.ts"] } });`;
  const unitConfig = `export default defineConfig({ test: { exclude: [...configDefaults.exclude, "app/**/*.integration.test.ts", "app/**/*.release.test.ts"] } });`;
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts", "app/deep/er/b.release.test.ts"],
      releaseConfig,
      unitConfig,
    ),
    [],
  );
  assert.deepEqual(
    releaseLaneMisses(
      ["zz.release.test.ts", "app/c.release.test.tsx", "app/a.release.test.ts"],
      releaseConfig,
      unitConfig,
    ),
    [
      "zz.release.test.ts is named for the release lane and its include does not match it",
      "app/c.release.test.tsx is named for the release lane and its include does not match it",
    ],
  );
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts"],
      releaseConfig,
      unitConfig.replace(', "app/**/*.release.test.ts"', ""),
    ),
    ["the unit lane does not exclude app/**/*.release.test.ts"],
  );
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts"],
      releaseConfig.replace("app/**/*.release.test.ts", "app/**/*.test.ts"),
      unitConfig,
    ),
    [
      "the release lane includes app/**/*.test.ts, which is not a release test name",
      "the unit lane does not exclude app/**/*.test.ts",
    ],
  );
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts"],
      releaseConfig.replace("app/**/*.release.test.ts", "none/**/*.release.test.ts"),
      unitConfig.replace('"app/**/*.release.test.ts"', '"none/**/*.release.test.ts"'),
    ),
    ["app/a.release.test.ts is named for the release lane and its include does not match it"],
  );
  assert.deepEqual(
    releaseLaneMisses([], "export default defineConfig({ test: {} });", unitConfig),
    ["the release config states no include"],
  );
  // A glob in a comment is not a glob the lane runs by, on either side, and a
  // release config that excludes is refused whatever it excludes.
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts"],
      `// was include: ["app/**/*.release.test.ts"]\n${releaseConfig.replace("app/**/*.release.test.ts", "app/b.release.test.ts")}`,
      unitConfig,
    ),
    [
      "the unit lane does not exclude app/b.release.test.ts",
      "app/a.release.test.ts is named for the release lane and its include does not match it",
    ],
  );
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts"],
      releaseConfig,
      `// exclude: ["app/**/*.release.test.ts"]\nexport default defineConfig({ test: { exclude: [...configDefaults.exclude] } });`,
    ),
    ["the unit lane does not exclude app/**/*.release.test.ts"],
  );
  assert.deepEqual(
    releaseLaneMisses(
      ["app/a.release.test.ts"],
      releaseConfig.replace("include:", 'exclude: ["app/**/a.*"], include:'),
      unitConfig,
    ),
    ["the release config states an exclude"],
  );
});

test("a package runs a release lane exactly when it has release test files", () => {
  // A `*.release.test.*` file is excluded from the unit lane by name, so in a
  // package without the script and its task nothing would run it; a script
  // with no file left is a lane that judges nothing.
  const mismatched = workspacePackages
    .map((pkg) => ({
      name: pkg.name,
      files: listTestFiles(pkg.dir).filter((file) => laneOf(file) === RELEASE_TASK).length,
      script: typeof pkg.manifest.scripts?.[RELEASE_TASK] === "string",
      task: tasks.has(`${pkg.name}#${RELEASE_TASK}`),
    }))
    .filter(({ files, script, task }) => files > 0 !== script || script !== task)
    .map(({ name, files, script }) => `${name}: ${files} release test file(s), script ${script}`);
  assert.deepEqual(mismatched, []);
  // …and the three lanes exist, so the walk above judged something.
  assert.deepEqual(
    [...tasks.keys()].filter((taskId) => taskId.endsWith(`#${RELEASE_TASK}`)).sort(),
    [
      "@matchwire/backend#test:release",
      "@matchwire/mcp#test:release",
      "@matchwire/web#test:release",
    ],
  );
  assert.equal(laneOf("apps/x/src/a.release.test.ts"), RELEASE_TASK);
  assert.equal(laneOf("apps/x/src/a.release.test.tsx"), RELEASE_TASK);
  assert.equal(laneOf("apps/x/src/release.test.ts"), "test");
  assert.equal(laneOf("apps/x/src/a.integration.test.ts"), INTEGRATION_TASK);
  assert.equal(laneOf("apps/x/src/integration.test.ts"), "test");
});

test("every integration lane hashes what it runs with, and a migration moves all of them", () => {
  const lanes = [...tasks.values()].filter((task) => task.task === INTEGRATION_TASK);
  const scripted = workspacePackages
    .filter((pkg) => typeof pkg.manifest.scripts?.[INTEGRATION_TASK] === "string")
    .map((pkg) => `${pkg.name}#${INTEGRATION_TASK}`);
  assert.ok(scripted.length > 0, "no package has a test:int script");
  assert.deepEqual(lanes.map((task) => task.taskId).sort(), scripted.sort());
  // A test named for the lane in a package without one would run nowhere.
  assert.deepEqual(
    workspacePackages
      .filter((pkg) => !tasks.has(`${pkg.name}#${INTEGRATION_TASK}`))
      .flatMap((pkg) => listTestFiles(pkg.dir))
      .filter((file) => laneOf(file) === INTEGRATION_TASK),
    [],
  );
  const missing = workspacePackages
    .filter((pkg) => tasks.has(`${pkg.name}#${INTEGRATION_TASK}`))
    .flatMap((pkg) => {
      const inputs = new Set(hashedInputs(pkg, INTEGRATION_TASK));
      return [...INTEGRATION_SHARED_INPUTS, ...(INTEGRATION_INDIRECT_INPUTS[pkg.name] ?? [])]
        .filter((path) => !inputs.has(path))
        .map((path) => `${pkg.name}: ${path}`);
    });
  assert.deepEqual(missing, [], "a package-level `inputs` replaces the root's: name it again");
  // The migrations are in the hash of the db's own lane and of its build, and
  // every other lane waits for that build.
  const journal = "packages/db/drizzle/meta/_journal.json";
  const db = workspacePackages.find((pkg) => pkg.name === "@matchwire/db");
  assert.ok(hashedInputs(db, INTEGRATION_TASK).includes(journal));
  assert.ok(hashedInputs(db, "build").includes(journal));
  assert.deepEqual(
    lanes
      .filter((task) => task.package !== db.name)
      .filter((task) => !task.dependencies.includes("@matchwire/db#build"))
      .map((task) => task.taskId),
    [],
  );
});

// --- (iv) the root depends on no workspace package ---------------------------

test("the root package.json declares no workspace: dependency — a root internal dependency enters turbo's global hash", () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.deepEqual(
    rootWorkspaceDependencies(manifest),
    [],
    "run the package's members by path (`node packages/harness/src/<x>.mjs`) instead of depending on it from the root",
  );
  // …and the predicate FIRES on the dependency this guard exists to keep out,
  // in every section it could hide in.
  assert.deepEqual(
    rootWorkspaceDependencies({ devDependencies: { "@matchwire/harness": "workspace:*" } }),
    ["devDependencies:@matchwire/harness"],
  );
  assert.deepEqual(
    rootWorkspaceDependencies({
      dependencies: { "@matchwire/schema": "workspace:^" },
      optionalDependencies: { "@matchwire/db": "workspace:*" },
      devDependencies: { typescript: "5.0.0" },
    }),
    ["dependencies:@matchwire/schema", "optionalDependencies:@matchwire/db"],
  );
});

// --- (v) no product package depends on the harness ----------------------------

test("no workspace package but the harness itself names @matchwire/harness in any dependency section", () => {
  assert.deepEqual(
    harnessDependents(workspacePackages),
    [],
    "copy the pure contract into the product package and pin its wire format on both sides (ADR-0250)",
  );
  // …and the predicate FIRES on a planted dependent, in every section it
  // could hide in and under an alias key or a `link:`/`file:` path, by
  // directory and section — and not on the harness's own manifest, nor on a
  // path that only shares the prefix.
  const planted = (dir, manifest) => ({ name: manifest.name ?? dir, dir, manifest });
  assert.deepEqual(
    harnessDependents([
      planted("apps/x", { devDependencies: { "@matchwire/harness": "workspace:*" } }),
      planted("packages/y", {
        dependencies: { "@matchwire/harness": "30.0.0" },
        peerDependencies: { "@matchwire/harness": "*" },
      }),
      planted("packages/z", { optionalDependencies: { "@matchwire/harness": "workspace:^" } }),
      planted("packages/v", {
        devDependencies: { "mw-harness": "workspace:@matchwire/harness@*" },
      }),
      planted("packages/u", { dependencies: { harness: "npm:@matchwire/harness@30.0.0" } }),
      planted("packages/t", { devDependencies: { h: "link:../harness" } }),
      planted("apps/s", { optionalDependencies: { h: "file:../../packages/harness/" } }),
      planted("apps/r", { devDependencies: { h: "link:../../packages/harness-not" } }),
      planted("packages/w", { devDependencies: { typescript: "catalog:" } }),
      planted("packages/harness", {
        name: "@matchwire/harness",
        devDependencies: { "@matchwire/harness": "workspace:*" },
      }),
    ]),
    [
      "apps/x:devDependencies",
      "packages/y:dependencies",
      "packages/y:peerDependencies",
      "packages/z:optionalDependencies",
      "packages/v:devDependencies",
      "packages/u:dependencies",
      "packages/t:devDependencies",
      "apps/s:optionalDependencies",
    ],
  );
});

// --- (vi) a lane names every build it reads outside `^build` -------------------

test("the test, test:release and typecheck tasks that name a task beyond ^build are exactly the recorded ones", () => {
  assert.deepEqual(
    namedDependencies([...tasks.values()], workspacePackages),
    NAMED_DEPENDENCIES,
    "a lane that reads a build the package graph does not order names it in `dependsOn` and gets a row in NAMED_DEPENDENCIES; a row whose `dependsOn` is gone leaves that lane red on a tree without dist",
  );
  assert.deepEqual(
    lanesWithoutUpstreamBuilds([...tasks.values()]),
    [],
    "a package-level `dependsOn` replaces the root's: keep `^build` beside the build it names",
  );
  // …and the reader FIRES on each shape it exists for, and only on those: a
  // lane naming its own build, a lane naming the build of a package outside
  // its closure — a peer and a registry-ranged namesake included, which
  // turbo's graph does not follow — and, not reported, the builds `^build`
  // orders, direct or transitive, through the three sections the graph does
  // follow, and a task that is neither lane.
  const pkg = (name, manifest = {}) => ({ name, manifest });
  const task = (taskId, dependencies, dependsOn = ["^build"]) => ({
    taskId,
    package: taskId.slice(0, taskId.lastIndexOf("#")),
    task: taskId.slice(taskId.lastIndexOf("#") + 1),
    dependencies,
    resolvedTaskDefinition: { dependsOn },
  });
  assert.deepEqual(
    namedDependencies(
      [
        task("@x/own#test", ["@x/leaf#build", "@x/own#build"]),
        task("@x/reader#test", ["@x/leaf#build", "@x/stranger#build"]),
        task("@x/reader#typecheck", ["@x/stranger#build", "@x/leaf#build", "@x/reader#build"]),
        task("@x/plain#test", ["@x/mid#build", "@x/leaf#build"]),
        task("@x/plain#typecheck", ["@x/peer#build"]),
        task("@x/ranged#test", ["@x/leaf#build", "@x/stranger#build"]),
        task("@x/reader#build", ["@x/stranger#build"]),
        task("@x/own#mutate", ["@x/own#build"]),
      ],
      [
        pkg("@x/leaf"),
        pkg("@x/peer"),
        pkg("@x/stranger"),
        pkg("@x/mid", { dependencies: { "@x/leaf": "workspace:*", lodash: "4.0.0" } }),
        pkg("@x/own", { devDependencies: { "@x/leaf": "workspace:*" } }),
        pkg("@x/reader", { dependencies: { "@x/leaf": "workspace:*" } }),
        pkg("@x/plain", {
          optionalDependencies: { "@x/mid": "workspace:*" },
          peerDependencies: { "@x/peer": "workspace:*" },
        }),
        pkg("@x/ranged", {
          dependencies: { "@x/leaf": "workspace:^" },
          devDependencies: { "@x/stranger": "^99.0.0" },
        }),
      ],
    ),
    {
      "@x/own#test": ["@x/own#build"],
      "@x/plain#typecheck": ["@x/peer#build"],
      "@x/ranged#test": ["@x/stranger#build"],
      "@x/reader#test": ["@x/stranger#build"],
      "@x/reader#typecheck": ["@x/reader#build", "@x/stranger#build"],
    },
  );
  assert.deepEqual(
    lanesWithoutUpstreamBuilds([
      task("@x/own#test", [], ["^build", "build"]),
      task("@x/dropped#typecheck", [], ["@x/stranger#build"]),
      task("@x/dropped#test", [], ["build"]),
      task("@x/bare#test", [], []),
      task("@x/reader#build", [], []),
    ]),
    ["@x/bare#test", "@x/dropped#test", "@x/dropped#typecheck"],
  );
});

// --- (vii) a release commit moves the release lanes and nothing else -----------

test("the files a release commit writes are hashed by no task but test:release, and nothing waits for one", () => {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, "release-please-config.json"), "utf8"));
  const written = releaseWrittenFiles(config);
  // The strategy's three and the configured extras are each a file on disk — a
  // path release-please cannot find is one it does not write.
  for (const path of written) assert.ok(existsSync(join(REPO_ROOT, path)), `${path} is missing`);

  const all = [...tasks.values()];
  assert.deepEqual(
    releaseFilesHashedOutsideReleaseLane(all, written),
    [],
    "a task other than `test:release` hashes a file every release commit rewrites: move the test that reads it to a `*.release.test.*` file, or leave the file out of the task's `inputs`",
  );
  assert.deepEqual(
    globalFiles.filter((path) => written.includes(path)),
    [],
    "a file every release commit rewrites is a global input: every task would go cold on each release",
  );
  assert.deepEqual(
    releaseLaneDependents(all),
    [],
    "a task that waits for `test:release` takes its hash, and goes cold on each release with it",
  );
  // The lanes themselves do hash what they pin — otherwise a release commit
  // would replay them and the pins would judge nothing.
  for (const taskId of [
    "@matchwire/backend#test:release",
    "@matchwire/mcp#test:release",
    "@matchwire/web#test:release",
  ]) {
    assert.ok(
      hashedInputsOf(taskId).includes("package.json"),
      `${taskId} does not hash the root manifest`,
    );
  }
  assert.ok(
    hashedInputsOf("@matchwire/mcp#test:release").includes("packages/mcp/release-version.json"),
    "@matchwire/mcp#test:release does not hash the version file",
  );
  // The walk covered the cached tasks of every package that has them.
  for (const cached of CACHED_TASKS) {
    assert.ok(
      all.some((task) => task.task === cached),
      `the dry run carries no ${cached} task`,
    );
  }
  assert.ok(all.length > 50, `expected the cached tasks of the workspace, saw ${all.length}`);

  // …and the readers FIRE on each shape they exist for, and only on those: a
  // unit lane, a build and a type check hashing a written file — the root
  // manifest by a `../..` key, the version file by its own name — and a task
  // waiting for a release lane; not a release lane hashing them, nor a
  // package's own manifest.
  const planted = (taskId, directory, inputs, dependencies = []) => ({
    taskId,
    task: taskId.slice(taskId.lastIndexOf("#") + 1),
    directory,
    inputs: Object.fromEntries(inputs.map((key) => [key, "hash"])),
    dependencies,
  });
  assert.deepEqual(
    releaseFilesHashedOutsideReleaseLane(
      [
        planted("@x/a#test", "apps/a", ["package.json", "../../package.json", "src/a.test.ts"]),
        planted("@x/mcp#build", "packages/mcp", ["release-version.json", "src/version.ts"]),
        planted("@x/mcp#typecheck", "packages/mcp", ["release-version.json"]),
        planted("@x/mcp#test:release", "packages/mcp", [
          "release-version.json",
          "../../package.json",
        ]),
        planted("@x/b#test", "packages/b", ["../../CHANGELOG.md", "../../docker/compose.yaml"]),
        planted("@x/c#build", "packages/c", ["../../.release-please-manifest.json"]),
      ],
      written,
    ),
    [
      "@x/a#test: package.json",
      "@x/b#test: CHANGELOG.md",
      "@x/b#test: docker/compose.yaml",
      "@x/c#build: .release-please-manifest.json",
      "@x/mcp#build: packages/mcp/release-version.json",
      "@x/mcp#typecheck: packages/mcp/release-version.json",
    ],
  );
  assert.deepEqual(
    releaseLaneDependents([
      planted("@x/a#build", "apps/a", [], ["@x/b#build", "@x/a#test:release"]),
      planted("@x/a#test:release", "apps/a", [], ["@x/a#test", "@x/b#build"]),
      planted("@x/c#test", "packages/c", [], ["@x/a#test:release"]),
    ]),
    ["@x/a#build → @x/a#test:release", "@x/c#test → @x/a#test:release"],
  );
  assert.deepEqual(
    releaseWrittenFiles({
      packages: { ".": {} },
      "extra-files": ["a.txt", { type: "json", path: "/b/c.json", jsonpath: "$.version" }],
    }),
    ["package.json", ".release-please-manifest.json", "CHANGELOG.md", "a.txt", "b/c.json"],
  );
  assert.throws(() => releaseWrittenFiles({ packages: { ".": {}, "packages/x": {} } }));
  assert.throws(() => releaseWrittenFiles({ packages: { ".": { "extra-files": ["a.txt"] } } }));
  assert.throws(() =>
    releaseWrittenFiles({
      packages: { ".": {} },
      "extra-files": [{ type: "json", path: "*.json", glob: true }],
    }),
  );
});

// --- (viii) a repo-wide glob leaves generated files out -------------------------

/** The tasks whose `inputs` glob the whole of `apps/` or `packages/`. */
const SWEEP_TASKS = ["@matchwire/db#test", "@matchwire/mcp#test", "@matchwire/observability#test"];
/**
 * The directory names a generated file lives under. The last three are written
 * by a tool of this repo (fumadocs, the web app's declaration build, Stryker).
 * A walker that calls its package's `src/testing/generated-names.ts` prunes
 * by all of them, read from the negations.
 */
const GENERATED_DIRS = [
  "node_modules",
  "build",
  "dist",
  "coverage",
  ".next",
  ".turbo",
  ".react-router",
  ".source",
  "dist-types",
  ".stryker-tmp",
];
/** The one generated file that sits beside source: Next writes it at the app's root. */
const GENERATED_FILES = ["next-env.d.ts"];
/** The negations as a package's turbo.json spells them. */
const GENERATED_NEGATIONS = [
  ...GENERATED_DIRS.map((name) => `!$TURBO_ROOT$/**/${name}/**`),
  ...GENERATED_FILES.map((name) => `!$TURBO_ROOT$/**/${name}`),
];

const WILDCARD = /[*?{[]/;

/**
 * Whether an input of a task in `directory` is repo-wide. Read from the
 * repository root, an input is held to one place only when its literal leading
 * segments name it: one package (`apps/<name>`, `packages/<name>`) or one
 * entry outside the workspace layers (`docs`, `specs`, a root file). Anything
 * else is repo-wide — the root or a layer as a bare directory, which turbo
 * expands to everything under it, a wildcard where the layer or the package
 * would be named (a brace over two named packages included), and a path that
 * climbs above the root.
 */
export function isRepoWideInput(directory, input) {
  if (input.startsWith("!")) return false;
  const [first, second] = posixPath
    .normalize(posixPath.join(directory, input))
    .replace(/\/$/, "")
    .split("/");
  if (first === "." || first === ".." || WILDCARD.test(first)) return true;
  return WORKSPACE_LAYERS.includes(first) && (second === undefined || WILDCARD.test(second));
}

/**
 * TaskIds of the tasks whose resolved `inputs` carry a repo-wide input.
 * `tasks` are the dry run's (`taskId`, `directory`,
 * `resolvedTaskDefinition.inputs` spelled from the package).
 */
export function repoWideGlobTasks(tasks) {
  return tasks
    .filter((task) =>
      (task.resolvedTaskDefinition?.inputs ?? []).some((input) =>
        isRepoWideInput(task.directory, input),
      ),
    )
    .map((task) => task.taskId)
    .sort();
}

/** The negations of a task's resolved `inputs` that reach outside its package, respelled from the root. */
export function rootNegationsOf(task) {
  return (task.resolvedTaskDefinition?.inputs ?? [])
    .filter((glob) => /^!(?:\.\.\/)+/.test(glob))
    .map((glob) => glob.replace(/^!(?:\.\.\/)+/, "!$TURBO_ROOT$/"))
    .sort();
}

/** The paths git ignores among `paths`: untracked and matched by an ignore rule. A tracked file is never one. */
function gitIgnored(paths, cwd = REPO_ROOT) {
  const result = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd,
    input: paths.join("\0"),
    encoding: "utf8",
    timeout: 150_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  // 1 is "none of them is ignored"; anything else is git failing to answer.
  assert.ok(result.status === 0 || result.status === 1, `git check-ignore: ${result.stderr}`);
  return result.stdout.split("\0").filter(Boolean).sort();
}

/** Every tracked file that exists on disk. */
function trackedFiles() {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `git ls-files: ${result.stderr}`);
  return result.stdout
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(REPO_ROOT, path)));
}

/** Whether a repo-relative path sits under a generated directory name or is a generated file name. */
export function isUnderGeneratedName(path) {
  const segments = path.split("/");
  return (
    segments.slice(0, -1).some((segment) => GENERATED_DIRS.includes(segment)) ||
    GENERATED_FILES.includes(segments.at(-1))
  );
}

test("the tasks that glob the whole repo negate the generated names, hash no file git ignores and drop no tracked source", () => {
  const all = [...tasks.values()];
  assert.deepEqual(
    repoWideGlobTasks(all),
    SWEEP_TASKS,
    "a task that globs the whole of apps/ or packages/ joins SWEEP_TASKS and carries the negations",
  );
  const tracked = trackedFiles();
  // The negations reach every glob of the three tasks, the prose and catalogue
  // ones included, so no tracked file of any kind may sit under a negated name.
  assert.deepEqual(
    tracked.filter(isUnderGeneratedName),
    [],
    "a tracked file sits under a negated name: a glob of the three tasks that reaches it would drop it",
  );
  const sources = tracked.filter((path) => /^(?:apps|packages)\/.*\.tsx?$/.test(path));
  assert.ok(sources.length > 1000, `expected the workspace's sources, saw ${sources.length}`);
  for (const taskId of SWEEP_TASKS) {
    assert.deepEqual(
      rootNegationsOf(tasks.get(taskId)),
      [...GENERATED_NEGATIONS].sort(),
      `${taskId}: the negations in its turbo.json and GENERATED_DIRS/GENERATED_FILES name different sets`,
    );
    const hashed = hashedInputsOf(taskId);
    assert.deepEqual(
      gitIgnored(hashed),
      [],
      `${taskId} hashes a file git ignores: negate the name it lives under in the three turbo.json files and in GENERATED_DIRS`,
    );
    const hashedSet = new Set(hashed);
    assert.deepEqual(
      sources.filter((path) => !hashedSet.has(path)),
      [],
      `${taskId} no longer hashes a tracked source file: a negation is wider than the generated files it names`,
    );
  }
  // …and the readers FIRE on each shape they exist for, and only on those: an
  // input that does not name one package or one entry outside the layers —
  // a glob by extension or bare, the layers by brace, by star or not named, a
  // layer or the root as a bare directory with or without its slash, a brace
  // over two named packages, a path that leaves the root and returns, from a
  // package at any depth or from the root — and not one over a named package,
  // a subtree of one, a directory or a file pattern outside the layers, the
  // package's own tree, or a negation; a negation that leaves the package,
  // not one inside it; a path under a generated name at any depth, not a name
  // that only contains one; an untracked file under an ignored name, not a
  // tracked one.
  const planted = (taskId, directory, inputs) => ({
    taskId,
    directory,
    resolvedTaskDefinition: { inputs },
  });
  const repoWide = [
    ["packages/a", "../../apps/**/*.ts"],
    ["packages/a", "../../packages/**"],
    ["apps/a", "../../**/*.ts"],
    ["apps/a", "../../**"],
    ["apps/a", "../../*.md"],
    ["apps/a", "../../{apps,packages}/**/*.tsx"],
    ["packages/a", "../../apps/*/src/**/*.ts"],
    ["packages/a", "../../apps/{web,docs}/app/**"],
    ["packages/deep/a", "../../../packages/**/*.mdx"],
    ["packages/a", "../../apps"],
    ["packages/a", "../../apps/"],
    ["packages/a", "../../"],
    ["packages/a", ".."],
    ["packages/a", "../../../checkout/apps/**/*.ts"],
    ["", "apps/**/*.ts"],
    ["", "packages"],
  ];
  const heldToOnePlace = [
    ["packages/a", "../../apps/web/**/*.ts"],
    ["packages/a", "../../apps/web"],
    ["packages/a", "../../apps/web/app/**/*.ts"],
    ["packages/a", "../../packages/mcp/src/**"],
    ["packages/a", "../../docs/decisions/**/*.md"],
    ["packages/a", "../../docs"],
    ["packages/a", "../../specs/*.md"],
    ["packages/a", "../../vitest.base.ts"],
    ["packages/a", "**/*.test.ts"],
    ["packages/a", "src/**/*.ts"],
    ["packages/a", "."],
    ["packages/a", "!../../**/dist/**"],
    ["", "docs/**"],
  ];
  assert.deepEqual(
    repoWide.filter(([directory, input]) => !isRepoWideInput(directory, input)),
    [],
  );
  assert.deepEqual(
    heldToOnePlace.filter(([directory, input]) => isRepoWideInput(directory, input)),
    [],
  );
  assert.deepEqual(
    repoWideGlobTasks([
      planted("@x/wide#test", "packages/wide", ["src/**", "../../packages/**/*.ts"]),
      planted("@x/bare-dir#typecheck", "packages/bare-dir", ["../../apps"]),
      planted("@x/held#test", "packages/held", ["../../apps/web/app/**/*.ts", "!../../**/dist/**"]),
      planted("@x/none#build", "packages/none", undefined),
    ]),
    ["@x/bare-dir#typecheck", "@x/wide#test"],
  );
  assert.deepEqual(
    rootNegationsOf(
      planted("@x/a#test", "packages/a", ["!../../**/dist/**", "!own.json", "../../apps/**/*.ts"]),
    ),
    ["!$TURBO_ROOT$/**/dist/**"],
  );
  assert.deepEqual(
    [
      "apps/web/.react-router/types/app/+types/root.ts",
      "packages/db/node_modules/pkg/index.ts",
      "apps/docs/content/docs/en/build/page.mdx",
      "apps/docs/next-env.d.ts",
      "apps/web/app/distribution.ts",
      "packages/db/src/builder/index.ts",
      "apps/docs/src/next-env.d.ts.md",
    ].filter(isUnderGeneratedName),
    [
      "apps/web/.react-router/types/app/+types/root.ts",
      "packages/db/node_modules/pkg/index.ts",
      "apps/docs/content/docs/en/build/page.mdx",
      "apps/docs/next-env.d.ts",
    ],
  );
  assert.deepEqual(gitIgnored(["node_modules/planted/index.ts", "package.json", "turbo.json"]), [
    "node_modules/planted/index.ts",
  ]);
});

/** The module a walker of the three tasks reads the generated names through, in each of their packages. */
const GENERATED_NAMES_MODULE = "src/testing/generated-names.ts";
const GENERATED_NAMES_SPECIFIER = /^(?:\.{1,2}\/)+(?:[\w-]+\/)*generated-names(?:\.[cm]?[jt]s)?$/;
/** Whether a module spells the names module as a specifier: in a literal or a template, whatever the quote. */
const spellsGeneratedNamesModule = (path, text) =>
  text.includes("generated-names") &&
  spelledStrings(path, text).some((spelled) => GENERATED_NAMES_SPECIFIER.test(spelled));

/**
 * What is wrong with the copies of the module. `copies` is `path → text` of
 * the module in each package, and `modules` is `path → text` of the packages'
 * modules that are not test files.
 */
export function generatedNamesModuleProblems(copies, modules) {
  const problems = [];
  if (new Set(Object.values(copies)).size !== 1)
    problems.push(`${Object.keys(copies).join(", ")} are not one text: copy the edit to each`);
  for (const [path, text] of Object.entries(modules))
    if (!(path in copies) && spellsGeneratedNamesModule(path, text))
      problems.push(
        `${path} imports the generated names outside a test file: the module opens turbo.json, which a built package does not sit beside — take the names as an argument`,
      );
  return problems;
}

test("the module the walkers read the generated names through is one text in the three packages, and only test files import it", () => {
  const dirs = SWEEP_TASKS.map((taskId) => ownerOfTask(taskId).dir);
  const read = (path) => readFileSync(join(REPO_ROOT, path), "utf8");
  const copies = Object.fromEntries(
    dirs.map((dir) => [
      `${dir}/${GENERATED_NAMES_MODULE}`,
      read(`${dir}/${GENERATED_NAMES_MODULE}`),
    ]),
  );
  const modules = Object.fromEntries(
    trackedOnce()
      .filter(
        (path) =>
          dirs.some((dir) => path.startsWith(`${dir}/`)) &&
          MODULE_FILE_PATTERN.test(path) &&
          !TEST_FILE_PATTERN.test(path),
      )
      .map((path) => [path, read(path)]),
  );
  // A reading over nothing proves nothing: the packages' modules were read,
  // and some test file does import the module.
  assert.ok(Object.keys(modules).length > 300, `saw ${Object.keys(modules).length} modules`);
  for (const dir of dirs)
    assert.ok(
      listTestFiles(dir).some((file) => spellsGeneratedNamesModule(file, read(file))),
      `no test file of ${dir} reads the generated names`,
    );
  assert.deepEqual(generatedNamesModuleProblems(copies, modules), []);

  // …and the reading FIRES on a copy that drifted and on each spelling of the
  // import from a module that is not a test, and only on those.
  const count = (texts, others = {}) => generatedNamesModuleProblems(texts, others).length;
  const same = { "a/x.ts": "one", "b/x.ts": "one" };
  assert.equal(count(same), 0);
  assert.equal(count({ ...same, "c/x.ts": "one " }), 1, "a copy that differs by a space");
  const imports = [
    'import { generatedNames } from "./testing/generated-names";',
    'import { generatedNames } from "../testing/generated-names.js";',
    "const names = await import('./generated-names.ts');",
    "const names = await import(`./testing/generated-names`);",
  ];
  assert.deepEqual(
    imports.filter((text) => count(same, { "a/src/coverage.ts": text }) === 1),
    imports,
  );
  assert.equal(
    count(same, {
      "a/src/prose.ts": "// see src/testing/generated-names.ts",
      "a/src/other.ts": 'import { names } from "./my-generated-names";',
      "a/x.ts": 'import("./generated-names")',
    }),
    0,
    "a mention in prose, another module's name, and the copy itself",
  );
});

/**
 * The modules under the three packages' `src/` that spell two or more of the
 * generated names, each with what the names are there. A walker reads them
 * from its package's `turbo.json`; a list of its own is a copy that falls
 * behind the negations.
 */
const SPELLS_GENERATED_NAMES = {
  "packages/db/src/security-definer-lint.test.ts":
    "walks its own package for .sql and skips where that package's installs and builds land: the walk's own list, of one package",
  "packages/db/src/testing/generated-names.test.ts":
    "hands the reader a turbo.json of its own and names what it returns",
  "packages/mcp/src/version.release.test.ts":
    "builds a registry install under a temp directory: the names are the layout it writes, not a walk's list",
};

/** The generated names a module spells: each one that is a whole string, or sits in a regular expression with its dots escaped or bare. */
export function generatedNamesSpelledBy(file, text) {
  const names = [...GENERATED_DIRS, ...GENERATED_FILES];
  if (names.filter((name) => text.includes(name)).length < 2) return [];
  const strings = new Set(spelledStrings(file, text));
  const patterns = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) patterns.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return names.filter(
    (name) =>
      strings.has(name) ||
      patterns.some(
        (pattern) => pattern.includes(name) || pattern.includes(name.replaceAll(".", "\\.")),
      ),
  );
}

/** What is wrong with a table of the modules that spell the names, given `path → text` of the modules read. */
export function generatedNameCopyProblems(modules, table) {
  const problems = [];
  for (const [path, text] of Object.entries(modules)) {
    const spelled = generatedNamesSpelledBy(path, text);
    const row = table[path];
    if (spelled.length >= 2 && (row === undefined || row.trim() === ""))
      problems.push(
        `${path} spells ${spelled.join(", ")}: a walk reads the names through ${GENERATED_NAMES_MODULE}; anything else adds its row, saying what the names are there`,
      );
    else if (spelled.length < 2 && row !== undefined)
      problems.push(`${path} no longer spells two generated names: drop its row`);
  }
  for (const path of Object.keys(table))
    if (!(path in modules)) problems.push(`${path} is not a module read here: drop its row`);
  return problems;
}

test("a module under the three packages' src that spells two generated names is a recorded row: the walkers read them from turbo.json", () => {
  const dirs = SWEEP_TASKS.map((taskId) => ownerOfTask(taskId).dir);
  const modules = Object.fromEntries(
    trackedOnce()
      .filter(
        (path) =>
          dirs.some((dir) => path.startsWith(`${dir}/src/`)) && MODULE_FILE_PATTERN.test(path),
      )
      .map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]),
  );
  // A reading over nothing proves nothing: test files are among the modules read.
  const tests = Object.keys(modules).filter((path) => TEST_FILE_PATTERN.test(path));
  assert.ok(tests.length > 300 && Object.keys(modules).length - tests.length > 250);
  assert.deepEqual(generatedNameCopyProblems(modules, SPELLS_GENERATED_NAMES), []);

  // …and the reading FIRES on each way a module carries two names, and only
  // on two: whole strings in either quote, a template with no hole, one
  // regular expression — not one name, a path that contains names, a comment.
  const spelled = (text) => generatedNamesSpelledBy("a/src/x.test.ts", text);
  const copies = [
    'const SKIPPED = new Set(["node_modules", ".react-router"]);',
    "if (name === 'dist' || name === `.next`) return;",
    "if (/\\/(?:node_modules|build|\\.react-router)\\//.test(path)) return false;",
    "const GENERATED = /\\/(?:.react-router|.next)\\//;",
    'const skip = [".stryker-tmp"]; const file = "next-env.d.ts";',
  ];
  assert.deepEqual(
    copies.filter((text) => spelled(text).length >= 2),
    copies,
  );
  assert.deepEqual(spelled(copies[2]), ["node_modules", "build", ".react-router"]);
  assert.deepEqual(
    [
      'join(root, "node_modules", ".bin", "tsx");',
      'const path = "apps/web/build/dist/index.ts";',
      '// prunes "node_modules" and "dist"\nconst x = "distribution";',
      'const a = "node_modules-cache"; const b = "rebuild";',
    ].filter((text) => spelled(text).length >= 2),
    [],
  );
  const count = (texts, table) => generatedNameCopyProblems(texts, table).length;
  const copy = { "a/src/walk.test.ts": copies[0] };
  assert.equal(count(copy, {}), 1, "a copy before its row");
  assert.equal(count(copy, { "a/src/walk.test.ts": " " }), 1, "an empty sentence");
  assert.equal(count(copy, { "a/src/walk.test.ts": "the layout it writes" }), 0);
  assert.equal(
    count({ "a/src/walk.test.ts": "export {};" }, { "a/src/walk.test.ts": "the layout" }),
    1,
    "a row whose module stopped spelling them",
  );
  assert.equal(count({}, { "a/src/gone.test.ts": "the layout" }), 1, "a row whose module is gone");
});

/** The generated shapes planted in the fixture: every name under an app and under a package, and each sweep package's own build output. */
const PLANTED_GENERATED = [
  ...GENERATED_DIRS.flatMap((name) => [
    `apps/web/${name}/types/planted.ts`,
    `packages/schema/${name}/planted.tsx`,
  ]),
  ...GENERATED_FILES.flatMap((name) => [`apps/docs/${name}`, `packages/schema/${name}`]),
  ...SWEEP_TASKS.map((taskId) => `${ownerOfTask(taskId).dir}/dist/index.d.ts`),
];
const FIXTURE_SOURCES = ["apps/web/app/source.ts", "packages/schema/src/source.tsx"];

function ownerOfTask(taskId) {
  return workspacePackages.find((pkg) => pkg.name === taskId.slice(0, taskId.lastIndexOf("#")));
}

/**
 * Writes a workspace of its own under `root`: the real root turbo.json and
 * ignore files, every package by name with its script keys and its own
 * turbo.json and ignore file, and one source file under each layer. With
 * `negations: false` the three sweep packages' turbo.json is written without
 * the generated-name negations, read and re-serialised through TypeScript's
 * JSONC parser. With `edges` every manifest carries the package's real
 * workspace dependencies, so `^build` orders what it orders in the real tree;
 * `files` are written as given, package files included.
 */
function writeSweepFixture(root, { negations, edges = false, files = [] }) {
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const copy = (path) => {
    if (!existsSync(join(REPO_ROOT, path))) return;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), join(root, path));
  };
  const { packageManager } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  put(
    "package.json",
    JSON.stringify({ name: "sweep-inputs-fixture", private: true, packageManager }),
  );
  put(
    "pnpm-workspace.yaml",
    `packages:\n${WORKSPACE_LAYERS.map((l) => `  - "${l}/*"\n`).join("")}`,
  );
  copy(".gitignore");
  const parsed = (relativePath) => {
    const path = join(REPO_ROOT, relativePath);
    const { config, error } = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
    assert.equal(error, undefined, `${relativePath} does not parse`);
    return config;
  };
  copy("turbo.json");
  const sweepDirs = new Set(SWEEP_TASKS.map((taskId) => ownerOfTask(taskId).dir));
  const workspaceNames = new Set(workspacePackages.map((pkg) => pkg.name));
  for (const pkg of workspacePackages) {
    const scripts = Object.fromEntries(
      Object.keys(pkg.manifest.scripts ?? {}).map((name) => [name, "true"]),
    );
    const dependencies = Object.fromEntries(
      ROOT_DEPENDENCY_SECTIONS.flatMap((section) => Object.entries(pkg.manifest[section] ?? {}))
        .filter(
          ([name, range]) =>
            workspaceNames.has(name) && typeof range === "string" && range.startsWith("workspace:"),
        )
        .map(([name]) => [name, "workspace:*"]),
    );
    put(
      `${pkg.dir}/package.json`,
      JSON.stringify({ name: pkg.name, scripts, ...(edges ? { dependencies } : {}) }),
    );
    copy(`${pkg.dir}/.gitignore`);
    const withoutNegations = !negations && sweepDirs.has(pkg.dir);
    if (!withoutNegations) {
      copy(`${pkg.dir}/turbo.json`);
      continue;
    }
    if (!existsSync(join(REPO_ROOT, pkg.dir, "turbo.json"))) continue;
    const config = parsed(`${pkg.dir}/turbo.json`);
    const kept = config.tasks.test.inputs.filter((glob) => !GENERATED_NEGATIONS.includes(glob));
    assert.equal(
      config.tasks.test.inputs.length - kept.length,
      GENERATED_NEGATIONS.length,
      `${pkg.dir}/turbo.json does not spell the recorded negations`,
    );
    config.tasks.test.inputs = kept;
    put(`${pkg.dir}/turbo.json`, JSON.stringify(config));
  }
  for (const path of FIXTURE_SOURCES) put(path, "export const source = 1;\n");
  for (const [path, text] of files) put(path, text);
  // A repository of its own, committed: with one, turbo reads a package's
  // default inputs from git, as it does in the real tree. Without one it
  // walks the directory, and a task whose `inputs` pair `$TURBO_DEFAULT$`
  // with a negation then hashes what `.gitignore` names — a package's own
  // `dist` among it.
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["commit", "-q", "-m", "fixture"],
  ]) {
    const result = spawnSync("git", [...FIXTURE_GIT_OPTIONS, ...args], {
      cwd: root,
      encoding: "utf8",
      env: fixtureEnv(),
    });
    assert.equal(result.status, 0, `git ${args[0]} in the fixture: ${result.stderr}`);
  }
}

/**
 * Nothing of the machine's or the checkout's git setup reaches the fixture's
 * repository. `fixtureEnv()` drops the lane runner's `maintenance.auto=false`
 * with every other `GIT_` variable, so the option is spelled here.
 */
const FIXTURE_GIT_OPTIONS = [
  "-c",
  "user.name=fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "maintenance.auto=false",
];
/**
 * The environment of a command run inside a fixture: under a git hook the
 * variables that name this checkout's repository and index are set, and they
 * would point git — and turbo's own git calls — back at the real tree.
 */
function fixtureEnv() {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    TURBO_TELEMETRY_DISABLED: "1",
  };
}

/** One dry run of the three sweep tasks in the fixture: their hashes in SWEEP_TASKS order, and each one's hashed inputs from the fixture's root. */
function sweepFixtureRun(root) {
  const filters = SWEEP_TASKS.map((taskId) => `--filter=${ownerOfTask(taskId).name}`);
  // The binary itself: a run through `pnpm exec` would start pnpm each time.
  const result = spawnSync(
    join(REPO_ROOT, "node_modules/.bin/turbo"),
    ["run", "test", ...filters, "--dry=json"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: fixtureEnv(),
    },
  );
  assert.equal(result.status, 0, `turbo dry run of the fixture failed: ${result.stderr}`);
  const byId = new Map(JSON.parse(result.stdout).tasks.map((task) => [task.taskId, task]));
  return {
    hashes: SWEEP_TASKS.map((taskId) => byId.get(taskId).hash),
    inputs: SWEEP_TASKS.map((taskId) => {
      const task = byId.get(taskId);
      return new Set(
        Object.keys(task.inputs).map((key) =>
          posixPath.normalize(posixPath.join(task.directory, key)),
        ),
      );
    }),
  };
}

test("in a workspace of its own, planting every generated shape moves none of the three hashes, a source edit moves all three, and without the negations the planted files are hashed", () => {
  const plant = (root) => {
    for (const path of PLANTED_GENERATED) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "export const planted = 1;\n");
    }
  };
  const parent = mkdtempSync(join(tmpdir(), "turbo-generated-inputs-"));
  try {
    const guarded = join(parent, "guarded");
    writeSweepFixture(guarded, { negations: true });
    const clean = sweepFixtureRun(guarded);
    assert.equal(new Set(clean.hashes).size, SWEEP_TASKS.length);
    for (const inputs of clean.inputs) {
      for (const source of FIXTURE_SOURCES)
        assert.ok(inputs.has(source), `${source} is not hashed`);
    }
    plant(guarded);
    let previous = sweepFixtureRun(guarded);
    assert.deepEqual(
      previous.hashes,
      clean.hashes,
      "a generated file moved a hash: its name is missing from the negations",
    );
    // A source edit under each layer moves all three, so the negations did not
    // buy the stillness by hashing nothing.
    for (const source of FIXTURE_SOURCES) {
      writeFileSync(join(guarded, source), "export const source = 2;\n");
      const edited = sweepFixtureRun(guarded);
      edited.hashes.forEach((hash, index) => {
        assert.notEqual(hash, previous.hashes[index], `${SWEEP_TASKS[index]} ignored ${source}`);
      });
      previous = edited;
    }

    // …and the stillness is the negations' doing: the same fixture without
    // them hashes every planted file into every task.
    const bare = join(parent, "bare");
    writeSweepFixture(bare, { negations: false });
    plant(bare);
    const barePlanted = sweepFixtureRun(bare);
    for (const inputs of barePlanted.inputs) {
      assert.deepEqual(
        PLANTED_GENERATED.filter((path) => !inputs.has(path)),
        [],
        "a planted shape no repo-wide glob reaches proves nothing about its negation",
      );
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- (ix) a build hashes what its tool reads -------------------------------------

/**
 * Whether a package-relative path is one the root `build` leaves out: any
 * Markdown, any test file, the Dockerfile at the package's root.
 */
export function isLeftOutOfBuild(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /\.md$/.test(name) || /\.test\./.test(name) || path === "Dockerfile";
}

/**
 * The builds whose tool reads the three kinds, so that such a file can reach
 * the output: `next build` type-checks the package's test files and reads
 * Markdown as content (apps/docs). Each hashes its whole package.
 */
const WHOLE_PACKAGE_BUILDS = ["@matchwire/docs#build"];
/** The build scripts that read only the source their entries reach, and their own configuration. */
const ENTRY_BUILD_SCRIPTS = ["tsc -p tsconfig.build.json", "tsup"];
/**
 * The one build that is narrow without an entry tool (apps/web). Vite
 * bundles what the route table reaches, and three more roads lead a file into
 * the output, each held below: Tailwind's walk of the package, which the
 * stylesheet keeps off the three kinds and the app's own test reads through
 * Tailwind (app-css-sources.test.ts); a glob a module hands Vite; and the
 * directory Vite copies whole. `types` is the script the build runs after
 * the bundle, and `project` the configuration that script compiles.
 */
const STYLESHEET_WALK_BUILD = {
  script: "react-router build && pnpm run build:types",
  types: ["build:types", "tsc -p tsconfig.types.json"],
  project: "tsconfig.types.json",
  copied: "public",
};

/**
 * The places a module has Vite read files it does not name one by one, as
 * `file:line`. Vite reads every file a pattern matches into the build, and
 * three spellings hand it a pattern: `import.meta.glob`, called or handed on,
 * under either name; a dynamic `import()` whose specifier is a template with
 * a hole, which Vite turns into a glob over the fixed parts; and
 * `new URL(…, import.meta.url)` whose path is one. A sum and a `.concat()`
 * in the same place are reported with them: Vite expands neither today, and
 * the next module would spell the template. A specifier or a path handed over as
 * a name (`import(specifier)`, the EE module's) is not one: Vite cannot read
 * a pattern out of it and reads no file for it.
 */
export function viteTreeReads(file, text) {
  const reads = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const isImportMeta = (node) =>
    ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword;
  const named = (node) =>
    ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : undefined;
  const isAssembled = (node) =>
    node !== undefined &&
    (ts.isTemplateExpression(node) ||
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
      (ts.isCallExpression(node) && named(node.expression) === "concat") ||
      // What the compiler erases and Vite never sees: parentheses, `as`,
      // `satisfies`, `!` and a `<T>` in front.
      ((ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isNonNullExpression(node) ||
        ts.isTypeAssertionExpression(node)) &&
        isAssembled(node.expression)));
  const visit = (node) => {
    const name = named(node);
    const [first, second] =
      ts.isCallExpression(node) || ts.isNewExpression(node) ? (node.arguments ?? []) : [];
    const pattern =
      (name !== undefined && /^glob/.test(name) && isImportMeta(node.expression)) ||
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        isAssembled(first)) ||
      (ts.isNewExpression(node) &&
        node.expression.getText() === "URL" &&
        second !== undefined &&
        named(second) === "url" &&
        isImportMeta(second.expression) &&
        isAssembled(first));
    if (pattern) {
      reads.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return reads;
}

/** The Markdown and the test files under a directory a build copies whole, package-relative: the two kinds a negation leaves out at any depth. */
export function leftOutFilesUnder(directory, packageFiles) {
  return packageFiles.filter((path) => path.startsWith(`${directory}/`) && isProseOrTestName(path));
}
/** A file a build leaves out for a reason of its own, stated in the package's turbo.json. */
const BUILD_OWN_NEGATIONS = { "@matchwire/mcp#build": ["release-version.json"] };
/**
 * A module that spells the end of the path of a file its package also has,
 * and does not read it. The three harness modules are handed `specs/` or
 * `docs/decisions/` and name the README there; the occupation merge script
 * writes the three review tables it names, and no build entry reaches it.
 */
const NAMES_WITHOUT_READING = [
  "packages/db/src/scripts/merge-occupations-wikidata.ts names data/wikidata/ja-diff-report.md",
  "packages/db/src/scripts/merge-occupations-wikidata.ts names data/wikidata/zh-hans-diff-report.md",
  "packages/db/src/scripts/merge-occupations-wikidata.ts names data/wikidata/zh-hant-diff-report.md",
  "packages/harness/src/check-specs-archive.mjs names README.md",
  "packages/harness/src/neighbor-scan.mjs names README.md",
  "packages/harness/src/new-adr.mjs names README.md",
];

/**
 * The dry run's `build` rows. A package without a build script has one too:
 * nothing runs, and its hash is still what `^build` folds into the package's
 * dependents, so the rule and its readings hold it like any other.
 */
const buildRows = (rows) => rows.filter((task) => task.task === "build");

/** TaskIds of the builds whose hashed inputs carry a file the root `build` leaves out. */
export function buildsHashingLeftOutFiles(rows) {
  return buildRows(rows)
    .filter((task) => Object.keys(task.inputs ?? {}).some(isLeftOutOfBuild))
    .map((task) => task.taskId)
    .sort();
}

/**
 * The files of a package its build does not hash and no rule leaves out.
 * `packageFiles` are the package's tracked files, package-relative; `whole`
 * says the build is held to every one of them.
 */
export function filesBuildDrops(task, packageFiles, { whole = false, ownNegations = [] } = {}) {
  const hashed = new Set(Object.keys(task.inputs ?? {}));
  return packageFiles.filter(
    (path) =>
      !hashed.has(path) && (whole || !(isLeftOutOfBuild(path) || ownNegations.includes(path))),
  );
}

const MODULE_FILE_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const isProseOrTestName = (path) => /\.md$|\.test\./.test(path.slice(path.lastIndexOf("/") + 1));

/** Every string a module spells: each literal, and the fixed parts of each template. */
function spelledStrings(file, text) {
  const strings = [];
  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) strings.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      strings.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return strings;
}

/**
 * The files a module names that no build hashes for it, package-relative.
 * Each string the module spells is read two ways. By its tail: the segments
 * after its last `..`, as written and as a specifier resolves, are the end of
 * the path of a left-out file of the package — so a path built from joined
 * segments is caught by its last ones, and every file that ends so is
 * reported. By path: read from the module's directory it leaves the package
 * and lands on the Markdown or a test file of another workspace package,
 * which no dependency edge carries. The reader does not tell a read from a
 * mention. A name or a path out of the package assembled from parts, a file
 * met in a directory walk, a path spelled from the repository's root or from
 * the working directory, and a string with a wildcard character in it (a
 * specifier's `?query` included) are not strings it reads. `file` is
 * package-relative; `leftOut` are the package's own left-out files; `exists`
 * answers whether a package-relative path that climbs out of the package is
 * a tracked file of a workspace package. With `queries` a specifier is read
 * without what follows its first `?` or `#`, as Vite reads it: Vite imports
 * `./NOTES.md?raw` as the file's text, so for a module Vite bundles the query
 * names the same file.
 */
export function leftOutFilesNamedBy(file, text, { leftOut, exists, queries = false }) {
  const named = new Set();
  for (const literal of spelledStrings(file, text)) {
    const whole = literal.replace(/^\/+/, "");
    const spelled = queries ? whole.replace(/[?#].*$/, "") : whole;
    if (spelled === "" || /[\n*?{}]/.test(spelled)) continue;
    const segments = posixPath.normalize(spelled).split("/");
    const tail = segments
      .slice(segments.lastIndexOf("..") + 1)
      .filter((segment) => segment !== "." && segment !== "")
      .join("/");
    if (tail === "") continue;
    for (const end of asResolved(tail)) {
      for (const path of leftOut) if (path === end || path.endsWith(`/${end}`)) named.add(path);
    }
    const path = posixPath.normalize(posixPath.join(posixPath.dirname(file), spelled));
    if (!path.startsWith("../")) continue;
    for (const candidate of asResolved(path)) {
      if (isProseOrTestName(candidate) && exists(candidate)) named.add(candidate);
    }
  }
  return [...named].sort();
}

/**
 * The tsup options a config may state: each shapes how the entries' own
 * graph is compiled or written, and none makes tsup read a file the entries
 * do not reach. An option outside the list — a hook, a plugin, a loader, a
 * directory to copy — is read before it joins it.
 */
const TSUP_OPTIONS = [
  "clean",
  "dts",
  "entry",
  "external",
  "format",
  "sourcemap",
  "splitting",
  "target",
  "treeshake",
];

/**
 * The object literal a tsup config hands to `defineConfig`, when the file is
 * nothing but that: the `tsup` import and one `export default defineConfig(…)`
 * over an object literal or an arrow function returning one. Any other
 * statement, import or wrapping call can add an option where no property
 * states it, so the file is refused instead.
 */
function tsupOptionsLiteral(source) {
  const [imported, exported, ...rest] = source.statements;
  if (
    rest.length > 0 ||
    imported === undefined ||
    !ts.isImportDeclaration(imported) ||
    imported.moduleSpecifier.text !== "tsup" ||
    exported === undefined ||
    !ts.isExportAssignment(exported) ||
    exported.isExportEquals ||
    !ts.isCallExpression(exported.expression) ||
    exported.expression.expression.getText() !== "defineConfig" ||
    exported.expression.arguments.length !== 1
  )
    return undefined;
  const [argument] = exported.expression.arguments;
  const returned =
    ts.isArrowFunction(argument) && ts.isParenthesizedExpression(argument.body)
      ? argument.body.expression
      : argument;
  return ts.isObjectLiteralExpression(returned) ? returned : undefined;
}

/**
 * Every way a tsup config reads beyond plain source files of the package: the
 * file is one `defineConfig` call over an object literal; it states exactly
 * one `entry`, an array of string literals, each the path of a file that
 * exists and that the build hashes; and every other property it states, at
 * any depth, is one of `TSUP_OPTIONS`. A glob, a computed list, a spread, a
 * second `entry`, an unlisted option or a config assembled any other way is
 * refused rather than read.
 */
export function tsupConfigProblems(text, exists) {
  const source = ts.createSourceFile("tsup.config.ts", text, ts.ScriptTarget.Latest, true);
  const literal = tsupOptionsLiteral(source);
  if (literal === undefined)
    return ["the config is not the tsup import and one defineConfig call over an object literal"];
  const entries = [];
  const unlisted = new Set();
  const visit = (node) => {
    if (ts.isObjectLiteralElementLike(node)) {
      const name = node.name?.getText() ?? node.getText();
      if (name === "entry") entries.push(node);
      else if (!TSUP_OPTIONS.includes(name)) unlisted.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(literal);
  const options = [...unlisted].sort().map((name) => `the config states ${name}`);
  if (entries.length !== 1)
    return [...options, `the config states ${entries.length} entry properties`];
  const [{ initializer }] = entries;
  if (initializer === undefined || !ts.isArrayLiteralExpression(initializer))
    return [...options, "entry is not an array literal"];
  return [...options, ...entryProblems(initializer, exists)];
}

function entryProblems(initializer, exists) {
  return initializer.elements.flatMap((element) => {
    if (!ts.isStringLiteral(element)) return [`entry carries ${element.getText()}`];
    const path = posixPath.normalize(element.text);
    if (WILDCARD.test(path)) return [`entry ${element.text} is a glob`];
    if (isLeftOutOfBuild(path)) return [`entry ${element.text} is left out of the build's inputs`];
    return exists(path) ? [] : [`entry ${element.text} is not a file of the package`];
  });
}

/** Package-relative paths of the left-out files `tsc -p <config>` would compile, by TypeScript's own reading of the config. */
function leftOutFilesCompiledBy(pkg, config) {
  const directory = join(REPO_ROOT, pkg.dir);
  const parsed = ts.getParsedCommandLineOfConfigFile(
    join(directory, config),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  assert.ok(parsed, `${pkg.dir}/${config} does not parse`);
  assert.ok(parsed.fileNames.length > 0, `${pkg.dir}/${config} compiles nothing`);
  return parsed.fileNames.map((path) => posix(relative(directory, path))).filter(isLeftOutOfBuild);
}

/** The modules, as `[path, text]`, that spell the word Dockerfile in a string. */
export function dockerfileMentions(modules) {
  return modules
    .filter(([path, text]) =>
      spelledStrings(path, text).some((spelled) => spelled.includes("Dockerfile")),
    )
    .map(([path]) => path);
}

/** A package's tracked files, package-relative. */
const filesOfPackage = (pkg, tracked) =>
  tracked
    .filter((path) => path.startsWith(`${pkg.dir}/`))
    .map((path) => path.slice(pkg.dir.length + 1));

test("the one build that hashes Markdown, a test file or its package's Dockerfile is the one whose tool reads them, and every other build hashes every other tracked file of its package", () => {
  const all = [...tasks.values()];
  assert.deepEqual(
    buildsHashingLeftOutFiles(all),
    WHOLE_PACKAGE_BUILDS,
    "a build left narrow hashes prose, a test file or its Dockerfile — its turbo.json declares `inputs` and does not repeat the root's negations — or the build whose tool reads them stopped hashing them; a new build whose tool reads such a file joins WHOLE_PACKAGE_BUILDS and declares `$TURBO_DEFAULT$` alone",
  );
  const builds = buildRows(all);
  assert.equal(builds.length, workspacePackages.length, "a package has no build row");
  const leftOut = [];
  for (const task of builds) {
    const pkg = ownerOfTask(task.taskId);
    const files = filesOfPackage(pkg, trackedOnce());
    assert.ok(
      files.includes("package.json"),
      `${pkg.dir}/package.json is not tracked: \`git add\` the package before this walk can read it`,
    );
    const whole = WHOLE_PACKAGE_BUILDS.includes(task.taskId);
    assert.deepEqual(
      filesBuildDrops(task, files, { whole, ownNegations: BUILD_OWN_NEGATIONS[task.taskId] }),
      [],
      `${task.taskId} does not hash a tracked file of its package that no rule leaves out: a negation is wider than the three kinds`,
    );
    if (whole) continue;
    // The stillness is about something: the package has such files, and the
    // lanes that read them still hash every one.
    const own = files.filter(isLeftOutOfBuild);
    assert.ok(
      own.length > 0,
      `${pkg.dir} has no Markdown and no test file: give the package its README (docs/readme-maintenance.md), or this walk has nothing to hold its build to`,
    );
    leftOut.push(...own.map((path) => `${pkg.dir}/${path}`));
    const typecheck = new Set(Object.keys(tasks.get(`${pkg.name}#typecheck`).inputs));
    assert.deepEqual(
      own.filter((path) => !typecheck.has(path)),
      [],
      `${pkg.name}#typecheck no longer hashes a file the build leaves out`,
    );
    const unit = new Set(Object.keys(tasks.get(`${pkg.name}#test`).inputs));
    assert.deepEqual(
      own.filter((path) => path !== "Dockerfile" && !unit.has(path)),
      [],
      `${pkg.name}#test no longer hashes its package's prose or test files`,
    );
  }
  for (const kind of [/\.md$/, /\.test\.ts$/, /\.test\.mjs$/, /\/Dockerfile$/]) {
    assert.ok(
      leftOut.some((path) => kind.test(path)),
      `no narrow build's package has a ${kind} file`,
    );
  }

  // …and the readers FIRE on each shape they exist for, and only on those: a
  // build hashing a README, a nested one, a test file of any extension or
  // lane, the root Dockerfile — not a build hashing source alone, a file whose
  // name only contains the words, a Dockerfile below the root, or a task that
  // is not a build — a build row with no script counts, since dependents take
  // its hash; a dropped source file, not a
  // dropped file of the three kinds or of the build's own negations, unless
  // the build is held to the whole package.
  const row = (taskId, inputs, command = "tsup") => ({
    taskId,
    task: taskId.slice(taskId.lastIndexOf("#") + 1),
    command,
    inputs: Object.fromEntries(inputs.map((key) => [key, "hash"])),
  });
  assert.deepEqual(
    buildsHashingLeftOutFiles([
      row("@x/readme#build", ["src/index.ts", "README.md"]),
      row("@x/nested#build", ["src/testing/NOTES.md"]),
      row("@x/unit#build", ["src/a.test.ts"]),
      row("@x/lanes#build", ["src/a.integration.test.tsx"]),
      row("@x/script#build", ["scripts/a.release.test.mjs"]),
      row("@x/image#build", ["Dockerfile"]),
      row("@x/clean#build", [
        "src/index.ts",
        "src/test-instance.ts",
        "src/testing/harness.ts",
        "src/markdown.mdx",
        "docker/Dockerfile",
        "Dockerfile.dev",
        "contest.ts",
      ]),
      row("@x/readme#test", ["README.md"]),
      row("@x/none#build", ["README.md"], NO_SCRIPT),
    ]),
    [
      "@x/image#build",
      "@x/lanes#build",
      "@x/nested#build",
      "@x/none#build",
      "@x/readme#build",
      "@x/script#build",
      "@x/unit#build",
    ],
  );
  const packageFiles = ["src/index.ts", "src/a.test.ts", "README.md", "Dockerfile", "own.json"];
  const narrow = row("@x/a#build", []);
  assert.deepEqual(filesBuildDrops(narrow, packageFiles), ["src/index.ts", "own.json"]);
  assert.deepEqual(filesBuildDrops(narrow, packageFiles, { ownNegations: ["own.json"] }), [
    "src/index.ts",
  ]);
  assert.deepEqual(filesBuildDrops(narrow, packageFiles, { whole: true }), packageFiles);
  assert.deepEqual(filesBuildDrops(row("@x/a#build", packageFiles), packageFiles), []);
});

test("a build left narrow is run by an entry tool or is the web app's recorded pair, its entries are plain source files, no module of its package names a file the build leaves out, and the web app's other roads into the build carry none", () => {
  const namings = [];
  const scripts = new Set();
  let modules = 0;
  const inWorkspace = new Set(trackedOnce().filter((path) => ownerOf(path) !== null));
  for (const task of buildRows([...tasks.values()])) {
    if (WHOLE_PACKAGE_BUILDS.includes(task.taskId)) continue;
    const pkg = ownerOfTask(task.taskId);
    // The whole of what `pnpm run build` runs: pnpm puts a `prebuild` and a
    // `postbuild` script around it.
    const script =
      ["prebuild", "build", "postbuild"]
        .map((name) => pkg.manifest.scripts?.[name])
        .filter((command) => command !== undefined)
        .join(" && ") || NO_SCRIPT;
    scripts.add(script);
    const walked = script === STYLESHEET_WALK_BUILD.script;
    assert.ok(
      script === NO_SCRIPT || ENTRY_BUILD_SCRIPTS.includes(script) || walked,
      `${pkg.name} builds with \`${script}\`: a tool or a hook that reads beyond the entries hashes the whole package and joins WHOLE_PACKAGE_BUILDS`,
    );
    const files = filesOfPackage(pkg, trackedOnce());
    const read = (path) => readFileSync(join(REPO_ROOT, pkg.dir, path), "utf8");
    if (walked) {
      assert.equal(pkg.name, "@matchwire/web", "the recorded pair is one package's build");
      const [types, command] = STYLESHEET_WALK_BUILD.types;
      // The whole of what the second half runs, hooks included.
      assert.deepEqual(
        [`pre${types}`, types, `post${types}`].map((name) => pkg.manifest.scripts?.[name]),
        [undefined, command, undefined],
        `${pkg.name}'s ${types} is not the recorded command alone`,
      );
      assert.deepEqual(
        leftOutFilesCompiledBy(pkg, STYLESHEET_WALK_BUILD.project),
        [],
        `${pkg.dir}/${STYLESHEET_WALK_BUILD.project} compiles a file the build's inputs leave out`,
      );
      assert.deepEqual(
        files
          .filter((file) => MODULE_FILE_PATTERN.test(file) && !isLeftOutOfBuild(file))
          .flatMap((file) => viteTreeReads(file, read(file))),
        [],
        `a module of ${pkg.dir} hands Vite a pattern: Vite reads every file it matches into the build, a test file or Markdown among them. Import the files by name, or hash the whole package (WHOLE_PACKAGE_BUILDS) and take the \`@source not\` lines out of app/app.css with the negations`,
      );
      assert.deepEqual(
        leftOutFilesUnder(STYLESHEET_WALK_BUILD.copied, files),
        [],
        `${pkg.dir}/${STYLESHEET_WALK_BUILD.copied} is copied whole into the build, and the build's inputs leave this file out`,
      );
      assert.ok(
        files.some((file) => file.startsWith(`${STYLESHEET_WALK_BUILD.copied}/`)),
        `${pkg.dir} has no ${STYLESHEET_WALK_BUILD.copied}/: the reading above read nothing`,
      );
    } else if (script === "tsup") {
      assert.deepEqual(
        tsupConfigProblems(read("tsup.config.ts"), (path) => files.includes(path)),
        [],
        `${pkg.dir}/tsup.config.ts reads, or may read, beyond its entries. A new option joins TSUP_OPTIONS once it is read not to make tsup open a file the entries do not reach; a config that needs more than that hashes the whole package (WHOLE_PACKAGE_BUILDS)`,
      );
    } else if (script !== NO_SCRIPT) {
      assert.deepEqual(
        leftOutFilesCompiledBy(pkg, "tsconfig.build.json"),
        [],
        `${pkg.dir}/tsconfig.build.json compiles a file the build's inputs leave out`,
      );
    }
    const reading = {
      leftOut: files.filter(isLeftOutOfBuild),
      exists: (path) => inWorkspace.has(posixPath.normalize(posixPath.join(pkg.dir, path))),
      queries: walked,
    };
    for (const file of files) {
      if (!MODULE_FILE_PATTERN.test(file) || isLeftOutOfBuild(file)) continue;
      modules += 1;
      for (const named of leftOutFilesNamedBy(file, read(file), reading)) {
        namings.push(`${pkg.dir}/${file} names ${named}`);
      }
    }
  }
  assert.ok(modules > 500, `expected the packages' modules, saw ${modules}`);
  // Each kind of package was walked: the two entry tools, the web app's pair, and no build script.
  assert.deepEqual(
    [...scripts].sort(),
    [...ENTRY_BUILD_SCRIPTS, NO_SCRIPT, STYLESHEET_WALK_BUILD.script].sort(),
  );
  assert.deepEqual(
    namings.sort(),
    NAMES_WITHOUT_READING,
    "a module names a file no build hashes for it. If the build or the built code reads a file of its own package, the package hashes its whole tree (WHOLE_PACKAGE_BUILDS, and `$TURBO_DEFAULT$` alone in its turbo.json); if it reads another package's prose or test file, the lanes that run the module name that file in `inputs`; a module that names such a file without reading it is recorded with that reason",
  );

  // …and the readers FIRE on each shape they exist for, and only on those: a
  // test file by a static, a dynamic and a `require` specifier, with no
  // extension, with its own and with `.js`; prose by a URL from the module, by
  // its last segments however the ones before them are joined — every file
  // whose path ends so, since the reader cannot tell which — and by a
  // template's fixed part; the Dockerfile; another package's README and test
  // file by a path out of the package — not a source module, a package of
  // another name, a glob, a path no left-out file of the package ends with
  // (another directory's README named with that directory), or a path out of
  // the package onto a source file or onto nothing.
  const reading = {
    leftOut: [
      "src/a.test.ts",
      "src/deep/b.integration.test.tsx",
      "scripts/c.test.mjs",
      "README.md",
      "src/testing/README.md",
      "data/report.md",
      "Dockerfile",
    ],
    exists: (path) => ["../y/README.md", "../y/src/d.test.ts", "../y/src/index.ts"].includes(path),
  };
  const tree = (path) => [...reading.leftOut, "src/index.ts"].includes(path);
  const namedBy = (file, text) => leftOutFilesNamedBy(file, text, reading);
  assert.deepEqual(namedBy("src/index.ts", 'import { a } from "./a.test";'), ["src/a.test.ts"]);
  assert.deepEqual(namedBy("src/index.ts", 'export * from "./a.test.js";'), ["src/a.test.ts"]);
  assert.deepEqual(namedBy("src/index.ts", 'const a = await import("./a.test.ts");'), [
    "src/a.test.ts",
  ]);
  assert.deepEqual(namedBy("src/index.ts", 'const b = require("./deep/b.integration.test");'), [
    "src/deep/b.integration.test.tsx",
  ]);
  assert.deepEqual(namedBy("src/deep/x.ts", 'spawn("node", ["scripts/c.test.mjs"]);'), [
    "scripts/c.test.mjs",
  ]);
  const bothReadmes = ["README.md", "src/testing/README.md"];
  assert.deepEqual(
    namedBy("src/index.ts", 'readFileSync(new URL("../README.md", import.meta.url));'),
    bothReadmes,
  );
  assert.deepEqual(
    namedBy("src/index.ts", 'readFileSync(join(here, "testing", "README.md"));'),
    bothReadmes,
  );
  assert.deepEqual(namedBy("src/index.ts", "readFileSync(`${root}/src/testing/README.md`);"), [
    "src/testing/README.md",
  ]);
  assert.deepEqual(namedBy("src/index.ts", 'readFileSync(join(here, "testing/README.md"));'), [
    "src/testing/README.md",
  ]);
  assert.deepEqual(
    namedBy("src/index.ts", 'readFileSync(join(here, "..", "data", "report.md"));'),
    ["data/report.md"],
  );
  assert.deepEqual(namedBy("tsup.config.ts", 'copyFileSync("Dockerfile", "dist/Dockerfile");'), [
    "Dockerfile",
  ]);
  // A specifier with a query names nothing, until the module is one Vite
  // bundles: then it names the file before the `?`, in or out of the package.
  const withQuery = 'import notes from "./testing/README.md?raw";';
  const outWithQuery = 'import theirs from "../../y/README.md?url";';
  assert.deepEqual(namedBy("src/index.ts", withQuery), []);
  assert.deepEqual(namedBy("src/index.ts", outWithQuery), []);
  const bundled = (text) =>
    leftOutFilesNamedBy("src/index.ts", text, { ...reading, queries: true });
  assert.deepEqual(bundled(withQuery), ["src/testing/README.md"]);
  assert.deepEqual(bundled(outWithQuery), ["../y/README.md"]);
  assert.deepEqual(bundled('import("./a.test.ts#part");'), ["src/a.test.ts"]);
  assert.deepEqual(bundled('import("./testing/README.md?raw&from=a/b");'), [
    "src/testing/README.md",
  ]);
  assert.deepEqual(bundled('const pattern = "\\.test\\.tsx?$";'), []);
  assert.deepEqual(
    namedBy("src/index.ts", 'readFileSync(new URL("../../y/README.md", import.meta.url));'),
    ["../y/README.md"],
  );
  assert.deepEqual(namedBy("src/index.ts", 'import { d } from "../../y/src/d.test.js";'), [
    "../y/src/d.test.ts",
  ]);
  assert.deepEqual(
    namedBy(
      "src/index.ts",
      [
        'import { x } from "./index";',
        'import { test } from "node:test";',
        'import a from "@x/z.test";',
        'import { y } from "../../y/src/index";',
        'const gone = "../../y/CHANGELOG.md";',
        'const glob = "**/*.test.ts";',
        'const absent = "docs/product-canon.md";',
        'const elsewhere = "docs/design/README.md";',
        'const fixture = "specs/README.md";',
        'const directory = "data/";',
      ].join("\n"),
    ),
    [],
  );
  // The pattern reader: a glob call, one with a type argument, the eager
  // spelling, the function handed on, a bracketed name; a dynamic import and
  // a URL from the module whose path is a template with a hole, a sum or a
  // `.concat()` — not another property of `import.meta`, another object's
  // `glob`, the words in a string or a comment, an import or a URL of one
  // string, of a template without a hole or of a name handed in, or a URL
  // read from another base.
  assert.deepEqual(
    viteTreeReads(
      "app/content.ts",
      [
        'const pages = import.meta.glob("./**/*.md");',
        'const typed = import.meta.glob<Page>("./*.test.ts", { eager: true });',
        'const eager = import.meta.globEager("./*.md");',
        "const handed = import.meta.glob;",
        'const bracketed = import.meta["glob"]("./*.md");',
        "const here = import.meta.url;",
        "const page = (name) => import(`./pages/${name}.ts`);",
        'const sum = (name) => import("./pages/" + name + ".ts");',
        'const joined = (name) => import("./pages/".concat(name, ".ts"));',
        "const prose = (name) => new URL(`./docs/${name}.md`, import.meta.url);",
        'const asset = (name) => new URL(("./docs/" + name), import.meta["url"]);',
        'const other = fg.glob("./**/*.md");',
        'const one = import("./pages/a");',
        "const plain = import(`./pages/a`);",
        "const handed = (specifier) => import(/* @vite-ignore */ specifier);",
        'const icon = new URL("./icon.svg", import.meta.url);',
        "const elsewhere = (name) => new URL(`./docs/${name}.md`, base);",
        "const cast = (name) => import(`./pages/${name}.ts` as string);",
        "const sure = (name) => new URL((`./docs/${name}.md` satisfies string)!, import.meta.url);",
        'const words = "import.meta.glob(\\"./*.md\\")"; // import.meta.glob("./*.md")',
      ].join("\n"),
    ),
    [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 18, 19].map((line) => `app/content.ts:${line}`),
  );
  // The copied directory: prose and a test file at any depth under it — not a
  // file of another kind there, a Dockerfile below the package's root (the
  // build hashes it), nor a left-out file elsewhere in the package.
  assert.deepEqual(
    leftOutFilesUnder("public", [
      "public/llms.txt",
      "public/NOTES.md",
      "public/deep/page.test.js",
      "public/Dockerfile",
      "public/deep/Dockerfile",
      "README.md",
      "app/a.test.ts",
      "publications/README.md",
    ]),
    ["public/NOTES.md", "public/deep/page.test.js"],
  );
  // The declaration project: the reader names a test file a configuration compiles.
  const planted = mkdtempSync(join(tmpdir(), "turbo-types-project-"));
  try {
    writeFileSync(join(planted, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(planted, "a.test.ts"), "export const b = 1;\n");
    writeFileSync(
      join(planted, "tsconfig.types.json"),
      JSON.stringify({ files: ["./a.ts", "./a.test.ts"] }),
    );
    assert.deepEqual(
      leftOutFilesCompiledBy({ dir: relative(REPO_ROOT, planted) }, "tsconfig.types.json"),
      ["a.test.ts"],
    );
  } finally {
    rmSync(planted, { recursive: true, force: true });
  }
  const tsupImport = 'import { defineConfig } from "tsup";\n';
  const entries = (list) =>
    `${tsupImport}export default defineConfig(() => ({ entry: ${list}, dts: true }));`;
  assert.deepEqual(tsupConfigProblems(entries('["src/index.ts"]'), tree), []);
  assert.deepEqual(tsupConfigProblems(entries('["src/index.ts", "src/a.test.ts"]'), tree), [
    "entry src/a.test.ts is left out of the build's inputs",
  ]);
  assert.deepEqual(tsupConfigProblems(entries('["src/**/*.ts"]'), tree), [
    "entry src/**/*.ts is a glob",
  ]);
  assert.deepEqual(tsupConfigProblems(entries('["src/gone.ts"]'), tree), [
    "entry src/gone.ts is not a file of the package",
  ]);
  assert.deepEqual(tsupConfigProblems(entries('["src/index.ts", ...more]'), tree), [
    "entry carries ...more",
  ]);
  assert.deepEqual(tsupConfigProblems(entries("sources()"), tree), [
    "entry is not an array literal",
  ]);
  assert.deepEqual(tsupConfigProblems(entries('{ index: "src/index.ts" }'), tree), [
    "the config states index",
    "entry is not an array literal",
  ]);
  assert.deepEqual(
    tsupConfigProblems(`${tsupImport}export default defineConfig({ entry });`, tree),
    ["entry is not an array literal"],
  );
  assert.deepEqual(
    tsupConfigProblems(`${tsupImport}export default defineConfig({ dts: true });`, tree),
    ["the config states 0 entry properties"],
  );
  assert.deepEqual(
    tsupConfigProblems(entries('["src/index.ts"], dts: { entry: "src/a.test.ts" }'), tree),
    ["the config states 2 entry properties"],
  );
  // An option that can make tsup read beyond the entries' graph: a hook, a
  // directory copied into dist, a loader, a plugin list, a spread of options
  // defined elsewhere.
  const withOption = (option) =>
    `${tsupImport}export default defineConfig(() => ({ entry: ["src/index.ts"], ${option} }));`;
  assert.deepEqual(tsupConfigProblems(withOption('onSuccess: "cp README.md dist/"'), tree), [
    "the config states onSuccess",
  ]);
  assert.deepEqual(tsupConfigProblems(withOption("async onSuccess() {}"), tree), [
    "the config states onSuccess",
  ]);
  assert.deepEqual(tsupConfigProblems(withOption('publicDir: "docs"'), tree), [
    "the config states publicDir",
  ]);
  assert.deepEqual(
    tsupConfigProblems(withOption('loader: { ".md": "text" }, esbuildPlugins: [prose()]'), tree),
    ['the config states ".md"', "the config states esbuildPlugins", "the config states loader"],
  );
  assert.deepEqual(tsupConfigProblems(withOption("...shared"), tree), [
    "the config states ...shared",
  ]);
  assert.deepEqual(
    tsupConfigProblems(
      withOption('format: ["esm"], clean: !options.watch, external: ["zod"]'),
      tree,
    ),
    [],
  );
  // …and a config that is anything but the one call: an option assigned after
  // the literal, a wrapper around it, a second import, an array of configs, a
  // block body, no tsup import.
  const notOneCall = [
    "the config is not the tsup import and one defineConfig call over an object literal",
  ];
  const literal = '{ entry: ["src/index.ts"] }';
  for (const config of [
    `${tsupImport}const config = ${literal};\nconfig.onSuccess = "cp README.md dist/";\nexport default defineConfig(config);`,
    `${tsupImport}export default defineConfig(() => withProse(${literal}));`,
    `${tsupImport}import { withProse } from "../../scripts/prose.mjs";\nexport default defineConfig(${literal});`,
    `${tsupImport}export default defineConfig([${literal}, ${literal}]);`,
    `${tsupImport}export default defineConfig(() => { return ${literal}; });`,
    `${tsupImport}export default defineConfig(${literal}, extra);`,
    `${tsupImport}export default withProse(defineConfig(${literal}));`,
    `export default defineConfig(${literal});`,
    `import { defineConfig } from "./tsup-with-prose";\nexport default defineConfig(${literal});`,
  ]) {
    assert.deepEqual(tsupConfigProblems(config, tree), notOneCall, config);
  }
  assert.deepEqual(
    tsupConfigProblems(`${tsupImport}export default defineConfig(${literal});`, tree),
    [],
  );
});

test("a package's Dockerfile is left out of a lane only where no module of the package spells its name", () => {
  // The lanes that leave the Dockerfile out are read from the dry run: every
  // `build` or `test` of a package that has one at its root and does not hash it.
  const tracked = trackedOnce();
  const withoutDockerfile = [];
  for (const pkg of workspacePackages) {
    const files = filesOfPackage(pkg, tracked);
    if (!files.includes("Dockerfile")) continue;
    const lanes = ["build", "test"].filter((lane) => {
      const task = tasks.get(`${pkg.name}#${lane}`);
      return task && task.command !== NO_SCRIPT && !("Dockerfile" in task.inputs);
    });
    if (lanes.length === 0) continue;
    withoutDockerfile.push(...lanes.map((lane) => `${pkg.name}#${lane}`));
    // Every module of the package, its test files included and wherever they
    // sit: the unit lane runs a test file at any depth.
    const modules = files
      .filter((path) => MODULE_FILE_PATTERN.test(path))
      .map((path) => [path, readFileSync(join(REPO_ROOT, pkg.dir, path), "utf8")]);
    assert.ok(modules.length > 100, `${pkg.dir}: saw ${modules.length} modules`);
    assert.deepEqual(
      dockerfileMentions(modules),
      [],
      `a module of ${pkg.dir} names the Dockerfile: if a test or the built code reads it, take \`!Dockerfile\` out of the lane that runs it; if the string only mentions it, say it in a comment`,
    );
  }
  assert.deepEqual(withoutDockerfile, ["@matchwire/backend#build", "@matchwire/backend#test"]);
  assert.deepEqual(
    dockerfileMentions([
      ["src/image.test.ts", 'readFileSync(new URL("../Dockerfile", import.meta.url));'],
      ["image.test.ts", "readFileSync(`${root}/Dockerfile`);"],
      ["src/app.ts", "export const app = 1;"],
      ["instrument.mjs", "// the flags are also spelled in the Dockerfile CMD"],
    ]),
    ["src/image.test.ts", "image.test.ts"],
  );
});

/** The packages the fixture edits: each has dependents, and one is a sweep package. */
const EDITED_PACKAGES = ["@matchwire/jobs", "@matchwire/observability"];
const BACKEND = "@matchwire/backend";
/** The package whose build is narrow by its stylesheet's word, edited alone: no other package waits for it. */
const WEB = "@matchwire/web";
const PROSE_SHAPES = ["README.md", "src/testing/README.md"];
const TEST_FILE_SHAPES = [
  "src/unit.test.ts",
  "src/deep/view.integration.test.tsx",
  "src/version.release.test.ts",
  "scripts/tool.test.mjs",
];
const SOURCE_SHAPE = "src/index.ts";

/** One dry run of every cached task in the fixture: `taskId → { hash, dependencies }`. */
function buildFixtureRun(root) {
  const result = spawnSync(
    join(REPO_ROOT, "node_modules/.bin/turbo"),
    ["run", ...CACHED_TASKS, "--dry=json"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: fixtureEnv(),
    },
  );
  assert.equal(result.status, 0, `turbo dry run of the fixture failed: ${result.stderr}`);
  return new Map(JSON.parse(result.stdout).tasks.map((task) => [task.taskId, task]));
}

/** TaskIds whose hash differs between two runs of the same workspace. */
const movedBetween = (before, after) =>
  [...after.keys()].filter((taskId) => after.get(taskId).hash !== before.get(taskId).hash).sort();

/**
 * `seeds` and every task that waits, directly or through others, for one of
 * them: a task's hash carries its dependencies' hashes, so this is the whole
 * set an edit moves once the tasks that hash the edited file are named.
 */
export function withDependents(seeds, run) {
  const moved = new Set(seeds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [taskId, task] of run) {
      if (moved.has(taskId) || !task.dependencies.some((dependency) => moved.has(dependency)))
        continue;
      moved.add(taskId);
      grew = true;
    }
  }
  return [...moved].sort();
}

test("in a workspace of its own, an edit to prose, to test files or to the Dockerfile moves the edited package's own type check and tests and no build — the web app's included — and a source edit moves the build and its dependents", () => {
  const dirOf = (name) => workspacePackages.find((pkg) => pkg.name === name).dir;
  const planted = [
    ...EDITED_PACKAGES.flatMap((name) =>
      [...PROSE_SHAPES, ...TEST_FILE_SHAPES, SOURCE_SHAPE].map((path) => `${dirOf(name)}/${path}`),
    ),
    `${dirOf(BACKEND)}/Dockerfile`,
    ...[...PROSE_SHAPES, ...TEST_FILE_SHAPES, SOURCE_SHAPE, "Dockerfile"].map(
      (path) => `${dirOf(WEB)}/${path}`,
    ),
  ];
  const edit = (root, shapes, names = EDITED_PACKAGES) => {
    for (const name of names) {
      for (const shape of shapes) writeFileSync(join(root, dirOf(name), shape), "edited\n");
    }
  };
  const lanesOf = (name, lanes) => lanes.map((lane) => `${name}#${lane}`);
  const readers = ["typecheck", "test", RELEASE_TASK, INTEGRATION_TASK];
  const ownLanes = EDITED_PACKAGES.flatMap((name) => lanesOf(name, readers));
  const builds = (taskIds) => taskIds.filter((taskId) => taskId.endsWith("#build"));
  const parent = mkdtempSync(join(tmpdir(), "turbo-build-inputs-"));
  try {
    const files = planted.map((path) => [path, "planted\n"]);
    const guarded = join(parent, "guarded");
    writeSweepFixture(guarded, { negations: true, edges: true, files });
    let previous = buildFixtureRun(guarded);
    // The fixture carries the real graph: the lanes named below wait for the
    // edited packages' builds, so a build that moved would move them.
    for (const downstream of [`${BACKEND}#test`, "@matchwire/web#test", `${BACKEND}#build`]) {
      const waitsFor = withDependents(lanesOf(EDITED_PACKAGES[0], ["build"]), previous);
      assert.ok(waitsFor.includes(downstream), `${downstream} does not wait for the edited build`);
    }
    const step = (shapes, names) => {
      edit(guarded, shapes, names);
      const run = buildFixtureRun(guarded);
      const moved = movedBetween(previous, run);
      previous = run;
      return moved;
    };

    // Prose: the edited packages' own readers, and nothing downstream — no
    // sweep lane either, since none globs Markdown under a package.
    let moved = step(PROSE_SHAPES);
    assert.deepEqual(moved, withDependents(ownLanes, previous), "a prose edit");
    assert.deepEqual(builds(moved), [], "a prose edit moved a build");

    // Test files: the same, and the three lanes that walk every `.ts` in the
    // repository, which hash them as their own inputs.
    moved = step(TEST_FILE_SHAPES);
    assert.deepEqual(
      moved,
      withDependents([...ownLanes, ...SWEEP_TASKS], previous),
      "a test file edit",
    );
    assert.deepEqual(builds(moved), [], "a test file edit moved a build");
    for (const still of [`${BACKEND}#test`, `${BACKEND}#typecheck`, "@matchwire/web#test"]) {
      assert.ok(!moved.includes(still), `a test file edit upstream moved ${still}`);
    }
    for (const name of EDITED_PACKAGES) {
      for (const own of lanesOf(name, ["typecheck", "test"])) {
        assert.ok(moved.includes(own), `a test file edit did not move ${own}`);
      }
    }

    // The Dockerfile: the backend's type check and release lane keep hashing
    // it (the root tasks' `$TURBO_DEFAULT$`); its build and unit lane do not.
    moved = step(["Dockerfile"], [BACKEND]);
    assert.deepEqual(
      moved,
      withDependents(lanesOf(BACKEND, ["typecheck", RELEASE_TASK]), previous),
      "a Dockerfile edit",
    );
    assert.ok(!moved.includes(`${BACKEND}#test`) && builds(moved).length === 0);

    // The web app, whose turbo.json states the three negations itself: prose,
    // test files and a Dockerfile at its root move its own readers and not its
    // build; a source file moves the build.
    const webReaders = lanesOf(WEB, readers);
    for (const [shapes, seeds] of [
      [PROSE_SHAPES, webReaders],
      [TEST_FILE_SHAPES, [...webReaders, ...SWEEP_TASKS]],
      [["Dockerfile"], webReaders],
    ]) {
      moved = step(shapes, [WEB]);
      assert.deepEqual(moved, withDependents(seeds, previous), `${WEB}: an edit to ${shapes}`);
      assert.deepEqual(builds(moved), [], `${WEB}: an edit to ${shapes} moved a build`);
      for (const own of lanesOf(WEB, ["typecheck", "test"])) {
        assert.ok(moved.includes(own), `${WEB}: an edit to ${shapes} did not move ${own}`);
      }
    }
    moved = step([SOURCE_SHAPE], [WEB]);
    assert.deepEqual(
      moved,
      withDependents([...lanesOf(WEB, CACHED_TASKS), ...SWEEP_TASKS], previous),
      `${WEB}: a source edit`,
    );
    assert.ok(moved.includes(`${WEB}#build`), `a source edit did not move ${WEB}#build`);

    // Source: the build, and everything that waits for it.
    moved = step([SOURCE_SHAPE]);
    assert.deepEqual(
      moved,
      withDependents(
        [...EDITED_PACKAGES.flatMap((name) => lanesOf(name, CACHED_TASKS)), ...SWEEP_TASKS],
        previous,
      ),
      "a source edit",
    );
    for (const reached of [
      ...lanesOf(EDITED_PACKAGES[0], ["build"]),
      ...lanesOf(EDITED_PACKAGES[1], ["build"]),
      ...lanesOf(BACKEND, ["build", "typecheck", "test"]),
      ...lanesOf("@matchwire/web", ["build", "typecheck", "test"]),
    ]) {
      assert.ok(moved.includes(reached), `a source edit did not move ${reached}`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
  // The closure reader FIRES: a task that waits through another is reached, one that waits for nothing moved is not.
  const run = new Map(
    Object.entries({
      "a#build": [],
      "b#build": ["a#build"],
      "b#test": ["b#build"],
      "c#test": [],
      "a#test": [],
    }).map(([taskId, dependencies]) => [taskId, { dependencies }]),
  );
  assert.deepEqual(withDependents(["a#build"], run), ["a#build", "b#build", "b#test"]);
  assert.deepEqual(withDependents(["a#test"], run), ["a#test"]);
});

/** Hashed inputs of one task, as repo-relative paths. */
function hashedInputsOf(taskId) {
  const task = tasks.get(taskId);
  return Object.keys(task?.inputs ?? {}).map((key) =>
    posixPath.normalize(posixPath.join(task.directory, key)),
  );
}

// --- (xi) a negation inside a walked tree is the pair of the walk ----------------

/** The one task whose inputs negate part of a tree its test walks, the tree, and the negation as written. */
const SEAM_WALK_TASK = `${WEB}#test`;
const SEAM_WALK_TREE = "packages/mcp/src";
const SEAM_WALK_NEGATION = "!$TURBO_ROOT$/packages/mcp/src/**/*.test.*";
/**
 * The web app's test files that read under the tree, each with the targets it
 * reaches there. A directory is a walk: its reader must open no file whose
 * name carries `.test.`, and says so in a test of its own
 * (`rewrite-seam-guard.test.ts`: "the walk of packages/mcp/src opens no test
 * file"). A file named one by one is held by (i)+(ii) as it is.
 */
const SEAM_WALK_READERS = {
  "apps/web/app/rewrite-seam-guard.test.ts": [SEAM_WALK_TREE],
};
/** A test file by its name, as the glob `**\/*.test.*` reads it: the name carries `.test.`. */
export const isTestFileName = (path) => /\.test\./.test(path.slice(path.lastIndexOf("/") + 1));
const isUnderSeamWalkTree = (path) => path.startsWith(`${SEAM_WALK_TREE}/`);
/**
 * Whether a target a test reaches holds a file of the tree: the tree, a path
 * under it, or a directory above it — a walk of `packages/mcp` opens the
 * same test files, and (i)+(ii) take it as wired in by any one hashed file.
 * The repository's root is not one: a test that binds it to name a file
 * elsewhere would join the table for nothing, and a walk from the root is
 * held by (xii).
 */
export const reachesSeamWalkTree = (target) =>
  target === SEAM_WALK_TREE ||
  isUnderSeamWalkTree(target) ||
  SEAM_WALK_TREE.startsWith(`${target}/`);

test("the web app's test hashes every tracked file under packages/mcp/src but the test files, which its one reader of that tree does not open", () => {
  const hashed = new Set(hashedInputsOf(SEAM_WALK_TASK).filter(isUnderSeamWalkTree));
  const tracked = trackedOnce().filter(isUnderSeamWalkTree);
  const read = tracked.filter((path) => !isTestFileName(path));
  // A reading over nothing proves nothing: the tree holds both kinds.
  assert.ok(read.length > 30 && tracked.length - read.length > 30);
  assert.deepEqual(
    read.filter((path) => !hashed.has(path)),
    [],
    "the negation reaches a file the walk opens: narrow it, or the task replays over an edit there",
  );
  assert.deepEqual(
    [...hashed].filter(isTestFileName).sort(),
    [],
    "a test file under the tree is hashed: the walk does not open it, and an edit there re-runs the web app's tests for nothing",
  );
  assert.deepEqual(
    tasks
      .get(SEAM_WALK_TASK)
      .resolvedTaskDefinition.inputs.filter((glob) => /^!(?:\.\.\/)+/.test(glob)),
    [SEAM_WALK_NEGATION.replace("$TURBO_ROOT$", "../..")],
    "the task negates one thing outside its package: the test files of the tree its seam guard walks",
  );
  const readers = Object.fromEntries(
    listTestFiles(ownerOfTask(SEAM_WALK_TASK).dir)
      .map((file) => [
        file,
        [...escapingTargets(file, ownerOfTask(SEAM_WALK_TASK).dir)]
          .filter(reachesSeamWalkTree)
          .sort(),
      ])
      .filter(([, targets]) => targets.length > 0),
  );
  assert.deepEqual(
    readers,
    SEAM_WALK_READERS,
    "a test file that reads under the tree joins SEAM_WALK_READERS — and if it walks a directory there, it leaves the test files out and pins that itself",
  );
  // …and the two readers FIRE on each shape, and on nothing else: the tree's
  // ancestors and descendants and no sibling, each lane's spelling of a name.
  assert.deepEqual(
    [
      "packages",
      "packages/mcp",
      "packages/mcp/src",
      "packages/mcp/src/testing",
      "packages/mcp/src/server.ts",
      "",
      "packages/mcp/contracts",
      "packages/mcp/src-old",
      "packages/m",
      "apps",
    ].filter(reachesSeamWalkTree),
    [
      "packages",
      "packages/mcp",
      "packages/mcp/src",
      "packages/mcp/src/testing",
      "packages/mcp/src/server.ts",
    ],
  );
  assert.deepEqual(
    [
      "src/a.test.ts",
      "src/a.integration.test.tsx",
      "src/a.release.test.ts",
      "src/a.test.mjs",
      "src/a.test.d.ts",
      "src/a.ts",
      "src/test.ts",
      "src/a.test.d/b.ts",
      "src/testing/page-walk.ts",
    ].filter(isTestFileName),
    [
      "src/a.test.ts",
      "src/a.integration.test.tsx",
      "src/a.release.test.ts",
      "src/a.test.mjs",
      "src/a.test.d.ts",
    ],
  );
});

/** Under the tree: the test file shapes of every lane, and the files the walk opens or the glob keeps. */
const SEAM_WALK_TEST_SHAPES = [
  "tools.test.ts",
  "deep/seat.integration.test.tsx",
  "version.release.test.ts",
];
const SEAM_WALK_READ_SHAPES = ["tools.ts", "testing/page-walk.ts", "testing/sample.mjs"];

test("in a workspace of its own, an edit to test files under packages/mcp/src moves no task of the web app, and an edit to a module or a testing helper there moves its test", () => {
  const files = [...SEAM_WALK_TEST_SHAPES, ...SEAM_WALK_READ_SHAPES].map((shape) => [
    `${SEAM_WALK_TREE}/${shape}`,
    "planted\n",
  ]);
  const edit = (root, shapes) => {
    for (const shape of shapes) writeFileSync(join(root, SEAM_WALK_TREE, shape), "edited\n");
  };
  const ofWeb = (taskIds) => taskIds.filter((taskId) => taskId.startsWith(`${WEB}#`));
  const mcpTest = `${ownerOf(SEAM_WALK_TREE).name}#test`;
  const parent = mkdtempSync(join(tmpdir(), "turbo-seam-walk-inputs-"));
  try {
    const guarded = join(parent, "guarded");
    writeSweepFixture(guarded, { negations: true, edges: true, files });
    let previous = buildFixtureRun(guarded);
    const step = (root, shapes) => {
      edit(root, shapes);
      const run = buildFixtureRun(root);
      const moved = movedBetween(previous, run);
      previous = run;
      return moved;
    };
    // The edit is one turbo sees — the tree's own package re-runs — and the
    // web app, which reads the tree without its test files, stays whole.
    let moved = step(guarded, SEAM_WALK_TEST_SHAPES);
    assert.ok(moved.includes(mcpTest), `a test file edit did not move ${mcpTest}`);
    assert.deepEqual(ofWeb(moved), [], "a test file edit under the tree moved the web app");
    // Each file the walk opens, or the glob keeps, moves the test on its own,
    // so the stillness above was not bought by hashing nothing.
    for (const shape of SEAM_WALK_READ_SHAPES) {
      moved = step(guarded, [shape]);
      assert.ok(moved.includes(SEAM_WALK_TASK), `${SEAM_WALK_TASK} ignored an edit to ${shape}`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- (xii) a test that walks from the root sits where the walk is hashed ---------

/** The row of a test file whose task is one of SWEEP_TASKS: the task hashes every tracked `.ts`/`.tsx` under both layers ((viii)). */
const HASHES_THE_REPOSITORY = "its task hashes the repository's source";
/**
 * Every test file that binds the repository's root or a layer and spells a
 * listing call. A file in a task of SWEEP_TASKS carries the marker; any other
 * carries the sentence its author wrote after reading the walk: where it
 * stays, and what hashes that.
 */
const ROOT_WALK_TESTS = {
  "apps/backend/src/testing/quality-cli-budget.test.ts":
    "walks its own src; the root is bound to name vitest.base.ts, an input",
  "apps/docs/scripts/next-handoff.test.mts":
    "lists its own .next, public and app; the two root manifests it opens are compared against, never read for their value",
  "apps/docs/scripts/person-webhooks.test.mjs":
    "lists packages/mcp/contracts/tools, which the task's inputs declare whole",
  "packages/mcp/src/version.release.test.ts":
    "walks its own src and dist; the root is bound to name two files, both inputs",
  "packages/db/src/candidacy-decision-records.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/choke-write-coverage.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/erasure-door-callers.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/interest-note-draft-callers.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/job-publication-delivery-readers.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/job-staff-visibility-coverage.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/matching-reads-registered-conditions.test.ts": HASHES_THE_REPOSITORY,
  "packages/db/src/open-thread-reachability.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/material-file-absence.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-access-identifiers.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-application-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-brief-guidance-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-counter-request-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-decision-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-evaluation-request-message-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-founding-copy.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-listing-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-org-field-settings-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-outreach-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-placeholders.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-pool-rule-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-scout-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-search-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/mcp/src/retired-tenant-vocab.test.ts": HASHES_THE_REPOSITORY,
  "packages/observability/src/telemetry-coverage.test.ts": HASHES_THE_REPOSITORY,
};
/**
 * The rows of SWEEP_TASKS whose source spells `.json`, each with the trees its
 * `.json` reads stay under — empty where the spelling is not a read. The three
 * tasks hash `.ts` and `.tsx` across the repository and `.json` only where
 * their inputs name it, so a tree here is one the task's own inputs hash whole.
 * The trees are the reading of whoever wrote the row.
 */
const JSON_WALK_TREES = {
  // The sweep's `JSON_TREES`: the catalogs by key path and text, the contracts by text.
  "packages/mcp/src/retired-evaluation-request-message-vocab.test.ts": [
    "apps/web/app/locales",
    "packages/mcp/contracts",
    "packages/schema/contracts",
  ],
  // `catalogFilesOf` lists one locale directory at a time under `LOCALES_ROOT`.
  "packages/mcp/src/retired-decision-vocab.test.ts": ["apps/web/app/locales"],
  // `contractFiles` walks the MCP contracts; its source walk reads `.ts` and `.tsx`.
  "packages/mcp/src/retired-scout-vocab.test.ts": ["packages/mcp/contracts"],
  // Holds a catalog's file name as a banned word; reads `.ts` and `.tsx`.
  "packages/mcp/src/retired-counter-request-vocab.test.ts": [],
  // Holds the extension as a URL suffix a generator draws; reads `.ts` and `.tsx`.
  "packages/mcp/src/material-file-absence.test.ts": [],
};

/**
 * The rows of SWEEP_TASKS that do not prune by the generated names, each with
 * the sentence saying why its walk meets no generated file. Every other row
 * of the three tasks binds what `generatedNames()` returns and asks both sets.
 */
const WALKS_WITHOUT_GENERATED_NAMES = {
  "packages/db/src/job-staff-visibility-coverage.test.ts":
    "walks its own src, where no tool writes: the package's build and reports land beside src, not under it",
  "packages/mcp/src/material-file-absence.test.ts":
    "lists its own src, where no tool writes: the package's build and reports land beside src, not under it",
  "packages/mcp/src/retired-decision-vocab.test.ts":
    "lists one locale directory at a time under apps/web/app/locales and reads the .json there",
  "packages/mcp/src/retired-founding-copy.test.ts":
    "walks apps/docs/content for .mdx and prd for .md: no tool writes either kind under either tree",
};

const LISTING_CALL = /\b(?:readdirSync|readdir|opendirSync|opendir|globSync|glob)\s*\(/;
/** Whether a test's source lists a directory: one of the six calls, spelled as a call. */
export const spellsListingCall = (source) => LISTING_CALL.test(source);
/** Whether a target the resolver found is the repository's root or one of its two layers. */
export const isRootOrLayer = (target) => target === "" || WORKSPACE_LAYERS.includes(target);
/** Whether a test file with this source, at `file` in the package at `packageDir`, walks from the root: it binds the root or a layer, and it lists. */
export const walksFromRoot = (source, file, packageDir) =>
  spellsListingCall(source) && [...escapingTargetsOf(source, file, packageDir)].some(isRootOrLayer);

/** What is wrong with a table of root walkers, given the walkers found (`file → taskId`). */
export function rootWalkProblems(found, table, sweepTasks) {
  const problems = [];
  for (const [file, taskId] of Object.entries(found)) {
    const row = table[file];
    const swept = sweepTasks.includes(taskId);
    if (row === undefined)
      problems.push(
        swept
          ? `${file} walks from the root in ${taskId}: add its row`
          : `${file} walks from the root in ${taskId}, which does not hash the repository: move it to a task that does, or write where the walk stays`,
      );
    else if (swept && row !== HASHES_THE_REPOSITORY)
      problems.push(`${file} runs in ${taskId}: its row is the marker`);
    else if (!swept && (row === HASHES_THE_REPOSITORY || row.trim() === ""))
      problems.push(
        `${file} runs in ${taskId}, which does not hash the repository: its row says where the walk stays`,
      );
  }
  for (const file of Object.keys(table))
    if (!(file in found)) problems.push(`${file} no longer walks from the root: drop its row`);
  return problems;
}

const JSON_SPELLING = /\.json(?!\w)/;
/** Whether a test's source spells the `.json` extension: the dot, the four letters, and no further letter. */
export const spellsJson = (source) => JSON_SPELLING.test(source);

/**
 * What is wrong with a table of `.json` trees. `spelling` are the walkers of
 * the repo-wide tasks whose source spells `.json` (`file → taskId`),
 * `trackedPaths` every tracked file, and `hashedOf(taskId)` the files that
 * task's own inputs hash — all repo-relative.
 */
export function jsonWalkProblems(spelling, table, trackedPaths, hashedOf) {
  const problems = [];
  for (const [file, taskId] of Object.entries(spelling)) {
    const trees = table[file];
    if (trees === undefined) {
      problems.push(
        `${file} walks from the root in ${taskId} and spells .json: add its row, with the trees its .json reads stay under`,
      );
      continue;
    }
    const hashed = new Set(hashedOf(taskId));
    for (const tree of trees) {
      const json = trackedPaths.filter(
        (path) => path.startsWith(`${tree}/`) && path.endsWith(".json"),
      );
      if (json.length === 0) problems.push(`${file}: no tracked .json under ${tree}`);
      const unhashed = json.filter((path) => !hashed.has(path));
      if (unhashed.length > 0)
        problems.push(
          `${file} reads .json under ${tree}, and ${taskId} does not hash ${unhashed.length} of ${json.length} there (${unhashed[0]}): name the tree in the task's inputs`,
        );
    }
  }
  for (const file of Object.keys(table))
    if (!(file in spelling))
      problems.push(`${file} is no walker of a repo-wide task that spells .json: drop its row`);
  return problems;
}

test("a test file that binds the root or a layer and lists a directory is a recorded row: in a task that hashes the repository's source, or with the sentence saying where its walk stays", () => {
  const found = {};
  for (const pkg of workspacePackages) {
    for (const file of listTestFiles(pkg.dir)) {
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      if (walksFromRoot(source, file, pkg.dir)) found[file] = `${pkg.name}#${laneOf(file)}`;
    }
  }
  // A reading over nothing proves nothing: both kinds of row exist.
  const swept = Object.values(found).filter((taskId) => SWEEP_TASKS.includes(taskId));
  assert.ok(swept.length > 10 && Object.keys(found).length - swept.length > 3);
  assert.deepEqual(
    rootWalkProblems(found, ROOT_WALK_TESTS, SWEEP_TASKS),
    [],
    "ROOT_WALK_TESTS names every test that walks from the root, and what the row says is read when it is written",
  );

  // …and the picker FIRES on each spelling of a listing, and only on a file
  // that also binds the root or a layer.
  const at = "packages/db/src/planted.test.ts";
  const root = 'const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");\n';
  const picked = (source) => walksFromRoot(source, at, "packages/db");
  const spellings = [
    "readdirSync(dir)",
    "await readdir(dir)",
    "opendirSync(dir)",
    "await opendir(dir)",
    'globSync("**/*.ts", { cwd: dir })',
    'glob("**/*.ts", { cwd: dir })',
  ];
  assert.deepEqual(
    spellings.filter((call) => picked(`${root}${call};\n`)),
    spellings,
  );
  assert.equal(
    picked(
      `const layer = join(dirname(fileURLToPath(import.meta.url)), "..", "..");\nreaddirSync(layer);\n`,
    ),
    true,
  );
  assert.deepEqual(
    [
      // binds the root, lists nothing
      `${root}readFileSync(join(root, "turbo.json"), "utf8");\n`,
      // a name that only ends like a listing call, and the bare import
      `${root}import { readdirSync } from "node:fs";\nmyreaddirSync(root);\n`,
      // lists, and reaches no further than another package
      'const here = dirname(fileURLToPath(import.meta.url));\nreaddirSync(join(here, "..", "..", "mcp", "contracts"));\n',
      // lists inside its own package
      'const here = dirname(fileURLToPath(import.meta.url));\nreaddirSync(join(here, "testing"));\n',
    ].filter(picked),
    [],
  );
  assert.deepEqual(
    ["", "apps", "packages", "apps/web", "packages/db/src", "docs"].filter(isRootOrLayer),
    ["", "apps", "packages"],
  );

  // …and the table's reading FIRES on each way a row goes wrong.
  const task = { swept: SWEEP_TASKS[0], narrow: "@matchwire/web#test" };
  const problems = (walkers, table) => rootWalkProblems(walkers, table, SWEEP_TASKS).length;
  assert.equal(
    problems({ a: task.swept, b: task.narrow }, { a: HASHES_THE_REPOSITORY, b: "stays in src" }),
    0,
  );
  assert.equal(problems({ a: task.narrow }, {}), 1, "a new walker outside the repo-wide tasks");
  assert.equal(problems({ a: task.swept }, {}), 1, "a new walker inside one, before its row");
  assert.equal(problems({}, { a: HASHES_THE_REPOSITORY }), 1, "a row whose file stopped walking");
  assert.equal(
    problems({ a: task.narrow }, { a: HASHES_THE_REPOSITORY }),
    1,
    "the marker outside the repo-wide tasks",
  );
  assert.equal(problems({ a: task.narrow }, { a: " " }), 1, "an empty sentence");
  assert.equal(
    problems({ a: task.swept }, { a: "stays in src" }),
    1,
    "a sentence inside a repo-wide task",
  );
});

test("a walker of a repo-wide task that spells .json is a recorded row, and the task's own inputs hash every tracked .json under each tree the row names", () => {
  const spelling = {};
  let walkers = 0;
  for (const pkg of workspacePackages) {
    for (const file of listTestFiles(pkg.dir)) {
      const taskId = `${pkg.name}#${laneOf(file)}`;
      if (!SWEEP_TASKS.includes(taskId)) continue;
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      if (!walksFromRoot(source, file, pkg.dir)) continue;
      walkers += 1;
      if (spellsJson(source)) spelling[file] = taskId;
    }
  }
  // A reading over nothing proves nothing: the walkers were found, some spell
  // `.json` and most do not, and some row names a tree.
  const picked = Object.keys(spelling).length;
  assert.ok(walkers > 10 && picked > 0 && picked < walkers);
  assert.ok(Object.values(JSON_WALK_TREES).some((trees) => trees.length > 0));
  assert.deepEqual(
    jsonWalkProblems(spelling, JSON_WALK_TREES, trackedOnce(), hashedInputsOf),
    [],
    "JSON_WALK_TREES names every walker of a repo-wide task that spells .json, and each tree is hashed whole by the task's own inputs",
  );

  // …and the picker FIRES on the extension as it is spelled, and only on it.
  const spellings = [
    'name.endsWith(".json")',
    "const EXTENSIONS = ['.ts', '.json'];",
    "`${namespace}.json`",
    "/\\.json$/",
    'join(root, "turbo.json")',
  ];
  assert.deepEqual(spellings.filter(spellsJson), spellings);
  assert.deepEqual(
    [
      "JSON.parse(text)",
      "await response.json()",
      'name.endsWith(".jsonl")',
      "file_json_resume",
      '".JSON"',
    ].filter(spellsJson),
    ["await response.json()"],
    "a method named json is spelled the same: its row carries no tree",
  );

  // …and the table's reading FIRES on each way a row goes wrong.
  const tracked = ["apps/a/locales/en/x.json", "apps/a/locales/en/y.json", "apps/a/src/x.ts"];
  const hashes = (paths) => () => paths;
  const count = (found, table, hashed = tracked) =>
    jsonWalkProblems(found, table, tracked, hashes(hashed)).length;
  const task = SWEEP_TASKS[0];
  assert.equal(count({ a: task, b: task }, { a: ["apps/a/locales"], b: [] }), 0);
  assert.equal(count({ a: task }, {}), 1, "a walker that spells .json, before its row");
  assert.equal(count({}, { a: [] }), 1, "a row whose file no longer spells .json or walks");
  assert.equal(
    count({ a: task }, { a: ["apps/a/locales"] }, ["apps/a/locales/en/x.json"]),
    1,
    "a tree with a tracked .json the task does not hash",
  );
  assert.equal(
    count({ a: task }, { a: ["apps/a/locales"] }, []),
    1,
    "a tree the task hashes nothing of",
  );
  assert.equal(count({ a: task }, { a: ["apps/a/src"] }), 1, "a tree with no tracked .json");
  assert.equal(
    count({ a: task }, { a: ["apps/a/locale"] }),
    1,
    "a tree named by a prefix of a directory's name",
  );
});

/**
 * Whether a test's source prunes by the generated names: a name bound to what
 * `generatedNames()` returns, from the package's module, has both of its sets
 * asked — `<name>.directories.has(…)` and `<name>.files.has(…)`.
 */
export function prunesByGeneratedNames(file, text) {
  if (!spellsGeneratedNamesModule(file, text)) return false;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const bound = new Set();
  const asked = new Set();
  const bind = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === "generatedNames"
    )
      bound.add(node.name.text);
    ts.forEachChild(node, bind);
  };
  const ask = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "has" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      ts.isIdentifier(node.expression.expression.expression) &&
      bound.has(node.expression.expression.expression.text)
    )
      asked.add(node.expression.expression.name.text);
    ts.forEachChild(node, ask);
  };
  bind(source);
  ask(source);
  return asked.has("directories") && asked.has("files");
}

/** What is wrong with a table of the walkers that do not prune, given `file → source` of the walkers of the repo-wide tasks. */
export function generatedNamesWalkProblems(walkers, table) {
  const problems = [];
  for (const [file, source] of Object.entries(walkers)) {
    const prunes = prunesByGeneratedNames(file, source);
    const row = table[file];
    if (prunes && row !== undefined)
      problems.push(`${file} prunes by the generated names: drop its row`);
    else if (!prunes && (row === undefined || row.trim() === ""))
      problems.push(
        `${file} walks from the root and does not leave out what its task leaves out: bind generatedNames() from ${GENERATED_NAMES_MODULE} and ask .directories.has(…) before descending and .files.has(…) before reading, or add its row, saying why the walk meets no generated file`,
      );
  }
  for (const file of Object.keys(table))
    if (!(file in walkers)) problems.push(`${file} is no walker of a repo-wide task: drop its row`);
  return problems;
}

test("a walker of a repo-wide task asks both sets of the generated names, or is a recorded row with the sentence saying why its walk meets none", () => {
  const walkers = {};
  for (const pkg of workspacePackages) {
    for (const file of listTestFiles(pkg.dir)) {
      if (!SWEEP_TASKS.includes(`${pkg.name}#${laneOf(file)}`)) continue;
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      if (walksFromRoot(source, file, pkg.dir)) walkers[file] = source;
    }
  }
  // A reading over nothing proves nothing: most walkers prune, and each of the three packages has one that does.
  const pruning = Object.keys(walkers).filter((file) =>
    prunesByGeneratedNames(file, walkers[file]),
  );
  assert.ok(pruning.length >= 20, `saw ${pruning.length} walkers that prune`);
  for (const taskId of SWEEP_TASKS)
    assert.ok(
      pruning.some((file) => file.startsWith(`${ownerOfTask(taskId).dir}/`)),
      `no walker of ${taskId} prunes by the generated names`,
    );
  assert.deepEqual(generatedNamesWalkProblems(walkers, WALKS_WITHOUT_GENERATED_NAMES), []);

  // …and the reading FIRES on a walker that lost either question, the binding
  // or the import, and only on those.
  const at = "packages/db/src/planted.test.ts";
  const importLine = 'import { generatedNames } from "./testing/generated-names";\n';
  const binding = "const GENERATED = generatedNames();\n";
  const directories = "if (GENERATED.directories.has(entry.name)) continue;\n";
  const files = "if (!GENERATED.files.has(entry.name)) found.push(entry.name);\n";
  const prunes = (text) => prunesByGeneratedNames(at, text);
  assert.equal(prunes(importLine + binding + directories + files), true);
  assert.equal(
    prunes(
      `${importLine}function walk() {\n${directories}${files}}\nconst GENERATED = generatedNames();\n`,
    ),
    true,
    "the binding below its use",
  );
  assert.deepEqual(
    [
      importLine + binding + directories,
      importLine + binding + files,
      importLine + directories + files,
      binding + directories + files,
      // the question in a comment, on another name, or as a property never called
      `${importLine}${binding}${directories}// GENERATED.files.has(entry.name)\n`,
      `${importLine}${binding}${directories}if (OTHER.files.has(entry.name)) return;\n`,
      `${importLine}${binding}${directories}const files = GENERATED.files;\n`,
      // the names taken apart, which this reading does not follow
      `${importLine}const { directories, files } = generatedNames();\ndirectories.has(a); files.has(a);\n`,
    ].filter(prunes),
    [],
  );
  const count = (texts, table) => generatedNamesWalkProblems(texts, table).length;
  const pruned = { [at]: importLine + binding + directories + files };
  const bare = { [at]: "readdirSync(root);\n" };
  assert.equal(count(pruned, {}), 0);
  assert.equal(count(bare, {}), 1, "a walker that does not prune, before its row");
  assert.equal(count(bare, { [at]: " " }), 1, "an empty sentence");
  assert.equal(count(bare, { [at]: "walks its own src" }), 0);
  assert.equal(
    count(pruned, { [at]: "walks its own src" }),
    1,
    "a sentence on a walker that prunes",
  );
  assert.equal(count({}, { [at]: "walks its own src" }), 1, "a row whose file stopped walking");
});

// --- (x) a type check hashes every file its compiler reads ---------------------

/** What the reader below stands in for: the project is the package's own `tsconfig.json`. */
const TYPECHECK_COMMAND = "tsc --noEmit";

/** Packages whose `typecheck` script does not end in the bare `tsc --noEmit`. */
export function typechecksOffTheDefaultProject(packages) {
  return packages
    .filter((pkg) => pkg.manifest.scripts?.typecheck !== undefined)
    .filter((pkg) => pkg.manifest.scripts.typecheck.split("&&").at(-1).trim() !== TYPECHECK_COMMAND)
    .map((pkg) => pkg.name)
    .sort();
}

/** Repo-relative path of every file `tsc` reads for the `tsconfig.json` in `dir`: the program's files, nothing checked. */
function compilerReads(dir) {
  const config = ts.getParsedCommandLineOfConfigFile(
    join(REPO_ROOT, dir, "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) =>
        assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
    },
  );
  const program = ts.createProgram({
    rootNames: config.fileNames,
    options: config.options,
    projectReferences: config.projectReferences,
  });
  return program.getSourceFiles().map((file) => repoRelative(file.fileName));
}

/**
 * The files among `reads` an edit to would not move `taskId`'s hash: tracked,
 * and hashed neither by the task, nor by a task it waits for directly or
 * through another, nor globally. All paths are repo-relative; `run` is a dry
 * run's tasks by taskId.
 */
export function readsOutsideTheHash(taskId, reads, run, tracked, global) {
  const hashed = new Set(global);
  const seen = new Set();
  const fold = (id) => {
    const task = run.get(id);
    if (!task || seen.has(id)) return;
    seen.add(id);
    for (const key of Object.keys(task.inputs))
      hashed.add(posixPath.normalize(posixPath.join(task.directory, key)));
    task.dependencies.forEach(fold);
  };
  fold(taskId);
  return reads.filter((path) => tracked.has(path) && !hashed.has(path)).sort();
}

test("every tracked file a type check reads is hashed by the task, by one it waits for, or globally", () => {
  assert.deepEqual(
    typechecksOffTheDefaultProject(workspacePackages),
    [],
    "the reader builds the program of the package's own tsconfig.json: a `typecheck` that ends in anything but `tsc --noEmit` checks a project this test does not read",
  );
  const tracked = new Set(trackedOnce());
  const gaps = [];
  let beyondThePackage = 0;
  for (const pkg of workspacePackages) {
    if (pkg.manifest.scripts?.typecheck === undefined) continue;
    const reads = compilerReads(pkg.dir);
    assert.ok(
      reads.some((path) => path.startsWith(`${pkg.dir}/`)),
      `${pkg.name}: the program holds no file of the package`,
    );
    beyondThePackage += reads.filter(
      (path) => tracked.has(path) && !path.startsWith(`${pkg.dir}/`),
    ).length;
    for (const path of readsOutsideTheHash(
      `${pkg.name}#typecheck`,
      reads,
      tasks,
      tracked,
      globalFiles,
    ))
      gaps.push(`${pkg.name}#typecheck reads ${path}, unhashed`);
  }
  assert.deepEqual(
    gaps,
    [],
    "name the file in the package's `typecheck.inputs` (turbo.json; a $TURBO_ROOT$ path for one outside the package, and for one of the package the negation that left it out comes off): an edit there replays the old type check otherwise",
  );
  assert.ok(
    beyondThePackage > 0,
    "no program read a tracked file outside its package: the reader sees nothing",
  );
  // …and the judge FIRES on the shapes it exists for, and only on those: a
  // file hashed nowhere, in the package or outside it, and one hashed only by
  // a task this one does not wait for — not a file the task hashes, one a
  // task it waits for hashes (directly or through another), a global input,
  // or a file git does not track.
  const task = (directory, inputs, dependencies = []) => ({
    directory,
    inputs: Object.fromEntries(inputs.map((key) => [key, "h"])),
    dependencies,
  });
  const run = new Map([
    ["a#typecheck", task("apps/a", ["src/a.ts", "../../apps/b/src/named.ts"], ["m#build"])],
    ["m#build", task("packages/m", ["src/m.ts"], ["l#build"])],
    ["l#build", task("packages/l", ["src/l.ts"])],
    ["b#build", task("apps/b", ["src/named.ts", "src/stranger.ts"])],
  ]);
  const reads = [
    "apps/a/src/a.ts",
    "apps/a/src/left-out.ts",
    "apps/b/src/named.ts",
    "packages/m/src/m.ts",
    "packages/l/src/l.ts",
    "tsconfig.base.json",
    "packages/m/dist/index.d.ts",
    "apps/b/src/stranger.ts",
    "apps/b/src/nowhere.ts",
  ];
  const fixtureTracked = new Set(reads.filter((path) => !path.includes("/dist/")));
  assert.deepEqual(
    readsOutsideTheHash("a#typecheck", reads, run, fixtureTracked, ["tsconfig.base.json"]),
    ["apps/a/src/left-out.ts", "apps/b/src/nowhere.ts", "apps/b/src/stranger.ts"],
  );
  const scripted = (name, typecheck) => ({ name, manifest: { scripts: { typecheck } } });
  assert.deepEqual(
    typechecksOffTheDefaultProject([
      scripted("@x/bare", "tsc --noEmit"),
      scripted("@x/generated", "react-router typegen && tsc --noEmit"),
      scripted("@x/project", "tsc --noEmit -p tsconfig.other.json"),
      scripted("@x/trailing", "tsc --noEmit && tsc -p tsconfig.other.json"),
      { name: "@x/none", manifest: {} },
    ]),
    ["@x/project", "@x/trailing"],
  );
});
