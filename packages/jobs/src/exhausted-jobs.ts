import type { AnyDb } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";
import { sql } from "drizzle-orm";

/**
 * The daily count of queue jobs that used up their attempts. Graphile Worker
 * keeps such a job in the queue and runs it no more; nothing else says it is
 * there — each failed attempt is reported once, as it fails, and a report the
 * error tracker drops or folds is gone. This reads the queue whole every
 * morning, so a job that died is named, with its task's count, until someone
 * removes it (`queue-prune`). Read-only, and it names no task: the jobs of a
 * task the core or a module's bundle adds later are counted without an edit.
 */

/** The Graphile task identifier (crontab + task list). */
export const EXHAUSTED_JOBS_TASK = "queue:exhausted_jobs";

/**
 * Daily at 00:00 UTC = 09:00 JST — ADR-0198's rhythm class morning anchor: a
 * person reads the result at the start of the workday. UTC value, JST intent.
 */
export const EXHAUSTED_JOBS_SCHEDULE = "0 0 * * *";
export const EXHAUSTED_JOBS_CRON = `${EXHAUSTED_JOBS_SCHEDULE} ${EXHAUSTED_JOBS_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** The jobs of one task that used up their attempts and are still in the queue. */
export interface ExhaustedJobs {
  /** The task identifier the jobs were added under. */
  readonly task: string;
  readonly count: number;
  /** When the oldest of them was added. */
  readonly oldestCreatedAt: Date;
  /** When the latest of them failed for the last time. */
  readonly lastFailedAt: Date;
}

/** What the host does with each task's count; the package itself reports nowhere. */
export type ExhaustedJobsObserver = (exhausted: ExhaustedJobs) => void;

/**
 * Per task, the jobs whose attempts reached their maximum, ordered by task.
 * A job a worker holds is not one of them: Graphile Worker counts the attempt
 * when it takes the job, so a job running its last attempt already shows its
 * maximum (the `queue-prune` predicate). A lock a crashed worker left is
 * released by the queue, and the job is counted the next morning.
 */
export async function countExhaustedJobs(db: AnyDb): Promise<ExhaustedJobs[]> {
  const result = await db.execute<{
    task: string;
    count: string;
    oldest_created_at: Date | string;
    last_failed_at: Date | string;
  }>(sql`
    SELECT task_identifier AS task,
           count(*) AS count,
           min(created_at) AS oldest_created_at,
           max(updated_at) AS last_failed_at
    FROM graphile_worker.jobs
    WHERE attempts >= max_attempts AND locked_at IS NULL
    GROUP BY task_identifier
    ORDER BY task_identifier
  `);
  return result.rows.map((row) => ({
    task: row.task,
    count: Number(row.count),
    oldestCreatedAt: new Date(row.oldest_created_at),
    lastFailedAt: new Date(row.last_failed_at),
  }));
}

export function exhaustedJobsLogLine({
  task,
  count,
  oldestCreatedAt,
  lastFailedAt,
}: ExhaustedJobs): string {
  return (
    `${EXHAUSTED_JOBS_TASK} task=${task} count=${count} ` +
    `oldestCreatedAt=${oldestCreatedAt.toISOString()} lastFailedAt=${lastFailedAt.toISOString()}`
  );
}

/**
 * One run: count, then one log line and one observer call per task that has
 * such jobs; nothing at all when none has. A statement that fails is thrown —
 * an ordinary failed attempt, which the worker reports — while what the count
 * finds never is: the check-in says the count ran.
 */
export async function reportExhaustedJobs(
  db: AnyDb,
  {
    log,
    onExhaustedJobs,
  }: { log: (line: string) => void; onExhaustedJobs?: ExhaustedJobsObserver | undefined },
): Promise<ExhaustedJobs[]> {
  const exhausted = await countExhaustedJobs(db);
  for (const row of exhausted) {
    log(exhaustedJobsLogLine(row));
    onExhaustedJobs?.(row);
  }
  return exhausted;
}
