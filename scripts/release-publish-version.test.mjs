import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import {
  judge,
  MANIFEST_FILE,
  manifestVersion,
  PUBLISHED_PACKAGES,
  stampVersion,
  versionOfTag,
  workspaceManifests,
} from "./release-publish-version.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "release-publish-version.mjs");

const rules = (violations) => violations.map((v) => v.rule).sort();

/** A fixture tree this test owns, removed after the test. */
function makeRoot(t) {
  const parent = mkdtempSync(join(tmpdir(), "release-publish-version-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "tree");
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  return { root, write };
}

const FIXTURE_PUBLISHED = ["@fixture/a", "@fixture/b", "@fixture/web"];

/**
 * Two published libraries, one published app, one private library and one
 * private app, every version `0.0.0`, the manifest at `version`.
 */
function makeTree(t, { version = "1.2.3", manifests = {} } = {}) {
  const { root, write } = makeRoot(t);
  const defaults = {
    "packages/a": { name: "@fixture/a", version: "0.0.0", files: ["dist"] },
    "packages/b": {
      name: "@fixture/b",
      version: "0.0.0",
      dependencies: { "@fixture/a": "workspace:*" },
    },
    "packages/secret": { name: "@fixture/secret", version: "0.0.0", private: true },
    "apps/web": { name: "@fixture/web", version: "0.0.0" },
    "apps/backend": { name: "@fixture/backend", version: "0.0.0", private: true },
  };
  for (const [dir, manifest] of Object.entries({ ...defaults, ...manifests })) {
    if (manifest === null) continue;
    write(`${dir}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  write(MANIFEST_FILE, `${JSON.stringify({ ".": version }, null, 2)}\n`);
  return root;
}

const readManifest = (root, dir) =>
  JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));

const versionsIn = (root) =>
  Object.fromEntries(
    ["packages/a", "packages/b", "packages/secret", "apps/web", "apps/backend"].map((dir) => [
      dir,
      readManifest(root, dir).version,
    ]),
  );

const UNTOUCHED = {
  "packages/a": "0.0.0",
  "packages/b": "0.0.0",
  "packages/secret": "0.0.0",
  "apps/web": "0.0.0",
  "apps/backend": "0.0.0",
};

function runCli(root, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, MW_RELEASE_PUBLISH_ROOT: root },
  });
}

test("real tree: the walked non-private set is exactly the published list", () => {
  const manifests = workspaceManifests(REPO_ROOT);
  const published = manifests.filter((m) => m.manifest.private !== true).map((m) => m.name);
  assert.deepEqual(published, PUBLISHED_PACKAGES);
  for (const { name, manifest, path } of manifests) {
    if (manifest.private === true) continue;
    assert.equal(manifest.version, "0.0.0", `${name} carries a version in git`);
    assert.equal(manifest.license, "AGPL-3.0-or-later", `${name} license`);
    assert.equal(
      manifest.repository?.url,
      "git+https://github.com/matchwire/matchwire.git",
      `${name} repository`,
    );
    assert.equal(
      manifest.repository?.directory,
      dirname(path).slice(REPO_ROOT.length + 1),
      `${name} directory`,
    );
    // Access and registry by value: the harness manifest also carries the
    // `exports`/`bin` swap pnpm applies at pack time.
    assert.equal(manifest.publishConfig?.access, "restricted", `${name} publishConfig.access`);
    assert.equal(
      manifest.publishConfig?.registry,
      "https://npm.pkg.github.com",
      `${name} publishConfig.registry`,
    );
  }
});

test("real tree: the manifest's own version as a tag judges clean, writes nothing under --check", () => {
  const tag = `v${manifestVersion(REPO_ROOT)}`;
  const { written, violations } = stampVersion(REPO_ROOT, tag, { write: false });
  assert.deepEqual(violations, []);
  assert.deepEqual(written, []);
  const cli = runCli(REPO_ROOT, ["--check", tag]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /equals the walked non-private set \(17\)/);
});

test("versionOfTag reads v<semver> and nothing else", () => {
  assert.equal(versionOfTag("v30.136.0"), "30.136.0");
  assert.equal(versionOfTag("v1.0.0-rc.1"), "1.0.0-rc.1");
  for (const tag of [
    "30.136.0",
    "v30.136",
    "v01.2.3",
    "v1.2.3+build",
    "release-1.2.3",
    "",
    undefined,
  ]) {
    assert.equal(versionOfTag(tag), null, JSON.stringify(tag));
  }
});

test("a tag equal to the manifest stamps the published manifests and leaves the private ones", (t) => {
  const root = makeTree(t);
  const { version, written, violations } = stampVersion(root, "v1.2.3", {
    published: FIXTURE_PUBLISHED,
  });
  assert.deepEqual(violations, []);
  assert.equal(version, "1.2.3");
  assert.deepEqual(written, FIXTURE_PUBLISHED);
  assert.deepEqual(versionsIn(root), {
    "packages/a": "1.2.3",
    "packages/b": "1.2.3",
    "packages/secret": "0.0.0",
    "apps/web": "1.2.3",
    "apps/backend": "0.0.0",
  });
  // Only `version` moves: the rest of the manifest survives the rewrite.
  assert.deepEqual(readManifest(root, "packages/b").dependencies, { "@fixture/a": "workspace:*" });
  assert.deepEqual(readManifest(root, "packages/a").files, ["dist"]);
});

test("a tag that differs from the manifest exits 1 and writes nothing", (t) => {
  const root = makeTree(t, { version: "1.2.3" });
  const result = stampVersion(root, "v1.2.4", { published: FIXTURE_PUBLISHED });
  assert.deepEqual(rules(result.violations), ["tag-mismatch"]);
  assert.deepEqual(result.written, []);
  assert.deepEqual(versionsIn(root), UNTOUCHED);
});

test("a tag that is not v<semver> exits 1 and writes nothing", (t) => {
  const root = makeTree(t);
  for (const tag of ["1.2.3", "v1.2", "release-1.2.3"]) {
    const result = stampVersion(root, tag, { published: FIXTURE_PUBLISHED });
    assert.deepEqual(rules(result.violations), ["tag-shape"], tag);
    assert.deepEqual(result.written, []);
  }
  assert.deepEqual(versionsIn(root), UNTOUCHED);
});

test("a non-private package missing from the list exits 1 and writes nothing", (t) => {
  const root = makeTree(t, {
    manifests: { "packages/new": { name: "@fixture/new", version: "0.0.0" } },
  });
  const result = stampVersion(root, "v1.2.3", { published: FIXTURE_PUBLISHED });
  assert.deepEqual(rules(result.violations), ["unlisted-public"]);
  assert.match(result.violations[0].detail, /@fixture\/new/);
  assert.deepEqual(result.written, []);
  assert.deepEqual(versionsIn(root), UNTOUCHED);
});

test("a listed package that is private: true exits 1 and writes nothing", (t) => {
  const root = makeTree(t, {
    manifests: { "packages/a": { name: "@fixture/a", version: "0.0.0", private: true } },
  });
  const result = stampVersion(root, "v1.2.3", { published: FIXTURE_PUBLISHED });
  assert.deepEqual(rules(result.violations), ["listed-private"]);
  assert.deepEqual(result.written, []);
  assert.deepEqual(versionsIn(root), UNTOUCHED);
});

test("a listed package with no manifest behind it exits 1", (t) => {
  const root = makeTree(t, { manifests: { "apps/web": null } });
  const { violations } = judge(root, "v1.2.3", { published: FIXTURE_PUBLISHED });
  assert.deepEqual(rules(violations), ["listed-missing"]);
});

test("every violation is reported at once, not the first alone", (t) => {
  const root = makeTree(t, {
    manifests: {
      "packages/a": { name: "@fixture/a", version: "0.0.0", private: true },
      "packages/new": { name: "@fixture/new", version: "0.0.0" },
    },
  });
  const { violations } = judge(root, "v9.9.9", { published: FIXTURE_PUBLISHED });
  assert.deepEqual(rules(violations), ["listed-private", "tag-mismatch", "unlisted-public"]);
});

test("the walk reads package.json by existing, in name order, under packages/ and apps/ only", (t) => {
  const { root, write } = makeRoot(t);
  write("packages/z/package.json", JSON.stringify({ name: "@fixture/z", version: "0.0.0" }));
  write("packages/a/package.json", JSON.stringify({ name: "@fixture/a", version: "0.0.0" }));
  write("packages/nameless/package.json", JSON.stringify({ version: "0.0.0" }));
  write("packages/empty/.keep", "");
  write("tools/x/package.json", JSON.stringify({ name: "@fixture/x", version: "0.0.0" }));
  write("apps/web/package.json", JSON.stringify({ name: "@fixture/web", version: "0.0.0" }));
  assert.deepEqual(
    workspaceManifests(root).map((m) => m.name),
    ["@fixture/a", "@fixture/web", "@fixture/z"],
  );
});

/**
 * A fixture tree carrying the REAL seventeen names (the CLI reads
 * `PUBLISHED_PACKAGES`, which no seam overrides), plus one private package.
 */
function makeNamedTree(t, version = "1.2.3") {
  const { root, write } = makeRoot(t);
  for (const name of PUBLISHED_PACKAGES) {
    const dir =
      name === "@matchwire/web" ? "apps/web" : `packages/${name.slice("@matchwire/".length)}`;
    write(`${dir}/package.json`, `${JSON.stringify({ name, version: "0.0.0" }, null, 2)}\n`);
  }
  write(
    "packages/not-published/package.json",
    `${JSON.stringify({ name: "@matchwire/not-published", version: "0.0.0", private: true })}\n`,
  );
  write(MANIFEST_FILE, `${JSON.stringify({ ".": version }, null, 2)}\n`);
  return root;
}

const namedVersions = (root) =>
  Object.fromEntries(workspaceManifests(root).map((m) => [m.name, m.manifest.version]));

test("CLI: the exits — 0 stamps, 1 refuses and writes nothing, 2 is usage", (t) => {
  const root = makeNamedTree(t);
  const usage = runCli(root, []);
  assert.equal(usage.status, 2);
  const flag = runCli(root, ["--nope", "v1.2.3"]);
  assert.equal(flag.status, 2);
  const mismatch = runCli(root, ["v1.2.4"]);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /\[tag-mismatch\]/);
  assert.ok(Object.values(namedVersions(root)).every((v) => v === "0.0.0"));
  const check = runCli(root, ["--check", "v1.2.3"]);
  assert.equal(check.status, 0, check.stderr);
  assert.ok(Object.values(namedVersions(root)).every((v) => v === "0.0.0"));
  const stamp = runCli(root, ["v1.2.3"]);
  assert.equal(stamp.status, 0, stamp.stderr);
  assert.equal(
    stamp.stdout,
    `release-publish-version: 1.2.3 stamped into 17 manifests\n${PUBLISHED_PACKAGES.join("\n")}\n`,
  );
  const after = namedVersions(root);
  assert.equal(after["@matchwire/not-published"], "0.0.0");
  for (const name of PUBLISHED_PACKAGES) assert.equal(after[name], "1.2.3", name);
});

/**
 * The React Router lines the published web manifest carries: the framework,
 * the two runtime adapters `apps/web` serves with, and the dev tool it builds
 * with.
 */
const REACT_ROUTER_LINES = [
  "react-router",
  "@react-router/dev",
  "@react-router/express",
  "@react-router/node",
];

/**
 * What a manifest's dependency lines say once the pnpm catalog is applied —
 * `catalog:` reads the default catalog (`catalog:` or `catalogs.default` in
 * the workspace file), `catalog:<name>` a named one, and any other specifier
 * stays as written (a direct range, which `catalogMode:
 * strict` refuses for a cataloged name). Pure: takes the parsed manifest and
 * the parsed `pnpm-workspace.yaml`, returns `{ [name]: specifier | undefined }`
 * for `names` across the manifest `fields` — dependencies and devDependencies
 * unless the caller names others (a peer line reads through
 * `["peerDependencies"]` alone, so it is never shadowed by the dependency
 * line of the same name).
 */
function resolvedThroughCatalog(
  manifest,
  workspace,
  names,
  fields = ["dependencies", "devDependencies"],
) {
  const lines = Object.assign({}, ...fields.map((field) => manifest[field] ?? {}));
  const out = {};
  for (const name of names) {
    const spec = lines[name];
    if (spec === "catalog:" || spec === "catalog:default") {
      out[name] = workspace.catalog?.[name] ?? workspace.catalogs?.default?.[name];
    } else if (typeof spec === "string" && spec.startsWith("catalog:")) {
      out[name] = workspace.catalogs?.[spec.slice("catalog:".length)]?.[name];
    } else {
      out[name] = spec;
    }
  }
  return out;
}

const EXACT = /^\d+\.\d+\.\d+$/;

// Migrations, workers and tests all use the same graphile_worker schema.
const GRAPHILE_WORKER_LINES = [
  ["packages/db", "dependencies"],
  ["packages/db", "peerDependencies"],
  ["packages/jobs", "dependencies"],
  ["apps/web-e2e", "devDependencies"],
];

/**
 * The rule for graphile-worker, over `manifests` keyed by workspace dir: every
 * line is written `catalog:`, resolves to an exact version, and to the same
 * one. Returns the offending `<dir>#<field>` keys — the lines not on the
 * catalog or not exact, or every line once the resolved versions split
 * (empty when the tree is clean).
 */
function graphileWorkerDrift(manifests, workspace, lines = GRAPHILE_WORKER_LINES) {
  const resolved = lines.map(([dir, field]) => {
    const spec = manifests[dir]?.[field]?.["graphile-worker"];
    const version = resolvedThroughCatalog(
      manifests[dir] ?? {},
      workspace,
      ["graphile-worker"],
      [field],
    )["graphile-worker"];
    return { key: `${dir}#${field}`, spec, version };
  });
  const versions = new Set(resolved.map((line) => line.version));
  return resolved
    .filter(
      (line) => line.spec !== "catalog:" || !EXACT.test(line.version ?? "") || versions.size !== 1,
    )
    .map((line) => line.key);
}

/**
 * The rule: every named line resolves, to an exact version, and to the same
 * one. Returns the offending names — the inexact lines, or every line once the
 * resolved versions split, because the rule is one version, not one shape
 * (empty when the manifest is clean).
 */
function reactRouterDrift(manifest, workspace, names = REACT_ROUTER_LINES) {
  const resolved = resolvedThroughCatalog(manifest, workspace, names);
  const versions = new Set(Object.values(resolved));
  return names.filter((name) => !EXACT.test(resolved[name] ?? "") || versions.size !== 1);
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

test("real tree: apps/web's four React Router lines resolve through the catalog to one exact version", () => {
  const workspace = parseYaml(readFileSync(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"));
  const web = readJson(join(REPO_ROOT, "apps", "web", "package.json"));
  // The lines go through the catalog, never a direct range: strict mode's
  // guard only applies to names the catalog holds.
  const webLines = { ...web.dependencies, ...web.devDependencies };
  for (const name of REACT_ROUTER_LINES) assert.equal(webLines[name], "catalog:", name);
  assert.deepEqual(reactRouterDrift(web, workspace), []);
  const resolved = resolvedThroughCatalog(web, workspace, REACT_ROUTER_LINES);
  const [version] = new Set(Object.values(resolved));
  assert.match(version, EXACT);
});

test("fixture: one caret among the four, or a split version, is drift; four equal exact pins are not", () => {
  const catalog = (lines) => ({ catalog: lines });
  const web = (deps, devDeps) => ({ dependencies: deps, devDependencies: devDeps });
  const allCatalog = web(
    {
      "react-router": "catalog:",
      "@react-router/express": "catalog:",
      "@react-router/node": "catalog:",
    },
    { "@react-router/dev": "catalog:" },
  );
  const pinned = {
    "react-router": "8.3.1",
    "@react-router/dev": "8.3.1",
    "@react-router/express": "8.3.1",
    "@react-router/node": "8.3.1",
  };
  assert.deepEqual(reactRouterDrift(allCatalog, catalog(pinned)), []);
  const caretInManifest = web(
    {
      "react-router": "^8.3.1",
      "@react-router/express": "catalog:",
      "@react-router/node": "^8.3.1",
    },
    { "@react-router/dev": "8.3.1" },
  );
  assert.deepEqual(reactRouterDrift(caretInManifest, catalog(pinned)), REACT_ROUTER_LINES);
  // A caret inside the catalog entry itself.
  assert.deepEqual(
    reactRouterDrift(allCatalog, catalog({ ...pinned, "react-router": "^8.3.1" })),
    REACT_ROUTER_LINES,
  );
  // A caret alone, every line on it: the shape is wrong even when the
  // versions agree.
  const allCaret = Object.fromEntries(REACT_ROUTER_LINES.map((name) => [name, "^8.3.1"]));
  assert.deepEqual(reactRouterDrift(allCatalog, catalog(allCaret)), REACT_ROUTER_LINES);
  // Exact everywhere, but one line on another release.
  assert.deepEqual(
    reactRouterDrift(allCatalog, catalog({ ...pinned, "@react-router/dev": "8.4.0" })),
    REACT_ROUTER_LINES,
  );
  // A line the manifest does not carry at all.
  const missingNode = web(
    { "react-router": "catalog:", "@react-router/express": "catalog:" },
    { "@react-router/dev": "catalog:" },
  );
  assert.deepEqual(reactRouterDrift(missingNode, catalog(pinned)), REACT_ROUTER_LINES);
  // A named catalog resolves through `catalogs.<name>`; the default one may
  // also be spelled `catalogs.default`.
  const named = web({ "react-router": "catalog:rr" }, {});
  assert.deepEqual(
    resolvedThroughCatalog(named, { catalogs: { rr: { "react-router": "8.3.1" } } }, [
      "react-router",
    ]),
    { "react-router": "8.3.1" },
  );
  assert.deepEqual(
    resolvedThroughCatalog(
      web({ "react-router": "catalog:" }, {}),
      { catalogs: { default: { "react-router": "8.3.1" } } },
      ["react-router"],
    ),
    { "react-router": "8.3.1" },
  );
});

test("real tree: the four graphile-worker lines (db dependency and peer, jobs, web-e2e) read `catalog:` and resolve to one exact version", () => {
  const workspace = parseYaml(readFileSync(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"));
  const manifests = Object.fromEntries(
    GRAPHILE_WORKER_LINES.map(([dir]) => [dir, readJson(join(REPO_ROOT, dir, "package.json"))]),
  );
  for (const [dir, field] of GRAPHILE_WORKER_LINES) {
    assert.equal(manifests[dir][field]?.["graphile-worker"], "catalog:", `${dir}#${field}`);
  }
  // A workspace link can hide a dependency that a registry install lacks.
  assert.equal(manifests["packages/db"].devDependencies?.["graphile-worker"], undefined);
  assert.deepEqual(graphileWorkerDrift(manifests, workspace), []);
  const peer = resolvedThroughCatalog(
    manifests["packages/db"],
    workspace,
    ["graphile-worker"],
    ["peerDependencies"],
  )["graphile-worker"];
  assert.match(peer, EXACT);
  assert.equal(workspace.catalog["graphile-worker"], peer);
});

test("fixture: a caret on the jobs line, a missing db peer, or a split version is graphile-worker drift; four catalog lines on one exact pin are not", () => {
  const catalog = (lines) => ({ catalog: lines });
  const pinned = catalog({ "graphile-worker": "0.17.3" });
  const clean = {
    "packages/db": {
      dependencies: { "graphile-worker": "catalog:" },
      peerDependencies: { "graphile-worker": "catalog:" },
    },
    "packages/jobs": { dependencies: { "graphile-worker": "catalog:" } },
    "apps/web-e2e": { devDependencies: { "graphile-worker": "catalog:" } },
  };
  const everyLine = GRAPHILE_WORKER_LINES.map(([dir, field]) => `${dir}#${field}`);
  assert.deepEqual(graphileWorkerDrift(clean, pinned), []);
  const jobsCaret = {
    ...clean,
    "packages/jobs": { dependencies: { "graphile-worker": "^0.17.2" } },
  };
  assert.deepEqual(graphileWorkerDrift(jobsCaret, pinned), everyLine);
  const dbDevOnly = {
    ...clean,
    "packages/db": { devDependencies: { "graphile-worker": "0.17.3" } },
  };
  assert.deepEqual(graphileWorkerDrift(dbDevOnly, pinned), everyLine);
  // A caret inside the catalog entry itself, every line reading it: the
  // shape is wrong even though the versions agree.
  assert.deepEqual(
    graphileWorkerDrift(clean, catalog({ "graphile-worker": "^0.17.3" })),
    everyLine,
  );
  // The db peer alone on a direct exact pin: the one line that is not on the
  // catalog is named, the rest resolve and agree.
  const peerDirect = {
    ...clean,
    "packages/db": {
      dependencies: { "graphile-worker": "catalog:" },
      peerDependencies: { "graphile-worker": "0.17.3" },
    },
  };
  assert.deepEqual(graphileWorkerDrift(peerDirect, pinned), ["packages/db#peerDependencies"]);
  // The peer line reads peerDependencies alone, never the dependency line of
  // the same name: a peer that is absent stays absent.
  assert.deepEqual(
    resolvedThroughCatalog(
      { dependencies: { "graphile-worker": "catalog:" } },
      pinned,
      ["graphile-worker"],
      ["peerDependencies"],
    ),
    { "graphile-worker": undefined },
  );
});

const OTEL_API = "@opentelemetry/api";
const OTEL_SCOPE = "@opentelemetry/";

/**
 * Every `@opentelemetry/*` entry of the parsed lockfile's `packages` that
 * declares `@opentelemetry/api` as a peer, as `{ package, peer }` in lockfile
 * order — the population the observability manifest's api line is judged
 * against. A `packages` key is `<name>@<version>` (the peer suffix lives
 * under `snapshots`), so the scope is read off the key. Packages outside the
 * scope that also peer on the api (`@sentry/opentelemetry`, `@langfuse/*`,
 * `drizzle-orm`) are not in it: their peers are open carets, and only the
 * SDK's peers carry the upper bound this net exists for.
 */
function opentelemetryApiPeers(lockfile) {
  return Object.entries(lockfile.packages ?? {})
    .filter(([key, entry]) => key.startsWith(OTEL_SCOPE) && entry?.peerDependencies?.[OTEL_API])
    .map(([key, entry]) => ({ package: key, peer: entry.peerDependencies[OTEL_API] }));
}

// Keep the published API range within each SDK peer range to avoid duplicate installations.
function opentelemetryApiDrift(manifest, lockfile) {
  const range = manifest.dependencies?.[OTEL_API];
  const peers = opentelemetryApiPeers(lockfile);
  if (typeof range !== "string" || semver.validRange(range) === null) return peers;
  return peers.filter(({ peer }) => !semver.subset(range, peer));
}

/**
 * Every section of a manifest. The dev lines are judged with the rest: the
 * build inlines whatever `dependencies` does not declare, so a package named
 * only there ships inside `dist/`.
 */
const MANIFEST_SECTIONS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "devDependencies",
];
const UNRESOLVED = "not resolved in the lockfile";

// A renamed SDK package can still resolve even after its release is deprecated.
function opentelemetryDeprecatedLines(manifest, lockfile, importer) {
  const resolved = lockfile.importers?.[importer] ?? {};
  const lines = new Map(
    MANIFEST_SECTIONS.flatMap((section) => Object.entries(manifest[section] ?? {})),
  );
  return [...lines].flatMap(([name, range]) => {
    const version = MANIFEST_SECTIONS.map((section) => resolved[section]?.[name]?.version).find(
      (found) => typeof found === "string",
    );
    if (version === undefined) {
      const namesScope =
        name.startsWith(OTEL_SCOPE) || String(range).startsWith(`npm:${OTEL_SCOPE}`);
      return namesScope ? [{ package: name, reason: UNRESOLVED }] : [];
    }
    // `2.12.0(@opentelemetry/api@1.9.1)` — the peer suffix rides along — or,
    // for an alias, `@opentelemetry/sdk-trace-base@2.8.0(…)`.
    const bare = version.split("(")[0];
    const key = bare.includes("@") ? bare : `${name}@${bare}`;
    if (!key.startsWith(OTEL_SCOPE)) return [];
    const entry = lockfile.packages?.[key];
    if (entry === undefined) return [{ package: key, reason: UNRESOLVED }];
    return entry.deprecated === undefined ? [] : [{ package: key, reason: entry.deprecated }];
  });
}

test("real tree: observability's @opentelemetry/api line, read through the catalog, sits inside every @opentelemetry/* peer range the lockfile holds, and none of its @opentelemetry/* lines resolves to a deprecated release", () => {
  const lockfile = parseYaml(readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8"));
  const workspace = parseYaml(readFileSync(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"));
  const manifest = readJson(join(REPO_ROOT, "packages", "observability", "package.json"));
  const line = manifest.dependencies[OTEL_API];
  assert.equal(typeof line, "string", "observability carries no @opentelemetry/api line");
  // The line reads `catalog:` (spelled so, never `catalog:default`): the api
  // is shared with the backend init, which seats Sentry's context manager
  // through it (ADR-0020), and a shared dependency lives in the catalog
  // (ADR-0059). The range the net judges is the catalog's — the one pnpm
  // writes into the packed manifest — read off the dependency line alone.
  assert.equal(line, "catalog:");
  const range = resolvedThroughCatalog(manifest, workspace, [OTEL_API], ["dependencies"])[OTEL_API];
  assert.equal(typeof range, "string", "the catalog carries no @opentelemetry/api entry");
  const judged = { ...manifest, dependencies: { ...manifest.dependencies, [OTEL_API]: range } };
  // The population is not empty, and holds an SDK package the manifest
  // itself depends on — read off the manifest, so a renamed package needs no
  // edit here: a sweep over nothing would pass by vacuity. One is enough: a
  // line with no api peer of its own (`semantic-conventions`) is a legitimate
  // dependency and is not in the population.
  const peers = opentelemetryApiPeers(lockfile);
  const names = new Set(peers.map(({ package: key }) => key.slice(0, key.lastIndexOf("@"))));
  const sdkLines = Object.keys(manifest.dependencies).filter(
    (name) => name.startsWith(OTEL_SCOPE) && name !== OTEL_API,
  );
  assert.ok(
    sdkLines.some((name) => names.has(name)),
    `none of observability's @opentelemetry/* lines (${sdkLines.join(", ") || "none"}) is in the lockfile's api-peer population`,
  );
  assert.deepEqual(opentelemetryApiDrift(judged, lockfile), []);
  assert.deepEqual(opentelemetryDeprecatedLines(manifest, lockfile, "packages/observability"), []);
  // The lockfile's importer line is the manifest's, and its catalog entry is
  // the workspace's: `pnpm install` ran after either moved.
  assert.equal(lockfile.importers["packages/observability"].dependencies[OTEL_API].specifier, line);
  assert.equal(lockfile.catalogs.default[OTEL_API].specifier, range);
});

test("fixture: a caret or a line past the SDK's bound is api drift; a tilde inside it, or a bound the 3.x line opens, is not; a catalog line is judged once read through the catalog; other scopes' peers are not the population", () => {
  const lock = (packages) => ({ packages });
  const manifest = (range) => ({
    dependencies: range === undefined ? {} : { [OTEL_API]: range },
  });
  const twoX = lock({
    "@opentelemetry/core@2.12.0": { peerDependencies: { [OTEL_API]: ">=1.0.0 <1.10.0" } },
    "@opentelemetry/sdk-trace@2.12.0": { peerDependencies: { [OTEL_API]: ">=1.3.0 <1.10.0" } },
    "@opentelemetry/otlp-transformer@0.223.0": { peerDependencies: { [OTEL_API]: "^1.3.0" } },
    // No api peer at all: not in the population.
    "@opentelemetry/semantic-conventions@1.37.0": {},
  });
  const bounded = [
    { package: "@opentelemetry/core@2.12.0", peer: ">=1.0.0 <1.10.0" },
    { package: "@opentelemetry/sdk-trace@2.12.0", peer: ">=1.3.0 <1.10.0" },
  ];
  // An open caret can admit a version that both bounded peers reject.
  assert.deepEqual(opentelemetryApiDrift(manifest("^1.9.1"), twoX), bounded);
  // The tilde: every peer admits every release it admits.
  assert.deepEqual(opentelemetryApiDrift(manifest("~1.9.1"), twoX), []);
  // The api moved alone to the next minor against the 2.x SDK.
  assert.deepEqual(opentelemetryApiDrift(manifest("~1.10.0"), twoX), bounded);
  // The SDK moved to the 3.x line, whose peers open at 1.10.0: the same
  // tilde is clean there, and the old tilde is the drift.
  const threeX = lock({
    "@opentelemetry/core@3.0.0": { peerDependencies: { [OTEL_API]: ">=1.10.0 <1.11.0" } },
    "@opentelemetry/sdk-trace@3.0.0": { peerDependencies: { [OTEL_API]: ">=1.10.0 <1.11.0" } },
  });
  assert.deepEqual(opentelemetryApiDrift(manifest("~1.10.0"), threeX), []);
  assert.deepEqual(opentelemetryApiDrift(manifest("~1.9.1"), threeX), [
    { package: "@opentelemetry/core@3.0.0", peer: ">=1.10.0 <1.11.0" },
    { package: "@opentelemetry/sdk-trace@3.0.0", peer: ">=1.10.0 <1.11.0" },
  ]);
  // No api line at all, or a line that is not a range: every peer is named.
  const everyPeer = [
    ...bounded,
    { package: "@opentelemetry/otlp-transformer@0.223.0", peer: "^1.3.0" },
  ];
  assert.deepEqual(opentelemetryApiDrift(manifest(undefined), twoX), everyPeer);
  assert.deepEqual(opentelemetryApiDrift({}, twoX), everyPeer);
  // A `catalog:` line is judged only once it is read through the catalog: as
  // written it is not a range, and every peer is named.
  assert.deepEqual(opentelemetryApiDrift(manifest("catalog:"), twoX), everyPeer);
  const throughCatalog = (entry) =>
    manifest(
      resolvedThroughCatalog(manifest("catalog:"), { catalog: { [OTEL_API]: entry } }, [OTEL_API])[
        OTEL_API
      ],
    );
  assert.deepEqual(opentelemetryApiDrift(throughCatalog("~1.9.1"), twoX), []);
  assert.deepEqual(opentelemetryApiDrift(throughCatalog("^1.9.1"), twoX), bounded);
  // A peer outside the scope is not the population, however narrow: a line
  // that would violate it is still clean, and it never pads the count.
  const otherScopes = lock({
    "@sentry/opentelemetry@10.62.0": { peerDependencies: { [OTEL_API]: "^1.9.0" } },
    "drizzle-orm@0.45.2": { peerDependencies: { [OTEL_API]: "^1.4.1" } },
  });
  assert.deepEqual(opentelemetryApiPeers(otherScopes), []);
  assert.deepEqual(opentelemetryApiDrift(manifest("~1.8.0"), otherScopes), []);
});

test("fixture: a manifest line that resolves to a deprecated @opentelemetry/* release is named — in any section, and under an alias; a deprecated release the manifest does not name and other scopes are not; an unresolved line that names the scope is named", () => {
  const NOTICE = "Use @opentelemetry/sdk-trace package";
  const importer = "packages/observability";
  const packages = {
    "@opentelemetry/api@1.9.1": {},
    "@opentelemetry/sdk-trace@2.12.0": { peerDependencies: { [OTEL_API]: ">=1.3.0 <1.10.0" } },
    "@opentelemetry/sdk-trace-base@2.8.0": {
      deprecated: NOTICE,
      peerDependencies: { [OTEL_API]: ">=1.3.0 <1.10.0" },
    },
    "@fixture/retired@1.0.0": { deprecated: "retired" },
  };
  const resolvedAt = (lines) =>
    Object.fromEntries(
      Object.entries(lines).map(([name, version]) => [name, { specifier: "*", version }]),
    );
  const lock = (sections) => ({
    importers: {
      [importer]: Object.fromEntries(
        Object.entries(sections).map(([section, lines]) => [section, resolvedAt(lines)]),
      ),
    },
    packages,
  });
  const lines = (names) => Object.fromEntries(names.map((name) => [name, "*"]));
  const API = [OTEL_API, "1.9.1"];
  const SDK = ["@opentelemetry/sdk-trace", "2.12.0(@opentelemetry/api@1.9.1)"];
  const BASE = ["@opentelemetry/sdk-trace-base", "2.8.0(@opentelemetry/api@1.9.1)"];
  const named = [{ package: "@opentelemetry/sdk-trace-base@2.8.0", reason: NOTICE }];
  const judged = (manifest, lockfile) => opentelemetryDeprecatedLines(manifest, lockfile, importer);

  // The clean shape: the deprecated release sits in `packages` because some
  // other package brings it in, and the manifest names only the live one.
  // Another scope's deprecated release is not this net's.
  assert.deepEqual(
    judged(
      { dependencies: { ...lines([API[0], SDK[0]]), "@fixture/retired": "*" } },
      lock({ dependencies: { ...Object.fromEntries([API, SDK]), "@fixture/retired": "1.0.0" } }),
    ),
    [],
  );
  // The manifest names the deprecated package itself — under each section.
  // A peer line resolves under the importer's `dependencies`.
  for (const section of MANIFEST_SECTIONS) {
    const importerSection = section === "peerDependencies" ? "dependencies" : section;
    assert.deepEqual(
      judged(
        { dependencies: lines([API[0]]), [section]: lines([BASE[0]]) },
        lock({
          dependencies: Object.fromEntries([API]),
          [importerSection]: Object.fromEntries(
            importerSection === "dependencies" ? [API, BASE] : [BASE],
          ),
        }),
      ),
      named,
      section,
    );
  }
  // An alias: the key names no scope, the importer resolves it to the
  // deprecated package by name.
  assert.deepEqual(
    judged(
      { dependencies: { "trace-base": "npm:@opentelemetry/sdk-trace-base@^2.8.0" } },
      lock({
        dependencies: {
          "trace-base": "@opentelemetry/sdk-trace-base@2.8.0(@opentelemetry/api@1.9.1)",
        },
      }),
    ),
    named,
  );
  // The manifest moved and `pnpm install` did not run: the importer has no
  // such line — by key or by alias target — or resolves it to a release
  // `packages` does not hold. A line of another scope is not this net's.
  assert.deepEqual(
    judged(
      {
        dependencies: {
          ...lines([API[0], SDK[0]]),
          "trace-base": "npm:@opentelemetry/sdk-trace-base@^2.8.0",
          "@fixture/retired": "*",
        },
      },
      lock({ dependencies: {} }),
    ),
    [
      { package: OTEL_API, reason: UNRESOLVED },
      { package: SDK[0], reason: UNRESOLVED },
      { package: "trace-base", reason: UNRESOLVED },
    ],
  );
  assert.deepEqual(judged({ dependencies: lines([SDK[0]]) }, { packages }), [
    { package: SDK[0], reason: UNRESOLVED },
  ]);
  assert.deepEqual(
    judged(
      { dependencies: lines([SDK[0]]) },
      lock({ dependencies: { [SDK[0]]: "3.0.0(@opentelemetry/api@1.10.0)" } }),
    ),
    [{ package: "@opentelemetry/sdk-trace@3.0.0", reason: UNRESOLVED }],
  );
});
