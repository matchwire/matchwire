import { CORE_EMPLOYER_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { STAFF_CONSENT_GROUPS, STAFF_CONSENT_KEEPALIVE_SCOPE } from "./staff-consent-groups";

describe("staff consent group census", () => {
  it("maps every default-grant scope exactly once — groups plus keepalive equal the 23-string grant", () => {
    const members = STAFF_CONSENT_GROUPS.flatMap((group) => group.scopes);
    // Duplicate-free: a scope rendering under two groups would double-count
    // the disclosure.
    expect(new Set(members).size).toBe(members.length);
    // Complete and exact against the census population: the allowlist plus
    // the offline_access the plugin's `scopes` carries (staff.server.ts). A vocabulary move on either side fails here instead of
    // silently leaving a scope unmapped (or mapping a retired one).
    const rendered = [...members, STAFF_CONSENT_KEEPALIVE_SCOPE].sort();
    const population = [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"].sort();
    expect(rendered).toEqual(population);
    // 22 employer scopes + offline_access.
    expect(rendered).toHaveLength(23);
  });

  it("keeps the mock's seven presentation groups", () => {
    expect(STAFF_CONSENT_GROUPS.map((group) => group.id)).toEqual([
      "postings",
      "matches",
      "messages",
      "pipeline",
      "insights",
      "people",
      "notifications",
    ]);
  });
});
