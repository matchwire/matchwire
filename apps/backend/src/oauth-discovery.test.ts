import { CORE_CANDIDATE_OAUTH_SCOPES, CORE_EMPLOYER_OAUTH_SCOPES } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import {
  mcpChallenges,
  mcpProtectedResource,
  orgMcpChallenges,
  orgMcpProtectedResource,
  stepUpScope,
  wwwAuthenticateChallenge,
} from "./oauth-discovery";

const GOOD = {
  MW_PUBLIC_BACKEND_URL: "https://api.example",
  MW_PUBLIC_WEB_URL: "https://app.example",
};

describe("mcpProtectedResource", () => {
  it("null on unset, blank, or malformed origins — indistinguishably dark", () => {
    expect(mcpProtectedResource({})).toBeNull();
    expect(mcpProtectedResource({ ...GOOD, MW_PUBLIC_WEB_URL: undefined })).toBeNull();
    expect(mcpProtectedResource({ ...GOOD, MW_PUBLIC_BACKEND_URL: "  " })).toBeNull();
    expect(mcpProtectedResource({ ...GOOD, MW_PUBLIC_WEB_URL: "not a url" })).toBeNull();
  });

  it("lists the candidate resource, issuer, OAuth scopes and metadata URL", () => {
    const prm = mcpProtectedResource(GOOD);
    expect(prm?.metadata.resource).toBe("https://api.example/mcp");
    expect(prm?.metadata.scopes_supported).toEqual(CORE_CANDIDATE_OAUTH_SCOPES);
    expect(prm?.metadata.authorization_servers).toEqual(["https://app.example/api/auth"]);
    expect(prm?.prmUrl).toBe("https://api.example/.well-known/oauth-protected-resource");
  });

  it("a web URL with a path still anchors the issuer on its ORIGIN", () => {
    const prm = mcpProtectedResource({
      ...GOOD,
      MW_PUBLIC_WEB_URL: "https://app.example/some/path",
    });
    expect(prm?.metadata.authorization_servers).toEqual(["https://app.example/api/auth"]);
  });
});

describe("orgMcpProtectedResource", () => {
  it("null on unset, blank, or malformed origins — indistinguishably dark", () => {
    expect(orgMcpProtectedResource({})).toBeNull();
    expect(orgMcpProtectedResource({ ...GOOD, MW_PUBLIC_WEB_URL: undefined })).toBeNull();
    expect(orgMcpProtectedResource({ ...GOOD, MW_PUBLIC_BACKEND_URL: "  " })).toBeNull();
    expect(orgMcpProtectedResource({ ...GOOD, MW_PUBLIC_WEB_URL: "not a url" })).toBeNull();
  });

  it("advertises the org resource, the path-bearing staff issuer verbatim, and its PRM URL", () => {
    const prm = orgMcpProtectedResource(GOOD);
    expect(prm?.metadata.resource).toBe("https://api.example/mcp/org");
    // The backend advertises the issuer that the web app serves.
    expect(prm?.metadata.authorization_servers).toEqual(["https://app.example/api/org-auth"]);
    expect(prm?.prmUrl).toBe("https://api.example/.well-known/oauth-protected-resource/mcp/org");
    expect(prm?.metadata.bearer_methods_supported).toEqual(["header"]);
  });

  it("a web URL with a path still anchors the issuer on its ORIGIN", () => {
    const prm = orgMcpProtectedResource({
      ...GOOD,
      MW_PUBLIC_WEB_URL: "https://app.example/some/path",
    });
    expect(prm?.metadata.authorization_servers).toEqual(["https://app.example/api/org-auth"]);
  });

  it("lists only the employer OAuth scopes", () => {
    const scopes = orgMcpProtectedResource(GOOD)?.metadata.scopes_supported;
    expect(scopes).toEqual(CORE_EMPLOYER_OAUTH_SCOPES);
    expect(scopes).toContain("posting:write");
    expect(scopes).not.toContain("scim:write");
    expect(scopes).not.toContain("*");
  });
});

describe("wwwAuthenticateChallenge", () => {
  it("bare Bearer when dark; one composed string with the pointer when lit", () => {
    expect(wwwAuthenticateChallenge({})).toBe("Bearer");
    expect(
      wwwAuthenticateChallenge({
        MW_PUBLIC_BACKEND_URL: "https://api.example",
        MW_PUBLIC_WEB_URL: "https://app.example",
      }),
    ).toBe(`Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource"`);
  });
});

describe("orgMcpChallenges().unauthorized", () => {
  it("points at the ORG resource's own PRM when lit, bare Bearer when dark (AC2)", () => {
    expect(orgMcpChallenges({}).unauthorized()).toBe("Bearer");
    expect(orgMcpChallenges(GOOD).unauthorized()).toBe(
      `Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp/org"`,
    );
  });
});

describe("mcpChallenges / orgMcpChallenges", () => {
  it("dark: the 401 is the bare Bearer and the 403 names only the error and the scope", () => {
    const challenges = mcpChallenges({});
    expect(challenges.unauthorized()).toBe("Bearer");
    expect(challenges.insufficientScope(["intent:read", "search:read"])).toBe(
      'Bearer error="insufficient_scope", scope="intent:read search:read"',
    );
    expect(orgMcpChallenges({}).insufficientScope(["posting:read", "brief:read"])).toBe(
      'Bearer error="insufficient_scope", scope="posting:read brief:read"',
    );
  });

  it("lit: both carry the ENTRANCE's own pointer, the 403 after the scope", () => {
    const candidate = mcpChallenges(GOOD);
    expect(candidate.unauthorized()).toBe(wwwAuthenticateChallenge(GOOD));
    expect(candidate.insufficientScope(["search:read"])).toBe(
      'Bearer error="insufficient_scope", scope="search:read", ' +
        'resource_metadata="https://api.example/.well-known/oauth-protected-resource"',
    );
    const org = orgMcpChallenges(GOOD);
    expect(org.unauthorized()).toBe(
      `Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp/org"`,
    );
    expect(org.insufficientScope(["posting:read", "brief:read"])).toBe(
      'Bearer error="insufficient_scope", scope="posting:read brief:read", ' +
        'resource_metadata="https://api.example/.well-known/oauth-protected-resource/mcp/org"',
    );
  });

  it("a scope list with duplicates renders each value once, first occurrence's position", () => {
    expect(mcpChallenges({}).insufficientScope(["a:read", "b:read", "a:read", "b:read"])).toBe(
      'Bearer error="insufficient_scope", scope="a:read b:read"',
    );
  });

  it("reads the env at CALL time when none is given: lit after construction is lit", () => {
    const challenges = mcpChallenges();
    vi.stubEnv("MW_PUBLIC_BACKEND_URL", "");
    vi.stubEnv("MW_PUBLIC_WEB_URL", "");
    try {
      expect(challenges.unauthorized()).toBe("Bearer");
      vi.stubEnv("MW_PUBLIC_BACKEND_URL", GOOD.MW_PUBLIC_BACKEND_URL);
      vi.stubEnv("MW_PUBLIC_WEB_URL", GOOD.MW_PUBLIC_WEB_URL);
      expect(challenges.unauthorized()).toBe(wwwAuthenticateChallenge(GOOD));
      expect(challenges.insufficientScope(["x:read"])).toContain('resource_metadata="');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// A client that asks for only the missing scope would lose its existing grants.
describe("stepUpScope", () => {
  it("granted ∪ missing, granted first, each once, empty strings dropped", () => {
    expect(stepUpScope(["intent:read", "offline_access"], ["search:read"])).toEqual([
      "intent:read",
      "offline_access",
      "search:read",
    ]);
    expect(stepUpScope(["search:read", "", "intent:read"], ["search:read", "brief:read"])).toEqual([
      "search:read",
      "intent:read",
      "brief:read",
    ]);
    expect(stepUpScope([], ["search:read"])).toEqual(["search:read"]);
  });
});
