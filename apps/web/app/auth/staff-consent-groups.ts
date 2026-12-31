import { CORE_EVALUATOR_SEAT_OAUTH_SCOPES, type CoreEmployerOAuthScope } from "@matchwire/schema";

/**
 * Group permissions for display only. The staff scope allowlist remains authoritative, so
 * a label change must not change what a client may request.
 */
export interface StaffConsentGroup {
  /** Stable id — also the i18n key segment (`orgOauthConsent.group.<id>.*`). */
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
 * `offline_access` belongs to no group: the disclosure's keepalive line ("the
 * connection stays until revoked, actions are recorded as the staff member")
 * is its rendering, keeping the 23-string default grant (the plugin's
 * `scopes` in staff.server.ts) fully accounted for.
 */
export const STAFF_CONSENT_KEEPALIVE_SCOPE = "offline_access";

/**
 * The fallback bucket for scopes outside the mapping (`openid` today, any
 * future addition tomorrow): they render visibly there — nothing a grant
 * carries is ever silently hidden.
 */
export const STAFF_CONSENT_FALLBACK_GROUP_ID = "other";

/**
 * The one disclosure row a person in the EVALUATOR seat is shown:
 * the scopes that seat's tools bill, which `@matchwire/schema` derives from
 * the tool registry. The hiring team's seven groups above are not drawn for
 * that seat — an evaluator can use none of the rest.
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
