// The version stamp the publish workflow runs before `pnpm -r publish`
// (ADR-0041): the seventeen published workspace packages carry `0.0.0` in git,
// and the ONE version they publish at is release-please's — the `v<semver>`
// tag the release PR's merge created, which must equal the root entry of
// `.release-please-manifest.json` on the tagged commit. A tag that does not
// equal the manifest is not a release-please tag and nothing is written.
//
// The published set is pinned by IDENTITY rather than read off `private`:
// `PUBLISHED_PACKAGES` below has to equal the set of workspace manifests that
// are not `private: true`, walked with `readdirSync`. A new package goes red on
// its first PR until its author decides — `"private": true`, or a line here —
// instead of reaching the registry on the next tag because a field was
// forgotten. The test beside this file holds the list to the walk and plants
// every exit.
//
//   node scripts/release-publish-version.mjs <tag>          stamp the version
//   node scripts/release-publish-version.mjs --check <tag>  judge only, write nothing
//
// `MW_RELEASE_PUBLISH_ROOT` is the test-only injection seam (the
// `MW_*_CHECK_ROOT` shape of the check-* guards); the default is this
// repository's root.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** release-please's manifest: `{ ".": "<semver>" }` for the single root release. */
export const MANIFEST_FILE = ".release-please-manifest.json";

/** The directories `pnpm-workspace.yaml` globs one level under (`packages/*`, `apps/*`). */
export const WORKSPACE_DIRS = ["packages", "apps"];

/**
 * The seventeen packages every `v*` tag publishes, sorted: the fifteen libraries
 * the private EE module's imports close over, the web app whose
 * `package.json#exports` are the EE web module's entrances, and the
 * harness package carrying the shared scripts closure.
 * `@matchwire/evals` and the other apps stay `private: true`.
 */
export const PUBLISHED_PACKAGES = [
  "@matchwire/agent",
  "@matchwire/cache",
  "@matchwire/connectors",
  "@matchwire/db",
  "@matchwire/edition",
  "@matchwire/harness",
  "@matchwire/jobs",
  "@matchwire/mail",
  "@matchwire/mcp",
  "@matchwire/observability",
  "@matchwire/prompts",
  "@matchwire/rag",
  "@matchwire/schema",
  "@matchwire/sms",
  "@matchwire/storage",
  "@matchwire/vc",
  "@matchwire/web",
];

/** `v` + a semver release version (release-please emits no build metadata). */
const TAG = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/;

/** The semver a `v*` tag names, or `null` when the tag is not that shape. */
export function versionOfTag(tag) {
  const match = TAG.exec(tag ?? "");
  return match ? match[1] : null;
}

/** The root version release-please's manifest holds at `root`. */
export function manifestVersion(root) {
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST_FILE), "utf8"));
  return manifest["."];
}

/**
 * Every `<dir>/<pkg>/package.json` under the workspace directories, sorted by
 * package name — a walk, never a grep, so a manifest is counted by existing.
 */
export function workspaceManifests(root) {
  const out = [];
  for (const parent of WORKSPACE_DIRS) {
    const dir = join(root, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name, "package.json");
      if (!existsSync(path)) continue;
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      if (typeof manifest.name !== "string") continue;
      out.push({ name: manifest.name, path, manifest });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The judgement the stamp is gated on: the tag's shape, its equality with the
 * manifest, and the identity of the published list with the walked non-private
 * set. `targets` is the manifests the stamp would write, in name order.
 */
export function judge(root, tag, { published = PUBLISHED_PACKAGES } = {}) {
  const violations = [];
  const version = versionOfTag(tag);
  if (version === null) {
    violations.push({
      rule: "tag-shape",
      detail: `${JSON.stringify(tag)} is not a v<semver> tag`,
    });
  } else {
    const expected = manifestVersion(root);
    if (version !== expected) {
      violations.push({
        rule: "tag-mismatch",
        detail: `tag ${tag} names ${version} but ${MANIFEST_FILE} holds ${expected} — not a release-please tag of this commit`,
      });
    }
  }
  const listed = new Set(published);
  const manifests = workspaceManifests(root);
  const targets = [];
  for (const entry of manifests) {
    const isPrivate = entry.manifest.private === true;
    if (listed.has(entry.name) && isPrivate) {
      violations.push({
        rule: "listed-private",
        detail: `${entry.name} is in PUBLISHED_PACKAGES but ${entry.path} is private: true`,
      });
    } else if (!listed.has(entry.name) && !isPrivate) {
      violations.push({
        rule: "unlisted-public",
        detail: `${entry.name} (${entry.path}) is not private: true and not in PUBLISHED_PACKAGES — add "private": true or list it`,
      });
    } else if (listed.has(entry.name)) {
      targets.push(entry);
    }
  }
  const present = new Set(manifests.map((entry) => entry.name));
  for (const name of published) {
    if (!present.has(name)) {
      violations.push({
        rule: "listed-missing",
        detail: `${name} is in PUBLISHED_PACKAGES but no workspace manifest carries that name`,
      });
    }
  }
  return { version, targets, violations };
}

/**
 * Stamp `version` into every published manifest when the judgement is clean;
 * with `write: false` (the CLI's `--check`) judge only. Returns the names
 * written (empty on any violation, and under `--check`).
 */
export function stampVersion(root, tag, { published = PUBLISHED_PACKAGES, write = true } = {}) {
  const { version, targets, violations } = judge(root, tag, { published });
  if (violations.length > 0 || !write) return { version, written: [], violations };
  const written = [];
  for (const { name, path, manifest } of targets) {
    writeFileSync(path, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
    written.push(name);
  }
  return { version, written, violations };
}

function usage() {
  process.stderr.write(
    "usage: node scripts/release-publish-version.mjs [--check] <v-tag>\n  stamps the tag's version into the published workspace manifests once it equals .release-please-manifest.json; --check judges without writing\n",
  );
  return 2;
}

function main(argv) {
  const flags = argv.filter((arg) => arg.startsWith("--"));
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  const unknown = flags.filter((flag) => flag !== "--check");
  if (unknown.length > 0 || positional.length !== 1) return usage();
  const [tag] = positional;
  const root =
    process.env.MW_RELEASE_PUBLISH_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  const write = !flags.includes("--check");
  const { version, written, violations } = stampVersion(root, tag, { write });
  if (violations.length > 0) {
    for (const { rule, detail } of violations)
      process.stderr.write(`release-publish-version [${rule}]: ${detail}\n`);
    return 1;
  }
  if (write) {
    process.stdout.write(
      `release-publish-version: ${version} stamped into ${written.length} manifests\n`,
    );
    for (const name of written) process.stdout.write(`${name}\n`);
  } else {
    process.stdout.write(
      `release-publish-version: ${tag} equals ${MANIFEST_FILE} and PUBLISHED_PACKAGES equals the walked non-private set (${PUBLISHED_PACKAGES.length})\n`,
    );
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
