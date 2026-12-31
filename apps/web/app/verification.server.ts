import {
  getCandidateProfileForOrganization,
  getDb,
  getOrgMembership,
  getPersonToken,
  listVerificationAnnotationsForPersons,
  recordVerification,
  type VerificationRefusalReason,
  VerificationRefusedError,
} from "@matchwire/db";
import type {
  CandidateProfile,
  ClaimTrustLabel,
  DisclosureContext,
  VerifiableClaim,
  VerificationAnnotation,
  VerificationMethod,
} from "@matchwire/schema";
import {
  deriveClaimTrustLabel,
  listVerifiableClaims,
  resolveClaimPath,
  resolveVerificationState,
} from "@matchwire/schema";

/**
 * Server-side per-claim verification data access (ADR-0077): the
 * web loaders/actions compose the merged seams — the pure fold + label
 * derivation (`@matchwire/schema`) over the `@matchwire/db` choke points.
 * The effective label is DERIVED here at read time, never stored (research
 * 07 §2); writes flow through `recordVerification` only.
 */

/** One claim's derived badge, serializable for loader data. */
export interface ClaimTrustBadge {
  label: ClaimTrustLabel;
  /** Present when a fold winner exists (for the verified badge's explanation). */
  method?: VerificationMethod;
  /** ISO datetime of the winning annotation, when one exists. */
  verifiedAt?: string;
}

/** Provenance of a claim value (claim-bearing entries carry it; default provided). */
function provenanceOf(value: unknown): "provided" | "observed" | "inferred" {
  const isClaimBearingEntry =
    value !== null && typeof value === "object" && Object.hasOwn(value, "provenance");
  if (isClaimBearingEntry) {
    const provenance = (value as { provenance?: unknown }).provenance;
    if (provenance === "observed" || provenance === "inferred") return provenance;
  }
  return "provided";
}

/**
 * Fold one person's annotations and derive the badge for every ANNOTATED
 * verifiable claim. Claims with no annotation are absent — the routes keep
 * today's provenance badge for those.
 */
function claimTrustBadgesFor(
  profile: CandidateProfile,
  annotations: readonly VerificationAnnotation[],
): Record<string, ClaimTrustBadge> {
  const resolved = resolveVerificationState(annotations);
  const badges: Record<string, ClaimTrustBadge> = {};
  for (const claim of listVerifiableClaims(profile)) {
    const winner = resolved.get(claim.claimPath);
    if (winner === undefined) continue;
    const currentValue = resolveClaimPath(profile, claim.claimPath);
    badges[claim.claimPath] = {
      label: deriveClaimTrustLabel(provenanceOf(currentValue), winner, currentValue),
      method: winner.method,
      verifiedAt: winner.verifiedAt.toISOString(),
    };
  }
  return badges;
}

/**
 * The candidate self view's badge lookup (`/profile`): the session
 * person's own annotations — a same-organization self read, no new gating.
 */
export async function loadOwnClaimBadges(
  personId: string,
  profile: CandidateProfile,
): Promise<Record<string, ClaimTrustBadge>> {
  const db = getDb();
  const personToken = await getPersonToken(db, personId);
  if (personToken === null) return {};
  const annotations = await listVerificationAnnotationsForPersons(db, [personToken]);
  return claimTrustBadgesFor(profile, annotations);
}

/** One row in the employer detail view's verification panel. */
type VerifiableClaimRow = VerifiableClaim & {
  /** The claim's CURRENT derived badge (provenance arm when unannotated). */
  badge: ClaimTrustBadge;
};

export interface CandidateVerificationPanel {
  /** Whether the viewer may record verification/dispute (org membership, ADR-0091). */
  canVerify: boolean;
  /** Every verifiable claim with its current derived badge. */
  claims: VerifiableClaimRow[];
  /** Badges for the ANNOTATED claims only (for the read-only sections). */
  badges: Record<string, ClaimTrustBadge>;
}

/**
 * The employer detail view's verification panel
 * (`/candidates/:personId`): every verifiable claim with its derived
 * label, plus the viewer's authority. `null` when the person is
 * nonexistent (indistinguishable — the route 404s anyway). Verification
 * presumes the identified person, so below an active full grant the panel
 * is withheld whole — the `"anonymous"` return (ADR-0200): the room still
 * renders, the panel does not. At full it reads the same document as the
 * room it shares a route with, so the claim rows and the room can never
 * disagree.
 */
export async function loadCandidateVerificationPanel(
  context: DisclosureContext,
  candidatePersonId: string,
  viewerPersonId: string,
): Promise<CandidateVerificationPanel | "anonymous" | null> {
  const db = getDb();
  const record = await getCandidateProfileForOrganization(db, context, candidatePersonId);
  if (record === null) return null;
  if (record.level === "anonymous") return "anonymous";
  const personToken = await getPersonToken(db, candidatePersonId);
  if (personToken === null) return null;
  const annotations = await listVerificationAnnotationsForPersons(db, [personToken]);
  const resolved = resolveVerificationState(annotations);
  const badges = claimTrustBadgesFor(record.resume, annotations);
  const claims = listVerifiableClaims(record.resume).map((claim): VerifiableClaimRow => {
    const badge = badges[claim.claimPath];
    if (badge !== undefined) return { ...claim, badge };
    const currentValue = resolveClaimPath(record.resume, claim.claimPath);
    return {
      ...claim,
      badge: {
        label: deriveClaimTrustLabel(
          provenanceOf(currentValue),
          resolved.get(claim.claimPath),
          currentValue,
        ),
      },
    };
  });
  const membership = await getOrgMembership(db, context, { personId: viewerPersonId });
  return { canVerify: membership !== null, claims, badges };
}

export type VerifyClaimResult =
  | { ok: true }
  | { refused: VerificationRefusalReason }
  | { signedOut: true };

/**
 * Record verification/dispute for one claim through the ONE choke point, which sets the method (internal HR
 * reconciliation); the verifier is the SESSION person — never a form field.
 * Typed refusals surface as form errors with zero writes (the choke point refuses server-side regardless of
 * what the UI showed).
 */
export async function verifyClaim(
  context: DisclosureContext,
  input: {
    personId: string;
    claimPath: string;
    state: "verified" | "disputed";
    viewerPersonId: string;
  },
): Promise<VerifyClaimResult> {
  const db = getDb();
  const personToken = await getPersonToken(db, input.personId);
  if (personToken === null) return { refused: "person_not_found" };
  const verifiedByToken = await getPersonToken(db, input.viewerPersonId);
  if (verifiedByToken === null) return { signedOut: true };
  try {
    await recordVerification(db, context, {
      personToken,
      claimPath: input.claimPath,
      state: input.state,
      verifiedByToken,
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof VerificationRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}
