import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkPreconditions,
  dependencyClosure,
  formatViolations,
  readWorkspacePackages,
} from "./check-int-preconditions.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-int-preconditions.mjs");

// --- fixture repo -------------------------------------------------------------

const fixtures = [];
after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

/** Stamp a file's mtime; seconds since epoch keeps the ordering unambiguous. */
function touch(path, seconds) {
  utimesSync(path, seconds, seconds);
}

/**
 * A miniature workspace: `consumer` depends on `lib-a`, which depends on
 * `lib-b`; every package is built (dist entry point + build script + src).
 * Mtimes are explicit so "dist newer than src" never rides on wall-clock luck.
 */
function makeFixture({ consumerDistStale = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "integration-preconditions-"));
  fixtures.push(root);
  write(
    join(root, "pnpm-workspace.yaml"),
    'packages:\n  - "apps/*"\n  - "packages/*"\n\ncatalog:\n',
  );

  const pkg = (dir, name, deps) => {
    write(
      join(root, dir, "package.json"),
      JSON.stringify({
        name,
        main: "./dist/index.js",
        exports: { ".": "./dist/index.js" },
        scripts: { build: "tsup" },
        dependencies: deps,
      }),
    );
    write(join(root, dir, "src", "index.ts"), "export const x = 1;\n");
    write(join(root, dir, "dist", "index.js"), "export const x = 1;\n");
    touch(join(root, dir, "src", "index.ts"), 1000);
    touch(join(root, dir, "dist", "index.js"), 2000);
  };

  pkg("packages/lib-b", "@fx/lib-b", {});
  pkg("packages/lib-a", "@fx/lib-a", { "@fx/lib-b": "workspace:*" });
  pkg("apps/consumer", "@fx/consumer", { "@fx/lib-a": "workspace:*" });
  // The lane runs its OWN package from src, so its dist is allowed to rot.
  if (consumerDistStale) touch(join(root, "apps/consumer", "dist", "index.js"), 500);
  return root;
}

const staleDist = (root, dir) => touch(join(root, dir, "dist", "index.js"), 500);

// --- R1: staleness detection ---------------------------------------------------

describe("checkPreconditions", () => {
  test("passes when every dependency's dist is newer than its src", () => {
    assert.deepEqual(checkPreconditions(makeFixture(), "@fx/consumer"), []);
  });

  test("flags a missing dist, naming the package", () => {
    const root = makeFixture();
    rmSync(join(root, "packages/lib-a", "dist"), { recursive: true });
    const violations = checkPreconditions(root, "@fx/consumer");
    assert.deepEqual(
      violations.map((v) => [v.package, v.reason]),
      [["@fx/lib-a", "missing"]],
    );
  });

  test("flags a dist that exists but is older than src", () => {
    const root = makeFixture();
    staleDist(root, "packages/lib-a");
    const violations = checkPreconditions(root, "@fx/consumer");
    assert.deepEqual(
      violations.map((v) => [v.package, v.reason]),
      [["@fx/lib-a", "stale"]],
    );
  });

  test("lists ALL offending packages, not just the first", () => {
    const root = makeFixture();
    staleDist(root, "packages/lib-a");
    rmSync(join(root, "packages/lib-b", "dist"), { recursive: true });
    assert.deepEqual(
      checkPreconditions(root, "@fx/consumer").map((v) => v.package),
      ["@fx/lib-a", "@fx/lib-b"],
    );
  });

  test("never flags the package under test itself", () => {
    const root = makeFixture({ consumerDistStale: true });
    assert.deepEqual(checkPreconditions(root, "@fx/consumer"), []);
    // …and the same stale dist IS a violation for a lane that consumes it.
    write(
      join(root, "packages/lib-a", "package.json"),
      JSON.stringify({
        name: "@fx/lib-a",
        main: "./dist/index.js",
        scripts: { build: "tsup" },
        dependencies: { "@fx/consumer": "workspace:*" },
      }),
    );
    assert.deepEqual(
      checkPreconditions(root, "@fx/lib-a").map((v) => v.package),
      ["@fx/consumer"],
    );
  });

  test("ignores test sources, which never reach dist", () => {
    const root = makeFixture();
    write(join(root, "packages/lib-a", "src", "thing.integration.test.ts"), "//\n");
    touch(join(root, "packages/lib-a", "src", "thing.integration.test.ts"), 9000);
    assert.deepEqual(checkPreconditions(root, "@fx/consumer"), []);
  });

  test("covers transitive dependencies", () => {
    const root = makeFixture();
    assert.deepEqual(dependencyClosure("@fx/consumer", readWorkspacePackages(root)), [
      "@fx/lib-a",
      "@fx/lib-b",
    ]);
  });
});

test("the failure message names the package and the rebuild command", () => {
  const message = formatViolations("@matchwire/web", [
    { package: "@matchwire/db", reason: "stale", src: 2e12, dist: 1e12 },
  ]);
  assert.match(message, /@matchwire\/db/);
  assert.match(message, /pnpm turbo run build --filter=@matchwire\/web\^\.\.\./);
  assert.match(message, /MW_SKIP_INT_PRECHECK=1/);
});

// After a rebase turbo answers the plain build from its cache and
// leaves dist as old as it was, so the message also names the build that works.
test("a stale dist adds the build without the cache, for the lanes and for mutate; a missing one alone does not", () => {
  const plain = "  pnpm turbo run build --filter=@matchwire/web^...";
  const forced = "  pnpm turbo run build --filter=@matchwire/web^... --force";
  const stale = { package: "@matchwire/db", reason: "stale", src: 2e12, dist: 1e12 };
  const missing = { package: "@matchwire/schema", reason: "missing", src: 2e12, dist: null };
  for (const purpose of ["integration", "mutate"]) {
    assert.ok(
      formatViolations("@matchwire/web", [stale], { purpose }).split("\n").includes(forced),
    );
    assert.ok(
      formatViolations("@matchwire/web", [missing, stale], { purpose })
        .split("\n")
        .includes(forced),
    );
    assert.ok(!formatViolations("@matchwire/web", [missing], { purpose }).includes("--force"));
    // The plain build stays its own line: it is the only command a missing dist gets.
    for (const violations of [[missing], [stale]]) {
      assert.ok(
        formatViolations("@matchwire/web", violations, { purpose }).split("\n").includes(plain),
      );
    }
  }
  assert.match(
    formatViolations("@matchwire/web", [stale], { purpose: "mutate" }),
    /turbo run mutate --filter=@matchwire\/web` runs this build before it mutates, from turbo's cache/,
  );
});

// --- R1: the CLI contract (exit codes + escape hatch) --------------------------

/** Run the gate as the `test:int` scripts do: cwd = the package directory. */
function runCli(root, env = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: join(root, "apps/consumer"),
    encoding: "utf8",
    env: { ...process.env, MW_SKIP_INT_PRECHECK: "", MW_INT_PRECHECK_ROOT: root, ...env },
  });
}

describe("CLI", () => {
  test("exits non-zero and prints the offender when a dependency is stale", () => {
    const root = makeFixture();
    staleDist(root, "packages/lib-a");
    const result = runCli(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /@fx\/lib-a/);
    assert.match(result.stderr, /pnpm turbo run build --filter=@fx\/consumer\^\.\.\./);
  });

  test("exits 0 when everything is fresh", () => {
    assert.equal(runCli(makeFixture()).status, 0);
  });

  test("MW_SKIP_INT_PRECHECK=1 exits 0 despite violations", () => {
    const root = makeFixture();
    staleDist(root, "packages/lib-a");
    const result = runCli(root, { MW_SKIP_INT_PRECHECK: "1" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});

// --- the repo-side wiring -------------------------------------------------------

const INT_LANES = [
  "packages/db",
  "packages/rag",
  "packages/jobs",
  "packages/mcp",
  "apps/backend",
  "apps/web",
];

test("every integration lane's test:int runs the precondition gate first", () => {
  for (const dir of INT_LANES) {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, dir, "package.json"), "utf8"));
    assert.match(
      manifest.scripts["test:int"],
      /^node \.\.\/\.\.\/scripts\/check-int-preconditions\.mjs && /,
      `${dir}'s test:int must start with the precondition gate`,
    );
  }
});
