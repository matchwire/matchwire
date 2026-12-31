import {
  type AnyDb,
  type ConversionNudgeScanResult,
  publishConversionNudgeNotifications,
} from "@matchwire/db";

/**
 * Keep the scan with the database predicate that supplies the queue. The notification
 * ledger absorbs overlapping runs.
 */

/** The Graphile task identifier (crontab + task list). */
export const CONVERSION_NUDGE_TASK = "notifications:conversion_nudge";

/**
 * Match the cadence of the other notification scans. The threshold is day-based but the
 * scan is cheap.
 */
export const CONVERSION_NUDGE_CRON_MINUTES = 15;

/** Run one scan (the task body). Returns the scan's observable outcome for the worker log. */
export async function runConversionNudgeScan(db: AnyDb): Promise<ConversionNudgeScanResult> {
  return await publishConversionNudgeNotifications(db);
}
