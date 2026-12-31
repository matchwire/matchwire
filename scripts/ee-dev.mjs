// `just ee-dev <private checkout>` / `just ee-off` — connect the private
// tree's Enterprise Edition to THIS checkout, and disconnect it (ADR-0248).
//
// `on <path>` takes the private checkout: it builds and packs
// `@matchwire/ee` there, installs the tarball into `apps/web` and
// `apps/backend` with a `file:` line each, builds the core dists the EE's dist
// imports, appends a marked block with the two `MW_EE_*` lines to the EXISTING
// `.env` (ADR-0125: automation never creates that file), and records what it
// connected in `.ee-dev/state.json` so `just dev` can refuse a stale
// connection. Every precondition is checked before the first write, so a
// refusal leaves the checkout exactly as it was.
//
// `off` takes the lines, the block and `.ee-dev/` away, reinstalls, and then
// reads `git status` over the four files the connection touches: a residue it
// did not make is named, never reverted — a maintainer's own edit to a
// manifest must survive. It runs without the marker too, so an `on` that died
// halfway can be cleaned up.
//
// MW_EE_DEV_ROOT points at a fixture checkout; MW_EE_DEV_RUN hands every
// external command to a recording script instead of executing it (the
// `MW_*_CHECK_ROOT` shape). `git rev-parse`, `git status` and the private tree's
// own `scripts/core-version.mjs` are reads and stay real.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { DEPENDENCY_SECTIONS } from "./check-ee-not-pinned.mjs";
import {
  ENV_BLOCK_END,
  ENV_BLOCK_START,
  ENV_VARIABLES,
  handWrittenEnvLines,
  stripEnvBlock,
} from "../packages/harness/src/env-block.mjs";

const REPO_ROOT = process.env.MW_EE_DEV_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/** The package the private tree ships. */
export const EE_PACKAGE = "@matchwire/ee";

/** Where the tarball and the marker live, git-ignored, relative to the checkout. */
export const EE_DEV_DIR = ".ee-dev";
export const TARBALL_NAME = "matchwire-ee.tgz";
export const STATE_NAME = "state.json";

/** The `file:` line both app manifests carry while connected (relative to `apps/<app>`). */
export const EE_FILE_SPECIFIER = `file:../../${EE_DEV_DIR}/${TARBALL_NAME}`;

/** The two app manifests the connection is written into, checkout-relative. */
export const APP_MANIFESTS = ["apps/web/package.json", "apps/backend/package.json"];

/**
 * The `.env` block's markers, variables and readers live in
 * `@matchwire/harness`'s `env-block.mjs` (pure, `node:`-free) so
 * `worktree-create.mjs` can strip the block without importing this file's EE
 * seam; re-exported here so this module's callers keep one
 * import line. By relative source path: the root manifest declares no
 * workspace dependency on the package (ADR-0062), so there is no
 * `node_modules/@matchwire/harness` at the root to resolve a bare specifier.
 */
export {
  ENV_BLOCK_END,
  ENV_BLOCK_START,
  ENV_VARIABLES,
  handWrittenEnvLines,
  hasEnvBlock,
  stripEnvBlock,
} from "../packages/harness/src/env-block.mjs";

/** The files `off` reads `git status` over afterwards. */
export const CONNECTION_FILES = [...APP_MANIFESTS, "pnpm-lock.yaml", "pnpm-workspace.yaml"];

/** Where the installed copies land — the paths the two `.env` lines point at. */
export function installedModulePaths(root) {
  return {
    MW_EE_MODULE: join(root, "apps/backend/node_modules/@matchwire/ee/dist/index.js"),
    MW_EE_WEB_MODULE: join(root, "apps/web/node_modules/@matchwire/ee/web/index.mjs"),
  };
}

// --- .env block ------------------------------------------------------------

/** The block's lines for `root`, start and end markers included. */
export function envBlock(root) {
  const paths = installedModulePaths(root);
  return [
    ENV_BLOCK_START,
    ...ENV_VARIABLES.map((name) => `${name}=${paths[name]}`),
    ENV_BLOCK_END,
  ].join("\n");
}

/** `text` with the block replaced, or appended at the end on its own line. */
export function withEnvBlock(text, root) {
  const { text: outside } = stripEnvBlock(text);
  const base = outside.length === 0 || outside.endsWith("\n") ? outside : `${outside}\n`;
  return `${base}${envBlock(root)}\n`;
}

// --- hashing ---------------------------------------------------------------

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** sha256 over the sorted (relative path, sha256 of content) list of every file under `dirs`. */
export function hashTree(dirs) {
  const hash = createHash("sha256");
  for (const dir of dirs) {
    for (const file of filesUnder(dir).sort()) {
      hash.update(`${relative(dir, file)}\n`);
      hash.update(createHash("sha256").update(readFileSync(file)).digest("hex"));
      hash.update("\n");
    }
  }
  return hash.digest("hex");
}

export const hashFile = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Newest mtime of any file under `dirs`, 0 when there is none. */
export function newestMtime(dirs) {
  let newest = 0;
  for (const dir of dirs) {
    for (const file of filesUnder(dir)) newest = Math.max(newest, statSync(file).mtimeMs);
  }
  return newest;
}

/**
 * The private checkout's EE directories: `src` is what a person edits (the
 * module's source and the web bundle, which ships as source), `dist` is what
 * the build writes, `hashed` is everything the tarball carries that can
 * change — what `distHash` covers. The freshness check compares the newest
 * `src` mtime against the newest `dist` mtime, so `web` sits on the source
 * side only: counted on both it would mask an edit under `src`.
 */
export function eeDirs(privatePath) {
  const pkg = join(privatePath, "packages", "ee");
  const [src, web, dist] = ["src", "web", "dist"].map((name) => join(pkg, name));
  return { pkg, src: [src, web], dist: [dist], hashed: [dist, web] };
}

// --- manifests -------------------------------------------------------------

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Add the `file:` line to `manifest.dependencies` (sorted in), unless it is already there. */
export function withEeDependency(manifest) {
  const dependencies = { ...(manifest.dependencies ?? {}), [EE_PACKAGE]: EE_FILE_SPECIFIER };
  const sorted = Object.fromEntries(
    Object.keys(dependencies)
      .sort()
      .map((key) => [key, dependencies[key]]),
  );
  return { ...manifest, dependencies: sorted };
}

/** Every dependency section without `@matchwire/ee`. */
export function withoutEeDependency(manifest) {
  const out = { ...manifest };
  for (const section of DEPENDENCY_SECTIONS) {
    if (out[section] && EE_PACKAGE in out[section]) {
      const { [EE_PACKAGE]: _dropped, ...rest } = out[section];
      out[section] = rest;
    }
  }
  return out;
}

// --- running ---------------------------------------------------------------

function run(label, cwd, command) {
  const seam = process.env.MW_EE_DEV_RUN;
  const [file, ...args] = seam ? [process.execPath, seam, label, cwd, ...command] : command;
  console.log(`ee-dev: ${label} — ${command.join(" ")}`);
  const child = spawnSync(file, args, { cwd, stdio: "inherit" });
  if (child.error) throw new Error(`ee-dev: ${label} could not start — ${child.error.message}`);
  if (child.status !== 0) throw new Error(`ee-dev: ${label} exited ${child.status}`);
}

export function gitHead(privatePath) {
  const head = spawnSync("git", ["-C", privatePath, "rev-parse", "HEAD"], { encoding: "utf8" });
  return head.status === 0 ? head.stdout.trim() : null;
}

/** The private tree's one reader of the core version it is built against (registry shape). */
export const CORE_VERSION_READER = "scripts/core-version.mjs";

/** A release version, the only shape the reader prints. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * The core version the private checkout is built against, read by running its
 * own `scripts/core-version.mjs` there — the lockfile's reading has one home,
 * in the private tree, and this side only asks. `{ version }` on success,
 * `{ error }` naming the reader's own first stderr line (or the unexpected
 * output) otherwise. A read, like `git rev-parse`: never handed to the seam.
 */
export function readCoreVersion(privatePath) {
  const reader = join(privatePath, CORE_VERSION_READER);
  if (!existsSync(reader)) return { error: `${reader} is missing` };
  const read = spawnSync(process.execPath, [reader], { cwd: privatePath, encoding: "utf8" });
  if (read.error) return { error: read.error.message };
  const stderr = (read.stderr ?? "").split("\n").find((line) => line.trim() !== "") ?? "";
  if (read.status !== 0) return { error: stderr || `exited ${read.status}` };
  const version = (read.stdout ?? "").trim();
  if (!RELEASE_VERSION.test(version)) {
    return { error: `printed ${JSON.stringify(version)}, not a MAJOR.MINOR.PATCH version` };
  }
  return { version };
}

// --- on --------------------------------------------------------------------

/**
 * Everything `on` needs, checked before any write. Each missing item is one
 * line naming the fix; the list is the refusal.
 */
export function preconditions(root, privatePath) {
  const missing = [];
  const manifestPath = join(privatePath, "packages", "ee", "package.json");
  let manifest = null;
  if (!existsSync(manifestPath)) {
    missing.push(`${manifestPath} is missing — pass the private matchwire-ee checkout`);
  } else {
    manifest = readJson(manifestPath);
    const exportsOf = manifest.exports ?? {};
    if (manifest.name !== EE_PACKAGE || !("./migrate" in exportsOf) || !("./web" in exportsOf)) {
      missing.push(
        `${manifestPath} is not ${EE_PACKAGE} with ./migrate and ./web entrances — update the private checkout`,
      );
    }
  }
  if (!existsSync(join(privatePath, "node_modules", ".bin", "turbo"))) {
    missing.push(
      `${privatePath} has no node_modules/.bin/turbo — run \`pnpm install\` in ${privatePath}`,
    );
  }
  // The old private shape carried the public tree as a `core/` submodule; the
  // registry shape reads it as `@matchwire/*` and has no `core/`. Only a tracked
  // `.gitmodules` names the old shape: an initialised `core/` survives the
  // pull that removed it, so its presence proves nothing.
  if (existsSync(join(privatePath, ".gitmodules"))) {
    missing.push(
      `${privatePath} is the submodule-shaped matchwire-ee (it has a .gitmodules); the registry shape reads the core as @matchwire/* and has no core/ — move the checkout to a main after the registry shape (\`git -C ${privatePath} pull\`), run \`pnpm install\` there, and run \`just ee-dev\` again`,
    );
  }
  if (!existsSync(join(privatePath, CORE_VERSION_READER))) {
    missing.push(
      `${privatePath}/${CORE_VERSION_READER} is missing — pass a matchwire-ee checkout at the registry shape`,
    );
  } else {
    const core = readCoreVersion(privatePath);
    if (core.error) {
      missing.push(
        `${privatePath}: core-version.mjs could not read the core version — ${core.error}`,
      );
    }
  }
  if (gitHead(privatePath) === null) {
    missing.push(
      `git -C ${privatePath} rev-parse HEAD fails — pass a git checkout of matchwire-ee`,
    );
  }
  for (const manifestPath of APP_MANIFESTS) {
    const file = join(root, manifestPath);
    const manifest = existsSync(file) ? readJson(file) : {};
    for (const section of DEPENDENCY_SECTIONS) {
      const pinned = manifest[section]?.[EE_PACKAGE];
      if (pinned === undefined || (section === "dependencies" && pinned === EE_FILE_SPECIFIER))
        continue;
      missing.push(
        `${manifestPath} already names ${EE_PACKAGE} in ${section} as ${JSON.stringify(pinned)} — a line just ee-dev did not write; remove it or keep running that EE by hand`,
      );
    }
  }
  const envPath = join(root, ".env");
  if (!existsSync(envPath)) {
    missing.push(
      `${envPath} is missing — run \`just install\` first; automation never creates .env (docs/decisions/0125)`,
    );
  } else {
    for (const { line, number } of handWrittenEnvLines(readFileSync(envPath, "utf8"))) {
      missing.push(
        `${envPath}:${number} sets ${line.split("=")[0]} by hand — remove that line or keep running EE by hand; just ee-dev never overwrites a maintainer's line (docs/decisions/0125)`,
      );
    }
  }
  return missing;
}

export function on(root, privatePath) {
  const missing = preconditions(root, privatePath);
  if (missing.length > 0) {
    for (const line of missing) console.error(`ee-dev: ${line}`);
    return 1;
  }
  // Read once more, before the first write: preconditions() already passed it,
  // and a reader that fails between the two reads must stop here rather than
  // leave a marker without a version (which `just dev` would blame on an older
  // `just ee-dev`).
  const core = readCoreVersion(privatePath);
  if (core.error) {
    console.error(
      `ee-dev: ${privatePath}: core-version.mjs could not read the core version — ${core.error}`,
    );
    return 1;
  }
  const { pkg, hashed } = eeDirs(privatePath);
  const eeDevDir = join(root, EE_DEV_DIR);
  const tarball = join(eeDevDir, TARBALL_NAME);

  run("build", privatePath, [
    join(privatePath, "node_modules", ".bin", "turbo"),
    "run",
    "build",
    `--filter=${EE_PACKAGE}`,
  ]);

  mkdirSync(eeDevDir, { recursive: true });
  for (const stale of readdirSync(eeDevDir).filter((name) => name.endsWith(".tgz"))) {
    rmSync(join(eeDevDir, stale));
  }
  run("pack", privatePath, [
    "pnpm",
    "--filter",
    EE_PACKAGE,
    "pack",
    "--pack-destination",
    eeDevDir,
  ]);
  const packed = readdirSync(eeDevDir).filter((name) => name.endsWith(".tgz"));
  if (packed.length !== 1) {
    console.error(`ee-dev: pack left ${packed.length} tarballs in ${eeDevDir}; expected one`);
    return 1;
  }
  if (packed[0] !== TARBALL_NAME) {
    writeFileSync(tarball, readFileSync(join(eeDevDir, packed[0])));
    rmSync(join(eeDevDir, packed[0]));
  }

  const changed = [];
  for (const manifestPath of APP_MANIFESTS) {
    const file = join(root, manifestPath);
    const manifest = readJson(file);
    if (manifest.dependencies?.[EE_PACKAGE] === EE_FILE_SPECIFIER) continue;
    writeJson(file, withEeDependency(manifest));
    changed.push(manifestPath);
  }
  if (changed.length > 0)
    run("format", root, ["pnpm", "exec", "biome", "format", "--write", ...changed]);

  run("install", root, ["pnpm", "install"]);
  run("build-core", root, [
    "pnpm",
    "exec",
    "turbo",
    "run",
    "build",
    "--filter=@matchwire/web^...",
    "--filter=@matchwire/mcp",
  ]);

  const envPath = join(root, ".env");
  writeFileSync(envPath, withEnvBlock(readFileSync(envPath, "utf8"), root));

  const state = {
    path: privatePath,
    head: gitHead(privatePath),
    coreVersion: core.version,
    distHash: hashTree(hashed),
    tarballHash: hashFile(tarball),
    installedAt: new Date().toISOString(),
  };
  writeJson(join(eeDevDir, STATE_NAME), state);
  // The same check `just dev` runs first: a connection that is stale the
  // moment it was made (a dist older than its source) is refused here.
  run("fresh", root, [
    process.execPath,
    join(dirname(fileURLToPath(import.meta.url)), "check-ee-dev-fresh.mjs"),
  ]);
  console.log(
    `ee-dev: connected ${EE_PACKAGE} from ${pkg} (${state.head.slice(0, 7)}, core ${state.coreVersion}) — \`just dev\` now boots EE; /api/health answers edition: "ee"`,
  );
  return 0;
}

// --- off -------------------------------------------------------------------

export function off(root) {
  const changed = [];
  for (const manifestPath of APP_MANIFESTS) {
    const file = join(root, manifestPath);
    if (!existsSync(file)) continue;
    const manifest = readJson(file);
    const cleaned = withoutEeDependency(manifest);
    if (JSON.stringify(cleaned) === JSON.stringify(manifest)) continue;
    writeJson(file, cleaned);
    changed.push(manifestPath);
  }
  if (changed.length > 0)
    run("format", root, ["pnpm", "exec", "biome", "format", "--write", ...changed]);
  run("install", root, ["pnpm", "install"]);

  const envPath = join(root, ".env");
  if (existsSync(envPath)) {
    const { text, hadBlock } = stripEnvBlock(readFileSync(envPath, "utf8"));
    if (hadBlock) writeFileSync(envPath, text);
  }
  rmSync(join(root, EE_DEV_DIR), { recursive: true, force: true });

  const status = spawnSync("git", ["status", "--porcelain", "--", ...CONNECTION_FILES], {
    cwd: root,
    encoding: "utf8",
  });
  const residue = (status.stdout ?? "").split("\n").filter((line) => line.trim() !== "");
  if (status.status !== 0) {
    console.error(`ee-dev: git status failed in ${root} — ${status.stderr}`);
    return 1;
  }
  if (residue.length > 0) {
    console.error(
      `ee-dev: disconnected, but these files still differ from HEAD — not reverted, they are not ee-dev's to touch:\n${residue.map((line) => `  ${line}`).join("\n")}`,
    );
    return 1;
  }
  console.log("ee-dev: disconnected — the checkout boots community again");
  return 0;
}

function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === "on" && rest.length === 1) return on(REPO_ROOT, resolve(rest[0]));
  if (mode === "off" && rest.length === 0) return off(REPO_ROOT);
  console.error("usage: node scripts/ee-dev.mjs on <private matchwire-ee checkout> | off");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let status;
  try {
    status = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    status = 1;
  }
  process.exit(status);
}
