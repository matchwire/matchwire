// Drift guard for the builds' turbo env declarations. (i) static: the docs
// build's one variable, the operator's legal name (docs/decisions/0244), is
// declared in apps/docs/turbo.json and handed to the static generation by the
// Dockerfile's build stage as a build argument. (ii) resolved: VITE_* /
// MW_SENTRY_SOURCEMAPS / RAILWAY_ENVIRONMENT_NAME / MW_EE_WEB_MODULE (and the
// origin pins), declared on `build.env` in apps/web/turbo.json, reach
// @matchwire/web#build after config resolution (`turbo run build --dry=json`);
// (iii) hash: an env value change moves @matchwire/web#build's task hash and
// does NOT move an env-independent package's (@matchwire/schema#build).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./mutation-affected.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_TURBO_JSON = join(REPO_ROOT, "apps/docs/turbo.json");
const DOCS_DOCKERFILE = join(REPO_ROOT, "apps/docs/Dockerfile");
const DOCS_BUILD_ENV = "MW_OFFICIAL_LEGAL_NAME";
const REQUIRED_ENV = [
  "VITE_*",
  "MW_SENTRY_SOURCEMAPS",
  "RAILWAY_ENVIRONMENT_NAME",
  "BETTER_AUTH_URL",
  "MW_PUBLIC_WEB_URL",
  "RAILWAY_PUBLIC_DOMAIN",
  "MW_EE_WEB_MODULE",
];

// --- (i) static declaration ---------------------------------------------------

test("apps/docs/turbo.json extends the root and declares the legal name on build.env; the Dockerfile's build stage receives it", () => {
  const config = parseJsonc(readFileSync(DOCS_TURBO_JSON, "utf8"));
  assert.deepEqual(config.extends, ["//"], "must extend the root config");
  const env = config.tasks?.build?.env;
  assert.ok(Array.isArray(env), "tasks.build.env must be declared");
  assert.ok(env.includes(DOCS_BUILD_ENV), `tasks.build.env must include ${DOCS_BUILD_ENV}`);
  // The pages are generated statically, so the variable has to exist where
  // `next build` runs: the build stage, before the runner stage begins.
  const dockerfile = readFileSync(DOCS_DOCKERFILE, "utf8");
  const buildStage = dockerfile.slice(
    dockerfile.indexOf("FROM base AS build"),
    dockerfile.indexOf("FROM base AS runner"),
  );
  assert.ok(
    buildStage.length > 0,
    "the Dockerfile must have a build stage before the runner stage",
  );
  const lines = buildStage.split("\n").map((line) => line.trim());
  assert.ok(
    lines.includes(`ARG ${DOCS_BUILD_ENV}`),
    `the build stage must declare ARG ${DOCS_BUILD_ENV}`,
  );
  assert.ok(
    lines.includes(`ENV ${DOCS_BUILD_ENV}=$${DOCS_BUILD_ENV}`),
    `the build stage must hand ARG ${DOCS_BUILD_ENV} to the build as ENV`,
  );
  assert.ok(
    lines.indexOf(`ARG ${DOCS_BUILD_ENV}`) <
      lines.findIndex((line) => line.includes("turbo run build")),
    "the ARG must precede the build command",
  );
});

// --- (ii)+(iii) resolved config and hash sensitivity --------------------------

/** One `turbo run build --dry=json` over web+schema; returns tasks by taskId. */
function dryRun(envOverrides = {}) {
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "turbo",
      "run",
      "build",
      "--dry=json",
      "--filter=@matchwire/web",
      "--filter=@matchwire/schema",
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1", ...envOverrides },
    },
  );
  assert.equal(result.status, 0, `turbo dry run failed: ${result.stderr}`);
  const tasks = new Map(JSON.parse(result.stdout).tasks.map((task) => [task.taskId, task]));
  return tasks;
}

test("dry-run: declaration resolves onto @matchwire/web#build only; env change moves only its hash", () => {
  const runA = dryRun({ MW_SENTRY_SOURCEMAPS: "test-drift-guard-a" });
  const runB = dryRun({ MW_SENTRY_SOURCEMAPS: "test-drift-guard-b" });

  const webA = runA.get("@matchwire/web#build");
  const schemaA = runA.get("@matchwire/schema#build");
  assert.ok(webA && schemaA, "dry run must contain web and schema build tasks");

  // (ii) The resolved task definition carries the declaration.
  for (const name of REQUIRED_ENV) {
    assert.ok(
      webA.resolvedTaskDefinition.env.includes(name),
      `resolved @matchwire/web#build env must include ${name}`,
    );
  }
  assert.deepEqual(
    schemaA.resolvedTaskDefinition.env,
    [],
    "env-independent packages must not inherit the declaration",
  );

  // (iii) Hash sensitivity: the env value moves web's hash, not schema's.
  const webB = runB.get("@matchwire/web#build");
  const schemaB = runB.get("@matchwire/schema#build");
  assert.notEqual(
    webA.hash,
    webB.hash,
    "@matchwire/web#build hash must change when MW_SENTRY_SOURCEMAPS changes",
  );
  assert.equal(
    schemaA.hash,
    schemaB.hash,
    "@matchwire/schema#build hash must not change when MW_SENTRY_SOURCEMAPS changes",
  );
});
