/**
 * The retired founding claims and their matcher, held once for the two sweeps
 * that read them: `retired-founding-copy.test.ts` (the unit lane's carriers)
 * and `retired-founding-copy.release.test.ts` (the one carrier a release
 * commit rewrites). Which phrases are retired, and why each is a phrase, is
 * the first file's subject (ADR-0119, ADR-0135).
 */

// Assembled so this guard never carries a banned phrase as literal text, and so
// a bulk replacement over the retired words cannot rewrite the ban into
// vacuity. Only the full phrases are banned, so the fragments are safe to name.
export const NEGOTI = "nego" + "ti";
export const SCOUTS = "sc" + "outs";

/**
 * Match phrases because the same stems appear in active profile fields and in records of
 * retired features. The singular self-hosting phrase also catches the plural. Cover both
 * slash spellings because the surrounding verbs can vary.
 */
export const RETIRED_CLAIMS = [
  `${SCOUTS} and pitches`,
  `A2A${"-native"}`,
  `${NEGOTI}ation feature`,
  `agent/${NEGOTI}ation`,
  `${NEGOTI}ation/agent`,
];

/**
 * Headings and sentence starts vary in case. Collapse whitespace so a
 * line break cannot hide a phrase. `retired-founding-copy.test.ts` checks
 * that current uses of the same words still pass.
 */
export function retiredClaims(text: string): string[] {
  const haystack = text.toLowerCase().replace(/\s+/g, " ");
  return RETIRED_CLAIMS.filter((claim) => haystack.includes(claim.toLowerCase()));
}
