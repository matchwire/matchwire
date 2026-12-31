import { type AnyDb, type OAuthTokenPurgeResult, purgeExpiredOAuthTokens } from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * Daily purge of both realms' MCP OAuth token residue: the
 * `@better-auth/mcp` authorization server only ever CREATES token rows
 * (a refresh grant revokes the old refresh token and mints a new pair; a
 * code exchange mints a pair), so a live connection accrues rows for as
 * long as it lives and nothing removes them once they close. The deletion
 * itself is the `purgeExpiredOAuthTokens` choke in `@matchwire/db` (an
 * access or refresh token whose window closed, or that was revoked, 7d
 * past — the forensic grace window — plus the fold of superseded consent
 * rows to the newest per (client, user), plus the record of each used client
 * assertion that expired more than 7d ago); this task is the cron face, the
 * `org:signup_purge` shape. Stateless and idempotent: every fire
 * re-derives the candidate set from row timestamps, so overlapping or
 * missed fires converge.
 */

/** The Graphile task identifier (crontab + task list). */
export const OAUTH_TOKEN_PURGE_TASK = "oauth:token_purge";

/**
 * Daily at 15:30 UTC = 00:30 JST — deep-night JST (ADR-0198 maintenance class),
 * before the stored-file sweep at 15:45 UTC and before the nightly window
 * opens with `agent:candidate_scan` at 16:00 UTC. UTC value, JST intent.
 */
export const OAUTH_TOKEN_PURGE_SCHEDULE = "30 15 * * *";
export const OAUTH_TOKEN_PURGE_CRON = `${OAUTH_TOKEN_PURGE_SCHEDULE} ${OAUTH_TOKEN_PURGE_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Injectable clock (defaults to real time) — the partition-maintenance posture. */
export interface OAuthTokenPurgeOptions {
  now?: Date;
}

export async function purgeOAuthTokens(
  db: AnyDb,
  options: OAuthTokenPurgeOptions = {},
): Promise<OAuthTokenPurgeResult> {
  return await purgeExpiredOAuthTokens(db, options);
}
