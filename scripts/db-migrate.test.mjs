// Acceptance tests for db-migrate.mjs — the root `pnpm db:migrate`'s two arms
// over fixture trees, driven end-to-end through the MW_DB_MIGRATE_ROOT and
// MW_DB_MIGRATE_RUN seams: the fake runner records every arm it is handed and
// exits with the code the test chose, so the test reads order, exclusivity and
// the fail-stop from a ledger rather than from a real database.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./db-migrate.mjs", import.meta.url));
const { DB_DIST_REMEDY, plan } = await import("./db-migrate.mjs");

/** The fake runner: appends `{arm, command}` to the ledger, exits per MW_FAKE_EXIT_<ARM>. */
const FAKE_RUNNER = `
const [arm, ...command] = process.argv.slice(2);
require("node:fs").appendFileSync(process.env.MW_FAKE_LEDGER, JSON.stringify({ arm, command }) + "\\n");
process.exit(Number(process.env["MW_FAKE_EXIT_" + arm.toUpperCase().replace(/-/g, "_")] ?? 0));
`;

/**
 * A fixture tree: `apps/backend` always; `installedEe` adds a resolvable
 * `@matchwire/ee` with a `./migrate` entrance under the backend's
 * node_modules; `dbDist` adds `packages/db/dist/index.js`.
 */
function fixture({ installedEe = false, dbDist = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "db-migrate-"));
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  write("apps/backend/package.json", '{ "name": "@matchwire/backend", "type": "module" }\n');
  if (installedEe) {
    write(
      "apps/backend/node_modules/@matchwire/ee/package.json",
      JSON.stringify({
        name: "@matchwire/ee",
        type: "module",
        exports: { ".": "./dist/index.js", "./migrate": { import: "./dist/migrate.js" } },
      }),
    );
    write("apps/backend/node_modules/@matchwire/ee/dist/index.js", "export {};\n");
    write("apps/backend/node_modules/@matchwire/ee/dist/migrate.js", "export {};\n");
  }
  if (dbDist) write("packages/db/dist/index.js", "export {};\n");
  write("fake-runner.cjs", FAKE_RUNNER);
  return root;
}

function invoke(root, { args = [], exits = {} } = {}) {
  const ledger = join(root, "ledger.jsonl");
  const env = {
    ...process.env,
    MW_DB_MIGRATE_ROOT: root,
    MW_DB_MIGRATE_RUN: join(root, "fake-runner.cjs"),
    MW_FAKE_LEDGER: ledger,
  };
  for (const [arm, code] of Object.entries(exits)) {
    env[`MW_FAKE_EXIT_${arm.toUpperCase().replace(/-/g, "_")}`] = String(code);
  }
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
  const ran = existsSync(ledger)
    ? readFileSync(ledger, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  return { ...result, ran };
}

const cleanup = (t, root) => t.after(() => rmSync(root, { recursive: true, force: true }));

test("(a) no EE anywhere: the core journal alone", (t) => {
  const root = fixture();
  cleanup(t, root);
  const result = invoke(root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.ran.map((step) => step.arm),
    ["core"],
  );
  assert.deepEqual(result.ran[0].command, ["pnpm", "--filter", "@matchwire/db", "db:migrate"]);
});

test("(b) an installed @matchwire/ee with its migrate entrance runs after core, from apps/backend", (t) => {
  const root = fixture({ installedEe: true, dbDist: true });
  cleanup(t, root);
  const result = invoke(root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.ran.map((step) => step.arm),
    ["core", "ee-installed"],
  );
  const [, ee] = result.ran;
  assert.equal(ee.command[0], process.execPath);
  assert.match(ee.command.at(-1), /migrateEe\(getDb\(\)\)[\s\S]*closeDb\(\)/);
  assert.equal(plan(root)[1].cwd, join(root, "apps", "backend"));
});

test("(c) an installed EE without @matchwire/db's dist stops after core and names the build", (t) => {
  const root = fixture({ installedEe: true });
  cleanup(t, root);
  const result = invoke(root);
  assert.equal(result.status, 1);
  assert.deepEqual(
    result.ran.map((step) => step.arm),
    ["core"],
  );
  assert.ok(result.stderr.includes(DB_DIST_REMEDY), result.stderr);
  assert.match(result.stderr, /packages\/db\/dist\/index\.js/);
});

test("(d) a red core ends the run with its code; no later arm runs", (t) => {
  const root = fixture({ installedEe: true, dbDist: true });
  cleanup(t, root);
  const result = invoke(root, { exits: { core: 3 } });
  assert.equal(result.status, 3);
  assert.deepEqual(
    result.ran.map((step) => step.arm),
    ["core"],
  );
});

test("--plan lists the arms without running anything, each naming its journal", (t) => {
  const root = fixture({ installedEe: true, dbDist: true });
  cleanup(t, root);
  const result = invoke(root, { args: ["--plan"] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.ran, []);
  const { arms } = JSON.parse(result.stdout);
  assert.deepEqual(
    arms.map((step) => [step.arm, step.journal]),
    [
      ["core", "@matchwire/db"],
      ["ee-installed", "@matchwire/ee"],
    ],
  );
});

test("an unknown argument is a usage error", (t) => {
  const root = fixture();
  cleanup(t, root);
  assert.equal(invoke(root, { args: ["--dry-run"] }).status, 2);
});
