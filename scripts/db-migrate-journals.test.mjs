import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
const compose = readFileSync(join(REPO_ROOT, "docker", "compose.yaml"), "utf8");
// Prod runs no pre-deploy container migrate (ADR-0035): this workflow is the
// only thing that applies prod's journals — once against the release gate's
// ephemeral database (rc-verify) and once against prod (migrate). Read through
// the YAML parser, not by line or step name: only the `run:` bodies are pinned.
const deployProd = parseYaml(
  readFileSync(join(REPO_ROOT, ".github", "workflows", "deploy-prod.yml"), "utf8"),
);

function composeService(name) {
  const marker = `\n  ${name}:\n`;
  const start = compose.indexOf(marker);
  assert.notEqual(start, -1, `${name} service not found`);
  const rest = compose.slice(start + marker.length);
  const next = rest.search(/\n {2}[a-z0-9][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

/** Workspace packages that own a drizzle journal — one migrate run each. */
function journalPackages() {
  const packagesDir = join(REPO_ROOT, "packages");
  return readdirSync(packagesDir)
    .filter((entry) => existsSync(join(packagesDir, entry, "drizzle", "meta", "_journal.json")))
    .map((entry) => JSON.parse(readFileSync(join(packagesDir, entry, "package.json"), "utf8")).name)
    .sort();
}

test("the root db:migrate is the script, and its plan covers every drizzle journal in the workspace, core first", () => {
  assert.equal(scripts["db:migrate"], "node scripts/db-migrate.mjs");
  const planned = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", "db-migrate.mjs"), "--plan"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  assert.equal(planned.status, 0, planned.stderr);
  const journals = JSON.parse(planned.stdout).arms.map((arm) => arm.journal);
  // Identity, not a floor. Drizzle's migrator compares one journal against one
  // bookkeeping table, so a package that grows its own journal is invisible to
  // a sibling's migrate: left out here it ships a deploy that never creates its
  // tables, and the failure surfaces only when the first query hits production.
  // A loaded edition module's journal reaches the plan only as the installed
  // module's arm; the public tree carries no workspace EE package.
  assert.deepEqual([...journals].sort(), journalPackages());
  // The core journal runs first — the others' hand-written foreign keys point
  // at tables it creates.
  assert.equal(journals[0], "@matchwire/db");
});

/** `run:` bodies of one workflow job's steps, in order (steps without `run:` skipped). */
function workflowRuns(workflow, jobName) {
  const job = workflow.jobs?.[jobName];
  assert.ok(Array.isArray(job?.steps), `deploy-prod.yml: job ${jobName} not found`);
  return job.steps.map((step) => step.run).filter((run) => typeof run === "string");
}

const RUNS_ROOT_MIGRATE = /(^|\s)pnpm run db:migrate(\s|$)/;

test("every deploy path migrates through that one script", () => {
  assert.match(scripts["railway:predeploy"], /^pnpm run db:migrate &&/);
  assert.match(composeService("migrate"), /\n {4}command: \["pnpm", "run", "db:migrate"\]\n/);

  // Deployment must apply the same migration journal that the image contains.
  for (const jobName of ["rc-verify", "migrate"]) {
    const runs = workflowRuns(deployProd, jobName).filter((run) => RUNS_ROOT_MIGRATE.test(run));
    assert.equal(
      runs.length,
      1,
      `deploy-prod.yml ${jobName}: exactly one step runs the root db:migrate`,
    );
  }
  // The prod migrate keeps its fail-loud guard ahead of the script.
  const [prodMigrate] = workflowRuns(deployProd, "migrate").filter((run) =>
    RUNS_ROOT_MIGRATE.test(run),
  );
  assert.match(
    prodMigrate,
    /PROD_DATABASE_URL is not set[\s\S]*\bexit 1\b[\s\S]*pnpm run db:migrate/,
  );
  // Negative pin over every job: no step bypasses the root script by filtering
  // one package's journal. The order lives in package.json alone (ADR-0132).
  for (const jobName of Object.keys(deployProd.jobs)) {
    for (const run of workflowRuns(deployProd, jobName)) {
      assert.doesNotMatch(
        run,
        /--filter @matchwire\/(db|ee) db:migrate/,
        `deploy-prod.yml ${jobName}: a step migrates one package's journal directly, bypassing the root script`,
      );
    }
  }
});
