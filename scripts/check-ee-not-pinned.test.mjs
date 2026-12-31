// Acceptance tests for check-ee-not-pinned.mjs: a clean tree is green, every
// place the name can hide is red one at a time (planted, watched firing), an
// importer path carrying the name alone stays green, `--staged` reads the
// index and not the working tree, and the real tree is itself clean.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-ee-not-pinned.mjs", import.meta.url));
const REPO_ROOT = join(dirname(SCRIPT), "..");
const { checkEeNotPinned, EE_PACKAGE, indexReader, workingTreeReader } = await import(
  "./check-ee-not-pinned.mjs"
);

/** A clean tree: two app manifests, an importer path carrying the name, a lockfile and the workspace file. */
function cleanFiles() {
  return {
    "apps/web/package.json": JSON.stringify({
      name: "@matchwire/web",
      dependencies: { "@matchwire/db": "workspace:*" },
    }),
    "apps/backend/package.json": JSON.stringify({
      name: "@matchwire/backend",
      dependencies: { "@matchwire/db": "workspace:*" },
    }),
    "packages/ee/package.json": JSON.stringify({ name: EE_PACKAGE, private: true }),
    "pnpm-lock.yaml": [
      "lockfileVersion: '9.0'",
      "overrides:",
      "  '@matchwire/db': workspace:*",
      "catalogs:",
      "  default:",
      "    zod:",
      "      specifier: ^4.0.0",
      "      version: 4.0.0",
      "importers:",
      "  apps/web:",
      "    dependencies:",
      "      '@matchwire/db':",
      "        specifier: workspace:*",
      "        version: link:../../packages/db",
      "  packages/ee:",
      "    dependencies:",
      "      '@matchwire/db':",
      "        specifier: workspace:*",
      "        version: link:../db",
      "packages:",
      "  zod@4.0.0:",
      "    resolution: {integrity: sha512-x}",
      "snapshots:",
      "  zod@4.0.0: {}",
      "",
    ].join("\n"),
    "pnpm-workspace.yaml": [
      "packages:",
      "  - apps/*",
      "  - packages/*",
      "catalog:",
      "  zod: ^4.0.0",
      "overrides:",
      "  '@matchwire/db': workspace:*",
      "",
    ].join("\n"),
  };
}

function fixtureRoot(files) {
  const root = mkdtempSync(join(tmpdir(), "ee-not-pinned-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const cleanup = (t, root) => t.after(() => rmSync(root, { recursive: true, force: true }));

function invoke(root, args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, MW_EE_PIN_CHECK_ROOT: root, GITHUB_ACTIONS: "true" },
    encoding: "utf8",
  });
}

test("(a) a clean tree is green, and an importer path carrying the name alone is not a pin", (t) => {
  const root = fixtureRoot(cleanFiles());
  cleanup(t, root);
  assert.deepEqual(checkEeNotPinned(root, workingTreeReader(root)), []);
  const result = invoke(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pinned nowhere/);
});

/** Each red condition as a mutation of the clean files, keyed by the place it fires. */
const PLANTS = {
  "apps/web/package.json dependencies": (files) => {
    files["apps/web/package.json"] = JSON.stringify({
      name: "@matchwire/web",
      dependencies: { [EE_PACKAGE]: "file:../../.ee-dev/matchwire-ee.tgz" },
    });
  },
  "apps/backend/package.json devDependencies": (files) => {
    files["apps/backend/package.json"] = JSON.stringify({
      name: "@matchwire/backend",
      devDependencies: { [EE_PACKAGE]: "file:../../.ee-dev/matchwire-ee.tgz" },
    });
  },
  "apps/web/package.json optionalDependencies": (files) => {
    files["apps/web/package.json"] = JSON.stringify({
      name: "@matchwire/web",
      optionalDependencies: { [EE_PACKAGE]: "^1.0.0" },
    });
  },
  "packages/mcp/package.json peerDependencies": (files) => {
    files["packages/mcp/package.json"] = JSON.stringify({
      name: "@matchwire/mcp",
      peerDependencies: { [EE_PACKAGE]: "^1.0.0" },
    });
  },
  "pnpm-lock.yaml importers.apps/web.dependencies": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "  apps/web:\n    dependencies:\n",
      `  apps/web:\n    dependencies:\n      '${EE_PACKAGE}':\n        specifier: file:../../.ee-dev/matchwire-ee.tgz\n        version: file:.ee-dev/matchwire-ee.tgz\n`,
    );
  },
  "pnpm-lock.yaml packages": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "packages:\n",
      `packages:\n  '${EE_PACKAGE}@file:.ee-dev/matchwire-ee.tgz':\n    resolution: {integrity: sha512-y, tarball: file:.ee-dev/matchwire-ee.tgz}\n`,
    );
  },
  "pnpm-lock.yaml snapshots": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "snapshots:\n",
      `snapshots:\n  '${EE_PACKAGE}@file:.ee-dev/matchwire-ee.tgz(zod@4.0.0)': {}\n`,
    );
  },
  "pnpm-lock.yaml catalogs.default": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "  default:\n",
      `  default:\n    '${EE_PACKAGE}':\n      specifier: file:/abs/ee.tgz\n      version: file:/abs/ee.tgz\n`,
    );
  },
  "pnpm-lock.yaml overrides": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "overrides:\n",
      `overrides:\n  '${EE_PACKAGE}': file:/abs/ee.tgz\n`,
    );
  },
  "pnpm-workspace.yaml catalog": (files) => {
    files["pnpm-workspace.yaml"] = files["pnpm-workspace.yaml"].replace(
      "catalog:\n",
      `catalog:\n  '${EE_PACKAGE}': file:/abs/ee.tgz\n`,
    );
  },
  "pnpm-workspace.yaml overrides": (files) => {
    files["pnpm-workspace.yaml"] = files["pnpm-workspace.yaml"].replace(
      "overrides:\n",
      `overrides:\n  '${EE_PACKAGE}': file:/abs/ee.tgz\n`,
    );
  },
  "apps/web/package.json dependencies (alias to the tarball)": (files) => {
    files["apps/web/package.json"] = JSON.stringify({
      name: "@matchwire/web",
      dependencies: { ee: "file:../../.ee-dev/matchwire-ee.tgz" },
    });
  },
  "pnpm-lock.yaml importers.apps/web.dependencies (alias to the tarball)": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "  apps/web:\n    dependencies:\n",
      "  apps/web:\n    dependencies:\n      ee:\n        specifier: file:../../.ee-dev/matchwire-ee.tgz\n        version: file:.ee-dev/matchwire-ee.tgz\n",
    );
  },
  "pnpm-lock.yaml packages (aliased key, the EE's name)": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "packages:\n",
      `packages:\n  'ee@file:.ee-dev/matchwire-ee.tgz':\n    resolution: {integrity: sha512-y, tarball: file:.ee-dev/matchwire-ee.tgz}\n    name: '${EE_PACKAGE}'\n`,
    );
  },
  "pnpm-lock.yaml packages (aliased key, the tarball path)": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "packages:\n",
      "packages:\n  'ee@file:.ee-dev/matchwire-ee-0.0.0.tgz':\n    resolution: {integrity: sha512-y, tarball: file:.ee-dev/matchwire-ee-0.0.0.tgz}\n",
    );
  },
  "apps/web/package.json dependencies (alias, link: to the private checkout)": (files) => {
    files["apps/web/package.json"] = JSON.stringify({
      name: "@matchwire/web",
      dependencies: { ee: "link:../../../matchwire-ee/packages/ee" },
    });
  },
  "apps/web/package.json dependencies (alias, file: directory)": (files) => {
    files["apps/web/package.json"] = JSON.stringify({
      name: "@matchwire/web",
      dependencies: { ee: "file:../../../matchwire-ee/packages/ee" },
    });
  },
  "apps/web/package.json dependencies (alias, npm: to the registry)": (files) => {
    files["apps/web/package.json"] = JSON.stringify({
      name: "@matchwire/web",
      dependencies: { ee: "npm:@matchwire/ee@^1.0.0" },
    });
  },
  "pnpm-lock.yaml importers.apps/web.dependencies (alias, link:)": (files) => {
    files["pnpm-lock.yaml"] = files["pnpm-lock.yaml"].replace(
      "  apps/web:\n    dependencies:\n",
      "  apps/web:\n    dependencies:\n      ee:\n        specifier: link:../../../matchwire-ee/packages/ee\n        version: link:../../../matchwire-ee/packages/ee\n",
    );
  },
  "pnpm-workspace.yaml catalogs.ee": (files) => {
    files["pnpm-workspace.yaml"] += `catalogs:\n  ee:\n    '${EE_PACKAGE}': file:/abs/ee.tgz\n`;
  },
};

/** The CLI prints each finding the same way whatever its place, so one manifest and one lockfile plant carry the binary. */
const CLI_PLACES = new Set([
  "apps/web/package.json dependencies",
  "pnpm-lock.yaml importers.apps/web.dependencies",
]);

for (const [place, plant] of Object.entries(PLANTS)) {
  test(`(b) planted in ${place}: red, naming the file and the place`, (t) => {
    const files = cleanFiles();
    plant(files);
    const root = fixtureRoot(files);
    cleanup(t, root);
    const [file, where] = place.replace(/ \(.*\)$/, "").split(" ");
    const findings = checkEeNotPinned(root, workingTreeReader(root));
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.equal(findings[0].file, file);
    assert.equal(findings[0].where, where);
    if (!CLI_PLACES.has(place)) return;
    const result = invoke(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(`^::error::${file}: ${where.replace(/[.]/g, "\\.")} names `, "m"),
    );
    assert.match(result.stderr, /just ee-off/);
  });
}

test("(c) the name is matched as a package, not as a substring of another package", (t) => {
  const files = cleanFiles();
  files["apps/web/package.json"] = JSON.stringify({
    name: "@matchwire/web",
    dependencies: { "@matchwire/ee-tooling": "workspace:*", "@matchwire/edition": "workspace:*" },
  });
  const root = fixtureRoot(files);
  cleanup(t, root);
  assert.deepEqual(checkEeNotPinned(root, workingTreeReader(root)), []);
});

test("(c2) the age policy's exclusion of the name is not a pin: minimumReleaseAgeExclude is policy, not a dependency", (t) => {
  const files = cleanFiles();
  files["pnpm-workspace.yaml"] += `minimumReleaseAgeExclude:\n  - '${EE_PACKAGE}'\n`;
  const root = fixtureRoot(files);
  cleanup(t, root);
  assert.deepEqual(checkEeNotPinned(root, workingTreeReader(root)), []);
  const result = invoke(root);
  assert.equal(result.status, 0, result.stderr);
});

test("(d) --staged reads the index and never the working tree", (t) => {
  const root = fixtureRoot(cleanFiles());
  cleanup(t, root);
  const git = (...args) => {
    const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  git("init", "-q");
  git("add", "-A");
  // Working tree pinned, index clean → green: the hook judges the commit.
  const files = cleanFiles();
  PLANTS["apps/web/package.json dependencies"](files);
  writeFileSync(join(root, "apps/web/package.json"), files["apps/web/package.json"]);
  assert.equal(invoke(root).status, 1, "the working tree really is pinned");
  const stagedClean = invoke(root, ["--staged", "apps/web/package.json"]);
  assert.equal(stagedClean.status, 0, stagedClean.stderr);
  assert.equal(indexReader(root)("apps/web/package.json"), cleanFiles()["apps/web/package.json"]);
  // Index pinned, working tree clean → red.
  git("add", "apps/web/package.json");
  writeFileSync(join(root, "apps/web/package.json"), cleanFiles()["apps/web/package.json"]);
  assert.equal(invoke(root).status, 0, "the working tree really is clean");
  const stagedPinned = invoke(root, ["--staged", "apps/web/package.json"]);
  assert.equal(stagedPinned.status, 1);
  assert.match(stagedPinned.stderr, /apps\/web\/package\.json: dependencies names @matchwire\/ee/);
  // A manifest staged for a directory the working tree lacks is still read.
  mkdirSync(join(root, "apps/new"), { recursive: true });
  writeFileSync(
    join(root, "apps/new/package.json"),
    JSON.stringify({ name: "@matchwire/new", dependencies: { [EE_PACKAGE]: "^1" } }),
  );
  git("add", "apps/new/package.json");
  git("add", "apps/web/package.json");
  rmSync(join(root, "apps/new"), { recursive: true });
  const stagedNew = invoke(root, ["--staged", "apps/new/package.json"]);
  assert.equal(stagedNew.status, 1);
  assert.match(stagedNew.stderr, /apps\/new\/package\.json: dependencies/);
});

test("(e) the real tree is itself clean", () => {
  assert.deepEqual(checkEeNotPinned(REPO_ROOT, workingTreeReader(REPO_ROOT)), []);
});

test("an unknown argument is a usage error", (t) => {
  const root = fixtureRoot(cleanFiles());
  cleanup(t, root);
  assert.equal(invoke(root, ["--working"]).status, 2);
});
