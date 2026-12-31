import { z } from "zod";
import type { CandidateProfile } from "./candidate";
import {
  type IssuerTrustLevel,
  issuerTrustLevelSchema,
  type Provenance,
  type VerificationMethod,
  verificationMethodSchema,
  verificationStateSchema,
} from "./capture";
import { claimPathSchema, resolveClaimPath } from "./claim-path";

/**
 * Per-claim verification vocabulary and the pure fold.
 *
 * `verification_annotations` is an append-only capture stream (ADR-0064):
 * a verification act is a new row, never a mutation, and the current state
 * of each claim is the pure fold {@link resolveVerificationState} —
 * `resolveConsentState`/`resolveInterestState`-style, invariant under
 * permutation of the input. The two axes stay orthogonal (research 07 §2):
 * provenance = who said it, verification = who checked it; the effective
 * display label is DERIVED by {@link deriveClaimTrustLabel}, never stored.
 */

/**
 * One verification annotation: the facts of a `verification_annotations`
 * row that readers use, parsed at every boundary. The verifier's token stays
 * on the stored row. `evidenceRef` stays an opaque JSON document; the writer
 * stores `{ kind: <method>, claimValueSnapshot: <the claim's value at
 * verification time> }` in it so drift can degrade the badge honestly.
 */
export const verificationAnnotationSchema = z
  .strictObject({
    id: z.uuid().describe("verification_annotations.id."),
    personToken: z.uuid().describe("Opaque subject_token of the verified person (never PII)."),
    claimPath: claimPathSchema,
    state: verificationStateSchema,
    method: verificationMethodSchema,
    verifiedAt: z.date().describe("When the verification act happened (server-fixed)."),
    issuerTrustLevel: issuerTrustLevelSchema,
    evidenceRef: z
      .unknown()
      .nullable()
      .describe("Opaque evidence document; the writer stores { kind, claimValueSnapshot }."),
  })
  .describe("One verification annotation (append-only stream) for one claim path.");
export type VerificationAnnotation = z.infer<typeof verificationAnnotationSchema>;

/** One claim path's folded verification state (the winning annotation). */
export interface ResolvedClaimVerification {
  state: VerificationAnnotation["state"];
  method: VerificationMethod;
  verifiedAt: Date;
  issuerTrustLevel: IssuerTrustLevel;
  /** The claim's value when it was checked (from `evidenceRef`), if recorded. */
  claimValueSnapshot: unknown;
}

/**
 * Deterministic, order-insensitive comparison: later `verifiedAt` wins, then
 * `id` (lexicographic) — total, so folding a permutation of the same
 * annotations always resolves identically (the `resolveConsentState`
 * posture; `verifiedAt` is server-fixed so record time IS event time here).
 */
function isLater(a: VerificationAnnotation, b: VerificationAnnotation): boolean {
  if (a.verifiedAt.getTime() !== b.verifiedAt.getTime()) {
    return a.verifiedAt.getTime() > b.verifiedAt.getTime();
  }
  return a.id > b.id;
}

/** Extract the writer's value snapshot from the opaque `evidenceRef`, if present. */
function snapshotOf(evidenceRef: unknown): unknown {
  if (
    evidenceRef === null ||
    typeof evidenceRef !== "object" ||
    !Object.hasOwn(evidenceRef, "claimValueSnapshot")
  )
    return undefined;
  return (evidenceRef as Record<string, unknown>).claimValueSnapshot;
}

/**
 * The folded verification state for ONE person, keyed by claim path
 * (the `ConsentState` posture — read-only; the fold is the only writer).
 */
export type ResolvedVerificationState = ReadonlyMap<string, ResolvedClaimVerification>;

/**
 * Pure fold: one person's annotations → per claim path, the LATEST
 * annotation wins. A path with no annotations is simply absent from the map
 * (= unverified; the writer never records `unverified` rows — absence is
 * the unverified state).
 *
 * Annotations must all belong to a single person (the state is keyed by
 * claim path); passing multiple persons' annotations throws so misuse is
 * loud.
 */
export function resolveVerificationState(
  annotations: readonly VerificationAnnotation[],
): ResolvedVerificationState {
  const persons = new Set(annotations.map((annotation) => annotation.personToken));
  if (persons.size > 1) {
    throw new RangeError(
      `resolveVerificationState folds ONE person's annotations; got ${persons.size} person tokens`,
    );
  }

  const winners = new Map<string, VerificationAnnotation>();
  for (const annotation of annotations) {
    const current = winners.get(annotation.claimPath);
    if (current === undefined || isLater(annotation, current)) {
      winners.set(annotation.claimPath, annotation);
    }
  }
  const resolved = new Map<string, ResolvedClaimVerification>();
  for (const [claimPath, winner] of winners) {
    resolved.set(claimPath, {
      state: winner.state,
      method: winner.method,
      verifiedAt: winner.verifiedAt,
      issuerTrustLevel: winner.issuerTrustLevel,
      claimValueSnapshot: snapshotOf(winner.evidenceRef),
    });
  }
  return resolved;
}

/**
 * The derived display vocabulary: the three verification-won states plus the existing provenance badge
 * vocabulary (`provided` renders as self-reported).
 */
export const CLAIM_TRUST_LABELS = [
  "verified",
  "disputed",
  "expired",
  "self_reported",
  "observed",
  "inferred",
] as const;
export type ClaimTrustLabel = (typeof CLAIM_TRUST_LABELS)[number];

/** Structural (JSON) deep equality — arrays ordered, objects keyed. */
function deepEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEquals(item, b[index]));
  }
  const isNeitherPrimitive =
    a !== null && b !== null && typeof a === "object" && typeof b === "object";
  if (isNeitherPrimitive) {
    if (Array.isArray(a) || Array.isArray(b)) return false;
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(
        (key) =>
          Object.hasOwn(b, key) &&
          deepEquals((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
      )
    );
  }
  return false;
}

const PROVENANCE_TRUST_LABEL: Record<Provenance, ClaimTrustLabel> = {
  provided: "self_reported",
  observed: "observed",
  inferred: "inferred",
};

/**
 * Derive the effective display label for one claim — computed, never stored (research 07 §2):
 *
 * - resolved `verified` AND the current value deep-equals the snapshot → `verified`;
 * - resolved `verified` with a snapshot mismatch → the provenance arm (honest degradation — the checked value changed; array-indexed paths can also drift onto a different entry after a reorder);
 * - resolved `disputed` → `disputed`, `expired` → `expired` — both regardless of snapshot;
 * - otherwise (no annotation, or a stray `unverified` row) → the provenance arm: `provided` → `self_reported`,
 *   while `observed` / `inferred` pass through.
 */
export function deriveClaimTrustLabel(
  provenance: Provenance,
  resolved: ResolvedClaimVerification | undefined,
  currentValue: unknown,
): ClaimTrustLabel {
  if (resolved !== undefined) {
    if (resolved.state === "disputed") return "disputed";
    if (resolved.state === "expired") return "expired";
    if (resolved.state === "verified" && deepEquals(resolved.claimValueSnapshot, currentValue)) {
      return "verified";
    }
  }
  return PROVENANCE_TRUST_LABEL[provenance];
}

/** A verifiable path and only the profile values needed to identify it. */
export type VerifiableClaim = {
  /** RFC 6901 pointer into the canonical profile (conforms to `claimPathSchema`). */
  claimPath: string;
} & (
  | { section: "work"; position: string; employer: string }
  | { section: "education" | "skills" | "certificates" | "languages" | "awards"; value: string }
  | { section: "currentSalary" }
);

/**
 * Each entry in the six claim-bearing sections gives one path. Empty or absent
 * sections give none. Include `/currentSalary` only when the profile carries it.
 * Every returned path resolves via {@link resolveClaimPath}.
 */
export function listVerifiableClaims(profile: CandidateProfile): VerifiableClaim[] {
  const claims: VerifiableClaim[] = [];
  for (const [index, entry] of (profile.work ?? []).entries()) {
    claims.push({
      claimPath: `/work/${index}`,
      section: "work",
      position: entry.position,
      employer: entry.name,
    });
  }
  for (const [index, entry] of (profile.education ?? []).entries()) {
    claims.push({
      claimPath: `/education/${index}`,
      section: "education",
      value: entry.institution,
    });
  }
  for (const [index, entry] of (profile.skills ?? []).entries()) {
    claims.push({ claimPath: `/skills/${index}`, section: "skills", value: entry.name });
  }
  for (const [index, entry] of (profile.certificates ?? []).entries()) {
    claims.push({
      claimPath: `/certificates/${index}`,
      section: "certificates",
      value: entry.name,
    });
  }
  for (const [index, entry] of (profile.languages ?? []).entries()) {
    claims.push({ claimPath: `/languages/${index}`, section: "languages", value: entry.language });
  }
  for (const [index, entry] of (profile.awards ?? []).entries()) {
    claims.push({ claimPath: `/awards/${index}`, section: "awards", value: entry.title });
  }
  if (profile.currentSalary !== undefined) {
    claims.push({ claimPath: "/currentSalary", section: "currentSalary" });
  }
  return claims;
}

/**
 * The trust level each method earns — derived from the method, never caller-supplied. Stage1's live method is
 * `issuer_authoritative` (internal HR reconciliation: the same legal entity's own records ARE authoritative).
 * For `vc_reference` the LIVE trust level is registry-derived per issuer (`verifyExternalCredential` writes the
 * organization's registered level); the static `"unknown"` here remains only as the no-registry fallback for any
 * non-registry `vc_reference` writer.
 */
export const VERIFICATION_METHOD_TRUST_LEVEL = {
  issuer_authoritative: "authoritative",
  document_review: "asserted",
  vc_reference: "unknown",
} as const satisfies Record<VerificationMethod, IssuerTrustLevel>;

/**
 * Boundary gate for `recordVerification` in `@matchwire/db` — the
 * single choke point that appends `verification_annotations` rows.
 * `unverified` is deliberately unrepresentable as an input state (absence
 * of annotations IS the unverified state); `method`, `verifiedAt`,
 * `provenance`, `issuerTrustLevel`, and the value snapshot are set by the
 * server, never caller-supplied.
 */
export const recordVerificationInputSchema = z.strictObject({
  personToken: z
    .uuid()
    .describe("The verified person, as an opaque subject_token (never persons.id)."),
  claimPath: claimPathSchema,
  state: z
    .enum(["verified", "disputed", "expired"])
    .describe('The recorded verdict: "verified", "disputed", or "expired".'),
  verifiedByToken: z
    .uuid()
    .describe("The verifier, as an opaque subject_token (never persons.id)."),
});
export type RecordVerificationInput = z.infer<typeof recordVerificationInputSchema>;

// ---------------------------------------------------------------------------
// External VC verification — the trust-registry + platform-verifier
// contracts. matchwire verifies externally issued credentials
// (SD-JWT VC / VC-JWT) and promotes them onto the SAME annotation stream:
// `state: "verified"`, `method: "vc_reference"`, trust level derived from the
// organization's registry entry (deny-by-default — an unregistered issuer is never
// promoted and never fetched). Verify-and-discard: the raw credential is
// never persisted; `evidence_ref` carries references and digests only.
// ---------------------------------------------------------------------------

/**
 * The trust levels a registry entry may GRANT (research 07 §4). `asserted` and `unknown` remain non-registry
 * outcomes ({@link VERIFICATION_METHOD_TRUST_LEVEL} fallbacks) — a organization admin registers an issuer as either
 * authoritative (the issuing entity itself, e.g. the Digital Agency or a university) or trusted (a trusted
 * third party).
 */
export const registryTrustLevelSchema = z
  .enum(["authoritative", "trusted"])
  .describe('Trust level a registry entry grants: "authoritative" or "trusted".');
export type RegistryTrustLevel = z.infer<typeof registryTrustLevelSchema>;

/**
 * An issuer identifier exactly as it appears in the credential's `iss` —
 * Stage2 supports `did:web:…` and plain `https://` issuer URLs only (the
 * JOSE family; research 03/07 keep the RDF/DID-method zoo out).
 */
export const issuerRefSchema = z
  .string()
  .min(1)
  .refine((value) => value.startsWith("did:web:") || value.startsWith("https://"), {
    message: "issuerRef must be a did:web DID or an https:// issuer URL",
  })
  .describe("Issuer identifier as it appears in the credential (did:web:… or https://…).");

/** One organization-registered trusted issuer (`trusted_issuers` row, camelCase). */
export const trustedIssuerSchema = z
  .strictObject({
    id: z.uuid().describe("trusted_issuers.id."),
    issuerRef: issuerRefSchema,
    displayName: z.string().min(1).describe("Human-readable issuer name (for the admin UI)."),
    trustLevel: registryTrustLevelSchema,
    createdAt: z.date().describe("When the organization registered the issuer."),
  })
  .describe("One entry of the organization-scoped issuer trust registry.");
export type TrustedIssuer = z.infer<typeof trustedIssuerSchema>;

/**
 * The platform verifier's `verifiedByToken` — a LOCKED nil-UUID sentinel
 * (the nil-UUID sentinel posture: exported constant, one meaning,
 * grep-able). Machine-performed verifications carry it so the annotation
 * stream never invents a person where none exists; `recordVerification`'s
 * human path is untouched (its verifier must hold an org membership, which
 * the nil token never does).
 */
export const PLATFORM_VERIFIER_SUBJECT_TOKEN = "00000000-0000-0000-0000-000000000000";

/**
 * Identifies the verifier pipeline that produced an evidence document (the
 * `MATCH_RANKER_VERSION` posture) — bump when the verification semantics
 * change, so old evidence stays honestly attributable.
 */
export const VC_VERIFIER_VERSION = "vc-verify:jose:1";

/** Reference into a Bitstring Status List entry (W3C Bitstring Status List). */
export const vcCredentialStatusRefSchema = z
  .strictObject({
    url: z
      .url()
      .describe("The status list credential's URL (fetch is guarded: https, public origins only)."),
    statusListIndex: z.int().nonnegative().describe("Bit index into the decoded bitstring."),
    statusPurpose: z
      .enum(["revocation", "suspension"])
      .describe('What a set bit means: "revocation" or "suspension".'),
  })
  .describe("BitstringStatusListEntry reference carried by the credential.");
export type VcCredentialStatusRef = z.infer<typeof vcCredentialStatusRefSchema>;

/**
 * The `evidence_ref` document the PLATFORM writer stores on a
 * `vc_reference` annotation — an additive superset of
 * `{ kind, claimValueSnapshot }` (the fold's `snapshotOf` keeps working),
 * and NEVER the credential body (verify-and-discard: `credentialDigest`
 * makes the act auditable without retaining PII).
 */
export const vcEvidenceRefSchema = z
  .strictObject({
    kind: z.literal("vc_reference"),
    format: z.enum(["sd-jwt-vc", "vc-jwt"]).describe("Credential format (JOSE family only)."),
    issuerRef: issuerRefSchema,
    credentialType: z
      .string()
      .min(1)
      .describe("The credential's type (`vct`, or the VC type entry)."),
    proofAlg: z.enum(["ES256", "EdDSA"]).describe("The verified JOSE signature algorithm."),
    credentialDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe("sha256 hex of the raw presented credential (audit without retention)."),
    credentialStatusRef: vcCredentialStatusRefSchema
      .nullable()
      .describe("Status list entry for revocation rechecks, or null when the credential has none."),
    verifierVersion: z
      .string()
      .min(1)
      .describe("The pipeline that verified it (VC_VERIFIER_VERSION)."),
    claimValueSnapshot: z
      .unknown()
      .describe("The claim's resolved profile value at verification time (degradation snapshot)."),
  })
  .describe("Platform-writer evidence document for a vc_reference annotation.");
export type VcEvidenceRef = z.infer<typeof vcEvidenceRefSchema>;

/** Boundary gate for the admin-only `upsertTrustedIssuer` in `@matchwire/db`. */
export const upsertTrustedIssuerInputSchema = z.strictObject({
  /** The acting person (the session person — never a request param). */
  actorPersonId: z.uuid(),
  issuerRef: issuerRefSchema,
  displayName: z.string().trim().min(1),
  trustLevel: registryTrustLevelSchema,
});
export type UpsertTrustedIssuerInput = z.infer<typeof upsertTrustedIssuerInputSchema>;

/** Boundary gate for the admin-only `removeTrustedIssuer` in `@matchwire/db`. */
export const removeTrustedIssuerInputSchema = z.strictObject({
  /** The acting person (the session person — never a request param). */
  actorPersonId: z.uuid(),
  issuerRef: issuerRefSchema,
});
export type RemoveTrustedIssuerInput = z.infer<typeof removeTrustedIssuerInputSchema>;

/** Boundary gate for `verifyExternalCredential` in `@matchwire/db`. */
export const verifyExternalCredentialInputSchema = z.strictObject({
  personToken: z
    .uuid()
    .describe("The subject person, as an opaque subject_token (never persons.id)."),
  claimPath: claimPathSchema,
  credential: z
    .string()
    .min(1)
    .describe("The compact JOSE credential (SD-JWT VC or VC-JWT). Verified, then DISCARDED."),
  actorToken: z
    .uuid()
    .optional()
    .describe("The requesting actor's subject_token, if any (auditing only — never trusted)."),
});
export type VerifyExternalCredentialInput = z.infer<typeof verifyExternalCredentialInputSchema>;
