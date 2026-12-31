// Which workspace packages does an installed `@matchwire/ee` need built? `node
// scripts/ee-peer-build-filters.mjs apps/web` (or `apps/backend`) reads the
// package the `ee-install` stage of that app's Dockerfile installed —
// `<app>/node_modules/@matchwire/ee/package.json` — and prints one line of
// turbo filters, `--filter=@matchwire/db... --filter=@matchwire/mcp... …`, one
// per `@matchwire/*` peer dependency that is a `packages/*` workspace package,
// in the manifest's order. The Dockerfile's `build` stage feeds the line to
// `pnpm exec turbo run build` (ADR-0249).
//
// Why the image derives the set instead of spelling it: the EE's `dist/index.js`
// is loaded at runtime through MW_EE_MODULE (ADR-0037) and imports the dists of
// its peers, which the app's own `...` filter knows nothing about — the web
// closure does not reach `@matchwire/mcp`, and an EE image built from the app
// filter alone dies on boot with ERR_MODULE_NOT_FOUND for it. The
// peers are the installed package's statement of what it imports; a
// Dockerfile that named them would have to follow every change to the private
// package's imports.
//
// A peer naming an `apps/*` package (`@matchwire/web`, `@matchwire/backend`)
// is skipped: the image builds its own app with its own line, and the other
// app is not in the image. A `@matchwire/*` peer that is neither an app nor a
// package is exit 1 naming it — an EE that needs a package the tree no longer
// has must fail the build, not the boot. A missing manifest is exit 1 too: the
// script runs only when MW_EE_VERSION is set, and then the `ee-install` stage
// has installed the package. Peers outside the `@matchwire/` scope are not the
// tree's to build and are ignored. The workspace names are read by walking
// `packages/*` and `apps/*` (`readdirSync`), never from a list.
// MW_EE_PEER_BUILD_ROOT is the fixture seam (the `MW_*_CHECK_ROOT` shape); the
// images never set it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT =
  process.env.MW_EE_PEER_BUILD_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/** The installed package whose peers are read. */
export const EE_PACKAGE = "@matchwire/ee";

/** The scope of the peers the tree builds; a peer outside it is not the tree's. */
export const SCOPE = "@matchwire/";

/** The two apps whose Dockerfiles install the EE, and nothing else is accepted. */
export const APPS = ["apps/web", "apps/backend"];

export const USAGE = `usage: node scripts/ee-peer-build-filters.mjs <${APPS.join("|")}>\n`;

/**
 * The `name` of every `package.json` directly under `<root>/<group>`
 * (`packages` or `apps`), sorted — the walk is the list.
 */
export function workspaceNames(group, root = REPO_ROOT) {
  const dir = join(root, group);
  if (!existsSync(dir)) return [];
  const names = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = join(dir, entry.name, "package.json");
    if (!existsSync(manifest)) continue;
    const { name } = JSON.parse(readFileSync(manifest, "utf8"));
    if (typeof name === "string") names.push(name);
  }
  return names.sort();
}

/**
 * The turbo filters for `app`'s installed EE: `{ filters }` on success, or
 * `{ error }` naming the missing manifest or the peers the tree has nowhere.
 */
export function peerBuildFilters(app, root = REPO_ROOT) {
  const manifest = join(root, app, "node_modules", ...EE_PACKAGE.split("/"), "package.json");
  if (!existsSync(manifest)) {
    return { error: `${EE_PACKAGE} is not installed in ${app}: no ${manifest}` };
  }
  const peers = Object.keys(JSON.parse(readFileSync(manifest, "utf8")).peerDependencies ?? {});
  const packages = new Set(workspaceNames("packages", root));
  const apps = new Set(workspaceNames("apps", root));
  const filters = [];
  const unknown = [];
  for (const peer of peers) {
    if (!peer.startsWith(SCOPE)) continue;
    if (packages.has(peer)) filters.push(`--filter=${peer}...`);
    else if (!apps.has(peer)) unknown.push(peer);
  }
  if (unknown.length > 0) {
    return {
      error: `${EE_PACKAGE} names a peer the tree has nowhere under packages/ or apps/: ${unknown.join(", ")}`,
    };
  }
  return { filters };
}

function main(argv) {
  const [app, ...rest] = argv;
  if (!APPS.includes(app) || rest.length > 0) {
    process.stderr.write(USAGE);
    return 2;
  }
  const result = peerBuildFilters(app);
  if (result.error) {
    process.stderr.write(`ee-peer-build-filters: ${result.error}\n`);
    return 1;
  }
  process.stdout.write(`${result.filters.join(" ")}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
