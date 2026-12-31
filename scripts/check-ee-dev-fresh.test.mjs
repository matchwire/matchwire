// Acceptance tests for check-ee-dev-fresh.mjs over a fixture checkout and a
// fixture private tree (one real git commit): the community shape is green, a
// block without a marker is red, a consistent connection is green, each of the
// seven drifts is red on its own, and all seven at once come back in one report.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-ee-dev-fresh.mjs", import.meta.url));
const { EE_DEV_DIR, STATE_NAME, TARBALL_NAME, eeDirs, hashFile, hashTree, withEnvBlock } =
  await import("./ee-dev.mjs");
const { drifts } = await import("./check-ee-dev-fresh.mjs");

const ENV_TEXT = "DATABASE_URL=postgres://localhost/x\n";

/** The core version the fixture private tree's reader prints when connected. */
const CORE_VERSION = "30.152.0";

/** A stub of the private tree's `scripts/core-version.mjs`: one stdout line, exit 0. */
const coreVersionReader = (version) => `process.stdout.write(${JSON.stringify(`${version}\n`)});\n`;

function git(cwd, ...args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function write(root, path, body, ageSeconds) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
  if (ageSeconds !== undefined) {
    const at = new Date(Date.now() - ageSeconds * 1000);
    utimesSync(join(root, path), at, at);
  }
}

/** A registry-shaped private tree whose dist is newer than its source, committed once. */
function privateTree() {
  const root = mkdtempSync(join(tmpdir(), "ee-fresh-private-"));
  git(root, "init", "-q");
  write(root, "scripts/core-version.mjs", coreVersionReader(CORE_VERSION), 300);
  write(root, "packages/ee/package.json", '{ "name": "@matchwire/ee" }\n', 300);
  write(root, "packages/ee/src/index.ts", "export {};\n", 300);
  write(root, "packages/ee/web/index.mjs", "export {};\n", 300);
  write(root, "packages/ee/dist/index.js", "export {};\n", 100);
  git(root, "add", "-A");
  git(root, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "ee");
  return root;
}

/** A checkout connected to `tree`: manifests pinned, installed copies, tarball, marker, .env block. */
function connected(tree) {
  const root = mkdtempSync(join(tmpdir(), "ee-fresh-checkout-"));
  for (const app of ["web", "backend"]) {
    write(
      root,
      `apps/${app}/package.json`,
      `${JSON.stringify({ name: `@matchwire/${app}`, dependencies: { "@matchwire/ee": "file:../../.ee-dev/matchwire-ee.tgz" } })}\n`,
    );
  }
  write(root, "apps/backend/node_modules/@matchwire/ee/dist/index.js", "export {};\n");
  write(root, "apps/web/node_modules/@matchwire/ee/web/index.mjs", "export {};\n");
  write(root, `${EE_DEV_DIR}/${TARBALL_NAME}`, "tarball bytes");
  write(root, ".env", withEnvBlock(ENV_TEXT, root));
  const state = {
    path: tree,
    head: git(tree, "rev-parse", "HEAD"),
    coreVersion: CORE_VERSION,
    distHash: hashTree(eeDirs(tree).hashed),
    tarballHash: hashFile(join(root, EE_DEV_DIR, TARBALL_NAME)),
    installedAt: new Date().toISOString(),
  };
  write(root, `${EE_DEV_DIR}/${STATE_NAME}`, `${JSON.stringify(state, null, 2)}\n`);
  return root;
}

/** The marker's state, read back and rewritten through `edit`. */
function rewriteState(root, edit) {
  const path = join(root, EE_DEV_DIR, STATE_NAME);
  const state = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, `${JSON.stringify(edit(state), null, 2)}\n`);
}

function invoke(root) {
  return spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, MW_EE_DEV_FRESH_ROOT: root },
    encoding: "utf8",
  });
}

const cleanup = (t, ...roots) =>
  t.after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

test("(a) community checkout — no marker, no block — is green", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ee-fresh-checkout-"));
  cleanup(t, root);
  write(root, ".env", ENV_TEXT);
  assert.equal(drifts(root), null);
  const result = invoke(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /community checkout/);
  rmSync(join(root, ".env"));
  assert.equal(invoke(root).status, 0, "no .env at all is community too");
});

test("(b) the block without a marker — a copied .env or an interrupted off — is red", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ee-fresh-checkout-"));
  cleanup(t, root);
  write(root, ".env", withEnvBlock(ENV_TEXT, root));
  const result = invoke(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /carries the ee-dev block but .ee-dev\/state\.json is missing/);
  assert.match(result.stderr, /just ee-off/);
  assert.match(result.stderr, /just ee-dev <private checkout>/);
});

test("(c) a consistent connection is green and names the source", (t) => {
  const tree = privateTree();
  const root = connected(tree);
  cleanup(t, root, tree);
  assert.deepEqual(drifts(root), []);
  const result = invoke(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`ok — EE from ${tree} \\(\\w{7}, core 30\\.152\\.0\\)`));
});

/** Each drift as a mutation, keyed by the phrase the report must carry. */
const DRIFTS = {
  "dist or web differs from what was packed": (_root, tree) =>
    rmSync(join(tree, "packages/ee/dist"), { recursive: true }),
  "a source file is newer than the dist": (_root, tree) =>
    write(tree, "packages/ee/src/index.ts", "export const touched = 1;\n", 0),
  "moved from": (_root, tree) =>
    git(
      tree,
      "-c",
      "user.email=t@example.test",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "later",
    ),
  "is missing or differs from what was installed": (root) =>
    write(root, `${EE_DEV_DIR}/${TARBALL_NAME}`, "other bytes"),
  "pruned the installed copy": (root) =>
    rmSync(join(root, "apps/backend/node_modules/@matchwire/ee"), { recursive: true }),
  "has no @matchwire/ee line": (root) =>
    write(root, "apps/web/package.json", '{ "name": "@matchwire/web", "dependencies": {} }\n'),
  // The private tree moved its core (a catalog bump and a `pnpm install` there)
  // without a new commit: HEAD is unchanged, the version is not.
  "built the EE against core 30.152.0 and reads core 30.153.0": (_root, tree) =>
    write(tree, "scripts/core-version.mjs", coreVersionReader("30.153.0"), 300),
};

for (const [phrase, mutate] of Object.entries(DRIFTS)) {
  test(`(d) ${phrase}: red, remedy named`, (t) => {
    const tree = privateTree();
    const root = connected(tree);
    cleanup(t, root, tree);
    mutate(root, tree);
    const result = invoke(root);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(phrase), result.stderr);
    assert.match(result.stderr, new RegExp(`run \`just ee-dev ${tree}\` again`));
  });
}

test("(c3) a marker without a core version — written by an older just ee-dev — is red, never silently fresh", (t) => {
  const tree = privateTree();
  const root = connected(tree);
  cleanup(t, root, tree);
  rewriteState(root, ({ coreVersion: _dropped, ...rest }) => rest);
  assert.deepEqual(
    drifts(root).map((line) => line.split(" — ")[0]),
    [`${EE_DEV_DIR}/${STATE_NAME} records no core version`],
  );
  const result = invoke(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /made by an older `just ee-dev`/);
  assert.match(result.stderr, new RegExp(`run \`just ee-dev ${tree}\` again`));
});

test("(c4) a private tree whose reader is gone is red on its own, naming the reader", (t) => {
  const tree = privateTree();
  const root = connected(tree);
  cleanup(t, root, tree);
  rmSync(join(tree, "scripts/core-version.mjs"));
  const found = drifts(root);
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(
    found[0],
    /scripts\/core-version\.mjs cannot read the core version now — .*is missing/,
  );
  assert.equal(invoke(root).status, 1);
});

test("(e) all seven at once come back in one report", (t) => {
  const tree = privateTree();
  const root = connected(tree);
  cleanup(t, root, tree);
  // The source touch is masked once the dist is gone (nothing to be newer
  // than), so order the mutations so each one still shows.
  for (const [phrase, mutate] of Object.entries(DRIFTS)) {
    if (phrase.startsWith("dist or web")) continue;
    mutate(root, tree);
  }
  write(tree, "packages/ee/dist/index.js", "export const changed = 1;\n", 100);
  const result = invoke(root);
  assert.equal(result.status, 1);
  for (const phrase of Object.keys(DRIFTS)) {
    assert.ok(result.stderr.includes(phrase), `${phrase}\n${result.stderr}`);
  }
  assert.equal(result.stderr.match(/^ee-dev-fresh: /gm).length, 8, result.stderr);
});

test("an edited web bundle is caught by the hash even though web is not on the dist side of the mtime compare", (t) => {
  const tree = privateTree();
  const root = connected(tree);
  cleanup(t, root, tree);
  write(tree, "packages/ee/web/index.mjs", "export const edited = 1;\n", 200);
  const result = invoke(root);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("dist or web differs from what was packed"), result.stderr);
  assert.ok(
    !result.stderr.includes("a source file is newer"),
    "an old mtime on web alone is not a source-newer drift",
  );
});

test("a missing private checkout is red on its own", (t) => {
  const tree = privateTree();
  const root = connected(tree);
  cleanup(t, root);
  rmSync(tree, { recursive: true, force: true });
  const result = invoke(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is gone/);
});

test("the justfile's dev recipe runs this check before anything else", () => {
  const justfile = readFileSync(join(dirname(SCRIPT), "..", "justfile"), "utf8");
  assert.match(justfile, /^dev:\n[ \t]+@?node scripts\/check-ee-dev-fresh\.mjs\n/m);
});
