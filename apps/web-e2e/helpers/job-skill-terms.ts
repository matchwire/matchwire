import { rebuildJobSkillTerms } from "@matchwire/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { withDb } from "./db";

/**
 * Stand the public-job skill vocabulary (`job_skill_terms`, ADR-0242) for an
 * e2e world whose jobs were seeded by direct SQL: the recount rides the
 * publish / unpublish / published-save chokes, which a raw `INSERT INTO jobs`
 * never runs, so the search band would otherwise offer no candidates at all.
 * One call to the full walk that `@matchwire/db` owns, never a second writer
 * of that table.
 */
export async function rebuildJobSkillVocabulary(): Promise<{ terms: number }> {
  return await withDb((client) => rebuildJobSkillTerms(drizzle(client)));
}
