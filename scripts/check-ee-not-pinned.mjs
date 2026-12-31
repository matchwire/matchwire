// `@matchwire/ee` never reaches main as a dependency — lefthook's `ee-pin` runs
// this guard over the index before every commit, and its test runs it over the
// real tree in `pnpm test` and in CI.
//
// `just ee-dev` installs the private tree's packed EE into `apps/web` and
// `apps/backend` with a `file:` line in each manifest, and `pnpm install`
// writes the matching importer entries, a `packages` key and a `snapshots`
// key into the lockfile. That is a working state of one checkout: the tarball
// sits in the git-ignored `.ee-dev/`, so a committed line names a file no
// other checkout and no CI runner has, and the public tree would carry a
// commercial dependency. The guard reads only the tree's own text — no
// private checkout, no `.ee-dev/`, no network — so it answers the same on a
// community checkout, a `just ee-dev` checkout and CI.
//
// What is red: the name under any dependency section of a workspace manifest
// (`apps/*`, `packages/*`), the same sections of the lockfile's importers, a
// lockfile `packages`/`snapshots` key for the package, and the name inside the
// lockfile's or the workspace file's `catalog`/`catalogs`/`overrides` — by the
// KEY, and also by the VALUE, so an alias (`"ee": "file:…/.ee-dev/…"`) or a
// lockfile entry whose `name`/`resolution.tarball` is the EE's is red too.
// What is not: an importer whose PATH carries the name — the guard reads the
// dependency sections and the pin values, never the importers' path keys.
//
// `--staged <files…>` reads every file from the index (`git show :<path>`):
// the commit is what the hook judges, and during `just ee-dev` the working
// tree legitimately differs from it. MW_EE_PIN_CHECK_ROOT is the fixture seam
// (the `MW_*_CHECK_ROOT` shape); CI never sets it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT =
  process.env.MW_EE_PIN_CHECK_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/** The package no public manifest or lockfile may depend on. */
export const EE_PACKAGE = "@matchwire/ee";

/** The manifest and importer sections a dependency can hide in. */
export const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

/** Where `just ee-dev` keeps the tarball — the path every pinned line spells. */
export const EE_DEV_DIR = ".ee-dev";

const LOCKFILE = "pnpm-lock.yaml";
const WORKSPACE_FILE = "pnpm-workspace.yaml";

/** The `package.json` of every directory under `apps/` and `packages/`, repo-relative, sorted. */
export function workspaceManifests(root) {
  const found = [];
  for (const group of ["apps", "packages"]) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = `${group}/${entry.name}/package.json`;
      if (existsSync(join(root, manifest))) found.push(manifest);
    }
  }
  return found.sort();
}

/** A reader over the working tree. */
export function workingTreeReader(root) {
  return (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
}

/** A reader over the index: `git show :<path>`, `null` for a path not staged or tracked. */
export function indexReader(root) {
  return (path) => {
    const shown = spawnSync("git", ["show", `:${path}`], { cwd: root, encoding: "utf8" });
    return shown.status === 0 ? shown.stdout : null;
  };
}

function namesEe(key) {
  return key === EE_PACKAGE || key.startsWith(`${EE_PACKAGE}@`) || key.includes(`>${EE_PACKAGE}`);
}

/**
 * What a VALUE that reaches the EE contains, under any alias: the tarball's
 * directory (`file:../../.ee-dev/…`), the private repository's or package's
 * name in a path (`link:../matchwire-ee/packages/ee`, `file:…/matchwire-ee/…`,
 * `matchwire-ee-1.0.0.tgz`), or the package name itself (`npm:@matchwire/ee@…`).
 */
const VALUE_MARKS = [`${EE_DEV_DIR}/`, "matchwire-ee", EE_PACKAGE];

/**
 * A value that reaches the EE without naming it as the key: an alias in a
 * manifest, a lockfile entry whose `specifier`/`version` carries one of the
 * marks, or a `packages` entry whose `name` or `resolution.tarball` is the EE's.
 */
function valueNamesEe(value) {
  if (typeof value === "string") return VALUE_MARKS.some((mark) => value.includes(mark));
  if (value === null || typeof value !== "object") return false;
  if (value.name === EE_PACKAGE) return true;
  return (
    ["specifier", "version"].some((field) => valueNamesEe(value[field])) ||
    valueNamesEe(value.resolution?.tarball)
  );
}

function sectionFindings(file, where, section) {
  if (section === null || typeof section !== "object") return [];
  return Object.entries(section)
    .filter(([key, value]) => namesEe(key) || valueNamesEe(value))
    .map(([key]) => ({ file, where, key }));
}

function manifestFindings(file, text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return [{ file, where: "json", key: `unreadable: ${error.message}` }];
  }
  return DEPENDENCY_SECTIONS.flatMap((name) => sectionFindings(file, name, manifest[name]));
}

function lockfileFindings(file, text) {
  const lock = parseYaml(text) ?? {};
  const findings = [];
  for (const [importer, body] of Object.entries(lock.importers ?? {})) {
    for (const name of DEPENDENCY_SECTIONS) {
      findings.push(...sectionFindings(file, `importers.${importer}.${name}`, body?.[name]));
    }
  }
  for (const section of ["packages", "snapshots", "overrides", "catalog"]) {
    findings.push(...sectionFindings(file, section, lock[section]));
  }
  for (const [catalog, body] of Object.entries(lock.catalogs ?? {})) {
    findings.push(...sectionFindings(file, `catalogs.${catalog}`, body));
  }
  return findings;
}

function workspaceFileFindings(file, text) {
  const workspace = parseYaml(text) ?? {};
  const findings = [];
  for (const section of ["catalog", "overrides"]) {
    findings.push(...sectionFindings(file, section, workspace[section]));
  }
  for (const [catalog, body] of Object.entries(workspace.catalogs ?? {})) {
    findings.push(...sectionFindings(file, `catalogs.${catalog}`, body));
  }
  return findings;
}

/**
 * Every place the tree names `@matchwire/ee` as a dependency, read through
 * `read(path)` (`null` = the file is absent, which is clean). `extraManifests`
 * joins paths the walk cannot see — in `--staged` mode, a manifest staged for
 * a directory that does not exist in the working tree yet.
 */
export function checkEeNotPinned(root, read, extraManifests = []) {
  const manifests = [...new Set([...workspaceManifests(root), ...extraManifests])].sort();
  const findings = [];
  for (const manifest of manifests) {
    const text = read(manifest);
    if (text !== null) findings.push(...manifestFindings(manifest, text));
  }
  const lock = read(LOCKFILE);
  if (lock !== null) findings.push(...lockfileFindings(LOCKFILE, lock));
  const workspace = read(WORKSPACE_FILE);
  if (workspace !== null) findings.push(...workspaceFileFindings(WORKSPACE_FILE, workspace));
  return findings;
}

function main(argv) {
  const staged = argv[0] === "--staged";
  if (!staged && argv.length > 0) {
    process.stderr.write("usage: node scripts/check-ee-not-pinned.mjs [--staged <files…>]\n");
    return 2;
  }
  const read = staged ? indexReader(REPO_ROOT) : workingTreeReader(REPO_ROOT);
  const extra = staged
    ? argv.slice(1).filter((path) => /^(apps|packages)\/[^/]+\/package\.json$/.test(path))
    : [];
  const findings = checkEeNotPinned(REPO_ROOT, read, extra);
  if (findings.length === 0) {
    console.log(
      `ee-pin:check ok — ${EE_PACKAGE} is pinned nowhere in the ${staged ? "index" : "tree"}`,
    );
    return 0;
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const finding of findings) {
    console.error(`${prefix}${finding.file}: ${finding.where} names ${finding.key}`);
  }
  console.error(
    `ee-pin:check — ${findings.length} place(s) pin ${EE_PACKAGE}. A \`just ee-dev\` checkout keeps those lines out of every commit: run \`just ee-off\` before committing, or stage the files without them.`,
  );
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
