import { decodeJsonSegment, isRecord } from "./guards";
import { gunzipSync } from "node:zlib";
import type { VcCredentialStatusRef } from "@matchwire/schema";
import type { JWK } from "jose";
import { readBodyCapped } from "./capped-body";
import { type FetchLike, defaultFetch } from "./fetch";
import { resolveIssuerJwks } from "./issuer-keys";
import { isAcceptedProofAlg, verifyCompactJws } from "./jws";
import { assertFetchableUrl } from "./url-guard";

/**
 * W3C Bitstring Status List reader: the
 * status list credential is fetched (guarded: https, public), its signature
 * verified against the SAME issuer trust rules (the credential issuer's
 * keys), its gzip+base64url bitstring decoded, and the entry's bit read
 * (MSB-first within each byte, per spec). ANY anomaly — unreachable, over
 * the size cap, unverifiable, purpose mismatch, undecodable, index out of
 * range — is the single non-committal outcome `{ ok: false }`; the caller
 * decides what fail-closed means (promotion refuses `status_unavailable`; the daily
 * recheck leaves earned state untouched).
 */

export type StatusCheckResult = { ok: true; flagged: boolean } | { ok: false };

const STATUS_UNAVAILABLE: StatusCheckResult = { ok: false };

/** Decompression ceiling — a compromised issuer must not gzip-bomb the worker. */
const MAX_STATUS_LIST_BYTES = 16 * 1024 * 1024;

/**
 * Byte cap on the signed status list credential as it is served: a gzip stream
 * in base64url twice, once as `encodedList` and once as the JWS payload. The
 * spec's minimum list (131,072 entries) takes at most about 30 KiB. This cap
 * holds 37 million entries whatever their bits, and the longest list that
 * {@link MAX_STATUS_LIST_BYTES} allows (134 million) with 2% of them set.
 */
export const STATUS_LIST_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Read one bit of a gzip+base64url encodedList (optionally multibase
 * `u`-prefixed). Exported for the decode property tests. Returns undefined
 * when the list cannot be decoded or the index is out of range.
 */
export function decodeStatusListBit(encodedList: string, bitIndex: number): 0 | 1 | undefined {
  if (!Number.isInteger(bitIndex) || bitIndex < 0) return undefined;
  const compact = encodedList.startsWith("u") ? encodedList.slice(1) : encodedList;
  let bytes: Buffer;
  try {
    bytes = gunzipSync(Buffer.from(compact, "base64url"), {
      maxOutputLength: MAX_STATUS_LIST_BYTES,
    });
  } catch {
    return undefined;
  }
  const byteIndex = Math.floor(bitIndex / 8);
  const byte = bytes[byteIndex];
  if (byte === undefined) return undefined;
  const msbFirstShift = 7 - (bitIndex % 8);
  return ((byte >> msbFirstShift) & 1) as 0 | 1;
}

function credentialSubjectOf(
  payload: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const vc = payload.vc;
  const container = isRecord(vc) ? vc : payload;
  const subject = container.credentialSubject;
  return isRecord(subject) ? subject : undefined;
}

/**
 * Fetch + verify the status list credential and read the referenced bit
 * against the issuer's already-resolved keys.
 */
export async function readStatusListBit(
  ref: VcCredentialStatusRef,
  issuerJwks: readonly JWK[],
  deps: { fetch?: FetchLike } = {},
): Promise<StatusCheckResult> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  let body: string;
  try {
    assertFetchableUrl(ref.url);
    const response = await fetchImpl(ref.url);
    if (!response.ok) return STATUS_UNAVAILABLE;
    const bytes = await readBodyCapped(response, STATUS_LIST_RESPONSE_MAX_BYTES);
    if (bytes === null) return STATUS_UNAVAILABLE;
    body = new TextDecoder().decode(bytes).trim();
  } catch {
    return STATUS_UNAVAILABLE;
  }

  // The status list credential is itself a JOSE-secured credential; its
  // signature must verify under the same issuer keys ("verify ITS
  // signature against the same trust rules").
  const header = decodeJsonSegment(body.split(".")[0] ?? "");
  const alg = header?.alg;
  if (typeof alg !== "string" || !isAcceptedProofAlg(alg)) return STATUS_UNAVAILABLE;
  const payload = await verifyCompactJws(body, alg, [...issuerJwks]);
  if (payload === undefined) return STATUS_UNAVAILABLE;

  const subject = credentialSubjectOf(payload);
  if (
    subject === undefined ||
    subject.statusPurpose !== ref.statusPurpose ||
    typeof subject.encodedList !== "string"
  )
    return STATUS_UNAVAILABLE;
  const bit = decodeStatusListBit(subject.encodedList, ref.statusListIndex);
  if (bit === undefined) return STATUS_UNAVAILABLE;
  return { ok: true, flagged: bit === 1 };
}

/**
 * Standalone status check for the daily revocation recheck:
 * resolves the issuer's keys itself (from the evidence document's
 * issuerRef), then reads the bit. `{ ok: false }` on ANY anomaly — the
 * recheck treats that as "leave earned state untouched".
 */
export async function checkCredentialStatus(
  ref: VcCredentialStatusRef,
  issuerRef: string,
  deps: { fetch?: FetchLike } = {},
): Promise<StatusCheckResult> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  try {
    const jwks = await resolveIssuerJwks(issuerRef, fetchImpl);
    return await readStatusListBit(ref, jwks, { fetch: fetchImpl });
  } catch {
    return STATUS_UNAVAILABLE;
  }
}
