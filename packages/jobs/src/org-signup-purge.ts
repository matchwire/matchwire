import { type AnyDb, purgeExpiredOrgSignups } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * Remove unfinished signups so applicants' email addresses do not remain indefinitely.
 * Derive eligibility from timestamps on each run. The database retains a grace period
 * after expiry or consumption (ADR-0120).
 */

/** The Graphile task identifier (crontab + task list). */
export const ORG_SIGNUP_PURGE_TASK = "org:signup_purge";

/**
 * Daily at 17:30 UTC = 02:30 JST — deep-night JST (ADR-0198 maintenance class),
 * before the match recompute at 03:00 JST. UTC value, JST intent.
 */
export const ORG_SIGNUP_PURGE_SCHEDULE = "30 17 * * *";
export const ORG_SIGNUP_PURGE_CRON = `${ORG_SIGNUP_PURGE_SCHEDULE} ${ORG_SIGNUP_PURGE_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Injectable clock (defaults to real time) — the partition-maintenance posture. */
export interface OrgSignupPurgeOptions {
  now?: Date;
}

export async function purgeOrgSignups(
  db: AnyDb,
  options: OrgSignupPurgeOptions = {},
): Promise<{ expiredDeleted: number; consumedDeleted: number }> {
  return await purgeExpiredOrgSignups(db, options);
}
