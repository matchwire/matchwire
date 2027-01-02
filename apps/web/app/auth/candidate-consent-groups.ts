import type { CoreCandidateOAuthScope } from "@matchwire/schema";

/**
 * The areas of a candidate's account, as a person is told of them: seven
 * areas over the 16 grantable scopes, with the person's disclosure settings
 * as an area of their own. A way to present, not a vocabulary: the scope
 * contract stays `CORE_CANDIDATE_OAUTH_SCOPES` (`@matchwire/schema`). The
 * consent screen names an area for each one a request reads
 * (`consent-summary.ts`), and Settings › AI agents lists a grant's lines in
 * this order (`oauth-permissions.ts`). A census test pins the members plus
 * the keepalive scope to `[...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"]`
 * exactly, so a vocabulary move cannot silently leave a scope in no area.
 */
export interface CandidateConsentGroup {
  /** Stable id — also the i18n key segment (`oauthConsent.view.<id>`). */
  id: string;
  scopes: readonly CoreCandidateOAuthScope[];
}

export const CANDIDATE_CONSENT_GROUPS = [
  { id: "market", scopes: ["search:read", "analytics:read"] },
  { id: "profile", scopes: ["profile:read", "profile:write", "intent:read", "intent:write"] },
  { id: "selection", scopes: ["application:read", "application:write"] },
  { id: "messages", scopes: ["conversation:read", "conversation:write"] },
  { id: "materials", scopes: ["material:read", "material:write"] },
  { id: "notifications", scopes: ["notification:read", "notification:write"] },
  // Write access covers disclosure stages and both adding and removing
  // companies from the candidate's matching exclusions.
  { id: "privacy", scopes: ["disclosure:read", "disclosure:write"] },
] as const satisfies readonly CandidateConsentGroup[];

/**
 * `offline_access` belongs to no area: it renews the connection and opens no
 * tool. Settings › AI agents lists it on a line of its own; the consent screen
 * does not name it. With it the 17-string default grant (the plugin's `scopes`
 * in candidate.server.ts) is fully accounted for.
 */
export const CANDIDATE_CONSENT_KEEPALIVE_SCOPE = "offline_access";
