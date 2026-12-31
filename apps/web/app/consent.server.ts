import { type ConsentOverview, getConsentOverviewForPerson, getDb } from "@matchwire/db";

/**
 * Server-side consent data access (ADR-0077): React Router loaders call the
 * `@matchwire/db` choke reads directly. The web tier holds NO consent write
 * wrapper any more: the closing direction is the sharing-end
 * clock's, not a manual verb, and an opening grant comes from the milestone
 * seam or from granting an organization's request for the name
 * (`decisions.server.ts`, or `share_material` over MCP) —
 * `grantConsent`/`withdrawConsent` stay the canonical db verb pair.
 */

export interface ConsentSettings {
  overview: ConsentOverview;
}

/**
 * Everything the visibility-settings page renders; `null` = the person is
 * gone (stale session). No full-market enumeration rides along: the one
 * picker over organizations searches the bounded `/api/organizations` route
 * on demand (ADR-0203 §5 — the full-enumeration supply is retired).
 */
export async function loadConsentSettings(personId: string): Promise<ConsentSettings | null> {
  const overview = await getConsentOverviewForPerson(getDb(), personId);
  if (overview === null) return null;
  return { overview };
}
