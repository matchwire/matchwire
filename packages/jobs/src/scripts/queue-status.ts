import { pathToFileURL } from "node:url";
import {
  closeDb,
  countStaleEmbeddings,
  EMBEDDING_DIMENSIONS,
  getDb,
  llmSpendByLaneForDay,
  llmSpendForDay,
} from "@matchwire/db";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import { sql } from "drizzle-orm";
import { formatJst, queueSnapshot, scheduleRows } from "./queue-shared";

/**
 * Load the edition before opening the database so the reported schedule matches the
 * worker. Report unknown task IDs separately. A zero count for old embedding models means
 * no rebuild remains.
 */

interface KnownCrontab {
  identifier: string;
  lastExecution: Date | null;
}

/** graphile-worker keeps the last cron fire in a private table; absent (a queue never booted) is reported, not thrown. */
async function knownCrontabs(db: ReturnType<typeof getDb>): Promise<KnownCrontab[] | null> {
  try {
    const result = await db.execute<{ identifier: string; last_execution: Date | null }>(
      sql`SELECT identifier, last_execution FROM graphile_worker._private_known_crontabs ORDER BY identifier`,
    );
    return result.rows.map((row) => ({
      identifier: row.identifier,
      lastExecution: row.last_execution,
    }));
  } catch {
    return null;
  }
}

const pad = (value: string | number, width: number) => String(value).padStart(width);

export async function main({
  log = (line: string) => console.log(line),
}: {
  log?: (line: string) => void;
} = {}): Promise<void> {
  const rows = await scheduleRows();
  const db = getDb();
  try {
    const snapshot = await queueSnapshot(db);
    log("queue (graphile_worker.jobs)");
    if (snapshot.length === 0) log("  empty");
    for (const row of snapshot) {
      log(
        `  ${row.identifier.padEnd(40)} runnable ${pad(row.runnable, 5)}  scheduled ${pad(row.scheduled, 5)}  ` +
          `locked ${pad(row.locked, 3)}  dead ${pad(row.dead, 5)}`,
      );
    }
    const dead = snapshot.reduce((sum, row) => sum + row.dead, 0);
    if (dead > 0) log(`  ${dead} permanently failed job(s) — queue-prune removes them`);

    const fired = await knownCrontabs(db);
    log("crontab (last fire; schedule in JST for daily rows)");
    if (fired === null)
      log("  no crontab state yet (the worker has not booted against this database)");
    const lastFire = (last: Date | null | undefined) =>
      last ? new Date(last).toISOString() : "never";
    for (const row of rows) {
      const last = fired?.find((entry) => entry.identifier === row.identifier)?.lastExecution;
      const when = row.group === "daily" ? formatJst(row.jstMinute) : row.expression;
      log(`  ${row.identifier.padEnd(40)} ${when.padEnd(16)} last ${lastFire(last)}`);
    }
    // graphile-worker keeps every identifier a worker ever scheduled (a row
    // another edition's bundle runs, or one that left the crontab): list them
    // apart rather than drop them.
    for (const entry of fired ?? []) {
      if (rows.some((row) => row.identifier === entry.identifier)) continue;
      log(
        `  not in this edition's schedule: ${entry.identifier} last ${lastFire(entry.lastExecution)}`,
      );
    }

    const now = new Date();
    const spent = await llmSpendForDay(db, now);
    log(`LLM spend day (07:00 JST boundary): ${spent} attempts`);
    for (const row of await llmSpendByLaneForDay(db, now)) {
      log(`  ${row.lane.padEnd(24)} ${pad(row.count, 6)}`);
    }

    const stale = await countStaleEmbeddings(db, {
      model: EMBEDDING_MODEL,
      dims: EMBEDDING_DIMENSIONS,
    });
    log(
      `embeddings: model=${EMBEDDING_MODEL} dims=${EMBEDDING_DIMENSIONS} stale occupations=${stale.occupations} chunks=${stale.chunks}`,
    );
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
