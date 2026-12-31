import { describe, expect, it } from "vitest";
import {
  addedApiScopeConsentLabels,
  apiScopeListSchema,
  apiScopeSchema,
  apiScopes,
  CORE_API_SCOPE_CATEGORIES,
  CORE_API_SCOPES,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  candidateOAuthScopes,
  employerOAuthScopes,
  hasApiScope,
} from "./api-scope";

function expectReadOnlyCategories() {
  expect(CORE_API_SCOPES).toContain("analytics:read");
  expect(CORE_API_SCOPES).not.toContain("analytics:write");
  expect(CORE_API_SCOPES).toContain("staff:read");
  expect(CORE_API_SCOPES).not.toContain("staff:write");
}

function expectCandidateRealmScopes() {
  expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("conversation:read");
  expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("conversation:write");
  expect(CORE_CANDIDATE_OAUTH_SCOPES).not.toContain("thread:read");
  expect(CORE_CANDIDATE_OAUTH_SCOPES).not.toContain("thread:write");
}

function expectEmployerRealmScopes() {
  expect(CORE_EMPLOYER_OAUTH_SCOPES).toContain("thread:read");
  expect(CORE_EMPLOYER_OAUTH_SCOPES).toContain("thread:write");
  expect(CORE_EMPLOYER_OAUTH_SCOPES).not.toContain("conversation:read");
  expect(CORE_EMPLOYER_OAUTH_SCOPES).not.toContain("conversation:write");
}

describe("CORE_API_SCOPES vocabulary", () => {
  it("is exactly the 32 category×verb members", () => {
    expect(CORE_API_SCOPES).toHaveLength(32);
    expect(CORE_API_SCOPE_CATEGORIES).toHaveLength(17);
    // Every scope is `<known category>:<read|write>`.
    for (const scope of CORE_API_SCOPES) {
      const [category, verb] = scope.split(":");
      expect(CORE_API_SCOPE_CATEGORIES).toContain(category);
      expect(["read", "write"]).toContain(verb);
    }
    // analytics and staff are read-only by construction.
    expectReadOnlyCategories();
    // Adding an exclusion only narrows disclosure. Removing one requires the person's consent
    // in the UI.
    expect(CORE_API_SCOPES).toContain("disclosure:read");
    expect(CORE_API_SCOPES).toContain("disclosure:write");
    // No core category is write-only: the one write-only face, provisioning,
    // is a loaded module's scope in a category of its own (a module adds a
    // scope only in a category the core lacks, api-scopes-install.test.ts).
    for (const category of CORE_API_SCOPE_CATEGORIES) {
      if (CORE_API_SCOPES.includes(`${category}:write` as (typeof CORE_API_SCOPES)[number])) {
        expect(CORE_API_SCOPES).toContain(`${category}:read`);
      }
    }
  });

  it("splits the messaging pair by realm across the two consent allowlists", () => {
    // The candidate face: conversations, never the employer inbox.
    expectCandidateRealmScopes();
    // The employer face: the inbox, never a candidate's own conversations.
    expectEmployerRealmScopes();
  });

  it("keeps analytics:read in the candidate-consentable allowlist", () => {
    // Employer analytics tools are unavailable to candidate credentials even with this scope.
    expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("analytics:read");
  });

  it("admits both material verbs to the candidate-consentable allowlist", () => {
    // Listing the person's own requests and answering them are the
    // candidate's side of the ADR-0163 transaction layer.
    expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("material:read");
    expect(CORE_CANDIDATE_OAUTH_SCOPES).toContain("material:write");
  });

  it("keeps the employer-consentable allowlist inside the vocabulary and out of the candidate list's exclusions", () => {
    // Every member is a real vocabulary scope: the `satisfies` clause pins
    // this at compile time.
    // Representative members: the employer categories a candidate consent
    // can never mint are exactly what THIS allowlist exists to carry.
    expect(CORE_EMPLOYER_OAUTH_SCOPES).toContain("posting:write");
    expect(CORE_EMPLOYER_OAUTH_SCOPES).toContain("analytics:read");
    expect(CORE_EMPLOYER_OAUTH_SCOPES).toContain("brief:write");
    expect(CORE_EMPLOYER_OAUTH_SCOPES).toContain("staff:read");
    // …while a staff consent never writes a candidate's profile: no
    // employer-realm tool carries profile:write, so the derivation
    // (pinned by the packages/mcp census) never admits it.
    expect(CORE_EMPLOYER_OAUTH_SCOPES).not.toContain("profile:write");
    // …nor reads a candidate's document by naming the person: the tools that
    // do are candidate-only, and an employer reads candidates on the rows of
    // the lists of people who surfaced in its organization.
    expect(CORE_EMPLOYER_OAUTH_SCOPES).not.toContain("profile:read");
    // …nor a person's own side of a selection: the company's side of the same
    // record bills pipeline:*.
    expect(CORE_EMPLOYER_OAUTH_SCOPES).not.toContain("application:read");
    expect(CORE_EMPLOYER_OAUTH_SCOPES).not.toContain("application:write");
  });

  it("pins the candidate-consentable allowlist's 16 members verbatim (including analytics:read, disclosure:read and disclosure:write)", () => {
    expect([...CORE_CANDIDATE_OAUTH_SCOPES].sort()).toEqual(
      [
        "search:read",
        "profile:read",
        "profile:write",
        "intent:read",
        "intent:write",
        "application:read",
        "application:write",
        "conversation:read",
        "conversation:write",
        "notification:read",
        "notification:write",
        "analytics:read",
        "material:read",
        "material:write",
        "disclosure:read",
        "disclosure:write",
      ].sort(),
    );
  });

  it("preserves the baseline scopes when categories are added", () => {
    const BASELINE_SCOPES = [
      "search:read",
      "search:write",
      "intent:read",
      "intent:write",
      "application:read",
      "application:write",
      "conversation:read",
      "conversation:write",
      "thread:read",
      "thread:write",
      "profile:read",
      "profile:write",
      "posting:read",
      "posting:write",
      "pipeline:read",
      "pipeline:write",
      "pool:read",
      "pool:write",
      "analytics:read",
      "notification:read",
      "notification:write",
    ] as const;
    for (const scope of BASELINE_SCOPES) {
      expect(CORE_API_SCOPES).toContain(scope);
    }
  });
});

/**
 * The state with NOTHING added — a process that never installs. The state
 * with additions lives in ./api-scopes-added.test.ts and the rules of adding
 * in ./api-scopes-install.test.ts: the additions are process-wide and fixed
 * from the first read on, so one file holds one state.
 */
describe("the scopes of a process that added none, read through the readers", () => {
  it("are the core lists: 32 grantable, 16 a candidate's consent can grant, 22 a staff member's", () => {
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
    expect(candidateOAuthScopes()).toEqual([...CORE_CANDIDATE_OAUTH_SCOPES]);
    expect(employerOAuthScopes()).toEqual([...CORE_EMPLOYER_OAUTH_SCOPES]);
    expect(employerOAuthScopes()).toHaveLength(22);
  });

  it("validate exactly the core scopes, and carry no consent line of their own", () => {
    for (const scope of CORE_API_SCOPES) {
      expect(apiScopeSchema.parse(scope)).toBe(scope);
    }
    expect(apiScopeSchema.safeParse("test_ee:read").success).toBe(false);
    expect(apiScopeSchema.safeParse("*").success).toBe(false);
    expect(addedApiScopeConsentLabels("candidate", "ja")).toEqual({});
    expect(addedApiScopeConsentLabels("employer", "en")).toEqual({});
  });
});

describe("apiScopeListSchema (spec: `*` is sole-element only)", () => {
  it('accepts exactly ["*"] and named-scope lists', () => {
    expect(apiScopeListSchema.parse(["*"])).toEqual(["*"]);
    expect(apiScopeListSchema.parse(["search:read"])).toEqual(["search:read"]);
    expect(apiScopeListSchema.parse(["search:read", "intent:write"])).toEqual([
      "search:read",
      "intent:write",
    ]);
  });

  it("rejects empty, unknown, duplicate, and wildcard-mixed lists", () => {
    expect(apiScopeListSchema.safeParse([]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["nope:read"]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["analytics:write"]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["search:read", "search:read"]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["*", "search:read"]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["search:read", "*"]).success).toBe(false);
  });
});

describe("hasApiScope", () => {
  it("wildcard grants everything; named grants are exact membership", () => {
    for (const scope of CORE_API_SCOPES) {
      expect(hasApiScope(["*"], scope)).toBe(true);
    }
    expect(hasApiScope(["search:read"], "search:read")).toBe(true);
    expect(hasApiScope(["search:read"], "search:write")).toBe(false);
    expect(hasApiScope([], "search:read")).toBe(false);
    // Unknown stored strings never satisfy anything.
    expect(hasApiScope(["bogus"], "search:read")).toBe(false);
    // The sole-element wildcard rule holds at READ time too: a `*` smuggled
    // into a named list (hand-edited row) is inert, never full privilege.
    expect(hasApiScope(["*", "search:read"], "intent:write")).toBe(false);
    expect(hasApiScope(["*", "search:read"], "search:read")).toBe(true);
  });
});
