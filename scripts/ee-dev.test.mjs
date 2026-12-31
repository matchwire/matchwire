// Acceptance tests for ee-dev.mjs (`just ee-dev` / `just ee-off`) over a
// fixture checkout and a fixture private tree, every external command handed
// to a recording fake through MW_EE_DEV_RUN. The public documents and settings
// around the connection (.env.example, lefthook's `ee-pin` hook, .gitignore)
// are ee-dev-public-surface.test.mjs's, in the PR lane.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./ee-dev.mjs", import.meta.url));
const {
  APP_MANIFESTS,
  EE_FILE_SPECIFIER,
  ENV_BLOCK_END,
  ENV_BLOCK_START,
  STATE_NAME,
  TARBALL_NAME,
  stripEnvBlock,
  withEeDependency,
  withEnvBlock,
} = await import("./ee-dev.mjs");
const { checkEeNotPinned, workingTreeReader } = await import("./check-ee-not-pinned.mjs");

/** Records `{label, cwd, command}`; `pack` also drops a tarball into its destination. */
const FAKE_RUNNER = `
const fs = require("node:fs"); const path = require("node:path");
const [label, cwd, ...command] = process.argv.slice(2);
fs.appendFileSync(process.env.MW_FAKE_LEDGER, JSON.stringify({ label, cwd, command }) + "\\n");
if (label === "pack") fs.writeFileSync(path.join(command[command.length - 1], "matchwire-ee-0.0.0.tgz"), "tarball " + Date.now());
process.exit(Number(process.env["MW_FAKE_EXIT_" + label.toUpperCase().replace(/-/g, "_")] ?? 0));
`;

const ENV_TEXT = "DATABASE_URL=postgres://localhost/x\nMW_SMTP_URL=smtp://localhost:1025\n";

/** The core version the fixture private tree's reader prints. */
const CORE_VERSION = "30.152.0";

/** What the private tree's `scripts/core-version.mjs` says when there is no lockfile. */
const READER_STDERR = "core-version: pnpm-lock.yaml is missing — run pnpm install first";

/** A stub of the private tree's reader: the contract is one stdout line and an exit code. */
const coreVersionReader = (version, exit) =>
  `process.stderr.write(${JSON.stringify(`${READER_STDERR}\n`)});\nprocess.stdout.write(${JSON.stringify(`${version}\n`)});\nprocess.exit(${exit});\n`;

function git(cwd, ...args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

function write(root, path, body) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}

function initRepo(root) {
  git(root, "init", "-q");
  git(
    root,
    "-c",
    "user.email=t@example.test",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "root",
  );
}

function commitAll(root) {
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.email=t@example.test",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "-m",
    "fixture",
  );
}

/** A fixture checkout: both app manifests, the lockfile, the workspace file and a `.env`, all committed. */
function checkout({ env = ENV_TEXT } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ee-dev-checkout-"));
  initRepo(root);
  write(
    root,
    "apps/web/package.json",
    `${JSON.stringify({ name: "@matchwire/web", dependencies: { "@matchwire/db": "workspace:*", zod: "catalog:" } }, null, 2)}\n`,
  );
  write(
    root,
    "apps/backend/package.json",
    `${JSON.stringify({ name: "@matchwire/backend", dependencies: { "@matchwire/db": "workspace:*" } }, null, 2)}\n`,
  );
  write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n");
  write(root, ".gitignore", ".env\n.ee-dev/\nledger.jsonl\nfake-runner.cjs\n");
  write(root, "fake-runner.cjs", FAKE_RUNNER);
  commitAll(root);
  if (env !== null) write(root, ".env", env);
  return root;
}

/**
 * A fixture private tree at the registry shape: the EE manifest with both
 * entrances, a turbo bin, the core version reader, no `core/`, one commit.
 * `reader: false` leaves the reader out, `readerExit: 1` makes it fail, and
 * `gitmodules: true` is the old submodule shape.
 */
function privateTree({
  manifest = true,
  turbo = true,
  reader = true,
  readerExit = 0,
  gitmodules = false,
  repo = true,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "ee-dev-private-"));
  if (repo) initRepo(root);
  if (manifest) {
    write(
      root,
      "packages/ee/package.json",
      JSON.stringify({
        name: "@matchwire/ee",
        exports: {
          ".": "./dist/index.js",
          "./migrate": "./dist/migrate.js",
          "./web": "./web/index.mjs",
        },
      }),
    );
  }
  write(root, "packages/ee/src/index.ts", "export {};\n");
  write(root, "packages/ee/dist/index.js", "export {};\n");
  write(root, "packages/ee/web/index.mjs", "export {};\n");
  if (turbo) write(root, "node_modules/.bin/turbo", "#!/bin/sh\n");
  if (reader) write(root, "scripts/core-version.mjs", coreVersionReader(CORE_VERSION, readerExit));
  if (gitmodules) write(root, ".gitmodules", '[submodule "core"]\n\tpath = core\n');
  if (repo) commitAll(root);
  return root;
}

function invoke(root, args, { exits = {} } = {}) {
  const ledger = join(root, "ledger.jsonl");
  const env = {
    ...process.env,
    MW_EE_DEV_ROOT: root,
    MW_EE_DEV_RUN: join(root, "fake-runner.cjs"),
    MW_FAKE_LEDGER: ledger,
  };
  for (const [label, code] of Object.entries(exits)) {
    env[`MW_FAKE_EXIT_${label.toUpperCase().replace(/-/g, "_")}`] = String(code);
  }
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
  const ran = existsSync(ledger)
    ? readFileSync(ledger, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { ...result, ran };
}

const manifestOf = (root, path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const envOf = (root) => readFileSync(join(root, ".env"), "utf8");
const cleanup = (t, ...roots) =>
  t.after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

function assertUntouched(root) {
  assert.ok(!existsSync(join(root, ".ee-dev")), ".ee-dev/ must not be created");
  for (const manifest of APP_MANIFESTS)
    assert.ok(!("@matchwire/ee" in manifestOf(root, manifest).dependencies));
  assert.equal(
    git(root, "status", "--porcelain", "--", "apps", "pnpm-lock.yaml", "pnpm-workspace.yaml"),
    "",
  );
}

// --- (a) preconditions --------------------------------------------------------

const MISSING = {
  "the EE manifest": [{ manifest: false }, /packages\/ee\/package\.json is missing/],
  "the private tree's node_modules": [{ turbo: false }, /run `pnpm install` in/],
  "the registry shape (a .gitmodules is the submodule shape)": [
    { gitmodules: true },
    /is the submodule-shaped matchwire-ee \(it has a \.gitmodules\).*`git -C \S+ pull`/,
  ],
  "the core version reader": [{ reader: false }, /scripts\/core-version\.mjs is missing/],
  "a readable core version": [
    { readerExit: 1 },
    /core-version\.mjs could not read the core version — core-version: pnpm-lock\.yaml is missing — run pnpm install first/,
  ],
  "a git checkout": [{ repo: false }, /rev-parse HEAD fails/],
};

test("(a1) on: the submodule shape and a missing reader are named together, writing nothing", (t) => {
  const root = checkout();
  const tree = privateTree({ gitmodules: true, reader: false });
  cleanup(t, root, tree);
  const result = invoke(root, ["on", tree]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /submodule-shaped/);
  assert.match(result.stderr, /scripts\/core-version\.mjs is missing/);
  assert.deepEqual(result.ran, []);
  assertUntouched(root);
  assert.equal(envOf(root), ENV_TEXT);
});

for (const [what, [options, message]] of Object.entries(MISSING)) {
  test(`(a) on: without ${what} it exits 1, names the fix, and writes nothing`, (t) => {
    const root = checkout();
    const tree = privateTree(options);
    cleanup(t, root, tree);
    const result = invoke(root, ["on", tree]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.deepEqual(result.ran, []);
    assertUntouched(root);
    assert.equal(envOf(root), ENV_TEXT);
  });
}

test("(f) on: without a .env it points at `just install` and creates none (ADR-0125)", (t) => {
  const root = checkout({ env: null });
  const tree = privateTree();
  cleanup(t, root, tree);
  const result = invoke(root, ["on", tree]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.env is missing — run `just install`/);
  assert.ok(!existsSync(join(root, ".env")));
  assert.deepEqual(result.ran, []);
  assertUntouched(root);
});

for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
  test(`on: a manifest already naming @matchwire/ee in ${section} with another specifier stops it, writing nothing`, (t) => {
    const root = checkout();
    const tree = privateTree();
    cleanup(t, root, tree);
    write(
      root,
      "apps/backend/package.json",
      `${JSON.stringify({ name: "@matchwire/backend", [section]: { "@matchwire/ee": "file:/somewhere/else.tgz" } }, null, 2)}\n`,
    );
    const result = invoke(root, ["on", tree]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `apps/backend/package\\.json already names @matchwire/ee in ${section} as "file:/somewhere/else\\.tgz"`,
      ),
    );
    assert.deepEqual(result.ran, []);
    assert.ok(!existsSync(join(root, ".ee-dev")));
    assert.equal(envOf(root), ENV_TEXT);
    assert.ok(
      readFileSync(join(root, "apps/backend/package.json"), "utf8").includes("/somewhere/else.tgz"),
      "the maintainer's line survives",
    );
  });
}

test("(d) on: a hand-written MW_EE_MODULE outside the block stops it, naming the line", (t) => {
  const root = checkout({ env: `${ENV_TEXT}MW_EE_MODULE=/somewhere/else/index.js\n` });
  const tree = privateTree();
  cleanup(t, root, tree);
  const result = invoke(root, ["on", tree]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.env:3 sets MW_EE_MODULE by hand/);
  assert.deepEqual(result.ran, []);
  assertUntouched(root);
});

// --- (b)(c) on ----------------------------------------------------------------

test("(b) on: builds and packs there, pins both manifests, installs, builds core, writes one block and the marker", (t) => {
  const root = checkout();
  const tree = privateTree();
  cleanup(t, root, tree);
  const result = invoke(root, ["on", tree]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.ran.map((step) => step.label),
    ["build", "pack", "format", "install", "build-core", "fresh"],
  );
  assert.equal(result.ran[0].cwd, tree);
  assert.match(result.ran[0].command.join(" "), /turbo run build --filter=@matchwire\/ee$/);
  assert.equal(result.ran[1].cwd, tree);
  assert.deepEqual(result.ran[1].command.slice(0, 4), [
    "pnpm",
    "--filter",
    "@matchwire/ee",
    "pack",
  ]);
  assert.equal(result.ran[3].cwd, root);
  assert.deepEqual(result.ran[3].command, ["pnpm", "install"]);
  assert.match(
    result.ran[4].command.join(" "),
    /turbo run build --filter=@matchwire\/web\^\.\.\. --filter=@matchwire\/mcp/,
  );
  for (const manifest of APP_MANIFESTS) {
    assert.equal(manifestOf(root, manifest).dependencies["@matchwire/ee"], EE_FILE_SPECIFIER);
  }
  // Sorted in, not appended: the line sits where biome's own sort would leave it.
  assert.deepEqual(Object.keys(manifestOf(root, "apps/web/package.json").dependencies), [
    "@matchwire/db",
    "@matchwire/ee",
    "zod",
  ]);
  assert.ok(existsSync(join(root, ".ee-dev", TARBALL_NAME)));
  const env = envOf(root);
  assert.ok(env.startsWith(ENV_TEXT), "the maintainer's lines stay first and untouched");
  assert.equal(env.split("\n").filter((line) => line === ENV_BLOCK_START).length, 1);
  assert.ok(env.endsWith(`${envBlockOf(root)}\n`), "the block closes the file");
  const state = JSON.parse(readFileSync(join(root, ".ee-dev", STATE_NAME), "utf8"));
  assert.equal(state.path, tree);
  assert.equal(state.head, git(tree, "rev-parse", "HEAD"));
  assert.equal(state.coreVersion, CORE_VERSION);
  assert.match(state.distHash, /^[0-9a-f]{64}$/);
  assert.match(state.tarballHash, /^[0-9a-f]{64}$/);
  assert.ok(!Number.isNaN(Date.parse(state.installedAt)));
  assert.match(result.stdout, /\(\w{7}, core 30\.152\.0\)/);
  assert.match(result.stdout, /edition: "ee"/);
  // (b2) The version is a read of the private tree, like `git rev-parse`: it
  // never goes through the MW_EE_DEV_RUN seam, so the ledger has no line for it.
  assert.ok(
    result.ran.every((step) => !step.command.join(" ").includes("core-version")),
    "core-version.mjs ran through the seam",
  );
});

test("(c) on twice: no duplicate line, the block is replaced not doubled, the manifests are not re-formatted", (t) => {
  const root = checkout();
  const tree = privateTree();
  cleanup(t, root, tree);
  assert.equal(invoke(root, ["on", tree]).status, 0);
  const first = envOf(root);
  rmSync(join(root, "ledger.jsonl"));
  const second = invoke(root, ["on", tree]);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(
    second.ran.map((step) => step.label),
    ["build", "pack", "install", "build-core", "fresh"],
  );
  assert.equal(envOf(root), first);
  for (const manifest of APP_MANIFESTS) {
    const text = readFileSync(join(root, manifest), "utf8");
    assert.equal(text.split("@matchwire/ee").length - 1, 1, `${manifest} names the package once`);
  }
});

test("on: a failing step stops there with its exit code; the block is not written", (t) => {
  const root = checkout();
  const tree = privateTree();
  cleanup(t, root, tree);
  const result = invoke(root, ["on", tree], { exits: { install: 7 } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /install exited 7/);
  assert.deepEqual(
    result.ran.map((step) => step.label),
    ["build", "pack", "format", "install"],
  );
  assert.equal(envOf(root), ENV_TEXT);
});

// --- (e) off ------------------------------------------------------------------

test("(e) off: removes the lines, the block and .ee-dev/, reinstalls, and is green when the four files match HEAD", (t) => {
  const root = checkout();
  const tree = privateTree();
  cleanup(t, root, tree);
  assert.equal(invoke(root, ["on", tree]).status, 0);
  rmSync(join(root, "ledger.jsonl"));
  const result = invoke(root, ["off"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.ran.map((step) => step.label),
    ["format", "install"],
  );
  assert.equal(envOf(root), ENV_TEXT);
  assert.ok(!existsSync(join(root, ".ee-dev")));
  assertUntouched(root);
});

test("(e) off: a residue it did not make is named and left alone, exit 1", (t) => {
  const root = checkout();
  const tree = privateTree();
  cleanup(t, root, tree);
  assert.equal(invoke(root, ["on", tree]).status, 0);
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n  - packages/*\n");
  const result = invoke(root, ["off"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pnpm-workspace\.yaml/);
  assert.equal(
    readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
    "packages:\n  - apps/*\n  - packages/*\n",
  );
  assert.ok(!existsSync(join(root, ".ee-dev")), "the disconnect itself still completed");
});

test("off: runs without a marker — the half-done `on` and the community checkout both come out clean", (t) => {
  const root = checkout();
  cleanup(t, root);
  const result = invoke(root, ["off"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.ran.map((step) => step.label),
    ["install"],
  );
  assert.equal(envOf(root), ENV_TEXT);
});

// --- the block helpers --------------------------------------------------------

test("the .env block: withEnvBlock appends it and replaces the one already there, and the stripEnvBlock exported here takes it out", () => {
  const withBlock = withEnvBlock("A=1", "/root");
  assert.equal(
    withBlock,
    `A=1\n${ENV_BLOCK_START}\nMW_EE_MODULE=/root/apps/backend/node_modules/@matchwire/ee/dist/index.js\nMW_EE_WEB_MODULE=/root/apps/web/node_modules/@matchwire/ee/web/index.mjs\n${ENV_BLOCK_END}\n`,
  );
  // The private tree's `core-checkout` imports `stripEnvBlock` from this
  // module by path, so the name stays exported here.
  assert.deepEqual(stripEnvBlock(withBlock), { text: "A=1\n", hadBlock: true });
  assert.equal(
    withEnvBlock(`B=2\n${withBlock}C=3\n`, "/root"),
    `B=2\nA=1\nC=3\n${envBlockOf("/root")}\n`,
  );
});

function envBlockOf(root) {
  return `${ENV_BLOCK_START}\nMW_EE_MODULE=${root}/apps/backend/node_modules/@matchwire/ee/dist/index.js\nMW_EE_WEB_MODULE=${root}/apps/web/node_modules/@matchwire/ee/web/index.mjs\n${ENV_BLOCK_END}`;
}

// --- the gate agrees with the connection ---------------------------------------

test("the line ee-dev writes is exactly what check-ee-not-pinned reds, under the package's name or an alias", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ee-dev-gate-"));
  cleanup(t, root);
  write(
    root,
    "apps/web/package.json",
    JSON.stringify(withEeDependency({ name: "@matchwire/web" })),
  );
  const named = checkEeNotPinned(root, workingTreeReader(root));
  assert.deepEqual(
    named.map((f) => [f.file, f.where, f.key]),
    [["apps/web/package.json", "dependencies", "@matchwire/ee"]],
  );
  write(
    root,
    "apps/web/package.json",
    JSON.stringify({ name: "@matchwire/web", dependencies: { ee: EE_FILE_SPECIFIER } }),
  );
  assert.equal(
    checkEeNotPinned(root, workingTreeReader(root)).length,
    1,
    "the same specifier under an alias is red too",
  );
});
