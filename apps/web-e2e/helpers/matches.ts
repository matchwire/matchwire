import type { AnyDb } from "@matchwire/db";
import { type MatchOwner, recomputeMatchesForOwner } from "@matchwire/rag";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { pinnedDatabaseUrl } from "./db";

/**
 * Every owner that has chunks AND still has its row — `chunks.owner_id` has
 * no FK (two possible targets), and the serial suite's raw-SQL fixtures
 * delete owner rows without their chunks (an organization's jobs, whole
 * organizations), so a bare walk of `chunks` meets a job the engine refuses
 * to write a table for ("job … does not exist", by design). Persons and jobs
 * in `(owner_type, owner_id)` order, the same order the `@matchwire/rag/testing`
 * harness walks its fixture-owned integration databases in.
 */
const EXISTING_OWNERS_WITH_CHUNKS_SQL = `
  SELECT DISTINCT c.owner_type, c.owner_id
  FROM chunks c
  WHERE (c.owner_type = 'person' AND EXISTS (SELECT 1 FROM persons p WHERE p.id = c.owner_id))
     OR (c.owner_type = 'job' AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = c.owner_id))
  ORDER BY c.owner_type, c.owner_id`;

/**
 * Warm `match_rankings` for every existing owner that has chunks on the e2e
 * database — the same real precompute engine the worker runs (ADR-0072), one
 * owner at a time, any failure propagated (never swallowed: a silent success
 * would leave a spec reading an empty table). The match band reads
 * the STORED ranking, so a spec that inserts chunks and then expects a
 * match calls this once between the two; the worker's own trigger is not
 * running under Playwright.
 */
export async function warmMatches(): Promise<{ owners: number; rows: number }> {
  const pool = new Pool({ connectionString: pinnedDatabaseUrl() });
  try {
    const owners = (
      await pool.query<{ owner_type: MatchOwner["ownerType"]; owner_id: string }>(
        EXISTING_OWNERS_WITH_CHUNKS_SQL,
      )
    ).rows;
    // The engine's choke verbs carry their own table imports; no schema map needed.
    const db = drizzle(pool) as AnyDb;
    let rows = 0;
    for (const owner of owners) {
      const result = await recomputeMatchesForOwner(db, {
        ownerType: owner.owner_type,
        ownerId: owner.owner_id,
      });
      rows += result.rows;
    }
    return { owners: owners.length, rows };
  } finally {
    await pool.end();
  }
}
