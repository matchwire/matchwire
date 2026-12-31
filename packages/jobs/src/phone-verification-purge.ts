import { type AnyDb, purgeExpiredPhoneVerifications } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * Daily purge of the phone verification ledger:
 * `phone_verification_requests` rows are transient pre-verification PII — an
 * abandoned number must not sit in the database indefinitely. The deletion
 * itself is the `purgeExpiredPhoneVerifications` choke in `@matchwire/db`
 * (expired-unconsumed 24h past expiry; consumed 7d past consumption — the
 * forensic grace window); this task is the cron face. Stateless and
 * idempotent: every fire re-derives the candidate set from row timestamps,
 * so overlapping or missed fires converge.
 */

/** The Graphile task identifier (crontab + task list). */
export const PHONE_VERIFICATION_PURGE_TASK = "phone:verification_purge";

/**
 * Daily at 18:30 UTC = 03:30 JST — deep-night JST (ADR-0198 maintenance class), on
 * a half-hour slot no other daily task holds. UTC value, JST intent.
 */
export const PHONE_VERIFICATION_PURGE_SCHEDULE = "30 18 * * *";
export const PHONE_VERIFICATION_PURGE_CRON = `${PHONE_VERIFICATION_PURGE_SCHEDULE} ${PHONE_VERIFICATION_PURGE_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Injectable clock (defaults to real time) — the partition-maintenance posture. */
export interface PhoneVerificationPurgeOptions {
  now?: Date;
}

export async function purgePhoneVerifications(
  db: AnyDb,
  options: PhoneVerificationPurgeOptions = {},
): Promise<{ expiredDeleted: number; consumedDeleted: number }> {
  return await purgeExpiredPhoneVerifications(db, options);
}
