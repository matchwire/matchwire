import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TURBO_ARGS } from "./dev.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const backendPackageJson = JSON.parse(
  readFileSync(join(REPO_ROOT, "apps/backend/package.json"), "utf8"),
);
// turbo.json is JSONC — strip line comments before parsing.
const turboJson = JSON.parse(
  readFileSync(join(REPO_ROOT, "turbo.json"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
);

function turboDryRun(args) {
  const result = spawnSync(join(REPO_ROOT, "node_modules/.bin/turbo"), [...args, "--dry=json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `turbo --dry=json failed:\n${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

test("root dev orders library builds and keeps the apps and worker under the concurrency ceiling", () => {
  // Only run supports dry runs. Keep watch's task selection and omit its cache flag.
  const args = TURBO_ARGS.slice(1).filter((arg) => arg !== "--experimental-write-cache");
  const dryRun = turboDryRun(["run", ...args]);
  assert.equal(dryRun.envMode, "loose");

  // Turbo includes phantom tasks for packages without the requested script.
  const runnable = (task) => task.command !== "<NONEXISTENT>";
  const commands = dryRun.tasks.filter(runnable);
  // Watch includes downstream packages after edits. An app filter alone can
  // then start a second writer in an intermediate library such as MCP.
  const afterEdit = turboDryRun(["run", ...args, "--filter=...^@matchwire/jobs"]);
  for (const task of [...commands, ...afterEdit.tasks.filter(runnable)]) {
    if (task.directory.startsWith("packages/")) {
      assert.equal(task.task, "build", `unexpected library writer: ${task.taskId}`);
    }
  }
  const tasks = new Map(commands.map((task) => [task.taskId, task]));
  const db = tasks.get("@matchwire/db#build");
  const rag = tasks.get("@matchwire/rag#build");
  const jobs = tasks.get("@matchwire/jobs#build");
  assert.ok(db && rag?.dependencies.includes(db.taskId), "RAG must wait for DB");
  assert.ok(rag && jobs?.dependencies.includes(rag.taskId), "jobs must wait for RAG");

  const workerTask = tasks.get("@matchwire/backend#dev:worker");
  assert.ok(workerTask, "Graphile Worker missing from turbo dry run");
  assert.equal(workerTask.command, backendPackageJson.scripts["dev:worker"]);
  assert.equal(workerTask.resolvedTaskDefinition?.persistent, true);

  const persistent = commands.filter((task) => task.resolvedTaskDefinition?.persistent);
  assert.deepEqual(persistent.map((task) => task.taskId).sort(), [
    "@matchwire/backend#dev",
    "@matchwire/backend#dev:worker",
    "@matchwire/docs#dev",
    "@matchwire/web#dev",
  ]);
  for (const task of persistent) {
    if (task.dependencies.length) {
      assert.ok(
        task.resolvedTaskDefinition.interruptible,
        `${task.taskId} must stop before rebuilds`,
      );
    }
  }
  const persistentCount = persistent.length;
  const concurrency = Number(turboJson.concurrency);
  assert.ok(
    Number.isInteger(concurrency) && concurrency > 0,
    `turbo.json concurrency must be a positive integer, got: ${turboJson.concurrency}`,
  );
  assert.ok(persistentCount > 0, "expected at least one persistent task in the dev fan-out");
  assert.ok(
    persistentCount < concurrency,
    `persistent dev tasks (${persistentCount}) must stay strictly below turbo concurrency (${concurrency}) or Turbo refuses to start`,
  );
});

test("backend dev:worker keeps the same repo-root .env contract as its dev script", () => {
  const { dev, "dev:worker": devWorker } = backendPackageJson.scripts;
  const envFlag = "--env-file-if-exists=../../.env";
  assert.ok(
    dev.includes(envFlag) && devWorker.includes(envFlag),
    `backend dev (${dev}) and dev:worker (${devWorker}) must share the ${envFlag} contract`,
  );
});
