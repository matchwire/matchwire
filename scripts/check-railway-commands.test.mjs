// Acceptance tests for check-railway-commands.mjs: operator detection across
// every exec'd manifest key, nested (railway/prod/) discovery, and the CLI's
// exit-code / ::error:: contract (driven end-to-end via the
// MW_RAILWAY_CHECK_ROOT fixture seam). The real repo's tracked configs are
// `pnpm railway:check`'s to judge in CI, not this file's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-railway-commands.mjs", import.meta.url));
const { checkRailwayCommands, shellOperatorsIn } = await import("./check-railway-commands.mjs");

/** Build a fixture repo root from `{ "<name>.json": <manifest> }`. */
function fixtureRoot(files) {
  const root = mkdtempSync(join(tmpdir(), "railway-commands-"));
  for (const [name, manifest] of Object.entries(files)) {
    const full = join(root, "railway", name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return root;
}

const preDeploy = (command) => ({ deploy: { preDeployCommand: command } });

// --- operator detection ------------------------------------------------------

test("shellOperatorsIn: reports && as && rather than a bare &", () => {
  assert.deepEqual(shellOperatorsIn("a && b"), ["&&"]);
  assert.deepEqual(shellOperatorsIn("a & b"), ["&"]);
  assert.deepEqual(shellOperatorsIn("a | b || c"), ["|", "||"]);
});

test("shellOperatorsIn: a plain command with flags and paths is clean", () => {
  assert.deepEqual(
    shellOperatorsIn("node --import ./apps/backend/instrument.mjs apps/backend/dist/server.js"),
    [],
  );
  assert.deepEqual(shellOperatorsIn("pnpm --filter @matchwire/db seed-org -- --if-empty"), []);
});

// --- manifest sweep ----------------------------------------------------------

test("checkRailwayCommands: flags a chained preDeploy, passes a single command", () => {
  const chained = fixtureRoot({ "backend.json": preDeploy("pnpm a && pnpm b") });
  const [violation, ...rest] = checkRailwayCommands(chained);
  assert.equal(rest.length, 0);
  assert.deepEqual(
    { file: violation.file, key: violation.key, operators: violation.operators },
    { file: "railway/backend.json", key: "preDeployCommand", operators: ["&&"] },
  );
  rmSync(chained, { recursive: true, force: true });

  const single = fixtureRoot({ "backend.json": preDeploy("pnpm run railway:predeploy") });
  assert.deepEqual(checkRailwayCommands(single), []);
  rmSync(single, { recursive: true, force: true });
});

test("checkRailwayCommands: covers buildCommand and startCommand, and nested dirs", () => {
  const root = fixtureRoot({
    "web.json": { build: { buildCommand: "pnpm build && pnpm bundle" } },
    "prod/worker.json": { deploy: { startCommand: "node worker.js > /tmp/out" } },
  });
  const byFile = Object.fromEntries(checkRailwayCommands(root).map((v) => [v.file, v.key]));
  assert.deepEqual(byFile, {
    "railway/web.json": "buildCommand",
    "railway/prod/worker.json": "startCommand",
  });
  rmSync(root, { recursive: true, force: true });
});

test("checkRailwayCommands: a manifest with no command keys is not a violation", () => {
  const root = fixtureRoot({ "docs.json": { build: { builder: "DOCKERFILE" } } });
  assert.deepEqual(checkRailwayCommands(root), []);
  rmSync(root, { recursive: true, force: true });
});

// --- CLI contract ------------------------------------------------------------

test("CLI: exits 1 with a ::error:: annotation naming the file, 0 when clean", () => {
  const chained = fixtureRoot({ "backend.json": preDeploy("pnpm a && pnpm b") });
  const failed = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, MW_RAILWAY_CHECK_ROOT: chained },
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /::error file=railway\/backend\.json::preDeployCommand/);
  rmSync(chained, { recursive: true, force: true });

  const clean = fixtureRoot({ "backend.json": preDeploy("pnpm run railway:predeploy") });
  const passed = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, MW_RAILWAY_CHECK_ROOT: clean },
  });
  assert.equal(passed.status, 0);
  rmSync(clean, { recursive: true, force: true });
});
