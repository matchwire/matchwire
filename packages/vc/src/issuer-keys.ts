import type { JWK } from "jose";
import { readBodyCapped } from "./capped-body";
import type { FetchLike } from "./fetch";
import { isRecord } from "./guards";
import { assertFetchableUrl } from "./url-guard";

/**
 * Issuer key resolution supports exactly two schemes: `did:web` DID
 * documents and `https` issuer metadata / JWKS — fetched ONLY from the
 * origin of the registered issuerRef over https (the URL guard runs before
 * every request). Any failure throws {@link IssuerKeyResolutionError}; the
 * pipeline maps it to `invalid_proof` (a proof that cannot be established
 * is not a proof — deny-by-default).
 */

/**
 * Byte cap on one DID document, issuer metadata document or JWKS. The documents
 * that large identity providers publish are 1–13 KiB, certificate chains
 * included, so the cap is about twenty times the largest of them.
 */
export const ISSUER_DOCUMENT_MAX_BYTES = 256 * 1024;

/**
 * Why key resolution refused, using the same reason shape as `UrlGuardError`.
 * Callers discriminate on the reason, never on the message text. Only
 * `fetch_failed` / `document_malformed` ON THE METADATA FETCH make the
 * issuer eligible for the `/.well-known/jwks.json` fallback — everything
 * after a successfully fetched metadata document propagates (the metadata
 * is authoritative; a broken or lying one never re-selects the key source).
 */
export type IssuerKeyResolutionReason =
  /** issuerRef is neither did:web nor https. */
  | "unsupported_scheme"
  /** did:web DID syntax is invalid (method mismatch / no host). */
  | "did_web_malformed"
  /** Network failure or non-OK response. */
  | "fetch_failed"
  /** Response body is over {@link ISSUER_DOCUMENT_MAX_BYTES}; the rest was not read. */
  | "document_too_large"
  /** Response body is not a JSON object. */
  | "document_malformed"
  /** metadata.issuer does not echo the issuerRef (lying metadata). */
  | "metadata_issuer_mismatch"
  /** metadata.jwks exists but is not a plain object (array/null/primitive). */
  | "metadata_jwks_malformed"
  /** Metadata carries neither jwks nor jwks_uri. */
  | "metadata_incomplete"
  /** JWKS document has no keys array. */
  | "jwks_malformed"
  /** DID document carries no usable publicKeyJwk. */
  | "did_document_no_keys";

/**
 * Fixed message per reason with no runtime values interpolated. Message text
 * must not become an implicit API; the offending URL rides in the
 * {@link IssuerKeyResolutionError.url} field instead.
 */
export const ISSUER_KEY_RESOLUTION_MESSAGES: Record<IssuerKeyResolutionReason, string> = {
  unsupported_scheme: "issuerRef scheme is not did:web or https",
  did_web_malformed: "did:web DID is malformed",
  fetch_failed: "fetch failed or returned a non-OK status",
  document_too_large: "response is over the size cap",
  document_malformed: "response is not a JSON object",
  metadata_issuer_mismatch: "issuer metadata does not echo the issuerRef",
  metadata_jwks_malformed: "issuer metadata jwks is not a plain JSON object",
  metadata_incomplete: "issuer metadata carries neither jwks nor jwks_uri",
  jwks_malformed: "JWKS has no keys array",
  did_document_no_keys: "DID document carries no publicKeyJwk",
};

export class IssuerKeyResolutionError extends Error {
  override name = "IssuerKeyResolutionError";
  constructor(
    readonly reason: IssuerKeyResolutionReason,
    /** The fetch target the failure concerns — diagnostics only, never in the message. */
    readonly url?: string,
  ) {
    super(ISSUER_KEY_RESOLUTION_MESSAGES[reason]);
  }
}

function fail(reason: IssuerKeyResolutionReason, url?: string): never {
  throw new IssuerKeyResolutionError(reason, url);
}

/**
 * did:web → the DID document URL (did:web method spec): host is the first
 * colon segment (percent-decoded, so `%3A` carries a port), path segments
 * follow; no path → `/.well-known/did.json`, else `/<path…>/did.json`.
 */
export function didWebToUrl(did: string): string {
  const method = "did:web:";
  if (!did.startsWith(method)) fail("did_web_malformed");
  const segments = did.slice(method.length).split(":").map(decodeURIComponent);
  const [host, ...path] = segments;
  if (host === undefined || host === "") fail("did_web_malformed");
  if (path.length === 0) return `https://${host}/.well-known/did.json`;
  return `https://${host}/${path.join("/")}/did.json`;
}

async function fetchJson(
  url: string,
  allowedOrigin: string,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown>> {
  assertFetchableUrl(url, { allowedOrigin });
  let body: Uint8Array | null;
  try {
    const response = await fetchImpl(url);
    if (!response.ok) fail("fetch_failed", url);
    body = await readBodyCapped(response, ISSUER_DOCUMENT_MAX_BYTES);
  } catch (error) {
    if (error instanceof IssuerKeyResolutionError) throw error;
    fail("fetch_failed", url);
  }
  if (body === null) fail("document_too_large", url);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    fail("document_malformed", url);
  }
  if (!isRecord(parsed)) fail("document_malformed", url);
  return parsed;
}

function jwksOf(document: Record<string, unknown>, url?: string): JWK[] {
  const jwks = document.keys;
  if (!Array.isArray(jwks)) fail("jwks_malformed", url);
  return jwks.filter((k): k is JWK => k !== null && typeof k === "object");
}

/** Keys from a DID document's verificationMethod, assertionMethod-filtered when present. */
function didDocumentKeys(document: Record<string, unknown>, url?: string): JWK[] {
  const methods = Array.isArray(document.verificationMethod) ? document.verificationMethod : [];
  const embedded = methods.filter(
    (m): m is Record<string, unknown> => m !== null && typeof m === "object",
  );
  const assertion = Array.isArray(document.assertionMethod) ? document.assertionMethod : undefined;
  const assertionIds = assertion?.filter((a): a is string => typeof a === "string");
  const eligible =
    assertionIds !== undefined && assertionIds.length > 0
      ? embedded.filter((m) => typeof m.id === "string" && assertionIds.includes(m.id))
      : embedded;
  const keys = eligible
    .map((m) => m.publicKeyJwk)
    .filter((k): k is JWK => k !== null && typeof k === "object");
  if (keys.length === 0) fail("did_document_no_keys", url);
  return keys;
}

function isMetadataEndpointAbsent(error: unknown) {
  return (
    error instanceof IssuerKeyResolutionError &&
    (error.reason === "fetch_failed" || error.reason === "document_malformed")
  );
}

/**
 * Resolve the issuer's public JWKs.
 *
 * - `did:web:…` → the DID document (`verificationMethod` /
 *   `assertionMethod` `publicKeyJwk` entries);
 * - `https://…` → SD-JWT VC issuer metadata
 *   (`/.well-known/jwt-vc-issuer<path>`; its `issuer` must echo the
 *   issuerRef; `jwks` inline or `jwks_uri` pinned to the same origin).
 *   `/.well-known/jwks.json` on the issuer origin is the fallback for a
 *   metadata endpoint that is ABSENT (fetch failure / non-JSON-object
 *   response) — once a metadata document is obtained it is authoritative,
 *   and every later failure propagates. An answer over the size cap
 *   propagates too: it may be metadata, so it does not count as absent.
 */
export async function resolveIssuerJwks(issuerRef: string, fetchImpl: FetchLike): Promise<JWK[]> {
  if (issuerRef.startsWith("did:web:")) {
    const url = didWebToUrl(issuerRef);
    const origin = assertFetchableUrl(url).origin;
    return didDocumentKeys(await fetchJson(url, origin, fetchImpl), url);
  }
  if (issuerRef.startsWith("https://")) {
    const issuerUrl = assertFetchableUrl(issuerRef);
    const origin = issuerUrl.origin;
    const path = issuerUrl.pathname === "/" ? "" : issuerUrl.pathname.replace(/\/$/, "");
    const metadataUrl = `${origin}/.well-known/jwt-vc-issuer${path}`;
    let metadata: Record<string, unknown>;
    // The try covers ONLY the metadata fetch: "fallback-eligible" must mean
    // "the metadata endpoint is absent", never a failure past a successful
    // fetch. A wider catch would let jwks_uri failures and broken inline jwks
    // re-select the key source.
    try {
      metadata = await fetchJson(metadataUrl, origin, fetchImpl);
    } catch (error) {
      if (isMetadataEndpointAbsent(error)) {
        // Metadata endpoint absent → the plain JWKS fallback on the same origin.
        const fallbackUrl = `${origin}/.well-known/jwks.json`;
        return jwksOf(await fetchJson(fallbackUrl, origin, fetchImpl), fallbackUrl);
      }
      // A written-form UrlGuardError etc. is never papered over by the fallback. An
      // address refused at resolution arrives as `fetch_failed`, and the fallback on
      // the same name is refused the same way, before any connection.
      throw error;
    }
    if (metadata.issuer !== issuerRef) {
      // A lying metadata document is never papered over.
      fail("metadata_issuer_mismatch", metadataUrl);
    }
    if (metadata.jwks !== undefined) {
      if (!isRecord(metadata.jwks)) fail("metadata_jwks_malformed", metadataUrl);
      return jwksOf(metadata.jwks, metadataUrl);
    }
    if (typeof metadata.jwks_uri === "string") {
      return jwksOf(await fetchJson(metadata.jwks_uri, origin, fetchImpl), metadata.jwks_uri);
    }
    fail("metadata_incomplete", metadataUrl);
  }
  fail("unsupported_scheme");
}
