import { decodeJsonSegment, isRecord } from "./guards";
import { createHash } from "node:crypto";
import { type VcCredentialStatusRef, vcCredentialStatusRefSchema } from "@matchwire/schema";

/**
 * Format detection and structural parsing perform no cryptography and no network here: `parseCredential` is the
 * pure first stage that yields the `issuerRef` for the registry gate (checked BEFORE any fetch). The format
 * seam is this dispatch — a later `jp_qualification_qr` arm for Japan's national-qualification QR format plugs
 * in as another branch. Until one exists, such input is the typed `unsupported_format`, never a throw.
 */

/** Stage2 implements the JOSE family only (SD-JWT VC, VC-JWT). */
type VcFormat = "sd-jwt-vc" | "vc-jwt";

export const VC_PROOF_ALGS = ["ES256", "EdDSA"] as const;
export type VcProofAlg = (typeof VC_PROOF_ALGS)[number];

/**
 * The structural parse of one presented credential. `payload` and
 * `disclosures` live only for the pipeline's duration (verify-and-discard);
 * nothing here is persisted — the db writer stores `credentialDigest` and
 * references only.
 */
export interface ParsedCredential {
  format: VcFormat;
  /** The issuer identifier exactly as presented (`iss` / `vc.issuer`). */
  issuerRef: string;
  /** `vct` (SD-JWT VC) or the most specific `vc.type` entry (VC-JWT). */
  credentialType: string;
  /** Header `alg` as presented — narrowed to {@link VcProofAlg} at verify time. */
  alg: string;
  /** The Bitstring Status List entry, or null when the credential carries none. */
  credentialStatusRef: VcCredentialStatusRef | null;
  /** sha256 hex of the presented compact serialization (audit without retention). */
  credentialDigest: string;
  /** The issuer-signed JWT part (for verification + window checks). */
  jwt: string;
  /** Decoded JWT payload — in-memory only, never persisted. */
  payload: Record<string, unknown>;
  /** SD-JWT disclosures (raw base64url strings); empty for vc-jwt. */
  disclosures: string[];
}

export type ParseCredentialResult =
  | { ok: true; credential: ParsedCredential }
  | { ok: false; reason: "unsupported_format" };

const UNSUPPORTED: ParseCredentialResult = { ok: false, reason: "unsupported_format" };

const COMPACT_JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** sha256 hex of the presented credential — the evidence digest. */
function credentialDigestOf(credential: string): string {
  return createHash("sha256").update(credential).digest("hex");
}

/**
 * Extract the Bitstring Status List reference, if any. Entries with other
 * `type`s or non-revocation purposes (e.g. `message`) are ignored; a
 * PRESENT BitstringStatusListEntry that we cannot fully honor —
 * unparseable fields, a non-decimal `statusListIndex`, a multi-bit
 * `statusSize`, or MORE THAN ONE revocation/suspension entry (the evidence
 * document and the recheck track exactly one bit) — is `unsupported_format`
 * (fail-closed: a credential whose status semantics we cannot honor is
 * never promoted).
 */
function extractStatusRef(
  credentialStatus: unknown,
): { ok: true; ref: VcCredentialStatusRef | null } | { ok: false } {
  const entries = Array.isArray(credentialStatus)
    ? credentialStatus
    : credentialStatus === undefined || credentialStatus === null
      ? []
      : [credentialStatus];
  const relevant = entries.filter(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) &&
      entry.type === "BitstringStatusListEntry" &&
      (entry.statusPurpose === "revocation" || entry.statusPurpose === "suspension"),
  );
  if (relevant.length === 0) return { ok: true, ref: null };
  if (relevant.length > 1) return { ok: false };
  const [candidate] = relevant as [Record<string, unknown>];
  // statusSize > 1 makes statusListIndex a multi-bit position — reading it
  // as a bit index would be fail-open on a revoked credential.
  if (candidate.statusSize !== undefined && candidate.statusSize !== 1) return { ok: false };
  // W3C: statusListIndex is a decimal-digit string (a number is tolerated);
  // Number()'s looser grammar ("", "0x10", "1e2") must not pick a bit.
  const rawIndex = candidate.statusListIndex;
  const index =
    typeof rawIndex === "string" && /^\d+$/.test(rawIndex)
      ? Number(rawIndex)
      : typeof rawIndex === "number"
        ? rawIndex
        : Number.NaN;
  const parsed = vcCredentialStatusRefSchema.safeParse({
    url: candidate.statusListCredential,
    statusListIndex: index,
    statusPurpose: candidate.statusPurpose,
  });
  if (!parsed.success) return { ok: false };
  return { ok: true, ref: parsed.data };
}

function parseJwtParts(
  jwt: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | undefined {
  if (!COMPACT_JWT_PATTERN.test(jwt)) return undefined;
  const [headerSegment, payloadSegment] = jwt.split(".") as [string, string, string];
  const header = decodeJsonSegment(headerSegment);
  const payload = decodeJsonSegment(payloadSegment);
  const isNotWellFormedJwt =
    header === undefined || payload === undefined || typeof header.alg !== "string";
  if (isNotWellFormedJwt) return undefined;
  return { header, payload };
}

function disclosuresFrom(parts: string[]) {
  const tail = parts[parts.length - 1] ?? "";
  const middle = parts.slice(1, -1);
  const disclosures = tail === "" || COMPACT_JWT_PATTERN.test(tail) ? middle : [...middle, tail];
  return disclosures;
}

/**
 * Detect the format and parse structure. Typed outcome, never a throw: anything that is not a well-formed
 * SD-JWT VC or VC-JWT — including National Qualification QR payloads until that arm exists — is
 * `unsupported_format`.
 */
export function parseCredential(raw: string): ParseCredentialResult {
  const trimmed = raw.trim();
  if (trimmed === "") return UNSUPPORTED;

  if (trimmed.includes("~")) {
    // SD-JWT serialization: <issuer-jwt>~<disclosure>~…~[<kb-jwt>]. A
    // trailing "~" means no key-binding JWT; the bearer-reference model
    // (research 07 §6) ignores a KB-JWT either way.
    const parts = trimmed.split("~");
    const jwt = parts[0] ?? "";
    const disclosures = disclosuresFrom(parts);
    if (disclosures.some((d) => d === "" || !BASE64URL_PATTERN.test(d))) return UNSUPPORTED;
    const jwtParts = parseJwtParts(jwt);
    if (jwtParts === undefined) return UNSUPPORTED;
    const { header, payload } = jwtParts;
    if (typeof payload.iss !== "string" || typeof payload.vct !== "string") return UNSUPPORTED;
    const status = extractStatusRef(payload.credentialStatus);
    if (!status.ok) return UNSUPPORTED;
    return {
      ok: true,
      credential: {
        format: "sd-jwt-vc",
        issuerRef: payload.iss,
        credentialType: payload.vct,
        alg: header.alg as string,
        credentialStatusRef: status.ref,
        credentialDigest: credentialDigestOf(trimmed),
        jwt,
        payload,
        disclosures,
      },
    };
  }

  const jwtParts = parseJwtParts(trimmed);
  if (jwtParts === undefined) return UNSUPPORTED;
  const { header, payload } = jwtParts;
  const vc = payload.vc;
  if (!isRecord(vc)) return UNSUPPORTED;
  const vcObject = vc;
  const issuerId = isRecord(vcObject.issuer) ? vcObject.issuer.id : undefined;
  const issuerRef =
    typeof payload.iss === "string"
      ? payload.iss
      : typeof vcObject.issuer === "string"
        ? vcObject.issuer
        : typeof issuerId === "string"
          ? issuerId
          : undefined;
  if (issuerRef === undefined) return UNSUPPORTED;
  const types = Array.isArray(vcObject.type)
    ? vcObject.type.filter((t): t is string => typeof t === "string")
    : typeof vcObject.type === "string"
      ? [vcObject.type]
      : [];
  const credentialType =
    [...types].reverse().find((t) => t !== "VerifiableCredential") ?? "VerifiableCredential";
  const status = extractStatusRef(vcObject.credentialStatus);
  if (!status.ok) return UNSUPPORTED;
  return {
    ok: true,
    credential: {
      format: "vc-jwt",
      issuerRef,
      credentialType,
      alg: header.alg as string,
      credentialStatusRef: status.ref,
      credentialDigest: credentialDigestOf(trimmed),
      jwt: trimmed,
      payload,
      disclosures: [],
    },
  };
}
