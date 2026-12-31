// Deterministic output-length ceiling (ADR-0153) — numeric-pin style: the
// literal mirrors the lane's shipped runtime cap (over → null in the seam), so
// an eval output that could never ship fails deterministically.
// Plain JS on purpose (promptfoo loads it directly); the vitest type surface
// is length-cap.d.mts.

/** Builds the assert that fails an output longer than `max` characters. */
export function lengthCap(max) {
  return {
    type: "javascript",
    value: (output) => String(output).length <= max,
    metric: `length-cap: ${max}`,
  };
}
