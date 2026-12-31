import {
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  CORE_EVALUATOR_SEAT_OAUTH_SCOPES,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { requiredScopeForTool, toolServesRealm } from "./tool";
import { productTools } from "./tools";

// Staff can grant only the scopes of registered employer tools.
describe("CORE_EMPLOYER_OAUTH_SCOPES census (registry derivation)", () => {
  // Use strings so we can check for a module's provisioning scope
  // even though it falls outside ApiScope.
  const derived = new Set<string>(
    productTools
      .filter((tool) => toolServesRealm(tool, "employer"))
      .map((tool) => requiredScopeForTool(tool)),
  );

  /**
   * Only the module that provides job webhooks needs `notification:write`
   * on the employer side. Core also uses this scope for personal webhooks,
   * so it stays in the shared vocabulary even though the core employer
   * registry cannot supply it.
   */
  const MODULE_BILLED_EMPLOYER_SCOPES = ["notification:write"] as const;

  it("equals the registry derivation over realm employer|both plus the scopes a module's tools bill, in full", () => {
    expect([...CORE_EMPLOYER_OAUTH_SCOPES].sort()).toEqual(
      [...derived, ...MODULE_BILLED_EMPLOYER_SCOPES].sort(),
    );
    // Not vacuous: no core employer-face tool bills the module-billed scope,
    // so a core tool that took it would surface here as a duplicate.
    for (const scope of MODULE_BILLED_EMPLOYER_SCOPES) expect(derived.has(scope)).toBe(false);
  });

  it("scim:write and the wildcard are structurally absent from the derivation (ADR-0175 R3)", () => {
    // No MCP tool exists whose required scope is the provisioning scope a
    // loaded module adds (scim:write), and the wildcard is not a tool scope at all — so neither can EVER surface in
    // the derived set. The assertions document the structural exclusion the
    // equality above would otherwise carry silently.
    expect(derived.has("scim:write")).toBe(false);
    for (const scope of derived) {
      expect(scope.startsWith("scim:")).toBe(false);
      expect(scope).not.toBe("*");
    }
  });

  it("conversation:* is structurally absent from the employer derivation", () => {
    // The person's own chats are the candidate face's alone: no tool that
    // serves the employer realm bills their category.
    for (const scope of derived) {
      expect(scope.startsWith("conversation:")).toBe(false);
    }
    expect(derived.has("thread:read")).toBe(true);
    expect(derived.has("thread:write")).toBe(true);
  });
});

describe("CORE_EVALUATOR_SEAT_OAUTH_SCOPES census (registry derivation)", () => {
  it("equals the scopes of the tools that open to the evaluator seat, in full", () => {
    // What the consent screen grants an evaluator is what that seat's tools
    // bill: a tool opened to the seat, closed to it, or moved to another
    // category changes the derivation and fails here until the constant follows.
    const derived = new Set<string>(
      productTools
        .filter((tool) => tool.evaluatorSeat === true)
        .map((tool) => requiredScopeForTool(tool)),
    );
    expect(derived.size).toBeGreaterThan(0);
    expect([...CORE_EVALUATOR_SEAT_OAUTH_SCOPES].sort()).toEqual([...derived].sort());
  });
});

describe("CORE_CANDIDATE_OAUTH_SCOPES census (⊆ the candidate-face derivation)", () => {
  const derived = new Set(
    productTools
      .filter((tool) => toolServesRealm(tool, "candidate"))
      .map((tool) => requiredScopeForTool(tool)),
  );

  it("every member is derivable from the candidate-face registry", () => {
    // ⊆ rather than equality: the list stays hand-curated (narrower than the
    // face is allowed — an enumeration is a choice), but it can never name a
    // scope no candidate-face tool bills, so a vocabulary move that retires
    // a member's tool fails here instead of leaving a dead consent row.
    for (const scope of CORE_CANDIDATE_OAUTH_SCOPES) {
      expect(derived.has(scope), `${scope} must be billed by a candidate-face tool`).toBe(true);
    }
  });

  it("analytics:read is in the allowlist AND exactly one candidate-realm tool bills it", () => {
    // An empty registry could otherwise satisfy the comparison.
    expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("analytics:read");
    const candidateAnalytics = productTools
      .filter(
        (tool) => tool.realm === "candidate" && requiredScopeForTool(tool) === "analytics:read",
      )
      .map((tool) => tool.name);
    expect(candidateAnalytics).toEqual(["get_candidate_report"]);
  });

  it("disclosure:read is in the allowlist AND exactly the three candidate reads bill it", () => {
    // The analytics:read posture, one category over: the grant is in the
    // allowlist, and the set of candidate-realm tools it opens is pinned by
    // IDENTITY — never a floor. Retiring any tool, re-realming one, or a
    // `requiredScopeForTool` regression that stops billing disclosure:read
    // all fail on the equality; no employer-realm tool can enter this set
    // because its realm fails the filter's first conjunct.
    expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("disclosure:read");
    const candidateDisclosure = productTools
      .filter(
        (tool) => tool.realm === "candidate" && requiredScopeForTool(tool) === "disclosure:read",
      )
      .map((tool) => tool.name)
      .sort();
    expect(candidateDisclosure).toEqual([
      "get_disclosure_ledger",
      "get_disclosure_policies",
      "list_refusals",
    ]);
  });

  it("disclosure:write is in the allowlist AND exactly the designation add and the person-level setting bill it", () => {
    // Same identity posture as the reads above: the grant opens exactly
    // add_refusal — the monotone designation write — and set_disclosure_policy
    // — the privacy page's ladder — and nothing else. A removal verb or a
    // per-company consent verb entering this set fails here by name.
    expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("disclosure:write");
    const candidateDisclosureWrites = productTools
      .filter(
        (tool) => tool.realm === "candidate" && requiredScopeForTool(tool) === "disclosure:write",
      )
      .map((tool) => tool.name);
    expect(candidateDisclosureWrites).toEqual(["add_refusal", "set_disclosure_policy"]);
  });

  it("thread:* is structurally absent from the candidate list AND the candidate derivation", () => {
    // The machine half of "structurally excluded": a candidate consent
    // cannot spell the employer inbox's category, and no candidate-face
    // tool bills it either.
    for (const scope of CORE_CANDIDATE_OAUTH_SCOPES) {
      expect(scope.startsWith("thread:")).toBe(false);
    }
    for (const scope of derived) {
      expect(scope.startsWith("thread:")).toBe(false);
    }
    expect(derived.has("conversation:read")).toBe(true);
    expect(derived.has("conversation:write")).toBe(true);
  });
});
