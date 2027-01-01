import type { CappableResponse } from "./capped-body";
import { guardedFetch } from "./guarded-fetch";

/**
 * Every engine fetch for DID documents, issuer metadata, JWKS, or status list
 * credentials goes through the single injected `FetchLike` seam, so tests
 * inject in-memory issuers and the SSRF
 * policy (`url-guard.ts`) sits in front of exactly one call site per fetch.
 * Structurally compatible with the global `fetch`.
 */

interface FetchLikeResponse extends CappableResponse {
  ok: boolean;
  status: number;
}

/**
 * Optional request init — headers only. The VC engine's own fetches are all
 * unauthenticated GETs and never pass it; an authenticated reuser of this
 * seam can carry its bearer header through it as a backward-compatible
 * extension.
 */
interface FetchLikeInit {
  headers?: Record<string, string>;
}

export type FetchLike = (url: string, init?: FetchLikeInit) => Promise<FetchLikeResponse>;

/** One fetch's bound, the person-webhook attempt's: the guarded fetch has none of its own. */
const FETCH_TIMEOUT_MS = 10_000;

/**
 * The default seam: the guarded fetch, which checks every address the name
 * resolves to and hands a redirect back unfollowed — a not-`ok` answer, so
 * no fetch ever leaves the origin that was checked.
 */
export const defaultFetch: FetchLike = (url, init) =>
  guardedFetch(url, { headers: init?.headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
