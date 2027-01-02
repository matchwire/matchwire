import { CORE_EVALUATOR_SEAT_OAUTH_SCOPES, type CoreEmployerOAuthScope } from "@matchwire/schema";

/**
 * The areas of an organization, as a staff member is told of them. For
 * display only: the staff scope allowlist remains authoritative, so a label
 * change must not change what a client may request. The consent screen names
 * an area for each one a request reads (`consent-summary.ts`), and Settings ›
 * AI agents lists a grant's lines in this order (`oauth-permissions.ts`).
 */
export interface StaffConsentGroup {
  /** Stable id — also the i18n key segment (`orgOauthConsent.view.<id>`). */
  id: string;
  scopes: readonly CoreEmployerOAuthScope[];
}

export const STAFF_CONSENT_GROUPS = [
  {
    id: "postings",
    scopes: [
      "posting:read",
      "posting:write",
      "company:read",
      "company:write",
      "brief:read",
      "brief:write",
    ],
  },
  {
    // intent:read/intent:write (interest signals — the express/annotate
    // verbs) live here: on the employer face this row reads the candidates
    // matched to the company's jobs and the interest that arrived, and tends
    // the pool — it is not a profile surface.
    id: "matches",
    scopes: ["search:read", "pool:read", "pool:write", "intent:read", "intent:write"],
  },
  { id: "messages", scopes: ["thread:read", "thread:write"] },
  {
    // material:write (requesting materials from candidates) is a pipeline
    // action on this face — the request belongs to moving a selection.
    // evaluation:read/write: evaluating candidates and running
    // the evaluation-request lifecycle is selection work, so the split-out
    // category discloses under the same row.
    id: "pipeline",
    scopes: [
      "pipeline:read",
      "pipeline:write",
      "material:write",
      "evaluation:read",
      "evaluation:write",
    ],
  },
  { id: "insights", scopes: ["analytics:read"] },
  { id: "people", scopes: ["staff:read"] },
  { id: "notifications", scopes: ["notification:read", "notification:write"] },
] as const satisfies readonly StaffConsentGroup[];

/**
 * `offline_access` belongs to no area: it renews the connection and opens no
 * tool. Settings › AI agents lists it on a line of its own; the consent screen
 * does not name it. With it the 23-string default grant (the plugin's `scopes`
 * in staff.server.ts) is fully accounted for.
 */
export const STAFF_CONSENT_KEEPALIVE_SCOPE = "offline_access";

/**
 * The one area of a person in the EVALUATOR seat: the scopes that seat's
 * tools bill, which `@matchwire/schema` derives from the tool registry. The
 * hiring team's seven areas above do not apply to that seat — an evaluator
 * can use none of the rest.
 */
export const EVALUATOR_CONSENT_GROUP = {
  id: "requestedEvaluations",
  scopes: CORE_EVALUATOR_SEAT_OAUTH_SCOPES,
} as const satisfies StaffConsentGroup;

/**
 * Of the scopes a client asked for, the ones accepting grants a person in the
 * evaluator seat: that seat's own, and the keepalive. What the evaluator's
 * screen draws and what its acceptance posts are both this list, so the two
 * cannot differ.
 */
export function evaluatorConsentScopes(requested: readonly string[]): string[] {
  const usable: readonly string[] = [
    ...CORE_EVALUATOR_SEAT_OAUTH_SCOPES,
    STAFF_CONSENT_KEEPALIVE_SCOPE,
  ];
  return requested.filter((scope) => usable.includes(scope));
}
