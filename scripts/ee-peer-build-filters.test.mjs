// Acceptance tests for ee-peer-build-filters.mjs over a `mkdtemp` tree (the
// MW_EE_PEER_BUILD_ROOT seam): the installed EE's `@matchwire/*` peers that
// are `packages/*` come out as `--filter=<name>...` in the manifest's order, a
// peer naming an `apps/*` package is skipped, a peer the tree has nowhere is
// exit 1 naming it, a missing manifest is exit 1, peers outside the scope are
// ignored (an empty line, exit 0), and the real tree's `packages/*` walk holds
// the names the images build from.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  APPS,
  EE_PACKAGE,
  USAGE,
  peerBuildFilters,
  workspaceNames,
} from "./ee-peer-build-filters.mjs";

const SCRIPT = fileURLToPath(new URL("./ee-peer-build-filters.mjs", import.meta.url));
const REPO_ROOT = join(dirname(SCRIPT), "..");

/** The peers `@matchwire/ee@1.1.0` declares, in its manifest's order, plus one outside the scope. */
const REAL_PEERS = [
  "@matchwire/db",
  "@matchwire/edition",
  "@matchwire/mail",
  "@matchwire/mcp",
  "@matchwire/rag",
  "@matchwire/schema",
  "@matchwire/web",
  "drizzle-orm",
];

/** The `packages/*` the real EE's peers resolve to, as filters, in the same order. */
const REAL_FILTERS =
  "--filter=@matchwire/db... --filter=@matchwire/edition... --filter=@matchwire/mail... --filter=@matchwire/mcp... --filter=@matchwire/rag... --filter=@matchwire/schema...";

/**
 * A tree: `packages/<dir>` and `apps/<dir>` manifests by name, and the EE
 * manifest installed under `apps/<app>/node_modules` with `peers`, or none.
 */
function tree(t, { packages = [], apps = [], installed = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ee-peer-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (dir, manifest) => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  };
  for (const name of packages) write(join("packages", name.replace("@matchwire/", "")), { name });
  for (const name of apps) write(join("apps", name.replace("@matchwire/", "")), { name });
  for (const [app, peers] of Object.entries(installed)) {
    write(join(app, "node_modules", EE_PACKAGE), {
      name: EE_PACKAGE,
      version: "1.1.0",
      peerDependencies: Object.fromEntries(peers.map((peer) => [peer, "*"])),
    });
  }
  return root;
}

function run(root, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, MW_EE_PEER_BUILD_ROOT: root },
  });
}

const REAL_PACKAGES = [
  "@matchwire/db",
  "@matchwire/edition",
  "@matchwire/mail",
  "@matchwire/mcp",
  "@matchwire/rag",
  "@matchwire/schema",
];

test("the real peers of apps/web, and of apps/backend with @matchwire/backend among them: every packages/* peer as a filter, in order; neither app nor drizzle-orm is in the line", (t) => {
  for (const [app, self, peers] of [
    ["apps/web", "@matchwire/web", REAL_PEERS],
    ["apps/backend", "@matchwire/backend", [...REAL_PEERS, "@matchwire/backend"]],
  ]) {
    const root = tree(t, {
      packages: REAL_PACKAGES,
      apps: ["@matchwire/web", "@matchwire/backend"],
      installed: { [app]: peers },
    });
    const child = run(root, [app]);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, `${REAL_FILTERS}\n`, app);
    assert.equal(child.stdout.includes(self), false, `${app} builds itself`);
    assert.equal(child.stdout.includes("drizzle-orm"), false, "outside the scope");
  }
});

test("a @matchwire/* peer the tree has nowhere is exit 1 naming it", (t) => {
  const root = tree(t, {
    packages: REAL_PACKAGES,
    apps: ["@matchwire/web"],
    installed: { "apps/web": ["@matchwire/db", "@matchwire/nowhere"] },
  });
  const child = run(root, ["apps/web"]);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "", "no filters on the way out");
  assert.match(child.stderr, /@matchwire\/nowhere/);
});

test("no installed manifest is exit 1", (t) => {
  const root = tree(t, { packages: REAL_PACKAGES, apps: ["@matchwire/web"] });
  const child = run(root, ["apps/web"]);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /not installed in apps\/web/);
});

test("peers outside the @matchwire/ scope alone: an empty line, exit 0", (t) => {
  const root = tree(t, {
    packages: REAL_PACKAGES,
    apps: ["@matchwire/web"],
    installed: { "apps/web": ["drizzle-orm", "zod"] },
  });
  const child = run(root, ["apps/web"]);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "\n");
});

test("an app the images do not build, or no app, is usage (exit 2)", (t) => {
  const root = tree(t, { installed: { "apps/web": REAL_PEERS } });
  assert.deepEqual(APPS, ["apps/web", "apps/backend"]);
  for (const args of [[], ["apps/docs"], ["apps/web", "apps/backend"]]) {
    const child = run(root, args);
    assert.equal(child.status, 2, JSON.stringify(args));
    assert.equal(child.stderr, USAGE);
  }
});

test("peerBuildFilters: the manifest's order is the line's order", (t) => {
  const root = tree(t, {
    packages: ["@matchwire/a", "@matchwire/b"],
    installed: { "apps/web": ["@matchwire/b", "@matchwire/a"] },
  });
  assert.deepEqual(peerBuildFilters("apps/web", root), {
    filters: ["--filter=@matchwire/b...", "--filter=@matchwire/a..."],
  });
});

// SHAPE: the walk over the real tree, by identity on the names the images
// build from — a list in the script would pass the fixture tests above and
// drift from the tree.
test("the real tree's packages/* walk names @matchwire/mcp and never an app", () => {
  const packages = workspaceNames("packages", REPO_ROOT);
  assert.ok(packages.length >= 15, `${packages.length} packages`);
  assert.ok(packages.includes("@matchwire/mcp"), "the package the web closure never reaches");
  assert.equal(packages.includes("@matchwire/web"), false);
  assert.equal(packages.includes("@matchwire/backend"), false);
  const apps = workspaceNames("apps", REPO_ROOT);
  assert.ok(apps.includes("@matchwire/web") && apps.includes("@matchwire/backend"));
  assert.equal(workspaceNames("nowhere", REPO_ROOT).length, 0);
});
