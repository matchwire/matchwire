import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { closeDb, getDb } from "@matchwire/db";
import { sql } from "drizzle-orm";

/**
 * Remove permanently failed jobs (attempts exhausted) that are older than a
 * cutoff, through graphile-worker's own `complete_jobs` — never a DELETE on
 * its private tables. Dry-run by default: it names what it would remove per
 * task and touches nothing until `--execute`. A dead row is a fact about a
 * past misconfiguration (a missing column, an unwired provider); once read,
 * it only hides the live queue behind it.
 *
 *   pnpm --filter @matchwire/jobs queue-prune -- [--older-than-days 7] [--execute]
 */

const USAGE =
  "usage: pnpm --filter @matchwire/jobs queue-prune -- [--older-than-days N] [--execute]\n" +
  "Run on an operator/owner DATABASE_URL (the default).";

export interface PruneCommand {
  olderThanDays: number;
  execute: boolean;
}

export function parsePruneArgs(args: string[]): PruneCommand {
  const { values } = parseArgs({
    args,
    options: { "older-than-days": { type: "string" }, execute: { type: "boolean" } },
  });
  const olderThanDays =
    values["older-than-days"] === undefined ? 7 : Number(values["older-than-days"]);
  if (!Number.isFinite(olderThanDays) || olderThanDays < 0) throw new Error(USAGE);
  return { olderThanDays, execute: values.execute === true };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const log = (line: string) => console.log(`[queue-prune] ${line}`);
  const command = parsePruneArgs(argv);
  const db = getDb();
  try {
    const dead = await db.execute<{ id: string; identifier: string }>(sql`
      SELECT id::text AS id, task_identifier AS identifier FROM graphile_worker.jobs
      WHERE attempts >= max_attempts AND locked_at IS NULL
        AND updated_at < now() - make_interval(days => ${command.olderThanDays}::int)
      ORDER BY id
    `);
    const byTask = new Map<string, number>();
    for (const row of dead.rows) byTask.set(row.identifier, (byTask.get(row.identifier) ?? 0) + 1);
    if (dead.rows.length === 0) {
      log(`nothing permanently failed older than ${command.olderThanDays} day(s)`);
      return;
    }
    for (const [identifier, count] of byTask) log(`${identifier}: ${count}`);
    if (!command.execute) {
      log(`${dead.rows.length} job(s) would be removed — pass --execute to remove them`);
      return;
    }
    const ids = dead.rows.map((row) => BigInt(row.id));
    const removed = await db.execute<{ n: string }>(
      sql`SELECT count(*) AS n FROM graphile_worker.complete_jobs(${sql.raw(`ARRAY[${ids.join(",")}]::bigint[]`)})`,
    );
    log(`removed ${removed.rows[0]?.n ?? 0} job(s)`);
  } finally {
    await closeDb();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
