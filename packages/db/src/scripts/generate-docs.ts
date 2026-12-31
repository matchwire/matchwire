import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, escapeIdentifier } from "pg";
import { commentSql, commentTarget, extractSchemaComments } from "./schema-comments";

/**
 * Render `docs/db` — the committed schema documentation and ER diagrams
 * (ADR-0166) — with tbls, from the migration chain rather than from whatever
 * a developer's dev database happens to hold.
 *
 *   just db-docs            # regenerate and write
 *   just db-docs --check    # fail if the committed docs are stale (CI's gate)
 *
 * The chain is replayed into a throwaway `mw_docs_<key>` database that is
 * dropped again on the way out, so local and CI render byte-identical output
 * from the same input: the committed migrations, plus the schema module's
 * own prose applied over them as `COMMENT ON`. The key is this checkout's
 * web port, because parallel worktrees share one Postgres and an unkeyed name
 * would let two concurrent runs drop each other's database mid-render (the
 * same collision the test harness keys around).
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..", "..");
const docPath = join(repoRoot, "docs", "db");

// Same fallback as drizzle.config.ts — the migrate step this script drives
// reads that file, so the two must agree on where "no DATABASE_URL" points.
const BASE_URL =
  process.env.DATABASE_URL ?? "postgresql://matchwire:matchwire@localhost:5432/matchwire";

const USAGE = "usage: pnpm --filter @matchwire/db db:docs [-- --check]";

function urlForDatabase(database: string): string {
  const url = new URL(BASE_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

/** This checkout's web port, spawned rather than reimplemented (ADR-0071). */
function checkoutKey(): string {
  return execFileSync("node", [join(repoRoot, "scripts", "dev-ports.mjs"), "web"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
}

async function withAdmin(fn: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ connectionString: urlForDatabase("postgres") });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `cannot reach Postgres at ${new URL(BASE_URL).host} — is local infra up (\`just up\`)?`,
      { cause: error },
    );
  }
  try {
    await fn(client);
  } finally {
    await client.end();
  }
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  execFileSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: "inherit" });
}

/** The one package that owns schema: the migration journal and `src/schema.ts` beside it. */
const dbPackage = join(repoRoot, "packages", "db");

/**
 * Replay the whole chain through the package's own `db:migrate` (the deploy
 * path's migrator), so the docs can only ever describe what a real deployment
 * would get.
 */
function migrateInto(url: string): void {
  run("pnpm", ["run", "db:migrate"], dbPackage, { DATABASE_URL: url });
}

/**
 * Put the schema module's own prose onto the tables and columns it declares,
 * as `COMMENT ON`, before tbls reads the catalog — that is where the rendered
 * "Comment" columns come from (ADR-0166). Drizzle has no comment API, so the
 * statements are derived from the module's source text; nothing is
 * transcribed into `.tbls.yml`, and the module stays the single source.
 *
 * Applied to the throwaway database only: prose is documentation, not schema
 * state, so it is reprojected on every render instead of accreting into the
 * immutable migration chain. A comment naming a table or column the chain
 * does not have is a hard error here — the drift a stale doc would otherwise
 * hide.
 */
async function commentInto(url: string): Promise<void> {
  const comments = extractSchemaComments(join(dbPackage, "src", "schema.ts"));
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const comment of comments) {
      try {
        await client.query(commentSql(comment));
      } catch (error) {
        throw new Error(
          `cannot comment ${commentTarget(comment)} — the schema module documents something the migration chain does not have`,
          { cause: error },
        );
      }
    }
  } finally {
    await client.end();
  }
  console.log(`Applied ${comments.length} comments from the schema module.`);
}

/**
 * tbls connects through lib/pq, which defaults to `sslmode=require` where node
 * postgres defaults to off — so an unqualified local DSN fails with "SSL is not
 * enabled on the server". Spell the mode out, but never overwrite one the
 * caller's own `DATABASE_URL` already carries.
 */
export function dsnForTbls(url: string): string {
  const parsed = new URL(url);
  if (!parsed.searchParams.has("sslmode")) parsed.searchParams.set("sslmode", "disable");
  return parsed.toString();
}

function renderInto(url: string, out: string): void {
  try {
    // --rm-dist so a renamed or newly excluded table leaves no orphan page
    // behind; the directory is generated output in full, never a merge.
    const config = join(repoRoot, ".tbls.yml");
    const args = ["doc", "--force", "--rm-dist", "--config", config, dsnForTbls(url), out];
    run("tbls", args, repoRoot, {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("tbls is not on PATH — run `mise install` (it is pinned in mise.toml)", {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Strip the machine that did the reading out of the machine-readable dump.
 * tbls records the server's own version banner, which carries the build
 * platform ("… on aarch64-unknown-linux-gnu …") — the same schema therefore
 * renders differently on a contributor's laptop and on a CI runner. The docs
 * describe the schema, not the host that read it; the same reason `.tbls.yml`
 * pins the rendered name.
 */
function normalizeSchemaJson(dir: string): void {
  const file = join(dir, "schema.json");
  const { driver: _driver, ...schema } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify(schema, null, 2)}\n`);
}

/** Every file under `dir`, keyed by its path relative to `dir`. */
function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files.set(relative(dir, full).split(sep).join("/"), readFileSync(full, "utf8"));
    }
  };
  try {
    walk(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return files;
}

/**
 * Compare the freshly rendered docs against the committed ones in a temp
 * directory — never by writing into `docs/db` and diffing git state, so the
 * gate reports the same drift locally and in CI (the `llms:check` posture).
 */
export function reportDrift(fresh: Map<string, string>, committed: Map<string, string>): string[] {
  const drift: string[] = [];
  for (const [file, content] of fresh) {
    if (!committed.has(file)) drift.push(`missing: docs/db/${file}`);
    else if (committed.get(file) !== content) drift.push(`stale or hand-edited: docs/db/${file}`);
  }
  for (const file of committed.keys()) {
    if (!fresh.has(file)) drift.push(`no longer generated: docs/db/${file}`);
  }
  return drift.sort();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const checkMode = args.length === 1 && args[0] === "--check";
  if (!checkMode && args.length > 0) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const database = `mw_docs_${checkoutKey()}`;
  const url = urlForDatabase(database);
  // DDL cannot parameterize an identifier; the key comes from a spawned
  // script, so quote rather than trust its shape.
  const quoted = escapeIdentifier(database);

  await withAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${quoted}`);
  });

  const scratch = checkMode ? mkdtempSync(join(tmpdir(), "mw-db-docs-")) : undefined;
  try {
    migrateInto(url);
    await commentInto(url);
    const out = scratch ?? docPath;
    renderInto(url, out);
    normalizeSchemaJson(out);
    if (scratch) {
      const drift = reportDrift(snapshot(scratch), snapshot(docPath));
      if (drift.length > 0) {
        const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
        console.error(`${prefix}docs/db is stale or hand-edited. Run \`just db-docs\` and commit.`);
        for (const line of drift) console.error(`  ${line}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Checked ${snapshot(docPath).size} generated files — in sync with the schema.`);
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    // The scratch database is disposable: dropping it on the way out keeps a
    // developer's cluster free of one database per checkout.
    await withAdmin(async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
    });
  }
}

// Import-safe entry point: the unit test imports the pure helpers above
// without creating a database (the always-run siblings have no such test).
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
