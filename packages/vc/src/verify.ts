import { isRecord } from "./guards";
import { type FetchLike, defaultFetch } from "./fetch";
import { resolveIssuerJwks } from "./issuer-keys";
import { isAcceptedProofAlg, verifyCompactJws } from "./jws";
import { type ParsedCredential, type VcProofAlg, parseCredential } from "./parse";
import { sdJwtDisclosuresValid } from "./sd-jwt";
import { readStatusListBit } from "./status-list";

const SECOND_MS = 1000;

/**
 * The verification pipeline is signature → validity window →
 * revocation. Stateless; every network fetch rides the ONE injected
 * {@link FetchLike} seam. Typed outcomes, never a throw. The REGISTRY GATE
 * is deliberately not here — `verifyExternalCredential` in `@matchwire/db`
 * checks the organization's registry against `parseCredential`'s issuerRef BEFORE
 * calling this (so an unregistered issuer's origin is never fetched).
 */

/** Why verification failed — the engine's whole failure vocabulary. */
export type VcVerificationFailure =
  | "unsupported_format"
  | "invalid_proof"
  | "credential_expired"
  | "credential_revoked"
  | "credential_suspended"
  | "status_unavailable";

/** A fully verified credential — `proofAlg` narrowed to the accepted set. */
interface VerifiedCredential extends Omit<ParsedCredential, "alg"> {
  proofAlg: VcProofAlg;
}

export type VerifyCredentialResult =
  | { ok: true; credential: VerifiedCredential }
  | { ok: false; reason: VcVerificationFailure };

export interface VerifyCredentialDeps {
  fetch?: FetchLike;
  /** Injectable clock for window tests. */
  now?: () => Date;
}

function failed(reason: VcVerificationFailure): VerifyCredentialResult {
  return { ok: false, reason };
}

/** True when any present validity constraint excludes `now`. */
function windowExcludes(payload: Record<string, unknown>, now: Date): boolean {
  const seconds = now.getTime() / SECOND_MS;
  if (
    (typeof payload.nbf === "number" && payload.nbf > seconds) ||
    (typeof payload.exp === "number" && payload.exp <= seconds)
  )
    return true;
  const vc = payload.vc;
  const vcObject = isRecord(vc) ? vc : undefined;
  for (const [container, fromKey, untilKey] of [
    [payload, "validFrom", "validUntil"],
    [vcObject, "validFrom", "validUntil"],
    [vcObject, "issuanceDate", "expirationDate"],
  ] as const) {
    if (container === undefined) continue;
    const from = container[fromKey];
    const until = container[untilKey];
    if (typeof from === "string") {
      const time = Date.parse(from);
      if (Number.isNaN(time) || time > now.getTime()) return true;
    }
    if (typeof until === "string") {
      const time = Date.parse(until);
      if (Number.isNaN(time) || time <= now.getTime()) return true;
    }
  }
  return false;
}

/**
 * Verify one presented credential, assuming the registry gate already
 * passed for its issuer. In order:
 *
 * 1. structural parse (`unsupported_format`);
 * 2. proof alg allowlist + issuer key resolution + JWS verification +
 *    SD-JWT disclosure integrity (`invalid_proof` — an unresolvable key is
 *    an unestablished proof, deny-by-default);
 * 3. validity window (`credential_expired`);
 * 4. Bitstring Status List, when the credential carries one: revoked →
 *    `credential_revoked`, suspended → `credential_suspended`, anything
 *    non-committal → `status_unavailable` (fail-closed: no promotion
 *    without a readable status).
 */
export async function verifyCredential(
  raw: string,
  deps: VerifyCredentialDeps = {},
): Promise<VerifyCredentialResult> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const now = deps.now?.() ?? new Date();

  const parsed = parseCredential(raw);
  if (!parsed.ok) return failed("unsupported_format");
  const credential = parsed.credential;

  if (!isAcceptedProofAlg(credential.alg)) return failed("invalid_proof");
  const proofAlg = credential.alg;

  let jwks: Awaited<ReturnType<typeof resolveIssuerJwks>>;
  try {
    jwks = await resolveIssuerJwks(credential.issuerRef, fetchImpl);
  } catch {
    return failed("invalid_proof");
  }
  const verifiedPayload = await verifyCompactJws(credential.jwt, proofAlg, jwks);
  const isInvalidProof =
    verifiedPayload === undefined ||
    (credential.format === "sd-jwt-vc" &&
      !sdJwtDisclosuresValid(verifiedPayload, credential.disclosures));
  if (isInvalidProof) return failed("invalid_proof");

  if (windowExcludes(verifiedPayload, now)) return failed("credential_expired");

  if (credential.credentialStatusRef !== null) {
    const status = await readStatusListBit(credential.credentialStatusRef, jwks, {
      fetch: fetchImpl,
    });
    if (!status.ok) return failed("status_unavailable");
    if (status.flagged) {
      return failed(
        credential.credentialStatusRef.statusPurpose === "suspension"
          ? "credential_suspended"
          : "credential_revoked",
      );
    }
  }

  const { alg: _alg, ...rest } = credential;
  return { ok: true, credential: { ...rest, proofAlg } };
}
