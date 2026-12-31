// Which packages a PR's diff REACHES, for the mutation job (docs/decisions/0045).
//
// `turbo run mutate --affected` was the whole selection until a lockfile edit
// outside every importer — the seven `overrides` lines of ADR-0248 — made
// turbo claim every package: its lockfile analysis attributes a change it
// cannot place under one importer to all of them, and the job that measures
// one package at a time ran past its ceiling on a change that could not move
// any package's score. Measured 2026-10-14 with turbo 2.10.12 over a fixture:
// a root `package.json` edit, a `pnpm-workspace.yaml` edit and a lockfile edit
// confined to one importer each select correctly (nothing, nothing, that
// importer); a lockfile edit in the top-level `overrides` or `settings`
// section selects everything.
//
// So the CHANGE SET is this file's, and the GRAPH stays turbo's: the script
// names the packages the diff reaches directly, and the workflow hands them
// to turbo in one invocation, one filter each. A package is reached directly
// by a changed file its `mutate` task reads — the task's declared `inputs`
// (the package's own turbo.json first, then the root's, `$TURBO_EXTENDS$`
// adding the root's to the package's), or, while neither declares any, every
// file under the package except its top-level prose and `docs/`
// (`DEFAULT_MUTATE_INPUTS`) — by a change to the root turbo.json's `mutate`
// task definition, which reaches every package, by a change to what its own
// importer in `pnpm-lock.yaml`
// resolves — its dependency set, a resolved version, or anything in the
// transitive closure of those versions through `snapshots` and `packages`
// (a catalog bump reaches every importer that reads the entry, a transitive
// floor reaches every importer whose closure holds it) — or by one of
// turbo.json's `globalDependencies` (the two root files every sandbox
// copies), which reach every package. A lockfile edit that moves no
// importer's closure — an `overrides` line that resolves to what was already
// there, `settings` — reaches none, and neither does any other root file
// (a turbo.json edit outside the `mutate` task included).
//
// What a reached package's filter selects depends on whether the change can
// move the package's OWN score. Stryker runs a package's tests in a sandbox,
// a copy of the files its `stryker.config.json` `ignorePatterns` let
// through, so a changed file the sandbox never receives — a test at the
// package's top level that reads its own `dist`, the package's turbo.json —
// cannot. It can still move what the package builds, and a dependent's tests
// resolve that build: such a package goes in as `--filter=...^<name>`, its
// dependents without itself. A package goes in as `--filter=...<name>`,
// itself and its dependents, when a changed input is one its sandbox
// receives, when its Stryker config or its own turbo.json's `mutate` task
// definition changed, when the reach came through the lockfile, a global
// dependency or the root `mutate` task — or when it carries no Stryker
// config at all, where there is no sandbox to read. One received file among
// the changed inputs is enough, and a diff that moves a file out of the
// sandbox lists the path it left (`--no-renames`). The sandbox is read from
// the head's config with Stryker's own matcher and walk (`sandboxReceives`);
// a config whose patterns do not open with `**`, or one that runs `inPlace`,
// is not read, and every input of that package counts as received — as does
// a declared input that lies outside the package.
//
// `node scripts/mutation-affected.mjs --base <ref> --head <ref> [--filters]`
// prints the reached packages one per line, or with `--filters` the turbo
// arguments on one line (empty when none). Both refs are read through git, so
// the answer is the same on a dirty checkout and on the CI merge commit. A
// head without lockfile importers is refused (exit 1): "no package reached"
// and "no packages known" are different answers. So is a head whose lockfile
// repeats a mapping key, which pnpm refuses too. A BASE that repeats one is
// read, or the PR that repairs it could not be measured; every importer that
// resolves through the repeated key is reached (`baseLockfileOf`).
import { spawnSync } from "node:child_process";
import { dirname, join, matchesGlob } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Minimatch } from "minimatch";
import { parseDocument, parse as parseYaml, visit } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCKFILE = "pnpm-lock.yaml";
const GIT_BUFFER = 64 * 1024 * 1024;

/**
 * Parse JSON that may carry comments (`turbo.json`, a package's
 * `turbo.json`). A string is copied verbatim, so the `//` of a URL and the
 * `/*` of a glob inside one are never read as a comment.
 */
export function parseJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"') {
      out += c;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") {
          out += text[i] + (text[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += text[i];
        i++;
        if (text[i - 1] === '"') break;
      }
      continue;
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: GIT_BUFFER });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** The file's text at `ref`, or `null` when it does not exist there. */
function fileAt(root, ref, path) {
  const result = spawnSync("git", ["show", `${ref}:${path}`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: GIT_BUFFER,
  });
  return result.status === 0 ? result.stdout : null;
}

/**
 * What a package's `mutate` task reads while no turbo.json declares its
 * `inputs`: every file turbo hashes for the package, minus the prose at the
 * package's top level and its `docs/` — none of which a package's Stryker
 * sandbox copies (it takes the manifest, configs, `src/` and, for some
 * packages, `contracts/`). Markdown under `src/` stays an
 * input: a test there may read it.
 */
export const DEFAULT_MUTATE_INPUTS = [
  "$TURBO_DEFAULT$",
  "!*.md",
  "!*.mdx",
  "!README*",
  "!CHANGELOG*",
  "!docs/**",
];

/**
 * Whether the repository file `file` is one of the `inputs` of the package at
 * `path`, read as turbo reads them: globs relative to the package,
 * `$TURBO_DEFAULT$` for every file under it, `$TURBO_ROOT$/` for a
 * repository-root glob, and `!` excluding what any positive entry included.
 */
export function isTaskInput(inputs, path, file) {
  const inside = file.startsWith(`${path}/`) ? file.slice(path.length + 1) : null;
  const matches = (glob) => {
    if (glob === "$TURBO_DEFAULT$") return inside !== null;
    if (glob.startsWith("$TURBO_ROOT$/"))
      return matchesGlob(file, glob.slice("$TURBO_ROOT$/".length));
    return inside !== null && matchesGlob(inside, glob);
  };
  const positives = inputs.filter((glob) => !glob.startsWith("!"));
  const negatives = inputs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  return positives.some(matches) && !negatives.some(matches);
}

/**
 * The `mutate` inputs a package's task runs with, as turbo resolves them: the
 * package's own declaration replaces the root's unless it names
 * `$TURBO_EXTENDS$`, which adds the root's; with neither, the default.
 */
export function mutateInputs(own, rootInputs) {
  const inherited = rootInputs ?? DEFAULT_MUTATE_INPUTS;
  if (own === undefined) return inherited;
  return own.includes("$TURBO_EXTENDS$")
    ? [...inherited, ...own.filter((glob) => glob !== "$TURBO_EXTENDS$")]
    : own;
}

const STRYKER_CONFIG = "stryker.config.json";

/**
 * Whether the sandbox of a Stryker run configured with `ignorePatterns`
 * receives the repository file `file` — Stryker's own decision, taken the way
 * its project reader takes it (`@stryker-mutator/core`,
 * `fs/project-reader.js`, `resolveInputFileNames`): the tree is walked from
 * the repository root, where every package's `mutate` script starts Stryker;
 * each entry starts out received and meets the rules in written order, a
 * plain rule dropping a received entry and a `!` rule taking a dropped one
 * back; an entry is tried by its name, its path and its path behind a `/`,
 * a directory also with a trailing `/` and, against a `!` rule, as a prefix
 * of what the rule names; and a file under a dropped directory is never
 * reached. The matcher is minimatch with Stryker's options.
 *
 * Only the shape every config here has is read: a list that opens with `**`
 * (drop everything, then take back). Any other list — none at all included —
 * answers "received" for every file, the side that measures. Stryker's
 * standing rules (`node_modules`, `.git`, its own temp directory and
 * reports, a few build directories) come before the config's list, so the
 * opening `**` drops again whatever they dropped and only the rules after it
 * decide: they are left out without changing an answer.
 */
export function sandboxReceives(ignorePatterns) {
  if (!Array.isArray(ignorePatterns) || ignorePatterns[0] !== "**") return () => true;
  const rules = ignorePatterns.map(
    (pattern) => new Minimatch(pattern, { dot: true, flipNegate: true, nocase: true }),
  );
  const matchesFile = (name, path, rule) =>
    rule.match(name) || rule.match(path) || rule.match(`/${path}`);
  const matchesDirectory = (name, path, rule) =>
    matchesFile(name, path, rule) ||
    rule.match(`/${path}/`) ||
    rule.match(`${path}/`) ||
    (rule.negate && (rule.match(`/${path}`, true) || rule.match(path, true)));
  return (file) => {
    const segments = file.split("/");
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const matches = depth < segments.length ? matchesDirectory : matchesFile;
      const path = segments.slice(0, depth).join("/");
      let received = true;
      for (const rule of rules) {
        if (rule.negate !== received && matches(segments[depth - 1], path, rule)) {
          received = rule.negate;
        }
      }
      if (!received) return false;
    }
    return true;
  };
}

/**
 * The files among `files` that the sandbox of the package at `path` receives
 * from OUTSIDE the package. Nothing in the selection looks at them per
 * package: each has to be one of turbo.json's `globalDependencies`, which
 * reach every package.
 */
export function sandboxedOutsidePackage(ignorePatterns, path, files) {
  const receives = sandboxReceives(ignorePatterns);
  return files.filter((file) => !file.startsWith(`${path}/`) && receives(file));
}

/** The `mutate` task definition of a parsed turbo.json, as a comparable string. */
const mutateTaskOf = (config) => JSON.stringify(config?.tasks?.mutate ?? null);

const withSections = (lock) => ({ importers: {}, packages: {}, snapshots: {}, ...(lock ?? {}) });

/** The parsed lockfile, or an empty one; a repeated mapping key throws. */
const lockfileOf = (text) => withSections(text === null ? null : parseYaml(text));

/**
 * The base's lockfile, read even when a mapping key is repeated. No copy wins:
 * whichever one were taken, a head that kept that copy would compare equal and
 * hide what the other copy had resolved. The key holds the list of its copies
 * instead, a value no well-formed lockfile has there, so every importer whose
 * closure meets the key differs from the head and is measured; a repeated
 * `importers` section is in the closure of every importer. Any other YAML
 * error still throws.
 */
function baseLockfileOf(text) {
  if (text === null) return withSections(null);
  const doc = parseDocument(text, { uniqueKeys: false });
  if (doc.errors.length > 0) throw doc.errors[0];
  visit(doc, {
    Map(_, map) {
      const copies = Map.groupBy(map.items, (pair) => String(pair.key));
      if (copies.size === map.items.length) return;
      map.items = [...copies.values()].map((pairs) => {
        if (pairs.length > 1) pairs[0].value = doc.createNode(pairs.map((pair) => pair.value));
        return pairs[0];
      });
    },
  });
  return withSections(doc.toJS());
}

/** Importer paths of a lockfile, the root importer `.` left out. */
export function importerPaths(lock) {
  return Object.keys(lock.importers ?? {}).filter((path) => path !== ".");
}

/** The `packages` key of a snapshot key: the peer suffix dropped. */
const packageKeyOf = (snapshotKey) => snapshotKey.replace(/\(.*$/, "");

/**
 * Everything the importer at `path` resolves, as one canonical string: each
 * direct entry's specifier and version, and for every resolved version the
 * transitive closure through `snapshots` (its `dependencies` and
 * `optionalDependencies`) with each reached snapshot's and package's record.
 * Two lockfiles agree on an importer exactly when this string agrees — a
 * transitive floor moved under it is a different string, an `overrides`
 * line that changed nothing it resolves is the same string.
 */
export function importerClosure(lock, path) {
  // A base that repeats the whole section (`baseLockfileOf`) has no one record
  // for `path`: the copies stand in for it, so even an empty head differs.
  const importer = Array.isArray(lock.importers) ? lock.importers : (lock.importers?.[path] ?? {});
  const reached = new Map();
  const queue = [];
  // A dependency map is `name: version(peers)` and the snapshot's own key is
  // `name@version(peers)` — except an alias, written `name: other@version(peers)`,
  // whose snapshot is keyed by the aliased package. A `link:` version is a
  // workspace package with its own importer, never a snapshot.
  const snapshotKeyOf = (name, version) =>
    /^(@[^/]+\/)?[^@/:]+@./.test(packageKeyOf(version)) ? version : `${name}@${version}`;
  const enqueue = (name, version) => {
    if (typeof version === "string" && !version.startsWith("link:")) {
      queue.push(snapshotKeyOf(name, version));
    }
  };
  for (const section of Object.values(importer)) {
    if (section === null || typeof section !== "object") continue;
    for (const [name, entry] of Object.entries(section)) {
      enqueue(name, typeof entry === "string" ? entry : entry?.version);
    }
  }
  while (queue.length > 0) {
    const key = queue.pop();
    if (reached.has(key)) continue;
    const snapshot = lock.snapshots?.[key] ?? null;
    const pkg = lock.packages?.[packageKeyOf(key)] ?? null;
    reached.set(key, { snapshot, package: pkg });
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(snapshot?.[section] ?? {}))
        enqueue(name, version);
    }
  }
  // Direct entries by name, so an importer whose versions resolve to the same
  // snapshots but through other specifiers still differs; closure sorted by key.
  const closure = [...reached.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({ importer, closure });
}

/**
 * The workspace packages `changedFiles` reaches directly, as a map from the
 * importer path of `head` to whether the package ITSELF is measured (`true`)
 * or only its dependents (`false`). Pure over its inputs so the fixture test
 * can drive it with lockfile objects. `sandboxOf(path)` answers which files
 * the package's sandbox receives, or `null` for a package without a Stryker
 * config; `ownMutateTaskChanged(path)` whether the package's own turbo.json
 * moved its `mutate` task definition.
 */
export function reachedSelections({
  changedFiles,
  head,
  base,
  globalDependencies,
  mutateTaskChanged = false,
  inputsOf = () => DEFAULT_MUTATE_INPUTS,
  sandboxOf = () => null,
  ownMutateTaskChanged = () => false,
}) {
  const paths = importerPaths(head).sort();
  if (mutateTaskChanged || globalDependencies.some((file) => changedFiles.includes(file))) {
    return new Map(paths.map((path) => [path, true]));
  }
  const lockfileChanged = changedFiles.includes(LOCKFILE);
  const reached = new Map();
  for (const path of paths) {
    const inputs = inputsOf(path);
    const changedInputs = changedFiles.filter((file) => isTaskInput(inputs, path, file));
    const own =
      ownMutateTaskChanged(path) ||
      (lockfileChanged && importerClosure(head, path) !== importerClosure(base, path));
    if (changedInputs.length === 0 && !own) continue;
    const receives = own ? null : sandboxOf(path);
    // An input declared from outside the package (`$TURBO_ROOT$/`) is one the
    // task says it reads: no sandbox rule is asked about it.
    reached.set(
      path,
      receives === null ||
        changedInputs.some((file) => !file.startsWith(`${path}/`) || receives(file)),
    );
  }
  return reached;
}

/**
 * The reached packages at `head` as `{ name, measured }`, names from their
 * manifests and sorted; `null` when `head` knows no packages.
 */
export function reachedPackageSelections(root, base, head) {
  const changedFiles = git(root, ["diff", "--name-only", "--no-renames", base, head])
    .split("\n")
    .filter(Boolean);
  const headLock = lockfileOf(fileAt(root, head, LOCKFILE));
  if (importerPaths(headLock).length === 0) return null;
  const turboConfig = parseJsonc(fileAt(root, head, "turbo.json") ?? "{}");
  const baseTurboConfig = parseJsonc(fileAt(root, base, "turbo.json") ?? "{}");
  const rootInputs = turboConfig.tasks?.mutate?.inputs;
  const packageTurbo = (ref, path) => parseJsonc(fileAt(root, ref, `${path}/turbo.json`) ?? "{}");
  const selections = reachedSelections({
    changedFiles,
    head: headLock,
    base: baseLockfileOf(fileAt(root, base, LOCKFILE)),
    globalDependencies: turboConfig.globalDependencies ?? [],
    mutateTaskChanged: mutateTaskOf(turboConfig) !== mutateTaskOf(baseTurboConfig),
    inputsOf: (path) => mutateInputs(packageTurbo(head, path).tasks?.mutate?.inputs, rootInputs),
    sandboxOf: (path) => {
      const config = `${path}/${STRYKER_CONFIG}`;
      const text = fileAt(root, head, config);
      if (text === null) return null;
      // The config decides the run whether or not its own patterns copy it,
      // and a deleted file is judged by the head's patterns: a change to the
      // config itself always measures the package. `inPlace` runs the tests
      // in the package directory, with no sandbox to stay out of.
      const settings = parseJsonc(text);
      const receives = sandboxReceives(
        settings?.inPlace === true ? null : settings?.ignorePatterns,
      );
      return (file) => file === config || receives(file);
    },
    ownMutateTaskChanged: (path) =>
      changedFiles.includes(`${path}/turbo.json`) &&
      mutateTaskOf(packageTurbo(head, path)) !== mutateTaskOf(packageTurbo(base, path)),
  });
  return [...selections]
    .map(([path, measured]) => ({
      name: JSON.parse(fileAt(root, head, `${path}/package.json`) ?? "{}").name,
      measured,
    }))
    .filter(({ name }) => typeof name === "string")
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * turbo's selection of a reached package: itself and every dependent, or —
 * when the change cannot move the package's own score — its dependents alone.
 */
export const turboFilters = (selections) =>
  selections.map(({ name, measured }) => `--filter=...${measured ? "" : "^"}${name}`);

const USAGE = "usage: node scripts/mutation-affected.mjs --base <ref> --head <ref> [--filters]\n";

function parseArgs(argv) {
  const options = { base: undefined, head: undefined, filters: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--base" && argv[i + 1]) options.base = argv[++i];
    else if (argv[i] === "--head" && argv[i + 1]) options.head = argv[++i];
    else if (argv[i] === "--filters") options.filters = true;
    else return null;
  }
  return options.base && options.head ? options : null;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options === null) {
    process.stderr.write(USAGE);
    return 2;
  }
  const root = process.env.MW_MUTATION_AFFECTED_ROOT ?? REPO_ROOT;
  const selections = reachedPackageSelections(root, options.base, options.head);
  if (selections === null) {
    process.stderr.write(
      `mutation-affected: ${LOCKFILE} at ${options.head} names no workspace importer — the package set is unknown, not empty\n`,
    );
    return 1;
  }
  process.stdout.write(
    options.filters
      ? `${turboFilters(selections).join(" ")}\n`
      : selections.map(({ name }) => `${name}\n`).join(""),
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
