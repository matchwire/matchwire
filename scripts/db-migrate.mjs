// The root `pnpm db:migrate` — every deploy path's one migrate command
// (`railway:predeploy`, docker/compose.yaml's `migrate`, deploy-prod.yml's
// rc-verify and migrate jobs) and `just migrate`'s body.
//
// Two arms, in order, each reporting one line:
//   core          `pnpm --filter @matchwire/db db:migrate` — the package's
//                 own migrate script (drizzle-orm's migrator, reporting the
//                 state before and the failing statement after) over the core
//                 journal. A red here ends the run with its code; the EE
//                 journal's hand-written foreign keys point at core tables.
//   ee-installed  `@matchwire/ee/migrate` resolved from `apps/backend` — the
//                 shape a tarball-installed EE takes locally (`just ee-dev`)
//                 and the production backend image takes. Runs the bin's body
//                 (`migrateEe(getDb())`, then `closeDb()`) on the host's own
//                 pool, which needs `@matchwire/db`'s dist. The EE journal
//                 reaches a database only this way: the public tree carries no
//                 EE package, so there is no workspace journal to apply.
//
// `--plan` prints the arms as JSON without running anything (the journals
// test reads it against the drizzle journals it walks). `MW_DB_MIGRATE_RUN`
// is the test-only runner seam (the `MW_*_CHECK_ROOT` shape): every arm's
// command is handed to that script instead of executed, with the arm's name
// first. `MW_DB_MIGRATE_ROOT` points the walk at a fixture tree.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT =
  process.env.MW_DB_MIGRATE_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/** The dist the EE arm's `getDb()` imports; absent until the package is built. */
const dbDist = (root) => join(root, "packages", "db", "dist", "index.js");

/** What the human sees when the EE arm cannot import the core package. */
export const DB_DIST_REMEDY = "pnpm exec turbo run build --filter=@matchwire/db";

/** The bin's body, run from `apps/backend` so both packages resolve as the backend sees them. */
const EE_MIGRATE_BODY = [
  'import { closeDb, getDb } from "@matchwire/db";',
  'import { migrateEe } from "@matchwire/ee/migrate";',
  "try { await migrateEe(getDb()); } finally { await closeDb(); }",
].join("\n");

/**
 * Whether `@matchwire/ee/migrate` resolves from `apps/backend`. A child node
 * with that cwd asks `import.meta.resolve`: the package's `./migrate` entrance
 * carries only `import` and `types` conditions, which a CJS `require.resolve`
 * cannot see, and the backend's node_modules is the only base that matters.
 */
export function installedEeResolves(root = REPO_ROOT) {
  const backendDir = join(root, "apps", "backend");
  if (!existsSync(backendDir)) return false;
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'import.meta.resolve("@matchwire/ee/migrate")'],
    { cwd: backendDir, encoding: "utf8" },
  );
  return probe.status === 0;
}

/**
 * The arms this tree runs, in order. Pure over the tree's shape: `plan()` is
 * what `--plan` prints and what `run()` executes.
 */
export function plan(root = REPO_ROOT) {
  const arms = [
    {
      arm: "core",
      journal: "@matchwire/db",
      cwd: root,
      command: ["pnpm", "--filter", "@matchwire/db", "db:migrate"],
    },
  ];
  if (installedEeResolves(root)) {
    arms.push({
      arm: "ee-installed",
      journal: "@matchwire/ee",
      cwd: join(root, "apps", "backend"),
      command: [process.execPath, "--input-type=module", "-e", EE_MIGRATE_BODY],
    });
  }
  return arms;
}

function describe(step) {
  const shown = step.command.map((part) => (part.includes("\n") ? "<ee migrate body>" : part));
  return `${step.arm}: ${shown.join(" ")}`;
}

function execute(step) {
  const runner = process.env.MW_DB_MIGRATE_RUN;
  const [file, ...args] = runner
    ? [process.execPath, runner, step.arm, ...step.command]
    : step.command;
  const child = spawnSync(file, args, { cwd: step.cwd, stdio: "inherit" });
  if (child.error) {
    process.stderr.write(`db-migrate: ${step.arm} could not start — ${child.error.message}\n`);
    return 1;
  }
  return child.status ?? 1;
}

export function run(root = REPO_ROOT) {
  for (const step of plan(root)) {
    if (step.arm === "ee-installed" && !existsSync(dbDist(root))) {
      process.stderr.write(
        `db-migrate: ee-installed needs @matchwire/db's dist (packages/db/dist/index.js is missing) — run \`${DB_DIST_REMEDY}\` and migrate again; the core journal is already applied\n`,
      );
      return 1;
    }
    process.stdout.write(`db-migrate: ${describe(step)}\n`);
    const status = execute(step);
    process.stdout.write(`db-migrate: ${step.arm} exit ${status}\n`);
    if (status !== 0) return status;
  }
  return 0;
}

function main(argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--plan")) {
    process.stderr.write("usage: node scripts/db-migrate.mjs [--plan]\n");
    return 2;
  }
  if (argv[0] === "--plan") {
    process.stdout.write(`${JSON.stringify({ arms: plan() }, null, 2)}\n`);
    return 0;
  }
  return run();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
