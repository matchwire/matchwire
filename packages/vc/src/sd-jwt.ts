import { isRecord } from "./guards";
import { createHash } from "node:crypto";

/**
 * SD-JWT disclosure integrity requires every presented disclosure to
 * hash (with `_sd_alg`, sha-256 only) to a digest embedded in the
 * issuer-signed payload — directly in an `_sd` array / `{"...": digest}`
 * array element, or transitively inside an already-matched disclosure's
 * value (recursive disclosure). An unmatched or malformed disclosure means
 * the presentation was tampered with → the pipeline yields `invalid_proof`.
 *
 * Claim RECONSTRUCTION is deliberately not done here: semantic
 * claim↔credential correspondence is validation, out of scope (spec
 * Constraint 2) — only integrity is checked.
 */

function disclosureDigest(disclosure: string): string {
  return createHash("sha256").update(disclosure).digest("base64url");
}

/** Collect every embedded disclosure digest reachable from `node`. */
function collectDigests(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      const embedded = isRecord(item) && Object.keys(item).length === 1 ? item["..."] : undefined;
      if (typeof embedded === "string") {
        into.add(embedded);
      } else {
        collectDigests(item, into);
      }
    }
    return;
  }
  if (!isRecord(node)) return;
  const record = node;
  if (Array.isArray(record._sd)) {
    for (const digest of record._sd) {
      if (typeof digest === "string") into.add(digest);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "_sd") continue;
    collectDigests(value, into);
  }
}

/**
 * True when every disclosure is anchored to the signed payload. Fixpoint
 * over recursive disclosures: a matched disclosure's VALUE may embed
 * further `_sd` digests.
 */
export function sdJwtDisclosuresValid(
  payload: Record<string, unknown>,
  disclosures: readonly string[],
): boolean {
  if (disclosures.length === 0) return true;
  const sdAlg = payload._sd_alg ?? "sha-256";
  if (sdAlg !== "sha-256") return false;

  const digests = new Set<string>();
  collectDigests(payload, digests);

  let pending = disclosures.map((raw) => ({ raw, digest: disclosureDigest(raw) }));
  for (;;) {
    const still: typeof pending = [];
    let progressed = false;
    for (const item of pending) {
      if (!digests.has(item.digest)) {
        still.push(item);
        continue;
      }
      progressed = true;
      try {
        const decoded: unknown = JSON.parse(Buffer.from(item.raw, "base64url").toString("utf8"));
        if (!Array.isArray(decoded) || decoded.length < 2) return false;
        collectDigests(decoded[decoded.length - 1], digests);
      } catch {
        return false;
      }
    }
    if (still.length === 0) return true;
    if (!progressed) return false;
    pending = still;
  }
}
