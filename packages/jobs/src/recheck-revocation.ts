import {
  type AnyDb,
  expirePlatformVcVerification,
  listVerificationAnnotationsForPersons,
  oldestOrganizationId,
  verificationAnnotations,
  withTransaction,
} from "@matchwire/db";
import { JOB_PRIORITY, type VerificationAnnotation, vcEvidenceRefSchema } from "@matchwire/schema";
import { checkCredentialStatus, type FetchLike } from "@matchwire/vc";
import { eq } from "drizzle-orm";

/**
 * Recheck revocation is a daily, stateless scan of every winning `verified` + `vc_reference` annotation that
 * carries a status list reference — re-read the bit; a flipped bit (revoked OR suspended) appends ONE `expired`
 * row through the platform writer (`expirePlatformVcVerification`, append-only supersession — the badge
 * degrades through the existing latest-wins fold). Fail-closed applies to PROMOTION, not to already-earned
 * state: an unreachable status list changes NOTHING (a transient network failure must not silently expire
 * claims). Idempotent: once expired, the claim's winner is no longer `verified`, so a rerun skips it — no
 * watermark table needed.
 */

/** The Graphile task identifier (crontab + task list). */
export const RECHECK_REVOCATION_TASK = "verification:recheck_revocation";

/**
 * Daily at 16:30 UTC = 01:30 JST — deep-night JST (ADR-0198 maintenance class),
 * offset 30 minutes from the 01:00 JST candidate scan. UTC value, JST intent.
 */
export const RECHECK_REVOCATION_SCHEDULE = "30 16 * * *";
export const RECHECK_REVOCATION_CRON = `${RECHECK_REVOCATION_SCHEDULE} ${RECHECK_REVOCATION_TASK} ?priority=${JOB_PRIORITY.maintenance}`;

/** Injectable seams (defaults are the real ones). */
export interface RecheckRevocationDeps {
  /** The engine's network seam — tests inject the fixture issuer. */
  fetch?: FetchLike;
}

export async function recheckRevocation(
  db: AnyDb,
  deps: RecheckRevocationDeps = {},
): Promise<void> {
  // Stateless service-global scan (the cron-task posture): every
  // person that ever earned a vc_reference annotation.
  const pairs = await db
    .selectDistinct({
      personToken: verificationAnnotations.personToken,
    })
    .from(verificationAnnotations)
    .where(eq(verificationAnnotations.method, "vc_reference"));
  if (pairs.length === 0) return;

  // Annotations are service-global; the disclosure-context seam still wants
  // a organization id, satisfied by the deterministic oldest organization until
  // the context vocabulary itself is cleaned up.
  const organizationId = await withTransaction(db, oldestOrganizationId);
  if (organizationId === undefined) return;

  for (const pair of pairs) {
    const annotations = await listVerificationAnnotationsForPersons(db, [pair.personToken]);
    // The read is ordered by the fold's total order (verified_at asc, id
    // asc — see listVerificationAnnotationsForPersons), so the LAST
    // annotation per claim path IS resolveVerificationState's winner.
    // (Invariant: the equivalence holds because every writer stores a
    // ms-precision JS Date — a writer using SQL now() with µs precision
    // would diverge from the fold's getTime() comparison.)
    const winners = new Map<string, VerificationAnnotation>(
      annotations.map((annotation) => [annotation.claimPath, annotation]),
    );

    for (const winner of winners.values()) {
      // Skip non-vc winners and anything not currently verified — an
      // already-expired claim is skipped structurally (idempotence).
      if (winner.state !== "verified" || winner.method !== "vc_reference") continue;
      const evidence = vcEvidenceRefSchema.safeParse(winner.evidenceRef);
      if (!evidence.success || evidence.data.credentialStatusRef === null) continue;

      const status = await checkCredentialStatus(
        evidence.data.credentialStatusRef,
        evidence.data.issuerRef,
        { fetch: deps.fetch },
      );
      // Non-committal (unreachable / unverifiable / undecodable) → leave
      // the earned state untouched; a clear bit → nothing to do.
      if (!status.ok || !status.flagged) continue;

      await expirePlatformVcVerification(db, {
        personToken: winner.personToken,
        claimPath: winner.claimPath,
        issuerTrustLevel: winner.issuerTrustLevel,
        evidenceRef: evidence.data,
      });
    }
  }
}
