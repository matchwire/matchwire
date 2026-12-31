import { processImportSource, processOrgImportSource } from "@matchwire/jobs";
import {
  PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
} from "@matchwire/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { pinnedDatabaseUrl, withDb } from "./db";

/**
 * Run the real `profile_import:process_source` task body against the e2e database for every queued row of one
 * person, with deterministic fetch/extract seams instead of the live network + LLM (the graphile `runOnce`
 * wiring itself is proven in `packages/jobs/src/worker-pipeline.integration.test.ts`; the seams' default arms
 * in `process-import-source.integration.test.ts`).
 *
 * The scripted fetch: URLs containing "fails" answer 404 (permanent → `failed`); everything else answers a small
 * career HTML page, and the extract seam returns one skill draft entry per page.
 */
export async function processQueuedImportSources(personId: string): Promise<number> {
  const { rows: importSources } = await withDb(async (client) => {
    const sources = (
      await client.query<{ id: string }>(
        `SELECT id FROM profile_import_sources
           WHERE person_id = $1 AND status IN ('queued', 'processing')
           ORDER BY created_at`,
        [personId],
      )
    ).rows;
    // Persons (and their import sources) are service-global, and the tray's
    // task payload is person-scoped — no organization to resolve.
    return { rows: sources };
  });
  if (importSources.length === 0) return 0;

  const pool = new Pool({ connectionString: pinnedDatabaseUrl() });
  const db = drizzle(pool);
  try {
    for (const row of importSources) {
      await processImportSource(
        // The choke verbs carry their own table imports; no schema map needed.
        db as never,
        { sourceId: row.id },
        {
          attempt: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
          maxAttempts: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
          fetchImpl: async (url) => ({
            status: url.includes("fails") ? 404 : 200,
            headers: {
              get: (name: string) => (name.toLowerCase() === "content-type" ? "text/html" : null),
            },
            text: async () =>
              "<html><body><h1>Career</h1><p>Three years of professional Go experience</p></body></html>",
          }),
          extractFragment: async () => ({ skills: [{ name: "Go", provenance: "provided" }] }),
          // Deterministic no-draft arm: e2e never dials the live LLM.
          draftSummary: async () => null,
        },
      );
    }
  } finally {
    await pool.end();
  }
  return importSources.length;
}

/**
 * Queued `profile_import:process_source` payloads for ONE person (ids only).
 *
 * The queue is service-global and the tests that call this share one e2e
 * database, so a bare `task_identifier` filter also returns the rows an
 * earlier test left behind — a count assertion written against the caller's
 * own tray would then read the whole suite's backlog. The payload carries the
 * source id, which is what ties a row back to its person.
 */
export async function importJobPayloads(personId: string): Promise<Array<Record<string, unknown>>> {
  return await withDb(async (client) =>
    (
      await client.query<{ payload: Record<string, unknown> }>(
        `SELECT p.payload FROM graphile_worker.jobs j
           JOIN graphile_worker._private_jobs p ON p.id = j.id
           JOIN profile_import_sources s ON s.id::text = p.payload ->> 'sourceId'
           WHERE j.task_identifier = 'profile_import:process_source'
             AND s.person_id = $1
           ORDER BY p.id`,
        [personId],
      )
    ).rows.map((row) => row.payload),
  );
}

/**
 * The employer twin of {@link processQueuedImportSources}: run the real
 * `org_import:process_source` task body for the queued rows of ONE
 * organization whose `ref` the caller registered (both faces), with the same
 * scripted seams. The `refs` scope matters: every e2e staff account lives in
 * the sole seeded organization, so an organization-wide sweep would also run
 * (and settle) rows a parallel spec just registered. `fetchStatus` decides
 * the scripted answer per URL — the default fails URLs containing "fails"
 * with a 404 (permanent → `failed` + `fetch_failed`); a spec that re-runs a
 * retried row passes `() => 200` to flip the same URL to success. The
 * company seam drafts an intro and one fact (two entries); the job seam one
 * description.
 */
export async function processQueuedOrgImportSources(
  organizationId: string,
  refs: readonly string[],
  fetchStatus: (url: string) => number = (url) => (url.includes("fails") ? 404 : 200),
): Promise<number> {
  const sources = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `SELECT id FROM organization_import_sources
             WHERE organization_id = $1 AND ref = ANY($2::text[])
               AND status IN ('queued', 'processing')
             ORDER BY created_at, id`,
          [organizationId, [...refs]],
        )
      ).rows,
  );
  if (sources.length === 0) return 0;

  const pool = new Pool({ connectionString: pinnedDatabaseUrl() });
  const db = drizzle(pool);
  try {
    for (const row of sources) {
      await processOrgImportSource(
        db as never,
        { organizationId, sourceId: row.id },
        {
          attempt: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
          maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
          fetchImpl: async (url) => ({
            status: fetchStatus(url),
            headers: {
              get: (name: string) => (name.toLowerCase() === "content-type" ? "text/html" : null),
            },
            text: async () =>
              "<html><body><h1>About</h1><p>We build instrumentation software.</p></body></html>",
          }),
          extractCompanyFragment: async () => ({
            intro: "### About us\nWe build instrumentation software.",
            facts: [{ label: "Office", value: "Tokyo" }],
          }),
          extractJobFragment: async () => ({
            description: "### Business and product\nInstrumentation software.",
          }),
        },
      );
    }
  } finally {
    await pool.end();
  }
  return sources.length;
}
