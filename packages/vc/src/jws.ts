import { compactVerify, importJWK, type JWK } from "jose";
import { decodeJsonSegment, isRecord } from "./guards";
import { VC_PROOF_ALGS, type VcProofAlg } from "./parse";

export function isAcceptedProofAlg(alg: string): alg is VcProofAlg {
  return (VC_PROOF_ALGS as readonly string[]).includes(alg);
}

/** The compact JWS's unverified header `kid`, if any. */
function headerKid(jws: string): string | undefined {
  const header = decodeJsonSegment(jws.split(".")[0] ?? "");
  const kid = header?.kid;
  return typeof kid === "string" ? kid : undefined;
}

/**
 * Verify one compact JWS against the issuer's candidate JWKs (kid-matching
 * keys first). Returns the decoded payload on success, undefined on any
 * mismatch — never throws.
 */
export async function verifyCompactJws(
  jws: string,
  alg: VcProofAlg,
  jwks: readonly JWK[],
): Promise<Record<string, unknown> | undefined> {
  const kid = headerKid(jws);
  const ordered =
    kid === undefined
      ? jwks
      : [...jwks.filter((k) => k.kid === kid), ...jwks.filter((k) => k.kid !== kid)];
  for (const jwk of ordered) {
    try {
      const key = await importJWK(jwk, alg);
      const { payload } = await compactVerify(jws, key, { algorithms: [alg] });
      const decoded: unknown = JSON.parse(Buffer.from(payload).toString("utf8"));
      if (isRecord(decoded)) {
        return decoded;
      }
    } catch {
      // Try the next candidate key.
    }
  }
  return undefined;
}
