// A connected EE that no longer matches what was packed stops `just dev` — the
// freshness check `just dev` runs first and `just ee-dev` runs last.
//
// `just ee-dev` records, in `.ee-dev/state.json`, the private checkout it
// read, its HEAD, the core version it was built against, a hash over the EE's
// dist and web bundle, and the tarball's hash. From then on the app runs a
// COPY: edits to the private tree, a new commit there, a core version moved by
// a `pnpm install` there, a rebuilt dist, a `pnpm install` here that pruned the
// installed copies or a manifest line that went missing all leave the running
// app on a stale EE with nothing saying so. A marker without a core version
// was written by an older `just ee-dev` and is a drift too, never silently
// fresh. This check reads every one of those and names each drift at once, then
// says to run `just ee-dev <path>` again (or `just ee-off`).
//
// Without a marker the checkout is community, and the one thing to confirm is
// that `.env` carries no ee-dev block: a block without a marker is the shape
// an agent app's `.worktreeinclude` copy carries (`just worktree`'s copy drops
// it) or an `off` that died halfway, and the app would boot against copies
// that are not there.
//
// This check never runs inside `pnpm check`: it reads the private checkout,
// and the public gate must answer the same on every machine (ADR-0248).
// MW_EE_DEV_FRESH_ROOT is the fixture seam.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  APP_MANIFESTS,
  CORE_VERSION_READER,
  EE_DEV_DIR,
  EE_PACKAGE,
  eeDirs,
  gitHead,
  hasEnvBlock,
  hashFile,
  hashTree,
  installedModulePaths,
  newestMtime,
  readCoreVersion,
  STATE_NAME,
  TARBALL_NAME,
} from "./ee-dev.mjs";

const REPO_ROOT =
  process.env.MW_EE_DEV_FRESH_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : String(sha));

/**
 * Every way the connection in `root` has drifted from its marker, one line
 * each. `[]` is fresh. `null` is the community checkout (no marker, no block).
 */
export function drifts(root) {
  const envPath = join(root, ".env");
  const blockPresent = existsSync(envPath) && hasEnvBlock(readFileSync(envPath, "utf8"));
  const statePath = join(root, EE_DEV_DIR, STATE_NAME);
  if (!existsSync(statePath)) {
    if (!blockPresent) return null;
    return [
      `.env carries the ee-dev block but ${EE_DEV_DIR}/${STATE_NAME} is missing — this is a copied .env or an interrupted disconnect; run \`just ee-off\` for community or \`just ee-dev <private checkout>\` for EE`,
    ];
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const found = [];
  if (!existsSync(state.path)) {
    found.push(`the private checkout ${state.path} is gone`);
  } else {
    const head = gitHead(state.path);
    if (head !== state.head) {
      found.push(`${state.path} moved from ${short(state.head)} (packed) to ${short(head)} (now)`);
    }
    if ("coreVersion" in state) {
      const core = readCoreVersion(state.path);
      if (core.error) {
        found.push(
          `${state.path}/${CORE_VERSION_READER} cannot read the core version now — ${core.error}`,
        );
      } else if (core.version !== state.coreVersion) {
        found.push(
          `${state.path} built the EE against core ${state.coreVersion} and reads core ${core.version} — the installed EE was packed against another core`,
        );
      }
    }
    const { src, dist, hashed } = eeDirs(state.path);
    if (newestMtime(src) > newestMtime(dist)) {
      found.push(`${state.path}/packages/ee: a source file is newer than the dist that was packed`);
    }
    if (hashTree(hashed) !== state.distHash) {
      found.push(`${state.path}/packages/ee: dist or web differs from what was packed`);
    }
  }
  if (!("coreVersion" in state)) {
    found.push(
      `${EE_DEV_DIR}/${STATE_NAME} records no core version — this connection was made by an older \`just ee-dev\`; run \`just ee-dev ${state.path}\` again`,
    );
  }
  const tarball = join(root, EE_DEV_DIR, TARBALL_NAME);
  if (!existsSync(tarball) || hashFile(tarball) !== state.tarballHash) {
    found.push(`${EE_DEV_DIR}/${TARBALL_NAME} is missing or differs from what was installed`);
  }
  for (const [name, path] of Object.entries(installedModulePaths(root))) {
    if (!existsSync(path)) {
      found.push(
        `${name} points at ${path}, which is missing — a \`pnpm install\` pruned the installed copy, or the manifest line is gone`,
      );
    }
  }
  for (const manifestPath of APP_MANIFESTS) {
    const file = join(root, manifestPath);
    const manifest = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (!manifest.dependencies?.[EE_PACKAGE]) {
      found.push(`${manifestPath} has no ${EE_PACKAGE} line`);
    }
  }
  if (!blockPresent) found.push(".env has no ee-dev block, so the app would boot community");
  return found;
}

function main() {
  const found = drifts(REPO_ROOT);
  if (found === null) {
    console.log("ee-dev-fresh: community checkout (no EE connected)");
    return 0;
  }
  if (found.length === 0) {
    const state = JSON.parse(readFileSync(join(REPO_ROOT, EE_DEV_DIR, STATE_NAME), "utf8"));
    console.log(
      `ee-dev-fresh: ok — EE from ${state.path} (${short(state.head)}, core ${state.coreVersion})`,
    );
    return 0;
  }
  for (const line of found) console.error(`ee-dev-fresh: ${line}`);
  const marker = join(REPO_ROOT, EE_DEV_DIR, STATE_NAME);
  if (existsSync(marker)) {
    const state = JSON.parse(readFileSync(marker, "utf8"));
    console.error(
      `ee-dev-fresh: the connected EE is stale — run \`just ee-dev ${state.path}\` again (or \`just ee-off\`)`,
    );
  }
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main());
}
