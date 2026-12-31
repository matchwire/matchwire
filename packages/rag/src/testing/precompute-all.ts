import { type AnyDb, chunks as chunksTable } from "@matchwire/db";
import { asc } from "drizzle-orm";
import { type MatchPrecomputeDeps, recomputeMatchesForOwner } from "../match-precompute";

/**
 * Recompute after seeding integration fixtures. Process owners in a stable order with the
 * production ranking function. Owners without chunks keep their previous rankings.
 */
export async function precomputeAllForTest(
  db: AnyDb,
  deps: MatchPrecomputeDeps = {},
): Promise<{ owners: number; rows: number }> {
  const owners = await db
    .selectDistinct({ ownerType: chunksTable.ownerType, ownerId: chunksTable.ownerId })
    .from(chunksTable)
    .orderBy(asc(chunksTable.ownerType), asc(chunksTable.ownerId));
  let rowCount = 0;
  for (const owner of owners) {
    rowCount += (await recomputeMatchesForOwner(db, owner, deps)).rows;
  }
  return { owners: owners.length, rows: rowCount };
}
