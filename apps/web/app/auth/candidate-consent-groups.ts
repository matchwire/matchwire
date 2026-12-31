import type { CoreCandidateOAuthScope } from "@matchwire/schema";

/**
 * The candidate consent screen's presentation grouping: the seven
 * purpose-level groups drawn over the 16 grantable scopes, including a separate privacy row. UX granularity, not a
 * vocabulary: the scope contract stays `CORE_CANDIDATE_OAUTH_SCOPES`
 * (`@matchwire/schema`), and this mapping only decides which disclosure row a
 * granted scope renders under. A census test pins the mapping's members plus
 * the keepalive scope to `[...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"]`
 * exactly, so a vocabulary move cannot silently leave a scope unmapped.
 */
export interface CandidateConsentGroup {
  /** Stable id — also the i18n key segment (`oauthConsent.group.<id>.*`). */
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
  // The person's self-disclosure state: the current visibility row,
  // plus the two writes `disclosure:write` opens — adding a company exclusion
  // designation and the person-level disclosure ladder,
  // set_disclosure_policy. Removal has no scope string at all
  // (human-UI-only), so the consent row's copy promises only the add.
  { id: "privacy", scopes: ["disclosure:read", "disclosure:write"] },
] as const satisfies readonly CandidateConsentGroup[];

/**
 * `offline_access` belongs to no group: the disclosure's keepalive line ("the
 * connection stays until revoked") is its rendering, keeping the 17-string
 * default grant (the plugin's `scopes` in candidate.server.ts) fully accounted for.
 */
export const CANDIDATE_CONSENT_KEEPALIVE_SCOPE = "offline_access";

/**
 * The fallback bucket for scopes outside the mapping (`openid` today, any
 * future addition tomorrow): they render visibly there — nothing a grant
 * carries is ever silently hidden.
 */
export const CANDIDATE_CONSENT_FALLBACK_GROUP_ID = "other";
