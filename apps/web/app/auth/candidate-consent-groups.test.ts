import { CORE_CANDIDATE_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_CONSENT_GROUPS,
  CANDIDATE_CONSENT_KEEPALIVE_SCOPE,
} from "./candidate-consent-groups";

describe("candidate consent group census", () => {
  it("maps every default-grant scope exactly once — groups plus keepalive equal the 17-string grant", () => {
    const members = CANDIDATE_CONSENT_GROUPS.flatMap((group) => group.scopes);
    // Duplicate-free: a scope rendering under two groups would double-count
    // the disclosure.
    expect(new Set(members).size).toBe(members.length);
    // Complete and exact against the census population: the allowlist plus
    // the offline_access the plugin's `scopes` carries (candidate.server.ts). A vocabulary move on either side fails here instead of
    // silently leaving a scope unmapped (or mapping a retired one).
    const rendered = [...members, CANDIDATE_CONSENT_KEEPALIVE_SCOPE].sort();
    const population = [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"].sort();
    expect(rendered).toEqual(population);
    expect(rendered).toHaveLength(17);
  });

  it("keeps the seven presentation groups — the mock's six plus the privacy row", () => {
    expect(CANDIDATE_CONSENT_GROUPS.map((group) => group.id)).toEqual([
      "market",
      "profile",
      "selection",
      "messages",
      "materials",
      "notifications",
      "privacy",
    ]);
  });
});
