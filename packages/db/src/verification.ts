import {
  candidateProfileSchema,
  type DisclosureContext,
  type IssuerTrustLevel,
  PLATFORM_VERIFIER_SUBJECT_TOKEN,
  type RecordVerificationInput,
  recordVerificationInputSchema,
  resolveClaimPath,
  VC_VERIFIER_VERSION,
  type VcEvidenceRef,
  vcEvidenceRefSchema,
  VERIFICATION_METHOD_TRUST_LEVEL,
  type VerificationAnnotation,
  type VerifyExternalCredentialInput,
  verificationAnnotationSchema,
  verifyExternalCredentialInputSchema,
} from "@matchwire/schema";
import {
  type FetchLike,
  parseCredential,
  type VcVerificationFailure,
  verifyCredential,
} from "@matchwire/vc";
import { asc, eq, inArray } from "drizzle-orm";
import { getOrgMembership } from "./org";
import { persons, verificationAnnotations } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import { getTrustedIssuer } from "./trusted-issuers";

/**
 * The verification seam makes {@link recordVerification} the one application writer of
 * `verification_annotations` (ADR-0064's append-only, PII-free capture). Stage1's live method is internal HR
 * reconciliation (`issuer_authoritative`: the same legal entity's own records ARE the authoritative source,
 * within ADR-0093's stated purpose). Mirrors the `grantConsent` / `recordInterest` posture:
 *
 * - Every write Zod-parses its input BEFORE touching the DB; every refusal is the typed
 *   {@link VerificationRefusedError} and writes NOTHING.
 * - Person resolution is organization-scoped and oracle-free: nonexistent, cross-organization, and garbage tokens are
 *   indistinguishable.
 * - Every call appends — supersession is a new row (verify → dispute → re-verify all coexist); the
 *   permutation-invariant fold `resolveVerificationState` picks the winner. `unverified` rows are never written:
 *   absence IS the unverified state.
 * - Server-derived facts: `method` is `issuer_authoritative` for every human act, `verified_at`/`occurred_at` are
 *   server-fixed, `provenance` is `"observed"` (the reconciliation is an observed human act),
 *   `issuer_trust_level` derives from the method (`VERIFICATION_METHOD_TRUST_LEVEL`), and `evidence_ref`
 *   snapshots the claim's current value so later edits degrade the badge honestly.
 */

/** Why {@link recordVerification} refused. Refusals write NOTHING. */
export type VerificationRefusalReason =
  /** The subject token resolves to no person in the caller's organization (garbage / cross-organization / missing are indistinguishable — no existence oracle). */
  | "person_not_found"
  /** Verifier = subject — nobody mints trust for their own claims. */
  | "self_verification"
  /** The verifier token has no org membership in the organization (ADR-0091 gate). */
  | "not_org_member"
  /** The claim path resolves to no value on the person's latest profile. */
  | "claim_not_found";

/** Stable, non-leaky refusal — safe to surface verbatim (the web form maps these). */
export class VerificationRefusedError extends Error {
  override name = "VerificationRefusedError";
  constructor(
    readonly reason: VerificationRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<VerificationRefusalReason, string> = {
  person_not_found: "no such person in this organization",
  self_verification: "a person cannot verify their own claims",
  not_org_member: "only members of the organization's organization can record verifications",
  claim_not_found: "the claim path resolves to no value on the current profile",
};

function refuse(reason: VerificationRefusalReason): never {
  throw new VerificationRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/** The facts of a `verification_annotations` row that readers use, boundary-parsed. */
function toAnnotation(row: typeof verificationAnnotations.$inferSelect): VerificationAnnotation {
  return verificationAnnotationSchema.parse({
    id: row.id,
    personToken: row.personToken,
    claimPath: row.claimPath,
    state: row.state,
    method: row.method,
    verifiedAt: row.verifiedAt,
    issuerTrustLevel: row.issuerTrustLevel,
    evidenceRef: row.evidenceRef ?? null,
  });
}

/**
 * The shared insert core handles every application write of
 * `verification_annotations` goes through this one INSERT — the human path
 * ({@link recordVerification}) and the platform path
 * ({@link verifyExternalCredential} / {@link expirePlatformVcVerification})
 * compose it; neither is a second INSERT path. Server-derived facts live
 * here: `occurredAt`/`verifiedAt` are server-fixed and `provenance` is
 * `"observed"` (both the human reconciliation and the machine verification
 * are observed acts).
 */
async function appendAnnotationRow(
  tx: Transaction,
  values: {
    personToken: string;
    claimPath: string;
    state: "verified" | "disputed" | "expired";
    method: VerificationAnnotation["method"];
    verifiedByToken: string;
    issuerTrustLevel: IssuerTrustLevel;
    evidenceRef: unknown;
  },
): Promise<VerificationAnnotation> {
  const now = new Date();
  const [row] = await tx
    .insert(verificationAnnotations)
    .values({
      provenance: "observed",
      occurredAt: now,
      personToken: values.personToken,
      claimPath: values.claimPath,
      state: values.state,
      method: values.method,
      verifiedAt: now,
      verifiedByToken: values.verifiedByToken,
      issuerTrustLevel: values.issuerTrustLevel,
      evidenceRef: values.evidenceRef,
    })
    .returning();
  if (row === undefined) {
    throw new Error("verification insert returned no row");
  }
  return toAnnotation(row);
}

/** The one method of a human check: internal HR reconciliation. No caller chooses it. */
const HUMAN_VERIFICATION_METHOD = "issuer_authoritative" satisfies VerificationAnnotation["method"];

/**
 * Record one verification act (verification / dispute / expiration) for one claim. In order, inside ONE
 * `withTransaction` transaction:
 *
 * 1. resolve the subject person by token — absent → `person_not_found`;
 * 2. verifier = subject → `self_verification`;
 * 3. the verifier's person must hold an org membership (the ONE `getOrgMembership` lookup, ADR-0091) →
 *    `not_org_member`;
 * 4. the claim path must resolve to a value on the person's latest profile (`persons.resume`) →
 *    `claim_not_found`;
 * 5. append exactly one row with the server-derived facts and the claim value snapshot in `evidence_ref`.
 */
export async function recordVerification(
  db: AnyDb,
  context: DisclosureContext,
  input: RecordVerificationInput,
): Promise<VerificationAnnotation> {
  const parsed = recordVerificationInputSchema.parse(input);
  return await withTransaction(db, async (tx) => {
    const [subject] = await tx
      .select({ id: persons.id, resume: persons.resume })
      .from(persons)
      .where(eq(persons.subjectToken, parsed.personToken))
      .limit(1);
    if (subject === undefined) refuse("person_not_found");

    if (parsed.verifiedByToken === parsed.personToken) refuse("self_verification");

    const [verifier] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, parsed.verifiedByToken))
      .limit(1);
    // A token that resolves to no person cannot hold a membership — same
    // refusal as a member-less person (no verifier-existence oracle).
    if (verifier === undefined) refuse("not_org_member");
    const membership = await getOrgMembership(tx, context, { personId: verifier.id });
    if (membership === null) refuse("not_org_member");

    const profile = candidateProfileSchema.parse(subject.resume);
    const claimValue = resolveClaimPath(profile, parsed.claimPath);
    if (claimValue === undefined) refuse("claim_not_found");

    return await appendAnnotationRow(tx, {
      personToken: parsed.personToken,
      claimPath: parsed.claimPath,
      state: parsed.state,
      method: HUMAN_VERIFICATION_METHOD,
      verifiedByToken: parsed.verifiedByToken,
      issuerTrustLevel: VERIFICATION_METHOD_TRUST_LEVEL[HUMAN_VERIFICATION_METHOD],
      evidenceRef: { kind: HUMAN_VERIFICATION_METHOD, claimValueSnapshot: claimValue },
    });
  });
}

/**
 * Read of every verification annotation for the given
 * subject tokens, ordered `verified_at` asc with `id` tiebreak (the fold's
 * total order) and boundary-parsed. Serves single-person (detail /
 * profile) and batch (cards) callers alike; unknown tokens simply
 * yield no rows (no existence oracle).
 */
export async function listVerificationAnnotationsForPersons(
  db: AnyDb,
  personTokens: readonly string[],
): Promise<VerificationAnnotation[]> {
  if (personTokens.length === 0) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(verificationAnnotations)
      .where(inArray(verificationAnnotations.personToken, [...personTokens]))
      .orderBy(asc(verificationAnnotations.verifiedAt), asc(verificationAnnotations.id));
    return rows.map(toAnnotation);
  });
}

// ---------------------------------------------------------------------------
// `verifyExternalCredential` is the one external VC promotion
// choke point that turns an externally issued credential into a `verified`
// / `vc_reference` annotation. Deny-by-default (registry gate BEFORE any
// network fetch), verify-and-discard (the raw credential is never
// persisted), all-or-nothing (every refusal is typed with ZERO writes).
// ---------------------------------------------------------------------------

/** Why {@link verifyExternalCredential} refused. Refusals write NOTHING. */
export type VcVerificationRefusalReason =
  /** The subject token resolves to no person in the caller's organization, without an existence oracle. */
  | "person_not_found"
  /** The claim path resolves to no value on the person's latest profile. */
  | "claim_not_found"
  /** The credential's parsed issuer is not in the organization's trust registry — refused BEFORE any network fetch. */
  | "untrusted_issuer"
  /** The engine's typed failures: format, proof, window, revocation. */
  | VcVerificationFailure;

const VC_REFUSAL_MESSAGES: Record<VcVerificationRefusalReason, string> = {
  person_not_found: "no such person in this organization",
  claim_not_found: "the claim path resolves to no value on the current profile",
  untrusted_issuer: "the credential's issuer is not in this organization's trust registry",
  unsupported_format: "the credential format is not supported (SD-JWT VC / VC-JWT only)",
  invalid_proof: "the credential's proof did not verify",
  credential_expired: "the credential's validity window excludes now",
  credential_revoked: "the credential is revoked",
  credential_suspended: "the credential is suspended",
  status_unavailable:
    "the credential's status list could not be read (no promotion without a readable status)",
};

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class VcVerificationRefusedError extends Error {
  override name = "VcVerificationRefusedError";
  constructor(readonly reason: VcVerificationRefusalReason) {
    super(VC_REFUSAL_MESSAGES[reason]);
  }
}

function refuseVc(reason: VcVerificationRefusalReason): never {
  throw new VcVerificationRefusedError(reason);
}

/** Injectable seams (defaults are the real ones): the engine's fetch + clock. */
export interface VerifyExternalCredentialDeps {
  fetch?: FetchLike;
  now?: () => Date;
}

/**
 * Verify one externally issued credential and, on FULL success only,
 * promote it onto the person's claim. The all-or-nothing checks run in this
 * order:
 *
 * 1. resolve the person and claim path against the latest profile without an
 *    existence oracle (`person_not_found` / `claim_not_found`);
 * 2. structural parse (`unsupported_format`);
 * 3. registry gate BEFORE any network fetch: the parsed issuer must be
 *    registered for the organization (`untrusted_issuer` — a cryptographically
 *    perfect VC from an unregistered issuer is never promoted, and
 *    unregistered origins are never fetched);
 * 4. proof + window + revocation via `@matchwire/vc` (network fetches run
 *    OUTSIDE any transaction);
 * 5. append EXACTLY one row through the shared insert core: `verified` /
 *    `vc_reference`, the REGISTRY entry's trust level (not the static
 *    method fallback), `verifiedByToken = PLATFORM_VERIFIER_SUBJECT_TOKEN`,
 *    and the strict {@link vcEvidenceRefSchema} evidence document — digest
 *    and references only, never the credential body.
 *
 * `actorToken` is accepted for future audit surfaces (the MCP caller) and
 * deliberately NOT written: the verifier of record is the platform. That
 * caller has not arrived: no production surface presents a credential yet,
 * so this choke point has no production caller and the registry it gates on
 * stays empty until the product canon names a scene for external
 * credentials.
 */
export async function verifyExternalCredential(
  db: AnyDb,
  context: DisclosureContext,
  input: VerifyExternalCredentialInput,
  deps: VerifyExternalCredentialDeps = {},
): Promise<VerificationAnnotation> {
  const parsed = verifyExternalCredentialInputSchema.parse(input);

  // Steps 1–3: person, claim, parse, registry gate — one transaction, no
  // network. The claim value snapshot is taken here (the value the badge
  // degradation compares against).
  const staged = await withTransaction(db, async (tx) => {
    const [subject] = await tx
      .select({ id: persons.id, resume: persons.resume })
      .from(persons)
      .where(eq(persons.subjectToken, parsed.personToken))
      .limit(1);
    if (subject === undefined) refuseVc("person_not_found");

    const profile = candidateProfileSchema.parse(subject.resume);
    const claimValue = resolveClaimPath(profile, parsed.claimPath);
    if (claimValue === undefined) refuseVc("claim_not_found");

    const parseResult = parseCredential(parsed.credential);
    if (!parseResult.ok) refuseVc("unsupported_format");

    const registryEntry = await getTrustedIssuer(tx, context, parseResult.credential.issuerRef);
    if (registryEntry === null) refuseVc("untrusted_issuer");

    return { claimValue };
  });

  // Step 4: cryptography + revocation — network, OUTSIDE any transaction.
  const outcome = await verifyCredential(parsed.credential, { fetch: deps.fetch, now: deps.now });
  if (!outcome.ok) refuseVc(outcome.reason);

  // Step 5: exactly one row; the evidence document re-parses strictly so a
  // credential body can structurally never reach the jsonb column.
  const evidenceRef = vcEvidenceRefSchema.parse({
    kind: "vc_reference",
    format: outcome.credential.format,
    issuerRef: outcome.credential.issuerRef,
    credentialType: outcome.credential.credentialType,
    proofAlg: outcome.credential.proofAlg,
    credentialDigest: outcome.credential.credentialDigest,
    credentialStatusRef: outcome.credential.credentialStatusRef,
    verifierVersion: VC_VERIFIER_VERSION,
    claimValueSnapshot: staged.claimValue,
  } satisfies VcEvidenceRef);
  return await withTransaction(db, async (tx) => {
    // Re-gate INSIDE the append transaction: the network phase takes real
    // time, and an admin may have de-registered or re-leveled the issuer
    // meanwhile — the row must carry the registry's CURRENT verdict, never
    // a stale one (TOCTOU close; the tx-1 gate still guarantees no fetch
    // ever happened for an unregistered issuer).
    const registryEntry = await getTrustedIssuer(tx, context, outcome.credential.issuerRef);
    if (registryEntry === null) refuseVc("untrusted_issuer");
    return await appendAnnotationRow(tx, {
      personToken: parsed.personToken,
      claimPath: parsed.claimPath,
      state: "verified",
      method: "vc_reference",
      verifiedByToken: PLATFORM_VERIFIER_SUBJECT_TOKEN,
      issuerTrustLevel: registryEntry.trustLevel,
      evidenceRef,
    });
  });
}

/**
 * The daily revocation recheck's supersession writer appends
 * ONE `expired` row for a `vc_reference` claim whose status bit flipped —
 * append-only supersession, the badge degrades through the existing fold.
 * NOT a general API: only `verification:recheck_revocation` calls it, with
 * the WINNING annotation's own evidence document (re-parsed strictly) and
 * trust level. A later lifted suspension re-verifies by a fresh
 * {@link verifyExternalCredential} call.
 */
export async function expirePlatformVcVerification(
  db: AnyDb,
  input: {
    personToken: string;
    claimPath: string;
    issuerTrustLevel: IssuerTrustLevel;
    evidenceRef: VcEvidenceRef;
  },
): Promise<VerificationAnnotation> {
  const evidenceRef = vcEvidenceRefSchema.parse(input.evidenceRef);
  return await withTransaction(db, async (tx) =>
    appendAnnotationRow(tx, {
      personToken: input.personToken,
      claimPath: input.claimPath,
      state: "expired",
      method: "vc_reference",
      verifiedByToken: PLATFORM_VERIFIER_SUBJECT_TOKEN,
      issuerTrustLevel: input.issuerTrustLevel,
      evidenceRef,
    }),
  );
}
