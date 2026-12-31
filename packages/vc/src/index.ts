/**
 * @matchwire/vc — the stateless external-credential verification engine
 * (research 07 §4–6): format detection + structural parse (SD-JWT
 * VC / VC-JWT, the JOSE family only), issuer key resolution (did:web +
 * https metadata/JWKS, URL-guarded), JWS verification (ES256/EdDSA),
 * SD-JWT disclosure integrity, validity windows, and Bitstring Status List
 * revocation. No database, no persistence — verify-and-discard; the
 * promotion choke point (`verifyExternalCredential`) lives in
 * `@matchwire/db` and runs the organization registry gate before anything here
 * touches the network.
 */

export { type CappableResponse, readBodyCapped } from "./capped-body";
export type { FetchLike } from "./fetch";
export {
  createGuardedFetch,
  type GuardedFetch,
  GuardedFetchError,
  guardedFetch,
  isEnvProxyInEffect,
  type ResolveAddresses,
  type ResolvedAddress,
  resolveFetchableAddresses,
} from "./guarded-fetch";
export { parseCredential } from "./parse";
export { checkCredentialStatus } from "./status-list";
export {
  assertFetchableUrl,
  PRIVATE_USE_HOSTNAMES,
  UrlGuardError,
  type UrlGuardRefusalReason,
} from "./url-guard";
export {
  type VcVerificationFailure,
  verifyCredential,
} from "./verify";
