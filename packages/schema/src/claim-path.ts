import { z } from "zod";
import type { CandidateProfile } from "./candidate";

/**
 * `verification_annotations.claim_path` grammar:
 * an RFC 6901 JSON Pointer into the canonical `CandidateProfile` document,
 * e.g. `/skills/0`, `/currentSalary`, `/languages/1/fluency`.
 *
 * The empty pointer (`""`, the whole document per RFC 6901) is deliberately
 * rejected — an annotation must point at a specific claim.
 */

/** Non-empty RFC 6901 JSON Pointer: `/`-led segments, `~` only as `~0`/`~1`. */
const JSON_POINTER_PATTERN = /^(?:\/(?:[^~/]|~[01])*)+$/;

export const claimPathSchema = z
  .string()
  .regex(JSON_POINTER_PATTERN)
  .describe(
    'Non-empty RFC 6901 JSON Pointer into a canonical CandidateProfile, e.g. "/skills/0" or "/currentSalary". Each segment starts with "/"; "~" must be escaped as "~0" and "/" as "~1"; the empty (whole-document) pointer is rejected.',
  );

const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;

const unescapeSegment = (segment: string) => segment.replaceAll("~1", "/").replaceAll("~0", "~");

/**
 * Resolve a `claim_path` against a profile. Returns the pointed-at value, or
 * `undefined` when the path does not exist in this document (a valid pointer
 * may reference a claim the profile does not carry). Throws on syntactically
 * invalid pointers.
 */
export function resolveClaimPath(profile: CandidateProfile, claimPath: string): unknown {
  const path = claimPathSchema.parse(claimPath);
  let node: unknown = profile;
  for (const rawSegment of path.split("/").slice(1)) {
    const segment = unescapeSegment(rawSegment);
    if (Array.isArray(node)) {
      if (!ARRAY_INDEX_PATTERN.test(segment)) return undefined;
      node = node[Number(segment)];
    } else if (node !== null && typeof node === "object") {
      // Own keys only — JSON documents have no prototype chain (RFC 6901),
      // so "/constructor" or "/__proto__" must not resolve to anything.
      node = Object.hasOwn(node, segment) ? (node as Record<string, unknown>)[segment] : undefined;
    } else {
      return undefined;
    }
  }
  return node;
}
