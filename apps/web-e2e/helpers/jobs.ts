import { withDb } from "./db";

/** DB-side assertions for the job-posting suite. */

/**
 * `jobs.published_at` as an ISO string. pg hands a timestamptz back as a
 * `Date`, and two reads of the same instant are two objects — the string
 * form is what a value comparison (`toBe`) across reads needs.
 */
export async function jobPublishedAt(jobId: string): Promise<string | null> {
  return await withDb(
    async (client) =>
      (
        await client.query<{ published_at: Date | null }>(
          "SELECT published_at FROM jobs WHERE id = $1",
          [jobId],
        )
      ).rows[0]?.published_at?.toISOString() ?? null,
  );
}

export async function jobVersions(jobId: string): Promise<number[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ version: number }>(
        "SELECT version FROM job_versions WHERE job_id = $1 ORDER BY version",
        [jobId],
      )
    ).rows.map((row) => row.version),
  );
}

/** Queued `rag:reindex_job` payloads for one job (ids-only by contract). */
export async function reindexJobPayloads(jobId: string): Promise<Record<string, unknown>[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ payload: Record<string, unknown> }>(
        // The public `jobs` view hides payloads; assert on the private
        // table; queue payloads contain identifiers only, so nothing sensitive.
        `SELECT j.payload
             FROM graphile_worker._private_jobs j
             JOIN graphile_worker._private_tasks t ON t.id = j.task_id
            WHERE t.identifier = 'rag:reindex_job'`,
      )
    ).rows
      .map((row) => row.payload)
      .filter((payload) => payload.jobId === jobId),
  );
}
