/**
 * Shared structural guards of the engine's modules. Deliberately not exported
 * from `index.ts` — internal plumbing, not API.
 */

/** A plain JSON object — excludes `null`, arrays, and primitives. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Decode ONE base64url JSON segment (a JOSE header or payload) to a plain
 * object — `undefined` on malformed base64url, malformed JSON, or a non-
 * object document. THE shared decoder of the vc engine's three JOSE-segment
 * readers.
 */
export function decodeJsonSegment(segment: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
