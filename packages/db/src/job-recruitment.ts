import { type SQL, sql } from "drizzle-orm";
import { jobs, requisitions } from "./schema";

/**
 * True while the job recruits: its requisition is `open`, or the job has none
 * (the implicit open seat, ADR-0089). False while it is on hold, filled or
 * closed. Every read that offers a job to someone new asks this beside
 * "published", so a job that stops leaves them all and returns when it
 * reopens. By default the job is the enclosing query's `jobs` row.
 */
export function jobRecruitingSql(
  job: { id: SQL; organizationId: SQL } = {
    id: sql`${jobs.id}`,
    organizationId: sql`${jobs.organizationId}`,
  },
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${requisitions} AS mw_stopped_seat
    WHERE mw_stopped_seat.organization_id = ${job.organizationId}
      AND mw_stopped_seat.job_id = ${job.id}
      AND mw_stopped_seat.state <> 'open'
  )`;
}
