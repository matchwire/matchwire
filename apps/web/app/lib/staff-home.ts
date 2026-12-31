/**
 * Share the staff destination across entry points so a settings link and a normal sign-in
 * open the same home.
 */
export const STAFF_HOME_HREF = "/org";

/**
 * The staff decisions list's URL (D-126) — the staff-side twin of
 * `CANDIDATE_DECISIONS_HREF`. Every staff-side link, POST target and panel
 * read of the decisions surface reads this constant or
 * {@link staffDecisionDetailHref}.
 */
export const STAFF_DECISIONS_HREF = "/org/decisions";

/** One staff decision's full-page URL: `/org/decisions/<kind>/<ref>`. */
export function staffDecisionDetailHref(kind: string, ref: string): string {
  return `${STAFF_DECISIONS_HREF}/${kind}/${ref}`;
}
